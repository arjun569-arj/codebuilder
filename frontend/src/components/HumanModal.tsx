import { motion } from 'framer-motion'
import { CheckCircle2, ClipboardCheck, MessageCircleQuestion, PencilLine, RotateCcw, ShieldAlert, Square, Terminal, XCircle } from 'lucide-react'
import { useState } from 'react'
import type { Plan } from '../lib/types'

interface Props {
  value: any
  onSubmit: (value: unknown) => Promise<void>
  onShowPlan: () => void
}

export function HumanModal({ value, onSubmit, onShowPlan }: Props) {
  const [busy, setBusy] = useState(false)
  const submit = async (v: unknown) => {
    setBusy(true)
    try {
      await onSubmit(v)
    } finally {
      setBusy(false)
    }
  }
  return (
    <motion.div className="overlay" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}>
      <motion.div
        className="modal"
        initial={{ opacity: 0, y: 40, scale: 0.94, rotateX: 12 }}
        animate={{ opacity: 1, y: 0, scale: 1, rotateX: 0 }}
        exit={{ opacity: 0, y: 30, scale: 0.96 }}
        transition={{ type: 'spring', damping: 22, stiffness: 260 }}
      >
        {value.kind === 'plan_review' && <PlanReview plan={value.plan} busy={busy} submit={submit} onShowPlan={onShowPlan} />}
        {value.kind === 'question' && <Question v={value} busy={busy} submit={submit} />}
        {value.kind === 'confirm_command' && <Confirm v={value} busy={busy} submit={submit} />}
        {value.kind === 'escalate' && <Escalate v={value} busy={busy} submit={submit} />}
      </motion.div>
    </motion.div>
  )
}

type Sub = { busy: boolean; submit: (v: unknown) => void }

function PlanReview({ plan, busy, submit, onShowPlan }: Sub & { plan: Plan; onShowPlan: () => void }) {
  const [answers, setAnswers] = useState<Record<string, string>>(() => Object.fromEntries(plan.questions.map((q) => [q.question, q.default])))
  const [feedback, setFeedback] = useState('')
  const [revising, setRevising] = useState(false)
  return (
    <>
      <h3><ClipboardCheck size={20} color="var(--human)" /> Review the plan</h3>
      <p className="lead">The planner designed <b style={{ color: 'var(--text)' }}>{plan.title}</b>. Approve it to start building, or ask for changes.</p>
      <div className="mini-plan">
        <div className="card"><h4>Stack</h4><div className="stack" style={{ marginTop: 0 }}>{[plan.language, ...plan.stack].slice(0, 6).map((s) => <span className="chip" key={s}>{s}</span>)}</div></div>
        <div className="card"><h4>Scope</h4><div style={{ fontSize: 13 }}>{plan.steps.length} steps · {plan.files.length} files · {plan.test_plan.length} tests</div>
          <button className="icon-btn" style={{ marginTop: 8 }} onClick={onShowPlan}>View full plan</button></div>
      </div>
      {plan.questions.length > 0 && (
        <div style={{ marginBottom: 6 }}>
          {plan.blocking_questions && <div className="notice warn" style={{ marginBottom: 12 }}>These answers change the plan — use “Re-plan” after answering.</div>}
          {plan.questions.map((q, i) => (
            <motion.div className="q" key={q.id} initial={{ opacity: 0, x: -10 }} animate={{ opacity: 1, x: 0 }} transition={{ delay: 0.1 + i * 0.06 }}>
              <label>{q.question}</label>
              <div className="opts">
                {q.options.map((o) => (
                  <button key={o} className={`opt ${answers[q.question] === o ? 'sel' : ''}`} onClick={() => setAnswers({ ...answers, [q.question]: o })}>{o}</button>
                ))}
              </div>
              <input className="field" placeholder="Or type your own answer" value={q.options.includes(answers[q.question]) ? '' : answers[q.question] ?? ''}
                onChange={(e) => setAnswers({ ...answers, [q.question]: e.target.value })} />
            </motion.div>
          ))}
        </div>
      )}
      {revising && (
        <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }}>
          <textarea className="field" rows={3} autoFocus placeholder="What should change? e.g. use PostgreSQL instead of SQLite, add authentication…" value={feedback} onChange={(e) => setFeedback(e.target.value)} />
        </motion.div>
      )}
      <div className="actions">
        {!revising ? (
          <button className="btn" disabled={busy} onClick={() => setRevising(true)}><PencilLine size={15} /> Request changes</button>
        ) : (
          <button className="btn" disabled={busy || (!feedback.trim() && !plan.questions.length)} onClick={() => submit({ action: 'revise', feedback, answers })}><RotateCcw size={15} /> Re-plan</button>
        )}
        {plan.blocking_questions && !revising && (
          <button className="btn" disabled={busy} onClick={() => submit({ action: 'revise', feedback: '', answers })}><RotateCcw size={15} /> Re-plan with answers</button>
        )}
        <button className="btn primary" disabled={busy} onClick={() => submit({ action: 'approve', answers })}>
          {busy ? <span className="spinner" /> : <CheckCircle2 size={15} />} Approve & build
        </button>
      </div>
    </>
  )
}

function Question({ v, busy, submit }: Sub & { v: any }) {
  const [answer, setAnswer] = useState('')
  return (
    <>
      <h3><MessageCircleQuestion size={20} color="var(--human)" /> The {v.agent} needs your input</h3>
      <p className="lead">{v.question}</p>
      {v.options?.length > 0 && (
        <div className="opts">
          {v.options.map((o: string) => <button key={o} className={`opt ${answer === o ? 'sel' : ''}`} onClick={() => setAnswer(o)}>{o}</button>)}
        </div>
      )}
      <textarea className="field" rows={3} autoFocus placeholder="Your answer" value={answer} onChange={(e) => setAnswer(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) submit({ answer }) }} />
      <div className="actions">
        <button className="btn" disabled={busy} onClick={() => submit({ answer: '' })}>Let the agent decide</button>
        <button className="btn primary" disabled={busy || !answer.trim()} onClick={() => submit({ answer })}>Send answer</button>
      </div>
    </>
  )
}

function Confirm({ v, busy, submit }: Sub & { v: any }) {
  return (
    <>
      <h3><ShieldAlert size={20} color="var(--human)" /> Confirm a sensitive command</h3>
      <p className="lead">The {v.agent} wants to run a command that could change things outside the project or delete data.</p>
      <div className="cmd-box"><Terminal size={13} style={{ verticalAlign: -2, marginRight: 8 }} />{v.command}</div>
      <div className="actions">
        <button className="btn danger" disabled={busy} onClick={() => submit({ approved: false })}><XCircle size={15} /> Deny</button>
        <button className="btn primary" disabled={busy} onClick={() => submit({ approved: true })}><CheckCircle2 size={15} /> Allow once</button>
      </div>
    </>
  )
}

function Escalate({ v, busy, submit }: Sub & { v: any }) {
  const [hint, setHint] = useState('')
  return (
    <>
      <h3><ShieldAlert size={20} color="var(--danger)" /> Still failing after {v.attempts} fix attempts</h3>
      <p className="lead">The builder couldn’t get verification to pass automatically. Give it a hint and retry, or stop here.</p>
      {v.failed.map((f: any) => (
        <div key={f.name} className="stage failed" style={{ marginBottom: 10 }}>
          <div className="stage-head"><XCircle size={16} className="bad" /><b>{f.name}</b><code>{f.command}</code></div>
          <pre>{f.output}</pre>
        </div>
      ))}
      <textarea className="field" rows={3} placeholder="Optional hint, e.g. 'the test expects ISO dates' or 'drop the e2e test'" value={hint} onChange={(e) => setHint(e.target.value)} />
      <div className="actions">
        <button className="btn danger" disabled={busy} onClick={() => submit({ action: 'stop' })}><Square size={14} /> Stop</button>
        <button className="btn primary" disabled={busy} onClick={() => submit({ action: 'retry', hint })}><RotateCcw size={15} /> Retry with hint</button>
      </div>
    </>
  )
}
