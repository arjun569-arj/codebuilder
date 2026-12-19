"""LangGraph orchestration.

    START -> planner -> plan_review (human) --revise--> planner
                             | approve
                             v
                          builder <-> human (questions / risky commands)
                             |
                             v
                          tester  <-> human
                             | fail (auto, up to N times) -> builder
                             | fail (N reached) -> escalate (human) -> builder | finalize
                             v pass
                          finalize -> END

Follow-up change requests re-enter at START on the same thread: the planner sees the previous plan
and existing files, and the builder continues its cached conversation instead of starting over.
"""

from __future__ import annotations

import json
from typing import Any, TypedDict

from langgraph.checkpoint.memory import InMemorySaver
from langgraph.graph import END, START, StateGraph
from langgraph.types import interrupt

from .agents import builder as builder_agent
from .agents import planner as planner_agent
from .agents import tester as tester_agent
from .agents.loop import append_user, close_dangling, resolve_pending, run_loop
from .checkpoints import checkpoint_for
from .config import SETTINGS
from .events import bus_for
from .preview import PREVIEWS
from .sandbox import Workspace
from .tools import BUILDER_TOOLS, TESTER_TOOLS


class State(TypedDict, total=False):
    run_id: str
    project_id: str
    request: str
    iteration: int
    plan: dict[str, Any]
    plan_feedback: str
    plan_action: str
    answers: dict[str, str]
    builder_messages: list[dict[str, Any]]
    builder_inbox: list[dict[str, Any]]
    tester_messages: list[dict[str, Any]]
    tester_inbox: list[dict[str, Any]]
    tests_written: bool
    pending: dict[str, Any] | None
    human_answer: Any
    report: dict[str, Any]
    fix_attempts: int
    setup_hash: str
    escalate_action: str
    test_mode: str
    baseline: dict[str, Any] | None
    summary: str
    usage: dict[str, Any]


def _ctx(state: State):
    bus = bus_for(state["run_id"])
    return Workspace(state["project_id"]), bus


def _phase(bus, phase: str, **extra) -> None:
    bus.emit("phase", phase, **extra)


# ---------------------------------------------------------------- planner
async def planner_node(state: State) -> dict:
    ws, bus = _ctx(state)
    _phase(bus, "planner")
    plan, usage = await planner_agent.plan(
        request=state["request"], ws=ws, bus=bus, usage=state.get("usage", {}),
        feedback=state.get("plan_feedback", ""), answers=state.get("answers"), previous=state.get("plan"),
        test_mode=state.get("test_mode", "both"),
    )
    bus.emit("plan", "planner", plan=plan)
    if plan.get("preview", {}).get("kind") == "static":
        PREVIEWS.static(ws, plan["preview"].get("entry") or "index.html", bus)
    return {"plan": plan, "usage": usage, "plan_feedback": ""}


async def plan_review_node(state: State) -> dict:
    ws, bus = _ctx(state)
    _phase(bus, "review")
    decision = interrupt({"kind": "plan_review", "plan": state["plan"]})
    action = decision.get("action", "approve")
    answers = {**state.get("answers", {}), **{k: v for k, v in (decision.get("answers") or {}).items() if v}}
    out: dict[str, Any] = {"plan_action": action, "answers": answers, "plan_feedback": decision.get("feedback", "")}
    if decision.get("test_mode") in ("smoke", "regression", "both"):
        out["test_mode"] = decision["test_mode"]
    bus.emit("human_answer", "review", action=action, feedback=out["plan_feedback"], answers=answers)
    if action == "approve" and state.get("builder_messages"):
        # Iteration on an existing project: hand the updated plan to the builder's existing conversation.
        msg = {"role": "user", "content": (
            f"New change request from the user:\n{state['request']}\n\n<updated_plan>\n{json.dumps(state['plan'], indent=1)}\n</updated_plan>\n"
            + ("<user_decisions>\n" + "\n".join(f"- {k}: {v}" for k, v in answers.items()) + "\n</user_decisions>\n" if answers else "")
            + "Implement the changes, run the build, then summarise."
        )}
        out["builder_inbox"] = [msg]
        out["tests_written"] = False
        out["fix_attempts"] = 0
        if state.get("tester_messages"):
            out["tester_inbox"] = [{"role": "user", "content": (
                f"The project changed for this request:\n{state['request']}\nUpdated test_plan:\n"
                f"{json.dumps(state['plan'].get('test_plan', []), indent=1)}\nTesting mode: {decision.get('test_mode') or state.get('test_mode', 'both')}. "
                "Add/adjust the smoke and regression tests for this change and run them."
            )}]
    return out


def _needs_baseline(state: State) -> bool:
    plan = state["plan"]
    return (state.get("test_mode", "both") in ("regression", "both") and plan.get("mode") == "change"
            and bool(plan.get("commands", {}).get("test")))


def route_after_review(state: State) -> str:
    if state.get("plan_action") == "revise":
        return "planner"
    return "baseline" if _needs_baseline(state) else "builder"


# ---------------------------------------------------------------- baseline (regression reference, no tokens)
async def baseline_node(state: State) -> dict:
    ws, bus = _ctx(state)
    _phase(bus, "baseline")
    base, setup_hash = await tester_agent.baseline(ws, bus, state["plan"], state.get("setup_hash", ""))
    return {"baseline": base, "setup_hash": setup_hash}


# ---------------------------------------------------------------- shared agent driver
async def _drive(state: State, owner: str, system: str, tools, profile, initial: dict, msgs_key: str, inbox_key: str) -> dict:
    ws, bus = _ctx(state)
    pending = state.get("pending")
    if pending and pending.get("owner") == owner and "human_answer" in state and state["human_answer"] is not None:
        resolved = await resolve_pending(ws, bus, pending, state["human_answer"])
        pending = {**resolved, "owner": owner}
    elif pending and pending.get("owner") != owner:
        pending = None

    messages = list(state.get(msgs_key) or [])
    if not messages:
        messages = [initial]
    if pending is None:
        close_dangling(messages)  # calls abandoned by Stop / a crash get a "not executed" result
    for m in state.get(inbox_key) or []:
        append_user(messages, m)

    res = await run_loop(agent=owner, profile=profile, system=system, tools=tools, messages=messages, ws=ws,
                         bus=bus, usage=state.get("usage", {}), pending=pending)
    out = {msgs_key: res.messages, inbox_key: [], "usage": res.usage, "human_answer": None,
           "pending": {**res.pending, "owner": owner} if res.status == "pending" else None}
    if res.status != "pending" and res.final_text:
        out["summary"] = res.final_text
    return out


# ---------------------------------------------------------------- builder
async def builder_node(state: State) -> dict:
    ws, bus = _ctx(state)
    _phase(bus, "builder", attempt=state.get("fix_attempts", 0))
    initial = builder_agent.initial_message(state["plan"], state.get("answers"), state["request"])
    return await _drive(state, "builder", builder_agent.SYSTEM, BUILDER_TOOLS, SETTINGS.builder, initial,
                        "builder_messages", "builder_inbox")


def route_after_agent(state: State) -> str:
    return "human" if state.get("pending") else "next"


# ---------------------------------------------------------------- human-in-the-loop for tool calls
async def human_node(state: State) -> dict:
    ws, bus = _ctx(state)
    item = state["pending"]["queue"][0]
    _phase(bus, "human", waiting_for=item["kind"])
    answer = interrupt({**item, "kind": item["kind"]})
    return {"human_answer": answer}


def route_after_human(state: State) -> str:
    return state["pending"]["owner"]


# ---------------------------------------------------------------- tester
async def tester_node(state: State) -> dict:
    ws, bus = _ctx(state)
    _phase(bus, "tester", attempt=state.get("fix_attempts", 0))
    out: dict[str, Any] = {}
    if not state.get("tests_written"):
        initial = tester_agent.initial_message(state["plan"], ws.tree(max_entries=300), state.get("test_mode", "both"),
                                               state["request"])
        out = await _drive(state, "tester", tester_agent.SYSTEM, TESTER_TOOLS, SETTINGS.tester, initial,
                           "tester_messages", "tester_inbox")
        out.pop("summary", None)
        if out.get("pending"):
            return out
        out["tests_written"] = True

    report, new_hash = await tester_agent.verify(ws, bus, state["plan"], state.get("setup_hash", ""),
                                                 state.get("test_mode", "both"), state.get("baseline"))
    bus.emit("test_report", "tester", passed=report["passed"],
             stages=[{k: s[k] for k in ("name", "command", "ok", "exit_code", "duration", "note", "regressions")} for s in report["stages"]])
    out.update({"report": report, "setup_hash": new_hash})
    if not report["passed"]:
        attempts = state.get("fix_attempts", 0)
        if attempts < SETTINGS.max_fix_attempts:
            out["fix_attempts"] = attempts + 1
            out["builder_inbox"] = [builder_agent.fix_message(report, attempts + 1)]
    return out


def route_after_tester(state: State) -> str:
    if state.get("pending"):
        return "human"
    if state["report"]["passed"]:
        return "finalize"
    return "builder" if state.get("builder_inbox") else "escalate"


# ---------------------------------------------------------------- escalation
async def escalate_node(state: State) -> dict:
    ws, bus = _ctx(state)
    _phase(bus, "escalate")
    report = state["report"]
    failed = [{"name": s["name"], "command": s["command"], "output": s["output"][-2500:]} for s in report["stages"] if not s["ok"]]
    decision = interrupt({"kind": "escalate", "attempts": state.get("fix_attempts", 0), "failed": failed})
    action = decision.get("action", "stop")
    bus.emit("human_answer", "escalate", action=action, hint=decision.get("hint", ""))
    if action == "retry":
        return {"escalate_action": "retry", "fix_attempts": 0,
                "builder_inbox": [builder_agent.fix_message(report, 1, decision.get("hint", ""))]}
    return {"escalate_action": "stop"}


def route_after_escalate(state: State) -> str:
    return "builder" if state.get("escalate_action") == "retry" else "finalize"


# ---------------------------------------------------------------- finalize
async def finalize_node(state: State) -> dict:
    ws, bus = _ctx(state)
    pv = PREVIEWS.get(state["project_id"])
    report = state.get("report") or {}
    _phase(bus, "done")
    changes = checkpoint_for(state["run_id"]).changes(ws, with_diff=False)
    bus.emit("done", None, passed=report.get("passed", False), summary=state.get("summary", ""), changes=len(changes),
             preview=pv.url if pv else None, usage=state.get("usage", {}), run=state["plan"].get("commands", {}).get("run", ""))
    return {"iteration": state.get("iteration", 0) + 1}


def build_graph():
    g = StateGraph(State)
    g.add_node("planner", planner_node)
    g.add_node("plan_review", plan_review_node)
    g.add_node("builder", builder_node)
    g.add_node("human", human_node)
    g.add_node("tester", tester_node)
    g.add_node("escalate", escalate_node)
    g.add_node("finalize", finalize_node)

    g.add_edge(START, "planner")
    g.add_edge("planner", "plan_review")
    g.add_node("baseline", baseline_node)
    g.add_conditional_edges("plan_review", route_after_review, {"planner": "planner", "baseline": "baseline", "builder": "builder"})
    g.add_edge("baseline", "builder")
    g.add_conditional_edges("builder", route_after_agent, {"human": "human", "next": "tester"})
    g.add_conditional_edges("human", route_after_human, {"builder": "builder", "tester": "tester"})
    g.add_conditional_edges("tester", route_after_tester,
                            {"human": "human", "finalize": "finalize", "builder": "builder", "escalate": "escalate"})
    g.add_conditional_edges("escalate", route_after_escalate, {"builder": "builder", "finalize": "finalize"})
    g.add_edge("finalize", END)
    return g.compile(checkpointer=InMemorySaver())


GRAPH = build_graph()
