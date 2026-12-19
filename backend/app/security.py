"""Request authentication for the local API.

The backend can run shell commands, so it must only answer the CodeForge UI:

- a random per-launch token (CODEFORGE_TOKEN, or generated into WORKSPACES_DIR/.session-token, mode 600)
  is required on every /api request and websocket. The Vite proxy adds it server-side, so browsers,
  web pages and code running inside project containers never see it.
- the Host header must be a local name (blocks DNS rebinding).
- a browser Origin, when present, must be the UI's own origin (blocks other websites, and previews).

/preview/* (static previews, iframed from a separate origin) is read-only and needs no token, but is
still Host-checked and marked so other sites cannot embed or hot-link it.
"""

from __future__ import annotations

import hmac
import os
import secrets
from pathlib import Path
from typing import Any

from .config import WORKSPACES_DIR

TOKEN_FILE = WORKSPACES_DIR / ".session-token"
ALLOWED_HOSTS = {"localhost", "127.0.0.1", "[::1]", "::1"} | {
    h.strip() for h in os.getenv("CODEFORGE_ALLOWED_HOSTS", "").split(",") if h.strip()}
ALLOWED_ORIGINS = [o.strip().rstrip("/") for o in os.getenv(
    "CODEFORGE_ALLOWED_ORIGINS", "http://localhost:5173,http://127.0.0.1:5173").split(",") if o.strip()]
HEADER = b"x-codeforge-token"


def _load_token() -> str:
    tok = os.getenv("CODEFORGE_TOKEN")
    if tok:
        return tok
    tok = secrets.token_urlsafe(32)
    TOKEN_FILE.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(TOKEN_FILE, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write(tok)
    return tok


TOKEN = _load_token()


def _host_ok(host: str) -> bool:
    if host.startswith("["):  # [::1]:8000
        name = host.split("]")[0] + "]"
    else:
        name = host.rsplit(":", 1)[0] if host.count(":") == 1 else host
    return name.lower() in ALLOWED_HOSTS


class AuthMiddleware:
    """Pure ASGI so it covers websockets too (Starlette's HTTP middleware does not)."""

    def __init__(self, app: Any) -> None:
        self.app = app

    async def __call__(self, scope: dict, receive: Any, send: Any) -> None:
        if scope["type"] not in ("http", "websocket"):
            return await self.app(scope, receive, send)
        headers = {k.decode("latin-1").lower(): v.decode("latin-1") for k, v in scope.get("headers", [])}
        path: str = scope.get("path", "")
        reason = None
        if not _host_ok(headers.get("host", "")):
            reason = "host not allowed"
        elif path.startswith("/preview/"):
            if scope["type"] != "http" or scope.get("method") not in ("GET", "HEAD"):
                reason = "previews are read-only"
            else:
                return await self.app(scope, receive, _preview_headers(send))
        else:
            origin = headers.get("origin")
            if origin is not None and origin.rstrip("/") not in ALLOWED_ORIGINS:
                reason = "origin not allowed"
            elif not hmac.compare_digest(headers.get(HEADER.decode(), ""), TOKEN):
                reason = "missing or invalid token"
        if reason is None:
            return await self.app(scope, receive, send)
        if scope["type"] == "websocket":
            await send({"type": "websocket.close", "code": 4403, "reason": reason})
            return
        body = f'{{"detail":"forbidden: {reason}"}}'.encode()
        await send({"type": "http.response.start", "status": 403,
                    "headers": [(b"content-type", b"application/json"), (b"content-length", str(len(body)).encode())]})
        await send({"type": "http.response.body", "body": body})


def _preview_headers(send: Any) -> Any:
    frame = " ".join(ALLOWED_ORIGINS)

    async def wrapped(message: dict) -> None:
        if message["type"] == "http.response.start":
            message.setdefault("headers", [])
            message["headers"] = list(message["headers"]) + [
                (b"cross-origin-resource-policy", b"same-origin"),  # other sites can't hot-link project files
                (b"content-security-policy", f"frame-ancestors 'self' {frame}".encode()),
                (b"x-content-type-options", b"nosniff"),
            ]
        await send(message)
    return wrapped


def token_file() -> Path:
    return TOKEN_FILE
