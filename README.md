# HireBot interview backend

## Screen lab without VoiceKit

Use Node 24.15+ for the two repositories. Run `npm ci` and `npm run dev` in each.
Open http://localhost:5173/screen-lab. Live analysis is selected by default.
Local lab access requires a loopback connection from localhost or 127.0.0.1 on
port 5173 and is disabled in production. The model key stays on the backend.

Simulation uses a fixed SQL example. Live analysis requires a funded
`VISION_API_KEY` or `OPENAI_API_KEY`. Configure `VISION_MODEL` and
`VISION_API_BASE_URL` for an OpenAI-compatible chat completions endpoint with
image and JSON support. Only use trusted providers and approved screen content.
Restart sharing after resolving a permanent provider error.

## Follow one screenshot through the backend

1. The consenting browser opens `POST /api/screen/events`. The server sends status updates over this open HTTP response (server-sent events). Live interview sharing immediately invokes the Start handler.
2. A Start tool call creates a run ID. The browser takes one picture immediately, then checks every `SCREEN_CAPTURE_INTERVAL_MS` milliseconds (default 1000, allowed 1000–60000). Restart the backend after changing the value.
3. `src/routes/screen.js` checks the interview token, active run ID and increasing frame number. `POST /api/screen/frames` accepts a JPEG up to 3 MiB. HTTP 202 means accepted, not yet analyzed.
4. `src/services/screen/analysis.js` analyzes up to two live frames concurrently and keeps only the latest waiting frame. A newer image replaces the waiting one. `vision.js` combines the image, practical task, recent observations and answers using `src/prompt/screenAnalysis.js`.
5. `store.js` saves observations, summaries and questions in SQLite at `data/screen.sqlite`. They persist until manually removed. This service keeps image bytes in memory only. Interview recordings and provider retention are separate.
6. `controls.js` handles tools for both the developer lab and the voice webhook. Stop cancels work and expires ready questions. Closing the control connection also stops analysis. An idle run expires after 35 seconds or three configured intervals, whichever is longer.

Use one Node process for the prototype. After a server restart, reconnect the screen and start analysis again.

## Live practical interviews

Start a new session with the practical plan. Share a sample window. The browser sends share start, question availability and stop notices over LiveKit `lk.chat`. Confirm readiness aloud if the deployed assistant does not accept text. The assistant must have all three POST tools attached and receive the interview prompt and session ID. Existing sessions retain their saved plans.

The backend starts analysis immediately on a practical share. VoiceKit Start reuses that run. Disconnecting stops active processing. A proxy must close upstream event streams when the browser disconnects. Unchanged frames can be skipped for up to 15 seconds.

## Register the three VoiceKit tools

Match `webhook_received` and `webhook_finished` by request ID. Check for HTTP 200 and a `tool` line with `source=webhook` for each tool. A 401 means authentication failed, a 404 can indicate an unknown tool or inactive session, and 405 requires POST. Delivery to VoiceKit does not prove playback. Verify spoken content against the assistant transcript.

VoiceKit is the only interviewer voice. The browser sends a readiness notification over LiveKit chat. VoiceKit calls get_screen_question at a pause and speaks the returned question. The browser never reads questions aloud.

The backend terminal prints one timestamped JSON line per screen tool invocation reaching the controls, accepted screenshot (at most once per second by default), and newly saved question. Match events by the shortened session ID and frame number. Question text appears in logs, so treat terminal output as interview data. Screenshot bytes and candidate answers are excluded.

All three use POST under `/api/ai-video-interview/webhook/`. Configure each tool in the assistant with the corresponding path below. For a single local interview set `VOICEKIT_SCREEN_PROTOTYPE=true` and restart the backend. Send empty POSTs with no custom headers, parameters or body. Anyone with the URL can control analysis and retrieve questions. The backend selects the only consenting interview sharing a screen and returns 409 for multiple shares. Production disables this mode.

For authenticated mode supply `X-Voicekit-Webhook-Secret` from the server-side `VOICEKIT_WEBHOOK_SECRET` setting. Never put it in frontend code.

| Tool and path suffix | When to call | Outcome |
| --- | --- | --- |
| `start_screen_analysis` | After the candidate starts sharing | Returns active and intervalMs. If active is false, wait for sharing and retry. |
| `get_screen_question` | At a conversation break | Read guidance.action. Speak guidance.question only on ask. On wait, allow more time. |
| `stop_screen_analysis` | When the task ends | Returns active false. Screen sharing continues. |

In authenticated mode send JSON with `session_id` from the interview metadata. For the question tool also supply a unique `turn_id`, reusing it on retries. Include optional `candidate_answer` and confirm the last question actually spoken using `spoken_question_id`. A prepared question expires after 90 seconds. The previous `voicekit-guidance` URL remains an alias for the question tool.

The local panel calls `POST /api/screen/tools/<tool>` with the lab session ID instead of a VoiceKit secret. This route is restricted to the local development origin and cannot control candidate sessions. Run `npm test` for the API tests.

## Full interview with VoiceKit

Self-running local backend for the AI video interview flow. It uses the **real VoiceKit REST API** to mint a LiveKit token (same contract as production: `POST /api/web-call/get-token` with `Authorization: Bearer $VYOM_API_KEY`), then serves the frontend interview flow with local JSON/file storage.

## What is real vs local

- Real: VoiceKit token mint (`voicekitClient.js`), LiveKit room token returned to frontend, prompt/metadata sent to VoiceKit assistant.
- Local: session store (`data/sessions.json`), uploads (`uploads/`), no MongoDB, no S3, no tenant auth.

## Setup

```bash
npm install
copy .env.example .env
# Fill in the VoiceKit and LiveKit settings described below before starting.
npm run dev
```

### Backend settings

Keep credentials in the backend `.env`. Copy the example only on first setup.

| Setting | Purpose |
| --- | --- |
| `PORT`, `FRONTEND_BASE_URL` | Backend listener and the frontend address used to build interview links. |
| `LIVEKIT_EXTERNAL_SERVER`, `VYOM_API_KEY` | VoiceKit REST address and bearer credential used to request interview tokens. |
| `LIVEKIT_USER_ID`, `LIVEKIT_WEBRTC_INTERVIEW_ASSISTANT_ID` | Select the VoiceKit user and interviewer for the call. |
| `LIVEKIT_URL` | LiveKit WebSocket address returned to the browser with its room token. |
| `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` | Optional pair for checking the token issuer and signature before using its room name. |
| `RECRUITER_NAME`, `COMPANY_NAME` | Interviewer persona and default company for sessions. |
| `VISION_API_KEY` | Authorizes screenshot analysis for observations, summaries and questions. |
| `VOICEKIT_WEBHOOK_SECRET` | Shared secret checked on authenticated tool requests. |
| `VOICEKIT_SCREEN_PROTOTYPE` | Defaults to false. Enabling it outside production allows anonymous control and retrieval of questions and summaries for a single sharing interview. |

Optional overrides include `VISION_API_BASE_URL` (default `https://api.openai.com/v1`), `VISION_MODEL` (default `gpt-4.1-mini`), `SCREEN_CAPTURE_INTERVAL_MS` (default 1000) and `SCREEN_DB_PATH` (default `data/screen.sqlite`). Existing deployments can still use `LIVEKIT_WS_URL` in place of `LIVEKIT_URL` or `LIVEKIT_DEFAULT_ASSISTANT_ID` when the dedicated assistant ID is absent.

Server: `http://localhost:4010`

## Endpoints

- `GET /api/health`
- `POST /api/lab/sessions` — create demo session (returns token + interview URL)
- `GET /api/lab/sessions` — list local sessions
- `GET /api/ai-video-interview/session/:token`
- `POST /api/ai-video-interview/join/:token` (mints real VoiceKit/LiveKit token)
- `POST /api/ai-video-interview/complete/:token` (multipart fallback)
- `POST /api/ai-video-interview/upload/init/:token`
- `PUT /api/ai-video-interview/upload/chunk/:token/:uploadId/:index`
- `GET /api/ai-video-interview/upload/status/:token/:uploadId`
- `POST /api/ai-video-interview/upload/finalize/:token/:uploadId`
- `DELETE /api/ai-video-interview/upload/:token/:uploadId`

## Create a session manually

```bash
curl -X POST http://localhost:4010/api/lab/sessions ^
  -H "Content-Type: application/json" ^
  -d "{\"candidateName\":\"Demo Candidate\",\"jobTitle\":\"Backend Engineer\",\"companyName\":\"HireBot Lab\",\"questions\":[\"Tell me about yourself.\",\"Explain a system you built.\"]}"
```

Use the returned `interviewUrl` in the frontend.

## Notes

- Do not commit real secrets. `.env` is local only.
- Production has Mongo/tenant/S3/workflow guards; this lab intentionally removes them for isolated testing.
- The VoiceKit assistant behavior (speech, transcription, end-call tool) is controlled by the VoiceKit assistant config + the prompt metadata sent by this backend.
