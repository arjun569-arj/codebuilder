import { motion } from 'framer-motion'
import hljs from 'highlight.js/lib/common'
import { FileCode2 } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { api } from '../lib/api'

export function FilesView({ projectId, version, touched }: { projectId: string; version: number; touched: Record<string, number> }) {
  const [files, setFiles] = useState<{ path: string; size: number }[]>([])
  const [sel, setSel] = useState<string | null>(null)
  const [content, setContent] = useState('')

  useEffect(() => {
    const t = setTimeout(() => api.files(projectId).then(setFiles).catch(() => {}), 250)
    return () => clearTimeout(t)
  }, [projectId, version])

  // Follow the builder: open the most recently touched file unless the user picked one.
  const latest = useMemo(() => Object.entries(touched).sort((a, b) => b[1] - a[1])[0]?.[0], [touched])
  const [pinned, setPinned] = useState(false)
  useEffect(() => {
    if (!pinned && latest) setSel(latest)
  }, [latest, pinned])
  useEffect(() => {
    if (!sel && files.length) setSel(files[0].path)
  }, [files, sel])

  useEffect(() => {
    if (!sel) return
    api.file(projectId, sel).then((f) => setContent(f.content)).catch(() => setContent('(unable to read file)'))
  }, [projectId, sel, version])

  const html = useMemo(() => {
    if (!content || content.length > 300_000) return null
    try {
      return hljs.highlightAuto(content).value
    } catch {
      return null
    }
  }, [content])

  const groups = useMemo(() => {
    const g: Record<string, { path: string; name: string }[]> = {}
    for (const f of files) {
      const i = f.path.lastIndexOf('/')
      const dir = i < 0 ? '' : f.path.slice(0, i)
      ;(g[dir] ??= []).push({ path: f.path, name: f.path.slice(i + 1) })
    }
    return Object.entries(g).sort(([a], [b]) => a.localeCompare(b))
  }, [files])

  if (!files.length) return <div className="empty">No files yet — the builder will create them here.</div>
  const now = Date.now()
  return (
    <div className="files">
      <div className="tree">
        {groups.map(([dir, items]) => (
          <div key={dir}>
            {dir && <div className="tree-dir">{dir}/</div>}
            {items.map((f) => (
              <motion.button
                layout
                key={f.path}
                className={`tree-item ${sel === f.path ? 'sel' : ''}`}
                onClick={() => { setSel(f.path); setPinned(true) }}
                initial={{ opacity: 0, x: -6 }}
                animate={{ opacity: 1, x: 0 }}
                style={{ paddingLeft: dir ? 18 : 8 }}
              >
                <FileCode2 size={13} /> {f.name}
                {touched[f.path] && now - touched[f.path] < 20000 && <span className="fresh" />}
              </motion.button>
            ))}
          </div>
        ))}
      </div>
      <div className="code">
        <div className="code-head">
          <span>{sel}</span>
          {pinned && <button className="icon-btn" style={{ padding: '2px 8px' }} onClick={() => setPinned(false)}>follow builder</button>}
        </div>
        <pre>
          {html
            ? html.split('\n').map((l, i) => <span key={i} className="ln" dangerouslySetInnerHTML={{ __html: l || ' ' }} />)
            : content.split('\n').map((l, i) => <span key={i} className="ln">{l || ' '}</span>)}
        </pre>
      </div>
    </div>
  )
}
