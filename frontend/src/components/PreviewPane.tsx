import { AnimatePresence, motion } from 'framer-motion'
import { ExternalLink, Monitor, MonitorPlay, Power, RefreshCw, Smartphone, Tablet } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { PreviewState } from '../lib/types'

const SIZES = { desktop: '100%', tablet: '820px', mobile: '390px' } as const

interface Props {
  preview: PreviewState
  fileVersion: number
  hasWebPreview: boolean
  onRestart: () => void
}

export function PreviewPane({ preview, fileVersion, hasWebPreview, onRestart }: Props) {
  const [size, setSize] = useState<keyof typeof SIZES>('desktop')
  const [nonce, setNonce] = useState(0)
  const [flash, setFlash] = useState(0)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)

  // Static previews reload as the builder writes files, so you watch the site take shape.
  // Server previews rely on the dev server's own hot reload.
  useEffect(() => {
    if (preview.kind !== 'static' || preview.status !== 'ready') return
    clearTimeout(timer.current)
    timer.current = setTimeout(() => {
      setNonce((n) => n + 1)
      setFlash((f) => f + 1)
    }, 600)
    return () => clearTimeout(timer.current)
  }, [fileVersion, preview.kind, preview.status])

  const src = preview.url ? preview.url + (preview.kind === 'static' ? `${preview.url.includes('?') ? '&' : '?'}v=${nonce}` : '') : ''
  const ready = preview.status === 'ready' && !!preview.url

  return (
    <div className="preview">
      <div className="glass frame-shell">
        <div className="browser-bar">
          <div className="lights"><i style={{ background: '#fb7185' }} /><i style={{ background: '#fbbf24' }} /><i style={{ background: '#34d399' }} /></div>
          <div className="url">
            {ready && <span className="live-dot" />}
            {preview.url ?? (hasWebPreview ? 'waiting for the first build…' : 'no web preview for this project')}
          </div>
          {(['desktop', 'tablet', 'mobile'] as const).map((k) => (
            <button key={k} className={`icon-btn ${size === k ? 'on' : ''}`} onClick={() => setSize(k)} title={k}>
              {k === 'desktop' ? <Monitor size={13} /> : k === 'tablet' ? <Tablet size={13} /> : <Smartphone size={13} />}
            </button>
          ))}
          <button className="icon-btn" title="Reload" onClick={() => setNonce((n) => n + 1)}><RefreshCw size={13} /></button>
          {hasWebPreview && <button className="icon-btn" title="Restart preview server" onClick={onRestart}><Power size={13} /></button>}
          {ready && <a className="icon-btn" href={preview.url} target="_blank" rel="noreferrer" title="Open in new tab"><ExternalLink size={13} /></a>}
        </div>
        <div className="frame-area">
          {ready ? (
            <>
              <motion.iframe
                key={preview.url + String(preview.kind === 'server' ? nonce : '')}
                src={src}
                title="Live preview"
                style={{ width: SIZES[size] }}
                initial={{ opacity: 0, scale: 0.98 }}
                animate={{ opacity: 1, scale: 1 }}
                transition={{ duration: 0.4 }}
                sandbox="allow-scripts allow-same-origin allow-forms allow-modals allow-popups"
              />
              <AnimatePresence>
                {flash > 0 && (
                  <motion.div key={flash} className="flash" initial={{ opacity: 0.8 }} animate={{ opacity: 0 }} transition={{ duration: 0.9 }} />
                )}
              </AnimatePresence>
            </>
          ) : (
            <div className="preview-empty">
              <div className="scan" />
              <motion.div animate={{ scale: [1, 1.08, 1], opacity: [0.6, 1, 0.6] }} transition={{ repeat: Infinity, duration: 2.4 }}>
                <MonitorPlay size={42} color={preview.status === 'failed' ? 'var(--danger)' : 'var(--builder)'} />
              </motion.div>
              {preview.status === 'starting' && <div>Starting the dev server…</div>}
              {preview.status === 'failed' && (
                <div style={{ maxWidth: 420 }}>
                  <div style={{ color: 'var(--danger)', marginBottom: 8 }}>Preview failed to start</div>
                  <pre style={{ textAlign: 'left', fontSize: 11, maxHeight: 200, overflow: 'auto', whiteSpace: 'pre-wrap', color: 'var(--muted)' }}>{preview.error}</pre>
                </div>
              )}
              {preview.status === 'none' && (
                <div>{hasWebPreview ? 'The live site appears here as soon as the builder produces it.' : 'Web projects render live here. CLIs, APIs and libraries are verified in the Tests tab.'}</div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
