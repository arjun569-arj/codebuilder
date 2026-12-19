#!/usr/bin/env bash
# Starts the CodeForge backend (FastAPI + LangGraph, :8000) and UI (Vite, :5173).
set -euo pipefail
cd "$(dirname "$0")"

if [ -z "${ANTHROPIC_API_KEY:-}" ] && ! command -v ant >/dev/null 2>&1; then
  echo "⚠  No Claude credentials found. Run 'ant auth login' or export ANTHROPIC_API_KEY before building." >&2
fi

# Per-launch secret shared by the backend and the UI proxy only (never sent to the browser).
CODEFORGE_TOKEN="$(python3 -c 'import secrets; print(secrets.token_urlsafe(32))')"
export CODEFORGE_TOKEN

(cd backend && uv sync -q && uv run uvicorn app.main:app --host 127.0.0.1 --port 8000) &
BACK=$!
(cd frontend && { [ -d node_modules ] || npm install --silent; } && npx vite --port 5173) &
FRONT=$!
trap 'kill $BACK $FRONT 2>/dev/null' EXIT INT TERM
echo "CodeForge → http://localhost:5173"
wait
