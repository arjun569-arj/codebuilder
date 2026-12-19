import { AnimatePresence, motion } from 'framer-motion'
import { AlertTriangle, CheckCircle2, FileCode2, Info, Search, Terminal as TermIcon, XCircle } from 'lucide-react'
import { useEffect, useRef } from 'react'
import type { FeedItem } from '../lib/types'
import { agentMeta } from './meta'

const TOOL_LABEL: Record<string, string> = { list_files: 'Listing', read_file: 'Reading', grep: 'Searching', ask_user: 'Asking you' }

export function ActivityFeed({ feed, working, activeAgent }: { feed: FeedItem[]; working: boolean; activeAgent: string | null }) {
  const end = useRef<HTMLDivElement>(null)
  const box = useRef<HTMLDivElement>(null)
  const stick = useRef(true)

  useEffect(() => {
    const el = box.current?.parentElement
    if (!el) return
    const onScroll = () => (stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120)
    el.addEventListener('scroll', onScroll)
    return () => el.removeEventListener('scroll', onScroll)
  }, [])
  useEffect(() => {
    if (stick.current) end.current?.scrollIntoView({ block: 'end' })
  }, [feed])

  if (!feed.length) {
    return (
      <div className="empty">
        <div>
          <div className="typing-dots" style={{ ['--c' as any]: 'var(--planner)', marginBottom: 12 }}><span /><span /><span /></div>
          Spinning up the planner…
        </div>
      </div>
    )
  }

  const meta = agentMeta(activeAgent)
  return (
    <div className="feed" ref={box}>
      <AnimatePresence initial={false}>
        {feed.map((it) => (
          <motion.div
            key={it.id}
            layout="position"
            initial={{ opacity: 0, y: 12, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            transition={{ type: 'spring', stiffness: 380, damping: 30 }}
          >
            <Item it={it} />
          </motion.div>
        ))}
      </AnimatePresence>
      {working && (
        <motion.div className="fi" style={{ ['--c' as any]: meta.color, paddingLeft: 34 }} initial={{ opacity: 0 }} animate={{ opacity: 1 }}>
          <div className="typing-dots"><span /><span /><span /></div>
        </motion.div>
      )}
      <div ref={end} />
    </div>
  )
}

function Item({ it }: { it: FeedItem }) {
  const m = agentMeta(it.kind === 'phase' ? it.phase : it.agent)
  const style = { ['--c' as any]: m.color }

  switch (it.kind) {
    case 'phase':
      return (
        <div className="phase-divider" style={style}>
          {m.icon(13)} {it.phase === 'done' ? 'Finished' : m.label}
          {it.attempt ? ` · fix attempt ${it.attempt}` : ''}
        </div>
      )
    case 'thinking':
      return (
        <div className="fi" style={style}>
          <div className="av">{m.icon(13)}</div>
          <div className="body">
            <div className="who">{m.label} · reasoning</div>
            <div className="thinking">{it.text}{it.live && <span className="caret" />}</div>
          </div>
        </div>
      )
    case 'text':
      return (
        <div className="fi" style={style}>
          <div className="av">{m.icon(13)}</div>
          <div className="body">
            <div className="who">{m.label}</div>
            <div className="msg">{it.text}{it.live && <span className="caret" />}</div>
          </div>
        </div>
      )
    case 'tool':
      return (
        <div className="fi" style={{ ...style, paddingLeft: 34 }}>
          <div className="row-card" style={{ flex: 1 }}>
            <Search size={13} color="var(--muted)" />
            <span style={{ color: 'var(--muted)' }}>{TOOL_LABEL[it.name] ?? it.name}</span>
            <code>{it.name === 'grep' ? `/${it.input.pattern}/ ${it.input.glob ?? it.input.path ?? ''}` : (it.input.path ?? it.input.question ?? '')}{it.input.start_line ? ` :${it.input.start_line}-${it.input.end_line ?? ''}` : ''}</code>
          </div>
        </div>
      )
    case 'file':
      return (
        <div className="fi" style={{ ...style, paddingLeft: 34 }}>
          <motion.div className="row-card" style={{ flex: 1 }} initial={{ boxShadow: `0 0 0 1px ${m.color}` }} animate={{ boxShadow: '0 0 0 0px transparent' }} transition={{ duration: 1.2 }}>
            <FileCode2 size={13} color={m.color} />
            <span className={`tag ${it.action}`}>{it.action}</span>
            <code>{it.path}</code>
            <span className="meta">{it.detail}</span>
          </motion.div>
        </div>
      )
    case 'command':
      return (
        <div className="fi" style={{ ...style, paddingLeft: 34 }}>
          <div className="row-card" style={{ flex: 1 }}>
            {it.running ? <span className="spinner" style={style} /> : it.exit === 0 ? <CheckCircle2 size={14} className="ok" /> : <XCircle size={14} className="bad" />}
            <TermIcon size={13} color="var(--muted)" />
            <code>{it.command}</code>
            {!it.running && <span className="meta">exit {it.exit}{it.duration != null ? ` · ${it.duration}s` : ''}</span>}
          </div>
        </div>
      )
    case 'notice':
      return (
        <div className={`notice ${it.tone}`}>
          {it.tone === 'success' ? <CheckCircle2 size={15} /> : it.tone === 'info' ? <Info size={15} /> : <AlertTriangle size={15} />}
          {it.text}
        </div>
      )
    case 'user':
      return (
        <div className="user-bubble-row">
          <div className="user-bubble">
            {it.root && <div className="ub-meta">📂 {it.root}</div>}
            <div className="msg">{it.text}</div>
            {it.testMode && <div className="ub-meta">tests: {it.testMode}</div>}
          </div>
        </div>
      )
    case 'human':
      return (
        <div className="fi" style={{ ['--c' as any]: 'var(--human)' }}>
          <div className="av">{agentMeta('human').icon(13)}</div>
          <div className="body">
            <div className="who">You</div>
            <div className="msg">{it.text}</div>
          </div>
        </div>
      )
  }
}
