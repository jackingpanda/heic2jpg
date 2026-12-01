import { EventEmitter } from 'node:events'
import { Worker } from 'node:worker_threads'
import { join, resolve as resolvePath, dirname, basename } from 'node:path'
import { rm } from 'node:fs/promises'
import { freemem, availableParallelism } from 'node:os'
import { scanPhotos } from './conversion/scanner'
import type { Snapshot, Settings, Photo, WorkerReply, WorkerRequest, ConvertResult } from '../shared/types'

const DEFAULT_MAX_PHOTOS_PER_WORKER = 25
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 2000

/** Minimal worker interface satisfied by Node worker_threads.Worker and test doubles. */
export interface ConversionWorker {
  on(event: 'message', listener: (value: WorkerReply) => void): this
  on(event: 'error', listener: (error: Error) => void): this
  once(event: 'error', listener: (error: Error) => void): this
  once(event: 'exit', listener: (exitCode: number) => void): this
  off(event: 'message', listener: (value: WorkerReply) => void): this
  off(event: 'error', listener: (error: Error) => void): this
  off(event: 'exit', listener: (exitCode: number) => void): this
  postMessage(value: WorkerRequest): void
  terminate(): Promise<number>
}

export interface ConversionManagerOptions {
  maxPhotosPerWorker?: number
  shutdownTimeoutMs?: number
  workerFactory?: () => ConversionWorker
}

export class ConversionManager extends EventEmitter {
  state: Snapshot
  private timer?: ReturnType<typeof setTimeout>
  private workers = new Set<ConversionWorker>()
  private exitedWorkers = new WeakSet<ConversionWorker>()
  private crashedWorkers = new WeakSet<ConversionWorker>()
  private scratchDirectories = new Map<string, string>()
  private readonly maxPhotosPerWorker: number
  private readonly shutdownTimeoutMs: number
  private readonly workerFactory: () => ConversionWorker

  constructor(
    settings: Settings,
    packaged: boolean,
    private recycle: (path: string) => Promise<void>,
    options: ConversionManagerOptions = {}
  ) {
    super()
    this.maxPhotosPerWorker =
      typeof options.maxPhotosPerWorker === 'number' && Number.isFinite(options.maxPhotosPerWorker) && options.maxPhotosPerWorker >= 1
        ? Math.floor(options.maxPhotosPerWorker)
        : DEFAULT_MAX_PHOTOS_PER_WORKER
    this.shutdownTimeoutMs =
      typeof options.shutdownTimeoutMs === 'number' && Number.isFinite(options.shutdownTimeoutMs) && options.shutdownTimeoutMs > 0
        ? Math.floor(options.shutdownTimeoutMs)
        : DEFAULT_SHUTDOWN_TIMEOUT_MS
    this.workerFactory = options.workerFactory ?? (() => new Worker(join(__dirname, 'worker.js')))
    this.state = { photos: [], running: false, stopping: false, scanning: false, startedAt: 0, finishedAt: 0, batchIds: [], settings, contextMenu: false, packaged, scanWarnings: [] }
  }

  private publishIntervalMs(): number {
    const count = this.state.photos.length
    if (count >= 5000) return 500
    if (count >= 500) return 250
    return 100
  }

  publish(immediate = false): void {
    if (immediate) { clearTimeout(this.timer); this.timer = undefined; this.emit('change', this.state); return }
    if (!this.timer) this.timer = setTimeout(() => { this.timer = undefined; this.emit('change', this.state) }, this.publishIntervalMs())
  }
  async add(paths: string[], requeueExisting = false): Promise<string[]> {
    if (this.state.running || this.state.scanning) throw new Error('Wait for the current operation to finish before adding photos.')
    this.state.scanning = true; this.state.scanWarnings = []; this.publish(true)
    const known = new Map(this.state.photos.map(p => [p.path.toLowerCase(), p]))
    const ids = new Set<string>()
    let added = 0
    try {
      await scanPhotos(paths, this.state.settings.recursive, photo => {
        const key = photo.path.toLowerCase()
        const existing = known.get(key)
        if (!existing) { known.set(key, photo); this.state.photos.push(photo); ids.add(photo.id); added++; this.publish() }
        else if (requeueExisting && !ids.has(existing.id)) {
          Object.assign(existing, photo, { id: existing.id, outputPath: undefined, outputSize: undefined, warning: undefined, error: photo.error, stage: undefined, inputDiagnostic: photo.inputDiagnostic, copiedUnchanged: undefined })
          ids.add(existing.id); added++; this.publish()
        }
      }, message => { if (this.state.scanWarnings.length < 20) this.state.scanWarnings.push(message) })
      if (!added && !this.state.scanWarnings.length) this.state.scanWarnings.push('No new HEIC or HEIF photos found. Photos already in the queue are added only once.')
    } finally { this.state.scanning = false; this.publish(true) }
    return [...ids]
  }
  remove(ids: string[]): void {
    if (this.state.running || this.state.scanning) throw new Error('Wait for the current operation to finish.')
    const selected = new Set(ids)
    this.state.photos = this.state.photos.filter(p => !selected.has(p.id))
    this.publish(true)
  }
  retry(ids: string[]): void {
    if (this.state.running) throw new Error('Wait for conversion to finish.')
    const selected = new Set(ids)
    for (const photo of this.state.photos) if (selected.has(photo.id) && ['error', 'cancelled', 'skipped'].includes(photo.status)) {
      photo.status = 'queued'; photo.error = undefined; photo.warning = undefined; photo.stage = undefined
    }
    this.publish(true)
  }
  cancel(): void { if (this.state.running) { this.state.stopping = true; this.publish(true) } }
  private spawnWorker(): ConversionWorker {
    const worker = this.workerFactory()
    this.workers.add(worker)
    const onError = () => {
      this.crashedWorkers.add(worker)
      this.workers.delete(worker)
    }
    worker.on('error', onError)
    worker.once('exit', () => {
      this.exitedWorkers.add(worker)
      this.workers.delete(worker)
      worker.off('error', onError)
    })
    return worker
  }

  /** Gracefully shuts down a worker so ExifTool exits cleanly, falling back to terminate() on timeout or crash. */
  private async recycleWorker(worker: ConversionWorker): Promise<void> {
    this.workers.delete(worker)
    if (this.exitedWorkers.has(worker)) return
    if (this.crashedWorkers.has(worker)) {
      try { await worker.terminate() } catch {}
      this.exitedWorkers.add(worker)
      return
    }
    await new Promise<void>(resolve => {
      let settled = false
      let terminating = false
      let fallbackTimer: ReturnType<typeof setTimeout>
      const finish = () => {
        if (settled) return
        settled = true
        clearTimeout(fallbackTimer)
        worker.off('message', onMessage)
        worker.off('error', onError)
        worker.off('exit', onExit)
        this.exitedWorkers.add(worker)
        resolve()
      }
      const forceTerminate = () => {
        if (settled || terminating) return
        terminating = true
        clearTimeout(fallbackTimer)
        void worker.terminate().catch(() => 0).finally(finish)
      }
      fallbackTimer = setTimeout(forceTerminate, this.shutdownTimeoutMs)
      fallbackTimer.unref?.()
      const onExit = () => finish()
      const onError = () => forceTerminate()
      const onMessage = (reply: WorkerReply) => {
        if (settled || terminating) return
        if ('closed' in reply && reply.closed) {
          // ExifTool drained cleanly; allow brief natural exit before forcing terminate.
          clearTimeout(fallbackTimer)
          fallbackTimer = setTimeout(forceTerminate, Math.min(250, this.shutdownTimeoutMs))
          fallbackTimer.unref?.()
        }
      }
      worker.on('message', onMessage)
      worker.once('error', onError)
      worker.once('exit', onExit)
      try {
        worker.postMessage({ type: 'shutdown' })
      } catch {
        forceTerminate()
      }
    })
  }

  private run(worker: ConversionWorker, photo: Photo, settings: Settings): Promise<ConvertResult> {
    if (this.exitedWorkers.has(worker) || this.crashedWorkers.has(worker)) {
      return Promise.reject(new Error('The photo worker stopped before starting this photo. Retry this photo.'))
    }
    return new Promise((resolve, reject) => {
      const cleanup = () => { clearTimeout(timeout); worker.off('message', message); worker.off('error', error); worker.off('exit', exit) }
      const error = (e: Error) => { this.crashedWorkers.add(worker); cleanup(); reject(e) }
      const exit = (code: number) => {
        this.exitedWorkers.add(worker)
        this.crashedWorkers.add(worker)
        cleanup()
        reject(new Error(`The photo worker stopped (${code}). Retry this photo.`))
      }
      const message = (reply: WorkerReply) => {
        if ('stage' in reply) {
          photo.stage = reply.stage
          const folder = settings.outputMode === 'custom' ? settings.outputPath : dirname(photo.path)
          if (reply.scratch && dirname(resolvePath(reply.scratch)).toLowerCase() === resolvePath(folder).toLowerCase() && basename(reply.scratch).startsWith('.heic2jpg-')) this.scratchDirectories.set(photo.id, reply.scratch)
          this.publish()
        }
        else if ('result' in reply) { cleanup(); resolve(reply.result) }
        else if ('error' in reply) { cleanup(); reject(new Error(reply.error)) }
        else if ('closed' in reply) { cleanup(); reject(new Error('The photo worker closed unexpectedly. Retry this photo.')) }
      }
      const timeout = setTimeout(() => {
        this.crashedWorkers.add(worker)
        cleanup()
        void worker.terminate()
        reject(new Error('This photo took more than two minutes. Original kept.'))
      }, 120000)
      worker.on('message', message); worker.once('error', error); worker.once('exit', exit)
      try {
        worker.postMessage({ photo, settings })
      } catch (err) {
        this.crashedWorkers.add(worker)
        cleanup()
        reject(err as Error)
      }
    })
  }
  async start(ids?: string[], keepOriginals = false): Promise<void> {
    if (this.state.running || this.state.scanning) throw new Error('Wait for the current operation to finish.')
    const selected = ids ? new Set(ids) : undefined
    const photos = this.state.photos.filter(p => (p.status === 'queued' || p.status === 'cancelled') && (!selected || selected.has(p.id)))
    if (!photos.length) throw new Error('Add or retry some photos first.')
    const settings = { ...this.state.settings, recycleOriginals: keepOriginals ? false : this.state.settings.recycleOriginals }
    if (settings.outputMode === 'custom' && !settings.outputPath) throw new Error('Choose an output folder first.')
    this.state.running = true; this.state.stopping = false; this.state.startedAt = Date.now(); this.state.finishedAt = 0
    this.state.batchIds = photos.map(p => p.id); this.publish(true)
    const concurrency = settings.conflict === 'overwrite' ? 1 : Math.max(1, Math.min(settings.concurrency, availableParallelism() - 1, Math.floor(freemem() / (512 * 1024 * 1024)), photos.length))
    let cursor = 0
    const lane = async () => {
      let worker: ConversionWorker | undefined
      let processedInWorker = 0
      const flushWorker = async () => {
        if (!worker) return
        const current = worker
        worker = undefined
        processedInWorker = 0
        await this.recycleWorker(current)
      }
      while (cursor < photos.length && !this.state.stopping) {
        const photo = photos[cursor++]
        photo.status = 'converting'; photo.error = undefined; photo.warning = undefined; this.publish()
        try {
          if (worker && (this.exitedWorkers.has(worker) || this.crashedWorkers.has(worker))) {
            await flushWorker()
          }
          if (!worker) {
            worker = this.spawnWorker()
            processedInWorker = 0
          }
          const result = await this.run(worker, photo, settings)
          processedInWorker++
          Object.assign(photo, result); photo.stage = undefined
          if (result.status === 'done' && settings.recycleOriginals && !result.warning && !result.keepOriginal) {
            try { await this.recycle(photo.path) } catch { photo.warning = 'JPEG saved. The original could not be moved to the Recycle Bin.' }
          }
          if (processedInWorker >= this.maxPhotosPerWorker) await flushWorker()
        } catch (error) {
          photo.status = 'error'; photo.error = (error as Error).message; photo.stage = undefined
          await flushWorker()
          const scratch = this.scratchDirectories.get(photo.id)
          if (scratch) await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {})
        }
        this.scratchDirectories.delete(photo.id)
        this.publish()
      }
      await flushWorker()
    }
    try { await Promise.all(Array.from({ length: concurrency }, lane)) }
    finally {
      for (const photo of photos) if (photo.status === 'queued') photo.status = 'cancelled'
      this.state.running = false; this.state.stopping = false; this.state.finishedAt = Date.now(); this.publish(true); this.emit('complete', this.state)
    }
  }
}
