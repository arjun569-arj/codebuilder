"""Workspace file system + command execution, confined to one project directory.

Language-agnostic: the agents decide which toolchain commands to run; this module only
executes them safely, streams their output to the UI and clips what goes back to the model.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import re
import shutil
import signal
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

from .config import SETTINGS, WORKSPACES_DIR

IGNORED_DIRS = {
    ".git", "node_modules", "__pycache__", ".venv", "venv", "env", "dist", "build", "target",
    ".next", ".nuxt", ".cache", ".pytest_cache", ".mypy_cache", ".gradle", ".idea", "bin", "obj",
    ".turbo", "coverage", ".svelte-kit", "vendor",
}
MANIFESTS = (
    "package.json", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "requirements.txt",
    "pyproject.toml", "Pipfile", "go.mod", "Cargo.toml", "pom.xml", "build.gradle",
    "build.gradle.kts", "Gemfile", "composer.json", "pubspec.yaml", "mix.exs", "CMakeLists.txt",
)

# Host env vars never passed to commands (local mode). Container mode passes no host env at all.
SECRET_ENV = re.compile(r"(TOKEN|SECRET|PASSW|API_?KEY|ACCESS_KEY|PRIVATE|CREDENTIAL|AUTH|SESSION|COOKIE)|"
                        r"^(ANTHROPIC_|OPENAI_|AWS_|AZURE_|GOOGLE_APPLICATION|GCP_|GITHUB_|GH_|GITLAB_|NPM_TOKEN|"
                        r"SSH_AUTH_SOCK|CODEFORGE_TOKEN)", re.I)

# Never run these.
DENY_PATTERNS = [
    r"\bsudo\b", r"\bmkfs\b", r"\bdd\s+if=", r"\bshutdown\b", r"\breboot\b", r":\(\)\s*\{",
    r"rm\s+-[a-zA-Z]*r[a-zA-Z]*f?\s+(/|~|\$HOME)(\s|$)", r">\s*/dev/sd", r"\bchown\s+-R\s+/",
]
# Run only after the human confirms.
CONFIRM_PATTERNS = [
    r"\brm\s+-[a-zA-Z]*r", r"\bgit\s+push\b", r"\bnpm\s+publish\b", r"\bdocker\b", r"\bbrew\s+install\b",
    r"\bssh\b", r"\bscp\b", r"\bcurl\b[^|]*\|\s*(ba|z)?sh", r"\bwget\b[^|]*\|\s*(ba|z)?sh",
    r"\b(vercel|netlify|firebase|heroku|fly)\s+deploy\b", r"--break-system-packages",
    r"\bpip3?\s+install\b.*--user\b", r"\bnpm\s+(i|install)\b.*\s-g\b", r"\b(p|kill)?kill(all)?\b",
    # Commands that silently destroy uncommitted work (not captured by the Changes checkpoint).
    r"\bgit\s+reset\b.*--hard", r"\bgit\s+(checkout|restore)\b.*(\s--\s|\s\.(\s|$)|--staged|--worktree)",
    r"\bgit\s+clean\b", r"\bgit\s+stash\b", r"\bgit\s+(rebase|filter-branch|branch\s+-D)\b",
    r"\bfind\b.*\s-delete\b", r"\bfind\b.*-exec\s+rm\b", r"\btruncate\b", r"\bshred\b",
    r"\brmdir\b", r"(^|[;&|]\s*)>\s*\S",
]

TOOLCHAINS = {
    "python": "python3 --version", "node": "node --version", "npm": "npm --version",
    "pnpm": "pnpm --version", "bun": "bun --version", "deno": "deno --version",
    "go": "go version", "rust/cargo": "cargo --version", "java": "java -version",
    "maven": "mvn -v", "gradle": "gradle -v", "dotnet": "dotnet --version",
    "gcc": "gcc --version", "clang": "clang --version", "cmake": "cmake --version",
    "ruby": "ruby --version", "php": "php --version", "swift": "swift --version",
    "kotlin": "kotlinc -version", "dart": "dart --version", "elixir": "elixir --version",
    "uv": "uv --version", "docker": "docker --version",
}

_toolchain_cache: dict[str, str] | None = None


def detect_toolchains() -> dict[str, str]:
    """Which compilers/runtimes exist on this machine, so the planner only picks runnable stacks."""
    global _toolchain_cache
    if _toolchain_cache is not None:
        return _toolchain_cache
    import subprocess

    found: dict[str, str] = {}
    for name, cmd in TOOLCHAINS.items():
        exe = cmd.split()[0]
        if not shutil.which(exe):
            continue
        try:
            out = subprocess.run(cmd, shell=True, capture_output=True, text=True, timeout=10)
            line = (out.stdout or out.stderr).strip().splitlines()
            found[name] = line[0][:80] if line else "installed"
        except Exception:
            found[name] = "installed"
    _toolchain_cache = found
    return found


def clip(text: str, limit: int | None = None) -> str:
    """Keep head and tail of long output: errors are usually at the end, context at the start."""
    limit = limit or SETTINGS.tool_output_chars
    if len(text) <= limit:
        return text
    head = limit // 4
    tail = limit - head
    return f"{text[:head]}\n\n... [{len(text) - limit} chars clipped] ...\n\n{text[-tail:]}"


def strip_ansi(s: str) -> str:
    return re.sub(r"\x1b\[[0-9;?]*[ -/]*[@-~]", "", s)


@dataclass
class CommandResult:
    command: str
    exit_code: int
    output: str
    duration: float
    timed_out: bool = False

    def for_model(self) -> str:
        status = "TIMED OUT" if self.timed_out else f"exit code {self.exit_code}"
        return f"$ {self.command}\n[{status}, {self.duration:.1f}s]\n{clip(strip_ansi(self.output)) or '(no output)'}"


class CommandPolicyError(Exception):
    pass


def classify_command(command: str) -> str:
    """Returns 'deny', 'confirm' or 'allow'."""
    for p in DENY_PATTERNS:
        if re.search(p, command):
            return "deny"
    for p in CONFIRM_PATTERNS:
        if re.search(p, command):
            return "confirm"
    return "allow"


PROJECTS_FILE = WORKSPACES_DIR / "projects.json"


def _load_projects() -> dict[str, dict]:
    try:
        return json.loads(PROJECTS_FILE.read_text())
    except (OSError, ValueError):
        return {}


def register_folder(path: str) -> str:
    """Register an existing local folder (e.g. a git repo) as a project, like opening it in an editor."""
    root = Path(os.path.expanduser(path)).resolve()
    if not root.is_dir():
        raise FileNotFoundError(f"Folder not found: {path}")
    home = Path.home().resolve()
    sensitive = [home / d for d in (".ssh", ".aws", ".gnupg", ".config", ".kube", ".docker", "Library")]
    system = [Path(p).resolve() for p in ("/etc", "/usr", "/bin", "/sbin", "/System", "/Library", "/Applications",
                                           "/var", "/private/etc", "/private/var", "/opt/homebrew", "/dev", "/proc")]
    if (root == Path(root.anchor) or root == home or home.is_relative_to(root)
            or any(root == d or root.is_relative_to(d) for d in sensitive + system if d.exists())):
        raise PermissionError("Pick a project folder, not the filesystem root, your home directory, a parent of it, "
                              "a system folder or a credentials folder.")
    projects = _load_projects()
    for pid, meta in projects.items():
        if meta["path"] == str(root):
            meta["opened"] = time.time()
            PROJECTS_FILE.write_text(json.dumps(projects, indent=1))
            return pid
    slug = re.sub(r"[^a-zA-Z0-9]+", "-", root.name).strip("-")[:40] or "repo"
    pid = f"{slug}-{hashlib.sha1(str(root).encode()).hexdigest()[:6]}"
    projects[pid] = {"path": str(root), "name": root.name, "opened": time.time()}
    PROJECTS_FILE.write_text(json.dumps(projects, indent=1))
    return pid


def recent_folders() -> list[dict]:
    items = [{"project_id": k, **v} for k, v in _load_projects().items()]
    return sorted(items, key=lambda x: -x.get("opened", 0))[:12]


class Workspace:
    def __init__(self, project_id: str) -> None:
        if not re.fullmatch(r"[a-zA-Z0-9_-]{1,80}", project_id):
            raise ValueError("invalid project id")
        self.project_id = project_id
        external = _load_projects().get(project_id)
        self.external = external is not None
        self.root = Path(external["path"]).resolve() if external else (WORKSPACES_DIR / project_id).resolve()
        self.root.mkdir(parents=True, exist_ok=True)
        self.is_git = (self.root / ".git").exists()

    # ---------- paths ----------
    def resolve(self, rel: str) -> Path:
        rel = (rel or ".").strip().lstrip("/")
        p = (self.root / rel).resolve()
        if p != self.root and self.root not in p.parents:
            raise PermissionError(f"path escapes the workspace: {rel}")
        return p

    def rel(self, p: Path) -> str:
        return str(p.relative_to(self.root)) or "."

    # ---------- files ----------
    def read(self, rel: str, start: int | None = None, end: int | None = None) -> str:
        p = self.resolve(rel)
        if not p.is_file():
            raise FileNotFoundError(rel)
        lines = p.read_text(errors="replace").splitlines()
        total = len(lines)
        s = max(1, start or 1)
        e = min(total, end or min(total, s + 499))
        body = "\n".join(f"{i:>5}| {lines[i - 1]}" for i in range(s, e + 1))
        more = f"\n[showing lines {s}-{e} of {total}]" if (s > 1 or e < total) else ""
        return body + more

    def read_raw(self, rel: str) -> str:
        return self.resolve(rel).read_text(errors="replace")

    def write(self, rel: str, content: str) -> tuple[bool, int]:
        p = self.resolve(rel)
        existed = p.exists()
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(content)
        return existed, content.count("\n") + 1

    def edit(self, rel: str, old: str, new: str) -> int:
        p = self.resolve(rel)
        text = p.read_text()
        n = text.count(old)
        if n == 0:
            raise ValueError("old_text not found. Re-read the exact lines with read_file and retry.")
        if n > 1:
            raise ValueError(f"old_text occurs {n} times; include more surrounding context to make it unique.")
        p.write_text(text.replace(old, new, 1))
        return text[: text.index(old)].count("\n") + 1

    def delete(self, rel: str) -> None:
        p = self.resolve(rel)
        if p == self.root:
            raise PermissionError("cannot delete the workspace root")
        if p.is_dir():
            shutil.rmtree(p)
        else:
            p.unlink()

    def _git_files(self, base: Path) -> list[Path] | None:
        """Respect .gitignore in real repos: tracked + untracked-but-not-ignored files."""
        if not self.is_git:
            return None
        import subprocess

        try:
            tracked = subprocess.run(["git", "ls-files", "-c", "--", str(base)], cwd=self.root,
                                     capture_output=True, text=True, timeout=20)
            untracked = subprocess.run(["git", "ls-files", "-o", "--exclude-standard", "--", str(base)], cwd=self.root,
                                       capture_output=True, text=True, timeout=20)
        except (OSError, subprocess.TimeoutExpired):
            return None
        if tracked.returncode != 0 or untracked.returncode != 0:
            return None
        # Tracked files are always real source (even under bin/, vendor/, build/); untracked ones skip
        # dependency/build folders that a repo forgot to .gitignore.
        lines = set(tracked.stdout.splitlines())
        lines |= {ln for ln in untracked.stdout.splitlines() if not any(p in IGNORED_DIRS for p in Path(ln).parts[:-1])}
        return [self.root / line for line in sorted(lines) if line]

    def walk(self, rel: str = ".", max_entries: int = 800):
        base = self.resolve(rel)
        git = self._git_files(base)
        if git is not None:
            for i, p in enumerate(f for f in git if f.is_file()):
                if i >= max_entries:
                    return
                yield p
            return
        count = 0
        for dirpath, dirnames, filenames in os.walk(base):
            dirnames[:] = sorted(d for d in dirnames if d not in IGNORED_DIRS and not d.startswith("."))
            for f in sorted(filenames):
                if f == ".DS_Store":
                    continue
                count += 1
                if count > max_entries:
                    return
                yield Path(dirpath) / f

    def grep(self, pattern: str, rel: str = ".", glob: str | None = None, max_lines: int = 150) -> str:
        """Search file contents (ripgrep when available). Returns path:line:text matches."""
        base = self.resolve(rel)
        import subprocess

        if shutil.which("rg"):
            # -e/-- keep a model-supplied pattern from being parsed as an option (e.g. --pre=<program>).
            cmd = ["rg", "-n", "-S", "--no-heading", "--max-columns", "220", "--max-count", "30", "-e", pattern, "--", str(base)]
            if glob:
                if glob.startswith("-"):
                    return "Invalid glob."
                cmd[1:1] = ["-g", glob]
            try:
                out = subprocess.run(cmd, cwd=self.root, capture_output=True, text=True, timeout=30).stdout
            except subprocess.TimeoutExpired:
                out = ""
            lines = [ln.replace(str(self.root) + "/", "", 1) for ln in out.splitlines()]
        else:
            import fnmatch

            try:
                rx = re.compile(pattern, 0 if any(c.isupper() for c in pattern) else re.IGNORECASE)
            except re.error as e:
                raise ValueError(f"invalid regex: {e}") from e
            lines = []
            for p in self.walk(rel, max_entries=5000):
                if glob and not fnmatch.fnmatch(p.name, glob) and not fnmatch.fnmatch(self.rel(p), glob):
                    continue
                try:
                    if p.stat().st_size > 1_000_000:
                        continue
                    for i, line in enumerate(p.read_text(errors="ignore").splitlines(), 1):
                        if rx.search(line):
                            lines.append(f"{self.rel(p)}:{i}:{line[:220]}")
                except OSError:
                    continue
                if len(lines) > max_lines * 2:
                    break
        if not lines:
            return "No matches."
        more = f"\n[{len(lines) - max_lines} more matches - narrow the pattern or path]" if len(lines) > max_lines else ""
        return "\n".join(lines[:max_lines]) + more

    def tree(self, rel: str = ".", max_entries: int = 800) -> str:
        """Compact repo map: path + line count. Far cheaper than dumping file contents."""
        out = []
        for p in self.walk(rel, max_entries=max_entries):
            try:
                size = p.stat().st_size
                lines = p.read_bytes().count(b"\n") + 1 if size < 2_000_000 else -1
            except OSError:
                lines = -1
            out.append(f"{self.rel(p)} ({lines} lines)" if lines >= 0 else self.rel(p))
        return "\n".join(out) or "(empty workspace)"

    def file_list(self) -> list[dict]:
        res = []
        for p in self.walk(max_entries=50_000):
            try:
                res.append({"path": self.rel(p), "size": p.stat().st_size})
            except OSError:
                pass
        return res

    def manifest_hash(self) -> str:
        h = hashlib.sha256()
        for p in self.walk(max_entries=50_000):
            if p.name in MANIFESTS:
                h.update(self.rel(p).encode())
                h.update(p.read_bytes())
        return h.hexdigest()

    # ---------- commands ----------
    BASE_ENV = {"CI": "1", "FORCE_COLOR": "0", "NO_COLOR": "1", "PYTHONUNBUFFERED": "1",
                "npm_config_yes": "true", "BROWSER": "none"}

    def env(self, extra: dict[str, str] | None = None) -> dict[str, str]:
        """Host environment for local execution, minus anything that looks like a credential."""
        env = {k: v for k, v in os.environ.items() if not SECRET_ENV.search(k)}
        env.update(self.BASE_ENV)
        if extra:
            env.update(extra)
        return env

    def container_env(self, extra: dict[str, str] | None = None) -> dict[str, str]:
        """Environment for container execution: nothing from the host is passed through."""
        return {**self.BASE_ENV, **(extra or {})}

    async def spawn(self, command: str, extra_env: dict[str, str] | None = None,
                    on_output: Callable[[str], None] | None = None) -> tuple[asyncio.subprocess.Process, Callable[[], Any]]:
        """Start `command` (in the project's container when isolation is on, else on the host).
        Returns the process (stdout+stderr merged) and an async-capable killer for its whole process tree."""
        from . import container

        container.require()
        if container.enabled():
            info = await container.ensure(self, on_output)
            tag = container.new_tag()
            argv = container.exec_argv(info["name"], command, self.container_env(extra_env), tag)
            proc = await asyncio.create_subprocess_exec(
                *argv, stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.STDOUT, start_new_session=True)
            container.track(self, +1)  # keeps the container from being swapped while this runs

            async def untrack() -> None:
                await proc.wait()
                container.track(self, -1)
            asyncio.ensure_future(untrack())

            async def kill() -> None:
                await container.kill_tagged(info["name"], tag)
                kill_group(proc.pid)
            return proc, kill
        proc = await asyncio.create_subprocess_shell(
            command, cwd=self.root, stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.STDOUT, env=self.env(extra_env), start_new_session=True)

        async def kill_local() -> None:
            kill_group(proc.pid)
        return proc, kill_local

    async def run(
        self,
        command: str,
        timeout: int | None = None,
        on_output: Callable[[str], None] | None = None,
        enforce_policy: bool = True,
    ) -> CommandResult:
        if enforce_policy and classify_command(command) == "deny":
            raise CommandPolicyError(f"Command blocked by safety policy: {command}")
        timeout = timeout or SETTINGS.command_timeout
        start = time.monotonic()
        try:
            proc, kill = await self.spawn(command, on_output=on_output)
        except Exception as e:  # container engine down, image pull failed, ...
            if type(e).__name__ != "SandboxUnavailable":
                raise
            msg = f"[sandbox] {e}\n"
            if on_output:
                on_output(msg)
            return CommandResult(command, 125, msg, time.monotonic() - start, False)
        chunks: list[str] = []
        size = 0

        async def pump() -> None:
            nonlocal size
            assert proc.stdout
            while True:
                data = await proc.stdout.read(4096)
                if not data:
                    break
                text = data.decode(errors="replace")
                if size < 2_000_000:  # keep memory bounded on chatty builds
                    chunks.append(text)
                    size += len(text)
                if on_output:
                    on_output(text)

        async def finish() -> None:
            await proc.wait()
            # A background child (`server &`) can keep stdout open after the command exits: drain briefly, then stop.
            try:
                await asyncio.wait_for(asyncio.shield(pump_task), 2)
            except asyncio.TimeoutError:
                pump_task.cancel()

        pump_task = asyncio.ensure_future(pump())
        timed_out = False
        try:
            await asyncio.wait_for(finish(), timeout=timeout)
        except asyncio.TimeoutError:
            timed_out = True
            await kill()
            try:
                await asyncio.wait_for(proc.wait(), 5)
            except asyncio.TimeoutError:  # ignored SIGTERM: force it
                kill_group(proc.pid, signal.SIGKILL)
                await proc.wait()
            pump_task.cancel()
        except asyncio.CancelledError:  # run cancelled by the user: don't leave the command running
            pump_task.cancel()
            await asyncio.shield(kill())
            raise
        return CommandResult(command, proc.returncode if proc.returncode is not None else -1,
                             "".join(chunks), time.monotonic() - start, timed_out)


def kill_group(pid: int, sig: int = signal.SIGTERM) -> None:
    try:
        os.killpg(os.getpgid(pid), sig)
    except (ProcessLookupError, PermissionError):
        pass
