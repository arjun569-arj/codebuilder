export type Agent = 'planner' | 'builder' | 'tester' | 'preview' | 'review' | 'escalate' | 'human' | null

export interface ServerEvent {
  seq: number
  type: string
  agent: Agent
  ts: number
  data: Record<string, any>
}

export interface Plan {
  title: string
  summary: string
  mode: 'new_project' | 'change'
  language: string
  stack: string[]
  project_type: string
  assumptions: string[]
  questions: { id: string; question: string; options: string[]; default: string }[]
  blocking_questions: boolean
  architecture: string
  files: { path: string; purpose: string }[]
  steps: { id: string; title: string; detail: string }[]
  test_plan: { id: string; name: string; kind: string; description: string }[]
  commands: { setup: string; build: string; smoke: string; test: string; run: string }
  preview: { kind: 'none' | 'static' | 'server'; entry: string; command: string }
  risks: string[]
}

export interface RunInfo {
  id: string
  project_id: string
  title: string
  status: 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled'
  created: number
  interrupt: { id: string; value: any } | null
  error: string | null
  root: string
}

export type TestMode = 'smoke' | 'regression' | 'both'

export interface FileChange {
  path: string
  status: 'added' | 'modified' | 'deleted'
  additions: number
  deletions: number
  diff?: string
}

export type FeedItem =
  | { id: number; kind: 'thinking'; agent: Agent; text: string; live: boolean }
  | { id: number; kind: 'text'; agent: Agent; text: string; live: boolean }
  | { id: number; kind: 'tool'; agent: Agent; name: string; input: Record<string, any> }
  | { id: number; kind: 'file'; agent: Agent; action: 'created' | 'updated' | 'edited' | 'deleted'; path: string; detail: string }
  | { id: number; kind: 'command'; agent: Agent; command: string; exit?: number; duration?: number; running: boolean }
  | { id: number; kind: 'phase'; agent: Agent; phase: string; attempt?: number }
  | { id: number; kind: 'notice'; agent: Agent; text: string; tone: 'info' | 'warn' | 'error' | 'success' }
  | { id: number; kind: 'human'; agent: Agent; text: string }
  | { id: number; kind: 'user'; agent: Agent; text: string; root?: string; testMode?: string }

export interface Stage {
  name: string
  command: string
  status: 'running' | 'passed' | 'failed' | 'skipped' | 'warning'
  duration?: number
  output?: string
  note?: string
  regressions?: string[]
  preexisting?: string[]
}

export interface Usage {
  input: number
  output: number
  cache_read: number
  cache_write: number
  cost: number
  calls: number
}

export interface PreviewState {
  status: 'none' | 'starting' | 'ready' | 'failed'
  url?: string
  kind?: string
  error?: string
}
