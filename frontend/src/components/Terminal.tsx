import { useEffect, useMemo, useRef } from 'react'

/** Terminal log. Lines starting with ESC$ are commands, ESC[exit N] are results (markers from useRun). */
export function Terminal({ text }: { text: string }) {
  const end = useRef<HTMLDivElement>(null)
  useEffect(() => end.current?.scrollIntoView({ block: 'end' }), [text])

  const parts = useMemo(() => {
    return text.split('\n').map((line, i) => {
      if (line.startsWith('\u001b$ ')) return <span key={i} className="cmd">{'❯ ' + line.slice(3)}{'\n'}</span>
      if (line.startsWith('\u001b[exit ')) {
        const ok = line.startsWith('\u001b[exit 0')
        return <span key={i} className={ok ? 'ex0' : 'exn'}>{(ok ? '✔ ' : '✘ ') + line.slice(2, -1)}{'\n'}</span>
      }
      return line + '\n'
    })
  }, [text])

  if (!text.trim()) return <div className="empty">Command output from the agents will stream here.</div>
  return (
    <pre className="terminal">
      {parts}
      <div ref={end} />
    </pre>
  )
}
