# PHASE 5C — Automatic Python Observer Orchestration for Real AI Interviews

## 1. Executive verdict

**PARTIALLY COMPLETE — code implemented, runtime validation pending.**

Phase 5C automatic observer orchestration was implemented in the lab backend as a dedicated lifecycle service. It auto-requests observer startup after a successful real interview join (when trusted room identity is available), prevents duplicate observers per session, exposes safe runtime status, stops observers on interview completion/authorized stop/backend shutdown, and preserves the existing Phase 5B observer contracts and Python runner behavior.

Real VoiceKit/LiveKit end-to-end runtime validation (actual browser join, real room, real screen-share frames, Vision observations) was **not executed** in this environment because real VoiceKit/LiveKit credentials and a live runtime session were not available here. No LiveKit connection success is claimed.

## 2. Files changed

### Phase 5C code changes (this phase)

Backend (`HireBot_AI_Interview_Lab_Backend`):
- `src/services/observerOrchestrationService.js` **(new)** — dedicated observer process orchestration service (spawn, lifecycle state, readiness parsing, stop/restart/shutdown, status).
- `src/services/interviewService.js` — hooks auto-start after successful join (non-blocking), stops observer on finalize/legacy complete, extends observer session status with safe runtime info, adds authorized observer stop operation.
- `src/controllers/aiVideoInterviewController.js` — adds `stopObserverBySession` controller (observer-secret protected).
- `src/routes/aiVideoInterview.routes.js` — adds `POST /api/ai-video-interview/observer/session/:sessionId/stop`.
- `src/server.js` — starts periodic reconcile, graceful backend shutdown cleanup (`SIGINT`/`SIGTERM`) for managed observer processes.
- `.env.example` — adds Phase 5C observer orchestration configuration.
- `tests/observerOrchestration.test.js` **(new)** — orchestration unit tests.
- `tests/observerOrchestration.extra.test.js` **(new)** — additional orchestration tests (spawn failure, completed session, concurrency).

### Pre-existing working-tree changes (Phase 5B / earlier, not reverted)

The following were already modified/untracked in the working tree before Phase 5C and were preserved:
- `src/services/sessionStore.js` (Phase 5B mapping fields)
- `src/voicekit/livekitRoomIdentity.js` (Phase 5B trusted room identity)
- `tests/aiVideoInterviewObserver.test.js` (Phase 5B tests)
- `tests/test_livekit_lab_runner.py` (backend-side copy; see Python repo)
- `phase5a-audit-report.html` (unrelated artifact)
- Python repo (`HireBot_Screen_Intelligence`) had pre-existing Phase 5B working-tree changes: `app/livekit_lab_runner.py`, `app/config.py`, `.env.example`, `tests/test_livekit_lab_runner.py`.

No production HireBot repositories were modified.

## 3. Architecture and lifecycle

### Dedicated orchestration service
`observerOrchestrationService` owns observer process lifecycle. HTTP controllers do **not** spawn OS processes.

Responsibilities:
- Validate runtime config.
- Build Python runner command (`python -m app.livekit_lab_runner ... --mode main_interview --serve-api`).
- Spawn detached-managed child process with `windowsHide: true` and redacted diagnostics.
- Track per-session runtime state in-memory (process handle, pid, state, timestamps, counters, last error category).
- Parse runner JSON stdout lines for real readiness/heartbeat evidence.
- Stop process gracefully (SIGTERM, timeout, then force kill fallback).
- Bounded restart on unexpected exit (if eligible).
- Periodic reconcile for expired/completed sessions.

### Lifecycle states
`idle`, `starting`, `ready`, `running`, `degraded`, `stopping`, `stopped`, `failed`, `room_identity_unavailable`.

State meaning:
- `starting`: process spawn requested / spawned, waiting for readiness evidence.
- `ready`: runner emitted startup/running JSON evidence (service started). This does **not** by itself prove screen frames are being analyzed.
- `running`: runner heartbeat indicates active source/frames/observations.
- `degraded`: process exists but readiness/startup evidence timed out; no fake ready signal.
- `room_identity_unavailable`: trusted room identity missing; observer not started (fail closed).
- `failed`: startup/spawn/runtime failure or backend restart lost process handle.
- `stopped`: graceful/terminal stop.

### Integration point
`interviewService.joinSession()`:
1. Validates session and mints LiveKit token (existing behavior).
2. Resolves trusted room identity (existing Phase 5B behavior).
3. Persists canonical mapping and observer status.
4. If room identity is available, requests observer start asynchronously (`requestStartForSession(...).catch(...)`).
5. Returns join response to candidate immediately; observer failures do **not** break candidate join.

Stop triggers:
- `finalizeUpload()` / `completeLegacy()` after session is marked completed.
- `POST /api/ai-video-interview/observer/session/:sessionId/stop` (observer-secret protected, authorized termination event).
- Backend shutdown (`SIGINT`/`SIGTERM`) via `shutdownAll()`.
- Periodic reconcile when session is expired/completed.

## 4. Configuration variables

Added/used for Phase 5C (backend `.env`):

| Variable | Purpose | Default |
|---|---|---|
| `OBSERVER_AUTO_START_ENABLED` | Enable/disable automatic observer start after join | `true` |
| `OBSERVER_PYTHON_BIN` | Python executable path (Windows-compatible) | `python` |
| `OBSERVER_PYTHON_PROJECT_DIR` | Path to `HireBot_Screen_Intelligence` project | *(required for auto-start)* |
| `OBSERVER_BACKEND_BASE_URL` | Backend URL reachable by Python runner | `http://127.0.0.1:${PORT}` |
| `OBSERVER_MODE` | Runner mode | `main_interview` |
| `OBSERVER_API_HOST` | Python `--serve-api` bind host | `127.0.0.1` |
| `OBSERVER_API_PORT` | Python `--serve-api` bind port | `8090` |
| `OBSERVER_API_SECRET` | Python API secret; falls back to `SCREEN_INTELLIGENCE_API_SECRET` | fallback |
| `OBSERVER_LIVEKIT_URL` | Optional WS override passed to runner | empty |
| `OBSERVER_STARTUP_TIMEOUT_MS` | Startup readiness timeout | `30000` |
| `OBSERVER_SHUTDOWN_TIMEOUT_MS` | Graceful stop timeout | `10000` |
| `OBSERVER_RESTART_ENABLED` | Bounded restart on unexpected exit | `true` |
| `OBSERVER_MAX_RESTARTS` | Max restart attempts | `2` |

Existing required secrets/config still used:
- `LAB_OBSERVER_SECRET` (required; observer token/status/stop auth and passed to runner via env)
- `SCREEN_INTELLIGENCE_API_SECRET` / `SCREEN_INTELLIGENCE_BASE_URL` (backend -> Python context API)
- LiveKit/VoiceKit config already required by existing join/observer token flows.

Secrets are passed to Python via child process environment (not CLI args for secrets). No secrets are returned by status endpoints.

## 5. Startup and shutdown behavior

### Startup
- Trigger: after successful real interview join with trusted `livekitRoomName`.
- Prechecks: config present, session exists, session eligible, trusted room identity present.
- Spawn: `OBSERVER_PYTHON_BIN -m app.livekit_lab_runner --session-id <canonical interview session id> --backend-url <backend> --mode main_interview --serve-api --api-host ... --api-port ...`
- Child env includes `LAB_OBSERVER_SECRET`, `LAB_OBSERVER_MODE`, `SCREEN_INTELLIGENCE_*`, session/backend values.
- Readiness: waits for runner JSON stdout `status":"running"` as startup evidence (bounded timeout). No fake readiness.
- Join remains successful even if observer start fails.

### Shutdown
- Graceful: sets stopRequested, sends `SIGTERM`, waits for exit up to `OBSERVER_SHUTDOWN_TIMEOUT_MS`.
- Force fallback: after timeout, uses Windows `taskkill /T /F` (Windows) or `SIGKILL` fallback.
- Idempotent: repeated stop calls return safe stopped result.
- Backend shutdown: server handles `SIGINT`/`SIGTERM`, stops reconcile timer, calls `shutdownAll()` before exit.

## 6. Idempotency and crash recovery

- Per-session in-memory lock prevents duplicate simultaneous startups.
- If a process is already starting/ready/running for a session, new start requests return `already_running` / no duplicate spawn.
- Duplicate join requests do not spawn a second observer for same session.
- Bounded restart: unexpected exit while session is still eligible can restart up to `OBSERVER_MAX_RESTARTS` (delay/backoff). No infinite restart loop.
- Explicit stop / completed / expired sessions do not restart.
- Backend restart recovery: in-memory process handles are lost; status reconciliation marks stale persisted running/starting/ready as `failed` with `backend_restart_lost_process` when eligible (or `stopped` when terminal). A next eligible join/start request can start a fresh observer. Session-persisted observer status is used for visibility (not as sole truth of process liveness).

## 7. Security considerations

- No observer tokens or shared secrets exposed to frontend.
- Observer token issuance remains observer-secret protected and fail-closed (Phase 5B behavior preserved).
- Trusted room identity remains required; no unverified JWT payload decode.
- No OS process spawn in HTTP controllers.
- Child process secrets passed via environment, not CLI args.
- Stdout/stderr diagnostics are redacted for obvious token/secret patterns before buffering.
- Safe status endpoint includes only non-secret runtime fields (state, pid, timestamps, counters, error category).
- Candidate join is not blocked by optional observer failure.

## 8. Automated test results

### Backend (Node test runner)
Command:
```powershell
cd "C:\Users\INT\Desktop\AI video inerview\HireBot_AI_Interview_Lab_Backend"
node --test --test-concurrency=1
```

Result: **PASS** — `34 tests, 0 failed`.

Includes existing Phase 5B observer tests and new Phase 5C orchestration tests covering:
- missing room identity (no start)
- missing config (fail closed)
- startup/readiness (real stdout "running" evidence)
- duplicate start prevention
- startup timeout -> degraded (no fake ready)
- stop/idempotent stop
- no restart after explicit stop
- spawn failure handling
- completed-session rejection
- concurrent startup requests
- safe runtime status (no secret leakage)

### Python (pytest, selected relevant suites)
Command:
```powershell
cd "C:\Users\INT\Desktop\AI video inerview\HireBot_Screen_Intelligence"
.\.venv\Scripts\python.exe -m pytest tests/test_livekit_lab_runner.py tests/test_observation_store_and_context.py tests/test_service.py tests/test_service_phase3d.py -q
```

Result: **PASS (observed by pytest dots, no failures/errors shown)** — 39 tests collected/executed (`.......................................`), exit code 0. A deprecation warning from Starlette/AnyIO was shown (pre-existing environment warning).

Note: I did not modify Python runtime code in this phase; Phase 5B runner/main-interview support was already present in working tree.

## 9. Runtime validation evidence

**Not executed (pending real credentials/environment).**

No real VoiceKit/LiveKit/browser/screen-share runtime validation was run in this environment. Therefore this report does not claim:
- real LiveKit room join by observer,
- actual screen-share frames received,
- Vision observations produced from a real interview.

This is the remaining runtime-validation gap for a COMPLETE verdict.

## 10. Known limitations

- In-memory process registry is process-local; after backend restart, a previously managed child process cannot be reattached (it is marked stale/lost-process on status reconciliation). A next eligible start/join can relaunch.
- `OBSERVER_API_PORT` is a single configured port (default 8090). This implementation assumes one active observer/API instance per configured backend environment; multiple simultaneous real interviews would require port allocation / multi-instance strategy.
- Readiness is based on runner JSON output (`running`/`active`) rather than a deep LiveKit participant-state probe. Status distinguishes process-ready/running from source-active/frame evidence, but not a separate "LiveKit participant joined" proof.
- Expiry is detected by session-window evaluation and periodic reconcile; if no process is tracked (e.g., after backend restart) an orphaned external process cannot be force-stopped by this service.
- Frontend was not changed; no candidate-facing observer status UI was added.

## 11. Exact manual commands required for validation

### Backend tests
```powershell
cd "C:\Users\INT\Desktop\AI video inerview\HireBot_AI_Interview_Lab_Backend"
node --test --test-concurrency=1
```

### Python tests (venv)
```powershell
cd "C:\Users\INT\Desktop\AI video inerview\HireBot_Screen_Intelligence"
.\.venv\Scripts\python.exe -m pytest tests/test_livekit_lab_runner.py tests/test_observation_store_and_context.py tests/test_service.py tests/test_service_phase3d.py -q
```

### Real runtime validation (requires real VoiceKit/LiveKit creds)
1. Configure backend `.env` (real VoiceKit/LiveKit + observer config):
   - `LIVEKIT_EXTERNAL_SERVER`, `VYOM_API_KEY`, `LIVEKIT_USER_ID`, `LIVEKIT_WEBRTC_INTERVIEW_ASSISTANT_ID`
   - `LIVEKIT_WS_URL` (or `LIVEKIT_URL`), `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`
   - `LAB_OBSERVER_SECRET`
   - `SCREEN_INTELLIGENCE_BASE_URL=http://127.0.0.1:8090`, `SCREEN_INTELLIGENCE_API_SECRET`
   - `OBSERVER_PYTHON_BIN=python` (or venv python path)
   - `OBSERVER_PYTHON_PROJECT_DIR=C:\Users\INT\Desktop\AI video inerview\HireBot_Screen_Intelligence`
   - `OBSERVER_BACKEND_BASE_URL=http://127.0.0.1:4010`
   - `OBSERVER_MODE=main_interview`
2. Start backend:
   ```powershell
   cd "C:\Users\INT\Desktop\AI video inerview\HireBot_AI_Interview_Lab_Backend"
   npm run dev
   ```
3. Start frontend (lab) and open/create a real AI interview session.
4. Join the real interview from browser.
5. Confirm backend logs show observer start request (no secrets) and status endpoint shows runtime starting/ready.
6. Check observer runtime status (observer-secret protected):
   ```powershell
   curl -H "x-lab-observer-secret: <LAB_OBSERVER_SECRET>" http://127.0.0.1:4010/api/ai-video-interview/observer/session/<SESSION_ID>/status
   ```
7. Confirm Python observer process is running and emits `status":"running"` / `status":"active"` lines.
8. Share screen in the real interview room.
9. Confirm `source_active`/`frames_received`/`observations_produced` increase in runtime status or runner logs.
10. Confirm screen context endpoint returns canonical observation context for the mapped session.
11. Stop screen share, then end/finalize interview.
12. Confirm observer process exits and status becomes stopped.

## 12. Remaining blockers

- **Real runtime validation blocked in this environment**: no real VoiceKit/LiveKit credentials/session were available to prove automatic observer join, screen-share frame ingestion, and Vision observation generation in a live real interview.
- **Room identity trust depends on existing Phase 5B contract**: if VoiceKit/LiveKit does not expose a trusted room identity source, observer start remains fail-closed by design.

**VERDICT: PARTIALLY COMPLETE — code implemented, runtime validation pending.**