"""Tester: an LLM writes smoke / regression tests; every verification after that is deterministic.

Flow per change:
  baseline (before the builder, existing repos only): run the regression suite once and record
            which tests already fail, so pre-existing failures are never blamed on the change.
  verify  (after the builder, no model tokens): setup (only if manifests changed) -> build ->
            smoke -> regression suite compared against the baseline -> live preview check.
Only real failures / regressions go back to the builder, clipped to the relevant output.
"""

from __future__ import annotations

import json
import time
from typing import Any

from ..events import EventBus
from ..preview import PREVIEWS
from ..sandbox import Workspace, clip, strip_ansi
from ..testparse import compare, failing_tests

SYSTEM = """You are the QA agent of CodeForge (works like Claude Code / Copilot). The builder agent has just implemented
a change or a new project. You write the automated tests for it.

Testing modes:
- smoke: a few FAST tests (seconds) proving the software starts and its critical path works end to end
  (e.g. app/module imports, main endpoint returns 200, CLI runs on sample input, page has its key elements).
  Put them in a clearly named smoke test file and make the plan's `commands.smoke` run exactly those.
- regression: tests that pin down the new/changed behaviour AND the existing behaviour the change could break,
  added to the project's existing test suite so `commands.test` runs everything.
- both: do both.

Rules:
- In an existing codebase, first find the existing test setup (framework, folders, naming, fixtures, helpers) and follow
  it exactly. Never delete, skip, or weaken existing tests. Never modify application source code.
- In a new project use the idiomatic framework for the stack (pytest, vitest/jest, node:test, go test, cargo test,
  JUnit, xUnit, ...). If it is missing, add it to the dependency manifest and install it with the setup command.
- If `commands.smoke` / `commands.test` don't work as written (e.g. missing script), fix the test config so they do.
- Tests must be deterministic and fast; no calls to external services.
- Run the smoke command and/or test command once. If a test fails because of a real bug in the source, keep the test
  (the builder will fix the source). If the test itself is wrong, fix the test.
- Be economical with tokens: grep and read only what you need.
- Finish with a short summary: which tests you added and their current status."""


def initial_message(plan: dict[str, Any], tree: str, test_mode: str, request: str) -> dict[str, Any]:
    keys = ("title", "summary", "mode", "language", "stack", "files", "test_plan", "commands", "preview")
    return {"role": "user", "content": (
        f"<request>\n{request}\n</request>\n\n<testing_mode>{test_mode}</testing_mode>\n\n"
        f"<plan>\n{json.dumps({k: plan.get(k) for k in keys}, indent=1)}\n</plan>\n\n"
        f"<project_files>\n{tree}\n</project_files>\n\nWrite and run the {test_mode} tests now."
    )}


def _wants(test_mode: str, kind: str) -> bool:
    return test_mode == "both" or test_mode == kind


async def _run_stage(ws: Workspace, bus: EventBus, name: str, command: str) -> tuple[int, str, float, bool]:
    bus.emit("test_stage", "tester", name=name, command=command, status="running")
    bus.emit("command_start", "tester", command=command)
    res = await ws.run(command, on_output=lambda t: bus.emit("command_output", "tester", text=t), enforce_policy=False)
    bus.emit("command_end", "tester", command=command, exit_code=res.exit_code, duration=round(res.duration, 1))
    code = res.exit_code if not res.timed_out else 124
    return code, strip_ansi(res.output), round(res.duration, 1), res.timed_out


async def baseline(ws: Workspace, bus: EventBus, plan: dict[str, Any], setup_hash: str) -> tuple[dict[str, Any], str]:
    """Run the existing regression suite before any change. Returns (baseline, setup_hash)."""
    cmds = plan.get("commands", {})
    current = ws.manifest_hash()
    if cmds.get("setup") and current != setup_hash:
        code, out, dur, _ = await _run_stage(ws, bus, "setup", cmds["setup"])
        bus.emit("test_stage", "tester", name="setup", command=cmds["setup"], status="passed" if code == 0 else "failed",
                 duration=dur, output=clip(out, 3000))
        if code != 0:
            return {"ran": False, "reason": "setup failed before the change"}, setup_hash
        setup_hash = current
    code, out, dur, _ = await _run_stage(ws, bus, "baseline", cmds["test"])
    fails = sorted(failing_tests(out))
    note = ("All existing tests pass." if code == 0 else
            f"{len(fails)} test(s) already failing before the change." if fails else
            "The suite already fails before the change (failures not individually identified).")
    bus.emit("test_stage", "tester", name="baseline", command=cmds["test"], status="passed" if code == 0 else "warning",
             duration=dur, output=clip(out, 3000), note=note, regressions=[], preexisting=fails)
    return {"ran": True, "passed": code == 0, "failures": fails, "exit_code": code, "duration": dur, "note": note}, setup_hash


async def verify(ws: Workspace, bus: EventBus, plan: dict[str, Any], setup_hash: str, test_mode: str,
                 base: dict[str, Any] | None) -> tuple[dict[str, Any], str]:
    """Run setup/build/smoke/regression + preview. Returns (report, new_setup_hash)."""
    cmds = plan.get("commands", {})
    stages: list[dict[str, Any]] = []
    current_hash = ws.manifest_hash()

    def record(name: str, command: str, ok: bool, code: int, out: str, dur: float, status: str | None = None,
               note: str = "", regressions: list[str] | None = None, preexisting: list[str] | None = None) -> bool:
        stages.append({"name": name, "command": command, "ok": ok, "exit_code": code, "duration": dur,
                       "output": clip(out), "note": note, "regressions": regressions or []})
        bus.emit("test_stage", "tester", name=name, command=command, status=status or ("passed" if ok else "failed"),
                 duration=dur, output=clip(out, 3000), note=note, regressions=regressions or [], preexisting=preexisting or [])
        return ok

    async def simple(name: str, command: str) -> bool:
        code, out, dur, timed_out = await _run_stage(ws, bus, name, command)
        return record(name, command, code == 0, code, out + ("\n[timed out]" if timed_out else ""), dur)

    ok = True
    if cmds.get("setup") and current_hash != setup_hash:
        ok = await simple("setup", cmds["setup"])
    elif cmds.get("setup"):
        bus.emit("test_stage", "tester", name="setup", command=cmds["setup"], status="skipped",
                 output="Dependencies unchanged since last install.")
    if ok and cmds.get("build"):
        ok = await simple("build", cmds["build"])

    smoke_cmd = cmds.get("smoke") or ("" if _wants(test_mode, "regression") else cmds.get("test", ""))
    if ok and _wants(test_mode, "smoke") and smoke_cmd:
        ok = await simple("smoke", smoke_cmd)

    if ok and _wants(test_mode, "regression") and cmds.get("test"):
        # "regression" only means something against a pre-change baseline; otherwise it is just the test suite.
        stage = "regression" if base and base.get("ran") else "tests"
        code, out, dur, timed_out = await _run_stage(ws, bus, stage, cmds["test"])
        cmp = compare(base, code, out)
        v = cmp["verdict"]
        if v == "passed":
            fixed = cmp.get("fixed") or []
            note = "Full suite passes." + (f" Also fixed {len(fixed)} previously failing test(s)." if fixed else "")
            ok = record(stage, cmds["test"], True, code, out, dur, note=note)
        elif v == "preexisting":
            note = f"No regressions. {len(cmp['preexisting'])} test(s) were already failing before the change."
            ok = record(stage, cmds["test"], True, code, out, dur, status="warning", note=note, preexisting=cmp["preexisting"])
        elif v == "unknown":
            note = ("The suite was already failing before the change and failures could not be matched individually; "
                    "review the output. Not treated as a regression.")
            ok = record(stage, cmds["test"], True, code, out, dur, status="warning", note=note)
        else:
            names = cmp["regressions"]
            # Only call it a regression when a baseline proves the test passed before the change.
            label = "regression(s)" if v == "regression" else "failing test(s)"
            note = (f"{len(names)} {label}: " + ", ".join(names[:8]) + ("…" if len(names) > 8 else "")) if names else \
                   ("Test suite failed (timed out)." if timed_out else "Test suite failed.")
            header = ("REGRESSIONS (passed before the change, fail now):\n- " + "\n- ".join(names) + "\n\n") if names and v == "regression" else ""
            ok = record(stage, cmds["test"], False, code, header + out, dur, note=note,
                        regressions=names if v == "regression" else [], preexisting=cmp.get("preexisting"))

    pv = plan.get("preview", {})
    if ok and pv.get("kind") == "server" and pv.get("command"):
        t0 = time.monotonic()
        bus.emit("test_stage", "tester", name="preview", command=pv["command"], status="running")
        preview, err = await PREVIEWS.start_server(ws, pv["command"], bus)
        ok = record("preview", pv["command"], preview is not None, 0 if preview else 1,
                    err or f"Live at {preview.url}", round(time.monotonic() - t0, 1))
    elif ok and pv.get("kind") == "static":
        entry = pv.get("entry") or "index.html"
        exists = ws.resolve(entry).is_file()
        ok = record("preview", f"open {entry}", exists, 0 if exists else 1, "" if exists else f"Entry file {entry} does not exist.", 0)
        if exists:
            PREVIEWS.static(ws, entry, bus)

    passed = all(s["ok"] for s in stages)
    report = {"passed": passed, "stages": stages, "at": time.time(), "test_mode": test_mode}
    setup_ok = any(s["name"] == "setup" and s["ok"] for s in stages)
    new_hash = current_hash if (not cmds.get("setup") or setup_ok or current_hash == setup_hash) else setup_hash
    return report, new_hash
