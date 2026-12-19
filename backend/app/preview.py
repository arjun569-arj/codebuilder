"""Live preview of web projects.

- static: served by the backend at /preview/<project>/ (reloads as files are written)
- server: the plan's run command is started with $PORT; the UI iframes http://localhost:<port>
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import socket
from dataclasses import dataclass, field
from typing import Any, Callable

import httpx

from .events import EventBus
from . import container
from .sandbox import Workspace, classify_command, kill_group, strip_ansi


PREVIEW_ORIGIN = os.getenv("CODEFORGE_PREVIEW_ORIGIN", "http://127.0.0.1:8000").rstrip("/")


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


@dataclass
class Preview:
    project_id: str
    kind: str
    url: str
    port: int | None = None
    pid: int | None = None
    log: list[str] = field(default_factory=list)
    killer: Callable[[], Any] | None = None


class PreviewManager:
    def __init__(self) -> None:
        self.previews: dict[str, Preview] = {}

    def get(self, project_id: str) -> Preview | None:
        return self.previews.get(project_id)

    def stop(self, project_id: str) -> None:
        pv = self.previews.pop(project_id, None)
        if pv and pv.killer:
            try:
                asyncio.get_running_loop().create_task(pv.killer())
            except RuntimeError:  # no loop (shutdown): best effort on the host side
                if pv.pid:
                    kill_group(pv.pid)
        elif pv and pv.pid:
            kill_group(pv.pid)

    async def stop_async(self, project_id: str) -> None:
        """Stop and wait for the server to be gone (restarts reuse the same port in containers)."""
        pv = self.previews.pop(project_id, None)
        if pv and pv.killer:
            await pv.killer()
        elif pv and pv.pid:
            kill_group(pv.pid)

    def stop_all(self) -> None:
        for pid in list(self.previews):
            self.stop(pid)

    def static(self, ws: Workspace, entry: str, bus: EventBus | None = None) -> Preview:
        entry = (entry or "index.html").lstrip("/")
        # Served by the backend's own origin, NOT the UI's: preview code then can't script the app or call its API.
        pv = Preview(ws.project_id, "static", f"{PREVIEW_ORIGIN}/preview/{ws.project_id}/{entry}")
        self.stop(ws.project_id)
        self.previews[ws.project_id] = pv
        if bus:
            bus.emit("preview", None, status="ready", kind="static", url=pv.url)
        return pv

    async def start_server(self, ws: Workspace, command: str, bus: EventBus | None = None,
                           wait: float = 90.0) -> tuple[Preview | None, str]:
        """Start the dev server; returns (preview, error). Waits until the port answers HTTP."""
        if classify_command(command) == "deny":
            return None, f"Preview command blocked by safety policy: {command}"
        await self.stop_async(ws.project_id)
        isolated = container.enabled()
        try:
            port = (await container.ensure(ws))["ports"][0] if isolated else free_port()
        except container.SandboxUnavailable as e:
            return None, f"Preview could not start: {e}"
        if isolated:  # same published port every time: wait until the previous server released it
            await _wait_port_free(port)
        cmd = command.replace("{PORT}", str(port)).replace("$PORT", str(port))
        env = {"PORT": str(port), "HOST": "127.0.0.1"}
        if isolated:  # the published port only reaches servers listening on all interfaces
            env.update(container.BIND_ALL_ENV)
            cmd = _bind_all(ws, cmd)
        if bus:
            bus.emit("preview", None, status="starting", kind="server", command=cmd, port=port)
        proc, killer = await ws.spawn(cmd, env)
        pv = Preview(ws.project_id, "server", f"http://localhost:{port}/", port, proc.pid, killer=killer)
        self.previews[ws.project_id] = pv

        async def drain() -> None:
            assert proc.stdout
            while True:
                line = await proc.stdout.readline()
                if not line:
                    break
                text = strip_ansi(line.decode(errors="replace"))
                pv.log.append(text)
                del pv.log[:-300]
                if bus:
                    bus.emit("command_output", "preview", text=text)

        asyncio.create_task(drain())
        deadline = asyncio.get_running_loop().time() + wait
        last = ""
        async with httpx.AsyncClient(timeout=3) as client:
            while asyncio.get_running_loop().time() < deadline:
                if proc.returncode is not None:
                    err = "".join(pv.log[-60:])
                    self.previews.pop(ws.project_id, None)
                    if bus:
                        bus.emit("preview", None, status="failed", error=err[-2000:])
                    return None, f"Preview server exited with code {proc.returncode}:\n{err}"
                try:
                    r = await client.get(f"http://127.0.0.1:{port}/")
                    if r.status_code < 500:
                        if bus:
                            bus.emit("preview", None, status="ready", kind="server", url=pv.url, port=port)
                        return pv, ""
                    last = f"HTTP {r.status_code}: {r.text[:1500]}"
                except httpx.HTTPError as e:
                    last = str(e)
                await asyncio.sleep(1.0)
        err = "".join(pv.log[-60:])
        self.stop(ws.project_id)
        if bus:
            bus.emit("preview", None, status="failed", error=err[-2000:])
        return None, f"Preview server did not answer on port {port} within {wait:.0f}s (last: {last}).\n{err}"


async def _wait_port_free(port: int, timeout: float = 8.0) -> None:
    deadline = asyncio.get_running_loop().time() + timeout
    while asyncio.get_running_loop().time() < deadline:
        try:
            _r, w = await asyncio.wait_for(asyncio.open_connection("127.0.0.1", port), 1)
            w.close()
        except (OSError, asyncio.TimeoutError):
            return  # nothing answering any more
        await asyncio.sleep(0.3)


def _bind_all(ws: Workspace, cmd: str) -> str:
    """Vite ignores $HOST and binds localhost only; ask it to listen on 0.0.0.0 inside the container."""
    if "--host" in cmd:
        return cmd
    uses_vite = "vite" in cmd
    m = re.search(r"(?:npm run|pnpm|yarn|bun run)\s+(\w[\w:-]*)", cmd)
    if m and not uses_vite:
        try:
            pj = json.loads((ws.root / "package.json").read_text())
            uses_vite = "vite" in (pj.get("scripts", {}) or {}).get(m.group(1), "")
        except (OSError, ValueError):
            pass
    if not uses_vite:
        return cmd
    if "vite" in cmd and not m:
        return cmd + " --host 0.0.0.0"
    return cmd + (" -- --host 0.0.0.0" if cmd.lstrip().startswith("npm") and " -- " not in cmd else " --host 0.0.0.0")


PREVIEWS = PreviewManager()
