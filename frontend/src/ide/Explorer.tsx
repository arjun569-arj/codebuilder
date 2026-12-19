import { AnimatePresence, motion } from 'framer-motion'
import { ChevronRight, FilePlus2, FolderPlus, Pencil, RefreshCw, Trash2 } from 'lucide-react'
import { useMemo, useState } from 'react'
import { fileIcon } from './icons'

interface Node { name: string; path: string; dir: boolean; children: Node[] }

function buildTree(paths: string[]): Node[] {
  const root: Node = { name: '', path: '', dir: true, children: [] }
  for (const p of paths) {
    const parts = p.split('/')
    let cur = root
    parts.forEach((part, i) => {
      const path = parts.slice(0, i + 1).join('/')
      const dir = i < parts.length - 1
      let next = cur.children.find((c) => c.name === part && c.dir === dir)
      if (!next) {
        next = { name: part, path, dir, children: [] }
        cur.children.push(next)
      }
      cur = next
    })
  }
  const sort = (n: Node) => {
    n.children.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1))
    n.children.forEach(sort)
  }
  sort(root)
  return root.children
}

interface Props {
  name: string
  files: string[]
  active: string | null
  dirty: Set<string>
  touched: Set<string>
  onOpen: (path: string) => void
  onRefresh: () => void
  onCreate: (path: string, kind: 'file' | 'folder') => void
  onRename: (path: string, to: string) => void
  onDelete: (path: string) => void
}

export function Explorer({ name, files, active, dirty, touched, onOpen, onRefresh, onCreate, onRename, onDelete }: Props) {
  const tree = useMemo(() => buildTree(files), [files])
  const [open, setOpen] = useState<Record<string, boolean>>({})
  const [creating, setCreating] = useState<{ parent: string; kind: 'file' | 'folder' } | null>(null)
  const [renaming, setRenaming] = useState<string | null>(null)
  const [sel, setSel] = useState<string>('')

  const parentOf = (p: string, isDir: boolean) => (isDir ? p : p.split('/').slice(0, -1).join('/'))

  const render = (nodes: Node[], depth: number) =>
    nodes.map((n) => {
      const isOpen = open[n.path] ?? (depth === 0 && nodes.length < 6)
      return (
        <div key={n.path}>
          {renaming === n.path ? (
            <NameInput depth={depth} initial={n.name} onDone={(v) => {
              setRenaming(null)
              if (v && v !== n.name) onRename(n.path, [...n.path.split('/').slice(0, -1), v].join('/'))
            }} />
          ) : (
            <button
              className={`ex-row ${active === n.path ? 'active' : ''} ${sel === n.path ? 'sel' : ''}`}
              style={{ paddingLeft: 8 + depth * 12 }}
              onClick={() => {
                setSel(n.path)
                if (n.dir) setOpen({ ...open, [n.path]: !isOpen })
                else onOpen(n.path)
              }}
              onDoubleClick={() => !n.dir && setRenaming(n.path)}
            >
              {n.dir ? <ChevronRight size={12} className="chev" style={{ transform: isOpen ? 'rotate(90deg)' : 'none' }} /> : <span style={{ width: 12 }} />}
              {n.dir ? <span className="ex-ic">{isOpen ? '📂' : '📁'}</span> : <span className="ex-ic">{fileIcon(n.name)}</span>}
              <span className="ex-name">{n.name}</span>
              {dirty.has(n.path) && <span className="ex-dirty" title="unsaved" />}
              {!dirty.has(n.path) && touched.has(n.path) && <span className="ex-touched" title="changed by agents" />}
              <span className="ex-actions" onClick={(e) => e.stopPropagation()}>
                <Pencil size={11} onClick={() => setRenaming(n.path)} />
                <Trash2 size={11} onClick={() => confirm(`Delete ${n.path}?`) && onDelete(n.path)} />
              </span>
            </button>
          )}
          {n.dir && (
            <AnimatePresence initial={false}>
              {isOpen && (
                <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} style={{ overflow: 'hidden' }}>
                  {creating && creating.parent === n.path && (
                    <NameInput depth={depth + 1} initial="" placeholder={creating.kind === 'file' ? 'file name' : 'folder name'} onDone={(v) => {
                      setCreating(null)
                      if (v) onCreate(`${n.path}/${v}`, creating.kind)
                    }} />
                  )}
                  {render(n.children, depth + 1)}
                </motion.div>
              )}
            </AnimatePresence>
          )}
        </div>
      )
    })

  const startCreate = (kind: 'file' | 'folder') => {
    const node = sel ? files.includes(sel) ? parentOf(sel, false) : sel : ''
    if (node) setOpen((o) => ({ ...o, [node]: true }))
    setCreating({ parent: node, kind })
  }

  return (
    <div className="explorer">
      <div className="ex-head">
        <span title={name}>{name}</span>
        <button title="New file" onClick={() => startCreate('file')}><FilePlus2 size={14} /></button>
        <button title="New folder" onClick={() => startCreate('folder')}><FolderPlus size={14} /></button>
        <button title="Refresh" onClick={onRefresh}><RefreshCw size={13} /></button>
      </div>
      <div className="ex-body">
        {creating && creating.parent === '' && (
          <NameInput depth={0} initial="" placeholder={creating.kind === 'file' ? 'file name' : 'folder name'} onDone={(v) => {
            setCreating(null)
            if (v) onCreate(v, creating.kind)
          }} />
        )}
        {render(tree, 0)}
        {!files.length && <div style={{ padding: 14, color: 'var(--dim)', fontSize: 12 }}>Empty folder — create a file or ask the agents to build something.</div>}
      </div>
    </div>
  )
}

function NameInput({ depth, initial, placeholder, onDone }: { depth: number; initial: string; placeholder?: string; onDone: (v: string) => void }) {
  const [v, setV] = useState(initial)
  return (
    <input
      className="ex-input"
      style={{ marginLeft: 20 + depth * 12 }}
      autoFocus
      value={v}
      placeholder={placeholder}
      onChange={(e) => setV(e.target.value)}
      onBlur={() => onDone(v.trim())}
      onKeyDown={(e) => {
        if (e.key === 'Enter') onDone(v.trim())
        if (e.key === 'Escape') onDone('')
      }}
    />
  )
}
