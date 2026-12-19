import { animate, motion, useMotionValue, useTransform } from 'framer-motion'
import { useEffect } from 'react'
import type { Usage } from '../lib/types'
import { fmtTokens } from './meta'

function Counter({ value, format }: { value: number; format: (n: number) => string }) {
  const mv = useMotionValue(0)
  const text = useTransform(mv, format)
  useEffect(() => {
    const c = animate(mv, value, { duration: 0.9, ease: 'easeOut' })
    return () => c.stop()
  }, [value, mv])
  return <motion.b>{text}</motion.b>
}

/** Token + cost meter. Cache hit rate shows how much prompt caching is saving. */
export function UsageMeter({ usage }: { usage: Record<string, Usage> }) {
  const t = Object.values(usage).reduce(
    (a, u) => ({ input: a.input + u.input, output: a.output + u.output, read: a.read + u.cache_read, write: a.write + u.cache_write, cost: a.cost + u.cost, calls: a.calls + u.calls }),
    { input: 0, output: 0, read: 0, write: 0, cost: 0, calls: 0 },
  )
  const promptTotal = t.input + t.read + t.write
  const hit = promptTotal ? t.read / promptTotal : 0
  const breakdown = Object.entries(usage).map(([a, u]) => `${a}: ${u.calls} calls, ${fmtTokens(u.input + u.cache_read + u.cache_write)} in / ${fmtTokens(u.output)} out, $${u.cost.toFixed(3)}`).join('\n')
  return (
    <div className="usage" title={breakdown || 'No model calls yet'}>
      <div className="u"><span>tokens in</span><Counter value={promptTotal} format={fmtTokens} /></div>
      <div className="u"><span>tokens out</span><Counter value={t.output} format={fmtTokens} /></div>
      <div className="u">
        <span>cache hits</span>
        <Counter value={hit * 100} format={(n) => `${Math.round(n)}%`} />
        <div className="cache-bar"><i style={{ width: `${hit * 100}%` }} /></div>
      </div>
      <div className="u"><span>cost</span><Counter value={t.cost} format={(n) => `$${n.toFixed(3)}`} /></div>
    </div>
  )
}
