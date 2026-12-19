import type { FileChange, RunInfo, TestMode } from './types'

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const r = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...init })
  if (!r.ok) {
    let msg = `${r.status} ${r.statusText}`
    try {
      msg = (await r.json()).detail ?? msg
    } catch {
      /* not json */
    }
    throw new Error(msg)
  }
  return r.json() as Promise<T>
}

export const api = {
  health: () => req<{ toolchains: Record<string, string>; models: Record<string, string>; effort: Record<string, string>; sandbox: { mode: string; cli?: string | null; reason?: string; error?: string } }>('/api/health'),
  runs: () => req<RunInfo[]>('/api/runs'),
  run: (id: string) => req<RunInfo & { preview: string | null }>(`/api/runs/${id}`),
  create: (prompt: string, testMode: TestMode, repoPath?: string, projectId?: string) =>
    req<RunInfo>('/api/runs', { method: 'POST', body: JSON.stringify({ prompt, test_mode: testMode, repo_path: repoPath || null, project_id: projectId || null }) }),
  folders: () => req<{ project_id: string; path: string; name: string }[]>('/api/folders'),
  changes: (id: string) => req<FileChange[]>(`/api/runs/${id}/changes`),
  revert: (id: string, paths: string[] | null) => req<{ reverted: string[] }>(`/api/runs/${id}/changes/revert`, { method: 'POST', body: JSON.stringify({ paths }) }),
  accept: (id: string, paths: string[] | null) => req<{ accepted: string[] }>(`/api/runs/${id}/changes/accept`, { method: 'POST', body: JSON.stringify({ paths }) }),
  resume: (id: string, value: unknown) => req<RunInfo>(`/api/runs/${id}/resume`, { method: 'POST', body: JSON.stringify({ value }) }),
  followup: (id: string, prompt: string, testMode?: TestMode) =>
    req<RunInfo>(`/api/runs/${id}/followup`, { method: 'POST', body: JSON.stringify({ prompt, test_mode: testMode ?? null }) }),
  cancel: (id: string) => req<RunInfo>(`/api/runs/${id}/cancel`, { method: 'POST' }),
  files: (pid: string) => req<{ path: string; size: number }[]>(`/api/projects/${pid}/files`),
  file: (pid: string, path: string) => req<{ path: string; content: string }>(`/api/projects/${pid}/file?path=${encodeURIComponent(path)}`),
  restartPreview: (pid: string, runId: string) =>
    req<{ url: string | null; error?: string }>(`/api/projects/${pid}/preview/restart?run_id=${runId}`, { method: 'POST' }),
}

export function eventsSocket(runId: string): WebSocket {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws'
  return new WebSocket(`${proto}://${location.host}/api/runs/${runId}/events`)
}
