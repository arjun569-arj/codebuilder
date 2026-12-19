"""Detect a project's language stacks and set up its environment automatically.

Looks at the root and one level down (monorepos like backend/ + frontend/), picks the right
package manager per stack, and remembers the manifest hash after a successful setup so it
only re-installs when dependencies change. System toolchains are never installed silently:
when one is missing, an install hint is returned for the user to run.
"""

from __future__ import annotations

import hashlib
import shlex
import json
import platform
import shutil
from pathlib import Path
from typing import Any

from .config import WORKSPACES_DIR
from .sandbox import IGNORED_DIRS, Workspace

STATE_DIR = WORKSPACES_DIR / ".env"
STATE_DIR.mkdir(parents=True, exist_ok=True)

MAC = platform.system() == "Darwin"
HINTS = {
    "node": "brew install node" if MAC else "sudo apt install nodejs npm",
    "python3": "brew install python" if MAC else "sudo apt install python3 python3-venv",
    "go": "brew install go" if MAC else "sudo apt install golang",
    "cargo": "curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh",
    "mvn": "brew install maven" if MAC else "sudo apt install maven",
    "gradle": "brew install gradle" if MAC else "sudo apt install gradle",
    "java": "brew install openjdk" if MAC else "sudo apt install default-jdk",
    "dotnet": "brew install --cask dotnet-sdk" if MAC else "see https://learn.microsoft.com/dotnet/core/install/linux",
    "bundle": "gem install bundler",
    "composer": "brew install composer" if MAC else "sudo apt install composer",
    "dart": "brew install dart" if MAC else "see https://dart.dev/get-dart",
    "cmake": "brew install cmake" if MAC else "sudo apt install cmake",
    "pnpm": "npm install -g pnpm", "yarn": "npm install -g yarn", "bun": "curl -fsSL https://bun.sh/install | bash",
}


def _cd(sub: str, cmd: str) -> str:
    return cmd if sub in ("", ".") else f"cd {shlex.quote(sub)} && {cmd}"


def _node(d: Path, sub: str) -> dict[str, Any] | None:
    pj = d / "package.json"
    if not pj.is_file():
        return None
    try:
        scripts = json.loads(pj.read_text()).get("scripts", {}) or {}
    except ValueError:
        scripts = {}
    mgr = ("pnpm" if (d / "pnpm-lock.yaml").exists() else "yarn" if (d / "yarn.lock").exists()
           else "bun" if (d / "bun.lockb").exists() or (d / "bun.lock").exists() else "npm")
    runp = "npm run" if mgr == "npm" else mgr
    run = next((f"{runp} {s}" for s in ("dev", "start", "serve") if s in scripts), "")
    return {"stack": "Node.js", "icon": "node", "manifest": f"{sub}/package.json".lstrip("./"), "toolchain": mgr,
            "setup": _cd(sub, f"{mgr} install"), "ready_path": "node_modules",
            "build": _cd(sub, f"{runp} build") if "build" in scripts else "",
            "test": _cd(sub, f"{runp} test") if "test" in scripts else "", "run": _cd(sub, run) if run else ""}


def _python(d: Path, sub: str) -> dict[str, Any] | None:
    req = next((f for f in ("requirements.txt", "pyproject.toml", "Pipfile", "setup.py") if (d / f).is_file()), None)
    if not req:
        return None
    # uv when available (decided where the command runs: host or container), else venv + pip.
    def uv_or_pip(uv: str, pip: str) -> str:
        return f"if command -v uv >/dev/null 2>&1; then {uv}; else {pip}; fi"

    if (d / "uv.lock").exists():
        setup = uv_or_pip("uv sync", "python3 -m venv .venv && .venv/bin/pip install -q -e .")
    elif req == "requirements.txt":
        setup = uv_or_pip("uv venv -q --allow-existing .venv && uv pip install -q --python .venv -r requirements.txt",
                          "python3 -m venv .venv && .venv/bin/pip install -q -U pip && .venv/bin/pip install -q -r requirements.txt")
    elif req == "Pipfile":
        setup = "python3 -m venv .venv && .venv/bin/pip install -q pipenv && .venv/bin/pipenv install"
    else:
        setup = uv_or_pip("uv venv -q --allow-existing .venv && uv pip install -q --python .venv -e .",
                          "python3 -m venv .venv && .venv/bin/pip install -q -U pip && .venv/bin/pip install -q -e .")
    entry = next((f for f in ("main.py", "app.py", "manage.py", "run.py") if (d / f).is_file()), "")
    run = "" if not entry else (".venv/bin/python manage.py runserver" if entry == "manage.py" else f".venv/bin/python {entry}")
    has_tests = any((d / t).exists() for t in ("tests", "test", "pytest.ini", "conftest.py"))
    return {"stack": "Python", "icon": "python", "manifest": f"{sub}/{req}".lstrip("./"), "toolchain": "python3",
            "setup": _cd(sub, setup), "ready_path": ".venv",
            "build": _cd(sub, ".venv/bin/python -m compileall -q ."), "test": _cd(sub, ".venv/bin/python -m pytest -q") if has_tests else "",
            "run": _cd(sub, run) if run else ""}


def _simple(d: Path, sub: str) -> list[dict[str, Any]]:
    out = []

    def add(stack, icon, manifest, tool, setup, build, test, run, ready_path=None):
        out.append({"stack": stack, "icon": icon, "manifest": f"{sub}/{manifest}".lstrip("./"), "toolchain": tool,
                    "setup": _cd(sub, setup) if setup else "", "build": _cd(sub, build) if build else "",
                    "test": _cd(sub, test) if test else "", "run": _cd(sub, run) if run else "", "ready_path": ready_path})

    if (d / "go.mod").is_file():
        add("Go", "go", "go.mod", "go", "go mod download", "go build ./...", "go test ./...", "go run .")
    if (d / "Cargo.toml").is_file():
        add("Rust", "rust", "Cargo.toml", "cargo", "cargo fetch", "cargo build", "cargo test", "cargo run")
    if (d / "pom.xml").is_file():
        mvn = "./mvnw" if (d / "mvnw").exists() else "mvn"
        add("Java (Maven)", "java", "pom.xml", "java" if mvn == "./mvnw" else "mvn", f"{mvn} -q -DskipTests dependency:resolve",
            f"{mvn} -q -DskipTests package", f"{mvn} -q test", "")
    gradle = next((f for f in ("build.gradle.kts", "build.gradle") if (d / f).is_file()), None)
    if gradle:
        g = "./gradlew" if (d / "gradlew").exists() else "gradle"
        add("JVM (Gradle)", "java", gradle, "java" if g == "./gradlew" else "gradle", f"{g} -q dependencies", f"{g} build -x test", f"{g} test", f"{g} run")
    if any(d.glob("*.csproj")) or any(d.glob("*.sln")):
        manifest = next(iter(sorted(d.glob("*.sln")) or sorted(d.glob("*.csproj")))).name
        add(".NET", "dotnet", manifest, "dotnet", "dotnet restore", "dotnet build --no-restore", "dotnet test", "dotnet run")
    if (d / "Gemfile").is_file():
        add("Ruby", "ruby", "Gemfile", "bundle", "bundle install", "", "bundle exec rake test", "")
    if (d / "composer.json").is_file():
        add("PHP", "php", "composer.json", "composer", "composer install", "", "vendor/bin/phpunit", "", "vendor")
    if (d / "pubspec.yaml").is_file():
        add("Dart", "dart", "pubspec.yaml", "dart", "dart pub get", "dart analyze", "dart test", "dart run")
    if (d / "CMakeLists.txt").is_file():
        add("C/C++ (CMake)", "cpp", "CMakeLists.txt", "cmake", "cmake -S . -B build", "cmake --build build", "ctest --test-dir build", "", "build")
    elif (d / "Makefile").is_file():
        add("Make", "cpp", "Makefile", "make", "", "make", "make test", "")
    return out


def _stack_hash(ws: Workspace, s: dict[str, Any]) -> str:
    h = hashlib.sha256(s["setup"].encode())
    base = ws.resolve(str(Path(s["manifest"]).parent))
    for f in base.iterdir():
        if f.is_file() and f.name in ("package.json", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "requirements.txt",
                                      "pyproject.toml", "uv.lock", "Pipfile", "go.mod", "go.sum", "Cargo.toml", "Cargo.lock",
                                      "pom.xml", "build.gradle", "build.gradle.kts", "Gemfile", "Gemfile.lock",
                                      "composer.json", "pubspec.yaml", "CMakeLists.txt") or f.suffix in (".csproj", ".sln"):
            h.update(f.name.encode())
            h.update(f.read_bytes())
    return h.hexdigest()


def _state_file(ws: Workspace) -> Path:
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    return STATE_DIR / f"{ws.project_id}.json"


def _load_state(ws: Workspace) -> dict[str, str]:
    try:
        return json.loads(_state_file(ws).read_text())
    except (OSError, ValueError):
        return {}


def is_trusted(ws: Workspace) -> bool:
    """Projects CodeForge created are trusted; an opened folder must be trusted once before its
    install scripts (npm install, pip install -e ., ./gradlew …) run automatically."""
    return not ws.external or bool(_load_state(ws).get("__trusted"))


def set_trusted(ws: Workspace) -> None:
    state = _load_state(ws)
    state["__trusted"] = True
    _state_file(ws).write_text(json.dumps(state))


def mark_ready(ws: Workspace, stack: dict[str, Any]) -> None:
    state = _load_state(ws)
    state[stack["manifest"]] = _stack_hash(ws, stack)
    rp = stack.get("ready_path")
    # Setups with nothing to install (e.g. no dependencies) never create node_modules/.venv: remember that.
    state.pop(stack["manifest"] + "#nopath", None)
    if rp and not (ws.resolve(str(Path(stack["manifest"]).parent)) / rp).exists():
        state[stack["manifest"] + "#nopath"] = state[stack["manifest"]]
    _state_file(ws).write_text(json.dumps(state))


def detect_stacks(ws: Workspace) -> list[dict[str, Any]]:
    """Raw stack detection (no readiness / toolchain checks)."""
    dirs = [(ws.root, ".")]
    for child in sorted(ws.root.iterdir()):
        if child.is_dir() and child.name not in IGNORED_DIRS and not child.name.startswith("."):
            dirs.append((child, child.name))
    stacks: list[dict[str, Any]] = []
    for d, sub in dirs:
        for s in [_node(d, sub), _python(d, sub), *_simple(d, sub)]:
            if s:
                stacks.append(s)
    if not stacks and any(ws.root.glob("*.html")):
        stacks.append({"stack": "Static web", "icon": "html", "manifest": "index.html", "toolchain": "", "setup": "",
                       "build": "", "test": "", "run": "", "ready_path": None})
    return stacks


def detect(ws: Workspace) -> dict[str, Any]:
    from . import container

    stacks = detect_stacks(ws)
    isolated = container.enabled()
    state = _load_state(ws)
    for s in stacks:
        tool = s["toolchain"]
        # In a container the toolchain comes from the image, not from this machine.
        s["installed"] = isolated or not tool or tool.startswith("./") or bool(shutil.which(tool))
        s["install_hint"] = "" if s["installed"] else HINTS.get(tool, f"install {tool}")
        if not s["setup"]:
            s["ready"] = True
        else:
            recorded = state.get(s["manifest"])
            rp = s.get("ready_path")
            path_ok = (rp is None or (ws.resolve(str(Path(s["manifest"]).parent)) / rp).exists()
                       or (recorded is not None and state.get(s["manifest"] + "#nopath") == recorded))
            # Already installed by hand (dir exists, never recorded) counts as ready; otherwise re-install
            # whenever the dependency manifests changed since the last successful setup.
            s["ready"] = path_ok and (recorded == _stack_hash(ws, s) or (recorded is None and rp is not None))
    return {"root": str(ws.root), "stacks": stacks, "trusted": is_trusted(ws)}


def env_paths(ws: Workspace) -> list[str]:
    """Extra PATH entries so the terminal uses the project's own tools (.venv, node_modules/.bin)."""
    out = []
    for base in [ws.root, *[c for c in ws.root.iterdir() if c.is_dir() and c.name not in IGNORED_DIRS and not c.name.startswith(".")]]:
        for rel in (".venv/bin", "node_modules/.bin", "vendor/bin"):
            p = base / rel
            if p.is_dir():
                out.append(str(p))
    return out
