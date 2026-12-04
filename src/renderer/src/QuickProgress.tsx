import logo from '../../../resources/icon.svg'
import { useEffect, useState } from 'react'
import { Check, CircleAlert, FolderOpen, LoaderCircle, Square, X } from 'lucide-react'
import type { QuickProgressState } from '../../shared/types'
import { buildQuickSubtitle, reduceQuickProgressState, type QuickProgressViewModel } from './quick-progress-helpers'
import './progress.css'

const api = window.quickProgress
const initial: QuickProgressState = { phase: 'waiting', photos: [], startedAt: Date.now(), finishedAt: 0, pending: true, theme: 'dark' }
export function QuickProgress() {
  const [model, setModel] = useState<QuickProgressViewModel>({ live: initial, frozenComplete: null })
  const [now, setNow] = useState(Date.now())
  const [error, setError] = useState('')
  const displayState = model.frozenComplete ?? model.live
  const complete = displayState.phase === 'complete'

  useEffect(() => {
    let received = false
    const unsubscribe = api.subscribe(next => {
      received = true
      setModel(previous => reduceQuickProgressState(previous, next))
    })
    void api.snapshot()
      .then(next => {
        if (!received) setModel(previous => reduceQuickProgressState(previous, next))
      })
      .catch(e => setError(e.message))
    return unsubscribe
  }, [])
  useEffect(() => {
    if (complete) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [complete])
  useEffect(() => { document.documentElement.dataset.theme = displayState.theme }, [displayState.theme])

  const waiting = displayState.phase === 'waiting' || displayState.phase === 'scanning'
  const done = displayState.photos.filter(p => p.status === 'done').length
  const skipped = displayState.photos.filter(p => p.status === 'skipped').length
  const failed = displayState.photos.filter(p => p.status === 'error' || p.warning).length
  const stopped = displayState.photos.filter(p => p.status === 'cancelled').length
  const finished = displayState.photos.filter(p => ['done', 'error', 'skipped'].includes(p.status)).length
  const percent = displayState.photos.length ? Math.round(finished / displayState.photos.length * 100) : 0
  const active = displayState.photos.find(p => p.status === 'converting')
  const seconds = Math.max(0, Math.floor(((displayState.finishedAt && complete ? displayState.finishedAt : now) - displayState.startedAt) / 1000))
  const elapsed = seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`
  const title = displayState.phase === 'scanning' ? 'Finding your photos' : displayState.phase === 'waiting' ? 'Preparing your selection' : displayState.phase === 'stopping' ? 'Finishing current photos' : complete ? failed ? done ? 'Completed with warnings' : 'Some photos need attention' : stopped ? 'Stopped safely' : done ? 'Your JPEGs are ready' : skipped ? 'Already converted' : 'Nothing to convert' : 'Converting photos to JPEG'
  const subtitle = buildQuickSubtitle(displayState, { error, activeStage: active?.stage })
  async function run(task: () => Promise<unknown>) { setError(''); try { await task() } catch (e) { setError((e as Error).message) } }
  return <div className={`quick-card ${complete ? failed || displayState.message ? 'has-issues' : 'is-complete' : 'is-active'}`}>
    <header className="quick-header"><span className="quick-wordmark"><img src={logo} alt="" /> HEIC2JPG <span>Quick convert</span></span><button type="button" aria-label="Hide progress" title={complete ? 'Dismiss' : 'Hide · conversion continues in the tray'} onClick={() => api.hide()}><X size={14} aria-hidden="true" /></button></header>
    <section className="quick-body"><div className="quick-status-line"><div className="quick-orbit" aria-hidden="true">{complete ? failed || displayState.message ? <CircleAlert size={20} /> : <Check size={20} /> : <LoaderCircle size={20} className="spin" />}</div><div className="quick-copy"><h1>{title}</h1><p title={subtitle}>{subtitle}</p></div></div>
      <div className="quick-meter-label"><span>{waiting ? 'HEIC to JPG' : `${finished} of ${displayState.photos.length} processed`}</span><strong>{waiting ? <LoaderCircle size={13} className="spin" aria-hidden="true" /> : `${percent}%`}</strong></div>
      <div className={`quick-track ${waiting ? 'indeterminate' : ''}`} role="progressbar" aria-label="Photo conversion progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={waiting ? undefined : percent}><div className="quick-fill" style={{ width: `${percent}%` }} /></div>
      <div className="quick-file"><span title={active?.name || subtitle}>{active?.name || (displayState.pending && !complete ? 'Another selection is queued' : complete ? 'Originals stayed in place' : 'Full resolution on your device')}</span><span>{elapsed}</span></div>
    </section>
    <footer className="quick-footer"><button type="button" className="quick-link" onClick={() => void run(() => api.openApp())}>Show app</button>{complete && Boolean(displayState.siblingCount && displayState.siblingCount > 0) && <button type="button" className="quick-action" title={`Convert all ${displayState.siblingCount} other HEIC photos in this folder`} onClick={() => void run(async () => { if (api.convertFolder) await api.convertFolder() })}><FolderOpen size={13} aria-hidden="true" />Convert folder (+{displayState.siblingCount})</button>}{complete ? done > 0 ? <button type="button" className="quick-action" onClick={() => void run(() => api.reveal())}><FolderOpen size={13} aria-hidden="true" />Open output</button> : <button type="button" className="quick-action" onClick={() => api.hide()}>Done<Check size={13} aria-hidden="true" /></button> : <button type="button" className="quick-action" disabled={displayState.phase === 'stopping'} onClick={() => void run(() => api.cancel())}><Square size={10} aria-hidden="true" />{displayState.phase === 'stopping' ? 'Stopping…' : 'Stop'}</button>}</footer>
  </div>
}
