import { AnimatePresence, motion } from 'framer-motion'
import { ArrowRight, Brain, FlaskConical, FolderGit2, Hammer, Sparkles, SquarePlus, Code2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { api } from '../lib/api'
import type { TestMode } from '../lib/types'
import { TestModePicker } from './TestModePicker'

const NEW_EXAMPLES = [
  'A kanban board web app with drag & drop, local storage and a dark glass UI',
  'A Go REST API for a URL shortener with SQLite and full unit tests',
  'A Rust CLI that finds duplicate files by content hash, with tests',
  'A Python FastAPI + HTML dashboard that tracks personal expenses with charts',
]
const REPO_EXAMPLES = [
  'Add input validation to the signup endpoint and return 422 with field errors',
  'Fix the bug where the cart total ignores discounts, add a regression test',
  'Add pagination to the users list API and the table in the UI',
  'Refactor the date helpers to use one formatter, keep behaviour identical',
]

type Source = 'new' | 'repo'

export function Hero({ onStart, busy, onIde }: { onStart: (prompt: string, testMode: TestMode, repoPath?: string) => void; busy: boolean; onIde: (path: string) => void }) {
  const [source, setSource] = useState<Source>('new')
  const [value, setValue] = useState('')
  const [path, setPath] = useState('')
  const [mode, setMode] = useState<TestMode>('both')
  const [recent, setRecent] = useState<{ path: string; name: string }[]>([])
  const [ph, setPh] = useState('')
  const examples = source === 'new' ? NEW_EXAMPLES : REPO_EXAMPLES

  useEffect(() => {
    api.folders().then(setRecent).catch(() => {})
  }, [])
  useEffect(() => setMode(source === 'repo' ? 'regression' : 'both'), [source])

  // Typewriter placeholder that cycles through examples.
  useEffect(() => {
    let i = 0, j = 0, deleting = false
    const t = setInterval(() => {
      const s = examples[i]
      if (!deleting) {
        j++
        if (j > s.length + 25) deleting = true
      } else {
        j -= 3
        if (j <= 0) { deleting = false; i = (i + 1) % examples.length; j = 0 }
      }
      setPh(s.slice(0, Math.max(0, Math.min(j, s.length))))
    }, 38)
    return () => clearInterval(t)
  }, [examples])

  const ready = value.trim() && (source === 'new' || path.trim())
  const submit = () => ready && !busy && onStart(value.trim(), mode, source === 'repo' ? path.trim() : undefined)
  const container = { hidden: {}, show: { transition: { staggerChildren: 0.09 } } }
  const item = { hidden: { opacity: 0, y: 24, filter: 'blur(6px)' }, show: { opacity: 1, y: 0, filter: 'blur(0px)', transition: { type: 'spring' as const, damping: 18 } } }

  return (
    <motion.div className="hero" variants={container} initial="hidden" animate="show">
      <motion.div className="flow-badges" variants={item}>
        <span className="fb"><Brain size={13} color="var(--planner)" /> Explore & plan</span>
        <ArrowRight size={13} />
        <span className="fb"><Hammer size={13} color="var(--builder)" /> Edit code</span>
        <ArrowRight size={13} />
        <span className="fb"><FlaskConical size={13} color="var(--tester)" /> Smoke & regression</span>
        <ArrowRight size={13} />
        <span className="fb"><Sparkles size={13} color="var(--human)" /> Review diff</span>
      </motion.div>
      <motion.h2 variants={item}>
        Your coding agent. <span className="grad">Plans, codes,<br />tests and proves it.</span>
      </motion.h2>
      <motion.p className="sub" variants={item}>
        Start a new project or open an existing repository. The agents explore the code, make focused changes in any
        language, then prove nothing broke with smoke and regression tests against a pre-change baseline. You approve the
        plan and review every diff.
      </motion.p>

      <motion.div variants={item} className="source-tabs">
        {([['new', 'New project', <SquarePlus size={14} key="i" />], ['repo', 'Existing codebase', <FolderGit2 size={14} key="i" />]] as const).map(([id, label, icon]) => (
          <button key={id} className={`source-tab ${source === id ? 'on' : ''}`} onClick={() => setSource(id)}>
            {source === id && <motion.span layoutId="source-pill" className="seg-pill" transition={{ type: 'spring', stiffness: 400, damping: 32 }} />}
            <span style={{ position: 'relative', display: 'flex', alignItems: 'center', gap: 7 }}>{icon}{label}</span>
          </button>
        ))}
      </motion.div>

      <motion.div className="prompt-wrap" variants={item}>
        <div className="prompt">
          <AnimatePresence initial={false}>
            {source === 'repo' && (
              <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} style={{ overflow: 'hidden' }}>
                <div className="path-row">
                  <FolderGit2 size={16} color="var(--builder)" />
                  <input value={path} onChange={(e) => setPath(e.target.value)} placeholder="/path/to/your/repo  (absolute path or ~/…)" spellCheck={false} />
                  <button className="ide-open-btn" disabled={!path.trim()} onClick={() => onIde(path.trim())} title="Open the folder in the editor — environment is set up automatically">
                    <Code2 size={13} /> Open in IDE
                  </button>
                </div>
                {recent.length > 0 && (
                  <div className="recent">
                    {recent.slice(0, 5).map((r) => (
                      <button key={r.path} className={`chip ${path === r.path ? 'on' : ''}`} onClick={() => setPath(r.path)} title={r.path}>{r.name}</button>
                    ))}
                  </div>
                )}
              </motion.div>
            )}
          </AnimatePresence>
          <textarea
            autoFocus
            value={value}
            placeholder={ph + '▍'}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) submit()
            }}
          />
          <div className="prompt-bar">
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <span style={{ fontSize: 12, color: 'var(--dim)' }}>Tests</span>
              <TestModePicker value={mode} onChange={setMode} layoutId="hero-mode" />
            </div>
            <button className="go" disabled={!ready || busy} onClick={submit}>
              {busy ? <span className="spinner" /> : <Sparkles size={15} />} {source === 'repo' ? 'Start task' : 'Build it'}
            </button>
          </div>
        </div>
      </motion.div>
      <motion.div className="suggestions" variants={item}>
        {examples.map((s) => (
          <button key={s} className="suggestion" onClick={() => setValue(s)}>{s.length > 58 ? s.slice(0, 56) + '…' : s}</button>
        ))}
      </motion.div>
    </motion.div>
  )
}
