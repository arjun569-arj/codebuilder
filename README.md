# CodeForge

You describe software in plain English. A LangGraph team of Claude agents plans it, asks you to approve the plan, writes the code in any language, compiles it, writes and runs tests, and fixes failures until everything passes. Web apps appear live in a preview panel while they are being built.

```
START → planner → plan review (you) ─revise→ planner
                       │ approve
                       ▼
                    builder ⇄ you (questions, risky commands)
                       ▼
                    tester  → setup → build → test → live preview
                       │ fail → builder (automatic, up to 3×)
                       │ still failing → you: retry with a hint, or stop
                       ▼ pass
                    finalize   (then "Iterate" sends follow-up changes)
```

## Working on an existing codebase (like Claude Code / Copilot)

Pick **Existing codebase**, paste the folder path (a git repo or any folder), and describe the change.

1. **Explore and plan.** The planner uses read-only tools (`grep`, `read_file`, `list_files`) to find the relevant code and the project's own test setup. It then plans the smallest change that fits. In git repos, files ignored by `.gitignore` are skipped.
2. **Baseline.** Before any edit, the regression suite runs once and records which tests already fail.
3. **Edit.** The builder makes focused edits that follow the project's existing conventions, and checks the build.
4. **Test.** The tester adds smoke and/or regression tests in the project's existing style. Then verification runs, with no model calls:
   - **Smoke:** a fast check that the critical path works.
   - **Regression:** the full suite, compared against the baseline. Only tests that *newly* fail count as regressions and go back to the builder; tests that were already failing are reported but not blamed on the change. If the suite breaks so badly that no test can be named (e.g. it no longer collects), that counts as a failure, never as "no regressions". If failures can't be matched to the baseline, the run finishes **with warnings** instead of claiming success.
   - Failing tests are identified from the output of pytest, unittest, jest/vitest, node:test/TAP, go test, cargo test, Maven/Gradle, dotnet and RSpec.
5. **Review.** The **Changes** tab shows a unified diff of every file the agents changed through their file tools (write / edit / delete). Changes a shell command makes (codegen, `sed -i`, package installs) don't appear there, so commit before a run if you need a full safety net. Commands that discard uncommitted work (`git reset --hard`, `git checkout -- .`, `git clean`, `git stash`, `find … -delete`) always ask you first. You can **Keep** or **Revert** each file, or all of them. Checkpoints are stored outside your repo, so this works with or without git.
6. **Iterate.** Use the chat box to ask for the next change. The agents re-plan, re-take the baseline, edit and re-test.

Test mode (Smoke / Regression / Both) is chosen when you start a task and again for each follow-up.

## Built-in IDE (Copilot-style)

Open any project in a full editor: click **Open in IDE** on the home screen (Existing codebase tab) or in a run's top bar. The URL `#ide:<project>` survives reloads.

- **Editor.** Monaco, the editor behind VS Code, with syntax highlighting for 80+ languages, tabs, unsaved markers, `⌘S` to save, minimap and sticky scroll. The file explorer can create, rename and delete files. Files that the agents or the terminal changed reload when you come back to the window.
- **Select code, then ask AI.** A small toolbar appears over any selection with **Edit with AI** (`⌘I`), **Fix** and **Explain** (`⇧⌘E`). Your instruction streams in, then the change is shown inline: removed lines in red, new lines in green. **Accept** (`⌘↵`) or **Discard** (`Esc`) it, and undo works too. With nothing selected, `⌘I` generates code at the cursor.
- **AI assistant panel.** Ask about the open file or the selection. Code blocks in answers can be inserted at the cursor. **Agent task** sends a bigger request to the plan → build → test agents on the same project.
- **Automatic environment setup.** The IDE detects every stack in the project and the folders one level down: Node (npm/pnpm/yarn/bun), Python (uv or venv+pip), Go, Rust, Maven, Gradle, .NET, Ruby, PHP, Dart, CMake, Make and static sites. On open, it installs dependencies for any stack that isn't ready, and it installs again when you save a manifest such as `package.json` or `requirements.txt`. A missing toolchain gets an install hint you can run in one click. Turn this off with the **auto-setup** checkbox.
- **Terminal and run buttons.** A real shell (PTY) opens in the project folder with `.venv/bin` and `node_modules/.bin` on `PATH`. **Run / Test / Build** send the detected commands to it.
- **Token use.** Inline edits run on `CODEFORGE_INLINE_MODEL` at `CODEFORGE_INLINE_EFFORT` (default `low`). They send the whole file only up to 600 lines, and a ±150-line window around the selection for longer files. The file block is prompt-cached, so follow-up edits to the same file are cheap. Tokens and cost appear in the status bar.

## Run it

Requirements: Python 3.11+ with [uv](https://docs.astral.sh/uv/), Node 20+, and the toolchains for the languages you want to build (the app detects them).

```bash
ant auth login          # or: export ANTHROPIC_API_KEY=...
./start.sh              # http://localhost:5173
```

If Claude Code warns that its own `/login` is expiring, run `/login` first. Otherwise Claude Code may switch to the `ant` sign-in on its own.

## How it saves tokens

| Lever | Where |
|---|---|
| Prompt caching: a frozen system prompt and tool list, with automatic caching of the growing conversation. The UI shows the cache-hit rate. | `backend/app/llm.py` |
| Effort is set per agent: the planner runs at `high`, the builder and tester at `medium`. | `backend/app/config.py` |
| After the tester writes the suite once, every re-verification is plain shell commands, with no model calls. | `backend/app/agents/tester.py` |
| Setup (`npm install`, …) re-runs only when dependency manifests change. | `verify()` |
| Only the failing stage's output goes back to the builder, cut down to its head and tail. | `fix_message()`, `sandbox.clip()` |
| `edit_file` changes part of a file instead of rewriting it. `read_file` takes line ranges. `list_files` is a repo map, not file contents. | `backend/app/tools.py` |
| Fixes and follow-ups continue the builder's existing (cached) conversation. Message history is only appended to, never rewritten. | `graph.py` |

## Safety

**Isolated containers (recommended).** When Docker, Colima, OrbStack or Podman is running, each project gets its own long-lived container. Every agent command, preview dev server, environment setup and IDE terminal runs inside it through `docker exec`.

- Only the project folder is mounted, at `/workspace`. The rest of your machine is invisible.
- No host environment variables are passed in, so no API keys, tokens or SSH agent.
- All Linux capabilities are dropped and `no-new-privileges` is set. Memory, CPU and process limits apply.
- Commands run as your uid:gid, so files keep normal ownership.
- Preview ports are published on `127.0.0.1` only.
- Cancelling a run or hitting a timeout kills the command's whole process tree inside the container.
- **Image choice:** `CODEFORGE_SANDBOX_IMAGE`, then the project's `.devcontainer` (image or Dockerfile), then an official image for the detected stack (e.g. `node:22-bookworm`, `golang:1.24-bookworm`, `python3.13 + uv`). Mixed-language projects use a multi-language devcontainer image.
- Package caches live in a shared `codeforge-cache` volume, so reinstalls are fast.
- For kernel-level isolation, install gVisor and set `CODEFORGE_SANDBOX_RUNTIME=runsc`. To also block internet access after dependencies are installed, set `CODEFORGE_SANDBOX_NETWORK=none`.

The sidebar and IDE show whether a project is isolated. With `CODEFORGE_SANDBOX=auto` (the default), CodeForge falls back to running on the host when no engine is reachable and says so. Use `CODEFORGE_SANDBOX=container` to refuse to run anything unless a container is available.

**Either mode.**
- **API access:** the backend answers only the CodeForge UI. Every request and websocket needs a per-launch secret token, which only the UI's own server-side proxy adds; browsers, websites, previews and code in containers never see it. Requests must also come from a local host name and from the UI's origin, which blocks other websites and DNS rebinding. Static previews are served from a separate origin, so generated code can't script the app.
- **Opened folders** are untrusted until you click **Trust folder & set up**. Until then their install scripts never run automatically.
- **Host mode:** commands get your environment minus anything that looks like a credential (tokens, keys, `AWS_*`, `GITHUB_*`, the SSH agent).
- **Command policy:** `sudo` and similar commands are refused. Risky commands (`rm -r`, `git push`, history-destroying git commands, `docker`, deploys, global installs, `curl | sh`, `kill`) pause for your approval. The policy is a pattern list meant to catch mistakes, not a security boundary: use container mode for that.

## Configuration (env vars)

`CODEFORGE_{PLANNER,BUILDER,TESTER,INLINE}_MODEL` (default `claude-opus-5-5`; inline effort defaults to `low`), `CODEFORGE_*_EFFORT`, `CODEFORGE_MAX_FIX_ATTEMPTS` (3), `CODEFORGE_MAX_AGENT_TURNS` (60), `CODEFORGE_COMMAND_TIMEOUT` (600 s), `CODEFORGE_TOOL_OUTPUT_CHARS` (6000), `CODEFORGE_WORKSPACES`.

Sandbox: `CODEFORGE_SANDBOX` (`auto` | `container` | `local`), `CODEFORGE_CONTAINER_CLI` (docker/podman), `CODEFORGE_SANDBOX_IMAGE`, `CODEFORGE_SANDBOX_NETWORK` (`bridge` | `none`), `CODEFORGE_SANDBOX_MEMORY` (4g), `CODEFORGE_SANDBOX_CPUS` (2), `CODEFORGE_SANDBOX_PIDS` (1024), `CODEFORGE_SANDBOX_RUNTIME` (e.g. `runsc`).

## Layout

```
backend/app/
  graph.py        LangGraph state machine, interrupts, fix loop
  llm.py          streamed Claude turn: caching, effort, refusal fallback, usage/cost
  agents/         planner (JSON-schema plan) · builder · tester (+ deterministic verify) · shared loop
  tools.py        builder/tester tools + input validation
  sandbox.py      workspace FS, command runner, safety policy, toolchain detection
  preview.py      static preview + dev-server preview on a free $PORT
  main.py         REST + WebSocket event stream
  container.py    per-project container sandbox (Docker/Podman): image choice, lifecycle, exec, process-tree kill
  ide.py          IDE API: file ops, env setup jobs, PTY terminal WebSocket, streaming inline AI (SSE)
  envsetup.py     per-language stack detection, setup commands, readiness tracking
  checkpoints.py  pre-change snapshots → diffs, per-file keep / revert
  testparse.py    failing-test extraction per framework (smoke / regression baseline compare)
frontend/src/
  App.tsx, components/   pipeline, activity feed, plan, files, terminal, tests, preview, HITL modal
  lib/useRun.ts          event-sourced run state (replays history on reconnect)
  ide/                   IdeView (lazy-loaded), Explorer, InlineAssist (selection AI + inline diff), AiChat, TerminalPanel (xterm)
```

## Roadmap

1. **Persistent checkpoints.** Swap `InMemorySaver` for the SQLite or Postgres checkpointer so runs survive a restart.
2. **Parallel builders.** Split plan steps into independent modules and give each to its own builder in a LangGraph `Send` fan-out.
3. **Browser end-to-end tests.** Have the tester drive the live preview with Playwright and pass screenshots to a vision check.
4. **Git integration.** Commit after each green verification, and offer a diff review before you approve.
