"""Planning agent: turns a request into a structured, testable build plan (JSON schema output)."""

from __future__ import annotations

import json
from typing import Any

from ..config import SETTINGS
from ..events import EventBus
from ..tools import PLANNER_TOOLS
from .loop import append_user, run_loop
from ..sandbox import Workspace, detect_toolchains

_str = {"type": "string"}
_strs = {"type": "array", "items": _str}


def _obj(props: dict[str, Any]) -> dict[str, Any]:
    return {"type": "object", "properties": props, "required": list(props), "additionalProperties": False}


PLAN_SCHEMA = _obj({
    "title": _str,
    "summary": _str,
    "mode": {"type": "string", "enum": ["new_project", "change"]},
    "language": _str,
    "stack": _strs,
    "project_type": {"type": "string", "enum": ["web_app", "website", "api", "cli", "library", "desktop", "mobile", "data", "other"]},
    "assumptions": _strs,
    "questions": {"type": "array", "items": _obj({"id": _str, "question": _str, "options": _strs, "default": _str})},
    "blocking_questions": {"type": "boolean"},
    "architecture": _str,
    "files": {"type": "array", "items": _obj({"path": _str, "purpose": _str})},
    "steps": {"type": "array", "items": _obj({"id": _str, "title": _str, "detail": _str})},
    "test_plan": {"type": "array", "items": _obj({
        "id": _str, "name": _str,
        "kind": {"type": "string", "enum": ["smoke", "regression", "unit", "integration", "e2e"]},
        "description": _str,
    })},
    "commands": _obj({"setup": _str, "build": _str, "smoke": _str, "test": _str, "run": _str}),
    "preview": _obj({"kind": {"type": "string", "enum": ["none", "static", "server"]}, "entry": _str, "command": _str}),
    "risks": _strs,
})

SYSTEM = """You are the planning agent of CodeForge, a coding agent that works like Claude Code / Copilot: it builds new
projects AND makes changes to existing codebases. Agents run in sequence: you (planner, read-only) -> builder (edits code)
-> tester (writes smoke/regression tests) -> the system runs setup/build/smoke/test and a live preview; failures loop
back to the builder.

FIRST understand the codebase, THEN plan:
- If the project already has files, explore before planning: read the README/manifests, find the code relevant to the
  request with grep, read only the parts you need, and find the existing test setup (framework, test folder, how tests
  are run - check package.json scripts, Makefile, pytest.ini/pyproject, CI config). Plan the smallest change that fits
  the existing architecture and conventions (mode = "change"). Never plan a rewrite unless asked.
- For an empty workspace, design a new project (mode = "new_project"): pick a stack installed on this machine (toolchains
  listed) unless the user named one, with the fewest files and dependencies. Any language is allowed.
- Be economical: a few targeted greps and partial reads, not whole-repo dumps.

Plan fields:
- files: files to create or modify. steps: ordered, concrete steps for the builder (name files/functions).
- commands - non-interactive shell commands from the project root, "" when not applicable. For existing repos, use
  the project's OWN commands (its scripts / Makefile targets) rather than inventing new ones:
    setup: install dependencies, project-local (.venv, node_modules). Never sudo.
    build: compile / typecheck (e.g. "npm run build", "cargo build", "go build ./...", "mvn -q -DskipTests package");
           for interpreted code use a syntax/type check (e.g. ".venv/bin/python -m compileall -q src").
    smoke: a FAST (< 1 min) check that the software starts and its main path works - e.g. run a small smoke test file,
           call the CLI with sample input, or import the module. Exits non-zero on failure.
    test:  the full regression suite (all existing tests + new ones), non-zero on failure.
    run:   how a human runs it.
- preview: web UI only. "static" = plain HTML entry file; "server" = command that serves on $PORT at 127.0.0.1
  (e.g. "npm run dev -- --port $PORT --host 127.0.0.1"). Otherwise "none". Web UIs must look polished.
- test_plan: "smoke" checks for the critical path and "regression" tests that pin down the new/changed behaviour and
  guard existing behaviour the change could break.
- questions: only what you genuinely cannot decide, each with options and a default. blocking_questions=true only if
  the answers would change the plan materially.

Your final answer must be only the plan JSON."""


async def plan(
    *, request: str, ws: Workspace, bus: EventBus, usage: dict, feedback: str = "", answers: dict | None = None,
    previous: dict | None = None, test_mode: str = "both",
) -> tuple[dict[str, Any], dict]:
    toolchains = detect_toolchains()
    tree = ws.tree(max_entries=300)
    parts = [
        f"<request>\n{request}\n</request>",
        f"<testing_mode>{test_mode} (smoke = fast critical-path checks; regression = full suite + tests for the change)</testing_mode>",
        "<installed_toolchains>\n" + "\n".join(f"- {k}: {v}" for k, v in toolchains.items()) + "\n</installed_toolchains>",
        f"<project_root>{ws.root}{' (git repository)' if ws.is_git else ''}</project_root>",
        f"<project_files (first 300)>\n{tree}\n</project_files>",
    ]
    if previous:
        parts.append(f"<previous_plan>\n{json.dumps(previous, indent=1)}\n</previous_plan>")
    if answers:
        parts.append("<answers_to_your_questions>\n" + "\n".join(f"- {k}: {v}" for k, v in answers.items()) + "\n</answers_to_your_questions>")
    if feedback:
        parts.append(f"<user_feedback_on_plan>\n{feedback}\n</user_feedback_on_plan>\nRevise the plan accordingly.")

    fmt = {"type": "json_schema", "schema": PLAN_SCHEMA}
    res = await run_loop(agent="planner", profile=SETTINGS.planner, system=SYSTEM, tools=PLANNER_TOOLS,
                         messages=[{"role": "user", "content": "\n\n".join(parts)}], ws=ws, bus=bus, usage=usage,
                         output_format=fmt, max_turns=25)
    text = _last_text(res.messages)
    try:
        return json.loads(text), res.usage
    except ValueError:
        # Turn limit or no final JSON: ask once for the plan with what was learned so far (cached prefix, cheap).
        msgs = list(res.messages)
        append_user(msgs, {"role": "user", "content": "Stop exploring and return the final plan JSON now."})
        res = await run_loop(agent="planner", profile=SETTINGS.planner, system=SYSTEM, tools=PLANNER_TOOLS,
                             messages=msgs, ws=ws, bus=bus, usage=res.usage, output_format=fmt, max_turns=3)
        try:
            return json.loads(_last_text(res.messages)), res.usage
        except ValueError as e:
            raise RuntimeError("The planner did not produce a valid plan. Try rephrasing the request "
                               "or narrowing it to a smaller change.") from e


def _last_text(messages: list[dict[str, Any]]) -> str:
    last = messages[-1]
    if last["role"] != "assistant":
        return ""
    return "".join(b.get("text", "") for b in last["content"] if b.get("type") == "text").strip()
