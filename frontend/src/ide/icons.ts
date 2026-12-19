const MAP: Record<string, string> = {
  py: '🐍', ts: '🟦', tsx: '⚛️', js: '🟨', jsx: '⚛️', mjs: '🟨', go: '🐹', rs: '🦀', java: '☕', kt: '🟪', cs: '🟩', cpp: '🔷', cc: '🔷',
  c: '🔷', h: '🔷', rb: '💎', php: '🐘', swift: '🕊️', dart: '🎯', html: '🌐', css: '🎨', scss: '🎨', json: '🔧', md: '📝', yml: '⚙️',
  yaml: '⚙️', toml: '⚙️', sh: '💲', sql: '🗄️', svg: '🖼️', png: '🖼️', jpg: '🖼️', lock: '🔒', txt: '📄', env: '🔑', vue: '💚', svelte: '🧡',
}
export function fileIcon(name: string): string {
  if (name === 'Dockerfile') return '🐳'
  if (name === 'Makefile') return '🛠️'
  const ext = name.includes('.') ? name.split('.').pop()!.toLowerCase() : ''
  return MAP[ext] ?? '📄'
}
