"""Per-run event bus. Every agent action becomes an event the UI animates.

History is kept so a browser that reconnects (or opens the run later) replays everything.
"""

from __future__ import annotations

import asyncio
import time
from typing import Any

MAX_HISTORY = 5000


class EventBus:
    def __init__(self, run_id: str) -> None:
        self.run_id = run_id
        self.history: list[dict[str, Any]] = []
        self._subscribers: set[asyncio.Queue] = set()
        self._seq = 0

    def emit(self, type_: str, agent: str | None = None, **data: Any) -> None:
        self._seq += 1
        event = {"seq": self._seq, "type": type_, "agent": agent, "ts": time.time(), "data": data}
        # Streaming deltas are high-volume and only useful live; don't keep them in history.
        if type_ not in ("text_delta", "thinking_delta", "command_output"):
            self.history.append(event)
            if len(self.history) > MAX_HISTORY:
                del self.history[: len(self.history) - MAX_HISTORY]
        for q in list(self._subscribers):
            try:
                q.put_nowait(event)
            except asyncio.QueueFull:
                pass

    def subscribe(self) -> asyncio.Queue:
        q: asyncio.Queue = asyncio.Queue(maxsize=10000)
        self._subscribers.add(q)
        return q

    def unsubscribe(self, q: asyncio.Queue) -> None:
        self._subscribers.discard(q)


_BUSES: dict[str, EventBus] = {}


def bus_for(run_id: str) -> EventBus:
    if run_id not in _BUSES:
        _BUSES[run_id] = EventBus(run_id)
    return _BUSES[run_id]
