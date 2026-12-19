import { motion } from 'framer-motion'
import type { TestMode } from '../lib/types'

const MODES: { id: TestMode; label: string; hint: string }[] = [
  { id: 'smoke', label: 'Smoke', hint: 'Fast critical-path checks' },
  { id: 'regression', label: 'Regression', hint: 'Full suite vs. baseline + tests for the change' },
  { id: 'both', label: 'Both', hint: 'Smoke first, then the full regression suite' },
]

export function TestModePicker({ value, onChange, layoutId }: { value: TestMode; onChange: (m: TestMode) => void; layoutId: string }) {
  return (
    <div className="seg" role="radiogroup" aria-label="Testing mode">
      {MODES.map((m) => (
        <button key={m.id} role="radio" aria-checked={value === m.id} title={m.hint} className={`seg-btn ${value === m.id ? 'on' : ''}`} onClick={() => onChange(m.id)}>
          {value === m.id && <motion.span layoutId={layoutId} className="seg-pill" transition={{ type: 'spring', stiffness: 400, damping: 32 }} />}
          <span style={{ position: 'relative' }}>{m.label}</span>
        </button>
      ))}
    </div>
  )
}
