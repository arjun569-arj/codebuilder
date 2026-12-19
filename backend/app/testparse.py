"""Extract failing test identifiers from test-runner output (language-agnostic, best effort).

Used for regression detection: failures present after the change but not in the pre-change
baseline are regressions; failures in both are pre-existing and not blamed on the agent.
"""

from __future__ import annotations

import re

from .sandbox import strip_ansi

PATTERNS = [
    re.compile(r"^FAILED\s+(\S+::\S+)", re.M),                          # pytest
    re.compile(r"^ERROR\s+(\S+::\S+)", re.M),                           # pytest errors
    re.compile(r"^\s*(?:✕|×|✗)\s+(.+?)(?:\s+\(\d+\s*m?s\))?$", re.M),    # jest / vitest
    re.compile(r"^\s*FAIL\s+(\S+\.(?:[jt]sx?|mjs|cjs))", re.M),         # jest/vitest file
    re.compile(r"^\s*--- FAIL:\s+(\S+)", re.M),                         # go test
    re.compile(r"^test\s+(\S+)\s+\.\.\.\s+FAILED", re.M),               # cargo test
    re.compile(r"^not ok\s+\d+\s+-\s+(.+)$", re.M),                     # TAP / node:test
    re.compile(r"^\[ERROR\]\s+(\S+\(\S+\))", re.M),                     # maven surefire (old)
    re.compile(r"^\[ERROR\]\s+(\S+\.\S+:\d+\s+\S+)", re.M),             # maven surefire
    re.compile(r"^\s*Failed\s+(\S+)\s+\[", re.M),                       # dotnet test
    re.compile(r"^\s*\d+\)\s+(.+?)\s*$(?=\n\s+(?:Failure|Error))", re.M),  # rspec / minitest
    re.compile(r"^(\S+)\s+>\s+(\S.*)\s+FAILED$", re.M),                 # gradle
    re.compile(r"^FAIL:\s+(\S+)\s+\(", re.M),                           # python unittest
    re.compile(r"^ERROR:\s+(\S+)\s+\(", re.M),                          # python unittest errors
]


def failing_tests(output: str) -> set[str]:
    text = strip_ansi(output)
    found: set[str] = set()
    for rx in PATTERNS:
        for m in rx.finditer(text):
            name = " > ".join(g for g in m.groups() if g).strip()
            if name and len(name) < 300 and not name.lower().startswith(("tests ", "test suites")):
                found.add(name)
    return found


def compare(baseline: dict | None, exit_code: int, output: str) -> dict:
    """Classify a failing test run against the baseline.

    Returns {regressions, preexisting, verdict} where verdict is:
      "regression"  - new failures introduced by the change
      "preexisting" - only failures that already existed before the change
      "unknown"     - suite failed before and after, but failures couldn't be identified
      "failed"      - no usable baseline (new project or baseline passed)
    """
    after = failing_tests(output)
    if exit_code == 0:
        return {"verdict": "passed", "regressions": [], "preexisting": [], "fixed": sorted(set((baseline or {}).get("failures", [])))}
    if not baseline or not baseline.get("ran") or baseline.get("passed"):
        return {"verdict": "failed", "regressions": sorted(after), "preexisting": []}
    before = set(baseline.get("failures", []))
    if before and not after:
        # Before: specific tests failed. Now: the suite fails but no test can be named - typically it no longer
        # even collects/compiles. That is worse than the baseline, never "no regressions".
        return {"verdict": "failed", "regressions": [], "preexisting": sorted(before)}
    if after and before:
        new = after - before
        return {"verdict": "regression" if new else "preexisting", "regressions": sorted(new),
                "preexisting": sorted(after & before), "fixed": sorted(before - after)}
    return {"verdict": "unknown", "regressions": sorted(after), "preexisting": sorted(before)}
