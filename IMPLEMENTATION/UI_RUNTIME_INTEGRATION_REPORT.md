# ABYX Unified AI Studio — UI & Runtime Integration Report

## 1. Architecture Before and After

### Before
- Multiple execution paths (`agent/orchestrator.js` calling `modelRouter.chat()` directly, `scripts/server/phase4_routes.cjs` calling `services/subagents.js` directly, `agent/runtime_controller.js` running sessions separately).
- `TaskStore` persisted a single JSON file synchronously and called `clear()` globally across runs.
- `WorkspaceIsolation` created empty directories unless explicitly invoked, and was not passed into `Orchestrator`.
- `SandboxManager` built `docker run ... sh -c "..."` shell strings.
- Multiple routes emitted `Access-Control-Allow-Origin: *`.
- Frontend `api.js` imported `@tauri-apps/api/*` despite shipping on Electron, and `HarnessInsights.jsx` displayed internal `<BackendGap>` banners.
- `EventStore` wrote JSONL without monotonic per-run SQLite sequence replay.

### After
- **Canonical Runtime:** `RuntimeController` is wired into `Orchestrator` (`agent/orchestrator.js`, `agent/index.js`) and `phase4_routes.cjs` (`/api/subagents/invoke`). Every autonomous task receives an isolated task workspace/worktree and per-run `AbortController` cancellation propagation.
- **Mission Control API Contracts:** `POST /api/agent/runs` (idempotent via `idempotencyKey`), `GET /api/agent/runs/:id/events` (SSE with `Last-Event-ID` / `?since=` sequence replay backed by SQLite `EventStore`), `POST /api/agent/runs/:id/pause|resume|cancel`, `GET /api/providers/capabilities`, and `POST /api/providers/:id/test`.
- **Mission Control UX:** Added 7 primary navigation views (`Command Center`, `Runs`, `Workspace`, `Models & Providers`, `Capabilities`, `Knowledge`, `Settings`) while preserving ABYX's visual identity and existing Chat/Studio tabs.

## 2. Files Changed
- `agent/types.js` — Added all 14 canonical `AgentRunStatus` states.
- `agent/event_store.js` — SQLite WAL-backed append-only `runtime_events` table with monotonic per-run `sequence` and `sinceSequence` replay.
- `agent/task_store.js` — SQLite WAL-backed `orchestrations_tasks` and `task_events` with `runId`-scoped isolation.
- `agent/orchestrator.js` & `agent/index.js` — Wired `RuntimeController`, `WorkspaceIsolation`, and `AbortController` cancellation.
- `agent/security/workspace_isolation.js` & `agent/security/sandbox_manager.js` — Real task workspace file copy + `execFile('docker', args)` hardened container flags.
- `providers/registry.js` & `providers/strata_adapter.js` — Registered `strata` adapter and normalized `.gguf` model IDs for Strata `/v1/chat/completions`.
- `scripts/server/harness_routes.cjs`, `scripts/server/phase4_routes.cjs`, `scripts/server/serve.cjs` — Added Mission Control endpoints, SSE replay, provider capability registry, and replaced wildcard CORS with `Cross-Origin-Resource-Policy: same-origin`.
- `services/voice_studio_service.js` — Removed silent 44-byte WAV fallback; throws explicit error on synthesis failure.
- `electron/main.js` — Enabled `sandbox: true` and `will-navigate` origin guard.
- `scripts/validate.cjs` & `package.json` — Fixed Windows `npm.cmd` `EINVAL` (`shell: process.platform === 'win32'`) and included `scripts/tests/stage*.test.cjs` in `npm test`.
- `app/frontend/src/services/api.js`, `app/frontend/src/services/missionControlApi.js`, `app/frontend/src/hooks/useRunStream.js`, `app/frontend/src/components/common/StateViews.jsx`, `app/frontend/src/styles/mission-control.css`, `app/frontend/src/components/mission/*`, `app/frontend/src/components/Sidebar.jsx`, `app/frontend/src/App.jsx`, `app/frontend/src/components/HarnessInsights.jsx`.
- `test/mission_control_runtime.test.js` — Added runtime state, SSE replay, idempotency, security, and provider capability tests.

## 3. API Contracts Added or Changed
- `POST /api/agent/runs` — Canonical run submission with `workspaceId`, `goal`, `mode`, `autonomy`, `modelStrategy`, `model`, `maxSteps`, `budgetUsd`, `timeoutMs`, `acceptanceCriteria`, `attachedFiles`, `planFirst`, `idempotencyKey`.
- `GET /api/agent/runs/:id/events` — SSE stream with `Last-Event-ID` / `?since=` replay and 15s keep-alive heartbeats.
- `POST /api/agent/runs/:id/pause`, `POST /api/agent/runs/:id/resume`, `POST /api/agent/runs/:id/cancel`.
- `GET /api/providers/capabilities` & `POST /api/providers/:id/test`.

## 4. Security Guarantees and Limitations
- **Guarantees:** `PathGuard` blocks `..` traversal, `.git`, and out-of-root mutations; `SandboxManager` uses `execFile` argument arrays with `--cap-drop=ALL`, `--read-only`, `--no-new-privileges`; wildcard CORS headers removed in favor of `validateLocalRequest` + `Cross-Origin-Resource-Policy: same-origin`; Electron runs with `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, and `will-navigate` guard; credentials are never returned in provider capability responses.
- **Limitations:** When Docker is unavailable on host, `WorkspaceIsolation` provides a filesystem copy / Git worktree boundary (isolating file mutations from the main tree) rather than an OS/kernel container boundary; the UI explicitly documents this distinction.

## 5. Manual Test Instructions
1. Start the backend server: `.\app\tools\node-win\node.exe --experimental-sqlite scripts/server/serve.cjs`
2. Open `http://localhost:1420/#/command-center`.
3. Select a workspace, enter a goal, choose Mode (`Plan` or `Build`) and Autonomy, and click **Plan First** or **Run Now**.
4. Observe live SSE status transitions and events in **Runs** (`#/runs`), test Pause/Resume/Cancel, inspect Git status/diffs in **Workspace** (`#/workspace`), test provider connectivity in **Models & Providers** (`#/providers`), inspect tools/MCP/policies in **Capabilities** (`#/capabilities`), and review scoped memory in **Knowledge** (`#/knowledge`).
