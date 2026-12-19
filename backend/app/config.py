"""Central configuration. Everything is overridable through environment variables."""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
WORKSPACES_DIR = Path(os.getenv("CODEFORGE_WORKSPACES", ROOT / "workspaces")).resolve()
WORKSPACES_DIR.mkdir(parents=True, exist_ok=True)


@dataclass(frozen=True)
class AgentProfile:
    """Model + effort per agent. Effort is the main token lever on current Claude models."""

    model: str
    effort: str
    max_tokens: int


@dataclass(frozen=True)
class Settings:
    planner: AgentProfile = field(
        default_factory=lambda: AgentProfile(
            model=os.getenv("CODEFORGE_PLANNER_MODEL", "claude-opus-5-5"),
            effort=os.getenv("CODEFORGE_PLANNER_EFFORT", "high"),
            max_tokens=32000,
        )
    )
    builder: AgentProfile = field(
        default_factory=lambda: AgentProfile(
            model=os.getenv("CODEFORGE_BUILDER_MODEL", "claude-opus-5-5"),
            effort=os.getenv("CODEFORGE_BUILDER_EFFORT", "medium"),
            max_tokens=64000,
        )
    )
    tester: AgentProfile = field(
        default_factory=lambda: AgentProfile(
            model=os.getenv("CODEFORGE_TESTER_MODEL", "claude-opus-5-5"),
            effort=os.getenv("CODEFORGE_TESTER_EFFORT", "medium"),
            max_tokens=64000,
        )
    )
    # IDE inline assistant (select code -> fix / refactor / explain). Low effort = fast, cheap edits.
    inline: AgentProfile = field(
        default_factory=lambda: AgentProfile(
            model=os.getenv("CODEFORGE_INLINE_MODEL", "claude-opus-5-5"),
            effort=os.getenv("CODEFORGE_INLINE_EFFORT", "low"),
            max_tokens=32000,
        )
    )
    # How many automatic build -> test -> fix cycles before asking the human.
    max_fix_attempts: int = int(os.getenv("CODEFORGE_MAX_FIX_ATTEMPTS", "3"))
    # Hard cap on model turns inside a single agent node (runaway protection).
    max_agent_turns: int = int(os.getenv("CODEFORGE_MAX_AGENT_TURNS", "60"))
    command_timeout: int = int(os.getenv("CODEFORGE_COMMAND_TIMEOUT", "600"))
    # Tool output sent back to the model is clipped to head+tail of this many chars.
    tool_output_chars: int = int(os.getenv("CODEFORGE_TOOL_OUTPUT_CHARS", "6000"))


SETTINGS = Settings()

# $ per 1M tokens: (input, output, cache_read, cache_write_5m)
PRICING: dict[str, tuple[float, float, float, float]] = {
    "claude-opus-5-5": (4.0, 20.0, 0.20, 5.0),
    "claude-sonnet-5-5": (2.0, 10.0, 0.10, 2.5),
    "claude-haiku-5-5": (0.10, 0.50, 0.01, 0.125),
    "claude-fable-5-2": (8.0, 40.0, 0.20, 10.0),
    "claude-opus-4-8": (5.0, 25.0, 0.50, 6.25),
    "claude-opus-5": (5.0, 25.0, 0.50, 6.25),
}
