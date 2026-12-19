import { loader } from '@monaco-editor/react'
import * as monaco from 'monaco-editor'
import editorWorker from 'monaco-editor/editor/editor.worker?worker'
import cssWorker from 'monaco-editor/language/css/css.worker?worker'
import htmlWorker from 'monaco-editor/language/html/html.worker?worker'
import jsonWorker from 'monaco-editor/language/json/json.worker?worker'
import tsWorker from 'monaco-editor/language/typescript/ts.worker?worker'

// Bundle Monaco locally (no CDN) and wire its language workers through Vite.
;(self as any).MonacoEnvironment = {
  getWorker(_: string, label: string) {
    if (label === 'json') return new jsonWorker()
    if (label === 'css' || label === 'scss' || label === 'less') return new cssWorker()
    if (label === 'html' || label === 'handlebars' || label === 'razor') return new htmlWorker()
    if (label === 'typescript' || label === 'javascript') return new tsWorker()
    return new editorWorker()
  },
}

monaco.editor.defineTheme('codeforge', {
  base: 'vs-dark',
  inherit: true,
  rules: [
    { token: 'comment', foreground: '5b5f78', fontStyle: 'italic' },
    { token: 'keyword', foreground: 'c4b5fd' },
    { token: 'string', foreground: '86efac' },
    { token: 'number', foreground: 'fdba74' },
    { token: 'type', foreground: 'fcd34d' },
    { token: 'function', foreground: '67e8f9' },
  ],
  colors: {
    'editor.background': '#0a0b14',
    'editor.lineHighlightBackground': '#ffffff08',
    'editorLineNumber.foreground': '#3b3f55',
    'editorLineNumber.activeForeground': '#a5a9c6',
    'editor.selectionBackground': '#7c3aed55',
    'editorCursor.foreground': '#22d3ee',
    'editorIndentGuide.background1': '#ffffff0d',
    'editorGutter.background': '#0a0b14',
    'editorWidget.background': '#11131f',
    'editorWidget.border': '#ffffff1a',
    'scrollbarSlider.background': '#ffffff14',
    'minimap.background': '#0a0b14',
  },
})

// Plain JS/TS in arbitrary projects: keep the built-in checker from flooding unresolved-import errors.
const ts = (monaco.languages as any).typescript
for (const d of [ts?.typescriptDefaults, ts?.javascriptDefaults].filter(Boolean)) {
  d.setDiagnosticsOptions({ noSemanticValidation: true, noSyntaxValidation: false })
  d.setCompilerOptions({ jsx: 2, allowJs: true, target: 99, allowNonTsExtensions: true })
}

loader.config({ monaco })
export { monaco }
