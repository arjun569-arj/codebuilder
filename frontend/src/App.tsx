import { AnimatePresence, motion } from 'framer-motion'
import { Activity, BellRing, ClipboardList, Code2, FileCode2, FileDiff, FolderGit2, FlaskConical, PanelRightClose, PanelRightOpen, Rocket, Send, Square, SquareTerminal, XCircle } from 'lucide-react'
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { ActivityFeed } from './components/ActivityFeed'
import { ChangesView } from './components/ChangesView'
import { TestModePicker } from './components/TestModePicker'
import { Background } from './components/Background'
import { FilesView } from './components/FilesView'
import { Hero } from './components/Hero'
import { HumanModal } from './components/HumanModal'
import { Pipeline } from './components/Pipeline'
import { PlanView } from './components/PlanView'
import { PreviewPane } from './components/PreviewPane'
import { Sidebar } from './components/Sidebar'
import { Terminal } from './components/Terminal'
import { TestsView } from './components/TestsView'
import { UsageMeter } from './components/UsageMeter'
import { api } from './lib/api'
import type { RunInfo, TestMode } from './lib/types'
import { useRun } from './lib/useRun'
import { ideApi } from './ide/ideApi'

// Monaco + xterm are large: load the IDE only when it is opened.
const IdeView = lazy(() => import('./ide/IdeView'))

type Tab = 'activity' | 'plan' | 'changes' | 'files' | 'terminal' | 'tests'

export default function App() {
  const [runs, setRuns] = useState<RunInfo[]>([])
  const initial = location.hash.slice(1)
  const [runId, setRunIdRaw] = useState<string | null>(() => (initial && !initial.startsWith('ide:') ? initial : null))
  const [ide, setIde] = useState<{ pid: string; from: string | null } | null>(() => (initial.startsWith('ide:') ? { pid: initial.slice(4), from: null } : null))
  const setRunId = useCallback((id: string | null) => { setIde(null); setRunIdRaw(id) }, [])
  const [toolchains, setToolchains] = useState<Record<string, string>>({})
  const [sandbox, setSandbox] = useState<{ mode: string; cli?: string | null; reason?: string; error?: string } | null>(null)
  const [toast, setToast] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const refresh = useCallback(() => api.runs().then(setRuns).catch(() => {}), [])
  useEffect(() => {
    refresh()
    api.health().then((h) => { setToolchains(h.toolchains); setSandbox(h.sandbox) }).catch(() => setToast('Backend not reachable on :8000 — start it with ./start.sh'))
    const t = setInterval(refresh, 3000)
    return () => clearInterval(t)
  }, [refresh])
  useEffect(() => {
    history.replaceState(null, '', ide ? `#ide:${ide.pid}` : runId ? `#${runId}` : location.pathname)
  }, [runId, ide])
  useEffect(() => {
    if (!toast) return
    const t = setTimeout(() => setToast(null), 5000)
    return () => clearTimeout(t)
  }, [toast])

  const start = async (prompt: string, testMode: TestMode, repoPath?: string) => {
    setBusy(true)
    try {
      const r = await api.create(prompt, testMode, repoPath)
      setRunId(r.id)
      refresh()
    } catch (e: any) {
      setToast(e.message)
    } finally {
      setBusy(false)
    }
  }

  const openIde = async (target: { path?: string; pid?: string }) => {
    try {
      const pid = target.pid ?? (await ideApi.open(target.path!)).project_id
      setIde({ pid, from: runId })
    } catch (e: any) {
      setToast(e.message)
    }
  }

  const current = runs.find((r) => r.id === runId) ?? null
  const toastEl = (
    <AnimatePresence>
      {toast && (
        <motion.div className="toast-wrap" initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: 20 }}>
          <div className="toast">{toast}</div>
        </motion.div>
      )}
    </AnimatePresence>
  )

  if (ide) {
    return (
      <>
        <Background />
        <Suspense fallback={<div className="ide-loading"><span className="spinner" /> Loading editor…</div>}>
          <motion.div style={{ height: '100%' }} initial={{ opacity: 0, scale: 0.99 }} animate={{ opacity: 1, scale: 1 }}>
            <IdeView
              key={ide.pid}
              projectId={ide.pid}
              backLabel={ide.from ? 'Back to run' : 'Projects'}
              onBack={() => { const from = ide.from; setIde(null); setRunIdRaw(from) }}
              onOpenRun={(id) => { refresh(); setRunId(id) }}
              onToast={setToast}
            />
          </motion.div>
        </Suspense>
        {toastEl}
      </>
    )
  }

  return (
    <>
      <Background />
      <div className="app">
        <Sidebar runs={runs} current={runId} onSelect={setRunId} toolchains={toolchains} sandbox={sandbox} />
        <AnimatePresence mode="wait">
          {runId ? (
            <motion.div key={runId} style={{ minWidth: 0 }} initial={{ opacity: 0, x: 20 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -20 }} transition={{ duration: 0.25 }}>
              <RunView runId={runId} info={current} onToast={setToast} onChange={refresh} onIde={(pid) => openIde({ pid })} />
            </motion.div>
          ) : (
            <motion.div key="hero" style={{ display: 'flex', minWidth: 0 }} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0, scale: 0.98 }}>
              <Hero onStart={start} busy={busy} onIde={(path) => openIde({ path })} />
            </motion.div>
          )}
        </AnimatePresence>
      </div>
      {toastEl}
    </>
  )
}

function RunView({ runId, info, onToast, onChange, onIde }: { runId: string; info: RunInfo | null; onToast: (s: string) => void; onChange: () => void; onIde: (pid: string) => void }) {
  const { state } = useRun(runId)
  const [tab, setTab] = useState<Tab>('activity')
  const [showPreview, setShowPreview] = useState(true)
  const [width, setWidth] = useState(() => Math.round(innerWidth * 0.42))
  const [modalHidden, setModalHidden] = useState(false)
  const [follow, setFollow] = useState('')
  const [followMode, setFollowMode] = useState<TestMode>('both')
  const [changeCount, setChangeCount] = useState(0)
  const dragging = useRef(false)

  const status = state.status
  const waiting = status === 'waiting' && !!state.interrupt
  const working = status === 'running' && !!state.activeAgent && !state.done
  const hasWeb = (state.plan?.preview.kind ?? 'none') !== 'none'

  useEffect(() => setModalHidden(false), [state.interrupt?.id])
  useEffect(() => {
    if (state.plan) setShowPreview(hasWeb)
  }, [state.plan, hasWeb])
  useEffect(() => {
    const t = setTimeout(() => api.changes(runId).then((c) => setChangeCount(c.length)).catch(() => {}), 400)
    return () => clearTimeout(t)
  }, [runId, state.fileVersion])

  useEffect(() => {
    const move = (e: MouseEvent) => {
      if (dragging.current) setWidth(Math.min(Math.max(innerWidth - e.clientX - 4, 320), innerWidth - 700))
    }
    const up = () => {
      dragging.current = false
      document.body.style.cursor = ''
    }
    addEventListener('mousemove', move)
    addEventListener('mouseup', up)
    return () => {
      removeEventListener('mousemove', move)
      removeEventListener('mouseup', up)
    }
  }, [])

  const resume = async (value: unknown) => {
    try {
      await api.resume(runId, value)
      onChange()
    } catch (e: any) {
      onToast(e.message)
    }
  }
  const sendFollowUp = async () => {
    if (!follow.trim()) return
    try {
      await api.followup(runId, follow.trim(), followMode)
      setFollow('')
      setTab('activity')
      onChange()
    } catch (e: any) {
      onToast(e.message)
    }
  }
  const restartPreview = async () => {
    if (!info) return
    const r = await api.restartPreview(info.project_id, runId).catch((e) => ({ url: null, error: e.message }))
    if (r.error) onToast(r.error.slice(0, 200))
  }

  const stageCount = Object.keys(state.stages).length
  const failedStages = Object.values(state.stages).filter((s) => s.status === 'failed').length
  const tabs: { id: Tab; label: string; icon: React.ReactNode; badge?: string | number }[] = [
    { id: 'activity', label: 'Activity', icon: <Activity size={14} /> },
    { id: 'plan', label: 'Plan', icon: <ClipboardList size={14} />, badge: state.plan ? state.plan.steps.length : undefined },
    { id: 'changes', label: 'Changes', icon: <FileDiff size={14} />, badge: changeCount || undefined },
    { id: 'files', label: 'Files', icon: <FileCode2 size={14} />, badge: Object.keys(state.touched).length || undefined },
    { id: 'terminal', label: 'Terminal', icon: <SquareTerminal size={14} /> },
    { id: 'tests', label: 'Tests', icon: <FlaskConical size={14} />, badge: stageCount ? (failedStages ? `${failedStages}✘` : '✔') : undefined },
  ]

  return (
    <div className="workspace">
      <div className="main">
        <div className="glass topbar">
          <div className="topbar-row">
            <span className={`dot ${status}`} />
            <h2 title={info?.title}>{state.plan?.title ?? info?.title ?? 'Loading…'}</h2>
            {info?.root && <span className="root-chip" title={info.root}><FolderGit2 size={12} /> {info.root.split('/').slice(-2).join('/')}</span>}
            <UsageMeter usage={state.usage} />
            {waiting && modalHidden && (
              <motion.button className="icon-btn on" style={{ color: 'var(--human)', borderColor: 'rgba(251,191,36,.4)' }} onClick={() => setModalHidden(false)}
                animate={{ scale: [1, 1.06, 1] }} transition={{ repeat: Infinity, duration: 1.4 }}>
                <BellRing size={13} /> Respond
              </motion.button>
            )}
            {(status === 'running' || status === 'waiting') && (
              <button className="icon-btn" title="Stop this run" onClick={() => api.cancel(runId).then(onChange)}><Square size={12} /> Stop</button>
            )}
            {info && (
              <button className="icon-btn" title="Open this project in the IDE — edit code yourself with inline AI" onClick={() => onIde(info.project_id)}>
                <Code2 size={13} /> Open in IDE
              </button>
            )}
            <button className="icon-btn" title="Toggle live preview" onClick={() => setShowPreview(!showPreview)}>
              {showPreview ? <PanelRightClose size={14} /> : <PanelRightOpen size={14} />}
            </button>
          </div>
          <Pipeline phase={state.phase} owner={state.activeAgent} attempt={state.attempt} waiting={waiting}
            waitingKind={state.interrupt?.value?.kind} failed={!!state.done && !state.done.passed} hasBaseline={state.visited.includes('baseline')} />
        </div>

        <AnimatePresence>
          {state.done && (
            <motion.div className={`done-banner ${state.done.passed ? 'passed' : 'failed'}`} initial={{ opacity: 0, y: -10, scale: 0.97 }} animate={{ opacity: 1, y: 0, scale: 1 }}>
              <motion.div initial={{ rotate: -30, scale: 0 }} animate={{ rotate: 0, scale: 1 }} transition={{ type: 'spring', delay: 0.15 }}>
                {state.done.passed ? <Rocket size={26} color="var(--tester)" /> : <XCircle size={26} color="var(--danger)" />}
              </motion.div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div className="t">{!state.done.passed ? 'Stopped with failing checks'
                  : Object.values(state.stages).some((x) => x.status === 'warning') ? 'Checks passed with warnings — review the Tests tab'
                  : state.plan?.mode === 'change' ? 'Change verified — builds, smoke-tested, no regressions'
                  : 'Built, compiled and tested — all green'}</div>
                <div className="s">
                  {state.done.changes > 0 && <>{state.done.changes} file(s) changed — <button className="link" onClick={() => setTab('changes')}>review the diff</button>. </>}
                  {state.done.run && <>Run it: <code style={{ fontFamily: 'var(--mono)' }}>{state.done.run}</code></>}
                </div>
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        <div className="glass panel">
          <div className="tabs">
            {tabs.map((t) => (
              <button key={t.id} className={`tab ${tab === t.id ? 'active' : ''}`} onClick={() => setTab(t.id)}>
                {t.icon} {t.label}
                {t.badge != null && <span className="badge">{t.badge}</span>}
                {tab === t.id && <motion.div layoutId="tab-underline" className="tab-underline" />}
              </button>
            ))}
          </div>
          <div className="tab-body">
            <AnimatePresence mode="wait">
              <motion.div key={tab} style={{ height: '100%' }} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -8 }} transition={{ duration: 0.18 }}>
                {tab === 'activity' && <ActivityFeed feed={state.feed} working={working} activeAgent={state.activeAgent} />}
                {tab === 'plan' && <PlanView plan={state.plan} />}
                {tab === 'changes' && <ChangesView runId={runId} version={state.fileVersion} canEdit={status !== 'running'} onToast={onToast} onCount={setChangeCount} />}
                {tab === 'files' && info && <FilesView projectId={info.project_id} version={state.fileVersion} touched={state.touched} />}
                {tab === 'terminal' && <Terminal text={state.terminal} />}
                {tab === 'tests' && <TestsView stages={state.stages} plan={state.plan} />}
              </motion.div>
            </AnimatePresence>
          </div>
          {(status === 'completed' || status === 'failed' || status === 'cancelled') && (
            <motion.div className="followup" initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} style={{ borderTop: '1px solid var(--border)' }}>
              <input value={follow} onChange={(e) => setFollow(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && sendFollowUp()}
                placeholder="Ask for the next change, fix or feature — the agents explore, plan, edit and re-test" />
              <TestModePicker value={followMode} onChange={setFollowMode} layoutId="follow-mode" />
              <button className="btn primary" onClick={sendFollowUp} disabled={!follow.trim()}><Send size={14} /> Iterate</button>
            </motion.div>
          )}
        </div>
      </div>

      <AnimatePresence initial={false}>
        {showPreview && (
          <motion.div style={{ display: 'flex', width, flex: 'none' }} initial={{ width: 0, opacity: 0 }} animate={{ width, opacity: 1 }} exit={{ width: 0, opacity: 0 }} transition={{ type: 'spring', damping: 26, stiffness: 220 }}>
            <div className="resizer" onMouseDown={() => { dragging.current = true; document.body.style.cursor = 'col-resize' }} />
            <div style={{ flex: 1, display: 'flex', minWidth: 0 }}>
              <PreviewPane preview={state.preview} fileVersion={state.fileVersion} hasWebPreview={hasWeb} onRestart={restartPreview} />
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      <AnimatePresence>
        {waiting && !modalHidden && state.interrupt && (
          <HumanModal
            key={state.interrupt.id}
            value={state.interrupt.value}
            onSubmit={resume}
            onShowPlan={() => { setTab('plan'); setModalHidden(true) }}
          />
        )}
      </AnimatePresence>
    </div>
  )
}
