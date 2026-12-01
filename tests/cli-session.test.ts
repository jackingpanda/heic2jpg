import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { copyFile, mkdir, mkdtemp, readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { ConversionManager, type ConversionWorker } from '../src/main/manager'
import { CliSessionCoordinator } from '../src/main/cli-session'
import { defaults, type QuickProgressState, type Settings, type WorkerRequest } from '../src/shared/types'

const root = resolve('.test-output')
const fixture = resolve('tests/fixtures/example.heic')
let workRoot: string

class FakeWorker extends EventEmitter implements ConversionWorker {
  constructor(private readonly outputDir: string) {
    super()
  }

  postMessage(value: WorkerRequest): void {
    if ('type' in value && value.type === 'shutdown') {
      queueMicrotask(() => {
        this.emit('message', { closed: true })
        this.emit('exit', 0)
      })
      return
    }
    if ('photo' in value) {
      const outputPath = join(this.outputDir, value.photo.name.replace(/\.hei[cf]$/i, '.jpg'))
      queueMicrotask(() => {
        this.emit('message', { result: { status: 'done', outputPath, outputSize: 1234 } })
      })
    }
  }

  async terminate(): Promise<number> {
    this.emit('exit', 0)
    return 0
  }
}

function createTestManager(outputDir: string, settingsOverrides: Partial<Settings> = {}) {
  const settings: Settings = { ...defaults, outputMode: 'custom', outputPath: outputDir, ...settingsOverrides }
  const startSpy: { count: number } = { count: 0 }
  const manager = new ConversionManager(settings, false, async () => {}, {
    workerFactory: () => new FakeWorker(outputDir),
  })
  const origStart = manager.start.bind(manager)
  manager.start = (async (...args: Parameters<ConversionManager['start']>) => {
    startSpy.count++
    return origStart(...args)
  }) as ConversionManager['start']
  return { manager, startSpy }
}

beforeAll(async () => {
  await mkdir(root, { recursive: true })
  workRoot = await mkdtemp(join(root, 'cli-session-'))
})

afterEach(() => {
  vi.useRealTimers()
  vi.resetModules()
  vi.clearAllMocks()
})

describe('CliSessionCoordinator races, folder exclusion, and bursts', () => {
  it('aborts start() and marks ready photos cancelled if cancel() runs during countSiblingHeic', async () => {
    const folder = await mkdtemp(join(workRoot, 'cancel-sibling-'))
    const outDir = join(folder, 'out')
    await mkdir(outDir, { recursive: true })
    const fileA = join(folder, 'one.heic')
    const fileB = join(folder, 'two.heic')
    await copyFile(fixture, fileA)
    await copyFile(fixture, fileB)

    const { manager, startSpy } = createTestManager(outDir)
    let resolveCount!: (value: { folder: string; count: number }) => void
    const countPending = new Promise<{ folder: string; count: number }>(r => { resolveCount = r })

    const coordinator = new CliSessionCoordinator({
      getManager: () => manager,
      onStateChange: () => {},
      onRequestUi: () => {},
      onErrorNotify: () => {},
      countSiblings: () => countPending,
    })

    coordinator.seed([fileA])
    coordinator.announce()
    const flushing = coordinator.flush()

    await vi.waitFor(() => expect(manager.state.photos).toHaveLength(1))
    // Cancel arrives while countSiblings() is awaiting directory traversal.
    coordinator.cancel()
    expect(coordinator.snapshot().phase).toBe('complete')

    resolveCount({ folder, count: 1 })
    await flushing

    expect(startSpy.count).toBe(0)
    expect(manager.state.photos[0].status).toBe('cancelled')
    expect(coordinator.snapshot().phase).toBe('complete')
    expect(coordinator.snapshot().siblingCount).toBe(0)
    expect(coordinator.snapshot().siblingFolder).toBeUndefined()
  })

  it('excludes quickIds photos in convertFolder(), preserves pending requests, and skips redundant folder re-prompt', async () => {
    const folder = await mkdtemp(join(workRoot, 'folder-exclude-'))
    const outDir = join(folder, 'out')
    await mkdir(outDir, { recursive: true })
    const fileA = join(folder, 'alpha.heic')
    const fileB = join(folder, 'beta.heic')
    const extra = join(folder, 'sub', 'extra.heic')
    await mkdir(join(folder, 'sub'), { recursive: true })
    await copyFile(fixture, fileA)
    await copyFile(fixture, fileB)
    await copyFile(fixture, extra)

    const { manager } = createTestManager(outDir, { conflict: 'rename' })
    const addSpy = vi.spyOn(manager, 'add')
    const coordinator = new CliSessionCoordinator({
      getManager: () => manager,
      onStateChange: () => {},
      onRequestUi: () => {},
      onErrorNotify: () => {},
    })

    coordinator.seed([fileA])
    coordinator.announce()
    await coordinator.flush()

    const firstSnap = coordinator.snapshot()
    expect(firstSnap.phase).toBe('complete')
    expect(firstSnap.photos).toHaveLength(1)
    expect(firstSnap.photos[0].status).toBe('done')
    expect(firstSnap.siblingCount).toBe(1)
    expect(firstSnap.siblingFolder?.toLowerCase()).toBe(folder.toLowerCase())

    // Simulate a pending request already queued right before convertFolder appends siblings.
    coordinator.pending.push(extra)
    addSpy.mockClear()

    await coordinator.convertFolder()
    // Pending must contain both the pre-existing request and ONLY beta.heic (not alpha.heic).
    expect(coordinator.pending).toHaveLength(2)
    expect(coordinator.pending.some(p => p.toLowerCase().endsWith('alpha.heic'))).toBe(false)
    expect(coordinator.pending.some(p => p.toLowerCase().endsWith('beta.heic'))).toBe(true)
    expect(coordinator.pending.some(p => p.toLowerCase().endsWith('extra.heic'))).toBe(true)

    await coordinator.flush()
    expect(addSpy).toHaveBeenCalledTimes(1)
    const addedPaths = addSpy.mock.calls[0][0].map(p => p.toLowerCase())
    expect(addedPaths).not.toContain(fileA.toLowerCase())
    expect(manager.state.photos).toHaveLength(3)
    expect(manager.state.photos.find(p => p.path.toLowerCase() === fileA.toLowerCase())?.status).toBe('done')

    // Also verify single-remaining-sibling does not loop back to offer Convert folder (+1) for alpha.heic.
    const twoFileDir = await mkdtemp(join(workRoot, 'two-files-'))
    const twoOut = join(twoFileDir, 'out')
    await mkdir(twoOut, { recursive: true })
    const p1 = join(twoFileDir, 'p1.heic')
    const p2 = join(twoFileDir, 'p2.heic')
    await copyFile(fixture, p1)
    await copyFile(fixture, p2)

    const { manager: mgr2 } = createTestManager(twoOut)
    const coord2 = new CliSessionCoordinator({
      getManager: () => mgr2,
      onStateChange: () => {},
      onRequestUi: () => {},
      onErrorNotify: () => {},
    })
    coord2.seed([p1])
    coord2.announce()
    await coord2.flush()
    expect(coord2.snapshot().siblingCount).toBe(1)

    await coord2.convertFolder()
    await coord2.flush()
    expect(coord2.snapshot().phase).toBe('complete')
    expect(coord2.snapshot().siblingCount).toBe(0)
    expect(coord2.snapshot().siblingFolder).toBeUndefined()
    coord2.dispose()
    coordinator.dispose()
  })

  it('does not enqueue or announce when convertFolder finds no remaining siblings or manager is busy', async () => {
    const folder = await mkdtemp(join(workRoot, 'empty-siblings-'))
    const outDir = join(folder, 'out')
    await mkdir(outDir, { recursive: true })
    const fileA = join(folder, 'only.heic')
    await copyFile(fixture, fileA)

    const { manager } = createTestManager(outDir)
    const coordinator = new CliSessionCoordinator({
      getManager: () => manager,
      onStateChange: () => {},
      onRequestUi: () => {},
      onErrorNotify: () => {},
      listSiblings: async () => [],
    })

    coordinator.siblingFolder = folder
    coordinator.siblingCount = 1
    coordinator.phase = 'complete'
    await coordinator.convertFolder()
    expect(coordinator.pending).toHaveLength(0)
    expect(coordinator.phase).toBe('complete')

    // Busy guard
    coordinator.siblingFolder = folder
    coordinator.siblingCount = 1
    manager.state.running = true
    await coordinator.convertFolder()
    expect(coordinator.pending).toHaveLength(0)
    manager.state.running = false
    coordinator.dispose()
  })

  it('prevents auto-quit and cancels hide countdown while convertFolder() is awaiting listSiblings', async () => {
    const folder = await mkdtemp(join(workRoot, 'preparing-folder-'))
    const outDir = join(folder, 'out')
    await mkdir(outDir, { recursive: true })
    const fileA = join(folder, 'a.heic')
    const fileB = join(folder, 'b.heic')
    await copyFile(fixture, fileA)
    await copyFile(fixture, fileB)

    const { manager } = createTestManager(outDir)
    let resolveSiblings!: (files: string[]) => void
    const siblingsPromise = new Promise<string[]>(r => { resolveSiblings = r })
    const stateChanges: QuickProgressState['phase'][] = []
    let coordinator!: CliSessionCoordinator
    coordinator = new CliSessionCoordinator({
      getManager: () => manager,
      onStateChange: () => stateChanges.push(coordinator.snapshot().phase),
      onRequestUi: () => {},
      onErrorNotify: () => {},
      listSiblings: () => siblingsPromise,
    })

    coordinator.seed([fileA])
    coordinator.announce()
    await coordinator.flush()
    expect(coordinator.canAutoQuit()).toBe(true)
    expect(coordinator.isIdleForWindowClose()).toBe(true)

    stateChanges.length = 0
    const convertingFolder = coordinator.convertFolder()

    // While awaiting listSiblings, canAutoQuit() and isIdleForWindowClose() must be false
    // and snapshot().phase must leave 'complete' so QuickProgressWindow clears its 8s timer.
    expect(coordinator.canAutoQuit()).toBe(false)
    expect(coordinator.isIdleForWindowClose()).toBe(false)
    expect(coordinator.snapshot().phase).toBe('scanning')
    expect(stateChanges[0]).toBe('scanning')

    resolveSiblings([])
    await convertingFolder

    // Once listSiblings resolves empty, preparingFolder resets cleanly in finally.
    expect(coordinator.canAutoQuit()).toBe(true)
    expect(coordinator.isIdleForWindowClose()).toBe(true)
    expect(coordinator.snapshot().phase).toBe('complete')
    coordinator.dispose()
  })

  it('preserves quickIds across multi-select stragglers while active and resets 700ms debounce cleanly', async () => {
    vi.useFakeTimers()
    const folder = await mkdtemp(join(workRoot, 'burst-'))
    const outDir = join(folder, 'out')
    await mkdir(outDir, { recursive: true })
    const file1 = join(folder, 'b1.heic')
    const file2 = join(folder, 'b2.heic')
    const file3 = join(folder, 'b3.heic')
    await copyFile(fixture, file1)
    await copyFile(fixture, file2)
    await copyFile(fixture, file3)

    const { manager } = createTestManager(outDir)
    const coordinator = new CliSessionCoordinator({
      getManager: () => manager,
      onStateChange: () => {},
      onRequestUi: () => {},
      onErrorNotify: () => {},
    })

    coordinator.enqueue([file1])
    await vi.advanceTimersByTimeAsync(500)
    expect(manager.state.photos).toHaveLength(0)
    // Straggler arrives at 500ms -> resets 700ms debounce so flush hasn't fired at 700ms total.
    coordinator.enqueue([file2])
    await vi.advanceTimersByTimeAsync(300)
    expect(manager.state.photos).toHaveLength(0)

    await vi.advanceTimersByTimeAsync(450)
    await vi.waitFor(() => expect(coordinator.snapshot().phase).toBe('complete'))
    expect(coordinator.snapshot().photos).toHaveLength(2)

    // Arriving while phase !== 'complete' keeps existing quickIds intact.
    coordinator.phase = 'converting'
    coordinator.session = true
    const beforeCount = coordinator.quickIds.size
    coordinator.enqueue([file3])
    expect(coordinator.quickIds.size).toBe(beforeCount)
    expect(coordinator.pending).toEqual([file3])
    expect(coordinator.canAutoQuit()).toBe(false)
    expect(coordinator.isIdleForWindowClose()).toBe(false)

    coordinator.pending = []
    coordinator.phase = 'complete'
    expect(coordinator.canAutoQuit()).toBe(true)
    expect(coordinator.isIdleForWindowClose()).toBe(true)
    coordinator.dispose()
  })

  it('serializes flush() while awaiting countSiblingsFn so a second enqueue() does not race into manager.start()', async () => {
    vi.useFakeTimers()
    const folder = await mkdtemp(join(workRoot, 'flush-lock-'))
    const outDir = join(folder, 'out')
    await mkdir(outDir, { recursive: true })
    const fileA = join(folder, 'first.heic')
    const fileB = join(folder, 'second.heic')
    await copyFile(fixture, fileA)
    await copyFile(fixture, fileB)

    const { manager, startSpy } = createTestManager(outDir)
    let activeStartCalls = 0
    let maxConcurrentStartCalls = 0
    const trackedStart = manager.start.bind(manager)
    manager.start = (async (...args: Parameters<ConversionManager['start']>) => {
      activeStartCalls++
      maxConcurrentStartCalls = Math.max(maxConcurrentStartCalls, activeStartCalls)
      try {
        return await trackedStart(...args)
      } finally {
        activeStartCalls--
      }
    }) as ConversionManager['start']

    let markCountStarted!: () => void
    const countStarted = new Promise<void>(r => { markCountStarted = r })
    let resolveCount!: (value: { folder: string; count: number }) => void
    const countPending = new Promise<{ folder: string; count: number }>(r => { resolveCount = r })
    const onErrorNotify = vi.fn()

    const coordinator = new CliSessionCoordinator({
      getManager: () => manager,
      onStateChange: () => {},
      onRequestUi: () => {},
      onErrorNotify,
      countSiblings: async () => {
        markCountStarted()
        return countPending
      },
    })

    coordinator.enqueue([fileA])
    await vi.advanceTimersByTimeAsync(700)
    await countStarted

    // Second enqueue and its debounce + busy-retry timers fire while flush() is awaiting countSiblingsFn.
    coordinator.enqueue([fileB])
    await vi.advanceTimersByTimeAsync(700)
    await vi.advanceTimersByTimeAsync(800)

    expect(startSpy.count).toBe(0)
    expect(manager.state.photos).toHaveLength(1)
    expect(coordinator.pending).toEqual([fileB])

    resolveCount({ folder, count: 1 })
    await vi.waitFor(() => expect(manager.state.photos[0]?.status).toBe('done'))
    expect(startSpy.count).toBe(1)
    expect(onErrorNotify).not.toHaveBeenCalled()

    // Remaining pending photo flushes and converts cleanly after the first flush() completes.
    await vi.advanceTimersByTimeAsync(700)
    await vi.waitFor(() => expect(coordinator.snapshot().phase).toBe('complete'))

    expect(maxConcurrentStartCalls).toBe(1)
    expect(startSpy.count).toBe(2)
    expect(onErrorNotify).not.toHaveBeenCalled()
    expect(manager.state.photos).toHaveLength(2)
    expect(manager.state.photos.every(p => p.status === 'done')).toBe(true)
    expect(coordinator.pending).toHaveLength(0)
    coordinator.dispose()
  })
})

describe('QuickProgressWindow security and silent auto-quit lifecycle', () => {
  it('denies permission requests and triggers onHidden on 8s auto-hide and manual hide()', async () => {
    vi.useFakeTimers()
    let permissionHandler: ((wc: unknown, perm: string, cb: (allowed: boolean) => void) => void) | undefined
    const closeListeners: Array<(event: { preventDefault: () => void }) => void> = []
    const closedListeners: Array<() => void> = []
    const mockBrowserWindow = {
      isDestroyed: () => false,
      setMenu: vi.fn(),
      setIcon: vi.fn(),
      setAppDetails: vi.fn(),
      on: vi.fn((event: string, listener: (...args: any[]) => void) => {
        if (event === 'close') closeListeners.push(listener)
        if (event === 'closed') closedListeners.push(listener)
      }),
      once: vi.fn(),
      show: vi.fn(),
      showInactive: vi.fn(),
      hide: vi.fn(),
      close: vi.fn(() => {
        let prevented = false
        const evt = { preventDefault: () => { prevented = true } }
        for (const fn of closeListeners) fn(evt)
        if (!prevented) for (const fn of closedListeners) fn()
      }),
      setProgressBar: vi.fn(),
      loadFile: vi.fn(async () => {}),
      loadURL: vi.fn(async () => {}),
      webContents: {
        setWindowOpenHandler: vi.fn(),
        on: vi.fn(),
        send: vi.fn(),
        session: {
          setPermissionRequestHandler: vi.fn((fn: typeof permissionHandler) => {
            permissionHandler = fn
          }),
        },
      },
    }

    vi.doMock('electron', () => ({
      BrowserWindow: vi.fn(function () { return mockBrowserWindow }),
      app: {
        isPackaged: true,
        getAppPath: () => process.cwd(),
        getPath: () => process.execPath,
      },
      nativeImage: {
        createFromPath: () => ({}),
      },
      screen: {
        getCursorScreenPoint: () => ({ x: 0, y: 0 }),
        getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
      },
    }))

    const { QuickProgressWindow } = await import('../src/main/quick-progress')
    let state: QuickProgressState = {
      phase: 'converting',
      photos: [{ id: '1', path: 'a.heic', name: 'a.heic', size: 10, status: 'converting' }],
      startedAt: Date.now(),
      finishedAt: 0,
      pending: false,
      theme: 'dark',
    }
    const onHidden = vi.fn()
    const popup = new QuickProgressWindow(() => state, () => false, onHidden)
    await popup.show()

    expect(mockBrowserWindow.webContents.session.setPermissionRequestHandler).toHaveBeenCalledTimes(1)
    const permCallback = vi.fn()
    permissionHandler?.({}, 'media', permCallback)
    expect(permCallback).toHaveBeenCalledWith(false)

    // Cancelled or errored batch does not auto-hide after 8s.
    state = {
      ...state,
      phase: 'complete',
      finishedAt: Date.now(),
      photos: [{ id: '1', path: 'a.heic', name: 'a.heic', size: 10, status: 'cancelled' }],
    }
    popup.update()
    await vi.advanceTimersByTimeAsync(9000)
    expect(mockBrowserWindow.hide).not.toHaveBeenCalled()
    expect(onHidden).not.toHaveBeenCalled()

    // Reset back to waiting then complete cleanly -> 8s auto-hide fires -> hides and invokes onHidden.
    state = { ...state, phase: 'waiting', photos: [{ id: '1', path: 'a.heic', name: 'a.heic', size: 10, status: 'queued' }] }
    popup.update()
    state = {
      ...state,
      phase: 'complete',
      finishedAt: Date.now(),
      photos: [{ id: '1', path: 'a.heic', name: 'a.heic', size: 10, status: 'done', outputPath: 'a.jpg' }],
    }
    popup.update()
    expect(onHidden).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(8000)
    expect(mockBrowserWindow.hide).toHaveBeenCalledTimes(1)
    expect(onHidden).toHaveBeenCalledTimes(1)

    // Explicit hide() also triggers onHidden.
    popup.hide()
    expect(onHidden).toHaveBeenCalledTimes(2)

    // close() closes popup cleanly without triggering hide() or onHidden() again even if isQuitting() is false.
    popup.close()
    expect(mockBrowserWindow.close).toHaveBeenCalledTimes(1)
    expect(onHidden).toHaveBeenCalledTimes(2)
    expect(popup.window).toBeNull()
  })
})
