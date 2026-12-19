"""IDE backend: file CRUD, automatic environment setup, a real PTY terminal, and the
Copilot-style inline assistant (select code -> fix / refactor / explain / generate)."""

from __future__ import annotations

import logging
import asyncio
import fcntl
import json
import os
import pty
import re
import signal
import struct
import termios
import time
from pathlib import Path
from typing import Any, Literal

import anthropic
from fastapi import APIRouter, HTTPException, WebSocket, WebSocketDisconnect
from fastapi.responses import StreamingResponse
from pydantic import BaseModel

from . import container, envsetup
from .config import SETTINGS
from .events import bus_for
from .llm import AgentRefusal, stream_text
from .sandbox import Workspace, register_folder

log = logging.getLogger("codeforge.ide")
router = APIRouter()
_setup_tasks: dict[str, asyncio.Task] = {}


def _ws(project_id: str) -> Workspace:
    try:
        return Workspace(project_id)
    except ValueError as e:
        raise HTTPException(400, str(e)) from e


# ------------------------------------------------------------------ open folder
class OpenFolder(BaseModel):
    path: str


@router.post("/api/ide/open")
async def open_folder(body: OpenFolder) -> dict:
    try:
        pid = register_folder(body.path)
    except (FileNotFoundError, PermissionError) as e:
        raise HTTPException(400, str(e)) from e
    ws = Workspace(pid)
    return {"project_id": pid, "root": str(ws.root), "name": ws.root.name}


@router.get("/api/ide/{project_id}/info")
async def info(project_id: str) -> dict:
    ws = _ws(project_id)
    return {"project_id": project_id, "root": str(ws.root), "name": ws.root.name, "git": ws.is_git}


# ------------------------------------------------------------------ files
class SaveFile(BaseModel):
    path: str
    content: str


class PathOp(BaseModel):
    path: str
    kind: Literal["file", "folder"] = "file"
    new_path: str | None = None


@router.put("/api/ide/{project_id}/file")
async def save_file(project_id: str, body: SaveFile) -> dict:
    ws = _ws(project_id)
    try:
        _, lines = ws.write(body.path, body.content)
    except PermissionError as e:
        raise HTTPException(403, str(e)) from e
    bus_for(f"ide-{project_id}").emit("file_saved", None, path=body.path)
    return {"ok": True, "lines": lines}


@router.post("/api/ide/{project_id}/create")
async def create(project_id: str, body: PathOp) -> dict:
    ws = _ws(project_id)
    p = ws.resolve(body.path)
    if p.exists():
        raise HTTPException(409, "already exists")
    if body.kind == "folder":
        p.mkdir(parents=True)
    else:
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text("")
    return {"ok": True}


@router.post("/api/ide/{project_id}/rename")
async def rename(project_id: str, body: PathOp) -> dict:
    ws = _ws(project_id)
    if not body.new_path:
        raise HTTPException(400, "new_path required")
    src, dst = ws.resolve(body.path), ws.resolve(body.new_path)
    if dst.exists():
        raise HTTPException(409, "target exists")
    dst.parent.mkdir(parents=True, exist_ok=True)
    src.rename(dst)
    return {"ok": True}


@router.post("/api/ide/{project_id}/delete")
async def delete(project_id: str, body: PathOp) -> dict:
    ws = _ws(project_id)
    try:
        ws.delete(body.path)
    except (FileNotFoundError, PermissionError) as e:
        raise HTTPException(400, str(e)) from e
    return {"ok": True}


# ------------------------------------------------------------------ environment
@router.get("/api/ide/{project_id}/env")
async def env(project_id: str) -> dict:
    ws = _ws(project_id)
    data = await asyncio.to_thread(envsetup.detect, ws)
    data["setting_up"] = project_id in _setup_tasks and not _setup_tasks[project_id].done()
    data["sandbox"] = await asyncio.to_thread(sandbox_info, ws)
    return data


def sandbox_info(ws: Workspace) -> dict:
    st = container.status()
    out = {k: st.get(k) for k in ("mode", "cli", "reason", "error", "network", "runtime", "limits")}
    if st["mode"] == "container":
        live = container.info(ws)
        try:
            plan = container.image_plan(ws)
        except container.SandboxUnavailable as e:
            return {**out, "error": str(e)}
        out.update(image=plan["image"], image_source=plan["source"], container=container.name_for(ws),
                   started=bool(live and live["image"] == plan["image"]))
    return out


@router.get("/api/sandbox")
async def sandbox_status(refresh: bool = False) -> dict:
    return await asyncio.to_thread(container.status, refresh)


@router.post("/api/ide/{project_id}/trust")
async def trust(project_id: str) -> dict:
    envsetup.set_trusted(_ws(project_id))
    return {"trusted": True}


@router.post("/api/ide/{project_id}/env/setup")
async def env_setup(project_id: str, force: bool = False) -> dict:
    """Install dependencies for every detected stack that isn't ready (or all, with force)."""
    ws = _ws(project_id)
    if not envsetup.is_trusted(ws):
        raise HTTPException(409, "Trust this folder first: setup runs the project's own install scripts.")
    if project_id in _setup_tasks and not _setup_tasks[project_id].done():
        return {"started": False, "reason": "already running"}
    bus = bus_for(f"ide-{project_id}")

    async def job() -> None:
        try:
            await _run_setup()
        except Exception as e:  # never leave the UI stuck on "installing…"
            log.exception("environment setup failed")
            bus.emit("command_output", "env", text=f"\nsetup error: {e}\n")
            bus.emit("env_status", None, status="failed")

    async def _run_setup() -> None:
        stacks = (await asyncio.to_thread(envsetup.detect, ws))["stacks"]
        todo = [s for s in stacks if s["setup"] and (force or not s["ready"])]
        bus.emit("env_status", None, status="running", stacks=[s["stack"] for s in todo])
        ok_all = True
        for s in todo:
            if not s["installed"]:
                ok_all = False
                bus.emit("env_stack", None, stack=s["stack"], manifest=s["manifest"], status="missing_toolchain",
                         hint=s["install_hint"])
                continue
            bus.emit("env_stack", None, stack=s["stack"], manifest=s["manifest"], status="running", command=s["setup"])
            bus.emit("command_start", "env", command=s["setup"])
            res = await ws.run(s["setup"], timeout=1800, on_output=lambda t: bus.emit("command_output", "env", text=t),
                               enforce_policy=False)
            bus.emit("command_end", "env", command=s["setup"], exit_code=res.exit_code, duration=round(res.duration, 1))
            if res.exit_code == 0:
                envsetup.mark_ready(ws, s)
            ok_all &= res.exit_code == 0
            bus.emit("env_stack", None, stack=s["stack"], manifest=s["manifest"],
                     status="ready" if res.exit_code == 0 else "failed", output=res.output[-3000:])
        bus.emit("env_status", None, status="ready" if ok_all else "failed")

    _setup_tasks[project_id] = asyncio.create_task(job())
    return {"started": True}


# ------------------------------------------------------------------ terminal (real PTY)
@router.websocket("/api/ide/{project_id}/terminal")
async def terminal(sock: WebSocket, project_id: str) -> None:
    await sock.accept()
    ws = Workspace(project_id)
    argv: list[str] | None = None
    term_tag = info = None
    if container.enabled():
        try:
            await sock.send_text("\x1b[2m[sandbox] connecting to the project's isolated container…\x1b[0m\r\n")
            info = await container.ensure(ws, lambda t: None)
        except container.SandboxUnavailable as e:
            await sock.send_text(f"\r\n\x1b[31m[sandbox] {e}\x1b[0m\r\n")
            await sock.close()
            return
        cmd = container.terminal_command(ws, envsetup.env_paths(ws))
        tenv = {"TERM": "xterm-256color", "COLORTERM": "truecolor"}
        term_tag = container.new_tag()
        argv = container.exec_argv(info["name"], cmd, tenv, term_tag, tty=True)
        container.track(ws, +1)
    elif container.status().get("error"):
        await sock.send_text(f"\r\n\x1b[31m[sandbox] {container.status()['error']}\x1b[0m\r\n")
        await sock.close()
        return
    env = ws.env()
    env.pop("CI", None)
    env.update({"TERM": "xterm-256color", "COLORTERM": "truecolor"})
    env.pop("NO_COLOR", None)
    env.pop("FORCE_COLOR", None)
    extra = envsetup.env_paths(ws)
    if extra:
        env["PATH"] = os.pathsep.join(extra + [env.get("PATH", "")])
    if (ws.root / ".venv").is_dir():
        env["VIRTUAL_ENV"] = str(ws.root / ".venv")
    shell = os.environ.get("SHELL", "/bin/bash")

    pid, fd = pty.fork()
    if pid == 0:  # child
        os.chdir(ws.root)
        if argv:  # `docker exec -it … sh -c …` inside the project's container
            os.execvpe(argv[0], argv, {k: v for k, v in os.environ.items() if not k.startswith("ANTHROPIC_")})
        os.execvpe(shell, [shell, "-l"], env)
    loop = asyncio.get_running_loop()
    queue: asyncio.Queue[bytes] = asyncio.Queue()

    def on_read() -> None:
        try:
            data = os.read(fd, 65536)
        except OSError:
            data = b""
        queue.put_nowait(data)
        if not data:
            loop.remove_reader(fd)

    loop.add_reader(fd, on_read)

    async def pump_out() -> None:
        while True:
            data = await queue.get()
            if not data:
                await sock.close()
                return
            await sock.send_text(data.decode(errors="replace"))

    out_task = asyncio.create_task(pump_out())
    try:
        while True:
            msg = json.loads(await sock.receive_text())
            if msg.get("type") == "input":
                os.write(fd, msg["data"].encode())
            elif msg.get("type") == "resize":
                fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", int(msg["rows"]), int(msg["cols"]), 0, 0))
    except (WebSocketDisconnect, RuntimeError, OSError):
        pass
    finally:
        out_task.cancel()
        try:
            loop.remove_reader(fd)
        except (ValueError, OSError):
            pass
        try:
            os.killpg(os.getpgid(pid), signal.SIGHUP)
        except (ProcessLookupError, PermissionError, OSError):
            pass
        try:
            os.close(fd)
        except OSError:
            pass
        if argv and info:  # killing `docker exec` does not stop the shell inside the container
            container.track(ws, -1)
            await container.kill_tagged(info["name"], term_tag)
        await asyncio.to_thread(_reap, pid)


def _reap(pid: int) -> None:
    """Wait (bounded) for the terminal's child so it doesn't linger as a zombie."""
    for _ in range(50):
        try:
            done, _status = os.waitpid(pid, os.WNOHANG)
        except ChildProcessError:
            return
        if done:
            return
        time.sleep(0.1)
    try:
        os.killpg(os.getpgid(pid), signal.SIGKILL)
        os.waitpid(pid, 0)
    except (ProcessLookupError, ChildProcessError, PermissionError, OSError):
        pass


# ------------------------------------------------------------------ inline AI (Copilot-style)
LANGS = {".py": "Python", ".ts": "TypeScript", ".tsx": "TypeScript React", ".js": "JavaScript", ".jsx": "JavaScript React",
         ".go": "Go", ".rs": "Rust", ".java": "Java", ".kt": "Kotlin", ".cs": "C#", ".cpp": "C++", ".cc": "C++", ".c": "C",
         ".h": "C/C++ header", ".rb": "Ruby", ".php": "PHP", ".swift": "Swift", ".dart": "Dart", ".scala": "Scala",
         ".html": "HTML", ".css": "CSS", ".scss": "SCSS", ".vue": "Vue", ".svelte": "Svelte", ".sql": "SQL", ".sh": "Shell",
         ".json": "JSON", ".yaml": "YAML", ".yml": "YAML", ".md": "Markdown", ".toml": "TOML"}

EDIT_SYSTEM = """You are an inline coding assistant inside an IDE, like GitHub Copilot inline chat.
You receive a file (or the part of it around the cursor), a selected region or cursor position, and an instruction.
Return ONLY the code that replaces the selection (or, with no selection, the code to insert at the cursor).
Rules:
- Output raw code only. No markdown fences, no explanation before or after.
- Keep the original indentation level of the selection, and the file's style and conventions.
- Change only what the instruction requires; preserve everything else in the selection exactly.
- The code must be complete and valid in context (balanced brackets, correct imports referenced only if present).
- If the instruction asks for comments/docs, add them as code comments in the file's language."""

ASK_SYSTEM = """You are a coding assistant inside an IDE. Answer the user's question about their code clearly and concisely
in Markdown. Reference line numbers when helpful. Prefer short explanations with small code snippets over long essays."""


class InlineRequest(BaseModel):
    project_id: str
    path: str
    content: str  # current editor buffer (may be unsaved)
    start_line: int  # 1-based, inclusive
    end_line: int
    start_col: int = 1
    end_col: int = 1
    instruction: str
    mode: Literal["edit", "ask"] = "edit"
    has_selection: bool = True  # False for questions about the whole file (avoids sending it twice)
    history: list[dict[str, str]] = []


def _context(req: InlineRequest) -> tuple[str, str]:
    lines = req.content.split("\n")
    n = len(lines)
    if n <= 600:
        lo, hi = 1, n
    else:  # window around the selection keeps prompts small on huge files
        lo, hi = max(1, req.start_line - 150), min(n, req.end_line + 150)
    numbered = "\n".join(f"{i:>5}| {lines[i - 1]}" for i in range(lo, hi + 1))
    note = "" if (lo, hi) == (1, n) else f" (showing lines {lo}-{hi} of {n})"
    lang = LANGS.get(Path(req.path).suffix.lower(), "plain text")
    ctx = f"<file path=\"{req.path}\" language=\"{lang}\"{note}>\n{numbered}\n</file>"
    if not req.has_selection:
        sel = "(The question is about the whole file above.)"
    elif req.start_line == req.end_line and req.start_col == req.end_col:
        sel = f"<cursor line=\"{req.start_line}\" column=\"{req.start_col}\"/> (no selection: insert new code here)"
    else:
        s, e = req.start_line - 1, min(req.end_line - 1, n - 1)
        if s == e:
            chunk = [lines[s][req.start_col - 1: req.end_col - 1]]
        else:
            chunk = [lines[s][req.start_col - 1:], *lines[s + 1:e], lines[e][: req.end_col - 1]]
        sel = f"<selection lines=\"{req.start_line}-{req.end_line}\">\n" + "\n".join(chunk) + "\n</selection>"
    return ctx, sel


def _strip_fences(text: str) -> str:
    m = re.match(r"^\s*```[\w+-]*\n(.*?)\n?```\s*$", text, re.S)
    return m.group(1) if m else text


@router.post("/api/ai/inline")
async def inline(req: InlineRequest) -> StreamingResponse:
    ctx, sel = _context(req)
    content: list[dict[str, Any]] = [{"type": "text", "text": ctx, "cache_control": {"type": "ephemeral"}}]
    if req.mode == "ask" and req.history:
        convo = "\n\n".join(f"{h.get('role', 'user')}: {h.get('text', '')}" for h in req.history[-6:])
        content.append({"type": "text", "text": f"<earlier_conversation>\n{convo}\n</earlier_conversation>"})
    content.append({"type": "text", "text": f"{sel}\n\n<instruction>\n{req.instruction}\n</instruction>"})
    profile = SETTINGS.inline if req.mode == "edit" else SETTINGS.builder
    system = EDIT_SYSTEM if req.mode == "edit" else ASK_SYSTEM

    async def gen():
        buf = []
        try:
            async for kind, data in stream_text(profile=profile, system=system, content=content):
                if kind == "delta":
                    buf.append(data)
                    yield f"event: delta\ndata: {json.dumps(data)}\n\n"
                else:
                    result = _strip_fences("".join(buf)) if req.mode == "edit" else "".join(buf)
                    yield f"event: done\ndata: {json.dumps({'text': result, 'usage': data})}\n\n"
        except (anthropic.AuthenticationError, anthropic.PermissionDeniedError):
            yield f"event: error\ndata: {json.dumps('Claude API credentials missing or invalid. Run ant auth login or set ANTHROPIC_API_KEY.')}\n\n"
        except anthropic.APIStatusError as e:
            yield f"event: error\ndata: {json.dumps(f'Claude API error {e.status_code}: {e.message}')}\n\n"
        except anthropic.APIConnectionError:
            yield f"event: error\ndata: {json.dumps('Could not reach the Claude API.')}\n\n"
        except AgentRefusal as e:
            yield f"event: error\ndata: {json.dumps(str(e))}\n\n"

    return StreamingResponse(gen(), media_type="text/event-stream", headers={"Cache-Control": "no-cache"})
