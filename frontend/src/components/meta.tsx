import { Brain, ClipboardCheck, FlaskConical, Hammer, History, MonitorPlay, Rocket, ShieldAlert, UserRound } from 'lucide-react'
import type { ReactNode } from 'react'

export const AGENTS: Record<string, { label: string; color: string; icon: (s?: number) => ReactNode }> = {
  planner: { label: 'Planner', color: 'var(--planner)', icon: (s = 14) => <Brain size={s} /> },
  review: { label: 'Review', color: 'var(--human)', icon: (s = 14) => <ClipboardCheck size={s} /> },
  baseline: { label: 'Baseline', color: 'var(--tester)', icon: (s = 14) => <History size={s} /> },
  builder: { label: 'Builder', color: 'var(--builder)', icon: (s = 14) => <Hammer size={s} /> },
  tester: { label: 'Tester', color: 'var(--tester)', icon: (s = 14) => <FlaskConical size={s} /> },
  human: { label: 'You', color: 'var(--human)', icon: (s = 14) => <UserRound size={s} /> },
  escalate: { label: 'Escalation', color: 'var(--danger)', icon: (s = 14) => <ShieldAlert size={s} /> },
  preview: { label: 'Preview', color: 'var(--builder)', icon: (s = 14) => <MonitorPlay size={s} /> },
  done: { label: 'Shipped', color: 'var(--tester)', icon: (s = 14) => <Rocket size={s} /> },
  system: { label: 'System', color: 'var(--muted)', icon: (s = 14) => <ShieldAlert size={s} /> },
}

export const agentMeta = (a: string | null | undefined) => AGENTS[a ?? 'system'] ?? AGENTS.system

export const fmtTokens = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : `${Math.round(n)}`)
