import { HelpCenter } from './HelpCenter'
import { inputDiagnosticSummary } from '../../shared/input-diagnostics'
import logo from '../../../resources/icon.svg'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { ArrowDown, Check, CheckCheck, ChevronDown, CircleAlert, Copy, FileImage, Folder, FolderOpen, HardDrive, Info, LoaderCircle, Maximize2, Minus, Moon, Plus, RotateCcw, Search, Settings2, ShieldCheck, SlidersHorizontal, Square, Sun, Trash2, Upload, X } from 'lucide-react'
import { version } from '../../../package.json'
import { defaults, type Photo, type Settings, type Snapshot } from '../../shared/types'
import { applyRangeSelection, buildBatchSummary, filterVisiblePhotos, formatFailedFilesText, warningStatusLabel } from './queue-helpers'

const api = window.desktop
const initial: Snapshot = { photos: [], settings: defaults, running: false, stopping: false, scanning: false, batchIds: [], startedAt: 0, finishedAt: 0, contextMenu: false, packaged: false, scanWarnings: [] }
function size(bytes: number): string { return bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB` }
function duration(ms: number): string { const seconds = Math.max(0, Math.floor(ms / 1000)); return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s` }

function StatusIcon({ photo }: { photo: Photo }) {
  if (photo.status === 'converting') return <LoaderCircle className="spin" size={14} />
  if (photo.status === 'done' && !photo.warning) return <Check size={14} />
  if (photo.status === 'error' || photo.warning) return <CircleAlert size={14} />
  if (photo.status === 'queued') return <span className="status-dot" />
  return <Minus size={14} />
}
function Toggle({ checked, onChange, label, detail, disabled = false }: { checked: boolean; onChange: (value: boolean) => void; label: string; detail?: string; disabled?: boolean }) {
  return <label className={`toggle-row ${disabled ? 'muted' : ''}`}><span><span className="toggle-label">{label}</span>{detail && <span className="toggle-detail">{detail}</span>}</span><input type="checkbox" role="switch" checked={checked} disabled={disabled} onChange={e => onChange(e.target.checked)} /><span className="switch" aria-hidden="true" /></label>
}

export function App() {
  const [state, setState] = useState(initial)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [filter, setFilter] = useState('all')
  const [query, setQuery] = useState('')
  const [dragging, setDragging] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [helpOpen, setHelpOpen] = useState(false)
  const [summaryOpen, setSummaryOpen] = useState(false)
  const [showAllFailed, setShowAllFailed] = useState(false)
  const [copiedFailed, setCopiedFailed] = useState(false)
  const [toast, setToast] = useState('')
  const [now, setNow] = useState(Date.now())
  const [busy, setBusy] = useState(false)
  const scroll = useRef<HTMLDivElement>(null)
  const dialog = useRef<HTMLDialogElement>(null)
  const summaryDialog = useRef<HTMLDialogElement>(null)
  const dragDepth = useRef(0)
  const anchorId = useRef<string | null>(null)
  const wasRunning = useRef(false)
  const lastSummarizedAt = useRef(0)
  const preferences = useRef<Settings>({ ...defaults })
  const pendingPreferences = useRef(0)
  const { photos, settings, running, scanning, stopping } = state
  const locked = running || scanning || busy

  const run = useCallback(async (task: () => Promise<unknown>) => {
    try { await task() } catch (error) { setToast((error as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')) }
  }, [])
  useEffect(() => {
    const receive = (next: Snapshot) => {
      if (!pendingPreferences.current) preferences.current = next.settings
      setState({ ...next, settings: preferences.current })
    }
    const unsubscribe = api.subscribe(receive)
    void run(async () => receive(await api.snapshot()))
    return unsubscribe
  }, [run])
  useEffect(() => { document.documentElement.dataset.theme = settings.theme }, [settings.theme])
  useEffect(() => {
    if (!running && !scanning) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [running, scanning])
  useEffect(() => { if (toast) { const timer = setTimeout(() => setToast(''), 6500); return () => clearTimeout(timer) } }, [toast])
  useEffect(() => {
    const ids = new Set(photos.map(p => p.id))
    if (anchorId.current && !ids.has(anchorId.current)) anchorId.current = null
    setSelected(previous => {
      const filtered = [...previous].filter(id => ids.has(id))
      return filtered.length === previous.size ? previous : new Set(filtered)
    })
  }, [photos.length])
  useEffect(() => {
    if (settingsOpen) dialog.current?.showModal()
    else dialog.current?.close()
  }, [settingsOpen])
  useEffect(() => {
    if (summaryOpen) {
      setShowAllFailed(false)
      setCopiedFailed(false)
      summaryDialog.current?.showModal()
    } else {
      summaryDialog.current?.close()
    }
  }, [summaryOpen])
  useEffect(() => {
    if (running) {
      setSummaryOpen(false)
      wasRunning.current = true
      return
    }
    if (wasRunning.current && state.finishedAt > 0 && state.finishedAt !== lastSummarizedAt.current && state.batchIds.length > 0) {
      lastSummarizedAt.current = state.finishedAt
      wasRunning.current = false
      if (!settingsOpen && !helpOpen) setSummaryOpen(true)
      return
    }
    wasRunning.current = false
  }, [running, state.finishedAt, state.batchIds.length, settingsOpen, helpOpen])

  const counts = useMemo(() => {
    const errors = photos.filter(p => p.status === 'error').length
    const warnings = photos.filter(p => p.status !== 'error' && Boolean(p.warning)).length
    return {
      ready: photos.filter(p => p.status === 'queued' || p.status === 'cancelled').length,
      saved: photos.filter(p => p.status === 'done').length,
      errors,
      warnings,
      issues: errors + warnings,
      skipped: photos.filter(p => p.status === 'skipped').length,
    }
  }, [photos])
  const visible = useMemo(() => filterVisiblePhotos(photos, filter, query), [photos, filter, query])
  const totalBytes = useMemo(() => photos.reduce((sum, p) => sum + p.size, 0), [photos])
  const rows = useVirtualizer({ count: visible.length, getScrollElement: () => scroll.current, estimateSize: () => 61, overscan: 6 })
  const batch = useMemo(() => { const ids = new Set(state.batchIds); return photos.filter(p => ids.has(p.id)) }, [photos, state.batchIds])
  const completed = batch.filter(p => ['done', 'error', 'skipped'].includes(p.status)).length
  const percentage = batch.length ? Math.round(completed / batch.length * 100) : 0
  const selectedReady = photos.filter(p => selected.has(p.id) && ['queued', 'cancelled'].includes(p.status)).length
  const convertCount = selected.size ? selectedReady : counts.ready
  const elapsed = Math.max(0, (state.finishedAt || now) - state.startedAt)
  const summary = useMemo(() => buildBatchSummary(batch, elapsed), [batch, elapsed])
  const eta = completed && running ? (elapsed / completed) * (batch.length - completed) : 0
  const detail = selected.size === 1 ? photos.find(p => selected.has(p.id)) : undefined
  const inputNotice = useMemo(() => inputDiagnosticSummary(photos), [photos])

  async function update(patch: Partial<Settings>) {
    const next = { ...preferences.current, ...patch }
    preferences.current = next
    pendingPreferences.current++
    setState(previous => ({ ...previous, settings: next }))
    await run(() => api.saveSettings(next))
    pendingPreferences.current--
    if (!pendingPreferences.current) await run(async () => {
      const latest = await api.snapshot()
      // A new edit may have started while this request was in flight.
      if (!pendingPreferences.current) { preferences.current = latest.settings; setState(latest) }
    })
  }
  async function chooseOutput() {
    await run(async () => { const folder = await api.pickOutput(); if (folder) await update({ outputMode: 'custom', outputPath: folder }) })
  }
  async function start() {
    setSummaryOpen(false)
    setBusy(true)
    setNow(Date.now())
    try { await run(() => api.start(selected.size ? [...selected] : undefined)) } finally { setBusy(false) }
  }
  async function pick(kind: 'files' | 'folder') {
    if (locked) return
    setBusy(true)
    try { await run(() => api.pick(kind)) } finally { setBusy(false) }
  }
  async function dropFiles(files: File[]) {
    if (locked || !files.length) return
    setBusy(true)
    try { await run(() => api.drop(files)) } finally { setBusy(false) }
  }
  function select(id: string, shift: boolean) {
    const end = visible.findIndex(p => p.id === id)
    const anchorForCall = anchorId.current
    const hasRefAnchor = Boolean(shift && end >= 0 && anchorForCall && visible.some(p => p.id === anchorForCall))
    const hasFallbackAnchor = Boolean(shift && end >= 0 && !anchorForCall && selected.size > 0 && visible.some(p => p.id === [...selected].at(-1)))
    if (!hasRefAnchor && !hasFallbackAnchor) anchorId.current = id
    setSelected(previous => applyRangeSelection(previous, visible, id, shift, anchorForCall).next)
  }
  const keyboardRef = useRef<(e: KeyboardEvent) => void>(() => {})
  keyboardRef.current = (e: KeyboardEvent) => {
    const input = (e.target as HTMLElement | null)?.closest?.('input, select, textarea')
    if (settingsOpen || helpOpen) return
    if (e.ctrlKey && e.key.toLowerCase() === 'o' && !locked) { e.preventDefault(); void pick(e.shiftKey ? 'folder' : 'files') }
    if (e.ctrlKey && e.key === 'Enter' && !locked && convertCount) { e.preventDefault(); void start() }
    if (e.key === 'Escape' && running) void run(() => api.cancel())
    if (input) return
    if (e.ctrlKey && e.key.toLowerCase() === 'a') { e.preventDefault(); anchorId.current = null; setSelected(new Set(visible.map(p => p.id))) }
    if (e.key === 'Delete' && !locked && selected.size) { e.preventDefault(); void run(() => api.remove([...selected])) }
    if (e.ctrlKey && e.key === ',') { e.preventDefault(); setSettingsOpen(true) }
    if (e.key === 'F5' && !locked) { e.preventDefault(); void run(() => api.retry(photos.filter(p => p.status === 'error').map(p => p.id))) }
  }
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => keyboardRef.current(e)
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  return <div className="app" onDragOver={e => e.preventDefault()} onDrop={e => e.preventDefault()}>
    <header className="titlebar">
      <div className="brand"><span className="brand-mark"><img src={logo} alt="HEIC2JPG logo" /></span><strong>HEIC<span>2</span>JPG</strong><span className="brand-divider" /><span className="brand-caption">by KULAM</span></div>
      <div className="title-actions"><button type="button" className="icon-button" title={settings.theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'} aria-label="Toggle theme" onClick={() => void update({ theme: settings.theme === 'dark' ? 'light' : 'dark' })}>{settings.theme === 'dark' ? <Sun size={16} aria-hidden="true" /> : <Moon size={16} aria-hidden="true" />}</button><button type="button" className="icon-button" aria-label="Open settings" title="Settings · Ctrl+," onClick={() => { setSummaryOpen(false); setSettingsOpen(true) }}><Settings2 size={16} aria-hidden="true" /></button><button type="button" className="icon-button" aria-label="About and updates" title="About, updates, and support" onClick={() => { setSummaryOpen(false); setHelpOpen(true) }}><Info size={16} aria-hidden="true" /></button><div className="window-controls"><button type="button" aria-label="Minimize" onClick={() => api.window('minimize')}><Minus size={14} aria-hidden="true" /></button><button type="button" aria-label="Maximize or restore" onClick={() => api.window('maximize')}><Maximize2 size={12} aria-hidden="true" /></button><button type="button" className="close-window" aria-label="Close" onClick={() => api.window('close')}><X size={16} aria-hidden="true" /></button></div></div>
    </header>

    <main>
      <section className="hero"><div><h1>Convert HEIC to JPEG</h1><p>Full resolution and photo metadata preserved locally on your device.</p></div></section>

      <div className="workspace">
        <section className="queue-workspace" aria-label="Photo workspace">
          <div className={`dropzone ${dragging ? 'dragging' : ''} ${photos.length ? 'has-photos' : ''} ${locked ? 'disabled' : ''}`}
            onDragEnter={e => { e.preventDefault(); if (!locked) { dragDepth.current++; setDragging(true) } }}
            onDragLeave={e => { e.preventDefault(); if (--dragDepth.current <= 0) { setDragging(false); dragDepth.current = 0 } }}
            onDragOver={e => { e.preventDefault(); e.dataTransfer.dropEffect = locked ? 'none' : 'copy' }}
            onDrop={e => { e.preventDefault(); dragDepth.current = 0; setDragging(false); if (!locked) void dropFiles([...e.dataTransfer.files]) }}>
            <div className="drop-glyph" aria-hidden="true"><Upload size={19} /></div>
            <div className="drop-copy"><h2>{scanning ? 'Finding your photos…' : dragging ? 'Drop files here' : 'Drop HEIC or HEIF photos here'}</h2><p>{running ? 'Conversion is running. Add more photos once the queue finishes.' : 'Drag files or folders into the queue, or browse from your computer (.heic, .heif).'}</p></div>
            <div className="drop-actions"><button type="button" className="button secondary" disabled={locked} onClick={() => void pick('files')}>{scanning ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <Plus size={15} aria-hidden="true" />}Add photos</button><button type="button" className="button ghost" disabled={locked} onClick={() => void pick('folder')}>Choose folder</button></div>
          </div>

          <div className="queue-heading"><div><h2>Conversion queue <span className="count">{photos.length}</span></h2></div><div className="queue-tools">{selected.size > 0 && <button type="button" className="text-button remove-button" disabled={locked} onClick={() => void run(() => api.remove([...selected]))}><Trash2 size={13} aria-hidden="true" />Remove {selected.size}</button>}{photos.length > 0 && <button type="button" className="text-button" disabled={locked} onClick={() => void run(() => api.remove(photos.map(p => p.id)))}>Clear all</button>}</div></div>
          <div className="queue-panel">
            <div className="queue-navigation"><div className="tabs" role="tablist" aria-label="Filter photos">{[['all', 'All photos', photos.length], ['ready', 'Ready', counts.ready], ['saved', 'Saved', counts.saved], ['skipped', 'Skipped', counts.skipped], ['issues', 'Issues', counts.issues]].map(([value, label, count]) => <button key={value} type="button" role="tab" aria-selected={filter === value} className={`tab ${filter === value ? 'active' : ''}`} onClick={() => setFilter(String(value))}>{label}{Number(count) > 0 && <span>{count}</span>}</button>)}</div><label className="search"><Search size={13} aria-hidden="true" /><input aria-label="Search photos" placeholder="Find a photo" value={query} onChange={e => setQuery(e.target.value)} /></label></div>
            <div className="column-head"><input type="checkbox" aria-label="Select all visible photos" checked={visible.length > 0 && visible.every(p => selected.has(p.id))} onChange={e => { anchorId.current = null; setSelected(e.target.checked ? new Set(visible.map(p => p.id)) : new Set()) }} disabled={!visible.length} /><span>FILE NAME</span><span>SIZE</span><span>STATUS</span><span /></div>
            <div className="queue-scroll" ref={scroll}>
              {!visible.length ? <div className="empty-state">{photos.length ? <><Search size={24} aria-hidden="true" /><h3>No photos match</h3><p>Try another search or view all photos.</p><button type="button" className="text-button" onClick={() => { setFilter('all'); setQuery('') }}>Reset filters</button></> : <><div className="empty-icon" aria-hidden="true"><FileImage size={22} /><span><Plus size={10} /></span></div><h3>No photos in the queue</h3><p>Add HEIC or HEIF photos to start converting.<br />Originals stay untouched unless Recycle Bin is turned on.</p><span className="keyboard-hint"><kbd>Ctrl</kbd> + <kbd>O</kbd> to add photos</span></>}</div> : <div style={{ height: rows.getTotalSize(), width: '100%', position: 'relative' }}>{rows.getVirtualItems().map(item => {
                const photo = visible[item.index]
                return <div key={photo.id} className={`file-row ${selected.has(photo.id) ? 'selected' : ''}`} style={{ position: 'absolute', top: 0, left: 0, width: '100%', height: item.size, transform: `translateY(${item.start}px)` }}>
                  <input type="checkbox" aria-label={`Select ${photo.name}`} checked={selected.has(photo.id)} onChange={e => select(photo.id, Boolean((e.nativeEvent as Partial<MouseEvent>).shiftKey))} />
                  <button type="button" className="file-info" onClick={e => select(photo.id, e.shiftKey)} title={photo.error || photo.warning || photo.path}><span className={`file-type ${photo.status === 'done' ? 'saved' : ''}`} aria-hidden="true"><FileImage size={17} /></span><span><strong>{photo.name}</strong><small>{photo.error || photo.warning || (photo.status === 'done' ? `${photo.outputSize ? size(photo.outputSize) : 'JPEG'} · ${photo.outputPath?.split(/[\\/]/).pop()}` : photo.stage || 'HEIC photo')}</small></span></button>
                  <span className="file-size">{size(photo.size)}</span>
                  <span className={`status ${photo.warning ? 'warning' : photo.status}`} title={photo.error || photo.warning || photo.stage}><StatusIcon photo={photo} /><span>{warningStatusLabel(photo)}</span></span>
                  <div className="row-action">{['error', 'cancelled', 'skipped'].includes(photo.status) ? <button type="button" className="icon-button" aria-label={`Retry ${photo.name}`} title="Prepare to retry" disabled={locked} onClick={() => void run(() => api.retry([photo.id]))}><RotateCcw size={14} aria-hidden="true" /></button> : <button type="button" className="icon-button" aria-label={`Show ${photo.name} in Explorer`} title="Show in Explorer" onClick={() => void run(() => api.reveal(photo.id))}><FolderOpen size={14} aria-hidden="true" /></button>}</div>
                </div>
              })}</div>}
            </div>
            <div className="queue-footnote">{detail && (detail.error || detail.warning) ? <span className={`issue-detail ${detail.status !== 'error' && detail.warning ? 'is-warning' : ''}`} title={detail.error || detail.warning}><CircleAlert size={13} aria-hidden="true" />{detail.error || detail.warning}</span> : <><span>{selected.size ? `${selected.size} selected` : photos.length ? `${photos.length} ${photos.length === 1 ? 'photo' : 'photos'} · ${size(totalBytes)}` : 'Add HEIC or HEIF files to begin.'}</span><span>{photos.length ? 'Shift + click to select a range' : 'Ctrl + O to browse'}</span></>}</div>
          </div>
          {inputNotice && <div className="scan-notice" role="status"><CircleAlert size={14} aria-hidden="true" /><span title={inputNotice}>{inputNotice}</span></div>}
          {state.scanWarnings.length > 0 && <div className="scan-notice" role="status"><Info size={14} aria-hidden="true" /><span title={state.scanWarnings.join('\n')}>{state.scanWarnings[0]}{state.scanWarnings.length > 1 ? ` (+${state.scanWarnings.length - 1} more)` : ''}</span></div>}
        </section>

        <aside className="sidebar">
          <section className={`settings-card ${locked ? 'is-locked' : ''}`}><div className="card-title"><SlidersHorizontal size={15} aria-hidden="true" /><h2>Conversion settings</h2><span>{locked ? 'Locked' : 'JPG'}</span></div>
            <div className="setting-section"><div className="setting-label"><label htmlFor="quality">Image quality</label><output htmlFor="quality">{settings.quality}<span>/100</span></output></div><input id="quality" className="quality-range" aria-label="Image quality" type="range" min="1" max="100" value={settings.quality} disabled={locked} onChange={e => void update({ quality: Number(e.target.value) })} style={{ '--range': `${settings.quality}%` } as React.CSSProperties} /><div className="range-labels"><span>Smaller file</span><span>Best quality</span></div><p className="quality-note">{settings.quality >= 90 ? 'High detail, larger files.' : settings.quality >= 70 ? 'Balanced file size and detail.' : 'Compact files with visible compression.'}</p></div>
            <div className="setting-section output-section"><span className="section-label">Save JPEGs to</span><button type="button" className={`output-option ${settings.outputMode === 'same' ? 'chosen' : ''}`} disabled={locked} onClick={() => void update({ outputMode: 'same' })}><Folder size={16} aria-hidden="true" /><span><strong>Same folder as original</strong><small>Keep everything together</small></span><span className="radio" aria-hidden="true">{settings.outputMode === 'same' && <span />}</span></button><button type="button" className={`output-option ${settings.outputMode === 'custom' ? 'chosen' : ''}`} disabled={locked} onClick={() => void chooseOutput()}><FolderOpen size={16} aria-hidden="true" /><span><strong>Choose a folder</strong><small title={settings.outputPath}>{settings.outputMode === 'custom' ? settings.outputPath : 'Save somewhere new'}</small></span><span className="radio" aria-hidden="true">{settings.outputMode === 'custom' && <span />}</span></button></div>
            <div className="setting-section conflict-section"><label htmlFor="conflict">If a JPEG already exists</label><div className="select-wrap"><select id="conflict" value={settings.conflict} disabled={locked} onChange={e => void update({ conflict: e.target.value as Settings['conflict'] })}><option value="skip">Skip existing files</option><option value="rename">Keep both · add a number</option><option value="overwrite">Replace existing JPEG</option></select><ChevronDown size={13} aria-hidden="true" /></div></div>
            <div className="quick-toggles"><Toggle label="Keep photo metadata" detail="For HEIC/HEIF conversions" checked={settings.preserveMetadata} disabled={locked} onChange={v => void update({ preserveMetadata: v })} /><Toggle label="Include subfolders" detail="When adding a folder" checked={settings.recursive} disabled={locked} onChange={v => void update({ recursive: v })} /></div>
            <button type="button" className="advanced-button" onClick={() => { setSummaryOpen(false); setSettingsOpen(true) }}><span>Advanced settings</span><SlidersHorizontal size={13} aria-hidden="true" /></button>
          </section>
          {settings.recycleOriginals && <div className="reassurance"><span className="reassurance-icon" aria-hidden="true"><ShieldCheck size={18} /></span><div><strong>Recycle originals after saving</strong><p>Confirmation is required before each batch.</p></div></div>}
          <div className="jpeg-note"><Info size={12} aria-hidden="true" /><p>JPEG uses lossy compression. Full resolution and the main still photo are preserved.</p></div>
        </aside>
      </div>
    </main>

    <footer className="action-footer">
      <div className="batch-status" aria-live="polite"><div className={`batch-icon ${running ? 'working' : counts.saved && state.finishedAt ? 'complete' : ''}`} aria-hidden="true">{running ? <LoaderCircle className="spin" size={18} /> : counts.saved && state.finishedAt ? <CheckCheck size={18} /> : <HardDrive size={18} />}</div><div><strong>{scanning ? 'Finding your photos…' : stopping ? 'Finishing current photos…' : running ? `${completed} of ${batch.length} photos processed` : state.finishedAt ? `${counts.saved} JPEG${counts.saved === 1 ? '' : 's'} saved${counts.errors ? ` · ${counts.errors} failed` : ''}${counts.warnings ? ` · ${counts.warnings} ${counts.warnings === 1 ? 'note' : 'notes'}` : ''}` : counts.ready ? `${counts.ready} photo${counts.ready === 1 ? '' : 's'} ready to convert` : 'Ready to convert'}</strong><span>{running ? `${percentage}% complete · ${duration(elapsed)} elapsed${eta > 2000 ? ` · about ${duration(eta)} left` : ''}` : state.finishedAt ? `${duration(elapsed)} elapsed${counts.skipped ? ` · ${counts.skipped} skipped` : ''}${counts.ready ? ` · ${counts.ready} remaining` : ''}` : settings.outputMode === 'same' ? 'JPEGs will be saved beside your originals' : settings.outputPath || 'Choose an output folder to continue'}</span>{running && <div className="mini-progress"><span style={{ width: `${percentage}%` }} /></div>}</div></div>
      <div className="conversion-actions">{!running && counts.errors > 0 && <button type="button" className="text-button" disabled={locked} onClick={() => void run(() => api.retry(photos.filter(p => p.status === 'error').map(p => p.id)))}><RotateCcw size={13} aria-hidden="true" />Retry errors</button>}{!running && counts.saved > 0 && <button type="button" className="button secondary" onClick={() => void run(() => api.reveal())}><FolderOpen size={15} aria-hidden="true" />Open output</button>}{running ? <button type="button" className="button stop-button" disabled={stopping} onClick={() => void run(() => api.cancel())}><Square size={12} aria-hidden="true" />{stopping ? 'Stopping…' : 'Stop after current'}</button> : <button type="button" className="button primary" disabled={locked || !convertCount || (settings.outputMode === 'custom' && !settings.outputPath)} onClick={() => void start()}>{busy ? <LoaderCircle size={16} className="spin" aria-hidden="true" /> : null}{selected.size ? 'Convert selected' : 'Convert photos'}{convertCount > 0 && <span className="button-count">{convertCount}</span>}</button>}</div>
    </footer>

    <dialog ref={dialog} className="settings-dialog" onCancel={() => setSettingsOpen(false)} onClick={e => { if (e.target === e.currentTarget) setSettingsOpen(false) }} aria-labelledby="settings-title"><div className="dialog-content"><div className="dialog-header"><div><span className="dialog-kicker">Preferences</span><h2 id="settings-title">Conversion preferences</h2></div><button type="button" className="icon-button" aria-label="Close settings" onClick={() => setSettingsOpen(false)}><X size={19} aria-hidden="true" /></button></div><p className="dialog-intro">HEIC2JPG {version} · Preferences save automatically.</p><fieldset disabled={locked}><legend>Files & conversion</legend><Toggle label="Preserve file timestamps" detail="Keep the original modification date on your JPEGs." checked={settings.preserveTimestamps} onChange={v => void update({ preserveTimestamps: v })} /><Toggle label="Move originals to Recycle Bin" detail="Only after verified success. You’ll confirm each batch." checked={settings.recycleOriginals} onChange={v => void update({ recycleOriginals: v })} /><div className="name-fields"><label>Filename prefix<input placeholder="e.g. holiday_" value={settings.prefix} onChange={e => void update({ prefix: e.target.value })} maxLength={80} /></label><label>Filename suffix<input placeholder="e.g. _converted" value={settings.suffix} onChange={e => void update({ suffix: e.target.value })} maxLength={80} /></label></div><p className="filename-preview">Preview <span>{settings.prefix}IMG_0001{settings.suffix}.jpg</span></p><label className="parallel-setting"><span>Parallel conversions<small>Fewer workers use less memory. Replace mode uses one.</small></span><select value={settings.concurrency} onChange={e => void update({ concurrency: Number(e.target.value) })}><option value={1}>1 photo</option><option value={2}>2 photos</option><option value={3}>3 photos</option><option value={4}>4 photos</option></select></label></fieldset><fieldset><legend>Windows Explorer</legend><Toggle label="Add “Convert to JPG” to right-click" detail={state.packaged ? 'On Windows 11, look under “Show more options”.' : 'Available after packaging or installing the app.'} checked={state.contextMenu} disabled={!state.packaged || locked} onChange={v => void run(() => api.setContextMenu(v))} /><Toggle label="Use compact progress window" detail="Animated progress for right-click conversions. Originals are kept." checked={settings.silentMode} onChange={v => void update({ silentMode: v })} /></fieldset><div className="dialog-bottom"><button type="button" className="text-button" onClick={() => void run(async () => { if (await api.exportLog()) setToast('Conversion report saved.') })}><ArrowDown size={14} aria-hidden="true" />Save conversion report</button><button type="button" className="button primary" onClick={() => setSettingsOpen(false)}>Done</button></div></div></dialog>
    <HelpCenter open={helpOpen} onClose={() => setHelpOpen(false)} settings={settings} updateSettings={update} />
    <dialog ref={summaryDialog} className="summary-dialog" onCancel={() => setSummaryOpen(false)} onClick={e => { if (e.target === e.currentTarget) setSummaryOpen(false) }} aria-labelledby="summary-title"><div className="dialog-content"><div className="dialog-header"><div className="summary-title-group"><div className={`summary-badge ${summary.outcome}`} aria-hidden="true">{summary.outcome === 'errors' || summary.outcome === 'notes' ? <CircleAlert size={20} /> : <CheckCheck size={20} />}</div><div><span className="dialog-kicker">Batch summary</span><h2 id="summary-title">{summary.headline}</h2></div></div><button type="button" className="icon-button" aria-label="Close summary" onClick={() => setSummaryOpen(false)}><X size={19} aria-hidden="true" /></button></div><p className="summary-meta">{`${summary.total} photo${summary.total === 1 ? '' : 's'} processed in ${duration(summary.elapsedMs)} · Output: ${settings.outputMode === 'same' ? 'Same folder as original' : settings.outputPath || 'Not set'}`}</p><div className="summary-stats"><div className="summary-stat is-saved"><strong>{summary.saved}</strong><span>Saved</span></div><div className="summary-stat"><strong>{summary.skipped}</strong><span>Skipped</span></div><div className={`summary-stat ${summary.warnings > 0 ? 'is-warning' : ''}`}><strong>{summary.warnings}</strong><span>Notes</span></div><div className={`summary-stat ${summary.errors > 0 ? 'is-error' : ''}`}><strong>{summary.errors}</strong><span>Failed</span></div></div>{summary.saved > 0 && summary.outputBytes > 0 && <p className="summary-size-note">{`Converted input: ${size(summary.inputBytes)} · Output JPEGs: ${size(summary.outputBytes)}`}</p>}{summary.failedFiles.length > 0 && <div className="summary-failed"><div className="summary-failed-head"><span>{`Failed files (${summary.failedFiles.length})`}</span><div className="summary-failed-actions"><button type="button" className="text-button" onClick={() => void run(async () => { await navigator.clipboard.writeText(formatFailedFilesText(summary.failedFiles)); setCopiedFailed(true) })}><Copy size={13} aria-hidden="true" />{copiedFailed ? 'Copied' : 'Copy failed list'}</button><button type="button" className="text-button" onClick={() => void run(async () => { if (await api.exportLog()) setToast('Conversion report saved.') })}><ArrowDown size={13} aria-hidden="true" />Save report</button></div></div><div className="summary-failed-list">{(showAllFailed ? summary.failedFiles : summary.failedFiles.slice(0, 5)).map(file => <div key={file.id} className="summary-failed-row"><strong title={file.path}>{file.name}</strong><span>{file.error}</span></div>)}</div>{summary.failedFiles.length > 5 && <button type="button" className="text-button summary-expand" onClick={() => setShowAllFailed(prev => !prev)}>{showAllFailed ? 'Show fewer' : `Show all ${summary.failedFiles.length} failed files`}</button>}</div>}{summary.breakdown.filter(item => item.kind === 'warning').length > 0 && <div className="summary-breakdown">{summary.breakdown.filter(item => item.kind === 'warning').map(item => <div key={`${item.kind}:${item.detail}`} className={`summary-item ${item.kind}`}><CircleAlert size={14} aria-hidden="true" /><div><strong>{`${item.count} photo${item.count === 1 ? '' : 's'} · ${item.label}`}</strong><p>{item.detail}</p></div></div>)}</div>}<div className="dialog-bottom">{(summary.errors > 0 || summary.warnings > 0) && <button type="button" className="text-button" onClick={() => { setFilter('issues'); setQuery(''); setSummaryOpen(false) }}>Review in Issues tab</button>}<div className="summary-actions"><button type="button" className="button secondary" disabled={summary.saved === 0 && !(settings.outputMode === 'custom' && settings.outputPath)} onClick={() => void run(() => api.reveal())}><FolderOpen size={15} aria-hidden="true" />Open folder output</button><button type="button" className="button primary" onClick={() => setSummaryOpen(false)}>Close</button></div></div></div></dialog>
    {toast && <div className="toast" role="alert"><Info size={17} aria-hidden="true" /><span>{toast}</span><button type="button" className="icon-button" aria-label="Dismiss message" onClick={() => setToast('')}><X size={15} aria-hidden="true" /></button></div>}
  </div>
}
