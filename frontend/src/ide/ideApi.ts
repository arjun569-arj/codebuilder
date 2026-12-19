async function j<T>(path: string, init?: RequestInit): Promise<T> {
  const r = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...init })
  if (!r.ok) {
    let msg = `${r.status} ${r.statusText}`
    try { msg = (await r.json()).detail ?? msg } catch { /* ignore */ }
    throw new Error(msg)
  }
  return r.json()
}

export interface Sandbox {
  mode: 'container' | 'local'
  cli?: string | null
  reason?: string
  error?: string
  network?: string
  runtime?: string
  limits?: { memory: string; cpus: string; pids: string }
  image?: string
  image_source?: string
  container?: string
  started?: boolean
}

export interface Stack {
  stack: string; icon: string; manifest: string; toolchain: string; setup: string; build: string; test: string; run: string
  installed: boolean; install_hint: string; ready: boolean
}

const post = (body: unknown) => ({ method: 'POST', body: JSON.stringify(body) })

export const ideApi = {
  open: (path: string) => j<{ project_id: string; root: string; name: string }>('/api/ide/open', post({ path })),
  info: (pid: string) => j<{ project_id: string; root: string; name: string; git: boolean }>(`/api/ide/${pid}/info`),
  files: (pid: string) => j<{ path: string; size: number }[]>(`/api/projects/${pid}/files`),
  read: (pid: string, path: string) => j<{ path: string; content: string }>(`/api/projects/${pid}/file?path=${encodeURIComponent(path)}`),
  save: (pid: string, path: string, content: string) => j(`/api/ide/${pid}/file`, { method: 'PUT', body: JSON.stringify({ path, content }) }),
  create: (pid: string, path: string, kind: 'file' | 'folder') => j(`/api/ide/${pid}/create`, post({ path, kind })),
  rename: (pid: string, path: string, new_path: string) => j(`/api/ide/${pid}/rename`, post({ path, new_path })),
  remove: (pid: string, path: string) => j(`/api/ide/${pid}/delete`, post({ path })),
  env: (pid: string) => j<{ root: string; stacks: Stack[]; setting_up: boolean; sandbox: Sandbox; trusted: boolean }>(`/api/ide/${pid}/env`),
  trust: (pid: string) => j<{ trusted: boolean }>(`/api/ide/${pid}/trust`, { method: 'POST' }),
  setup: (pid: string, force = false) => j<{ started: boolean }>(`/api/ide/${pid}/env/setup?force=${force}`, { method: 'POST' }),
}
