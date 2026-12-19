import { FitAddon } from '@xterm/addon-fit'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { Terminal } from '@xterm/xterm'
import '@xterm/xterm/css/xterm.css'
import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react'

export interface TerminalHandle {
  run: (command: string) => void
  focus: () => void
}

/** Real interactive shell (PTY on the backend) rooted at the project, with the project's .venv / node_modules on PATH. */
export const TerminalPanel = forwardRef<TerminalHandle, { projectId: string; visible: boolean; generation: number }>(
  function TerminalPanel({ projectId, visible, generation }, ref) {
    const el = useRef<HTMLDivElement>(null)
    const term = useRef<Terminal | null>(null)
    const fit = useRef<FitAddon | null>(null)
    const sock = useRef<WebSocket | null>(null)
    const pending = useRef<string[]>([])

    useImperativeHandle(ref, () => ({
      run: (command: string) => {
        const data = command + '\r'
        if (sock.current?.readyState === WebSocket.OPEN) sock.current.send(JSON.stringify({ type: 'input', data }))
        else pending.current.push(data)
        term.current?.focus()
      },
      focus: () => term.current?.focus(),
    }))

    useEffect(() => {
      const t = new Terminal({
        fontFamily: "'JetBrains Mono', 'SF Mono', Menlo, monospace", fontSize: 12.5, lineHeight: 1.25, cursorBlink: true,
        allowProposedApi: true, scrollback: 5000,
        theme: {
          background: '#07080f', foreground: '#cbd5e1', cursor: '#22d3ee', selectionBackground: '#7c3aed55',
          black: '#1e1e2e', red: '#fb7185', green: '#34d399', yellow: '#fbbf24', blue: '#60a5fa', magenta: '#c084fc', cyan: '#22d3ee', white: '#e2e8f0',
          brightBlack: '#5b5f78', brightRed: '#fda4af', brightGreen: '#6ee7b7', brightYellow: '#fde68a', brightBlue: '#93c5fd', brightMagenta: '#d8b4fe', brightCyan: '#67e8f9', brightWhite: '#f8fafc',
        },
      })
      const f = new FitAddon()
      t.loadAddon(f)
      t.loadAddon(new WebLinksAddon())
      t.open(el.current!)
      term.current = t
      fit.current = f
      const proto = location.protocol === 'https:' ? 'wss' : 'ws'
      const ws = new WebSocket(`${proto}://${location.host}/api/ide/${projectId}/terminal`)
      sock.current = ws
      const sendSize = () => {
        try { f.fit() } catch { /* hidden */ }
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'resize', cols: t.cols, rows: t.rows }))
      }
      ws.onopen = () => {
        sendSize()
        for (const d of pending.current.splice(0)) ws.send(JSON.stringify({ type: 'input', data: d }))
      }
      ws.onmessage = (m) => t.write(m.data)
      ws.onclose = () => t.write('\r\n\x1b[90m[terminal closed — use ⟳ to start a new one]\x1b[0m\r\n')
      const sub = t.onData((data) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify({ type: 'input', data })))
      const ro = new ResizeObserver(() => sendSize())
      ro.observe(el.current!)
      return () => {
        ro.disconnect()
        sub.dispose()
        ws.close()
        t.dispose()
      }
    }, [projectId, generation])

    useEffect(() => {
      if (visible) setTimeout(() => { try { fit.current?.fit() } catch { /* ignore */ } }, 50)
    }, [visible])

    return <div ref={el} className="xterm-host" />
  },
)
