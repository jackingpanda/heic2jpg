import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { copyFile, mkdir, mkdtemp, readdir } from 'node:fs/promises'
import { MessageChannel, Worker } from 'node:worker_threads'
import { join, resolve } from 'node:path'
import { ConversionManager, type ConversionWorker } from '../src/main/manager'
import { defaults, type Photo, type Settings, type WorkerRequest } from '../src/shared/types'

const root = resolve('.test-output')
const fixture = resolve('tests/fixtures/example.heic')
let workRoot: string

function makePhoto(index: number, directory: string): Photo {
  return {
    id: `photo-${index}`,
    path: join(directory, `photo-${index}.heic`),
    name: `photo-${index}.heic`,
    size: 1024,
    status: 'queued',
  }
}

interface TrackedWorker {
  worker: Worker
  messages: WorkerRequest[]
  terminated: boolean
  exitCode: number | null
  exited: Promise<number>
}

function createEvalWorkerFactory(workerScript: string, workerDataFactory?: (index: number) => unknown) {
  const tracked: TrackedWorker[] = []
  const factory = () => {
    const index = tracked.length + 1
    const worker = new Worker(workerScript, {
      eval: true,
      workerData: workerDataFactory ? workerDataFactory(index) : { index },
    })
    const entry: TrackedWorker = {
      worker,
      messages: [],
      terminated: false,
      exitCode: null,
      exited: new Promise<number>(resolveExit => {
        worker.once('exit', code => {
          entry.exitCode = code
          resolveExit(code)
        })
      }),
    }
    const origPost = worker.postMessage.bind(worker)
    worker.postMessage = ((value: WorkerRequest) => {
      entry.messages.push(value)
      return origPost(value)
    }) as typeof worker.postMessage

    const origTerminate = worker.terminate.bind(worker)
    worker.terminate = (() => {
      entry.terminated = true
      return origTerminate()
    }) as typeof worker.terminate

    tracked.push(entry)
    return worker
  }
  return { factory, tracked }
}

beforeAll(async () => {
  await mkdir(root, { recursive: true })
  workRoot = await mkdtemp(join(root, 'manager-worker-'))
})

afterAll(async () => {
  vi.useRealTimers()
})

describe('worker shutdown protocol (worker.ts)', () => {
  it('awaits closeExifTool before posting { closed: true } and closing parentPort on shutdown', async () => {
    const { port1, port2 } = new MessageChannel()
    let resolveClose!: () => void
    const closePromise = new Promise<void>(r => { resolveClose = r })
    const closeExifToolMock = vi.fn(() => closePromise)
    const convertPhotoMock = vi.fn(async () => ({ status: 'done' as const, outputPath: 'out.jpg', outputSize: 100 }))

    vi.resetModules()
    vi.doMock('node:worker_threads', async () => {
      const actual = await vi.importActual<typeof import('node:worker_threads')>('node:worker_threads')
      return { ...actual, parentPort: port2 }
    })
    vi.doMock('../src/main/conversion/metadata', () => ({
      closeExifTool: closeExifToolMock,
    }))
    vi.doMock('../src/main/conversion/converter', () => ({
      convertPhoto: convertPhotoMock,
    }))

    try {
      await import('../src/main/conversion/worker')

      const replies: unknown[] = []
      let portClosed = false
      const closedPromise = new Promise<void>(resolveClosed => {
        port1.on('close', () => {
          portClosed = true
          resolveClosed()
        })
      })
      port1.on('message', msg => replies.push(msg))

      const settings: Settings = { ...defaults, outputMode: 'custom', outputPath: workRoot }
      port1.postMessage({ photo: makePhoto(1, workRoot), settings })
      await vi.waitFor(() => expect(replies).toHaveLength(1))
      expect(replies[0]).toEqual({ result: { status: 'done', outputPath: 'out.jpg', outputSize: 100 } })
      expect(convertPhotoMock).toHaveBeenCalledTimes(1)

      port1.postMessage({ type: 'shutdown' })
      await vi.waitFor(() => expect(closeExifToolMock).toHaveBeenCalledTimes(1))

      // Must NOT post { closed: true } before closeExifTool() completes
      await new Promise(r => setTimeout(r, 20))
      expect(replies).toHaveLength(1)
      expect(portClosed).toBe(false)

      resolveClose()
      await closedPromise
      expect(replies[1]).toEqual({ closed: true })
      expect(portClosed).toBe(true)
      expect(convertPhotoMock).toHaveBeenCalledTimes(1)
    } finally {
      port1.close()
      port2.close()
      vi.doUnmock('node:worker_threads')
      vi.doUnmock('../src/main/conversion/metadata')
      vi.doUnmock('../src/main/conversion/converter')
      vi.resetModules()
    }
  })
})

describe('ConversionManager worker lifecycle and recycling', () => {
  it('recycles real workers cleanly after maxPhotosPerWorker without dropping jobs or leaking state', async () => {
    const inputDir = await mkdtemp(join(workRoot, 'recycle-in-'))
    const outDir = await mkdtemp(join(workRoot, 'recycle-out-'))
    await mkdir(outDir, { recursive: true })
    const files: string[] = []
    for (let i = 1; i <= 5; i++) {
      const f = join(inputDir, `img-${i}.heic`)
      await copyFile(fixture, f)
      files.push(f)
    }

    const workerScript = `
      const { parentPort } = require('node:worker_threads');
      const { mkdtemp, rm } = require('node:fs/promises');
      const { join } = require('node:path');
      parentPort.on('message', async (msg) => {
        if (msg && msg.type === 'shutdown') {
          await new Promise(r => setTimeout(r, 10));
          parentPort.postMessage({ closed: true });
          parentPort.close();
          return;
        }
        const scratch = await mkdtemp(join(msg.settings.outputPath, '.heic2jpg-'));
        parentPort.postMessage({ stage: 'Preparing output', scratch });
        await rm(scratch, { recursive: true, force: true });
        parentPort.postMessage({
          result: {
            status: 'done',
            outputPath: join(msg.settings.outputPath, msg.photo.name + '.jpg'),
            outputSize: 1234,
          },
        });
      });
    `
    const { factory, tracked } = createEvalWorkerFactory(workerScript)
    const settings: Settings = { ...defaults, concurrency: 1, outputMode: 'custom', outputPath: outDir }
    const manager = new ConversionManager(settings, false, async () => {}, {
      maxPhotosPerWorker: 2,
      workerFactory: factory,
    })

    await manager.add(files)
    await manager.start()

    expect(manager.state.photos).toHaveLength(5)
    expect(manager.state.photos.every(p => p.status === 'done')).toBe(true)

    // 5 photos with maxPhotosPerWorker=2 and concurrency=1 -> 3 workers (2, 2, 1)
    expect(tracked).toHaveLength(3)
    expect(tracked[0].messages.filter(m => 'photo' in m)).toHaveLength(2)
    expect(tracked[1].messages.filter(m => 'photo' in m)).toHaveLength(2)
    expect(tracked[2].messages.filter(m => 'photo' in m)).toHaveLength(1)

    await Promise.all(tracked.map(t => t.exited))
    for (const t of tracked) {
      expect(t.messages.at(-1)).toEqual({ type: 'shutdown' })
      expect(t.terminated).toBe(false)
      expect(t.exitCode).toBe(0)
    }
    expect((await readdir(outDir)).filter(name => name.startsWith('.heic2jpg-'))).toHaveLength(0)
    expect((manager as unknown as { workers: Set<unknown> }).workers.size).toBe(0)
    expect((manager as unknown as { scratchDirectories: Map<string, string> }).scratchDirectories.size).toBe(0)
  }, 15000)

  it('falls back to worker.terminate() when a worker ignores { type: "shutdown" } past timeout', async () => {
    const outDir = await mkdtemp(join(workRoot, 'hung-out-'))
    const workerScript = `
      const { parentPort } = require('node:worker_threads');
      const { join } = require('node:path');
      let hold;
      parentPort.on('message', (msg) => {
        if (msg && msg.type === 'shutdown') {
          hold = setInterval(() => {}, 10000);
          return;
        }
        parentPort.postMessage({
          result: { status: 'done', outputPath: join(msg.settings.outputPath, msg.photo.name + '.jpg'), outputSize: 55 },
        });
      });
    `
    const { factory, tracked } = createEvalWorkerFactory(workerScript)
    const settings: Settings = { ...defaults, concurrency: 1, outputMode: 'custom', outputPath: outDir }
    const manager = new ConversionManager(settings, false, async () => {}, {
      maxPhotosPerWorker: 2,
      shutdownTimeoutMs: 80,
      workerFactory: factory,
    })

    manager.state.photos = [makePhoto(1, workRoot), makePhoto(2, workRoot), makePhoto(3, workRoot)]
    await manager.start()

    expect(manager.state.photos.every(p => p.status === 'done')).toBe(true)
    expect(tracked).toHaveLength(2)
    await Promise.all(tracked.map(t => t.exited))
    expect(tracked[0].messages.at(-1)).toEqual({ type: 'shutdown' })
    expect(tracked[0].terminated).toBe(true)
    expect(tracked[1].terminated).toBe(true)
    expect((manager as unknown as { workers: Set<unknown> }).workers.size).toBe(0)
  }, 15000)

  it('gracefully shuts down worker and cleans scratch directory on photo error, and recovers quickly on worker crash', async () => {
    const outDir = await mkdtemp(join(workRoot, 'err-out-'))
    const workerScript = `
      const { parentPort, workerData } = require('node:worker_threads');
      const { mkdtemp } = require('node:fs/promises');
      const { join } = require('node:path');
      parentPort.on('message', async (msg) => {
        if (msg && msg.type === 'shutdown') {
          parentPort.postMessage({ closed: true });
          parentPort.close();
          return;
        }
        if (workerData.index === 1) {
          const scratch = await mkdtemp(join(msg.settings.outputPath, '.heic2jpg-'));
          parentPort.postMessage({ stage: 'Preparing output', scratch });
          parentPort.postMessage({ error: 'Simulated photo failure' });
          return;
        }
        if (workerData.index === 2) {
          process.exit(1);
        }
        parentPort.postMessage({
          result: { status: 'done', outputPath: join(msg.settings.outputPath, msg.photo.name + '.jpg'), outputSize: 99 },
        });
      });
    `
    const { factory, tracked } = createEvalWorkerFactory(workerScript)
    const settings: Settings = { ...defaults, concurrency: 1, outputMode: 'custom', outputPath: outDir }
    const manager = new ConversionManager(settings, false, async () => {}, {
      maxPhotosPerWorker: 10,
      shutdownTimeoutMs: 2000,
      workerFactory: factory,
    })

    manager.state.photos = [makePhoto(1, workRoot), makePhoto(2, workRoot), makePhoto(3, workRoot)]
    const started = Date.now()
    await manager.start()
    const elapsed = Date.now() - started

    expect(manager.state.photos[0].status).toBe('error')
    expect(manager.state.photos[0].error).toBe('Simulated photo failure')
    expect(manager.state.photos[1].status).toBe('error')
    expect(manager.state.photos[1].error).toContain('stopped (1)')
    expect(manager.state.photos[2].status).toBe('done')

    // Worker 2 crashed immediately, so manager should NOT have waited 2000ms for a shutdown timeout
    expect(elapsed).toBeLessThan(1500)

    expect(tracked).toHaveLength(3)
    await Promise.all(tracked.map(t => t.exited))
    expect(tracked[0].messages.at(-1)).toEqual({ type: 'shutdown' })
    expect(tracked[0].terminated).toBe(false)
    expect(tracked[1].messages.some(m => 'type' in m)).toBe(false)
    expect(tracked[2].messages.at(-1)).toEqual({ type: 'shutdown' })
    expect(tracked[2].terminated).toBe(false)

    expect((await readdir(outDir)).filter(name => name.startsWith('.heic2jpg-'))).toHaveLength(0)
    expect((manager as unknown as { workers: Set<unknown> }).workers.size).toBe(0)
    expect((manager as unknown as { scratchDirectories: Map<string, string> }).scratchDirectories.size).toBe(0)
  }, 15000)

  it('gracefully shuts down active worker on cancel and marks remaining photos cancelled', async () => {
    const outDir = await mkdtemp(join(workRoot, 'cancel-out-'))
    const workerScript = `
      const { parentPort } = require('node:worker_threads');
      const { join } = require('node:path');
      parentPort.on('message', async (msg) => {
        if (msg && msg.type === 'shutdown') {
          parentPort.postMessage({ closed: true });
          parentPort.close();
          return;
        }
        parentPort.postMessage({ stage: 'Decoding photo' });
        await new Promise(r => setTimeout(r, 60));
        parentPort.postMessage({
          result: { status: 'done', outputPath: join(msg.settings.outputPath, msg.photo.name + '.jpg'), outputSize: 42 },
        });
      });
    `
    const { factory, tracked } = createEvalWorkerFactory(workerScript)
    const settings: Settings = { ...defaults, concurrency: 1, outputMode: 'custom', outputPath: outDir }
    const manager = new ConversionManager(settings, false, async () => {}, {
      maxPhotosPerWorker: 10,
      workerFactory: factory,
    })

    manager.state.photos = [makePhoto(1, workRoot), makePhoto(2, workRoot), makePhoto(3, workRoot)]
    const runPromise = manager.start()
    await vi.waitFor(() => expect(manager.state.photos[0].stage).toBe('Decoding photo'))
    manager.cancel()
    await runPromise

    expect(manager.state.photos.map(p => p.status)).toEqual(['done', 'cancelled', 'cancelled'])
    expect(tracked).toHaveLength(1)
    await tracked[0].exited
    expect(tracked[0].messages.at(-1)).toEqual({ type: 'shutdown' })
    expect(tracked[0].terminated).toBe(false)
    expect((manager as unknown as { workers: Set<unknown> }).workers.size).toBe(0)
  }, 15000)

  it('defaults maxPhotosPerWorker to 25 and isolates per-lane counters when concurrency > 1', async () => {
    const outDir = await mkdtemp(join(workRoot, 'default-25-'))
    const workerScript = `
      const { parentPort } = require('node:worker_threads');
      const { join } = require('node:path');
      parentPort.on('message', (msg) => {
        if (msg && msg.type === 'shutdown') {
          parentPort.postMessage({ closed: true });
          parentPort.close();
          return;
        }
        parentPort.postMessage({
          result: { status: 'done', outputPath: join(msg.settings.outputPath, msg.photo.name + '.jpg'), outputSize: 10 },
        });
      });
    `
    // 1. Default maxPhotosPerWorker (25) with 26 photos -> 2 workers (25, 1)
    const defaultRun = createEvalWorkerFactory(workerScript)
    const defaultManager = new ConversionManager(
      { ...defaults, concurrency: 1, outputMode: 'custom', outputPath: outDir },
      false,
      async () => {},
      { workerFactory: defaultRun.factory }
    )
    defaultManager.state.photos = Array.from({ length: 26 }, (_, i) => makePhoto(i + 1, workRoot))
    await defaultManager.start()
    expect(defaultManager.state.photos.every(p => p.status === 'done')).toBe(true)
    expect(defaultRun.tracked).toHaveLength(2)
    expect(defaultRun.tracked[0].messages.filter(m => 'photo' in m)).toHaveLength(25)
    expect(defaultRun.tracked[1].messages.filter(m => 'photo' in m)).toHaveLength(1)
    await Promise.all(defaultRun.tracked.map(t => t.exited))

    // 2. Multi-lane concurrency: each worker handles at most maxPhotosPerWorker=2 jobs and shuts down cleanly
    const parallelRun = createEvalWorkerFactory(workerScript)
    const parallelManager = new ConversionManager(
      { ...defaults, concurrency: 2, outputMode: 'custom', outputPath: outDir },
      false,
      async () => {},
      { maxPhotosPerWorker: 2, workerFactory: parallelRun.factory }
    )
    parallelManager.state.photos = Array.from({ length: 6 }, (_, i) => makePhoto(i + 100, workRoot))
    await parallelManager.start()
    expect(parallelManager.state.photos.every(p => p.status === 'done')).toBe(true)
    await Promise.all(parallelRun.tracked.map(t => t.exited))
    let totalJobs = 0
    for (const t of parallelRun.tracked) {
      const jobs = t.messages.filter(m => 'photo' in m).length
      expect(jobs).toBeGreaterThanOrEqual(1)
      expect(jobs).toBeLessThanOrEqual(2)
      totalJobs += jobs
      expect(t.messages.at(-1)).toEqual({ type: 'shutdown' })
      expect(t.terminated).toBe(false)
      expect(t.exitCode).toBe(0)
    }
    expect(totalJobs).toBe(6)
    expect((parallelManager as unknown as { workers: Set<unknown> }).workers.size).toBe(0)
  }, 15000)

  it('spawns a fresh worker when an idle worker exits between photos instead of hanging for 120s', async () => {
    const outDir = await mkdtemp(join(workRoot, 'idle-exit-'))
    const workerScript = `
      const { parentPort, workerData } = require('node:worker_threads');
      const { join } = require('node:path');
      parentPort.on('message', (msg) => {
        if (msg && msg.type === 'shutdown') {
          parentPort.postMessage({ closed: true });
          parentPort.close();
          return;
        }
        parentPort.postMessage({
          result: { status: 'done', outputPath: join(msg.settings.outputPath, msg.photo.name + '.jpg'), outputSize: 10 },
        });
        if (workerData.index === 1) {
          setTimeout(() => process.exit(0), 10);
        }
      });
    `
    const { factory, tracked } = createEvalWorkerFactory(workerScript)
    let recycleCalls = 0
    const manager = new ConversionManager(
      { ...defaults, concurrency: 1, outputMode: 'custom', outputPath: outDir, recycleOriginals: true },
      false,
      async () => {
        recycleCalls++
        if (recycleCalls === 1) {
          await tracked[0].exited
        }
      },
      { maxPhotosPerWorker: 10, workerFactory: factory }
    )
    manager.state.photos = [makePhoto(1, workRoot), makePhoto(2, workRoot)]

    const result = await Promise.race([
      manager.start().then(() => 'finished' as const),
      new Promise<'timed_out'>(resolveTimeout => setTimeout(() => resolveTimeout('timed_out'), 2000)),
    ])

    expect(result).toBe('finished')
    expect(manager.state.photos.map(p => p.status)).toEqual(['done', 'done'])
    expect(tracked).toHaveLength(2)
    expect(tracked[0].messages.filter(m => 'photo' in m)).toHaveLength(1)
    expect(tracked[1].messages.filter(m => 'photo' in m)).toHaveLength(1)
    await Promise.all(tracked.map(t => t.exited))
    expect((manager as unknown as { workers: Set<unknown> }).workers.size).toBe(0)
  }, 10000)

  it('catches idle worker error events between photos and replaces the worker cleanly', async () => {
    const outDir = await mkdtemp(join(workRoot, 'idle-error-'))
    class IdleErrorWorker extends EventEmitter implements ConversionWorker {
      messages: WorkerRequest[] = []
      postMessage(value: WorkerRequest): void {
        this.messages.push(value)
        if (!('photo' in value)) {
          queueMicrotask(() => {
            this.emit('message', { closed: true })
            this.emit('exit', 0)
          })
          return
        }
        queueMicrotask(() => {
          this.emit('message', {
            result: { status: 'done', outputPath: join(value.settings.outputPath, `${value.photo.name}.jpg`), outputSize: 10 },
          })
        })
      }
      terminate = vi.fn(async () => {
        queueMicrotask(() => this.emit('exit', 1))
        return 1
      })
    }

    const created: IdleErrorWorker[] = []
    const manager = new ConversionManager(
      { ...defaults, concurrency: 1, outputMode: 'custom', outputPath: outDir, recycleOriginals: true },
      false,
      async () => {
        if (created.length === 1) {
          await new Promise<void>(resolveDelay => {
            setTimeout(() => {
              created[0].emit('error', new Error('Idle worker failure'))
              resolveDelay()
            }, 5)
          })
        }
      },
      {
        maxPhotosPerWorker: 10,
        workerFactory: () => {
          const w = new IdleErrorWorker()
          created.push(w)
          return w
        },
      }
    )
    manager.state.photos = [makePhoto(1, workRoot), makePhoto(2, workRoot)]
    await manager.start()

    expect(manager.state.photos.map(p => p.status)).toEqual(['done', 'done'])
    expect(created).toHaveLength(2)
    expect(created[0].terminate).toHaveBeenCalledTimes(1)
    expect(created[1].messages.at(-1)).toEqual({ type: 'shutdown' })
    expect((manager as unknown as { workers: Set<unknown> }).workers.size).toBe(0)
  })

  it('clears fallbackTimer and ignores late { closed: true } once forceTerminate() begins', async () => {
    const outDir = await mkdtemp(join(workRoot, 'force-terminate-'))
    class SlowTerminateWorker extends EventEmitter implements ConversionWorker {
      terminate = vi.fn(
        () =>
          new Promise<number>(resolveTerminate => {
            setTimeout(() => {
              this.emit('exit', 1)
              resolveTerminate(1)
            }, 120)
          })
      )
      constructor(private readonly mode: 'throw-on-shutdown' | 'timeout-then-late-closed') {
        super()
      }
      postMessage(value: WorkerRequest): void {
        if (!('photo' in value)) {
          if (this.mode === 'throw-on-shutdown') {
            setTimeout(() => this.emit('message', { closed: true }), 10)
            throw new Error('Port closed')
          }
          setTimeout(() => this.emit('message', { closed: true }), 60)
          return
        }
        queueMicrotask(() => {
          this.emit('message', {
            result: { status: 'done', outputPath: join(value.settings.outputPath, `${value.photo.name}.jpg`), outputSize: 10 },
          })
        })
      }
    }

    // Sub-case A: postMessage({ type: 'shutdown' }) throws, terminate takes 120ms (> 40ms timeout), late { closed: true } at 10ms
    const wA = new SlowTerminateWorker('throw-on-shutdown')
    const managerA = new ConversionManager(
      { ...defaults, concurrency: 1, outputMode: 'custom', outputPath: outDir },
      false,
      async () => {},
      { maxPhotosPerWorker: 1, shutdownTimeoutMs: 40, workerFactory: () => wA }
    )
    managerA.state.photos = [makePhoto(1, workRoot)]
    await managerA.start()
    await new Promise(r => setTimeout(r, 80))
    expect(wA.terminate).toHaveBeenCalledTimes(1)

    // Sub-case B: timeout triggers forceTerminate at 40ms, late { closed: true } at 60ms, terminate resolves at 160ms
    const wB = new SlowTerminateWorker('timeout-then-late-closed')
    const managerB = new ConversionManager(
      { ...defaults, concurrency: 1, outputMode: 'custom', outputPath: outDir },
      false,
      async () => {},
      { maxPhotosPerWorker: 1, shutdownTimeoutMs: 40, workerFactory: () => wB }
    )
    managerB.state.photos = [makePhoto(2, workRoot)]
    await managerB.start()
    await new Promise(r => setTimeout(r, 80))
    expect(wB.terminate).toHaveBeenCalledTimes(1)
  })
})

describe('ConversionManager adaptive IPC publish throttling', () => {
  it('uses 100ms throttle below 500 photos, 250ms at >= 500 photos, 500ms at >= 5000 photos, and flushes immediately on publish(true)', () => {
    vi.useFakeTimers()
    try {
      const manager = new ConversionManager({ ...defaults }, false, async () => {})
      let emissions = 0
      manager.on('change', () => { emissions++ })

      // < 500 photos -> 100ms debounce
      manager.state.photos = Array.from({ length: 10 }, (_, i) => makePhoto(i, workRoot))
      for (let i = 0; i < 20; i++) manager.publish()
      expect(emissions).toBe(0)
      vi.advanceTimersByTime(99)
      expect(emissions).toBe(0)
      vi.advanceTimersByTime(1)
      expect(emissions).toBe(1)

      // >= 500 photos -> 250ms debounce
      emissions = 0
      manager.state.photos = Array.from({ length: 600 }, (_, i) => makePhoto(i, workRoot))
      for (let i = 0; i < 20; i++) manager.publish()
      vi.advanceTimersByTime(100)
      expect(emissions).toBe(0)
      vi.advanceTimersByTime(149)
      expect(emissions).toBe(0)
      vi.advanceTimersByTime(1)
      expect(emissions).toBe(1)

      // 10,000 photos -> bounded emissions (500ms interval -> at most 2 emissions in 1000ms)
      emissions = 0
      manager.state.photos = Array.from({ length: 10000 }, (_, i) => makePhoto(i, workRoot))
      for (let step = 0; step < 100; step++) {
        for (let burst = 0; burst < 10; burst++) manager.publish()
        vi.advanceTimersByTime(10)
      }
      expect(emissions).toBe(2)

      // Immediate flush cancels pending timer without duplicate emission
      emissions = 0
      manager.publish()
      expect(emissions).toBe(0)
      manager.publish(true)
      expect(emissions).toBe(1)
      vi.advanceTimersByTime(1000)
      expect(emissions).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })
})
