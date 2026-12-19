export interface InlineRequest {
  project_id: string
  path: string
  content: string
  start_line: number
  end_line: number
  start_col: number
  end_col: number
  instruction: string
  mode: 'edit' | 'ask'
  has_selection?: boolean
  history?: { role: string; text: string }[]
}

export interface StreamHandlers {
  onDelta: (t: string) => void
  onDone: (text: string, usage: any) => void
  onError: (msg: string) => void
}

/** POST + parse the server-sent event stream from /api/ai/inline. Returns an abort function. */
export function streamInline(req: InlineRequest, h: StreamHandlers): () => void {
  const ctrl = new AbortController()
  ;(async () => {
    try {
      const r = await fetch('/api/ai/inline', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(req), signal: ctrl.signal,
      })
      if (!r.ok || !r.body) throw new Error(`${r.status} ${r.statusText}`)
      const reader = r.body.getReader()
      const dec = new TextDecoder()
      let buf = ''
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        buf += dec.decode(value, { stream: true })
        let i
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, i)
          buf = buf.slice(i + 2)
          const ev = /^event: (\w+)/m.exec(chunk)?.[1]
          const data = /^data: (.*)$/m.exec(chunk)?.[1]
          if (!ev || data == null) continue
          const parsed = JSON.parse(data)
          if (ev === 'delta') h.onDelta(parsed)
          else if (ev === 'done') h.onDone(parsed.text, parsed.usage)
          else if (ev === 'error') h.onError(parsed)
        }
      }
    } catch (e: any) {
      if (e.name !== 'AbortError') h.onError(e.message)
    }
  })()
  return () => ctrl.abort()
}
