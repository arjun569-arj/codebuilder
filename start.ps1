# Starts CodeForge on Windows: backend (FastAPI, :8000) and UI (Vite, :5173).
# Project commands, previews and the terminal run in per-project Docker containers, so Docker Desktop
# must be running. Usage:  powershell -ExecutionPolicy Bypass -File .\start.ps1
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

foreach ($tool in 'uv', 'npm') {
    if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) {
        Write-Error "$tool is not installed. Install uv (https://docs.astral.sh/uv/) and Node.js 20+ first."
    }
}
docker info --format '{{.ServerVersion}}' *> $null
if ($LASTEXITCODE -ne 0) {
    Write-Warning 'Docker Desktop is not running: start it, or builds, previews and the terminal will not work.'
}
if (-not (Test-Path 'backend\.env')) {
    Write-Warning 'backend\.env not found: set ANTHROPIC_API_KEY, ANTHROPIC_BASE_URL and ANTHROPIC_MODEL there.'
}

# Per-launch secret shared by the backend and the UI proxy only (never sent to the browser).
$bytes = New-Object byte[] 32
[Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
$env:CODEFORGE_TOKEN = [Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_')
$env:PYTHONUTF8 = '1'   # read/write project files as UTF-8, not the Windows code page

Push-Location backend
uv sync -q
Pop-Location
if (-not (Test-Path 'frontend\node_modules')) {
    Push-Location frontend
    npm ci --no-audit --no-fund
    Pop-Location
}

$back = Start-Process -FilePath 'uv' -ArgumentList 'run', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', '8000' `
    -WorkingDirectory "$PSScriptRoot\backend" -NoNewWindow -PassThru
$front = Start-Process -FilePath 'npx.cmd' -ArgumentList 'vite', '--port', '5173' `
    -WorkingDirectory "$PSScriptRoot\frontend" -NoNewWindow -PassThru

Write-Host "`nCodeForge -> http://localhost:5173   (Ctrl+C to stop)`n" -ForegroundColor Cyan
try {
    while (-not $back.HasExited -and -not $front.HasExited) { Start-Sleep -Milliseconds 500 }
    if ($back.HasExited) { Write-Warning "Backend exited (code $($back.ExitCode))." }
    if ($front.HasExited) { Write-Warning "UI exited (code $($front.ExitCode))." }
}
finally {
    foreach ($p in $back, $front) {
        if ($p -and -not $p.HasExited) { taskkill /T /F /PID $p.Id *> $null }
    }
}
