'use strict';

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { getSessionByToken, saveSession, createSession, listSessions } = require('./sessionStore');
const { buildQuestionPlan } = require('../prompt/aiVideoQuestions');
const { buildWebrtcInterviewContext } = require('../prompt/aiVideoPrompt');
const { evaluateSessionWindow } = require('../prompt/aiVideoSessionPolicy');
const voicekit = require('../voicekit/voicekitClient');

const UPLOAD_ROOT = path.join(__dirname, '..', '..', 'uploads');
const CHUNK_SIZE = 1024 * 1024;

function ensureDir(dir) { fs.mkdirSync(dir, { recursive: true }); }

function sessionPayload(session) {
  return {
    success: true,
    candidateId: session.candidateId,
    candidateName: session.candidateName,
    jobTitle: session.jobTitle,
    roomId: session.roomId,
    mustSkills: session.mustSkills || [],
    goodSkills: session.goodSkills || [],
    status: session.status,
    expiresAt: session.expiresAt,
    mode: 'webrtc',
    meetUrl: null,
    companyName: session.companyName || null,
    hiringClientName: session.hiringClientName || null,
  };
}

function requireSession(token) {
  const session = getSessionByToken(token);
  if (!session) {
    const err = new Error('Invalid or expired interview link.');
    err.statusCode = 403;
    err.code = 'INVALID_TOKEN';
    throw err;
  }
  const window = evaluateSessionWindow({
    expiresAt: session.expiresAt,
    started_at: session.startedAt,
    status: session.status,
  }, new Date());
  if (!window.ok) {
    const err = new Error('This interview link has expired.');
    err.statusCode = 403;
    err.code = 'AI_INTERVIEW_SESSION_EXPIRED';
    throw err;
  }
  return session;
}

function ensurePlan(session) {
  if (session.questionPlan && Array.isArray(session.questionPlan.questions) && session.questionPlan.questions.length) {
    return session.questionPlan;
  }
  const bank = session.questionBank && session.questionBank.length ? session.questionBank : [
    'Tell me about yourself and your relevant experience for this role.',
    'Walk me through a challenging technical problem you solved recently.',
    'How do you approach debugging when something breaks in production?',
    'What interests you about this role and what would you bring to it?',
  ];
  const plan = buildQuestionPlan({ bank, candidateId: session.candidateId, source: 'ai-round', now: new Date() });
  if (!plan) {
    const err = new Error('This role has no saved AI-interview questions yet. Add them before inviting the candidate.');
    err.statusCode = 409;
    err.code = 'AI_INTERVIEW_QUESTIONS_NOT_READY';
    throw err;
  }
  session.questionPlan = plan;
  session.updatedAt = new Date().toISOString();
  saveSession(session);
  return plan;
}

async function joinSession(token) {
  const session = requireSession(token);
  if (session.status === 'completed') {
    const err = new Error('This interview has already been completed.');
    err.statusCode = 409;
    err.code = 'AI_INTERVIEW_ALREADY_COMPLETED';
    throw err;
  }
  const plan = ensurePlan(session);
  const companyName = session.companyName || process.env.COMPANY_NAME || '';
  const hiringClientName = session.hiringClientName || '';
  const context = buildWebrtcInterviewContext({ session, plan, companyName, hiringClientName, env: process.env });

  // Real VoiceKit token mint
  const assistantId = process.env.LIVEKIT_WEBRTC_INTERVIEW_ASSISTANT_ID || process.env.LIVEKIT_DEFAULT_ASSISTANT_ID;
  const userId = process.env.LIVEKIT_USER_ID;
  const metadata = {
    context: {
      ...context.metadata.context,
      session_id: session.id,
      room_id: session.roomId,
      question_count: plan.questions.length,
      // Screen-aware interview intelligence mapping (same session key; room may differ from lab session).
      screen_observation_session_id: session.id,
      screen_context_tool_endpoint: `/api/lab/livekit/sessions/${session.id}/interview/context-tool`,
      screen_context_note: 'If a screen-context tool/webhook is configured in VoiceKit, fetch this session context and ask one grounded follow-up when relevant.',
      // Some VoiceKit deployments read base_prompt at top-level metadata; include both for lab robustness.
      base_prompt: context.interviewPrompt,
      interview_prompt: context.interviewPrompt,
    },
  };
  const voicekitResponse = await voicekit.getToken({ userId, assistantId, metadata });
  const livekitToken = voicekitResponse?.data?.token || voicekitResponse?.token || voicekitResponse?.access_token;
  if (!livekitToken) {
    const err = new Error('VoiceKit did not return a LiveKit token.');
    err.statusCode = 502;
    err.code = 'VOICEKIT_INVALID_RESPONSE';
    throw err;
  }
  const wsUrl = process.env.LIVEKIT_WS_URL || process.env.LIVEKIT_URL || '';
  if (!wsUrl) {
    const err = new Error('LIVEKIT_WS_URL (or LIVEKIT_URL) is required.');
    err.statusCode = 500;
    err.code = 'LIVEKIT_URL_MISSING';
    throw err;
  }

  // Extract room name from LiveKit JWT payload for screen-observation session mapping.
  // This does not verify the token; it only reads the claim for internal mapping.
  let livekitRoomName = null;
  try {
    const parts = String(livekitToken).split('.');
    if (parts.length >= 2) {
      const payload = JSON.parse(Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
      livekitRoomName = payload?.video?.room || payload?.room || null;
    }
  } catch {
    // Non-fatal: room mapping is best-effort.
  }

  session.status = 'in-progress';
  session.startedAt = session.startedAt || new Date().toISOString();
  session.updatedAt = new Date().toISOString();
  if (livekitRoomName) session.livekitRoomName = String(livekitRoomName);
  session.voicekitSessionId = session.id; // explicit mapping: AI interview session == screen observation session key
  saveSession(session);

  return {
    success: true,
    token: livekitToken,
    wsUrl,
    roomName: livekitRoomName || null,
    screenObservationSessionId: session.id,
    candidateName: session.candidateName,
    jobTitle: session.jobTitle,
    companyName: companyName || null,
    hiringClientName: hiringClientName || null,
  };
}

function uploadDir(session) { return path.join(UPLOAD_ROOT, session.tokenHash); }
function metaPath(session, uploadId) { return path.join(uploadDir(session), `${uploadId}.json`); }
function chunkPath(session, uploadId, index) { return path.join(uploadDir(session), `${uploadId}.chunk.${index}`); }

function initUpload(token, body) {
  const session = requireSession(token);
  const totalBytes = Number(body.totalBytes);
  if (!Number.isInteger(totalBytes) || totalBytes < 1) throw Object.assign(new Error('totalBytes out of range.'), { statusCode: 400 });
  const requestedChunkSize = Number(body.chunkSize) || CHUNK_SIZE;
  const chunkSize = Math.max(256 * 1024, Math.min(2 * 1024 * 1024, Math.floor(requestedChunkSize)));
  const totalChunks = Math.ceil(totalBytes / chunkSize);
  const recordingId = body.recordingId ? String(body.recordingId) : null;
  ensureDir(uploadDir(session));
  // Reuse existing upload for same recording
  for (const f of fs.existsSync(uploadDir(session)) ? fs.readdirSync(uploadDir(session)) : []) {
    if (!f.endsWith('.json')) continue;
    const meta = JSON.parse(fs.readFileSync(path.join(uploadDir(session), f), 'utf8'));
    if (recordingId && meta.recordingId === recordingId && meta.totalBytes === totalBytes && meta.chunkSize === chunkSize) {
      const received = [];
      for (let i = 0; i < meta.totalChunks; i++) if (fs.existsSync(chunkPath(session, meta.uploadId, i))) received.push(i);
      return { uploadId: meta.uploadId, chunkSize: meta.chunkSize, totalChunks: meta.totalChunks, received, totalBytes: meta.totalBytes, resumed: true };
    }
  }
  const uploadId = crypto.randomBytes(12).toString('hex');
  const meta = { uploadId, recordingId, totalBytes, chunkSize, totalChunks, mimeType: body.mimeType || 'video/webm', createdAt: new Date().toISOString() };
  fs.writeFileSync(metaPath(session, uploadId), JSON.stringify(meta, null, 2));
  return { uploadId, chunkSize, totalChunks, received: [], totalBytes, resumed: false };
}

function putChunk(token, uploadId, index, buffer) {
  const session = requireSession(token);
  const metaFile = metaPath(session, uploadId);
  if (!fs.existsSync(metaFile)) throw Object.assign(new Error('Upload not found; start the upload again.'), { statusCode: 404, code: 'AI_UPLOAD_NOT_FOUND' });
  const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
  const i = Number(index);
  if (!Number.isInteger(i) || i < 0 || i >= meta.totalChunks) throw Object.assign(new Error('Chunk index out of range.'), { statusCode: 400 });
  ensureDir(uploadDir(session));
  fs.writeFileSync(chunkPath(session, uploadId, i), buffer);
  return { uploadId, index: i };
}

function uploadStatus(token, uploadId) {
  const session = requireSession(token);
  const metaFile = metaPath(session, uploadId);
  if (!fs.existsSync(metaFile)) throw Object.assign(new Error('Upload not found; start the upload again.'), { statusCode: 404, code: 'AI_UPLOAD_NOT_FOUND' });
  const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
  const received = [];
  for (let i = 0; i < meta.totalChunks; i++) if (fs.existsSync(chunkPath(session, uploadId, i))) received.push(i);
  return { uploadId, chunkSize: meta.chunkSize, totalChunks: meta.totalChunks, received, totalBytes: meta.totalBytes };
}

function abortUpload(token, uploadId) {
  const session = requireSession(token);
  const dir = uploadDir(session);
  if (!fs.existsSync(dir)) return;
  for (const f of fs.readdirSync(dir)) {
    if (f.startsWith(`${uploadId}.`)) fs.rmSync(path.join(dir, f), { force: true });
  }
}

async function finalizeUpload(token, uploadId, { transcriptText = '' } = {}) {
  const session = requireSession(token);
  const metaFile = metaPath(session, uploadId);
  if (!fs.existsSync(metaFile)) throw Object.assign(new Error('Upload not found; start the upload again.'), { statusCode: 404, code: 'AI_UPLOAD_NOT_FOUND' });
  const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
  const missing = [];
  for (let i = 0; i < meta.totalChunks; i++) if (!fs.existsSync(chunkPath(session, uploadId, i))) missing.push(i);
  if (missing.length) {
    const err = new Error(`Incomplete upload (${meta.totalChunks - missing.length}/${meta.totalChunks} chunks).`);
    err.statusCode = 409;
    err.code = 'AI_UPLOAD_INCOMPLETE';
    err.received = [];
    for (let i = 0; i < meta.totalChunks; i++) if (!missing.includes(i)) err.received.push(i);
    throw err;
  }
  const outName = `${session.id}-${uploadId}.webm`;
  const outPath = path.join(uploadDir(session), outName);
  const out = fs.createWriteStream(outPath);
  for (let i = 0; i < meta.totalChunks; i++) {
    const buf = fs.readFileSync(chunkPath(session, uploadId, i));
    out.write(buf);
  }
  await new Promise((resolve, reject) => { out.end(resolve); out.on('error', reject); });
  // cleanup chunks
  for (let i = 0; i < meta.totalChunks; i++) fs.rmSync(chunkPath(session, uploadId, i), { force: true });
  fs.rmSync(metaFile, { force: true });

  session.status = 'completed';
  session.completedAt = new Date().toISOString();
  session.updatedAt = new Date().toISOString();
  session.result = {
    videoPath: outPath,
    transcriptText: String(transcriptText || ''),
    score: 0,
    verdict: 'Hold',
  };
  saveSession(session);

  return {
    success: true,
    score: 0,
    verdict: 'Hold',
    videoS3Key: null,
    transcriptS3Key: null,
  };
}

async function completeLegacy(token, { videoBuffer, transcriptText }) {
  const session = requireSession(token);
  if (session.status === 'completed' && session.result) {
    return { success: true, score: session.result.score || 0, verdict: session.result.verdict || 'Hold' };
  }
  ensureDir(uploadDir(session));
  let outPath = null;
  if (videoBuffer && videoBuffer.length) {
    outPath = path.join(uploadDir(session), `${session.id}-legacy.webm`);
    fs.writeFileSync(outPath, videoBuffer);
  }
  session.status = 'completed';
  session.completedAt = new Date().toISOString();
  session.updatedAt = new Date().toISOString();
  session.result = { videoPath: outPath, transcriptText: String(transcriptText || ''), score: 0, verdict: 'Hold' };
  saveSession(session);
  return { success: true, score: 0, verdict: 'Hold' };
}

function assertObserverSecret(providedSecret) {
  const livekitLab = require('./livekitLabService');
  return livekitLab.assertObserverSecret(providedSecret);
}

async function issueObserverTokenForInterview(token, providedSecret) {
  const livekitLab = require('./livekitLabService');
  assertObserverSecret(providedSecret);
  const session = requireSession(token);
  const roomName = session.livekitRoomName;
  if (!roomName) {
    const err = new Error('LiveKit room name is not known for this interview session yet. Join the interview first.');
    err.statusCode = 409;
    err.code = 'LIVEKIT_ROOM_UNKNOWN';
    throw err;
  }
  const config = livekitLab.getLiveKitConfig();
  const { AccessToken, TrackSource } = require('livekit-server-sdk');
  const observerIdentity = `observer-${session.id}`;
  const at = new AccessToken(config.apiKey, config.apiSecret, {
    identity: observerIdentity,
    name: 'screen-intelligence-observer',
    ttl: 10 * 60,
    metadata: JSON.stringify({ role: 'observer', interviewSessionId: session.id }),
  });
  at.addGrant({
    roomJoin: true,
    room: roomName,
    canPublish: false,
    canSubscribe: true,
    canPublishData: false,
  });
  const observerToken = await at.toJwt();
  return {
    success: true,
    sessionId: session.id,
    interviewSessionId: session.id,
    screenObservationSessionId: session.id,
    roomName,
    observer: {
      identity: observerIdentity,
      token: observerToken,
      wsUrl: config.wsUrl,
    },
  };
}

module.exports = {
  sessionPayload,
  requireSession,
  joinSession,
  initUpload,
  putChunk,
  uploadStatus,
  abortUpload,
  finalizeUpload,
  completeLegacy,
  createSession,
  listSessions,
  assertObserverSecret,
  issueObserverTokenForInterview,
};
