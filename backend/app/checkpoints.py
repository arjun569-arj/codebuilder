"""Per-run file checkpoints: the original content of every file an agent touches.

This is what makes edits reviewable and reversible like in Claude Code / Copilot:
- a unified diff of every change (original vs. current)
- keep (accept) or revert per file, or all at once
Works with any project, git or not. Stored outside the repo so it never pollutes it.
"""

from __future__ import annotations

import difflib
import json
from pathlib import Path
from typing import Any

from .config import WORKSPACES_DIR
from .sandbox import Workspace

STORE = WORKSPACES_DIR / ".checkpoints"
STORE.mkdir(parents=True, exist_ok=True)
MAX_CAPTURE = 2_000_000  # bytes; larger files are tracked as "binary/large"


class Checkpoint:
    def __init__(self, run_id: str) -> None:
        self.run_id = run_id
        self.file = STORE / f"{run_id}.json"
        try:
            self.originals: dict[str, str | None] = json.loads(self.file.read_text())
        except (OSError, ValueError):
            self.originals = {}

    def _save(self) -> None:
        self.file.write_text(json.dumps(self.originals))

    def capture(self, ws: Workspace, path: str) -> None:
        """Call before an agent modifies/deletes `path` (file or directory)."""
        p = ws.resolve(path)
        targets = [x for x in p.rglob("*") if x.is_file()] if p.is_dir() else [p]
        changed = False
        for t in targets:
            rel = ws.rel(t)
            if rel in self.originals:
                continue
            if t.is_file():
                try:
                    self.originals[rel] = t.read_text() if t.stat().st_size <= MAX_CAPTURE else "\0LARGE"
                except UnicodeDecodeError:
                    self.originals[rel] = "\0BINARY"
            else:
                self.originals[rel] = None  # file did not exist before
            changed = True
        if changed:
            self._save()

    def changes(self, ws: Workspace, with_diff: bool = True) -> list[dict[str, Any]]:
        out = []
        for rel, orig in sorted(self.originals.items()):
            p = ws.resolve(rel)
            exists = p.is_file()
            if orig is not None and orig.startswith("\0"):
                out.append({"path": rel, "status": "modified" if exists else "deleted", "additions": 0, "deletions": 0,
                            "diff": "(binary or large file - diff not shown)"})
                continue
            try:
                cur = p.read_text() if exists else None
            except UnicodeDecodeError:
                cur = "\0BINARY"
            if cur == orig:
                continue
            status = "added" if orig is None else "deleted" if cur is None else "modified"
            a = (orig or "").splitlines(keepends=True)
            b = (cur or "").splitlines(keepends=True) if cur != "\0BINARY" else []
            diff = list(difflib.unified_diff(a, b, f"a/{rel}", f"b/{rel}", n=3))
            adds = sum(1 for d in diff if d.startswith("+") and not d.startswith("+++"))
            dels = sum(1 for d in diff if d.startswith("-") and not d.startswith("---"))
            item = {"path": rel, "status": status, "additions": adds, "deletions": dels}
            if with_diff:
                text = "".join(diff)
                item["diff"] = text if len(text) < 400_000 else text[:400_000] + "\n... (diff truncated)"
            out.append(item)
        return out

    def revert(self, ws: Workspace, paths: list[str] | None = None) -> list[str]:
        done = []
        for rel in list(paths or self.originals):
            if rel not in self.originals:
                continue
            orig = self.originals[rel]
            p = ws.resolve(rel)
            if orig is None:
                if p.is_file():
                    p.unlink()
                _prune_empty_dirs(p.parent, ws.root)
            elif not orig.startswith("\0"):
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_text(orig)
            else:
                continue  # can't restore binary/large content we didn't store
            del self.originals[rel]
            done.append(rel)
        self._save()
        return done

    def accept(self, paths: list[str] | None = None) -> list[str]:
        keys = [k for k in (paths or list(self.originals)) if k in self.originals]
        for k in keys:
            del self.originals[k]
        self._save()
        return keys


def _prune_empty_dirs(d: Path, root: Path) -> None:
    while d != root and root in d.parents and d.is_dir() and not any(d.iterdir()):
        d.rmdir()
        d = d.parent


_CACHE: dict[str, Checkpoint] = {}


def checkpoint_for(run_id: str) -> Checkpoint:
    if run_id not in _CACHE:
        _CACHE[run_id] = Checkpoint(run_id)
    return _CACHE[run_id]
