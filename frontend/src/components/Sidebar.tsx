import { motion, AnimatePresence } from 'framer-motion'
import { Code2, Lock, Plus, ShieldAlert } from 'lucide-react'
import type { RunInfo } from '../lib/types'

interface Props {
  runs: RunInfo[]
  current: string | null
  onSelect: (id: string | null) => void
  toolchains: Record<string, string>
  sandbox?: { mode: string; cli?: string | null; reason?: string; error?: string } | null
}

export function Sidebar({ runs, current, onSelect, toolchains, sandbox }: Props) {
  return (
    <aside className="sidebar">
      <div className="brand">
        <motion.div className="logo" initial={{ rotate: -90, scale: 0 }} animate={{ rotate: 0, scale: 1 }} transition={{ type: 'spring', stiffness: 200, damping: 14 }}>
          <Code2 size={18} color="white" />
        </motion.div>
        <div className="hide-sm">
          <h1>CodeForge</h1>
          <small>plan · build · test · ship</small>
        </div>
      </div>
      <button className="new-btn" onClick={() => onSelect(null)} title="New project">
        <Plus size={16} />
        <span className="hide-sm">New project</span>
      </button>
      <div className="runs">
        <h3 className="hide-sm">Projects</h3>
        <AnimatePresence initial={false}>
          {runs.map((r, i) => (
            <motion.button
              key={r.id}
              layout
              initial={{ opacity: 0, x: -16 }}
              animate={{ opacity: 1, x: 0, transition: { delay: i * 0.03 } }}
              exit={{ opacity: 0, x: -16 }}
              className={`run-item ${current === r.id ? 'active' : ''}`}
              onClick={() => onSelect(r.id)}
              title={r.title}
            >
              <span className={`dot ${r.status}`} />
              <span className="t hide-sm">{r.title}</span>
            </motion.button>
          ))}
        </AnimatePresence>
        {!runs.length && <div className="hide-sm" style={{ color: 'var(--dim)', fontSize: 12, padding: '4px 8px' }}>No projects yet</div>}
      </div>
      {sandbox && (
        <div className={`side-sandbox hide-sm ${sandbox.mode === 'container' ? 'on' : sandbox.error ? 'err' : 'off'}`}
          title={sandbox.mode === 'container' ? `Agent commands, previews and terminals run in isolated ${sandbox.cli} containers`
            : sandbox.error ?? `Commands run directly on this machine: ${sandbox.reason ?? ''}`}>
          {sandbox.mode === 'container' ? <Lock size={12} /> : <ShieldAlert size={12} />}
          {sandbox.mode === 'container' ? `Isolated · ${sandbox.cli}` : sandbox.error ? 'Sandbox unavailable' : 'Not isolated · local'}
        </div>
      )}
      <div className="side-foot hide-sm" title="Toolchains detected on this machine">
        {Object.keys(toolchains).slice(0, 14).map((t) => (
          <span key={t} className="chip">{t}</span>
        ))}
      </div>
    </aside>
  )
}
