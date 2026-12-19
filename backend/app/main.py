"""HTTP + WebSocket API for the CodeForge UI."""

from __future__ import annotations

import asyncio
import contextlib
import mimetypes
import re
import time
import traceback
import uuid
from dataclasses import dataclass, field
from typing import Any, Literal

import anthropic
from fastapi import FastAPI, HTTPException, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, Response
from langgraph.types import Command
from pydantic import BaseModel

from . import container
from .security import AuthMiddleware
from .config import SETTINGS
from .events import bus_for
from .graph import GRAPH
from .ide import router as ide_router
from .llm import AgentRefusal
from .preview import PREVIEWS
from .checkpoints import checkpoint_for
from .sandbox import Workspace, detect_toolchains, recent_folders, register_folder


@dataclass
class Run:
    id: str
    project_id: str
    title: str
    status: str = "running"  # running | waiting | completed | failed | cancelled
    created: float = field(default_factory=time.time)
    interrupt: dict[str, Any] | None = None
    task: asyncio.Task | None = None
    error: str | None = None
    root: str = ""

    def public(self) -> dict[str, Any]:
        return {"id": self.id, "project_id": self.project_id, "title": self.title, "status": self.status,
                "created": self.created, "interrupt": self.interrupt, "error": self.error, "root": self.root}


RUNS: dict[str, Run] = {}


@contextlib.asynccontextmanager
async def lifespan(_app: FastAPI):
    await asyncio.to_thread(detect_toolchains)
    yield
    PREVIEWS.stop_all()
    await asyncio.to_thread(container.stop_all)


app = FastAPI(title="CodeForge", lifespan=lifespan)
# No CORS: the UI reaches the API through its own dev-server proxy (same origin). AuthMiddleware
# requires the per-launch token, a local Host and the UI's Origin on every request and websocket.
app.add_middleware(AuthMiddleware)
app.include_router(ide_router)


def _cfg(run: Run) -> dict:
    return {"configurable": {"thread_id": run.id}, "recursion_limit": 200}


async def _drive(run: Run, payload: Any) -> None:
    bus = bus_for(run.id)
    run.status, run.interrupt = "running", None
    bus.emit("status", None, status="running")
    try:
        async for chunk in GRAPH.astream(payload, _cfg(run), stream_mode="updates"):
            if "__interrupt__" in chunk:
                intr = chunk["__interrupt__"][0]
                run.interrupt = {"id": intr.id, "value": intr.value}
                run.status = "waiting"
                bus.emit("interrupt", None, **run.interrupt)
        if run.status != "waiting":
            run.status = "completed"
            bus.emit("status", None, status="completed")
    except asyncio.CancelledError:
        run.status = "cancelled"
        bus.emit("status", None, status="cancelled")
        raise
    except (anthropic.AuthenticationError, anthropic.PermissionDeniedError):
        run.status, run.error = "failed", "Claude API credentials missing or invalid. Run `ant auth login` or set ANTHROPIC_API_KEY."
        bus.emit("error", None, message=run.error)
    except anthropic.RateLimitError:
        run.status, run.error = "failed", "Rate limited by the Claude API after retries. Try again shortly."
        bus.emit("error", None, message=run.error)
    except anthropic.APIStatusError as e:
        run.status, run.error = "failed", f"Claude API error {e.status_code}: {e.message}"
        bus.emit("error", None, message=run.error)
    except anthropic.APIConnectionError:
        run.status, run.error = "failed", "Could not reach the Claude API (network)."
        bus.emit("error", None, message=run.error)
    except AgentRefusal as e:
        run.status, run.error = "failed", str(e)
        bus.emit("error", None, message=run.error)
    except Exception as e:  # noqa: BLE001
        traceback.print_exc()
        run.status, run.error = "failed", f"{type(e).__name__}: {e}"
        bus.emit("error", None, message=run.error)


def _start(run: Run, payload: Any) -> None:
    run.task = asyncio.create_task(_drive(run, payload))


def _get(run_id: str) -> Run:
    run = RUNS.get(run_id)
    if not run:
        raise HTTPException(404, "run not found")
    return run


# ------------------------------------------------------------------ API
TestMode = Literal["smoke", "regression", "both"]


class NewRun(BaseModel):
    prompt: str
    project_id: str | None = None
    repo_path: str | None = None  # open an existing local folder / repo, like Claude Code
    test_mode: TestMode = "both"


class Resume(BaseModel):
    value: dict[str, Any]


class FollowUp(BaseModel):
    prompt: str
    test_mode: TestMode | None = None


class PathsBody(BaseModel):
    paths: list[str] | None = None  # None = all


@app.get("/api/health")
async def health() -> dict:
    return {
        "ok": True,
        "toolchains": detect_toolchains(),
        "models": {k: getattr(SETTINGS, k).model for k in ("planner", "builder", "tester")},
        "effort": {k: getattr(SETTINGS, k).effort for k in ("planner", "builder", "tester")},
        "max_fix_attempts": SETTINGS.max_fix_attempts,
        "sandbox": {k: v for k, v in container.status().items() if k != "checked"},
    }


@app.post("/api/runs")
async def create_run(body: NewRun) -> dict:
    if not body.prompt.strip():
        raise HTTPException(400, "prompt is required")
    if body.repo_path:
        try:
            project_id = register_folder(body.repo_path)
        except (FileNotFoundError, PermissionError) as e:
            raise HTTPException(400, str(e)) from e
    else:
        slug = re.sub(r"[^a-z0-9]+", "-", body.prompt.lower())[:32].strip("-") or "project"
        project_id = body.project_id or f"{slug}-{uuid.uuid4().hex[:6]}"
    ws = Workspace(project_id)
    run = Run(id=uuid.uuid4().hex[:12], project_id=project_id, title=body.prompt.strip()[:80], root=str(ws.root))
    RUNS[run.id] = run
    bus_for(run.id).emit("user_message", None, text=body.prompt, root=str(ws.root), test_mode=body.test_mode)
    _start(run, {"run_id": run.id, "project_id": project_id, "request": body.prompt, "iteration": 0,
                 "fix_attempts": 0, "usage": {}, "answers": {}, "tests_written": False, "test_mode": body.test_mode,
                 "baseline": None})
    return run.public()


@app.get("/api/runs")
async def list_runs() -> list[dict]:
    return [r.public() for r in sorted(RUNS.values(), key=lambda r: -r.created)]


@app.get("/api/runs/{run_id}")
async def get_run(run_id: str) -> dict:
    run = _get(run_id)
    snap = await GRAPH.aget_state(_cfg(run))
    values = snap.values if snap else {}
    pv = PREVIEWS.get(run.project_id)
    return {**run.public(), "plan": values.get("plan"), "report": values.get("report"), "usage": values.get("usage", {}),
            "preview": pv.url if pv else None}


@app.post("/api/runs/{run_id}/resume")
async def resume(run_id: str, body: Resume) -> dict:
    run = _get(run_id)
    if run.status != "waiting":
        raise HTTPException(409, f"run is {run.status}, not waiting for input")
    _start(run, Command(resume=body.value))
    return run.public()


@app.post("/api/runs/{run_id}/followup")
async def followup(run_id: str, body: FollowUp) -> dict:
    """Iterate on a finished project: re-plan the change and continue the same agent conversations."""
    run = _get(run_id)
    if run.status not in ("completed", "failed", "cancelled"):
        raise HTTPException(409, "run is still active")
    bus_for(run.id).emit("user_message", None, text=body.prompt, test_mode=body.test_mode)
    payload = {"request": body.prompt, "plan_feedback": "", "fix_attempts": 0, "pending": None, "human_answer": None,
               "baseline": None}
    if body.test_mode:
        payload["test_mode"] = body.test_mode
    _start(run, payload)
    return run.public()


@app.post("/api/runs/{run_id}/cancel")
async def cancel(run_id: str) -> dict:
    run = _get(run_id)
    if run.task and not run.task.done():
        run.task.cancel()
    run.status = "cancelled"
    return run.public()


@app.websocket("/api/runs/{run_id}/events")
async def events(ws: WebSocket, run_id: str) -> None:
    await ws.accept()
    bus = bus_for(run_id)
    q = bus.subscribe()
    try:
        last = 0
        for ev in list(bus.history):
            await ws.send_json(ev)
            last = ev["seq"]
        while True:
            ev = await q.get()
            if ev["seq"] <= last:
                continue
            await ws.send_json(ev)
    except (WebSocketDisconnect, RuntimeError):
        pass
    finally:
        bus.unsubscribe(q)


# ------------------------------------------------------------------ review changes (diff / keep / revert)
@app.get("/api/runs/{run_id}/changes")
async def changes(run_id: str) -> list[dict]:
    run = _get(run_id)
    return checkpoint_for(run_id).changes(Workspace(run.project_id))


@app.post("/api/runs/{run_id}/changes/revert")
async def revert_changes(run_id: str, body: PathsBody) -> dict:
    run = _get(run_id)
    if run.status == "running":
        raise HTTPException(409, "wait for the agents to pause before reverting")
    done = checkpoint_for(run_id).revert(Workspace(run.project_id), body.paths)
    bus_for(run_id).emit("changes_reverted", None, paths=done)
    return {"reverted": done}


@app.post("/api/runs/{run_id}/changes/accept")
async def accept_changes(run_id: str, body: PathsBody) -> dict:
    _get(run_id)
    done = checkpoint_for(run_id).accept(body.paths)
    bus_for(run_id).emit("changes_accepted", None, paths=done)
    return {"accepted": done}


@app.get("/api/folders")
async def folders() -> list[dict]:
    return recent_folders()


# ------------------------------------------------------------------ project files + preview
@app.get("/api/projects/{project_id}/files")
async def files(project_id: str) -> list[dict]:
    return Workspace(project_id).file_list()


@app.get("/api/projects/{project_id}/file")
async def file(project_id: str, path: str) -> dict:
    ws = Workspace(project_id)
    try:
        p = ws.resolve(path)
        if p.stat().st_size > 1_000_000:
            return {"path": path, "content": "(file too large to display)"}
        return {"path": path, "content": p.read_text(errors="replace")}
    except (FileNotFoundError, PermissionError) as e:
        raise HTTPException(404, str(e)) from e


@app.post("/api/projects/{project_id}/preview/restart")
async def restart_preview(project_id: str, run_id: str) -> dict:
    run = _get(run_id)
    snap = await GRAPH.aget_state(_cfg(run))
    pv_cfg = (snap.values.get("plan") or {}).get("preview", {})
    ws, bus = Workspace(project_id), bus_for(run_id)
    if pv_cfg.get("kind") == "server":
        pv, err = await PREVIEWS.start_server(ws, pv_cfg["command"], bus)
        return {"url": pv.url if pv else None, "error": err}
    if pv_cfg.get("kind") == "static":
        return {"url": PREVIEWS.static(ws, pv_cfg.get("entry") or "index.html", bus).url}
    return {"url": None, "error": "This project has no web preview."}


@app.get("/preview/{project_id}/{path:path}")
async def static_preview(project_id: str, path: str):
    ws = Workspace(project_id)
    try:
        p = ws.resolve(path or "index.html")
    except PermissionError as e:
        raise HTTPException(403) from e
    if p.is_dir():
        p = p / "index.html"
    if not p.is_file():
        return Response("<html><body style='font-family:sans-serif;display:grid;place-items:center;height:100vh;"
                        "background:#0b0d17;color:#8b8fa8'>Waiting for the builder to create this page…</body></html>",
                        media_type="text/html", status_code=404)
    return FileResponse(p, media_type=mimetypes.guess_type(p.name)[0] or "application/octet-stream",
                        headers={"Cache-Control": "no-store"})
