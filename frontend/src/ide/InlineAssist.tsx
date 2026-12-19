import { AnimatePresence, motion } from 'framer-motion'
import { Check, CornerDownLeft, Loader2, MessageSquareText, Sparkles, Square, Wand2, X } from 'lucide-react'
import type * as Monaco from 'monaco-editor'
import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { streamInline } from './aiClient'

type Ed = Monaco.editor.IStandaloneCodeEditor
type M = typeof Monaco

const QUICK = [
  { label: 'Fix bugs', prompt: 'Find and fix any bugs in this code. Keep behaviour otherwise identical.' },
  { label: 'Refactor', prompt: 'Refactor this code for readability and maintainability without changing behaviour.' },
  { label: 'Add comments', prompt: 'Add concise doc comments / inline comments explaining the non-obvious parts.' },
  { label: 'Optimize', prompt: 'Optimize this code for performance without changing behaviour.' },
  { label: 'Add types', prompt: 'Add precise type annotations / types where the language supports them.' },
  { label: 'Handle errors', prompt: 'Add proper error handling and input validation.' },
]

type State =
  | { kind: 'idle' }
  | { kind: 'prompt'; range: Monaco.IRange; insert: boolean }
  | { kind: 'stream'; range: Monaco.IRange; insert: boolean; instruction: string; text: string }
  // `tracker` is a model decoration that follows the changed block as the user edits around it.
  | { kind: 'review'; range: Monaco.IRange; original: string; instruction: string; usage?: any; model: Monaco.editor.ITextModel; tracker: string }
  | { kind: 'error'; range: Monaco.IRange; insert: boolean; message: string }

interface Props {
  editor: Ed
  monaco: M
  projectId: string
  path: string
  onExplain: (question: string, selection: { text: string; startLine: number; endLine: number } | null) => void
  onUsage: (u: any) => void
  openSignal: number
}

/** Copilot-style inline chat: select code → ⌘I → instruction → streamed edit → inline diff → accept / discard. */
export function InlineAssist({ editor, monaco, projectId, path, onExplain, onUsage, openSignal }: Props) {
  const [state, setState] = useState<State>({ kind: 'idle' })
  // Actions are registered once per editor; read the latest props through a ref (path changes on tab switch).
  const props = useRef({ projectId, path, onExplain, onUsage })
  props.current = { projectId, path, onExplain, onUsage }
  const [sel, setSel] = useState<Monaco.Selection | null>(null)
  const [input, setInput] = useState('')
  const stateRef = useRef(state)
  stateRef.current = state
  const abort = useRef<(() => void) | null>(null)
  const deco = useRef<Monaco.editor.IEditorDecorationsCollection | null>(null)
  const zones = useRef<string[]>([])

  // Two content widgets: the floating selection toolbar and the inline chat box.
  const hosts = useRef<{ bar: HTMLDivElement; box: HTMLDivElement } | null>(null)
  if (!hosts.current) {
    const bar = document.createElement('div')
    const box = document.createElement('div')
    bar.className = 'ai-bar-host'
    box.className = 'ai-box-host'
    hosts.current = { bar, box }
  }
  const barPos = useRef<Monaco.IPosition | null>(null)
  const boxPos = useRef<Monaco.IPosition | null>(null)
  const boxBelow = useRef(false)

  useEffect(() => {
    const { bar, box } = hosts.current!
    const P = monaco.editor.ContentWidgetPositionPreference
    const barW: Monaco.editor.IContentWidget = {
      getId: () => 'cf.ai.bar', getDomNode: () => bar, allowEditorOverflow: true,
      getPosition: () => (barPos.current ? { position: barPos.current, preference: [P.BELOW, P.ABOVE] } : null),
    }
    const boxW: Monaco.editor.IContentWidget = {
      getId: () => 'cf.ai.box', getDomNode: () => box, allowEditorOverflow: true,
      getPosition: () => (boxPos.current ? { position: boxPos.current, preference: boxBelow.current ? [P.BELOW] : [P.ABOVE, P.BELOW] } : null),
    }
    editor.addContentWidget(barW)
    editor.addContentWidget(boxW)
    const relayout = () => { editor.layoutContentWidget(barW); editor.layoutContentWidget(boxW) }
    ;(hosts.current as any).relayout = relayout
    const s1 = editor.onDidChangeCursorSelection((e) => {
      const s = e.selection
      setSel(s.isEmpty() ? null : s)
      barPos.current = s.isEmpty() ? null : { lineNumber: s.endLineNumber, column: s.endColumn }
      relayout()
    })
    const s2 = editor.onKeyDown((e) => {
      const st = stateRef.current
      if (e.keyCode === monaco.KeyCode.Escape && st.kind !== 'idle') {
        e.preventDefault(); e.stopPropagation()
        if (st.kind === 'review') discard()
        else cancel()
      }
    })
    editor.addAction({
      id: 'cf.ai.inline', label: 'CodeForge AI: Edit / Generate…', contextMenuGroupId: '0_ai', contextMenuOrder: 1,
      keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyI], run: () => open(),
    })
    editor.addAction({
      id: 'cf.ai.fix', label: 'CodeForge AI: Fix selection', contextMenuGroupId: '0_ai', contextMenuOrder: 2,
      run: () => open(QUICK[0].prompt),
    })
    editor.addAction({
      id: 'cf.ai.explain', label: 'CodeForge AI: Explain selection', contextMenuGroupId: '0_ai', contextMenuOrder: 3,
      keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyE], run: () => explain(),
    })
    editor.addAction({
      id: 'cf.ai.accept', label: 'CodeForge AI: Accept suggestion',
      keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter],
      run: () => { if (stateRef.current.kind === 'review') accept() },
    })
    return () => {
      s1.dispose(); s2.dispose()
      editor.removeContentWidget(barW); editor.removeContentWidget(boxW)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor, monaco])

  const relayout = () => (hosts.current as any)?.relayout?.()

  const fullLineRange = (s: Monaco.Selection): Monaco.IRange => {
    const model = editor.getModel()!
    let end = s.endLineNumber
    if (s.endColumn === 1 && end > s.startLineNumber) end -= 1
    return { startLineNumber: s.startLineNumber, startColumn: 1, endLineNumber: end, endColumn: model.getLineMaxColumn(end) }
  }

  const clearReview = () => {
    deco.current?.clear()
    deco.current = null
    if (zones.current.length) {
      const ids = zones.current
      editor.changeViewZones((acc) => ids.forEach((id) => acc.removeZone(id)))
      zones.current = []
    }
  }

  const setBox = (line: number | null, below = false) => {
    boxPos.current = line ? { lineNumber: line, column: 1 } : null
    boxBelow.current = below
    relayout()
  }

  const open = useCallback((preset?: string) => {
    if (stateRef.current.kind === 'stream' || stateRef.current.kind === 'review') return
    const s = editor.getSelection()!
    const insert = s.isEmpty()
    const range = insert
      ? { startLineNumber: s.startLineNumber, startColumn: s.startColumn, endLineNumber: s.startLineNumber, endColumn: s.startColumn }
      : fullLineRange(s)
    if (!insert) editor.setSelection(range)
    setState({ kind: 'prompt', range, insert })
    setBox(range.startLineNumber)
    barPos.current = null
    if (preset) run(preset, range, insert)
    else setInput('')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor])

  // Switching files abandons any in-flight suggestion (it belongs to the previous file).
  useEffect(() => {
    return () => {
      const st = stateRef.current
      if (st.kind === 'review') {  // unreviewed edit: put the original back in ITS file
        clearReview()
        revert(st)
      }
      editor.updateOptions({ readOnly: false })
      abort.current?.()
      setState({ kind: 'idle' })
      boxPos.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path])

  // External trigger (toolbar button in the IDE header).
  useEffect(() => { if (openSignal) open() }, [openSignal, open])

  const run = (instruction: string, range: Monaco.IRange, insert: boolean) => {
    const model = editor.getModel()!
    setState({ kind: 'stream', range, insert, instruction, text: '' })
    editor.updateOptions({ readOnly: true }) // edits while streaming would shift the target range
    const unlock = () => editor.updateOptions({ readOnly: false })
    abort.current = streamInline({
      project_id: props.current.projectId, path: props.current.path, content: model.getValue(), mode: 'edit', instruction,
      start_line: range.startLineNumber, end_line: range.endLineNumber, start_col: range.startColumn, end_col: range.endColumn,
    }, {
      onDelta: (t) => setState((st) => (st.kind === 'stream' ? { ...st, text: st.text + t } : st)),
      onError: (message) => { unlock(); setState({ kind: 'error', range, insert, message }) },
      onDone: (text, usage) => {
        unlock()
        props.current.onUsage(usage)
        applyForReview(range, text, instruction, usage)
      },
    })
  }

  const applyForReview = (range: Monaco.IRange, text: string, instruction: string, usage: any) => {
    const model = editor.getModel()!
    const original = model.getValueInRange(range)
    editor.pushUndoStop()
    editor.executeEdits('codeforge-ai', [{ range, text, forceMoveMarkers: true }])
    editor.pushUndoStop()
    const lines = text.split('\n')
    const endLine = range.startLineNumber + lines.length - 1
    const endCol = lines.length === 1 ? range.startColumn + lines[0].length : lines[lines.length - 1].length + 1
    const newRange = { startLineNumber: range.startLineNumber, startColumn: range.startColumn, endLineNumber: endLine, endColumn: endCol }
    deco.current = editor.createDecorationsCollection([{
      range: newRange,
      options: { isWholeLine: true, className: 'ai-added-line', linesDecorationsClassName: 'ai-added-gutter' },
    }])
    editor.changeViewZones((acc) => {
      if (original.trim()) {
        const dom = document.createElement('div')
        dom.className = 'ai-removed-zone'
        const origLines = original.split('\n')
        dom.innerHTML = origLines.map((l) => `<div class="ai-removed-line">${escapeHtml(l) || '&nbsp;'}</div>`).join('')
        zones.current.push(acc.addZone({ afterLineNumber: range.startLineNumber - 1, heightInLines: origLines.length, domNode: dom }))
      }
      // Empty gap under the new code where the Accept / Discard bar sits, so it never covers code.
      zones.current.push(acc.addZone({ afterLineNumber: endLine, heightInPx: 48, domNode: document.createElement('div') }))
    })
    editor.revealRangeInCenterIfOutsideViewport(newRange)
    const [tracker] = model.deltaDecorations([], [{
      range: newRange, options: { stickiness: monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges },
    }])
    setState({ kind: 'review', range: newRange, original, instruction, usage, model, tracker })
    setBox(endLine, true)
  }

  // Restore the original code at the block's CURRENT position (the user may have edited around it).
  const revert = (st: Extract<State, { kind: 'review' }>) => {
    if (st.model.isDisposed()) return
    const r = st.model.getDecorationRange(st.tracker) ?? st.range
    st.model.pushEditOperations([], [{ range: r, text: st.original, forceMoveMarkers: true }], () => null)
    st.model.deltaDecorations([st.tracker], [])
  }

  const accept = () => {
    const st = stateRef.current
    if (st.kind === 'review' && !st.model.isDisposed()) st.model.deltaDecorations([st.tracker], [])
    clearReview()
    setState({ kind: 'idle' })
    setBox(null)
    editor.focus()
  }

  const discard = () => {
    const st = stateRef.current
    if (st.kind !== 'review') return
    clearReview()
    editor.pushUndoStop()
    revert(st)
    editor.pushUndoStop()
    setState({ kind: 'idle' })
    setBox(null)
    editor.focus()
  }

  const cancel = () => {
    editor.updateOptions({ readOnly: false })
    abort.current?.()
    abort.current = null
    setState({ kind: 'idle' })
    setBox(null)
    editor.focus()
  }

  const explain = () => {
    const s = editor.getSelection()!
    const model = editor.getModel()!
    if (s.isEmpty()) return props.current.onExplain('Explain what this file does.', null)
    const range = fullLineRange(s)
    props.current.onExplain('Explain this code.', {
      text: model.getValueInRange(range), startLine: range.startLineNumber, endLine: range.endLineNumber,
    })
  }

  const { bar, box } = hosts.current!
  const width = Math.min(640, Math.max(360, editor.getLayoutInfo().contentWidth - 80))

  return (
    <>
      {createPortal(
        <AnimatePresence>
          {sel && state.kind === 'idle' && (
            <motion.div className="ai-bar" initial={{ opacity: 0, y: -4, scale: 0.95 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0 }}>
              <button onMouseDown={(e) => e.preventDefault()} onClick={() => open()}><Sparkles size={12} /> Edit with AI <kbd>⌘I</kbd></button>
              <button onMouseDown={(e) => e.preventDefault()} onClick={() => open(QUICK[0].prompt)}><Wand2 size={12} /> Fix</button>
              <button onMouseDown={(e) => e.preventDefault()} onClick={explain}><MessageSquareText size={12} /> Explain</button>
            </motion.div>
          )}
        </AnimatePresence>,
        bar,
      )}
      {createPortal(
        state.kind === 'idle' ? null : (
          <motion.div className="ai-box" style={{ width }} initial={{ opacity: 0, y: 8, scale: 0.97 }} animate={{ opacity: 1, y: 0, scale: 1 }}
            onKeyDown={(e) => e.stopPropagation()} onMouseDown={(e) => e.stopPropagation()}>
            {state.kind === 'prompt' && (
              <>
                <div className="ai-box-row">
                  <Sparkles size={15} className="ai-spark" />
                  <input
                    autoFocus
                    value={input}
                    placeholder={state.insert ? 'Describe the code to generate here…' : 'How should this code change? e.g. “use async/await”'}
                    onChange={(e) => setInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && input.trim()) run(input.trim(), state.range, state.insert)
                      if (e.key === 'Escape') cancel()
                    }}
                  />
                  <button className="ai-go" disabled={!input.trim()} onClick={() => run(input.trim(), state.range, state.insert)}><CornerDownLeft size={13} /></button>
                  <button className="ai-x" onClick={cancel}><X size={13} /></button>
                </div>
                {!state.insert && (
                  <div className="ai-chips">
                    {QUICK.map((q) => <button key={q.label} onClick={() => run(q.prompt, state.range, false)}>{q.label}</button>)}
                  </div>
                )}
              </>
            )}
            {state.kind === 'stream' && (
              <>
                <div className="ai-box-row">
                  <Loader2 size={14} className="spin ai-spark" />
                  <span className="ai-status">{state.instruction.length > 70 ? state.instruction.slice(0, 68) + '…' : state.instruction}</span>
                  <button className="ai-x" onClick={cancel} title="Stop (Esc)"><Square size={11} /></button>
                </div>
                <pre className="ai-stream">{state.text || ' '}<span className="caret" style={{ ['--c' as any]: 'var(--builder)' }} /></pre>
              </>
            )}
            {state.kind === 'review' && (
              <div className="ai-box-row">
                <Sparkles size={14} className="ai-spark" />
                <span className="ai-status">Review the change</span>
                <button className="ai-accept" onClick={accept}><Check size={13} /> Accept <kbd>⌘↵</kbd></button>
                <button className="ai-discard" onClick={discard}><X size={13} /> Discard <kbd>Esc</kbd></button>
              </div>
            )}
            {state.kind === 'error' && (
              <div className="ai-box-row">
                <X size={14} color="var(--danger)" />
                <span className="ai-status" style={{ color: '#fda4af' }}>{state.message}</span>
                <button className="ai-x" onClick={cancel}><X size={13} /></button>
              </div>
            )}
          </motion.div>
        ),
        box,
      )}
    </>
  )
}

function escapeHtml(s: string) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/ /g, '&nbsp;')
}
