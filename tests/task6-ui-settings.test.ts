import { describe, expect, it } from 'vitest'
import { defaults, type Photo, type QuickProgressState, type Settings } from '../src/shared/types'
import { resolveSettingsUpdate } from '../src/main/settings'
import {
  applyRangeSelection,
  buildBatchSummary,
  filterVisiblePhotos,
  formatFailedFilesText,
  warningStatusLabel,
} from '../src/renderer/src/queue-helpers'
import {
  buildQuickSubtitle,
  reduceQuickProgressState,
  type QuickProgressViewModel,
} from '../src/renderer/src/quick-progress-helpers'

function makePhoto(overrides: Partial<Photo> = {}): Photo {
  return {
    id: overrides.id ?? 'p1',
    path: overrides.path ?? 'C:\\Photos\\IMG_0001.heic',
    name: overrides.name ?? 'IMG_0001.heic',
    size: overrides.size ?? 1024,
    status: overrides.status ?? 'queued',
    ...overrides,
  }
}

describe('settings lock policy during active conversion/scan', () => {
  it('allows theme, silentMode, and autoCheckUpdates to update while locked and preserves conversion fields', () => {
    const current: Settings = {
      ...defaults,
      quality: 88,
      outputMode: 'custom',
      outputPath: 'D:\\Exports',
      prefix: 'trip_',
      theme: 'dark',
      silentMode: true,
      autoCheckUpdates: true,
    }
    const updated = resolveSettingsUpdate(
      current,
      { ...current, theme: 'light', silentMode: false, autoCheckUpdates: false },
      true
    )
    expect(updated.theme).toBe('light')
    expect(updated.silentMode).toBe(false)
    expect(updated.autoCheckUpdates).toBe(false)
    expect(updated.quality).toBe(88)
    expect(updated.outputPath).toBe('D:\\Exports')
    expect(updated.prefix).toBe('trip_')
  })

  it.each<[keyof Settings, unknown]>([
    ['quality', 75],
    ['outputMode', 'custom'],
    ['outputPath', 'D:\\Other'],
    ['conflict', 'overwrite'],
    ['recursive', true],
    ['preserveMetadata', false],
    ['preserveTimestamps', false],
    ['recycleOriginals', true],
    ['prefix', 'new_'],
    ['suffix', '_v2'],
    ['concurrency', 4],
  ])('throws Conversion settings are locked during conversion when %s changes while locked', (key, value) => {
    const current: Settings = { ...defaults }
    expect(() =>
      resolveSettingsUpdate(current, { ...current, [key]: value }, true)
    ).toThrow('Conversion settings are locked during conversion.')
  })

  it('allows conversion-affecting fields to update when unlocked', () => {
    const updated = resolveSettingsUpdate(defaults, { ...defaults, quality: 72, conflict: 'rename' }, false)
    expect(updated.quality).toBe(72)
    expect(updated.conflict).toBe('rename')
  })
})

describe('queue helpers: warningStatusLabel, skipped filter, and Shift-Click selection', () => {
  it('distinguishes metadata, unchanged JPEG, Recycle Bin, HDR, and generic warnings', () => {
    expect(
      warningStatusLabel(
        makePhoto({
          status: 'done',
          warning: 'Some metadata could not be preserved: GPSLatitude. Original kept.',
        })
      )
    ).toBe('Check metadata')

    expect(
      warningStatusLabel(
        makePhoto({
          status: 'done',
          warning: 'JPEG saved, but photo orientation could not be verified. Original kept.',
        })
      )
    ).toBe('Check metadata')

    expect(
      warningStatusLabel(
        makePhoto({
          status: 'done',
          copiedUnchanged: true,
          warning:
            'JPEG copied unchanged, including existing metadata. Metadata removal applies only to HEIC/HEIF conversion. Original kept.',
        })
      )
    ).toBe('Copied unchanged')

    expect(
      warningStatusLabel(
        makePhoto({
          status: 'done',
          warning: 'JPEG saved. The original could not be moved to the Recycle Bin.',
        })
      )
    ).toBe('Original kept')

    expect(
      warningStatusLabel(
        makePhoto({
          status: 'done',
          warning: 'HDR HEIC converted to standard dynamic range (SDR) JPEG.',
        })
      )
    ).toBe('HDR to SDR')

    expect(
      warningStatusLabel(
        makePhoto({
          status: 'done',
          warning: 'Unexpected minor condition.',
        })
      )
    ).toBe('Notice')

    expect(warningStatusLabel(makePhoto({ status: 'done' }))).toBe('Saved')
  })

  it('filters skipped photos under the skipped tab and supports search query', () => {
    const list = [
      makePhoto({ id: '1', name: 'a.heic', status: 'queued' }),
      makePhoto({ id: '2', name: 'b.heic', status: 'done' }),
      makePhoto({ id: '3', name: 'c.heic', status: 'skipped' }),
      makePhoto({ id: '4', name: 'd.heic', status: 'skipped' }),
      makePhoto({ id: '5', name: 'e.heic', status: 'error' }),
    ]
    expect(filterVisiblePhotos(list, 'skipped', '').map(p => p.id)).toEqual(['3', '4'])
    expect(filterVisiblePhotos(list, 'skipped', 'd.').map(p => p.id)).toEqual(['4'])
    expect(filterVisiblePhotos(list, 'all', '').map(p => p.id)).toEqual(['1', '2', '3', '4', '5'])
  })

  it('selects contiguous forward and backward ranges while preserving anchorId across Shift-Clicks', () => {
    const visible = ['0', '1', '2', '3', '4'].map(id => makePhoto({ id }))
    let selected = new Set<string>()
    let anchor: string | null = null

    // Plain click on row 1 sets anchor=1
    ;({ next: selected, nextAnchor: anchor } = applyRangeSelection(selected, visible, '1', false, anchor))
    expect([...selected]).toEqual(['1'])
    expect(anchor).toBe('1')

    // Shift+Click on row 3 selects 1..3 and keeps anchor=1
    ;({ next: selected, nextAnchor: anchor } = applyRangeSelection(selected, visible, '3', true, anchor))
    expect(selected).toEqual(new Set(['1', '2', '3']))
    expect(anchor).toBe('1')

    // Shift+Click on row 0 uses preserved anchor=1 (not last selected 3) and adds 0..1
    ;({ next: selected, nextAnchor: anchor } = applyRangeSelection(selected, visible, '0', true, anchor))
    expect(selected).toEqual(new Set(['0', '1', '2', '3']))
    expect(anchor).toBe('1')

    // Backward range from row 4 -> Shift+Click row 2 when anchor is null falls back to last selected
    const fallback = applyRangeSelection(new Set(['4']), visible, '2', true, null)
    expect(fallback.next).toEqual(new Set(['2', '3', '4']))
    expect(fallback.nextAnchor).toBeNull()
  })
})

describe('QuickProgress helpers: frozen completed session and combined subtitle', () => {
  const baseComplete: QuickProgressState = {
    phase: 'complete',
    photos: [
      makePhoto({ id: 'a', status: 'done', outputPath: 'a.jpg' }),
      makePhoto({ id: 'b', status: 'done', outputPath: 'b.jpg' }),
    ],
    startedAt: 1000,
    finishedAt: 2500,
    pending: false,
    theme: 'dark',
    siblingCount: 3,
    siblingFolder: 'C:\\Photos',
  }

  it('freezes completed snapshot keyed by startedAt when main queue clears and resets on new session', () => {
    let model: QuickProgressViewModel = { live: { ...baseComplete, phase: 'converting', finishedAt: 0 }, frozenComplete: null }

    // Transition to complete captures snapshot
    model = reduceQuickProgressState(model, baseComplete)
    expect(model.frozenComplete?.photos).toHaveLength(2)

    // Clearing main app queue emits complete with same startedAt and 0 photos -> frozen snapshot preserved
    model = reduceQuickProgressState(model, { ...baseComplete, photos: [], theme: 'light' })
    expect(model.frozenComplete?.photos).toHaveLength(2)
    expect(model.frozenComplete?.theme).toBe('light')

    // New session starts (phase !== complete) -> frozen snapshot cleared
    model = reduceQuickProgressState(model, { ...baseComplete, phase: 'waiting', photos: [], startedAt: 5000, finishedAt: 0 })
    expect(model.frozenComplete).toBeNull()

    // Instant completion of a new session (different startedAt) replaces any stale frozen snapshot
    model = reduceQuickProgressState(model, baseComplete)
    model = reduceQuickProgressState(model, {
      ...baseComplete,
      startedAt: 9000,
      photos: [makePhoto({ id: 'c', status: 'done' })],
    })
    expect(model.frozenComplete?.startedAt).toBe(9000)
    expect(model.frozenComplete?.photos).toHaveLength(1)
  })

  it('combines inputDiagnosticSummary and siblingCount in subtitle without losing siblingCount', () => {
    const state: QuickProgressState = {
      ...baseComplete,
      photos: [
        makePhoto({
          id: 'jpg1',
          status: 'done',
          copiedUnchanged: true,
          inputDiagnostic: {
            code: 'FORMAT_MISMATCH',
            detectedFormat: 'JPEG',
            expectedFormat: 'HEIC/HEIF',
            signature: 'FF D8 FF',
            recommendation: 'Copy unchanged',
          },
        }),
      ],
      siblingCount: 4,
    }
    const subtitle = buildQuickSubtitle(state, {})
    expect(subtitle).toContain('1 JPG copy saved without recompression')
    expect(subtitle).toContain('4 more in folder')
  })
})

describe('buildBatchSummary', () => {
  it('separates saved warnings (like HDR to SDR) from real failures and groups breakdown items', () => {
    const summary = buildBatchSummary(
      [
        makePhoto({ id: '1', status: 'done', size: 2000, outputSize: 1200 }),
        makePhoto({
          id: '2',
          status: 'done',
          size: 3000,
          outputSize: 1800,
          warning: 'HDR HEIC converted to standard dynamic range (SDR) JPEG.',
        }),
        makePhoto({
          id: '3',
          status: 'done',
          size: 2500,
          outputSize: 1500,
          warning: 'HDR HEIC converted to standard dynamic range (SDR) JPEG.',
        }),
        makePhoto({ id: '4', status: 'skipped', size: 1500 }),
      ],
      6400
    )

    expect(summary.total).toBe(4)
    expect(summary.saved).toBe(3)
    expect(summary.skipped).toBe(1)
    expect(summary.warnings).toBe(2)
    expect(summary.errors).toBe(0)
    expect(summary.inputBytes).toBe(7500)
    expect(summary.outputBytes).toBe(4500)
    expect(summary.outcome).toBe('notes')
    expect(summary.headline).toBe('Conversion complete with notes')
    expect(summary.breakdown).toEqual([
      {
        kind: 'warning',
        label: 'HDR to SDR',
        detail: 'HDR HEIC converted to standard dynamic range (SDR) JPEG.',
        count: 2,
      },
    ])
  })

  it('reports real errors before warnings and identifies stopped runs cleanly', () => {
    const mixed = buildBatchSummary(
      [
        makePhoto({ id: '1', status: 'done', size: 1000, outputSize: 800, warning: 'HDR HEIC converted to standard dynamic range (SDR) JPEG.' }),
        makePhoto({ id: '2', status: 'error', name: 'bad.heic', path: 'D:\\Photos\\bad.heic', size: 1000, error: 'Could not read HEIC photo.' }),
      ],
      3000
    )
    expect(mixed.outcome).toBe('errors')
    expect(mixed.headline).toBe('Conversion finished with errors')
    expect(mixed.breakdown.map(item => item.kind)).toEqual(['error', 'warning'])
    expect(mixed.failedFiles).toEqual([
      { id: '2', name: 'bad.heic', path: 'D:\\Photos\\bad.heic', error: 'Could not read HEIC photo.' },
    ])
    expect(formatFailedFilesText(mixed.failedFiles)).toBe('bad.heic | Could not read HEIC photo. | D:\\Photos\\bad.heic')

    const stopped = buildBatchSummary([makePhoto({ id: '3', status: 'cancelled' })], 1200)
    expect(stopped.outcome).toBe('stopped')
    expect(stopped.stopped).toBe(1)
    expect(stopped.failedFiles).toEqual([])
  })
})
