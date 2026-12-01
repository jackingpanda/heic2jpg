import { inputDiagnosticSummary } from '../../shared/input-diagnostics'
import type { QuickProgressState } from '../../shared/types'

export interface QuickProgressViewModel {
  live: QuickProgressState
  frozenComplete: QuickProgressState | null
}

/**
 * Freezes a completed quick-progress snapshot by session startedAt so clearing the main queue
 * does not wipe finished popup statistics, while resetting as soon as a new session begins.
 */
export function reduceQuickProgressState(
  current: QuickProgressViewModel,
  next: QuickProgressState
): QuickProgressViewModel {
  if (next.phase !== 'complete') {
    return { live: next, frozenComplete: null }
  }
  if (current.frozenComplete && current.frozenComplete.startedAt === next.startedAt) {
    return {
      live: next,
      frozenComplete:
        current.frozenComplete.theme === next.theme
          ? current.frozenComplete
          : { ...current.frozenComplete, theme: next.theme },
    }
  }
  return { live: next, frozenComplete: next }
}

/** Builds the subtitle shown in QuickProgress, keeping siblingCount alongside diagnostics. */
export function buildQuickSubtitle(
  state: QuickProgressState,
  options: { error?: string; activeStage?: string }
): string {
  if (options.error) return options.error
  if (state.message) return state.message
  const complete = state.phase === 'complete'
  if (complete) {
    const siblingNotice =
      state.siblingCount && state.siblingCount > 0 ? `${state.siblingCount} more in folder` : ''
    const diagnostic = inputDiagnosticSummary(state.photos)
    if (diagnostic) {
      return [diagnostic, siblingNotice].filter(Boolean).join(' · ')
    }
    const done = state.photos.filter(p => p.status === 'done').length
    const skipped = state.photos.filter(p => p.status === 'skipped').length
    const failed = state.photos.filter(p => p.status === 'error' || p.warning).length
    const stopped = state.photos.filter(p => p.status === 'cancelled').length
    return [
      done ? `${done} saved` : '',
      skipped ? `${skipped} skipped` : '',
      failed ? `${failed} to review` : '',
      stopped ? `${stopped} stopped` : '',
      siblingNotice,
    ]
      .filter(Boolean)
      .join(' · ')
  }
  if (state.phase === 'scanning') return 'Looking for HEIC and HEIF files…'
  if (state.phase === 'waiting') return 'Preparing your selection or waiting for the current batch.'
  return options.activeStage || 'Preparing the next photo…'
}
