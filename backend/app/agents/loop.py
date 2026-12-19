"""Manual agentic loop shared by builder and tester.

A manual loop (not the SDK tool runner) because we need human-in-the-loop pauses: when a tool
needs the human (ask_user, risky command) the loop returns `pending`; the LangGraph human node
interrupts, and the loop later resumes from the stored, append-only message history.
"""

from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
from typing import Any

from ..config import SETTINGS, AgentProfile
from ..events import EventBus
from ..llm import add_usage, stream_turn
from ..sandbox import Workspace
from ..tools import ToolOutcome, execute, result_block, run_command


@dataclass
class LoopResult:
    messages: list[dict[str, Any]]
    status: str  # done | pending | turn_limit
    pending: dict[str, Any] | None = None
    usage: dict[str, Any] = field(default_factory=dict)
    final_text: str = ""


async def resolve_pending(ws: Workspace, bus: EventBus, pending: dict[str, Any], answer: Any) -> dict[str, Any]:
    """Turn the human's answer to the head of the pending queue into a tool_result."""
    item = pending["queue"][0]
    if item["kind"] == "question":
        text = answer.get("answer", "") if isinstance(answer, dict) else str(answer)
        bus.emit("human_answer", item["agent"], question=item["question"], answer=text)
        out = ToolOutcome(f"User answered: {text or '(no answer - use your best judgement)'}")
    else:  # confirm_command
        approved = bool(answer.get("approved")) if isinstance(answer, dict) else bool(answer)
        bus.emit("human_answer", item["agent"], command=item["command"], approved=approved)
        if approved:
            out = await run_command(ws, bus, item["agent"], item["command"], item.get("timeout"))
        else:
            out = ToolOutcome("The user declined to run this command. Find another way or skip it.", is_error=True)
    results = pending["results"] + [result_block(item["tool_use_id"], out)]
    queue = pending["queue"][1:]
    # Calls the model made after the one that needed the human run now, in the model's order.
    while queue and queue[0]["kind"] == "deferred":
        d = queue[0]
        done = await execute(ws, bus, d["agent"], d["tool_use"], set(d["allowed"]))
        if done.pending:
            queue = [done.pending] + queue[1:]
            break
        results.append(result_block(d["tool_use_id"], done))
        queue = queue[1:]
    return {"results": results, "queue": queue}


STOPPED = "Not executed: the run was stopped (or failed) before this tool call completed."


def _block(b: Any) -> dict[str, Any]:
    return b if isinstance(b, dict) else (b.model_dump() if hasattr(b, "model_dump") else dict(b))


def close_dangling(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """The API requires a tool_result for every tool_use. When a run was stopped (or crashed) while
    calls were waiting, answer them as not executed so follow-up runs stay valid."""
    if not messages or messages[-1]["role"] != "assistant" or isinstance(messages[-1]["content"], str):
        return messages
    ids = [_block(b)["id"] for b in messages[-1]["content"] if _block(b).get("type") == "tool_use"]
    if ids:
        messages.append({"role": "user", "content": [result_block(i, ToolOutcome(STOPPED, is_error=True)) for i in ids]})
    return messages


def append_user(messages: list[dict[str, Any]], msg: dict[str, Any]) -> None:
    """Append a user message, merging into a trailing user message (tool_results + new instructions)."""
    if messages and messages[-1]["role"] == "user" and msg["role"] == "user":
        as_blocks = lambda c: [{"type": "text", "text": c}] if isinstance(c, str) else list(c)
        messages[-1] = {"role": "user", "content": as_blocks(messages[-1]["content"]) + as_blocks(msg["content"])}
    else:
        messages.append(msg)


async def run_loop(
    *,
    agent: str,
    profile: AgentProfile,
    system: str,
    tools: list[dict[str, Any]],
    messages: list[dict[str, Any]],
    ws: Workspace,
    bus: EventBus,
    usage: dict[str, Any],
    pending: dict[str, Any] | None = None,
    output_format: dict[str, Any] | None = None,
    max_turns: int | None = None,
) -> LoopResult:
    allowed = {t["name"] for t in tools}
    messages = list(messages)
    if pending is not None:
        if pending["queue"]:
            return LoopResult(messages, "pending", pending, usage)
        messages.append({"role": "user", "content": pending["results"]})

    final_text = ""
    for _ in range(max_turns or SETTINGS.max_agent_turns):
        bus.emit("agent_turn", agent)
        turn = await stream_turn(agent=agent, profile=profile, system=system, messages=messages, bus=bus, tools=tools,
                                 output_format=output_format)
        usage = add_usage(usage, agent, turn.usage)
        messages.append({"role": "assistant", "content": turn.content})
        if turn.text:
            final_text = turn.text
            if not output_format:
                bus.emit("agent_message", agent, text=turn.text)

        if turn.stop_reason == "pause_turn":
            continue
        uses = turn.tool_uses
        if not uses:
            return LoopResult(messages, "done", None, usage, final_text)

        if turn.stop_reason == "max_tokens":
            # A truncated tool input can parse as a valid-looking partial object: never run it.
            msg = "Output was cut off at max_tokens before this call finished. Split the work into smaller files/edits and retry."
            messages.append({"role": "user", "content": [result_block(u["id"], ToolOutcome(msg, True)) for u in uses]})
            continue

        # Read-only / independent tools could run concurrently; run sequentially to keep file
        # writes and commands ordered, but return every result in ONE user message.
        results: list[dict[str, Any]] = []
        queue: list[dict[str, Any]] = []
        for u in uses:
            if queue:  # an earlier call waits for the human: don't run later calls out of order
                queue.append({"kind": "deferred", "tool_use": u, "tool_use_id": u["id"], "agent": agent,
                              "allowed": sorted(allowed)})
                continue
            out = await execute(ws, bus, agent, u, allowed)
            if out.pending:
                queue.append(out.pending)
            else:
                results.append(result_block(u["id"], out))
            await asyncio.sleep(0)
        if queue:
            return LoopResult(messages, "pending", {"results": results, "queue": queue}, usage, final_text)
        messages.append({"role": "user", "content": results})

    bus.emit("notice", agent, text=f"{agent} hit its turn limit for this phase.")
    return LoopResult(messages, "turn_limit", None, usage, final_text)
