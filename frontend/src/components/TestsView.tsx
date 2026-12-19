import { AnimatePresence, motion } from 'framer-motion'
import { AlertTriangle, CheckCircle2, ChevronDown, History, MinusCircle, XCircle } from 'lucide-react'
import { useState } from 'react'
import type { Plan, Stage } from '../lib/types'

const ORDER = ['baseline', 'setup', 'build', 'smoke', 'tests', 'regression', 'preview']
const LABEL: Record<string, string> = { baseline: 'Baseline', setup: 'Setup', build: 'Build', smoke: 'Smoke', tests: 'Test suite', regression: 'Regression', preview: 'Preview' }

export function TestsView({ stages, plan }: { stages: Record<string, Stage>; plan: Plan | null }) {
  const list = ORDER.map((n) => stages[n]).filter(Boolean)
  const base = stages.baseline
  return (
    <div className="tests">
      {!list.length && (
        <div className="empty" style={{ height: 140 }}>
          Existing codebases get a baseline run first. After the builder finishes: setup → build → smoke → regression (compared with the baseline) → live preview.
        </div>
      )}
      {base && (
        <div className="baseline-strip">
          <History size={14} /> Baseline before the change: <b>{base.status === 'passed' ? 'all tests passing' : base.status === 'running' ? 'running…' : base.note}</b>
        </div>
      )}
      <AnimatePresence>
        {list.filter((s) => s.name !== 'baseline').map((s, i) => <StageRow key={s.name} s={s} i={i} />)}
        {base && <StageRow key="baseline" s={base} i={list.length} />}
      </AnimatePresence>
      {plan && plan.test_plan.length > 0 && (
        <>
          <div className="section-label">Planned test cases</div>
          {plan.test_plan.map((t, i) => (
            <motion.div key={t.id} className="test-plan-item" initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: i * 0.04 }}>
              <span className={`kind k-${t.kind}`}>{t.kind}</span>
              <div><b>{t.name}</b> <span style={{ color: 'var(--muted)' }}>— {t.description}</span></div>
            </motion.div>
          ))}
        </>
      )}
    </div>
  )
}

function StageRow({ s, i }: { s: Stage; i: number }) {
  const [open, setOpen] = useState(s.status === 'failed')
  return (
    <motion.div layout className={`stage ${s.status}`} initial={{ opacity: 0, x: -14 }} animate={{ opacity: 1, x: 0 }} transition={{ delay: i * 0.05 }}>
      <button className="stage-head" style={{ width: '100%', textAlign: 'left' }} onClick={() => setOpen(!open)}>
        <AnimatePresence mode="wait">
          <motion.span key={s.status} initial={{ scale: 0 }} animate={{ scale: 1 }} style={{ display: 'grid' }}>
            {s.status === 'running' ? <span className="spinner" style={{ ['--c' as any]: 'var(--tester)' }} />
              : s.status === 'passed' ? <CheckCircle2 size={17} className="ok" />
              : s.status === 'skipped' ? <MinusCircle size={17} color="var(--dim)" />
              : s.status === 'warning' ? <AlertTriangle size={17} color="var(--human)" />
              : <XCircle size={17} className="bad" />}
          </motion.span>
        </AnimatePresence>
        <b>{LABEL[s.name] ?? s.name}</b>
        <code>{s.command}</code>
        {s.duration != null && <span style={{ fontSize: 11, color: 'var(--dim)' }}>{s.duration}s</span>}
        {s.output && <ChevronDown size={14} style={{ transform: open ? 'rotate(180deg)' : 'none', transition: 'transform .2s', color: 'var(--dim)' }} />}
      </button>
      {(s.note || (s.regressions && s.regressions.length > 0)) && (
        <div className="stage-note">
          {s.note && <div>{s.note}</div>}
          {s.regressions && s.regressions.length > 0 && (
            <div className="reg-list">
              {s.regressions.slice(0, 20).map((r) => <span key={r} className="reg">{r}</span>)}
            </div>
          )}
        </div>
      )}
      <AnimatePresence>
        {open && s.output && (
          <motion.pre initial={{ height: 0 }} animate={{ height: 'auto' }} exit={{ height: 0 }} style={{ overflow: 'hidden' }}>
            {s.output}
          </motion.pre>
        )}
      </AnimatePresence>
    </motion.div>
  )
}
