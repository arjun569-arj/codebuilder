import { AnimatePresence, motion } from 'framer-motion'
import { Check, ChevronDown, FileDiff, Undo2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { api } from '../lib/api'
import type { FileChange } from '../lib/types'

interface Props {
  runId: string
  version: number
  canEdit: boolean
  onToast: (s: string) => void
  onCount: (n: number) => void
}

/** Review every change the agents made, like a pull request: keep or revert per file. */
export function ChangesView({ runId, version, canEdit, onToast, onCount }: Props) {
  const [changes, setChanges] = useState<FileChange[] | null>(null)
  const [open, setOpen] = useState<Record<string, boolean>>({})
  const [busy, setBusy] = useState(false)

  const load = () => api.changes(runId).then((c) => { setChanges(c); onCount(c.length) }).catch(() => setChanges([]))
  useEffect(() => {
    const t = setTimeout(load, 200)
    return () => clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runId, version])

  const act = async (kind: 'revert' | 'accept', paths: string[] | null) => {
    setBusy(true)
    try {
      await (kind === 'revert' ? api.revert(runId, paths) : api.accept(runId, paths))
      await load()
    } catch (e: any) {
      onToast(e.message)
    } finally {
      setBusy(false)
    }
  }

  if (changes === null) return <div className="empty"><span className="spinner" /></div>
  if (!changes.length) return <div className="empty">No pending changes. Edits made by the agents appear here as reviewable diffs.</div>

  const adds = changes.reduce((a, c) => a + c.additions, 0)
  const dels = changes.reduce((a, c) => a + c.deletions, 0)
  return (
    <div className="changes">
      <div className="changes-head">
        <FileDiff size={15} color="var(--builder)" />
        <b>{changes.length} file{changes.length > 1 ? 's' : ''} changed</b>
        <span className="add">+{adds}</span>
        <span className="del">−{dels}</span>
        <span style={{ flex: 1 }} />
        <button className="btn danger sm" disabled={busy || !canEdit} title={canEdit ? '' : 'Wait until the agents pause'} onClick={() => act('revert', null)}>
          <Undo2 size={13} /> Revert all
        </button>
        <button className="btn primary sm" disabled={busy} onClick={() => act('accept', null)}><Check size={13} /> Keep all</button>
      </div>
      <AnimatePresence initial={false}>
        {changes.map((c, i) => {
          const isOpen = open[c.path] ?? i < 3
          return (
            <motion.div key={c.path} layout className="diff-file" initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, x: 40, height: 0 }}
              transition={{ delay: i * 0.03 }}>
              <div className="diff-file-head">
                <button className="diff-toggle" onClick={() => setOpen({ ...open, [c.path]: !isOpen })}>
                  <ChevronDown size={14} style={{ transform: isOpen ? 'none' : 'rotate(-90deg)', transition: 'transform .2s' }} />
                  <span className={`tag ${c.status === 'added' ? 'created' : c.status === 'deleted' ? 'deleted' : 'edited'}`}>{c.status}</span>
                  <code>{c.path}</code>
                </button>
                <span className="add">+{c.additions}</span>
                <span className="del">−{c.deletions}</span>
                <button className="icon-btn" disabled={busy || !canEdit} title="Revert this file" onClick={() => act('revert', [c.path])}><Undo2 size={12} /></button>
                <button className="icon-btn" disabled={busy} title="Keep this file" onClick={() => act('accept', [c.path])}><Check size={12} /></button>
              </div>
              <AnimatePresence initial={false}>
                {isOpen && (
                  <motion.pre className="diff" initial={{ height: 0 }} animate={{ height: 'auto' }} exit={{ height: 0 }}>
                    {(c.diff ?? '').split('\n').slice(2).map((l, k) => (
                      <span key={k} className={l.startsWith('+') ? 'dl add-l' : l.startsWith('-') ? 'dl del-l' : l.startsWith('@@') ? 'dl hunk' : 'dl'}>{l || ' '}</span>
                    ))}
                  </motion.pre>
                )}
              </AnimatePresence>
            </motion.div>
          )
        })}
      </AnimatePresence>
    </div>
  )
}
