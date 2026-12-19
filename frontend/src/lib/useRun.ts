import { useEffect, useReducer, useRef } from 'react'
import { eventsSocket } from './api'
import type { FeedItem, Plan, PreviewState, ServerEvent, Stage, Usage } from './types'

export interface RunState {
  connected: boolean
  phase: string | null
  visited: string[]
  attempt: number
  status: string
  plan: Plan | null
  feed: FeedItem[]
  terminal: string
  stages: Record<string, Stage>
  report: { passed: boolean } | null
  usage: Record<string, Usage>
  preview: PreviewState
  interrupt: { id: string; value: any } | null
  touched: Record<string, number>
  fileVersion: number
  done: { passed: boolean; summary: string; preview: string | null; run: string; changes: number } | null
  error: string | null
  activeAgent: string | null
}

const initial: RunState = {
  connected: false, phase: null, visited: [], attempt: 0, status: 'running', plan: null, feed: [], terminal: '',
  stages: {}, report: null, usage: {}, preview: { status: 'none' }, interrupt: null, touched: {}, fileVersion: 0,
  done: null, error: null, activeAgent: null,
}

let nextId = 1
const MAX_FEED = 600
const MAX_TERM = 200_000

function push(feed: FeedItem[], item: FeedItem): FeedItem[] {
  const f = [...feed, item]
  return f.length > MAX_FEED ? f.slice(f.length - MAX_FEED) : f
}

function appendStream(feed: FeedItem[], kind: 'thinking' | 'text', agent: any, text: string): FeedItem[] {
  const last = feed[feed.length - 1]
  if (last && last.kind === kind && last.agent === agent && last.live) {
    return [...feed.slice(0, -1), { ...last, text: last.text + text }]
  }
  return push(feed, { id: nextId++, kind, agent, text, live: true })
}

function closeLive(feed: FeedItem[]): FeedItem[] {
  const last = feed[feed.length - 1]
  if (last && (last.kind === 'thinking' || last.kind === 'text') && last.live) {
    return [...feed.slice(0, -1), { ...last, live: false }]
  }
  return feed
}

const term = (t: string, add: string) => {
  const s = t + add
  return s.length > MAX_TERM ? s.slice(s.length - MAX_TERM) : s
}

function apply(s: RunState, e: ServerEvent, streamed: Set<string>): RunState {
  const d = e.data
  switch (e.type) {
    case 'phase': {
      const phase = e.agent as string
      const last = s.feed[s.feed.length - 1]
      const dup = last?.kind === 'phase' && last.phase === phase && (last.attempt ?? 0) === (d.attempt ?? 0)
      const feed = phase === 'human' || dup ? closeLive(s.feed) : push(closeLive(s.feed), { id: nextId++, kind: 'phase', agent: e.agent, phase, attempt: d.attempt })
      return {
        ...s, phase, attempt: d.attempt ?? s.attempt, feed,
        visited: s.visited.includes(phase) ? s.visited : [...s.visited, phase],
        activeAgent: ['planner', 'builder', 'tester'].includes(phase) ? phase : phase === 'baseline' ? null : s.activeAgent,
        stages: phase === 'baseline' ? {} : phase === 'tester' ? Object.fromEntries(Object.entries(s.stages).filter(([k]) => k === 'baseline')) : s.stages,
      }
    }
    case 'agent_turn':
      streamed.delete(e.agent as string)
      return { ...s, activeAgent: e.agent }
    case 'thinking_delta':
      return { ...s, feed: appendStream(s.feed, 'thinking', e.agent, d.text) }
    case 'text_delta':
      streamed.add(e.agent as string)
      return { ...s, feed: appendStream(s.feed, 'text', e.agent, d.text) }
    case 'block_end':
      return { ...s, feed: closeLive(s.feed) }
    case 'agent_message':
      if (streamed.has(e.agent as string)) return s
      return { ...s, feed: push(s.feed, { id: nextId++, kind: 'text', agent: e.agent, text: d.text, live: false }) }
    case 'tool_call':
      if (['write_file', 'edit_file', 'delete_file', 'run_command'].includes(d.name)) return s
      return { ...s, feed: push(closeLive(s.feed), { id: nextId++, kind: 'tool', agent: e.agent, name: d.name, input: d.input }) }
    case 'file_written':
    case 'file_edited':
    case 'file_deleted': {
      const action = e.type === 'file_deleted' ? 'deleted' : e.type === 'file_edited' ? 'edited' : d.created ? 'created' : 'updated'
      const detail = e.type === 'file_edited' ? `line ${d.line} · −${d.removed} +${d.added}` : e.type === 'file_written' ? `${d.lines} lines` : ''
      return {
        ...s,
        feed: push(closeLive(s.feed), { id: nextId++, kind: 'file', agent: e.agent, action, path: d.path, detail }),
        touched: { ...s.touched, [d.path]: Date.now() },
        fileVersion: s.fileVersion + 1,
      }
    }
    case 'command_start':
      return {
        ...s, terminal: term(s.terminal, `\n\u001b$ ${d.command}\n`),
        feed: e.agent === 'tester' && s.phase === 'tester' && !s.activeAgent
          ? s.feed
          : push(closeLive(s.feed), { id: nextId++, kind: 'command', agent: e.agent, command: d.command, running: true }),
      }
    case 'command_output':
      return { ...s, terminal: term(s.terminal, String(d.text).replace(/\u001b\[[0-9;?]*[ -\/]*[@-~]/g, '')) }
    case 'command_end': {
      const feed = [...s.feed]
      for (let i = feed.length - 1; i >= 0; i--) {
        const it = feed[i]
        if (it.kind === 'command' && it.running && it.command === d.command) {
          feed[i] = { ...it, running: false, exit: d.exit_code, duration: d.duration }
          break
        }
      }
      return { ...s, feed, terminal: term(s.terminal, `\u001b[exit ${d.exit_code}${d.duration != null ? ` · ${d.duration}s` : ''}]\n`), fileVersion: s.fileVersion + 1 }
    }
    case 'plan':
      return { ...s, plan: d.plan as Plan }
    case 'usage': {
      const cur = s.usage[e.agent as string] ?? { input: 0, output: 0, cache_read: 0, cache_write: 0, cost: 0, calls: 0 }
      return {
        ...s,
        usage: {
          ...s.usage,
          [e.agent as string]: {
            input: cur.input + d.input, output: cur.output + d.output, cache_read: cur.cache_read + d.cache_read,
            cache_write: cur.cache_write + d.cache_write, cost: cur.cost + d.cost, calls: cur.calls + 1,
          },
        },
      }
    }
    case 'test_stage':
      return {
        ...s, activeAgent: null,
        stages: { ...s.stages, [d.name]: { name: d.name, command: d.command, status: d.status, duration: d.duration, output: d.output, note: d.note, regressions: d.regressions, preexisting: d.preexisting } },
      }
    case 'user_message':
      return { ...s, done: null, report: null, feed: push(closeLive(s.feed), { id: nextId++, kind: 'user', agent: null, text: d.text, root: d.root, testMode: d.test_mode }) }
    case 'changes_reverted':
    case 'changes_accepted':
      return {
        ...s, fileVersion: s.fileVersion + 1,
        feed: push(s.feed, { id: nextId++, kind: 'notice', agent: null, tone: 'info', text: `${e.type === 'changes_reverted' ? 'Reverted' : 'Kept'} ${d.paths.length} file(s)` }),
      }
    case 'test_report':
      return {
        ...s, report: { passed: d.passed },
        feed: push(s.feed, {
          id: nextId++, kind: 'notice', agent: 'tester', tone: d.passed ? 'success' : 'warn',
          text: d.passed
            ? 'All verification stages passed' + (d.stages.some((x: any) => x.note?.includes('already failing')) ? ' (pre-existing failures ignored, no regressions)' : '')
            : `Verification failed at: ${d.stages.filter((x: any) => !x.ok).map((x: any) => x.name + (x.regressions?.length ? ` (${x.regressions.length} regression${x.regressions.length > 1 ? 's' : ''})` : '')).join(', ')}`,
        }),
      }
    case 'preview':
      return { ...s, preview: { status: d.status, url: d.url ?? s.preview.url, kind: d.kind ?? s.preview.kind, error: d.error } }
    case 'interrupt':
      return { ...s, interrupt: { id: d.id, value: d.value }, status: 'waiting' }
    case 'human_answer': {
      const text = d.action ? `Decision: ${d.action}${d.feedback ? ` — “${d.feedback}”` : ''}${d.hint ? ` — “${d.hint}”` : ''}`
        : d.command ? `${d.approved ? 'Approved' : 'Declined'}: ${d.command}` : `Answered: ${d.answer}`
      return { ...s, feed: push(closeLive(s.feed), { id: nextId++, kind: 'human', agent: e.agent, text }) }
    }
    case 'notice':
      return { ...s, feed: push(s.feed, { id: nextId++, kind: 'notice', agent: e.agent, text: d.text, tone: 'info' }) }
    case 'status':
      return { ...s, status: d.status, interrupt: d.status === 'running' ? null : s.interrupt, error: d.status === 'running' ? null : s.error }
    case 'error':
      return { ...s, status: 'failed', error: d.message, feed: push(closeLive(s.feed), { id: nextId++, kind: 'notice', agent: null, text: d.message, tone: 'error' }) }
    case 'done':
      return {
        ...s, done: { passed: d.passed, summary: d.summary, preview: d.preview, run: d.run, changes: d.changes ?? 0 }, activeAgent: null, feed: closeLive(s.feed),
      }
    default:
      return s
  }
}

type Action = { type: 'reset' } | { type: 'batch'; events: ServerEvent[] } | { type: 'connected'; value: boolean } | { type: 'seed'; status: string; interrupt: any }

export function useRun(runId: string | null) {
  const streamed = useRef(new Set<string>())
  const [state, dispatch] = useReducer((s: RunState, a: Action): RunState => {
    if (a.type === 'reset') return { ...initial }
    if (a.type === 'connected') return { ...s, connected: a.value }
    if (a.type === 'seed') return { ...s, status: a.status, interrupt: a.interrupt }
    return a.events.reduce((acc, e) => apply(acc, e, streamed.current), s)
  }, initial)

  useEffect(() => {
    dispatch({ type: 'reset' })
    if (!runId) return
    let buffer: ServerEvent[] = []
    let frame = 0
    let closed = false
    let ws: WebSocket
    let retry: ReturnType<typeof setTimeout>

    const flush = () => {
      frame = 0
      if (buffer.length) {
        dispatch({ type: 'batch', events: buffer })
        buffer = []
      }
    }
    const connect = () => {
      ws = eventsSocket(runId)
      ws.onopen = () => dispatch({ type: 'connected', value: true })
      ws.onmessage = (m) => {
        buffer.push(JSON.parse(m.data))
        if (!frame) frame = requestAnimationFrame(flush)
      }
      ws.onclose = () => {
        dispatch({ type: 'connected', value: false })
        if (!closed) {
          retry = setTimeout(() => {
            dispatch({ type: 'reset' })
            connect()
          }, 1500)
        }
      }
    }
    connect()
    return () => {
      closed = true
      clearTimeout(retry)
      cancelAnimationFrame(frame)
      ws?.close()
    }
  }, [runId])

  return { state, seed: (status: string, interrupt: any) => dispatch({ type: 'seed', status, interrupt }) }
}
