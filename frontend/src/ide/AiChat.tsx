import { AnimatePresence, motion } from 'framer-motion'
import { Bot, ClipboardCopy, CornerDownLeft, FileInput, Rocket, Sparkles, Trash2, X } from 'lucide-react'
import { Fragment, useEffect, useRef, useState } from 'react'
import { streamInline } from './aiClient'

export interface ChatMsg {
  id: number
  role: 'user' | 'assistant'
  text: string
  context?: string
  streaming?: boolean
  error?: boolean
}

export interface ChatContext {
  path: string | null
  content: string
  selection: { text: string; startLine: number; endLine: number } | null
}

interface Props {
  projectId: string
  getContext: () => ChatContext
  pending: { question: string; selection: ChatContext['selection'] } | null
  onPendingConsumed: () => void
  onInsert: (code: string) => void
  onAgentTask: (task: string) => void
  onUsage: (u: any) => void
  onClose: () => void
}

let nid = 1

/** Side chat about the open file / selection (streams), with handoff to the multi-agent workflow. */
export function AiChat({ projectId, getContext, pending, onPendingConsumed, onInsert, onAgentTask, onUsage, onClose }: Props) {
  const [msgs, setMsgs] = useState<ChatMsg[]>([])
  const [input, setInput] = useState('')
  const end = useRef<HTMLDivElement>(null)
  const abort = useRef<(() => void) | null>(null)

  useEffect(() => end.current?.scrollIntoView({ block: 'end' }), [msgs])

  const ask = (question: string, forcedSel?: ChatContext['selection']) => {
    const ctx = getContext()
    const sel = forcedSel ?? ctx.selection
    if (!ctx.path) {
      setMsgs((m) => [...m, { id: nid++, role: 'assistant', text: 'Open a file first, or use **Agent task** for project-wide work.', error: true }])
      return
    }
    const lines = ctx.content.split('\n').length
    const label = sel ? `${ctx.path}:${sel.startLine}-${sel.endLine}` : ctx.path
    const history = msgs.filter((m) => !m.error).slice(-6).map((m) => ({ role: m.role, text: m.text.slice(0, 2000) }))
    const userMsg: ChatMsg = { id: nid++, role: 'user', text: question, context: label }
    const botId = nid++
    setMsgs((m) => [...m, userMsg, { id: botId, role: 'assistant', text: '', streaming: true }])
    abort.current = streamInline({
      project_id: projectId, path: ctx.path, content: ctx.content, mode: 'ask', instruction: question, history,
      has_selection: !!sel, start_line: sel?.startLine ?? 1, end_line: sel?.endLine ?? lines, start_col: 1,
      end_col: sel ? sel.text.split('\n').at(-1)!.length + 1 : 1,
    }, {
      onDelta: (t) => setMsgs((m) => m.map((x) => (x.id === botId ? { ...x, text: x.text + t } : x))),
      onDone: (text, usage) => {
        onUsage(usage)
        setMsgs((m) => m.map((x) => (x.id === botId ? { ...x, text, streaming: false } : x)))
      },
      onError: (e) => setMsgs((m) => m.map((x) => (x.id === botId ? { ...x, text: e, streaming: false, error: true } : x))),
    })
  }

  useEffect(() => {
    if (pending) {
      ask(pending.question, pending.selection)
      onPendingConsumed()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pending])

  const send = () => {
    if (!input.trim()) return
    ask(input.trim())
    setInput('')
  }
  const ctx = getContext()

  return (
    <div className="ai-chat">
      <div className="ai-chat-head">
        <Bot size={15} color="var(--planner)" />
        <b>AI Assistant</b>
        <span style={{ flex: 1 }} />
        <button title="Clear" onClick={() => { abort.current?.(); setMsgs([]) }}><Trash2 size={13} /></button>
        <button title="Close" onClick={onClose}><X size={14} /></button>
      </div>
      <div className="ai-chat-body">
        {!msgs.length && (
          <div className="ai-chat-empty">
            <Sparkles size={22} color="var(--planner)" />
            <p>Ask about the open file or your selection. Select code and press <kbd>⌘I</kbd> to edit it inline, <kbd>⌘⇧E</kbd> to explain.</p>
            {['Explain this file', 'Find potential bugs', 'How can I test this?', 'Suggest performance improvements'].map((q) => (
              <button key={q} className="suggestion" onClick={() => ask(q)}>{q}</button>
            ))}
          </div>
        )}
        <AnimatePresence initial={false}>
          {msgs.map((m) => (
            <motion.div key={m.id} className={`cm ${m.role} ${m.error ? 'err' : ''}`} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }}>
              {m.context && <div className="cm-ctx">{m.context}</div>}
              {m.role === 'assistant' ? <Markdown text={m.text} streaming={m.streaming} onInsert={onInsert} /> : <div className="cm-text">{m.text}</div>}
            </motion.div>
          ))}
        </AnimatePresence>
        <div ref={end} />
      </div>
      <div className="ai-chat-input">
        <div className="ai-ctx-chip">{ctx.selection ? `selection · ${ctx.path}:${ctx.selection.startLine}-${ctx.selection.endLine}` : ctx.path ?? 'no file open'}</div>
        <textarea
          rows={2}
          value={input}
          placeholder="Ask about this code…  (Enter to send)"
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send() }
          }}
        />
        <div className="ai-chat-actions">
          <button className="btn sm" disabled={!input.trim()} title="Run the plan → build → test agents on the whole project"
            onClick={() => { onAgentTask(input.trim()); setInput('') }}>
            <Rocket size={13} /> Agent task
          </button>
          <button className="btn primary sm" disabled={!input.trim()} onClick={send}><CornerDownLeft size={13} /> Ask</button>
        </div>
      </div>
    </div>
  )
}

/** Minimal markdown: fenced code blocks (with Insert / Copy), inline code, bold, headings, lists. */
function Markdown({ text, streaming, onInsert }: { text: string; streaming?: boolean; onInsert: (code: string) => void }) {
  const parts = text.split(/```(\w*)\n?([\s\S]*?)(?:```|$)/g)
  const out = []
  for (let i = 0; i < parts.length; i += 3) {
    if (parts[i]) out.push(<Prose key={i} text={parts[i]} />)
    if (i + 2 < parts.length) {
      const code = parts[i + 2].replace(/\n$/, '')
      out.push(
        <div key={i + 1} className="cm-code">
          <div className="cm-code-bar">
            <span>{parts[i + 1] || 'code'}</span>
            <button onClick={() => onInsert(code)} title="Insert at cursor / replace selection"><FileInput size={12} /> Insert</button>
            <button onClick={() => navigator.clipboard.writeText(code)} title="Copy"><ClipboardCopy size={12} /></button>
          </div>
          <pre>{code}</pre>
        </div>,
      )
    }
  }
  return <div className="cm-md">{out}{streaming && <span className="caret" style={{ ['--c' as any]: 'var(--planner)' }} />}</div>
}

function Prose({ text }: { text: string }) {
  return (
    <>
      {text.split('\n').map((line, i) => {
        if (!line.trim()) return <div key={i} style={{ height: 6 }} />
        const h = /^(#{1,4})\s+(.*)/.exec(line)
        const li = /^\s*([-*]|\d+\.)\s+(.*)/.exec(line)
        const body = inline(h ? h[2] : li ? li[2] : line)
        if (h) return <div key={i} className="cm-h">{body}</div>
        if (li) return <div key={i} className="cm-li"><span>•</span><span>{body}</span></div>
        return <div key={i}>{body}</div>
      })}
    </>
  )
}

function inline(s: string): React.ReactNode[] {
  // Bold first so **`code`** renders as bold code; bold content is parsed recursively.
  return s.split(/(\*\*[^*]+?\*\*|`[^`]+`)/g).map((p, i) =>
    p.length > 4 && p.startsWith('**') && p.endsWith('**') ? <b key={i}>{inline(p.slice(2, -2))}</b>
      : p.length > 2 && p.startsWith('`') && p.endsWith('`') ? <code key={i}>{p.slice(1, -1)}</code>
      : <Fragment key={i}>{p}</Fragment>,
  )
}
