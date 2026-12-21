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

1. **Explore and plan.** The planner starts from a full code-intelligence analysis of the codebase (see below), not a raw file list. It then uses read-only tools (`repo_map`, `outline`, `find_symbol`, `dependencies`, `grep`, `read_file`) to locate the relevant code and the project's own test setup, and plans the smallest change that fits. Files ignored by `.gitignore` are skipped, with or without git installed.
2. **Baseline.** Before any edit, the regression suite runs once and records which tests already fail.
3. **Edit.** The builder makes focused edits that follow the project's existing conventions, and checks the build.
4. **Test.** The tester adds smoke and/or regression tests in the project's existing style. Then verification runs, with no model calls:
   - **Smoke:** a fast check that the critical path works.
   - **Regression:** the full suite, compared against the baseline. Only tests that *newly* fail count as regressions and go back to the builder; tests that were already failing are reported but not blamed on the change. If the suite breaks so badly that no test can be named (e.g. it no longer collects), that counts as a failure, never as "no regressions". If failures can't be matched to the baseline, the run finishes **with warnings** instead of claiming success.
   - Failing tests are identified from the output of pytest, unittest, jest/vitest, node:test/TAP, go test, cargo test, Maven/Gradle, dotnet and RSpec.
   - **Coverage check:** once the tests pass, the suite runs again with line coverage measured (`backend/app/coverage.py`). On an existing codebase only the source files the change touched count; on a new project, every source file counts, and files no test loads at all are listed. Below the target, the tester is sent back with the exact uncovered line ranges per file to add tests for them, for up to `CODEFORGE_COVERAGE_ROUNDS` (2) extra rounds. Then the result is shown in the test report either way (a gap is reported, never hidden). The tester can also measure coverage itself with its `check_coverage` tool. The coverage command is derived from the test command (pytest/unittest via coverage.py, uv/poetry/pipenv/pdm/hatch, go test, vitest, jest, npm/pnpm/yarn test, node --test via c8, dotnet test, phpunit). For other stacks, the tester records the command that writes a report into `.codeforge/coverage/`. Reports read: coverage.py JSON, Istanbul JSON, LCOV, Cobertura, JaCoCo, Clover and Go cover profiles. Settings: `CODEFORGE_COVERAGE_TARGET` (90 %), `CODEFORGE_COVERAGE_ROUNDS` (2), `CODEFORGE_COVERAGE=0` (off).
5. **Review.** The **Changes** tab shows a unified diff of every file the agents changed through their file tools (write / edit / delete). Changes a shell command makes (codegen, `sed -i`, package installs) don't appear there, so commit before a run if you need a full safety net. Commands that discard uncommitted work (`git reset --hard`, `git checkout -- .`, `git clean`, `git stash`, `find … -delete`) always ask you first. You can **Keep** or **Revert** each file, or all of them. Checkpoints are stored outside your repo, so this works with or without git.
6. **Iterate.** Use the chat box to ask for the next change. The agents re-plan, re-take the baseline, edit and re-test.

Test mode (Smoke / Regression / Both) is chosen when you start a task and again for each follow-up.

### Code intelligence (not in this snapshot)

> **Note:** an earlier version of this README described a `backend/app/codeintel/` package (tree-sitter parsing,
> repo maps, impact analysis). That package is not part of this repository, and no agent tool depends on it.
> The description below is kept as a design reference and is not implemented here.

Planned design (not implemented):

- **Syntax-aware parsing.** Every file is parsed with [tree-sitter](https://tree-sitter.github.io/) (over 400 grammars via `tree-sitter-language-pack`) to extract classes, functions, methods, types and their signatures, docstrings, nesting and line ranges, plus every identifier referenced. Languages without a grammar fall back to a regex parser, so nothing is skipped.
- **Resolved import graph.** Import statements are resolved to actual project files. This covers Python (including relative imports), JS/TS (tsconfig `paths` aliases, index files, workspaces), Go modules, Java/Kotlin/Scala packages, C#/.NET namespaces, Rust `mod`/`crate`, C/C++ includes, PHP, Ruby and Dart. Standard-library and third-party imports are separated out.
- **Manifests and frameworks.** The analysis reads package.json, pyproject, requirements, Pipfile, go.mod, Cargo.toml, pom.xml, Gradle, .csproj, Gemfile, composer.json, pubspec, mix.exs, Package.swift, CMake, sbt and others, then detects frameworks (FastAPI, Django, React, Next.js, Spring Boot, ASP.NET, Rails and more), entry points, tests and CI/deploy files.
- **Ranking.** A symbol-reference graph is combined with the import graph and ranked with PageRank (personalized to the task when there is one). This picks the most central code and the code most relevant to a request.
- **Agent tools:**
  - `repo_overview`: a whole-codebase briefing.
  - `repo_map(focus)`: the files most relevant to a topic, with signatures.
  - `outline(path)`: the structure of a file or folder, without bodies.
  - `find_symbol(name)`: definitions and call sites.
  - `dependencies(path)`: what imports a file, transitive impact, and the tests that cover it.

  The planner, builder and tester each get a briefing on their first turn.
- **Speed.** The index is cached per project and refreshed incrementally: only changed files are re-parsed, and the agents' own edits are picked up immediately. Indexing about 100 files takes about 1 s cold; refreshes take milliseconds.
- **API.** `GET /api/projects/{id}/analysis` returns the structure as JSON. Add `?format=overview` for the overview, or `?format=map&focus=...` for a focused map.

Grammars are downloaded once on first use and cached. The Docker image ships about 50 common grammars, so it works offline. Settings: `TREE_SITTER_LANGUAGE_PACK_CACHE_DIR` (cache folder), `CODEFORGE_GRAMMAR_DOWNLOAD=0` (never download), and `CODEFORGE_INDEX_MAX_FILES` (20000).

## Built-in IDE (Copilot-style)

Open any project in a full editor: click **Open in IDE** on the home screen (Existing codebase tab) or in a run's top bar. The URL `#ide:<project>` survives reloads.

- **Editor.** Monaco, the editor behind VS Code, with syntax highlighting for 80+ languages, tabs, unsaved markers, `⌘S` to save, minimap and sticky scroll. The file explorer can create, rename and delete files. Files that the agents or the terminal changed reload when you come back to the window. Files are read and written as UTF-8, keeping their BOM and line endings (LF or CRLF).
- **IntelliSense while typing.** Suggestions open as you type and on trigger characters (`.`, `(` …); `Ctrl+Space` opens them on demand. For JS/TS, the language service loads the whole project and the `.d.ts` types of the packages in `node_modules`, so completions, hovers, parameter hints, rename and **Go to Definition** (`F12` / Ctrl+click) work across files. Python, Go, Java, Kotlin, C#, C/C++, Rust, PHP, Ruby, SQL, shell, PowerShell, Scala and Swift get keyword, built-in and snippet completions, plus words from all open files.
- **AI code completion (ghost text).** Gray inline suggestions appear as you type in any language; `Tab` accepts, `Esc` dismisses, and `⌥\` asks for one at the cursor. Requests are debounced, cancelled when you keep typing, and cached. They send about 120 lines before the cursor and 40 after, and run on `CODEFORGE_COMPLETE_MODEL` (default: the inline model) at `CODEFORGE_COMPLETE_EFFORT` (`low`) with `CODEFORGE_COMPLETE_MAX_TOKENS` (1024). You can turn it off with the **AI** item in the status bar, in Settings, or for everyone with `CODEFORGE_AI_COMPLETIONS=0`.
- **VS Code-style workbench.**
  - **Command palette** (`⌘⇧P` / `F1`): IDE commands and every editor action (format, rename, refactor, fold, change case, multi-cursor).
  - **Quick open** (`⌘P`): fuzzy file search. In the same box, `:` goes to a line and `@` jumps to a symbol.
  - **Find and replace in files** (`⌘⇧F`): match case, whole word, regex with `$1` groups, include/exclude globs.
  - **Problems panel** (`⌘⇧M`), plus problem counts in the status bar.
  - **Split editor** (`⌘\`) and **Compare with Saved** (diff).
  - **Tabs:** context menu and middle-click to close. Reopen a closed tab with `⌥⇧T`.
  - **Navigation:** breadcrumbs.
  - **Status bar:** line/column (go to line), indentation, end-of-line style and language mode, each with a picker.
  - **Shortcuts:** toggle the side bar (`⌘B`), panel (`⌘J`) and terminal (``⌘` ``). Save all with `⌘⌥S`.
  - **Browser-reserved keys:** where the browser keeps the VS Code shortcut, the IDE uses another one: `⌥W` closes a tab, `⌥N` creates a new file, `⌘⌥←/→` switches tabs.
- **Settings** (`⌘,`, saved in the browser):
  - Appearance: theme, font size (`⌘=` / `⌘-` / `⌘0`), word wrap (`⌥Z`), line numbers, whitespace, cursor style, minimap, sticky scroll, bracket colors.
  - Indentation: tab size, spaces, indentation detection.
  - Saving: auto save (after a delay or on focus change), format on save/paste, trim trailing whitespace, final newline.
  - Suggestions: while-typing suggestions, AI completions, TypeScript type checking, inlay hints.
- **Select code, then ask AI.** A small toolbar appears over any selection with **Edit with AI** (`⌘I`), **Fix** and **Explain** (`⇧⌘E`). Your instruction streams in, then the change is shown inline: removed lines in red, new lines in green. **Accept** (`⌘↵`) or **Discard** (`Esc`) it, and undo works too. With nothing selected, `⌘I` generates code at the cursor.
- **AI assistant panel.** Ask about the open file or the selection. Code blocks in answers can be inserted at the cursor. **Agent task** sends a bigger request to the plan → build → test agents on the same project.
- **Automatic environment setup.** The IDE detects every stack in the project and the folders one level down: Node (npm/pnpm/yarn/bun), Python (uv or venv+pip), Go, Rust, Maven, Gradle, .NET, Ruby, PHP, Dart, CMake, Make and static sites. On open, it installs dependencies for any stack that isn't ready, and it installs again when you save a manifest such as `package.json` or `requirements.txt`. A missing toolchain gets an install hint you can run in one click. Turn this off with the **auto-setup** checkbox.
- **Terminal and run buttons.** A real shell (PTY) opens in the project folder with `.venv/bin` and `node_modules/.bin` on `PATH`. **Run / Test / Build** send the detected commands to it.
- **Token use.** Inline edits run on `CODEFORGE_INLINE_MODEL` at `CODEFORGE_INLINE_EFFORT` (default `low`). They send the whole file only up to 600 lines, and a ±150-line window around the selection for longer files. The file block is prompt-cached, so follow-up edits to the same file are cheap. Tokens and cost appear in the status bar.

## Run it

Put your Claude settings in `backend/.env` (`ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL`, and `ANTHROPIC_BASE_URL` for Microsoft Foundry), or run `ant auth login` for the Claude API.

### On your machine

Requirements: [uv](https://docs.astral.sh/uv/) and Node 20+. On Windows also [Docker Desktop](https://www.docker.com/products/docker-desktop/), running: project commands, previews and the terminal run in per-project Linux containers. (Git for Windows also works for running them locally with Git Bash.) On macOS/Linux Docker is optional; without it, commands run on the host.

```powershell
# Windows (PowerShell)
powershell -ExecutionPolicy Bypass -File .\start.ps1      # http://localhost:5173
```

```bash
# macOS / Linux
./start.sh                                                 # http://localhost:5173
```

### On a server (isolated from its users)

```bash
cd deploy
cp .env.example .env     # set CODEFORGE_TOKEN, POSTGRES_PASSWORD, ANTHROPIC_API_KEY, CODEFORGE_PREVIEW_HOST
docker compose up -d --build
```

Open `http://<server>:8000` and sign in with `CODEFORGE_TOKEN`. Put HTTPS in front, for example a reverse proxy, before exposing the server beyond a trusted network. The cookie is marked `Secure` automatically behind HTTPS.

[deploy/docker-compose.yml](deploy/docker-compose.yml) starts three containers:

| Container | Role | Isolation |
|---|---|---|
| `codeforge` | UI and API | Runs **no user code**. No Docker socket, read-only file system, all capabilities dropped, `no-new-privileges`. |
| `sandbox-engine` | A Docker engine used only for project sandboxes | Its firewall ([firewall.sh](deploy/sandbox-engine/firewall.sh)) is installed before the engine starts. Sandboxes can reach the internet (package registries, git hosts) but not the CodeForge server, PostgreSQL, the engine's own API, the cloud metadata service (`169.254.169.254`) or any private network. `CODEFORGE_SANDBOX_ALLOW_CIDRS` opens specific private addresses, for example an internal registry. |
| `postgres` | Application data | Reachable from `codeforge` only. |

Every agent command, preview, environment setup, IDE terminal and package-resolving scan runs in a container on the sandbox engine. A user's code therefore can't read the server's environment (API key, access token, database password), the app's files or other users' projects, and can't reach the server's network.

The engine needs `privileged` (Docker-in-Docker), but user code never runs in it directly, only in unprivileged containers inside it. For kernel-level isolation, install gVisor in the engine and set `CODEFORGE_SANDBOX_RUNTIME=runsc`.

Dev-server previews open at `http://<CODEFORGE_PREVIEW_HOST>:41000-41019`. Each running project uses two ports from that range. These ports serve the generated apps without the access token, so restrict them with your firewall if needed.

**Hosted mode** (`CODEFORGE_HOSTED=1`, set by the image) turns on these server rules:
- There is no fallback to running on the server. If the engine is down, commands report the error instead.
- Sandboxes get a read-only root file system and size-capped `/tmp`.
- Folders on the server can't be opened by path. Projects come from generated code or uploaded `.zip` files, and the "open a folder" field is hidden.
- npm audit, pip-audit and uv resolution run in throwaway containers, not on the server.
- API responses show `/workspace/<project>` instead of server paths. The health endpoint hides database details, and the planner lists sandbox images instead of the server's installed programs.

**Limits.** Everyone who has the token shares one workspace: CodeForge has no per-user accounts, so users can see each other's projects in the UI. The engine's disk is not split per project: watch the `engine-storage` volume, which clean-up keeps small.

If Claude Code warns that its own `/login` is expiring, run `/login` first. Otherwise Claude Code may switch to the `ant` sign-in on its own.

### Data storage (PostgreSQL)

All application data is stored in PostgreSQL: runs and their event history, agent state (plans, conversations, pending approvals, so a run waiting for approval survives a restart), the project registry and names, requirement documents, security scans, per-run change tracking (keep/revert) and environment-setup state. Project source files stay in their folders.

- **Server database:** set `DATABASE_URL=postgresql://user:password@host:5432/dbname` in `backend/.env`, or `POSTGRES_HOST`, `POSTGRES_PORT`, `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB` (the standard `PGHOST`/`PGUSER`/... names also work).
- **No database configured:** on first start CodeForge creates a local PostgreSQL 17 in Docker: container `codeforge-postgres`, listening on `127.0.0.1:55432` only, data in the Docker volume `codeforge-pgdata`, password generated once into `workspaces/.local-postgres.json`. Later starts reuse it. Docker must be running. Override with `CODEFORGE_LOCAL_DB_PORT`, `CODEFORGE_LOCAL_DB_CONTAINER`, `CODEFORGE_LOCAL_DB_VOLUME`, `CODEFORGE_LOCAL_DB_IMAGE`.
- Tables: `documents` (JSONB, one row per `collection`/`key`), `run_events`, and LangGraph's `checkpoint*` tables, all created automatically. `GET /api/health` shows which database is in use (password redacted).
- JSON files from older versions (`projects.json`, `.project-meta.json`, `.requirements/`, `.security/`, ...) are imported once on first start and left in place as a backup.
- `CODEFORGE_DB=memory` keeps everything in memory (the test suite uses it).

### Observability (Sanciti Observability)

Runs can be traced to a Sanciti Observability server. The SDK (`sanciti-observability[langchain]` 0.6.0, pinned by hash in `uv.lock`) is installed with the backend; tracing stays **off** until `OBS_HOST` is set in `backend/.env`:

```env
OBS_HOST=https://<your observability server>
OBS_PUBLIC_KEY=pk-obs-...   # from the server's Setup page
OBS_SECRET_KEY=sk-obs-...
# OBS_ENABLED=false         # turn tracing off without removing the keys
# OBS_CAPTURE_SOURCE=true   # also send each graph node's source code for the server's AI analysis
```

Restart the backend after changing these. Each time the graph runs (the first plan, each resume after a review or answer, each follow-up) is one trace; all traces of a CodeForge run share its run id as the session, tagged `codeforge` and `new-app` / `existing-code`, with the project id in the metadata. A trace holds:

- the graph topology and every node (planner, plan_review, baseline, builder, check, tester, finalize), from the SDK's LangChain callback handler;
- every Claude call as a generation under its node: model actually used, effort, tokens including cache reads/writes, cost (priced like the usage meter), stop reason, the newest message of the turn and the reply;
- every agent tool call (`read_file`, `run_command`, `take_screenshot`, ...) as a tool step with its result; failing results are marked as errors.

Not sent: screenshots and attached images (replaced by a note), the server's folder paths in CodeForge's own steps (replaced like in the UI), and any user identity. The graph state the SDK records at each node does contain the agents' conversations, which include file contents the agents read, so use a server you control. Tracing runs in the SDK's background thread and never fails or slows a run; `GET /api/health` shows only whether it is on. Code in `backend/app/observability.py`; Security scans' AI review and IDE completions are not traced (they don't run inside the graph).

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
| Each request (a new task or a follow-up, with all its fix and coverage rounds) stops before the next model call once it has cost `CODEFORGE_MAX_REQUEST_COST` dollars (default 10, `0` = no limit). The work so far is kept, and a follow-up continues. | `agents/loop.py` |
| The plan check, completeness check and "no tests ran" check are plain code, not model calls. | see below |

## How it keeps the code correct

The model's claims are never taken on trust. Each step is checked by code or by running the project:

| Step | Check |
|---|---|
| Planning | The planner explores the code base with read-only tools before planning, and its plan must match a JSON schema. A deterministic **plan check** then asks it once to fix a plan that has no files, steps or test plan, has no test command, or names a file to modify that doesn't exist (an invented path). |
| Building | The builder must run the plan's build command and fix every error before finishing. The **completeness check** follows, with no model call. Every planned file must exist, and the lines the builder added must contain no stubs (`TODO`/`FIXME` markers, `NotImplementedError`, `todo!()`, "… rest of the code", "your code here"). Otherwise the builder gets the exact files and lines, once per request. |
| Verifying | Setup, build, smoke tests, the full test suite (compared against a pre-change baseline, so existing failures aren't blamed on the change) and the preview all run as real commands. A run where **no test ran is never reported as passed**: it goes back to the tester to write the tests and set the commands. Failures go back to the builder with the failing output, up to `CODEFORGE_MAX_FIX_ATTEMPTS` (3), and then to you. |
| Coverage | After the tests pass, coverage is measured (target `CODEFORGE_COVERAGE_TARGET`, 90% of lines). New projects count **every source file**, including files no test even imports. Changes to an existing code base count the files the change touched. The tester gets the exact lines no test runs, the files no test loads and the **branches no test takes** (an `if` whose other outcome never happens), for up to `CODEFORGE_COVERAGE_ROUNDS` (2) extra rounds. |
| Looking at the UI | The builder and tester have a **`screenshot` tool**, like Claude Code's browser checks. It opens the project's preview (it starts the plan's dev server if needed, or serves the static entry page) in headless Chromium and returns the image to the model together with the page title, HTTP status, console errors, uncaught exceptions, failed requests, horizontal overflow and a missing mobile viewport tag. The model can click, fill in forms, press keys, scroll or go to another path first, and capture a desktop, tablet or mobile view, the whole page or a single HTML file. The builder is told to check the UI this way before it finishes and to fix what it sees. Each capture also appears as a picture in the activity feed. |

### Screenshot tool details

- **Where the browser runs.** With sandboxes on, it runs in a throw-away container that joins the project container's network, so it reaches the dev server at `127.0.0.1` and nothing the sandbox can't reach itself. That container runs read-only with no capabilities, as an unprivileged user, and is removed when the capture ends. Without containers, it uses Playwright on the host (`uv sync --extra browser`, then `uv run playwright install chromium`), and otherwise falls back to the container.
- **The browser image.** It's built on first use (about 2 minutes, 1.3 GB: slim Python, Playwright and headless Chromium only). It carries the CodeForge label, so the normal sandbox cleanup removes it after `CODEFORGE_SANDBOX_IMAGE_TTL_MINUTES` without use.
- **Tokens.** One capture costs about 1-2K input tokens. Full-page captures are cut at 2400px. Old captures are cleared from the context like other tool results. `CODEFORGE_MAX_SCREENSHOTS` (default 10) caps captures per request.
- **Saved pictures.** The last 30 captures are kept in `.codeforge/screenshots/` inside the project.

## Safety

**Isolated containers (recommended).** When Docker, Colima, OrbStack or Podman is running, each project gets its own long-lived container. Every agent command, preview dev server, environment setup and IDE terminal runs inside it through `docker exec`.

- Only the project folder is mounted, at `/workspace`. The rest of your machine is invisible.
- No host environment variables are passed in, so no API keys, tokens or SSH agent.
- All Linux capabilities are dropped and `no-new-privileges` is set. Memory (`CODEFORGE_SANDBOX_MEMORY`, no extra swap), CPU, process and `/tmp` size limits apply.
- Commands run as your uid:gid, so files keep normal ownership.
- Containers sit on CodeForge's own bridge network, `codeforge-sandbox`, with traffic between containers switched off, so one project can't reach another project's dev server.
- Preview ports are published on `127.0.0.1` only (`CODEFORGE_SANDBOX_PUBLISH_HOST`). `CODEFORGE_PREVIEW_PORTS` limits them to a range.
- `CODEFORGE_SANDBOX_READONLY=1` makes the image's file system read-only. It is on by default in hosted mode.
- Cancelling a run or hitting a timeout kills the command's whole process tree inside the container.
- **Image choice:** `CODEFORGE_SANDBOX_IMAGE`, then the project's `.devcontainer` (image or Dockerfile), then an official image for the detected stack (e.g. `node:22-bookworm`, `golang:1.24-bookworm`, `python3.13 + uv`). Mixed-language projects use a multi-language devcontainer image.
- Each project has its own package-cache volume (`codeforge-cache-<project>`), so reinstalls are fast and one project can't poison another's packages.
- For kernel-level isolation, install gVisor and set `CODEFORGE_SANDBOX_RUNTIME=runsc`. To also block internet access after dependencies are installed, set `CODEFORGE_SANDBOX_NETWORK=none`.

**Clean-up.** Containers and images used while building are removed automatically:

| What | When it is removed |
|---|---|
| A project's container | When its run ends (completed, failed, cancelled or paused for review), unless an IDE terminal or preview still uses it. Otherwise after `CODEFORGE_SANDBOX_IDLE_MINUTES` (15) without use. A later command creates a fresh one in a few seconds. Project files are in the project folder, so nothing is lost. |
| A preview's dev server | After `CODEFORGE_PREVIEW_IDLE_MINUTES` (10) with no one viewing it (the preview pane sends a heartbeat while it is on screen) and no active run on the project; its container is removed right away. The preview pane then shows **Wake it up**, and its **Stop** button (power icon) shuts it down at once. `0` turns the timer off. |
| Stopped containers and scanner containers orphaned by a timeout | At the next clean-up. |
| Images built from a project's `.devcontainer` Dockerfile, and stack images CodeForge pulled (`node`, `python`, …) | When no container uses them and they were last used more than `CODEFORGE_SANDBOX_IMAGE_TTL_MINUTES` (60) ago. `CODEFORGE_SANDBOX_KEEP_BASE_IMAGES=1` keeps the pulled stack images. Images that were already on the machine before CodeForge pulled them are never deleted. Scanner images are kept. |
| Dangling layers of CodeForge builds | At every clean-up. With `CODEFORGE_SANDBOX_DEDICATED_ENGINE=1` (the compose setup), the engine's dangling build cache too. |
| A project's package-cache volume | When the project is deleted, or after `CODEFORGE_SANDBOX_CACHE_TTL_DAYS` (7) unused. |
| All of this instance's containers | When the server stops. |

Clean-up runs every `CODEFORGE_SANDBOX_REAP_SECONDS` (300). `POST /api/sandbox/cleanup` runs it now and returns what was removed, and `GET /api/sandbox` shows the last result. Everything CodeForge creates carries an instance id (`CODEFORGE_INSTANCE_ID`, by default derived from the workspaces folder). Clean-up only touches resources with its own id, so a dev copy and a server sharing one Docker engine never remove each other's containers, images or caches. Your database container (`codeforge-postgres`) is never touched.

The sidebar and IDE show whether a project is isolated. With `CODEFORGE_SANDBOX=auto` (the default), CodeForge falls back to running on the host when no engine is reachable and says so. Use `CODEFORGE_SANDBOX=container` to refuse to run anything unless a container is available.

**Either mode.**
- **API access:** the backend answers only the CodeForge UI. Every request and websocket needs a per-launch secret token, which only the UI's own server-side proxy adds; browsers, websites, previews and code in containers never see it. Requests must also come from a local host name and from the UI's origin, which blocks other websites and DNS rebinding. Static previews are served from a separate origin, so generated code can't script the app.
- **Opened folders** are untrusted until you click **Trust folder & set up**. Until then their install scripts never run automatically.
- **Host mode:** commands get your environment minus anything that looks like a credential (tokens, keys, `DATABASE_URL`, `POSTGRES_*`/`PG*`, `DOCKER_*`, `CODEFORGE_*`, `AWS_*`, `GITHUB_*`, the SSH agent). A hosted server never uses host mode.
- **Command policy:** `sudo` and similar commands are refused. Risky commands (`rm -r`, `git push`, history-destroying git commands, `docker`, deploys, global installs, `curl | sh`, `kill`) pause for your approval. The policy is a pattern list meant to catch mistakes, not a security boundary: use container mode for that.

## Project manager

**Manage projects** in the sidebar lists every project CodeForge knows about: generated projects (folders under the workspaces root) and opened folders.

- **Search and filter** by name, description or path; filter by type; sort by recent activity, name or security score. Switch between cards and a table.
- **Edit** the display name and description. For generated projects the folder id does not change, so previews and runs keep working.
- **Delete** asks you to type the project name. A generated project's folder is removed. An **opened folder is never deleted**: it is only removed from CodeForge, and your own repository stays on disk.
- Deletion is refused while a run is active for that project, and the project's preview and container are stopped first.
- Project ids are validated (letters, digits, `-` and `_` only), and every generated folder is checked to be a direct child of the workspaces root before it is removed.

## Security scanning and score

Open a project's **Security** report (shield icon) or call `POST /api/manager/projects/{id}/scan`. Scans also start **automatically in the background**: after every agent run (the result is posted in the run's activity feed), and the first time an existing code base is opened, uploaded as a zip, or given to a run as `repo_path`. One scan per project runs at a time; set `CODEFORGE_AUTO_SCAN=0` to turn automatic scans off. Real tools run in Docker; the project is mounted read-only and never modified:

| Source | Tool (Docker image) | What it covers |
|---|---|---|
| `deps` | OSV-Scanner (`ghcr.io/google/osv-scanner`) | known vulnerable dependencies in **every sub-folder** and ecosystem: npm/yarn/pnpm/bun, Python (requirements*.txt, pyproject.toml, Pipfile, poetry/uv/pdm locks, transitive deps resolved), Go, Rust, Maven/Gradle, Ruby, PHP, .NET, Dart, Elixir. Only manifests are copied to a scratch folder. A `package.json` without a lockfile gets one generated there in a Node container (`npm install --package-lock-only --ignore-scripts`; host npm only without Docker). pyproject.toml / Pipfile versions come from the folder's `.venv` if it has one, else ranges are resolved with `uv pip compile` (host uv or the uv container) to what an install picks today |
| `semgrep` | Semgrep (`semgrep/semgrep`), packs `CODEFORGE_SEMGREP_PACKS` (default `p/default,p/owasp-top-ten,p/python,p/javascript,p/typescript`) plus CodeForge's rules in `backend/app/scanner/rules/` | dangerous code: SQL/command/code injection, unsafe deserialization, XSS sinks, debug/insecure config. Several rules on one line count as one finding. Runs with `--network none` |
| `secrets` | gitleaks (`zricethezav/gitleaks`), run with `--redact` | hard-coded keys, tokens and passwords. The secret value is never stored or shown, only the file, line and type. In a git repository the **whole history** is scanned too (`CODEFORGE_SECRETS_HISTORY=0` to skip, `CODEFORGE_SECRETS_HISTORY_LOG_OPTS` to limit, default `--all`): a secret deleted from the files but still in an old commit is reported with its commit and date, because anyone with the repository can still read it, so it must be rotated |
| `flow` | CodeForge's own data-flow analysis (`backend/app/scanner/flow/`, no Docker, free, offline) | untrusted input followed **across functions and files** to dangerous calls: SQL/NoSQL/command/code injection, path traversal, SSRF, template injection, XSS, open redirects, unsafe deserialization, format strings and buffer overflows (C/C++), in Python (2 and 3), JavaScript/TypeScript, Java, Kotlin, Scala, Groovy, C#, VB.NET, PHP, Go, Ruby, C, C++, Rust, Swift, Perl, Lua, classic ASP/VBScript, VB6 and COBOL. Each finding shows the path, e.g. `req.query (server.js:31) -> calls store.reportRows() -> pool.query() (store.js:23)`. When Semgrep flags the same line, the two are reported once |
| `ai_review` | Claude (optional, off by default: tick **Include AI security review** or send `{"ai_review": true}`) | logic flaws tools cannot see: routes without authentication/permission checks, objects read by id without an ownership check (IDOR), privilege escalation, input reaching SQL/shell/files through other files. Three **focused passes** run in parallel (`CODEFORGE_SECURITY_REVIEW_PASSES`, default `authz,injection,session`), each reading only what it needs with the agents' read-only tools. Their findings are merged, then a **second review** (`CODEFORGE_SECURITY_REVIEW_VERIFY=0` to skip) re-reads the code behind each one: rejected findings are dropped, uncertain ones lowered one severity level, and the reasoning is shown. Capped by `CODEFORGE_SECURITY_REVIEW_MAX_TURNS` (30 per pass) and `CODEFORGE_SECURITY_REVIEW_MAX_COST` ($0.50 in total); every finding must point to a file and line that exist. Findings count half and cost at most 30 points. Tokens and cost are shown in the report |
| `npm`, `pip` | `npm audit`, `pip-audit` on the host | fallback when Docker is not available (project root only) |

**Offline:** at startup and then every 6 hours the backend prepares the scanners in the background (`CODEFORGE_SCANNER_PREPARE=0` to skip): it pulls missing images, refreshes the Semgrep packs, and downloads the vulnerability databases of the common ecosystems (`CODEFORGE_OSV_ECOSYSTEMS`, default `PyPI,npm,Go,crates.io,Maven,RubyGems,Packagist,NuGet,Pub,Hex`, about 300 MB) into `workspaces/.scanner-cache/osv`. Anything older than `CODEFORGE_SCANNER_CACHE_HOURS` (24) is re-checked, and a file that has not changed is not downloaded again. Before a scan, changed databases are copied into the Docker volume `codeforge-osv-db`, which OSV-Scanner reads about 10x faster than a folder shared from Windows. Every online scan saves the full Python dependency resolution of each requirements file and pyproject.toml (`workspaces/.scanner-cache/resolved`), so offline scans still check indirect dependencies. npm packages are cached in `codeforge-npm-cache`. Without network, the report says when each database was last updated and what was not covered. Any source that does not run is listed with its reason, and the score then covers only the sources that ran (no source run: no score, rather than a false 100).

**Fix with agents** (button in the report, or `POST /api/manager/projects/{id}/security/fix-with-agents`, body `{"max_findings": 15, "batches": 1}`): starts a normal agent run whose task is the most severe findings, with dependency advisories grouped per package. You review the plan, every changed file can be kept or reverted, and the automatic re-scan at the end reports how many findings were fixed and how many are new. Hard-coded secrets are moved out of the code, and the summary reminds you to rotate them. With **Keep going in batches** (`"batches": 2..10`; the UI uses 5), each batch's re-scan starts the next batch as a follow-up of the same run, planned from the new report. You approve each plan. Batching stops when nothing is left, when a batch fixed nothing more (the rest likely needs a person's decision), or when the limit is reached.

**Data-flow analysis (`flow`)** is CodeForge's free replacement for the cross-file taint tracking of paid scanners (Semgrep Pro, CodeQL). Every language is reduced to one small intermediate form by a front end:

- **Python 3:** the standard `ast` module. Python 2 files (print statements, `except X, e`) fall back to the tree-sitter grammar, and the report says so.
- **JavaScript, TypeScript, JSX:** a dedicated [tree-sitter](https://tree-sitter.github.io/) front end.
- **Java, Kotlin, Scala, Groovy, C#, PHP, Go, Ruby, C, C++, Rust, Swift, Perl, Lua:** one generic tree-sitter front end (`generic_frontend.py`) driven by node-type tables. Each language's sources, sinks and sanitizers are data in `lang_specs.py`. Examples: Spring `@RequestParam`, servlets, ASP.NET controllers, Laravel/`$_GET`, Rails `params`, Go `net/http`/gin, axum/actix extractors, Vapor, CGI.pm, OpenResty, and `argv`/`fgets`/`scanf` in C. In JVM and .NET code, classes and functions are found project-wide without imports; Go packages resolve by folder.
- **COBOL** (fixed and free format, `ACCEPT`, `EXEC CICS RECEIVE/WEB READ`, `EXEC SQL EXECUTE IMMEDIATE/PREPARE`, `CALL 'SYSTEM'`, dynamic `CALL`, files assigned from data items, calls between programs) **and classic VB** (ASP `<% %>`, VBScript, VB6 forms/modules including `TextBox.Text` input, VB.NET `.vb`): line-based front ends (`legacy_frontend.py`), because no maintained tree-sitter grammar exists for them.

The grammars are official wheels; nothing is downloaded at run time, and a missing grammar only skips that language (the report says so). The engine then computes a summary per function: which parameters reach its return value, and which reach a dangerous call inside it. Summaries are applied at every call site and recomputed until nothing changes, so a value can be followed through any number of helpers and files. It knows:

- **Where input comes from:** Flask/Django/FastAPI/Starlette request data, FastAPI and Flask route parameters (an `int` parameter is safe, and so is a path parameter for paths), Express/Koa/Next.js `req`/`ctx`, NestJS `@Query/@Body/@Param`, and the browser URL.
- **What is dangerous:** the calls listed in `specs.py`.
- **What makes input safe:**
  - sanitizers (`int()`, `secure_filename`, `shlex.quote`, `escape`, casts to numbers, `PreparedStatement`, `htmlspecialchars`, …);
  - validations in conditions (`if x.isdigit()`, `path.startswith(base)`, `base in p.parents`, `x in ALLOWED`, `urlparse(u).hostname in HOSTS`, `IsNumeric`, `IF X IS NUMERIC`). A check covers uses from its own line on, not code that ran before it;
  - a statement that calls the project's own validator (`validate_id(pid)`, `ensure_valid_path(p)`), which is expected to raise on bad input;
  - allowlist choices (`x if x in OK else "png"`);
  - validating helpers and constructors (`ws.resolve(path)` is followed into the `Workspace` class);
  - lookups (`RUNS.get(run_id)` returns stored data, not the key);
  - `Path(name).suffix`/`.stem` (no directory parts);
  - SQL ORM calls with `where:` (not NoSQL).
- **Python call forms:** `asyncio.to_thread(f, x)` and `loop.run_in_executor(None, f, x)` are followed as `f(x)`.
- **Lambdas and blocks** (`items.forEach(v -> …)`, `list.each do |v|`, Kotlin trailing lambdas, C# `x => …`): their parameters take the values of the collection they iterate.

Speed: OWASP Juice Shop (418 files, 4,300 functions) takes 0.8 s. It finds the documented injection flaws in Juice Shop, NodeGoat and PyGoat, and reports nothing on CodeForge's own code. Limits:
- no path conditions;
- fields of an object are merged, so flows only through object fields (`self.x`/`this.x`, a value stored with `obj.field = …` in Python, or one reaching a method as its receiver) are counted but not listed (`CODEFORGE_FLOW_OBJECT_STATE=1` lists them one level lower);
- callbacks passed by name and global variables are not followed;
- the COBOL and VB front ends read statements line by line rather than through a full grammar; COBOL `PERFORM` order is not modelled (every assignment is treated as maybe-run);
- test folders and dependencies are skipped.

With the AI review on, every data-flow finding also goes through the AI's second review, and rejected ones are removed (`CODEFORGE_FLOW_VERIFY_MAX_COST`, $0.15). Settings: `CODEFORGE_FLOW=0` (off), `CODEFORGE_FLOW_MAX_FILES` (5000), `CODEFORGE_FLOW_TIMEOUT` (120 s). Tests: `backend/tests/test_flow.py` (Python/JS and the seeded eval projects), plus three files for the other languages:
- `test_flow_languages.py`: a vulnerable and a safe sample per language, in `flow_samples.py`, each with its exact expected findings;
- `test_flow_generic.py`: statement forms of the tree-sitter front end;
- `test_flow_legacy.py`: COBOL and VB statement forms.

The samples are analysed in memory with `analyze_sources()`, because Windows Defender quarantines deliberately vulnerable files written to disk. For the same reason, the engine retries a file that is briefly locked (as a virus scanner does while scanning it) and lists a file it still cannot read, instead of silently skipping it.

**Measuring the AI review:** `cd backend; uv run python -m app.scanner.review_eval` runs it on seeded projects in `backend/evals/security_review/`. Each case has an `expected.json` that lists the planted vulnerabilities and look-alike safe code that must not be flagged. The command prints recall, false alarms and cost (`--no-verify` skips the second review, `--cases a,b` picks cases, `--json out.json` saves the findings). Last run with Haiku: 9/9 found, 0–1 low-severity false alarms, about $0.01. Add your own cases to track changes to prompts or models.

**How the score is computed** (`backend/app/scanner/scoring.py`, pure and unit-tested):

- Penalty per finding: critical 25, high 10, medium 4, low 1, info 0.
- Each source's total penalty is capped at 60, so one tool alone cannot drop the score below 40. AI review findings count half and are capped at 30.
- `score = clamp(100 - total penalty, 0, 100)`. With no source run, there is no score (shown as N/A).
- Grade: A ≥ 90, B ≥ 80, C ≥ 70, D ≥ 60, F below.
- npm severities: `moderate` counts as medium. pip-audit does not report severity, so each pip finding is scored medium, and the report says so.

**Auto-fix** (`POST /api/manager/projects/{id}/fix`, body `{"apply": true}`): runs `npm audit fix` **without `--force`**, after snapshotting `package.json` and `package-lock.json`. It re-scans, and if the score drops or the re-scan fails, it restores both files byte for byte. A dry run (`apply: false`) uses `npm audit fix --dry-run --json` and changes nothing. Fixes that need a breaking upgrade are not applied; the report lists them. `node_modules` is a cache and is not restored on rollback.

## Requirement documents

Open **Requirements** and drop a PDF, DOCX, TXT, MD, PNG, JPG or WEBP file (20 MB limit).

- **Validation first:** the extension must be on the allowlist and the file's magic bytes must match it. Otherwise the upload is refused with 415 (and 413 if it is too large).
- **Extraction with locations:** PDF text per page (`page N, line M`), DOCX paragraphs (`paragraph N`, tables included), text lines (`line N`), OCR lines for images (`image line N`, with OCR confidence).
- **Deterministic analysis:** every item is a sentence or numbered line copied from the document, with its citation. Classes are requirement (shall / must / should / will, or numbered), acceptance criteria (Given/When/Then, "should be able to"), constraint (a number with a unit, or a bound such as "at most"), heading, and context. Vague wording (fast, user-friendly, etc.) is flagged. Possible conflicts (same wording, opposite negation) and near-duplicates are listed. Nothing is generated: summaries are counts and the document's own words.
- **Images:** OCR uses the `tesseract` command when it is on PATH (best-effort; check the lines against the image). Without Tesseract and without an API key, images are refused with an explanation.
- **Optional Claude review:** only when `ANTHROPIC_API_KEY` is set. The model must cite a numbered source line and copy a quote from it. A quote is kept only if it appears verbatim in that line; the citation shown is the one derived from the source, not one the model wrote. Results are labelled AI-assisted. Without the key, nothing leaves this machine.

Heuristic analysis is not a substitute for a human review of a specification. It finds modal verbs, vague words and possible contradictions; it does not understand intent.

**Using a spec in a run.** Analysed documents can be handed to the agents as the spec:

- On the home screen, click **Attach requirements** (or drop files anywhere on the page) to upload and analyse documents. **From library** attaches documents analysed earlier. On the Requirements page, **Build from this spec** opens the home screen with that document attached. The follow-up box of a finished run has the same buttons.
- The prompt is optional while a document is attached. Leave it empty and the task is "Implement the requirements in the attached document(s)".
- Each document is written into the project as Markdown, at `.codeforge/requirements/<name>-<id>.md`. That folder holds a `.gitignore` of `*`, so the files are never committed. Every item keeps its id (R1, R2, …), class and source location. Conflicts, duplicates and vague wording are listed first.
- The request the planner receives includes the file paths, the counts, and the requirement, acceptance and constraint lines, up to about 4,000 characters. Anything longer stays in the file, which the agents read with `read_file`. They are told to cite item ids in the plan and the test names, and to ask about ambiguous or conflicting items. The activity feed shows which documents a message carried.
- API: `requirement_ids` (up to 10) on `POST /api/runs` and `POST /api/runs/{id}/followup`. An unknown id is refused with 400 before the run starts.

## Run view, plan review and cancelling

- **Cancel at the first plan.** The plan review dialog shows the whole plan: roadmap, architecture, files, tests, commands, assumptions and risks. Next to Approve and Request changes there is a **Cancel…** button with two choices:
  - **Cancel run** stops the run. Nothing has been built yet.
  - **Cancel & edit request** stops the run and returns to the start form, with your text, the attached documents and the existing codebase (if any) already filled in.

  While the planner is still working, use **Cancel** in the top bar or **Cancel this run** on the Plan tab. `POST /api/runs/{id}/cancel` now also works on a run that is waiting for you: the pending question is dropped and the UI is told, so the dialog closes. You can still send a follow-up afterwards.
- **Plan tab.** The plan shows a summary with counts, then a step-by-step roadmap where each step expands. Files are grouped by folder and tests by kind. Commands have copy buttons. A section bar at the top jumps between parts.
- **Live view.** While a run works, a panel above the tabs shows:
  - a 3D "code foundry": a small city of code blocks that grows as files are written (each file drops new blocks in, guided by a build beam), shows a blueprint while the planner works, and is swept by a scan line while tests run;
  - the file being written, typed out with syntax highlighting (an edit highlights the changed line);
  - running counts of files and lines, and the most recent files.

  You can collapse the panel. A passing run ends with a short confetti burst.
- **3D.** On the start page the foundry builds a whole code city behind the lower part of the form, then clears it and starts a new one. Its blocks carry glowing edges and lines of "code" on their faces, code tokens float up, and import links arc between towers. The headline area is masked clear and sits on a dark backdrop, so the text stays readable. The scene is drawn with three.js and loaded only when first shown; it is a separate 137 KB (gzipped) chunk. It pauses when the tab is hidden or the view scrolls out of sight. It shows a still frame when the OS asks for reduced motion, and a CSS glow when WebGL is not available.

## About & guide

**About & guide** in the sidebar is an interactive tour of every feature, in 15 chapters:
- **Navigation:** a chapter list with search (matches are highlighted and counted), reading progress saved in the browser, `←`/`→` between chapters and `/` to search.
- **Videos:** ten chapters have a walkthrough video. You can play, pause, scrub with chapter marks, change speed (1×/1.5×/2×) and open theatre mode. A video plays once when scrolled into view, but never when the OS asks for reduced motion.
- **What the videos are:** tours over real screenshots of the current GUI, taken from a real run. The camera pans and zooms, rings the part being explained and moves a pointer to it. Screens are in `frontend/public/about/shots/`; the tours are in `frontend/src/about/scenarios.tsx`.
- **Refreshing the videos after a GUI change:** with the app running (Vite on :5173 and the backend), run from `frontend/`:
  `uv run --no-project --with "playwright==1.58.*" --with pillow python -I scripts/capture_about.py`
  - **Which run it films:** the newest finished run with a plan review and tests, or the one given with `--run <id>`. It replays that run's saved events up to chosen moments.
  - **What it records:** each screen, plus the position of every part the videos point at (`frontend/src/about/shots.json`), so zooms and rings follow the new layout.
  - **What it leaves untouched:** it starts no build, install or container. Dependency auto-setup is turned off in its browser. It uploads a small sample spec for the Requirements video and deletes it again; that upload's AI review is the only cost.
  - **Server paths:** a screen whose text shows a server folder is never published. The last clean copy of that screen is kept, and the script names the screens it held back.
- **Interactive widgets:** a clickable pipeline, a security-score calculator using the real formula and a language explorer.
- **Updating it:** the content lives in `frontend/src/about/chapters.ts`. Update it together with this README.
- **Loading:** the page loads only when opened (a separate chunk of about 31 KB gzipped).

## Known limitations

- The built UI can be served by the backend (`CODEFORGE_UI_DIR`, used by the Docker image), but the API still requires the per-launch token that only the Vite proxy adds. A browser talking to the container directly cannot call the API. Put a reverse proxy that adds `x-codeforge-token` in front of the container, or use the local `start.sh` setup. Do not expose the token to the browser: previews share the origin in that setup.
- Startup of the backend is slow on some machines (the `anthropic` SDK import alone can take a minute on first run).
- Code intelligence (tree-sitter repo maps) described in an earlier version of this README is not in this repository.

## Tests

```bash
cd backend
CODEFORGE_DB=memory uv run python -m unittest discover -s tests -t .   # 275 tests
CODEFORGE_DB=memory uv run coverage run --source=app -m unittest discover -s tests -t . && uv run coverage report
cd ../frontend && npm run build                          # type-check and bundle the UI
```

The tests use a temporary workspaces root, an in-memory database and a fixed token, never call the network, and never run Semgrep. `coverage` is a dev dependency only (the Docker image installs with `--no-dev`). Current line coverage of the newest modules: graph and tester 100 %, `coverage.py` 99 %, `tools.py` 97 %, COBOL/VB front end 94 %, data-flow engine 90 %, generic tree-sitter front end 89 %.

## Auto-approve and zip upload

**Auto-approve commands.** While CodeForge builds, the agent sometimes asks to run a sensitive command (docker, recursive delete, git push, kubectl, and similar). By default each one waits for your approval. There are three ways to skip the prompts:

- The **Auto-approve commands** chip next to the test-mode picker on the start form. It is off by default. When it is on, the run never asks about commands.
- The **Auto-approve for this run** button in a command confirmation. It allows that command and every later command in the same run.
- It is per run. A new run starts with it off. Follow-ups on the same run keep it, and restarting the server turns it off.

What it skips: only command confirmations. What it does not skip: the deny-list (sudo, mkfs, shutdown, reboot and similar stay blocked), plan review, questions the agent asks you, and escalations.

**Upload a zip (existing codebase).** There are three ways in:

- In the **Existing codebase** tab, click the **Upload a .zip of your codebase** box. It sits above the field for a local folder path.
- Drop a `.zip` anywhere on the home screen. This switches to that tab automatically.
- Click **Import .zip** on the Projects page.

Upload progress is shown while it runs. The archive is checked and extracted into `workspaces/<id>` and a security scan starts. The run, or **Open in IDE**, then works on that copy.

- Limits: 200 MB archive, 1 GB uncompressed, 20,000 entries (`CODEFORGE_ZIP_MAX_BYTES`, `CODEFORGE_ZIP_MAX_UNCOMPRESSED_BYTES`, `CODEFORGE_ZIP_MAX_ENTRIES`).
- Checks run before anything is written: `.zip` name and zip signature, size, entry count, uncompressed total, compression ratio (zip bombs), absolute paths, drive letters, `..` segments, Windows reserved names, symbolic links and encrypted entries. A rejected archive writes nothing. Backslashes count as folder separators, because Windows PowerShell 5.1 `Compress-Archive` writes `app\src\x.js`. They are converted before the checks, so `..\x` and `C:\x` are still refused.
- A single top-level folder (for example `myapp/...`) is unwrapped, so `myapp/package.json` becomes the project root.
- Trust: an uploaded project is registered as opened (external). Its install scripts (npm install, pip install, gradlew) run only after you trust the project, the same as any opened folder.
- Deleting it in the project manager removes the extracted copy from `workspaces/` too. Opened folders you point CodeForge at are only unregistered; their folders are never deleted.

## Configuration (env vars)

`backend/.env` is loaded at startup (real environment variables win). `ANTHROPIC_MODEL` sets the model for every agent, `TESTGEN_LLM_MODEL` the tester's; an `ANTHROPIC_BASE_URL` on `*.services.ai.azure.com` (or `CODEFORGE_PROVIDER=foundry`) switches to Microsoft Foundry with `ANTHROPIC_API_KEY` as the Foundry key. Server-side refusal fallbacks are sent only on the first-party API and to models that accept them (`CODEFORGE_FALLBACKS=0` turns them off); server-side context editing (clears old tool results past ~100K input tokens) is on by default (`CODEFORGE_CONTEXT_EDITING=0` turns it off), and either is dropped automatically if the endpoint rejects it. `CODEFORGE_PRICE_AS=<deployment>=<claude model id>,...` prices custom Foundry deployment names. `CODEFORGE_{PLANNER,BUILDER,TESTER,INLINE}_MODEL` override one agent (default `ANTHROPIC_MODEL`, else `claude-opus-5-5`; inline effort defaults to `low`), `CODEFORGE_*_EFFORT`, `CODEFORGE_MAX_FIX_ATTEMPTS` (3), `CODEFORGE_MAX_AGENT_TURNS` (60), `CODEFORGE_COMMAND_TIMEOUT` (600 s), `CODEFORGE_TOOL_OUTPUT_CHARS` (6000), `CODEFORGE_WORKSPACES`.

Security and documents: `CODEFORGE_SEMGREP` (`1` by default; set `0` to disable Semgrep), `CODEFORGE_UPLOAD_MAX_BYTES` (20 MB), `CODEFORGE_REQUIREMENTS_MODEL` (`claude-sonnet-5-5`, used only with `ANTHROPIC_API_KEY`), `CODEFORGE_UI_DIR` (serve the built UI from the backend).

Database: see [Data storage (PostgreSQL)](#data-storage-postgresql).

Sandbox: `CODEFORGE_SANDBOX` (`auto` | `container` | `local`), `CODEFORGE_CONTAINER_CLI` (docker/podman), `CODEFORGE_SANDBOX_IMAGE`, `CODEFORGE_SANDBOX_NETWORK` (`bridge` | `none`), `CODEFORGE_SANDBOX_MEMORY` (4g), `CODEFORGE_SANDBOX_CPUS` (2), `CODEFORGE_SANDBOX_PIDS` (1024), `CODEFORGE_SANDBOX_RUNTIME` (e.g. `runsc`).

Screenshots: `CODEFORGE_MAX_SCREENSHOTS` (10 per request), `CODEFORGE_BROWSER` (`auto` | `host` | `container`), `CODEFORGE_PLAYWRIGHT_VERSION` (1.55.0), `CODEFORGE_BROWSER_IMAGE` (a ready image whose `python3` can import Playwright, used instead of building one), `CODEFORGE_BROWSER_MEMORY` (2g).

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
  manager.py      project manager: list, edit, safe delete (generated folders and opened-folder unregister)
  routes_manager.py  /api/manager: projects, scan, security report, fix
  scanner/        OSV-Scanner, Semgrep (+ rules/), gitleaks, npm audit / pip-audit fallback; pure scoring; fixer with rollback
    flow/         CodeForge's cross-file data-flow analysis: front ends (Python ast, JS/TS, generic tree-sitter for
                  14 languages, line-based COBOL/VB), engine, specs (Python/JS) and lang_specs (other languages)
  requirements/   extract (PDF/DOCX/TXT/MD/OCR), deterministic analysis, optional Claude review, attach (spec -> run)
  routes_requirements.py  /api/requirements: upload, list, detail, delete
  container.py    per-project container sandbox (Docker/Podman): image choice, lifecycle, exec, process-tree kill
  ide.py          IDE API: file ops, env setup jobs, PTY terminal WebSocket, streaming inline AI (SSE), AI completions,
                  find/replace in files, project sources + package types for the JS/TS language service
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
