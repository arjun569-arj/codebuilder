"""Isolated execution: one long-lived container per project (Docker or Podman).

Every command the agents run, every preview dev server and the IDE terminal go through
`docker exec` into the project's container instead of running on the host:

- only the project folder is mounted (at /workspace); the rest of the machine is invisible
- no host environment variables are passed (no API keys, tokens, SSH agent)
- all Linux capabilities dropped, no-new-privileges, memory / CPU / process limits
- runs as the host user's uid:gid so files written in /workspace keep normal ownership
- optional stronger kernel isolation with gVisor (CODEFORGE_SANDBOX_RUNTIME=runsc)
- package caches live in one shared volume, so re-installs are fast and never touch $HOME

Image: CODEFORGE_SANDBOX_IMAGE > the project's .devcontainer (image or Dockerfile) >
an official image for the detected stack > a multi-language image for mixed projects.
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import shutil
import socket
import subprocess
import time
import uuid
from pathlib import Path
from typing import TYPE_CHECKING, Any, Callable

if TYPE_CHECKING:
    from .sandbox import Workspace

MODE = os.getenv("CODEFORGE_SANDBOX", "auto").lower()  # auto | container | local
MOUNT = "/workspace"
HOME = "/home/codeforge"
# One cache volume per project by default: a shared, writable cache would let one project poison
# packages (gems, cargo sources, pip wheels) that another project later runs.
SHARED_CACHE = os.getenv("CODEFORGE_SANDBOX_SHARED_CACHE", "")
NETWORK = os.getenv("CODEFORGE_SANDBOX_NETWORK", "bridge")  # "none" = no internet at all
MEMORY = os.getenv("CODEFORGE_SANDBOX_MEMORY", "4g")
CPUS = os.getenv("CODEFORGE_SANDBOX_CPUS", "2")
PIDS = os.getenv("CODEFORGE_SANDBOX_PIDS", "1024")
RUNTIME = os.getenv("CODEFORGE_SANDBOX_RUNTIME", "")  # e.g. runsc (gVisor)
IMAGE_OVERRIDE = os.getenv("CODEFORGE_SANDBOX_IMAGE", "")
DEFAULT_IMAGE = os.getenv("CODEFORGE_SANDBOX_DEFAULT_IMAGE", "node:22-bookworm")
MULTI_IMAGE = os.getenv("CODEFORGE_SANDBOX_MULTI_IMAGE", "mcr.microsoft.com/devcontainers/universal:2-linux")

# Official images per detected stack (envsetup "stack" names). Override any via CODEFORGE_SANDBOX_IMAGE.
STACK_IMAGES = {
    "Node.js": "node:22-bookworm",
    "Python": "ghcr.io/astral-sh/uv:python3.13-bookworm",  # python + uv
    "Go": "golang:1.24-bookworm",
    "Rust": "rust:1-bookworm",
    "Java (Maven)": "maven:3-eclipse-temurin-21",
    "JVM (Gradle)": "gradle:8-jdk21",
    ".NET": "mcr.microsoft.com/dotnet/sdk:9.0",
    "Ruby": "ruby:3.3-bookworm",
    "PHP": "composer:2",
    "Dart": "dart:stable",
    "C/C++ (CMake)": "gcc:14",
    "Make": "gcc:14",
}

# Tool caches -> shared volume; HOME -> tmpfs (the container user has no home in the image).
CACHE_ENV = {
    "HOME": HOME, "DOTNET_CLI_HOME": HOME, "XDG_CACHE_HOME": "/cache/xdg",
    "npm_config_cache": "/cache/npm", "YARN_CACHE_FOLDER": "/cache/yarn", "PNPM_HOME": "/cache/pnpm",
    "PIP_CACHE_DIR": "/cache/pip", "UV_CACHE_DIR": "/cache/uv", "UV_LINK_MODE": "copy",
    "GOMODCACHE": "/cache/go/mod", "GOCACHE": "/cache/go/build", "GOFLAGS": "-buildvcs=false",
    "CARGO_HOME": "/cache/cargo", "GRADLE_USER_HOME": "/cache/gradle", "MAVEN_OPTS": "-Dmaven.repo.local=/cache/m2",
    "NUGET_PACKAGES": "/cache/nuget", "COMPOSER_HOME": "/cache/composer", "BUNDLE_PATH": "/cache/bundle",
    "GEM_HOME": "/cache/gem", "PUB_CACHE": "/cache/pub",
}
# Dev servers must listen on all interfaces inside the container to be reachable through the published port.
BIND_ALL_ENV = {"HOST": "0.0.0.0", "HOSTNAME": "0.0.0.0", "FLASK_RUN_HOST": "0.0.0.0", "UVICORN_HOST": "0.0.0.0"}

KILL_SCRIPT = ('k() { for p in /proc/[0-9]*; do if tr "\\000" "\\n" < "$p/environ" 2>/dev/null | grep -qx "CF_RUN=$1"; '
               'then kill -$2 "${p#/proc/}" 2>/dev/null; fi; done; }; k "$1" TERM; sleep 2; k "$1" KILL; true')
KEEPALIVE = 'trap "exit 0" TERM INT; while :; do sleep 3600 & wait $!; done'


def _cli() -> str | None:
    want = os.getenv("CODEFORGE_CONTAINER_CLI")
    if want:
        return shutil.which(want) or want
    return shutil.which("docker") or shutil.which("podman")


_status: dict[str, Any] = {"checked": 0.0}


def status(refresh: bool = False) -> dict[str, Any]:
    """Whether container isolation is active, and why not (cached for 30 s)."""
    if not refresh and time.time() - _status["checked"] < 30:
        return _status
    cli = _cli()
    st: dict[str, Any] = {"checked": time.time(), "mode": "local", "cli": cli and Path(cli).name, "requested": MODE,
                          "network": NETWORK, "runtime": RUNTIME or "default", "limits": {"memory": MEMORY, "cpus": CPUS, "pids": PIDS}}
    if MODE == "local":
        st["reason"] = "CODEFORGE_SANDBOX=local"
    elif not cli:
        st["reason"] = "no container runtime found (install Docker Desktop, Colima or Podman)"
    else:
        try:
            r = subprocess.run([cli, "info", "--format", "{{.ServerVersion}}"], capture_output=True, text=True, timeout=8)
            if r.returncode == 0:
                st.update(mode="container", version=r.stdout.strip())
            else:
                st["reason"] = f"{Path(cli).name} is installed but its engine is not running: {r.stderr.strip()[:200]}"
        except (OSError, subprocess.TimeoutExpired) as e:
            st["reason"] = f"{Path(cli).name} did not respond: {e}"
    if MODE == "container" and st["mode"] != "container":
        st["error"] = "CODEFORGE_SANDBOX=container but " + st.get("reason", "the container engine is unavailable")
    _status.clear()
    _status.update(st)
    return _status


def enabled() -> bool:
    return status()["mode"] == "container"


class SandboxUnavailable(RuntimeError):
    pass


def require() -> None:
    """With CODEFORGE_SANDBOX=container, refuse to fall back to running on the host."""
    st = status()
    if st.get("error"):
        raise SandboxUnavailable(st["error"])


# ------------------------------------------------------------------ image selection
def _strip_jsonc(text: str) -> str:
    text = re.sub(r"(?m)^\s*//.*$", "", text)
    text = re.sub(r"/\*.*?\*/", "", text, flags=re.S)
    return re.sub(r",(\s*[}\]])", r"\1", text)


def _devcontainer(ws: Workspace) -> dict[str, Any] | None:
    for rel in (".devcontainer/devcontainer.json", ".devcontainer.json"):
        f = ws.root / rel
        if f.is_file():
            try:
                cfg = json.loads(_strip_jsonc(f.read_text()))
            except ValueError:
                return None
            cfg["_dir"] = str(f.parent)
            return cfg
    return None


def image_plan(ws: Workspace) -> dict[str, str]:
    """{'image': tag, 'source': why, 'dockerfile'?: path, 'context'?: path}"""
    if IMAGE_OVERRIDE:
        return {"image": IMAGE_OVERRIDE, "source": "CODEFORGE_SANDBOX_IMAGE"}
    dc = _devcontainer(ws)
    if dc:
        if dc.get("image"):
            return {"image": dc["image"], "source": ".devcontainer image"}
        build = dc.get("build") or {}
        dockerfile = build.get("dockerfile") or dc.get("dockerFile")
        if dockerfile:
            base = Path(dc["_dir"])
            df = (base / dockerfile).resolve()
            ctx = (base / build.get("context", ".")).resolve()
            # A build context outside the project could COPY host files (e.g. ~/.ssh) into the image.
            if not (df.is_relative_to(ws.root) and ctx.is_relative_to(ws.root)):
                raise SandboxUnavailable(".devcontainer build context/dockerfile must stay inside the project folder")
            tag = "codeforge-dc-" + re.sub(r"[^a-z0-9-]", "-", ws.project_id.lower())[:40]
            return {"image": tag, "source": ".devcontainer Dockerfile", "dockerfile": str(df), "context": str(ctx)}
    from . import envsetup  # local import: envsetup consults this module too

    images = []
    for s in envsetup.detect_stacks(ws):
        img = STACK_IMAGES.get(s["stack"])
        if img and img not in images:
            images.append(img)
    if not images:
        return {"image": DEFAULT_IMAGE, "source": "default"}
    if len(images) == 1:
        return {"image": images[0], "source": "detected stack"}
    return {"image": MULTI_IMAGE, "source": "multi-language project"}


# ------------------------------------------------------------------ lifecycle
def name_for(ws: Workspace) -> str:
    return "codeforge-" + re.sub(r"[^a-zA-Z0-9_.-]", "-", ws.project_id)[:50]


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


async def _run(argv: list[str], on_output: Callable[[str], None] | None = None, timeout: float = 1800) -> tuple[int, str]:
    proc = await asyncio.create_subprocess_exec(*argv, stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE,
                                                stderr=asyncio.subprocess.STDOUT)
    out: list[str] = []

    async def pump() -> None:
        assert proc.stdout
        while chunk := await proc.stdout.read(4096):
            text = chunk.decode(errors="replace")
            out.append(text)
            if on_output:
                on_output(text)

    try:
        await asyncio.wait_for(asyncio.gather(pump(), proc.wait()), timeout)
    except asyncio.TimeoutError:
        proc.kill()
        await proc.wait()
    return proc.returncode or 0, "".join(out)


_locks: dict[str, asyncio.Lock] = {}
_info: dict[str, dict[str, Any]] = {}


async def _inspect(cli: str, name: str) -> dict[str, Any] | None:
    code, out = await _run([cli, "inspect", "--type", "container", "--format", "{{json .}}", name], timeout=20)
    if code != 0:
        return None
    try:
        data = json.loads(out.strip().splitlines()[-1])
    except (ValueError, IndexError):
        return None
    labels = (data.get("Config") or {}).get("Labels") or {}
    return {"running": bool((data.get("State") or {}).get("Running")), "image": labels.get("codeforge.image", ""),
            "root": labels.get("codeforge.root", ""), "ports": [int(p) for p in labels.get("codeforge.ports", "").split(",") if p]}


async def ensure(ws: Workspace, on_output: Callable[[str], None] | None = None) -> dict[str, Any]:
    """Create / start the project's container if needed. Returns {name, image, ports, source}."""
    cli = _cli()
    if not cli or not enabled():
        raise SandboxUnavailable(status().get("reason", "container engine unavailable"))
    lock = _locks.setdefault(ws.project_id, asyncio.Lock())
    async with lock:
        plan = await asyncio.to_thread(image_plan, ws)
        name = name_for(ws)
        cur = await _inspect(cli, name)
        if cur and cur["root"] == str(ws.root) and cur["running"] and cur["image"] != plan["image"] and busy(ws):
            # Don't kill a running terminal / preview / command to switch images; switch when idle.
            if on_output:
                on_output(f"[sandbox] project now wants {plan['image']}; switching after current processes finish\n")
            plan = {**plan, "image": cur["image"], "source": "current container (image switch pending)"}
        if cur and cur["image"] == plan["image"] and cur["root"] == str(ws.root):
            started = cur["running"]
            if not started:
                code, out = await _run([cli, "start", name], timeout=60)
                started = code == 0  # e.g. a published port is taken after a reboot -> recreate below
            if started:
                info = {"name": name, "image": plan["image"], "ports": cur["ports"], "source": plan["source"]}
                _info[ws.project_id] = info
                return info
        if cur:  # stack changed (e.g. package.json appeared) or could not start -> recreate; state is in the bind mount
            if on_output:
                on_output(f"[sandbox] switching container image to {plan['image']} ({plan['source']})\n")
            await _run([cli, "rm", "-f", name], timeout=60)

        await _ensure_image(cli, plan, on_output)
        volume = cache_volume(ws)
        await _ensure_cache(cli, plan["image"], volume)
        ports = [_free_port(), _free_port()]
        argv = [cli, "run", "-d", "--name", name, "--hostname", "codeforge", "--init",
                "--label", "codeforge=1", "--label", f"codeforge.project={ws.project_id}",
                "--label", f"codeforge.image={plan['image']}", "--label", f"codeforge.root={ws.root}",
                "--label", f"codeforge.ports={','.join(map(str, ports))}",
                "-v", f"{ws.root}:{MOUNT}", "-w", MOUNT, "-v", f"{volume}:/cache",
                "--tmpfs", f"{HOME}:exec,mode=1777", "--tmpfs", "/tmp:exec,mode=1777",
                "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
                "--pids-limit", PIDS, "--memory", MEMORY, "--cpus", CPUS, "--network", NETWORK,
                *_user_args(cli)]
        for k, v in CACHE_ENV.items():
            argv += ["-e", f"{k}={v}"]
        if RUNTIME:
            argv += ["--runtime", RUNTIME]
        if NETWORK != "none":
            for p in ports:
                argv += ["-p", f"127.0.0.1:{p}:{p}"]
        argv += ["--entrypoint", "sh", plan["image"], "-c", KEEPALIVE]
        if on_output:
            on_output(f"[sandbox] starting isolated container {name} ({plan['image']})\n")
        code, out = await _run(argv, timeout=120)
        if code != 0:
            raise SandboxUnavailable(f"could not create container: {out.strip()[-800:]}")
        info = {"name": name, "image": plan["image"], "ports": ports, "source": plan["source"]}
        _info[ws.project_id] = info
        return info


def _user_args(cli: str) -> list[str]:
    args = ["--user", f"{os.getuid()}:{os.getgid()}"]
    if Path(cli).name == "podman":
        args.append("--userns=keep-id")  # rootless podman: map the host user 1:1
    return args


async def _ensure_image(cli: str, plan: dict[str, str], on_output: Callable[[str], None] | None) -> None:
    code, _ = await _run([cli, "image", "inspect", plan["image"]], timeout=30)
    if code == 0:
        return
    if plan.get("dockerfile"):
        if on_output:
            on_output(f"[sandbox] building {plan['image']} from {plan['dockerfile']}\n")
        code, out = await _run([cli, "build", "-t", plan["image"], "-f", plan["dockerfile"], plan["context"]], on_output, 3600)
    else:
        if on_output:
            on_output(f"[sandbox] pulling {plan['image']} (first use only)\n")
        code, out = await _run([cli, "pull", plan["image"]], on_output, 3600)
    if code != 0:
        raise SandboxUnavailable(f"could not get image {plan['image']}: {out.strip()[-800:]}")


def cache_volume(ws: Workspace) -> str:
    return SHARED_CACHE or "codeforge-cache-" + re.sub(r"[^a-zA-Z0-9_.-]", "-", ws.project_id)[:50]


_cache_ready: set[str] = set()


async def _ensure_cache(cli: str, image: str, volume: str) -> None:
    """A new volume is root-owned; give it to the unprivileged container user."""
    if volume in _cache_ready:
        return
    await _run([cli, "run", "--rm", "--user", "0", "-v", f"{volume}:/cache", "--entrypoint", "sh", image,
                "-c", f"chown {os.getuid()}:{os.getgid()} /cache && chmod 700 /cache"], timeout=120)
    _cache_ready.add(volume)


# Processes currently running in each project's container (commands, previews, terminals).
_active: dict[str, int] = {}


def busy(ws: Workspace) -> bool:
    return _active.get(ws.project_id, 0) > 0


def track(ws: Workspace, delta: int) -> None:
    _active[ws.project_id] = max(0, _active.get(ws.project_id, 0) + delta)


def info(ws: Workspace) -> dict[str, Any] | None:
    return _info.get(ws.project_id)


# ------------------------------------------------------------------ exec
def new_tag() -> str:
    return uuid.uuid4().hex[:12]


def exec_argv(name: str, command: str, env: dict[str, str], tag: str, *, tty: bool = False, workdir: str = MOUNT) -> list[str]:
    cli = _cli() or "docker"
    argv = [cli, "exec", "-i"] + (["-t"] if tty else []) + ["-w", workdir, "-e", f"CF_RUN={tag}"]
    for k, v in env.items():
        argv += ["-e", f"{k}={v}"]
    # non-login shell: a login shell would reset PATH and hide the image's toolchains (go, cargo, ...)
    return argv + [name, "sh", "-c", command]


async def kill_tagged(name: str, tag: str) -> None:
    """Stop every process started by one exec (they all inherit CF_RUN=<tag>), including background children."""
    cli = _cli()
    if cli:
        await _run([cli, "exec", name, "sh", "-c", KILL_SCRIPT, "sh", tag], timeout=20)


def to_container_path(ws: Workspace, host_path: str) -> str:
    p = Path(host_path)
    try:
        return str(Path(MOUNT) / p.relative_to(ws.root))
    except ValueError:
        return host_path


def terminal_command(ws: Workspace, extra_paths: list[str]) -> str:
    paths = ":".join(to_container_path(ws, p) for p in extra_paths)
    venv = f'export VIRTUAL_ENV={MOUNT}/.venv; ' if (ws.root / ".venv").is_dir() else ""
    prefix = f'export PATH="{paths}:$PATH"; ' if paths else ""
    return (prefix + venv + 'export PS1="\\[\\e[38;5;141m\\]⬢ sandbox\\[\\e[0m\\] \\w \\$ "; '
            'if command -v bash >/dev/null 2>&1; then exec bash --norc -i; else exec sh -i; fi')


def stop_all() -> None:
    """Stop (not remove) every CodeForge container: restart is fast and caches/project files persist."""
    cli = _cli()
    if not cli or status()["mode"] != "container":
        return
    try:
        r = subprocess.run([cli, "ps", "-q", "--filter", "label=codeforge=1"], capture_output=True, text=True, timeout=15)
        ids = r.stdout.split()
        if ids:
            subprocess.run([cli, "stop", "-t", "3", *ids], capture_output=True, timeout=60)
    except (OSError, subprocess.TimeoutExpired):
        pass


def remove(ws: Workspace) -> None:
    cli = _cli()
    if cli:
        subprocess.run([cli, "rm", "-f", name_for(ws)], capture_output=True, timeout=60)
        _info.pop(ws.project_id, None)
