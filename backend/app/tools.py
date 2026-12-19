"""Client tools for the builder / tester agents, plus their executor.

Design choices for token efficiency:
  * edit_file (exact replace) instead of rewriting whole files on every fix.
  * read_file returns line ranges (max 500 lines) - agents read only what they need.
  * list_files is a compact repo map (path + line count), never file contents.
  * command output is clipped to head+tail before it goes back to the model.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from .events import EventBus
from .checkpoints import checkpoint_for
from .sandbox import CommandPolicyError, Workspace, classify_command


def _tool(name: str, description: str, props: dict[str, Any], required: list[str]) -> dict[str, Any]:
    return {
        "name": name,
        "description": description,
        "eager_input_streaming": True,
        "input_schema": {"type": "object", "properties": props, "required": required, "additionalProperties": False},
    }


S = {"type": "string"}
I = {"type": "integer"}

LIST_FILES = _tool("list_files", "List project files (path and line count). Ignores dependency/build folders.",
                   {"path": {**S, "description": "Directory relative to project root. Default '.'"}}, [])
READ_FILE = _tool("read_file", "Read a text file with line numbers. Use start_line/end_line for big files (max 500 lines per call).",
                  {"path": S, "start_line": I, "end_line": I}, ["path"])
WRITE_FILE = _tool("write_file", "Create or overwrite a file with complete contents. Prefer edit_file for changes to existing files.",
                   {"path": S, "content": S}, ["path", "content"])
EDIT_FILE = _tool("edit_file", "Replace one exact, unique occurrence of old_text with new_text in a file.",
                  {"path": S, "old_text": S, "new_text": S}, ["path", "old_text", "new_text"])
GREP = _tool(
    "grep",
    "Search file contents with a regex (ripgrep syntax; case-insensitive unless the pattern has capitals). "
    "Use it to find definitions, call sites, routes, tests and config before reading files.",
    {"pattern": S, "path": {**S, "description": "Directory or file to search. Default '.'"},
     "glob": {**S, "description": "Optional file filter, e.g. '*.py' or 'src/**/*.ts'"}},
    ["pattern"],
)
DELETE_FILE = _tool("delete_file", "Delete a file or directory inside the project.", {"path": S}, ["path"])
def _run_command_doc() -> str:
    doc = ("Run a shell command in the project root (non-interactive, no TTY). Use for installing dependencies, "
           "compiling, running tests or scripts. Never start long-running servers or watchers; they will time out.")
    from . import container  # decided once per process, so the tool list stays byte-stable for prompt caching

    if container.enabled():
        doc += (" Commands run inside an isolated Linux container: the project is mounted at /workspace and nothing "
                "else from the host is visible. There is no sudo; install project dependencies locally (npm install, "
                "a .venv, go mod, ...). Web servers must listen on 0.0.0.0 and the port in $PORT.")
    return doc


RUN_COMMAND = _tool(
    "run_command",
    _run_command_doc(),
    {"command": S, "timeout_sec": {**I, "description": "Default 600"}},
    ["command"],
)
ASK_USER = _tool(
    "ask_user",
    "Ask the human a question and wait for the answer. Only for decisions you genuinely cannot make "
    "yourself (credentials, ambiguous product choices). Do not ask for permission to proceed.",
    {"question": S, "options": {"type": "array", "items": S, "description": "Optional suggested answers"}},
    ["question"],
)

BUILDER_TOOLS = [LIST_FILES, READ_FILE, GREP, WRITE_FILE, EDIT_FILE, DELETE_FILE, RUN_COMMAND, ASK_USER]
TESTER_TOOLS = [LIST_FILES, READ_FILE, GREP, WRITE_FILE, EDIT_FILE, RUN_COMMAND]
PLANNER_TOOLS = [LIST_FILES, READ_FILE, GREP]  # read-only exploration
_SCHEMAS = {t["name"]: t["input_schema"] for t in BUILDER_TOOLS}


def validate(name: str, args: Any) -> str | None:
    """Eager input streaming means the API does not validate tool input - we do it here."""
    schema = _SCHEMAS.get(name)
    if schema is None:
        return f"Unknown tool: {name}"
    if not isinstance(args, dict):
        return "Tool input must be a JSON object."
    for key in schema["required"]:
        if key not in args:
            return f"Missing required field '{key}'."
    for key, val in args.items():
        spec = schema["properties"].get(key)
        if spec is None:
            return f"Unexpected field '{key}'."
        t = spec.get("type")
        if t == "string" and not isinstance(val, str):
            return f"Field '{key}' must be a string."
        if t == "integer" and not (isinstance(val, int) and not isinstance(val, bool)):
            return f"Field '{key}' must be an integer."
        if t == "array" and not (isinstance(val, list) and all(isinstance(x, str) for x in val)):
            return f"Field '{key}' must be an array of strings."
    return None


@dataclass
class ToolOutcome:
    content: str
    is_error: bool = False
    pending: dict[str, Any] | None = None  # set when a human must answer before we can continue


def result_block(tool_use_id: str, out: ToolOutcome) -> dict[str, Any]:
    block: dict[str, Any] = {"type": "tool_result", "tool_use_id": tool_use_id, "content": out.content or "(empty)"}
    if out.is_error:
        block["is_error"] = True
    return block


async def run_command(ws: Workspace, bus: EventBus, agent: str, command: str, timeout: int | None) -> ToolOutcome:
    bus.emit("command_start", agent, command=command)
    try:
        res = await ws.run(command, timeout=timeout, on_output=lambda t: bus.emit("command_output", agent, text=t))
    except CommandPolicyError as e:
        bus.emit("command_end", agent, command=command, exit_code=-1, duration=0, blocked=True)
        return ToolOutcome(str(e), is_error=True)
    bus.emit("command_end", agent, command=command, exit_code=res.exit_code, duration=round(res.duration, 1),
             timed_out=res.timed_out)
    return ToolOutcome(res.for_model(), is_error=res.exit_code != 0)


async def execute(ws: Workspace, bus: EventBus, agent: str, tool_use: dict[str, Any],
                  allowed: set[str] | None = None) -> ToolOutcome:
    name, args, tid = tool_use["name"], tool_use.get("input"), tool_use["id"]
    err = validate(name, args)
    if err:
        return ToolOutcome(f'{{"INVALID_INPUT": "{err}"}}', is_error=True)
    bus.emit("tool_call", agent, name=name, id=tid, input={k: v for k, v in args.items() if k not in ("content", "old_text", "new_text")})
    if allowed is not None and name not in allowed:
        return ToolOutcome(f"Tool {name} is not available to this agent.", is_error=True)
    try:
        if name == "list_files":
            return ToolOutcome(ws.tree(args.get("path", ".")))
        if name == "read_file":
            return ToolOutcome(ws.read(args["path"], args.get("start_line"), args.get("end_line")))
        if name == "grep":
            return ToolOutcome(ws.grep(args["pattern"], args.get("path", "."), args.get("glob")))
        if name in ("write_file", "edit_file", "delete_file"):
            checkpoint_for(bus.run_id).capture(ws, args["path"])
        if name == "write_file":
            existed, lines = ws.write(args["path"], args["content"])
            bus.emit("file_written", agent, path=args["path"], lines=lines, created=not existed)
            return ToolOutcome(f"{'Updated' if existed else 'Created'} {args['path']} ({lines} lines).")
        if name == "edit_file":
            line = ws.edit(args["path"], args["old_text"], args["new_text"])
            bus.emit("file_edited", agent, path=args["path"], line=line,
                     removed=args["old_text"].count("\n") + 1, added=args["new_text"].count("\n") + 1)
            return ToolOutcome(f"Edited {args['path']} at line {line}.")
        if name == "delete_file":
            ws.delete(args["path"])
            bus.emit("file_deleted", agent, path=args["path"])
            return ToolOutcome(f"Deleted {args['path']}.")
        if name == "run_command":
            cmd = args["command"]
            policy = classify_command(cmd)
            if policy == "deny":
                return ToolOutcome(f"Command blocked by safety policy: {cmd}", is_error=True)
            if policy == "confirm":
                return ToolOutcome("", pending={"kind": "confirm_command", "tool_use_id": tid, "command": cmd,
                                                "timeout": args.get("timeout_sec"), "agent": agent})
            return await run_command(ws, bus, agent, cmd, args.get("timeout_sec"))
        if name == "ask_user":
            return ToolOutcome("", pending={"kind": "question", "tool_use_id": tid, "question": args["question"],
                                            "options": args.get("options", []), "agent": agent})
        return ToolOutcome(f"Unknown tool {name}", is_error=True)
    except (FileNotFoundError, IsADirectoryError) as e:
        return ToolOutcome(f"Not found: {e}", is_error=True)
    except (PermissionError, ValueError, OSError) as e:
        return ToolOutcome(f"Error: {e}", is_error=True)
