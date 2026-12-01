import type { Photo, Status } from '../../shared/types'

export const statusLabels: Record<Status, string> = {
  queued: 'Ready',
  converting: 'Converting',
  done: 'Saved',
  error: 'Needs attention',
  skipped: 'Skipped',
  cancelled: 'Stopped',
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
