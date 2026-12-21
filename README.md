# HireBot AI Interview Lab — Backend (Real VoiceKit/LiveKit)

Self-running local backend for the AI video interview flow. It uses the **real VoiceKit REST API** to mint a LiveKit token (same contract as production: `POST /api/web-call/get-token` with `Authorization: Bearer $VYOM_API_KEY`), then serves the frontend interview flow with local JSON/file storage.

## What is real vs local

- Real: VoiceKit token mint (`voicekitClient.js`), LiveKit room token returned to frontend, prompt/metadata sent to VoiceKit assistant.
- Local: session store (`data/sessions.json`), uploads (`uploads/`), no MongoDB, no S3, no tenant auth.

## Setup

```bash
npm install
copy .env.example .env
# fill VYOM_API_KEY, LIVEKIT_USER_ID, LIVEKIT_WEBRTC_INTERVIEW_ASSISTANT_ID, LIVEKIT_WS_URL
npm run dev
```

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

## Independent LiveKit Lab (Phase 3C-B, no VoiceKit)

This is a separate lab workflow for testing screen-share publication to a LiveKit room and a Python observer receiver. It does **not** use VoiceKit and does **not** start the AI interview flow.

### Required env (server-side only)

- LIVEKIT_URL - LiveKit websocket URL (e.g. wss://<project>.livekit.cloud)
- LIVEKIT_API_KEY - LiveKit API key (server-side only)
- LIVEKIT_API_SECRET - LiveKit API secret (server-side only)
- LAB_OBSERVER_SECRET - shared secret required for observer-token endpoint

Never expose LIVEKIT_API_KEY / LIVEKIT_API_SECRET to the frontend or browser.

### Endpoints

- POST /api/lab/livekit/sessions - creates an independent lab session/room and returns candidate connection info (token + wsUrl + roomName + identity). Observer credentials are NOT returned.
- POST /api/lab/livekit/sessions/:sessionId/candidate-token - mints a fresh candidate token for an existing lab session.
- GET /api/lab/livekit/sessions/:sessionId/observer-token - returns observer token for the Python service. Requires header x-lab-observer-secret: <LAB_OBSERVER_SECRET>.
- GET /api/lab/livekit/sessions - lists lab sessions (metadata only).

### Token permissions

Candidate token:
- can join only the designated room
- can publish camera/microphone/screen-share tracks
- cannot admin rooms

Observer token:
- can join only the designated room
- can subscribe
- cannot publish audio/video/screen-share/data
- unique identity separate from candidate
- short-lived

### Tests

`ash
npm test
`

Uses Node's built-in test runner (
ode --test).
