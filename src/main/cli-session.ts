import { opendir } from 'node:fs/promises'
import { dirname, extname, resolve as resolvePath } from 'node:path'
import type { QuickProgressState } from '../shared/types'
import type { ConversionManager } from './manager'

/** Lists regular `.heic`/`.heif` files directly inside `folder`, excluding normalized `excludePaths`. */
export async function listSiblingHeic(folder: string, excludePaths: Set<string>): Promise<string[]> {
  try {
    const dir = await opendir(folder)
    const files: string[] = []
    for await (const entry of dir) {
      if (entry.isFile() && /\.hei[cf]$/i.test(extname(entry.name))) {
        const full = resolvePath(folder, entry.name)
        if (!excludePaths.has(full.toLowerCase())) files.push(full)
      }
    }
    return files
  } catch {
    return []
  }
}

export async function countSiblingHeic(filePath: string): Promise<{ folder: string; count: number }> {
  const folder = dirname(filePath)
  const targetFile = resolvePath(filePath).toLowerCase()
  const siblings = await listSiblingHeic(folder, new Set([targetFile]))
  return { folder, count: siblings.length }
}

export interface CliSessionDeps {
  getManager: () => ConversionManager | undefined
  onStateChange: () => void
  onRequestUi: (silentMode: boolean) => void
  onErrorNotify: (title: string, message: string) => void
  countSiblings?: (filePath: string) => Promise<{ folder: string; count: number }>
  listSiblings?: (folder: string, excludePaths: Set<string>) => Promise<string[]>
  debounceMs?: number
  busyRetryMs?: number
}

/** Coordinates Explorer CLI quick-convert bursts, sibling folder follow-ups, and cancellations. */
export class CliSessionCoordinator {
  pending: string[] = []
  phase: QuickProgressState['phase'] = 'waiting'
  quickIds = new Set<string>()
  startedAt = Date.now()
  finishedAt = 0
  message?: string
  session = false
  siblingFolder?: string
  siblingCount = 0

  private timer?: ReturnType<typeof setTimeout>
  private cancelEpoch = 0
  private sessionId = 0
  private suppressSiblingPrompt = false
  private preparingFolder = false
  private flushing = false
  private readonly countSiblingsFn: (filePath: string) => Promise<{ folder: string; count: number }>
  private readonly listSiblingsFn: (folder: string, excludePaths: Set<string>) => Promise<string[]>
  private readonly debounceMs: number
  private readonly busyRetryMs: number

  constructor(private readonly deps: CliSessionDeps) {
    this.countSiblingsFn = deps.countSiblings ?? countSiblingHeic
    this.listSiblingsFn = deps.listSiblings ?? listSiblingHeic
    this.debounceMs = deps.debounceMs ?? 700
    this.busyRetryMs = deps.busyRetryMs ?? 800
  }

  seed(paths: string[]): void {
    if (paths.length) this.pending.push(...paths)
  }

  enqueue(paths: string[], delayMs = this.debounceMs): void {
    if (!paths.length) return
    this.pending.push(...paths)
    this.announce()
    this.scheduleFlush(delayMs)
  }

  scheduleFlush(delayMs = this.debounceMs): void {
    clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.flush()
    }, delayMs)
  }

  snapshot(): QuickProgressState {
    const manager = this.deps.getManager()
    const photos = manager ? manager.state.photos.filter(photo => this.quickIds.has(photo.id)) : []
    const stopping = Boolean(manager?.state.stopping && this.phase === 'converting')
    const phase = this.preparingFolder ? 'scanning' : stopping ? 'stopping' : this.phase
    return {
      phase,
      photos,
      startedAt: this.startedAt,
      finishedAt: this.finishedAt,
      pending: this.pending.length > 0,
      theme: manager?.state.settings.theme ?? 'dark',
      message: this.message,
      siblingCount: this.siblingCount,
      siblingFolder: this.siblingFolder,
    }
  }

  announce(options?: { suppressSiblingPrompt?: boolean }): void {
    const manager = this.deps.getManager()
    if (!manager) return
    if (!this.session || this.phase === 'complete') {
      this.sessionId++
      this.quickIds = new Set()
      this.startedAt = Date.now()
      this.finishedAt = 0
      this.message = undefined
      this.phase = 'waiting'
      this.session = true
      this.siblingFolder = undefined
      this.siblingCount = 0
      this.suppressSiblingPrompt = Boolean(options?.suppressSiblingPrompt)
    } else if (options?.suppressSiblingPrompt === false) {
      this.suppressSiblingPrompt = false
    }
    this.deps.onRequestUi(manager.state.settings.silentMode)
    this.deps.onStateChange()
  }

  private markCancelled(manager: ConversionManager, targetIds: Set<string>): void {
    for (const photo of manager.state.photos) {
      if (targetIds.has(photo.id) && photo.status === 'queued') photo.status = 'cancelled'
    }
    manager.publish(true)
  }

  async flush(): Promise<void> {
    const manager = this.deps.getManager()
    if (!manager || !this.pending.length) return
    if (this.flushing || manager.state.running || manager.state.scanning) {
      this.deps.onStateChange()
      this.scheduleFlush(this.busyRetryMs)
      return
    }
    const incoming = this.pending
    this.pending = []
    const cancelEpoch = this.cancelEpoch
    const sessionId = this.sessionId
    this.flushing = true
    try {
      this.phase = 'scanning'
      this.message = undefined
      this.deps.onStateChange()
      const requested = await manager.add(incoming, true)
      const requestedSet = new Set(requested)
      if (cancelEpoch !== this.cancelEpoch || sessionId !== this.sessionId) {
        this.markCancelled(manager, requestedSet)
        return
      }
      for (const id of requested) this.quickIds.add(id)
      const ready = manager.state.photos
        .filter(p => requestedSet.has(p.id) && p.status === 'queued')
        .map(p => p.id)
      const readySet = new Set(ready)
      if (!this.suppressSiblingPrompt && this.quickIds.size === 1 && incoming.length === 1 && requested.length === 1 && !this.pending.length) {
        const firstPhoto = manager.state.photos.find(p => p.id === requested[0])
        if (firstPhoto) {
          const { folder, count } = await this.countSiblingsFn(firstPhoto.path)
          // Re-check cancellation and session identity after awaiting directory traversal.
          if (cancelEpoch !== this.cancelEpoch || sessionId !== this.sessionId) {
            this.markCancelled(manager, readySet)
            return
          }
          if (count > 0 && !this.pending.length) {
            this.siblingFolder = folder
            this.siblingCount = count
          } else {
            this.siblingFolder = undefined
            this.siblingCount = 0
          }
        }
      } else {
        this.siblingFolder = undefined
        this.siblingCount = 0
      }
      if (ready.length) {
        this.phase = 'converting'
        this.deps.onStateChange()
        await manager.start(ready, true)
      } else if (!requested.length) {
        this.message = manager.state.scanWarnings[0] || 'No HEIC photos were found in this selection.'
      }
    } catch (error) {
      if (cancelEpoch === this.cancelEpoch && sessionId === this.sessionId) {
        this.message = (error as Error).message
        this.deps.onErrorNotify('Could not convert selection', this.message)
      }
    } finally {
      this.flushing = false
      if (sessionId === this.sessionId) {
        this.phase = this.pending.length ? 'waiting' : 'complete'
        this.finishedAt = Date.now()
        this.deps.onStateChange()
      }
      if (this.pending.length) {
        this.scheduleFlush(this.debounceMs)
      }
    }
  }

  cancel(): void {
    this.cancelEpoch++
    const manager = this.deps.getManager()
    // A queued Explorer selection must not cancel unrelated work in the main app.
    const active = Boolean(manager?.state.batchIds.some(id => this.quickIds.has(id)))
    if (manager && active && manager.state.running) manager.cancel()
    this.pending = []
    clearTimeout(this.timer)
    this.timer = undefined
    if (!active || !manager?.state.running) {
      this.phase = 'complete'
      this.finishedAt = Date.now()
      this.message = 'Queued selection cancelled. Your originals are unchanged.'
    }
    this.deps.onStateChange()
  }

  async convertFolder(): Promise<void> {
    const manager = this.deps.getManager()
    if (!manager || this.preparingFolder || !this.siblingFolder || manager.state.running || manager.state.scanning) return
    const target = this.siblingFolder
    const sessionId = this.sessionId
    const cancelEpoch = this.cancelEpoch
    const trackedPaths = new Set(
      manager.state.photos
        .filter(p => this.quickIds.has(p.id))
        .map(p => resolvePath(p.path).toLowerCase())
    )
    this.preparingFolder = true
    this.siblingCount = 0
    this.siblingFolder = undefined
    this.deps.onStateChange()
    try {
      const siblings = await this.listSiblingsFn(target, trackedPaths)
      if (!siblings.length || cancelEpoch !== this.cancelEpoch || sessionId !== this.sessionId || manager.state.running || manager.state.scanning) {
        return
      }
      this.pending.push(...siblings)
      this.preparingFolder = false
      this.announce({ suppressSiblingPrompt: true })
      this.scheduleFlush(100)
    } finally {
      this.preparingFolder = false
      this.deps.onStateChange()
    }
  }

  canAutoQuit(): boolean {
    return !this.preparingFolder && !this.pending.length && this.phase === 'complete'
  }

  isIdleForWindowClose(): boolean {
    return !this.preparingFolder && !this.pending.length && (!this.session || this.phase === 'complete')
  }

  dispose(): void {
    clearTimeout(this.timer)
    this.timer = undefined
  }
}
