import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import react from '@vitejs/plugin-react'
import { defineConfig, type ProxyOptions } from 'vite'

const backend = process.env.CODEFORGE_BACKEND ?? 'http://127.0.0.1:8000'
const tokenFile = resolve(process.env.CODEFORGE_WORKSPACES ?? resolve(__dirname, '../backend/workspaces'), '.session-token')

// The backend requires a per-launch token on every API call. Only this proxy (server-side) adds it,
// so web pages, previews and code running in project containers never see it.
function token(): string {
  if (process.env.CODEFORGE_TOKEN) return process.env.CODEFORGE_TOKEN
  try {
    return readFileSync(tokenFile, 'utf8').trim() // re-read: the backend writes a fresh one on each start
  } catch {
    return ''
  }
}

const api: ProxyOptions = {
  target: backend,
  ws: true,
  changeOrigin: true,
  configure: (proxy) => {
    proxy.on('proxyReq', (req) => req.setHeader('x-codeforge-token', token()))
    proxy.on('proxyReqWs', (req) => req.setHeader('x-codeforge-token', token()))
  },
}

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    strictPort: true,
    proxy: { '/api': api },
  },
})
