import { motion } from 'framer-motion'
import { AlertTriangle, Boxes, FileCode2, FlaskConical, HelpCircle, ListChecks, Terminal } from 'lucide-react'
import type { Plan } from '../lib/types'

const card = {
  hidden: { opacity: 0, y: 18, scale: 0.98 },
  show: (i: number) => ({ opacity: 1, y: 0, scale: 1, transition: { delay: i * 0.07, type: 'spring' as const, damping: 20 } }),
}

export function PlanView({ plan }: { plan: Plan | null }) {
  if (!plan) return <div className="empty">The planner is designing the architecture…</div>
  let i = 0
  return (
    <div className="plan">
      <motion.div className="card wide" variants={card} custom={i++} initial="hidden" animate="show">
        <div className="plan-title">{plan.title}</div>
        <p>{plan.summary}</p>
        <div className="stack">
          <span className="chip" style={{ borderColor: 'rgba(167,139,250,.4)' }}>{plan.language}</span>
          <span className="chip">{plan.project_type.replace('_', ' ')}</span>
          {plan.stack.map((s) => <span key={s} className="chip">{s}</span>)}
        </div>
      </motion.div>

      <motion.div className="card" variants={card} custom={i++} initial="hidden" animate="show">
        <h4><ListChecks size={13} /> Build steps</h4>
        <div className="steps">
          {plan.steps.map((s, n) => (
            <motion.div className="step" key={s.id} initial={{ opacity: 0, x: -10 }} animate={{ opacity: 1, x: 0 }} transition={{ delay: 0.25 + n * 0.05 }}>
              <span className="n">{n + 1}</span>
              <div><b>{s.title}</b><span>{s.detail}</span></div>
            </motion.div>
          ))}
        </div>
      </motion.div>

      <div style={{ display: 'grid', gap: 14, alignContent: 'start' }}>
        <motion.div className="card" variants={card} custom={i++} initial="hidden" animate="show">
          <h4><Terminal size={13} /> Commands</h4>
          <div className="kv">
            {(['setup', 'build', 'test', 'run'] as const).map((k) => (
              <FragmentKV key={k} k={k} v={plan.commands[k]} />
            ))}
            <span>preview</span><code>{plan.preview.kind === 'none' ? '—' : plan.preview.kind === 'static' ? `static · ${plan.preview.entry}` : plan.preview.command}</code>
          </div>
        </motion.div>
        <motion.div className="card" variants={card} custom={i++} initial="hidden" animate="show">
          <h4><Boxes size={13} /> Architecture</h4>
          <p style={{ whiteSpace: 'pre-wrap' }}>{plan.architecture}</p>
        </motion.div>
      </div>

      <motion.div className="card" variants={card} custom={i++} initial="hidden" animate="show">
        <h4><FileCode2 size={13} /> Files ({plan.files.length})</h4>
        <div className="list">
          {plan.files.map((f) => <div className="li" key={f.path}><code>{f.path}</code><span className="d">{f.purpose}</span></div>)}
        </div>
      </motion.div>

      <motion.div className="card" variants={card} custom={i++} initial="hidden" animate="show">
        <h4><FlaskConical size={13} /> Test plan ({plan.test_plan.length})</h4>
        <div className="list">
          {plan.test_plan.map((t) => (
            <div className="li" key={t.id}><span className="kind">{t.kind}</span><div><b style={{ fontSize: 12.5 }}>{t.name}</b><div className="d">{t.description}</div></div></div>
          ))}
        </div>
      </motion.div>

      {(plan.assumptions.length > 0 || plan.risks.length > 0 || plan.questions.length > 0) && (
        <motion.div className="card wide" variants={card} custom={i++} initial="hidden" animate="show">
          <h4><HelpCircle size={13} /> Assumptions, questions & risks</h4>
          <div className="list">
            {plan.assumptions.map((a) => <div className="li" key={a}><span className="chip">assume</span><span className="d">{a}</span></div>)}
            {plan.questions.map((q) => <div className="li" key={q.id}><span className="chip" style={{ color: 'var(--human)' }}>ask</span><span className="d">{q.question}</span></div>)}
            {plan.risks.map((r) => <div className="li" key={r}><AlertTriangle size={12} color="var(--human)" /><span className="d">{r}</span></div>)}
          </div>
        </motion.div>
      )}
    </div>
  )
}

function FragmentKV({ k, v }: { k: string; v: string }) {
  return (
    <>
      <span>{k}</span>
      <code>{v || '—'}</code>
    </>
  )
}
