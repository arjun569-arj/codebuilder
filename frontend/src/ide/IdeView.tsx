import Editor from '@monaco-editor/react'
import { AnimatePresence, motion } from 'framer-motion'
import {
  AlertTriangle, ArrowLeft, Bot, CheckCircle2, ChevronDown, Hammer, Loader2, Lock, Package, Play, RotateCw, Save, ShieldAlert, Sparkles,
  SquareTerminal, TestTube2, Wrench, X,
} from 'lucide-react'
import type * as Monaco from 'monaco-editor'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api, eventsSocket } from '../lib/api'
import { AiChat, type ChatContext } from './AiChat'
import { Explorer } from './Explorer'
import { fileIcon } from './icons'
import { ideApi, type Sandbox, type Stack } from './ideApi'
import { InlineAssist } from './InlineAssist'
import { monaco as monacoNs } from './monacoSetup'
import { TerminalPanel, type TerminalHandle } from './TerminalPanel'
import './ide.css'

interface Props {
  projectId: string
  onBack?: () => void
  backLabel?: string
  onOpenRun: (runId: string) => void
  onToast: (s: string) => void
}

type Panel = 'terminal' | 'setup'
type StackStatus = Record<string, { status: string; hint?: string }>

export default function IdeView({ projectId, onBack, backLabel, onOpenRun, onToast }: Props) {
  const [info, setInfo] = useState<{ name: string; root: string; git: boolean } | null>(null)
  const [files, setFiles] = useState<string[]>([])
  const [tabs, setTabs] = useState<string[]>([])
  const [active, setActive] = useState<string | null>(null)
  const [loaded, setLoaded] = useState<Record<string, string>>({})
  const [dirty, setDirty] = useState<Set<string>>(new Set())
  const [editor, setEditor] = useState<Monaco.editor.IStandaloneCodeEditor | null>(null)
  const [cursor, setCursor] = useState({ line: 1, col: 1, sel: 0 })
  const [stacks, setStacks] = useState<Stack[]>([])
  const [sandbox, setSandbox] = useState<Sandbox | null>(null)
  const [trusted, setTrusted] = useState(true)
  const [stackStatus, setStackStatus] = useState<StackStatus>({})
  const [settingUp, setSettingUp] = useState(false)
  const [setupLog, setSetupLog] = useState('')
  const [panel, setPanel] = useState<Panel>('terminal')
  const [panelOpen, setPanelOpen] = useState(true)
  const [panelH, setPanelH] = useState(240)
  const [termGen, setTermGen] = useState(0)
  const [chatOpen, setChatOpen] = useState(true)
  const [pendingAsk, setPendingAsk] = useState<{ question: string; selection: ChatContext['selection'] } | null>(null)
  const [aiUsage, setAiUsage] = useState({ tokens: 0, cost: 0 })
  const [runMenu, setRunMenu] = useState(false)
  const [openSignal, setOpenSignal] = useState(0)
  const [autoSetup, setAutoSetup] = useState(() => localStorage.getItem('cf.autoSetup') !== '0')
  const [touched, setTouched] = useState<Set<string>>(new Set())
  const saved = useRef<Record<string, number>>({})
  const term = useRef<TerminalHandle>(null)
  const drag = useRef(false)
  const autoRan = useRef(false)

  // ---------------------------------------------------------------- data
  const refreshFiles = useCallback(() => ideApi.files(projectId).then((f) => setFiles(f.map((x) => x.path))).catch(() => {}), [projectId])
  const refreshEnv = useCallback(async () => {
    try {
      const e = await ideApi.env(projectId)
      setStacks(e.stacks)
      setTrusted(e.trusted)
      setSandbox(e.sandbox)
      setSettingUp(e.setting_up)
      return e
    } catch {
      return null
    }
  }, [projectId])

  const startSetup = useCallback(async (force = false) => {
    setPanel('setup')
    setPanelOpen(true)
    setSetupLog('')
    try {
      const r = await ideApi.setup(projectId, force)
      if (r.started) setSettingUp(true)
    } catch (e: any) {
      onToast(e.message)
    }
  }, [projectId, onToast])

  useEffect(() => {
    ideApi.info(projectId).then(setInfo).catch((e) => onToast(e.message))
    refreshFiles()
    refreshEnv().then((e) => {
      if (!e || autoRan.current) return
      autoRan.current = true
      const need = e.stacks.filter((s) => s.setup && !s.ready && s.installed)
      // Never run an opened folder's install scripts before the user trusts it.
      if (e.trusted && need.length && !e.setting_up && localStorage.getItem('cf.autoSetup') !== '0') startSetup()
    })
  }, [projectId, refreshFiles, refreshEnv, startSetup, onToast])

  // Environment setup + agent activity stream for this project.
  useEffect(() => {
    const ws = eventsSocket(`ide-${projectId}`)
    ws.onmessage = (m) => {
      const e = JSON.parse(m.data)
      const d = e.data
      if (e.type === 'command_start' && e.agent === 'env') setSetupLog((l) => l + `\n\u276f ${d.command}\n`)
      else if (e.type === 'command_output' && e.agent === 'env') setSetupLog((l) => (l + d.text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')).slice(-200000))
      else if (e.type === 'command_end' && e.agent === 'env') setSetupLog((l) => l + `${d.exit_code === 0 ? '✔' : '✘'} exit ${d.exit_code} · ${d.duration}s\n`)
      else if (e.type === 'env_stack') setStackStatus((s) => ({ ...s, [d.manifest]: { status: d.status, hint: d.hint } }))
      else if (e.type === 'env_status') {
        setSettingUp(d.status === 'running')
        if (d.status !== 'running') {
          refreshEnv()
          refreshFiles()
          if (d.status === 'ready') setTimeout(() => setPanel('terminal'), 1200)
        }
      }
    }
    return () => ws.close()
  }, [projectId, refreshEnv, refreshFiles])

  // Pick up changes made outside the editor (agents, terminal) when the window regains focus.
  useEffect(() => {
    const onFocus = async () => {
      refreshFiles()
      const changed = new Set<string>()
      for (const p of tabs) {
        if (dirty.has(p)) continue
        const model = monacoNs.editor.getModel(monacoNs.Uri.parse(`file:///${p}`))
        if (!model) continue
        try {
          const f = await ideApi.read(projectId, p)
          if (f.content !== model.getValue()) {
            model.setValue(f.content)
            saved.current[p] = model.getAlternativeVersionId()
            changed.add(p)
          }
        } catch { /* deleted */ }
      }
      if (changed.size) setTouched((t) => new Set([...t, ...changed]))
    }
    addEventListener('focus', onFocus)
    return () => removeEventListener('focus', onFocus)
  }, [tabs, dirty, projectId, refreshFiles])

  // ---------------------------------------------------------------- files / tabs
  const openFile = async (path: string) => {
    if (!loaded[path] && loaded[path] !== '') {
      try {
        const f = await ideApi.read(projectId, path)
        setLoaded((l) => ({ ...l, [path]: f.content }))
      } catch (e: any) {
        return onToast(e.message)
      }
    }
    setTabs((t) => (t.includes(path) ? t : [...t, path]))
    setActive(path)
  }

  const closeTab = (path: string) => {
    if (dirty.has(path) && !confirm(`${path} has unsaved changes. Close anyway?`)) return
    const model = monacoNs.editor.getModel(monacoNs.Uri.parse(`file:///${path}`))
    model?.dispose()
    delete saved.current[path] // a reopened model restarts its version ids
    setLoaded((l) => { const c = { ...l }; delete c[path]; return c })
    setDirty((d) => { const c = new Set(d); c.delete(path); return c })
    setTabs((t) => {
      const next = t.filter((x) => x !== path)
      if (active === path) setActive(next.at(-1) ?? null)
      return next
    })
  }

  const save = useCallback(async (path: string | null = active) => {
    if (!path) return
    const model = monacoNs.editor.getModel(monacoNs.Uri.parse(`file:///${path}`))
    if (!model) return
    try {
      await ideApi.save(projectId, path, model.getValue())
      saved.current[path] = model.getAlternativeVersionId()
      setDirty((d) => { const c = new Set(d); c.delete(path); return c })
      if (/(package\.json|requirements\.txt|pyproject\.toml|go\.mod|Cargo\.toml|pom\.xml|build\.gradle(\.kts)?|Gemfile|composer\.json|pubspec\.yaml|\.csproj)$/.test(path)) {
        const e = await refreshEnv()
        if (autoSetup && e?.trusted && e.stacks.some((s) => s.setup && !s.ready && s.installed)) startSetup()
      }
    } catch (e: any) {
      onToast(e.message)
    }
  }, [active, projectId, onToast, refreshEnv, autoSetup, startSetup])

  const saveRef = useRef(save)
  saveRef.current = save

  const onMount = (ed: Monaco.editor.IStandaloneCodeEditor, m: typeof Monaco) => {
    setEditor(ed)
    ed.addCommand(m.KeyMod.CtrlCmd | m.KeyCode.KeyS, () => saveRef.current())
    ed.onDidChangeCursorSelection((e) => {
      const s = e.selection
      setCursor({ line: s.positionLineNumber, col: s.positionColumn, sel: s.isEmpty() ? 0 : ed.getModel()?.getValueInRange(s).length ?? 0 })
    })
  }

  useEffect(() => {
    if (!editor || !active) return
    const model = editor.getModel()
    if (model && saved.current[active] === undefined) saved.current[active] = model.getAlternativeVersionId()
  }, [editor, active])

  const onChange = () => {
    if (!active || !editor) return
    const v = editor.getModel()?.getAlternativeVersionId()
    setDirty((d) => {
      const c = new Set(d)
      if (v !== saved.current[active]) c.add(active)
      else c.delete(active)
      return c
    })
  }

  // ---------------------------------------------------------------- AI helpers
  const getContext = useCallback((): ChatContext => {
    const model = editor?.getModel()
    const s = editor?.getSelection()
    const selection = model && s && !s.isEmpty()
      ? { text: model.getValueInRange(s), startLine: s.startLineNumber, endLine: s.endLineNumber }
      : null
    return { path: active, content: model?.getValue() ?? '', selection }
  }, [editor, active])

  const insertCode = (code: string) => {
    if (!editor) return onToast('Open a file to insert code')
    const s = editor.getSelection()!
    editor.pushUndoStop()
    editor.executeEdits('codeforge-chat', [{ range: s, text: code, forceMoveMarkers: true }])
    editor.pushUndoStop()
    editor.focus()
  }

  const agentTask = async (task: string) => {
    if (!task) return
    const unsaved = [...dirty]
    for (const p of unsaved) await save(p)
    try {
      const r = await api.create(task, 'both', undefined, projectId)
      onOpenRun(r.id)
    } catch (e: any) {
      onToast(e.message)
    }
  }

  const addUsage = (u: any) => u && setAiUsage((a) => ({ tokens: a.tokens + (u.input ?? 0) + (u.output ?? 0) + (u.cache_read ?? 0), cost: a.cost + (u.cost ?? 0) }))

  // ---------------------------------------------------------------- run / test / build
  const commands = useMemo(() => {
    const out: { label: string; cmd: string; kind: 'run' | 'test' | 'build' }[] = []
    for (const s of stacks) {
      const tag = stacks.length > 1 ? ` · ${s.manifest.split('/').slice(0, -1).join('/') || s.stack}` : ''
      if (s.run) out.push({ label: `Run${tag}`, cmd: s.run, kind: 'run' })
      if (s.test) out.push({ label: `Test${tag}`, cmd: s.test, kind: 'test' })
      if (s.build) out.push({ label: `Build${tag}`, cmd: s.build, kind: 'build' })
    }
    return out
  }, [stacks])

  const runCmd = (cmd: string) => {
    setPanel('terminal')
    setPanelOpen(true)
    setRunMenu(false)
    setTimeout(() => term.current?.run(cmd), 60)
  }

  // panel resize
  useEffect(() => {
    const move = (e: MouseEvent) => {
      if (!drag.current) return
      const host = document.querySelector('.ide-center') as HTMLElement
      if (!host) return
      const r = host.getBoundingClientRect()
      setPanelH(Math.min(Math.max(r.bottom - e.clientY, 120), r.height - 160))
    }
    const up = () => { drag.current = false; document.body.style.cursor = '' }
    addEventListener('mousemove', move)
    addEventListener('mouseup', up)
    return () => { removeEventListener('mousemove', move); removeEventListener('mouseup', up) }
  }, [])

  const envState = settingUp ? 'setting' : stacks.some((s) => !s.installed) ? 'missing' : stacks.some((s) => !s.ready && s.setup) ? 'pending' : 'ready'
  const primary = commands.find((c) => c.kind === 'run') ?? commands[0]

  // ---------------------------------------------------------------- render
  return (
    <div className="ide">
      <div className="ide-top">
        {onBack && <button className="icon-btn" onClick={onBack}><ArrowLeft size={13} /> {backLabel ?? 'Back'}</button>}
        <div className="ide-title">
          <span className="ide-name">{info?.name ?? '…'}</span>
          <span className="ide-root" title={info?.root}>{info?.root}</span>
        </div>
        {sandbox && <SandboxChip sb={sandbox} />}
        {!trusted && (
          <motion.div className="trust-banner" initial={{ opacity: 0, y: -4 }} animate={{ opacity: 1, y: 0 }}>
            <AlertTriangle size={13} />
            <span>Setting up runs this folder's own install scripts{sandbox?.mode === 'container' ? ' (inside its container)' : ' on this machine'}.</span>
            <button className="icon-btn on" onClick={async () => {
              try { await ideApi.trust(projectId); setTrusted(true); startSetup() } catch (e: any) { onToast(e.message) }
            }}>Trust folder &amp; set up</button>
          </motion.div>
        )}
        <div className="env-chips">
          {stacks.map((s) => {
            const st = stackStatus[s.manifest]?.status
            const state = !s.installed ? 'missing' : st === 'running' ? 'running' : st === 'failed' ? 'failed' : s.ready || !s.setup ? 'ready' : 'pending'
            return (
              <motion.span key={s.manifest} layout className={`env-chip ${state}`} title={`${s.manifest}\n${s.setup ? 'setup: ' + s.setup : 'no setup needed'}${s.install_hint ? '\nmissing toolchain — install: ' + s.install_hint : ''}`}
                initial={{ opacity: 0, scale: 0.8 }} animate={{ opacity: 1, scale: 1 }}>
                {state === 'running' ? <Loader2 size={11} className="spin" /> : state === 'ready' ? <CheckCircle2 size={11} /> : state === 'missing' || state === 'failed' ? <AlertTriangle size={11} /> : <Package size={11} />}
                {s.stack}
                {s.manifest.includes('/') && <em>{s.manifest.split('/')[0]}</em>}
              </motion.span>
            )
          })}
          {trusted && envState !== 'ready' && envState !== 'setting' && stacks.some((s) => s.setup && s.installed) && (
            <button className="icon-btn on" onClick={() => startSetup()}><Wrench size={12} /> Set up environment</button>
          )}
          {envState === 'ready' && stacks.some((s) => s.setup) && (
            <button className="icon-btn" title="Reinstall dependencies" onClick={() => startSetup(true)}><RotateCw size={12} /></button>
          )}
        </div>
        <span style={{ flex: 1 }} />
        {primary && (
          <div className="run-group">
            <button className="run-btn" onClick={() => runCmd(primary.cmd)} title={primary.cmd}>
              {primary.kind === 'run' ? <Play size={13} /> : primary.kind === 'test' ? <TestTube2 size={13} /> : <Hammer size={13} />} {primary.label.split(' · ')[0]}
            </button>
            <button className="run-more" onClick={() => setRunMenu(!runMenu)}><ChevronDown size={13} /></button>
            <AnimatePresence>
              {runMenu && (
                <motion.div className="run-menu" initial={{ opacity: 0, y: -6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -6 }}>
                  {commands.map((c) => (
                    <button key={c.label + c.cmd} onClick={() => runCmd(c.cmd)}>
                      {c.kind === 'run' ? <Play size={12} /> : c.kind === 'test' ? <TestTube2 size={12} /> : <Hammer size={12} />}
                      <span>{c.label}</span><code>{c.cmd}</code>
                    </button>
                  ))}
                </motion.div>
              )}
            </AnimatePresence>
          </div>
        )}
        <button className="icon-btn" disabled={!active} onClick={() => setOpenSignal((n) => n + 1)} title="Inline AI edit (⌘I)"><Sparkles size={13} /> ⌘I</button>
        <button className={`icon-btn ${chatOpen ? 'on' : ''}`} onClick={() => setChatOpen(!chatOpen)}><Bot size={13} /> Assistant</button>
      </div>

      <div className="ide-body" style={{ gridTemplateColumns: `240px 1fr ${chatOpen ? '360px' : '0px'}` }}>
        <Explorer
          name={info?.name ?? ''}
          files={files}
          active={active}
          dirty={dirty}
          touched={touched}
          onOpen={openFile}
          onRefresh={refreshFiles}
          onCreate={async (p, kind) => { try { await ideApi.create(projectId, p, kind); await refreshFiles(); if (kind === 'file') openFile(p) } catch (e: any) { onToast(e.message) } }}
          onRename={async (p, to) => { try { await ideApi.rename(projectId, p, to); closeTab(p); refreshFiles() } catch (e: any) { onToast(e.message) } }}
          onDelete={async (p) => { try { await ideApi.remove(projectId, p); closeTab(p); refreshFiles() } catch (e: any) { onToast(e.message) } }}
        />

        <div className="ide-center">
          <div className="ide-tabs">
            <AnimatePresence initial={false}>
              {tabs.map((t) => (
                <motion.div key={t} layout initial={{ opacity: 0, y: -6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, width: 0 }}
                  className={`ide-tab ${active === t ? 'active' : ''}`} onClick={() => setActive(t)} title={t}>
                  <span>{fileIcon(t.split('/').pop()!)}</span>
                  <span className="nm">{t.split('/').pop()}</span>
                  <button onClick={(e) => { e.stopPropagation(); closeTab(t) }}>
                    {dirty.has(t) ? <span className="dirty-dot" /> : <X size={12} />}
                  </button>
                  {active === t && <motion.span layoutId="ide-tab-line" className="ide-tab-line" />}
                </motion.div>
              ))}
            </AnimatePresence>
            {active && dirty.has(active) && <button className="icon-btn save-btn" onClick={() => save()}><Save size={12} /> Save ⌘S</button>}
          </div>

          <div className="ide-editor">
            {active ? (
              <>
                <Editor
                  theme="codeforge"
                  path={active}
                  defaultValue={loaded[active] ?? ''}
                  onMount={onMount}
                  onChange={onChange}
                  keepCurrentModel
                  options={{
                    fontFamily: "'JetBrains Mono', 'SF Mono', Menlo, monospace", fontSize: 13, lineHeight: 20, fontLigatures: true,
                    minimap: { enabled: true, scale: 1, renderCharacters: false }, smoothScrolling: true, cursorSmoothCaretAnimation: 'on',
                    cursorBlinking: 'smooth', bracketPairColorization: { enabled: true }, guides: { bracketPairs: true, indentation: true },
                    padding: { top: 12 }, scrollBeyondLastLine: false, renderLineHighlight: 'all', automaticLayout: true,
                    stickyScroll: { enabled: true }, inlineSuggest: { enabled: true }, fixedOverflowWidgets: true,
                  }}
                />
                {editor && (
                  <InlineAssist editor={editor} monaco={monacoNs} projectId={projectId} path={active} openSignal={openSignal}
                    onUsage={addUsage}
                    onExplain={(question, selection) => { setChatOpen(true); setPendingAsk({ question, selection }) }} />
                )}
              </>
            ) : (
              <Welcome stacks={stacks} onOpen={openFile} files={files} />
            )}
          </div>

          {panelOpen && (
            <div className="ide-panel" style={{ height: panelH }}>
              <div className="ide-panel-drag" onMouseDown={() => { drag.current = true; document.body.style.cursor = 'row-resize' }} />
              <div className="ide-panel-tabs">
                <button className={panel === 'terminal' ? 'on' : ''} onClick={() => setPanel('terminal')}><SquareTerminal size={12} /> Terminal</button>
                <button className={panel === 'setup' ? 'on' : ''} onClick={() => setPanel('setup')}>
                  {settingUp ? <Loader2 size={12} className="spin" /> : <Package size={12} />} Environment
                </button>
                <span style={{ flex: 1 }} />
                <label className="auto-setup" title="Install dependencies automatically when the project opens or a manifest changes">
                  <input type="checkbox" checked={autoSetup} onChange={(e) => { setAutoSetup(e.target.checked); localStorage.setItem('cf.autoSetup', e.target.checked ? '1' : '0') }} />
                  auto-setup
                </label>
                {panel === 'terminal' && <button title="New terminal" onClick={() => setTermGen((g) => g + 1)}><RotateCw size={12} /></button>}
                <button title="Hide panel" onClick={() => setPanelOpen(false)}><X size={13} /></button>
              </div>
              <div className="ide-panel-body">
                <div style={{ display: panel === 'terminal' ? 'block' : 'none', height: '100%' }}>
                  <TerminalPanel ref={term} projectId={projectId} visible={panel === 'terminal'} generation={termGen} />
                </div>
                {panel === 'setup' && <SetupPanel stacks={stacks} status={stackStatus} log={setupLog} settingUp={settingUp} onSetup={startSetup} onRunInTerminal={runCmd} />}
              </div>
            </div>
          )}
        </div>

        <div className="ide-chat-col">
          {chatOpen && (
            <AiChat projectId={projectId} getContext={getContext} pending={pendingAsk} onPendingConsumed={() => setPendingAsk(null)}
              onInsert={insertCode} onAgentTask={agentTask} onUsage={addUsage} onClose={() => setChatOpen(false)} />
          )}
        </div>
      </div>

      <div className="ide-status">
        <span className={`st-env ${envState}`}>
          {envState === 'setting' ? <><Loader2 size={11} className="spin" /> setting up environment…</>
            : envState === 'ready' ? <><CheckCircle2 size={11} /> environment ready</>
            : envState === 'missing' ? <><AlertTriangle size={11} /> toolchain missing</>
            : <><Package size={11} /> dependencies not installed</>}
        </span>
        {!panelOpen && <button onClick={() => setPanelOpen(true)}><SquareTerminal size={11} /> terminal</button>}
        <span style={{ flex: 1 }} />
        {active && <span>Ln {cursor.line}, Col {cursor.col}{cursor.sel ? ` (${cursor.sel} selected)` : ''}</span>}
        {active && <span>{editor?.getModel()?.getLanguageId()}</span>}
        <span title="Tokens / cost of inline AI and assistant in this session">✨ {aiUsage.tokens.toLocaleString()} tok · ${aiUsage.cost.toFixed(3)}</span>
      </div>
    </div>
  )
}

function SandboxChip({ sb }: { sb: Sandbox }) {
  const isolated = sb.mode === 'container'
  const tip = isolated
    ? [`Commands, servers and the terminal run in an isolated ${sb.cli} container`, `image: ${sb.image} (${sb.image_source})`,
       `container: ${sb.container}`, `network: ${sb.network} · runtime: ${sb.runtime}`,
       `limits: ${sb.limits?.memory} RAM · ${sb.limits?.cpus} CPUs · ${sb.limits?.pids} processes`,
       'only this project folder is mounted; no host environment variables'].join('\n')
    : sb.error ?? `Commands run directly on this machine — ${sb.reason ?? ''}`
  return (
    <motion.span className={`sandbox-chip ${isolated ? 'on' : sb.error ? 'err' : 'off'}`} title={tip}
      initial={{ opacity: 0, x: -6 }} animate={{ opacity: 1, x: 0 }}>
      {isolated ? <Lock size={11} /> : <ShieldAlert size={11} />}
      {isolated ? <>Isolated<em>{sb.image?.split('/').pop()}</em></> : sb.error ? 'Sandbox unavailable' : 'Not isolated'}
    </motion.span>
  )
}

function Welcome({ stacks, files, onOpen }: { stacks: Stack[]; files: string[]; onOpen: (p: string) => void }) {
  const readme = files.find((f) => /^readme\.md$/i.test(f))
  const entry = files.find((f) => /(^|\/)(main|app|index|server)\.(py|ts|tsx|js|go|rs|java|cs)$/.test(f))
  return (
    <div className="ide-welcome">
      <motion.div initial={{ opacity: 0, y: 14 }} animate={{ opacity: 1, y: 0 }}>
        <Sparkles size={30} color="var(--planner)" />
        <h3>Open a file to start editing</h3>
        <p>Select code and press <kbd>⌘I</kbd> to edit it with AI, <kbd>⌘⇧E</kbd> to explain it, <kbd>⌘S</kbd> to save.</p>
        <div className="welcome-actions">
          {readme && <button className="suggestion" onClick={() => onOpen(readme)}>📝 {readme}</button>}
          {entry && <button className="suggestion" onClick={() => onOpen(entry)}>{fileIcon(entry)} {entry}</button>}
        </div>
        {stacks.length > 0 && <div className="welcome-stacks">Detected: {stacks.map((s) => `${s.stack} (${s.manifest})`).join(' · ')}</div>}
      </motion.div>
    </div>
  )
}

function SetupPanel({ stacks, status, log, settingUp, onSetup, onRunInTerminal }: {
  stacks: Stack[]; status: StackStatus; log: string; settingUp: boolean; onSetup: (force?: boolean) => void; onRunInTerminal: (c: string) => void
}) {
  const ref = useRef<HTMLPreElement>(null)
  useEffect(() => { if (ref.current) ref.current.scrollTop = ref.current.scrollHeight }, [log])
  return (
    <div className="setup-panel">
      <div className="setup-stacks">
        {stacks.map((s) => (
          <div key={s.manifest} className="setup-stack">
            <b>{s.stack}</b> <code>{s.manifest}</code>
            {!s.installed ? (
              <span className="missing">toolchain “{s.toolchain}” not found — <button className="link" onClick={() => onRunInTerminal(s.install_hint)}>install: {s.install_hint}</button></span>
            ) : !s.setup ? <span className="ok">no setup needed</span>
              : status[s.manifest]?.status === 'running' ? <span><Loader2 size={11} className="spin" /> installing…</span>
              : s.ready ? <span className="ok">✓ ready</span>
              : status[s.manifest]?.status === 'failed' ? <span className="missing">setup failed — see log</span>
              : <span className="pending">not installed · <code>{s.setup}</code></span>}
          </div>
        ))}
        {!stacks.length && <div style={{ color: 'var(--dim)' }}>No dependency manifest detected — nothing to install.</div>}
        <button className="btn sm" disabled={settingUp || !stacks.some((s) => s.setup)} onClick={() => onSetup(false)}><Wrench size={12} /> Install missing</button>
      </div>
      <pre ref={ref} className="setup-log">{log || 'Setup output appears here.'}</pre>
    </div>
  )
}
