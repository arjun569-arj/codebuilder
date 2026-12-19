"""One streamed Claude turn, with the token-saving defaults applied in one place.

Token / cost levers used here:
  * prompt caching: frozen system prompt + fixed tool list are cached; the top-level
    cache_control also caches the growing conversation, so every agent loop turn only pays
    full price for the newest messages.
  * per-agent effort (planner high, builder/tester medium) instead of max everywhere.
  * append-only history (never rewritten) so caches and preserved thinking stay valid.
  * server-side refusal fallback so a false-positive decline doesn't kill a long run.
"""

from __future__ import annotations

import asyncio

from dataclasses import dataclass, field
from typing import Any

import anthropic

from .config import PRICING, AgentProfile
from .events import EventBus

_client: anthropic.AsyncAnthropic | None = None


def client() -> anthropic.AsyncAnthropic:
    global _client
    if _client is None:
        _client = anthropic.AsyncAnthropic(max_retries=4)
    return _client


class AgentRefusal(Exception):
    pass


@dataclass
class Turn:
    content: list[dict[str, Any]]
    stop_reason: str | None
    usage: dict[str, float] = field(default_factory=dict)

    @property
    def text(self) -> str:
        return "\n".join(b.get("text", "") for b in self.content if b.get("type") == "text").strip()

    @property
    def tool_uses(self) -> list[dict[str, Any]]:
        return [b for b in self.content if b.get("type") == "tool_use"]


def cost_of(model: str, u: dict[str, float]) -> float:
    pin, pout, pread, pwrite = PRICING.get(model, PRICING["claude-opus-5-5"])
    return (u["input"] * pin + u["output"] * pout + u["cache_read"] * pread + u["cache_write"] * pwrite) / 1e6


def _echo_safe(content: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """After a mid-output server-side fallback, blocks before the last `fallback` block that the
    fallback model must not see (thinking / tool_use / unpaired server tool use) are omitted
    when echoing; the fallback block itself stays exactly where it was."""
    idx = max((i for i, b in enumerate(content) if b.get("type") == "fallback"), default=-1)
    if idx < 0:
        return content
    result_ids = {b.get("tool_use_id") for b in content[:idx] if b.get("type", "").endswith("_tool_result")}
    keep = []
    for i, b in enumerate(content):
        t = b.get("type")
        if i < idx and (
            t in ("thinking", "redacted_thinking", "tool_use")
            or (t == "server_tool_use" and b.get("id") not in result_ids)
        ):
            continue
        keep.append(b)
    return keep


RETRYABLE_STATUS = {408, 409, 429, 500, 502, 503, 504, 529}


async def stream_turn(
    *,
    agent: str,
    profile: AgentProfile,
    system: str,
    messages: list[dict[str, Any]],
    bus: EventBus,
    tools: list[dict[str, Any]] | None = None,
    output_format: dict[str, Any] | None = None,
) -> Turn:
    output_config: dict[str, Any] = {"effort": profile.effort}
    if output_format:
        output_config["format"] = output_format
    kwargs: dict[str, Any] = dict(
        model=profile.model,
        max_tokens=profile.max_tokens,
        system=[{"type": "text", "text": system, "cache_control": {"type": "ephemeral"}}],
        messages=messages,
        thinking={"type": "adaptive", "display": "summarized"},
        output_config=output_config,
        cache_control={"type": "ephemeral"},
        betas=["server-side-fallback-2026-07-01"],
        fallbacks="default",
    )
    if tools:
        kwargs["tools"] = tools

    last_err: Exception | None = None
    for attempt in range(5):
        try:
            async with client().beta.messages.stream(**kwargs) as stream:
                async for event in stream:
                    et = event.type
                    if et == "content_block_start":
                        cb = event.content_block
                        if cb.type == "tool_use":
                            bus.emit("tool_start", agent, name=cb.name, id=cb.id)
                        elif cb.type == "fallback":
                            bus.emit("notice", agent, text="Request rerouted to the fallback model.")
                    elif et == "content_block_delta":
                        d = event.delta
                        if d.type == "text_delta" and not output_format:
                            bus.emit("text_delta", agent, text=d.text)
                        elif d.type == "thinking_delta" and d.thinking:
                            bus.emit("thinking_delta", agent, text=d.thinking)
                    elif et == "content_block_stop":
                        bus.emit("block_end", agent)
                final = await stream.get_final_message()
            break
        except ValueError as e:  # tool input JSON the SDK could not parse at all: re-issue
            last_err = e
            bus.emit("notice", agent, text="Malformed tool input in stream; retrying the turn.")
        except (anthropic.APIConnectionError, anthropic.APIStatusError) as e:
            # The SDK retries connection setup; errors in the middle of a stream (overloaded, 5xx, dropped
            # connection) surface here. Retry the turn rather than failing the whole run.
            status = getattr(e, "status_code", None)
            if isinstance(e, anthropic.APIStatusError) and status not in RETRYABLE_STATUS:
                raise
            if attempt == 4:
                raise
            last_err = e
            delay = min(30, 2 ** (attempt + 1))
            bus.emit("notice", agent, text=f"Claude API {'overloaded' if status == 529 else 'connection problem'}"
                                           f" ({status or 'network'}); retrying in {delay}s.")
            await asyncio.sleep(delay)
    else:
        raise RuntimeError(f"{agent}: stream failed repeatedly: {last_err}")

    if final.stop_reason == "refusal":
        details = getattr(final, "stop_details", None)
        cat = getattr(details, "category", None) if details else None
        raise AgentRefusal(f"{agent} request was declined by the model (category: {cat}).")

    u = final.usage
    usage = {
        "input": float(u.input_tokens or 0),
        "output": float(u.output_tokens or 0),
        "cache_read": float(getattr(u, "cache_read_input_tokens", 0) or 0),
        "cache_write": float(getattr(u, "cache_creation_input_tokens", 0) or 0),
    }
    usage["cost"] = cost_of(profile.model, usage)
    bus.emit("usage", agent, model=final.model, **usage)

    content = [b.model_dump(mode="json", exclude_none=True) for b in final.content]
    return Turn(_echo_safe(content), final.stop_reason, usage)


def add_usage(total: dict[str, dict[str, float]] | None, agent: str, u: dict[str, float]) -> dict:
    total = {k: dict(v) for k, v in (total or {}).items()}
    cur = total.setdefault(agent, {"input": 0, "output": 0, "cache_read": 0, "cache_write": 0, "cost": 0, "calls": 0})
    for k in ("input", "output", "cache_read", "cache_write", "cost"):
        cur[k] += u.get(k, 0)
    cur["calls"] += 1
    return total


async def stream_text(*, profile: AgentProfile, system: str, content: list[dict[str, Any]]):
    """Stream plain text for the IDE's inline assistant. Yields ("delta", str) then ("done", usage).

    The file context block carries its own cache_control, so repeated edits/questions on the same
    file reuse the cached prefix and only pay for the new instruction.
    """
    async with client().beta.messages.stream(
        model=profile.model,
        max_tokens=profile.max_tokens,
        system=[{"type": "text", "text": system, "cache_control": {"type": "ephemeral"}}],
        messages=[{"role": "user", "content": content}],
        thinking={"type": "adaptive"},
        output_config={"effort": profile.effort},
        betas=["server-side-fallback-2026-07-01"],
        fallbacks="default",
    ) as stream:
        async for event in stream:
            if event.type == "content_block_delta" and event.delta.type == "text_delta":
                yield "delta", event.delta.text
        final = await stream.get_final_message()
    if final.stop_reason == "refusal":
        raise AgentRefusal("The request was declined by the model.")
    u = final.usage
    usage = {"input": float(u.input_tokens or 0), "output": float(u.output_tokens or 0),
             "cache_read": float(getattr(u, "cache_read_input_tokens", 0) or 0),
             "cache_write": float(getattr(u, "cache_creation_input_tokens", 0) or 0)}
    usage["cost"] = cost_of(profile.model, usage)
    yield "done", {**usage, "stop_reason": final.stop_reason}
