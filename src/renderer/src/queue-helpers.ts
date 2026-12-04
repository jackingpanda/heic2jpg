import type { Photo, Status } from '../../shared/types'

export const statusLabels: Record<Status, string> = {
  queued: 'Ready',
  converting: 'Converting',
  done: 'Saved',
  error: 'Failed',
  skipped: 'Skipped',
  cancelled: 'Stopped',
}

export interface BatchBreakdownItem {
  kind: 'warning' | 'error'
  label: string
  detail: string
  count: number
}

export interface BatchFailedFile {
  id: string
  name: string
  path: string
  error: string
}

export interface BatchSummary {
  total: number
  saved: number
  skipped: number
  stopped: number
  errors: number
  warnings: number
  inputBytes: number
  outputBytes: number
  elapsedMs: number
  outcome: 'success' | 'notes' | 'stopped' | 'errors'
  headline: string
  breakdown: BatchBreakdownItem[]
  failedFiles: BatchFailedFile[]
}

/** Formats failed files and their errors as plain lines for clipboard copying. */
export function formatFailedFilesText(failedFiles: readonly BatchFailedFile[]): string {
  return failedFiles.map(file => `${file.name} | ${file.error} | ${file.path}`).join('\n')
}

/** Summarizes a completed batch from real photo results without inventing counts. */
export function buildBatchSummary(batch: readonly Photo[], elapsedMs: number): BatchSummary {
  let saved = 0
  let skipped = 0
  let stopped = 0
  let errors = 0
  let warnings = 0
  let inputBytes = 0
  let outputBytes = 0
  const grouped = new Map<string, BatchBreakdownItem>()
  const failedFiles: BatchFailedFile[] = []

  for (const photo of batch) {
    if (photo.status === 'done') {
      saved++
      inputBytes += photo.size
      if (photo.outputSize) outputBytes += photo.outputSize
    } else if (photo.status === 'skipped') {
      skipped++
    } else if (photo.status === 'cancelled') {
      stopped++
    } else if (photo.status === 'error') {
      errors++
      const detail = photo.error || 'Conversion failed.'
      failedFiles.push({ id: photo.id, name: photo.name, path: photo.path, error: detail })
      const key = `error:${detail}`
      const existing = grouped.get(key)
      if (existing) existing.count++
      else grouped.set(key, { kind: 'error', label: 'Failed', detail, count: 1 })
    }

    if (photo.status !== 'error' && photo.warning) {
      warnings++
      const label = warningStatusLabel(photo)
      const detail = photo.warning
      const key = `warning:${detail}`
      const existing = grouped.get(key)
      if (existing) existing.count++
      else grouped.set(key, { kind: 'warning', label, detail, count: 1 })
    }
  }

  const breakdown = [...grouped.values()].sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'error' ? -1 : 1
    return b.count - a.count
  })

  let outcome: BatchSummary['outcome'] = 'success'
  let headline = saved > 0 ? 'Conversion complete' : 'Nothing new to convert'
  if (errors > 0) {
    outcome = 'errors'
    headline = saved > 0 ? 'Conversion finished with errors' : 'Conversion failed'
  } else if (stopped > 0) {
    outcome = 'stopped'
    headline = 'Conversion stopped'
  } else if (warnings > 0) {
    outcome = 'notes'
    headline = 'Conversion complete with notes'
  }

  return {
    total: batch.length,
    saved,
    skipped,
    stopped,
    errors,
    warnings,
    inputBytes,
    outputBytes,
    elapsedMs: Math.max(0, elapsedMs),
    outcome,
    headline,
    breakdown,
    failedFiles,
  }
}

/** Maps a photo's warning text or conversion status to a concise status column label. */
export function warningStatusLabel(photo: Pick<Photo, 'status' | 'warning' | 'copiedUnchanged'>): string {
  const warning = photo.warning
  if (!warning) return statusLabels[photo.status]
  if (photo.copiedUnchanged || /copied unchanged/i.test(warning)) return 'Copied unchanged'
  if (/recycle bin/i.test(warning)) return 'Original kept'
  if (/metadata|orientation/i.test(warning)) return 'Check metadata'
  if (/\bHDR\b|standard dynamic range/i.test(warning)) return 'HDR to SDR'
  return 'Notice'
}

/** Filters queue photos by active tab and case-insensitive filename query. */
export function filterVisiblePhotos(photos: readonly Photo[], filter: string, query: string): Photo[] {
  const needle = query.toLowerCase()
  return photos.filter(photo => {
    const match =
      filter === 'all' ||
      (filter === 'ready' && (photo.status === 'queued' || photo.status === 'cancelled')) ||
      (filter === 'saved' && photo.status === 'done') ||
      (filter === 'skipped' && photo.status === 'skipped') ||
      (filter === 'issues' && (photo.status === 'error' || Boolean(photo.warning)))
    return match && photo.name.toLowerCase().includes(needle)
  })
}

/** Computes the next selection set and anchor ID for plain or Shift-Click row selection. */
export function applyRangeSelection(
  previous: ReadonlySet<string>,
  visible: readonly Pick<Photo, 'id'>[],
  id: string,
  shift: boolean,
  anchorId: string | null
): { next: Set<string>; nextAnchor: string | null } {
  const end = visible.findIndex(photo => photo.id === id)
  if (shift && end >= 0) {
    const anchorKey = anchorId ?? [...previous].at(-1) ?? null
    const anchor = anchorKey ? visible.findIndex(photo => photo.id === anchorKey) : -1
    if (anchor >= 0) {
      const next = new Set(previous)
      for (let i = Math.min(anchor, end); i <= Math.max(anchor, end); i++) next.add(visible[i].id)
      return { next, nextAnchor: anchorId }
    }
  }
  const next = new Set(previous)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  return { next, nextAnchor: id }
}
