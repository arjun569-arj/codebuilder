import { AnimatePresence, motion } from 'framer-motion'
import { Check, RotateCcw } from 'lucide-react'
import { Fragment } from 'react'
import { AGENTS } from './meta'

const SUB: Record<string, string> = { planner: 'explore · plan', review: 'your approval', baseline: 'tests before', builder: 'edits code', tester: 'smoke · regression', done: 'review diff' }

interface Props {
  phase: string | null
  owner: string | null
  attempt: number
  waiting: boolean
  waitingKind?: string
  failed: boolean
  hasBaseline: boolean
}

export function Pipeline({ phase, owner, attempt, waiting, waitingKind, failed, hasBaseline }: Props) {
  const ORDER = hasBaseline ? ['planner', 'review', 'baseline', 'builder', 'tester', 'done'] : ['planner', 'review', 'builder', 'tester', 'done']
  // While a builder/tester tool waits on the human, keep that agent highlighted.
  const current = phase === 'human' ? (owner === 'tester' ? 'tester' : 'builder') : phase === 'escalate' ? 'tester' : phase
  const idx = ORDER.indexOf(current ?? '')

  return (
    <div className="pipeline">
      {ORDER.map((key, i) => {
        const meta = AGENTS[key]
        const active = key === current && key !== 'done'
        const done = (idx > i || (key === 'done' && current === 'done')) && !(key === 'done' && failed)
        const flowing = idx === i + 1 && !waiting && current !== 'done'
        return (
          <Fragment key={key}>
            <div className={`node ${active ? 'active' : ''} ${done ? 'done' : ''}`} style={{ ['--c' as any]: meta.color }}>
              <motion.div className="orb" animate={active ? { y: [0, -3, 0] } : { y: 0 }} transition={{ repeat: active ? Infinity : 0, duration: 1.8 }}>
                <AnimatePresence mode="wait">
                  {done && key !== 'done' ? (
                    <motion.span key="ok" initial={{ scale: 0, rotate: -90 }} animate={{ scale: 1, rotate: 0 }} exit={{ scale: 0 }} style={{ display: 'grid' }}>
                      <Check size={18} strokeWidth={2.6} />
                    </motion.span>
                  ) : (
                    <motion.span key="ic" initial={{ scale: 0 }} animate={{ scale: 1 }} exit={{ scale: 0 }} style={{ display: 'grid' }}>
                      {meta.icon(18)}
                    </motion.span>
                  )}
                </AnimatePresence>
                {active && (
                  <>
                    <motion.span className="ring" animate={{ opacity: [0.9, 0], scale: [1, 1.35] }} transition={{ repeat: Infinity, duration: 1.6, ease: 'easeOut' }} />
                    <motion.span className="ring" animate={{ opacity: [0.9, 0], scale: [1, 1.35] }} transition={{ repeat: Infinity, duration: 1.6, ease: 'easeOut', delay: 0.8 }} />
                  </>
                )}
                {key === 'done' && done && (
                  <motion.span className="ring" initial={{ opacity: 1, scale: 1 }} animate={{ opacity: 0, scale: 2.2 }} transition={{ duration: 1.2 }} />
                )}
              </motion.div>
              <span className="label">{meta.label}</span>
              <span className="sub">
                {active && waiting ? (waitingKind === 'plan_review' ? 'awaiting you' : 'needs your input') : SUB[key]}
              </span>
            </div>
            {i < ORDER.length - 1 && (
              <Connector
                from={meta.color}
                to={AGENTS[ORDER[i + 1]].color}
                lit={idx > i}
                flowing={flowing}
                loop={key === 'builder' && attempt > 0 ? attempt : 0}
              />
            )}
          </Fragment>
        )
      })}
    </div>
  )
}

function Connector({ from, to, lit, flowing, loop }: { from: string; to: string; lit: boolean; flowing: boolean; loop: number }) {
  const id = `g${from}${to}`.replace(/[^a-z0-9]/gi, '')
  return (
    <div style={{ flex: 1, position: 'relative', height: 44, alignSelf: 'flex-start', marginTop: 0 }}>
      <svg width="100%" height="44" style={{ position: 'absolute', inset: 0, overflow: 'visible' }}>
        <defs>
          <linearGradient id={id} x1="0" x2="1">
            <stop offset="0" stopColor={from} />
            <stop offset="1" stopColor={to} />
          </linearGradient>
        </defs>
        <line x1="0" y1="22" x2="100%" y2="22" stroke="rgba(255,255,255,0.08)" strokeWidth="2" />
        <motion.line
          x1="0" y1="22" x2="100%" y2="22" stroke={`url(#${id})`} strokeWidth="2"
          initial={{ pathLength: 0, opacity: 0 }}
          animate={{ pathLength: lit ? 1 : 0, opacity: lit ? 1 : 0 }}
          transition={{ duration: 0.8, ease: 'easeInOut' }}
        />
        {flowing && <line className="flow-line" x1="0" y1="22" x2="100%" y2="22" stroke={`url(#${id})`} strokeWidth="2.5" />}
      </svg>
      {flowing && (
        <motion.div
          style={{ position: 'absolute', top: 18, width: 8, height: 8, borderRadius: 8, background: to, boxShadow: `0 0 12px ${to}` }}
          animate={{ left: ['0%', '100%'] }}
          transition={{ repeat: Infinity, duration: 1.2, ease: 'easeInOut' }}
        />
      )}
      <AnimatePresence>
        {loop > 0 && (
          <motion.div
            key={loop}
            initial={{ opacity: 0, y: 6, scale: 0.8 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0 }}
            style={{ position: 'absolute', left: 0, right: 0, margin: '0 auto', width: 'fit-content', top: 30, display: 'flex', alignItems: 'center', gap: 4,
              fontSize: 10.5, color: 'var(--human)', background: 'rgba(251,191,36,.1)', border: '1px solid rgba(251,191,36,.3)', padding: '2px 7px', borderRadius: 99, whiteSpace: 'nowrap' }}
          >
            <motion.span animate={{ rotate: -360 }} transition={{ repeat: Infinity, duration: 2, ease: 'linear' }} style={{ display: 'grid' }}>
              <RotateCcw size={10} />
            </motion.span>
            fix loop #{loop}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}
