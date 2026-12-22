'use strict';

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { getSessionByToken, getSessionById, saveSession, createSession, listSessions } = require('./sessionStore');
const { buildQuestionPlan } = require('../prompt/aiVideoQuestions');
const { buildWebrtcInterviewContext } = require('../prompt/aiVideoPrompt');
const { evaluateSessionWindow } = require('../prompt/aiVideoSessionPolicy');
const voicekit = require('../voicekit/voicekitClient');
const { resolveTrustedLivekitRoomIdentity } = require('../voicekit/livekitRoomIdentity');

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

function getLiveKitConfigForObserver() {
  const livekitLab = require('./livekitLabService');
  return livekitLab.getLiveKitConfig();
}

function resolveRoomIdentityForJoin({ voicekitResponse, livekitToken }) {
  // Prefer verified LiveKit JWT room claim (signed by our LiveKit project secret).
  // Fall back to trusted VoiceKit server response room_name when present.
  // Never decode JWT payload without verification.
  let config = null;
  try {
    config = getLiveKitConfigForObserver();
  } catch {
    config = null;
  }
  return resolveTrustedLivekitRoomIdentity({
    voicekitResponse,
    livekitToken,
    livekitApiKey: config ? config.apiKey : null,
    livekitApiSecret: config ? config.apiSecret : null,
  });
}

function isObservationEligibleStatus(status) {
  return status === 'requested' || status === 'in-progress';
}

function requireSessionForObserver(sessionId) {
  const session = getSessionById(sessionId);
  if (!session) {
    const err = new Error('Interview session not found.');
    err.statusCode = 404;
    err.code = 'INTERVIEW_SESSION_NOT_FOUND';
    throw err;
  }
  const window = evaluateSessionWindow({
    expiresAt: session.expiresAt,
    started_at: session.startedAt,
    status: session.status,
  }, new Date());
  if (!window.ok || session.status === 'expired') {
    const err = new Error('This interview session has expired.');
    err.statusCode = 409;
    err.code = 'AI_INTERVIEW_SESSION_EXPIRED';
    throw err;
  }
  if (session.status === 'completed') {
    const err = new Error('This interview session has already completed.');
    err.statusCode = 409;
    err.code = 'AI_INTERVIEW_ALREADY_COMPLETED';
    throw err;
  }
  if (!isObservationEligibleStatus(session.status)) {
    const err = new Error('Interview session is not eligible for observation.');
    err.statusCode = 409;
    err.code = 'INTERVIEW_SESSION_NOT_OBSERVABLE';
    throw err;
  }
  return session;
}

function getCanonicalObserverMapping(session) {
  return {
    interviewSessionId: session.id,
    voicekitSessionId: session.voicekitSessionId || null,
    livekitRoomName: session.livekitRoomName || null,
    livekitRoomSid: session.livekitRoomSid || null,
    screenObservationSessionId: session.screenObservationSessionId || session.id,
    observerStatus: session.observerStatus || 'idle',
    observerStartedAt: session.observerStartedAt || null,
    observerLastSeenAt: session.observerLastSeenAt || null,
    createdAt: session.createdAt || null,
    updatedAt: session.updatedAt || null,
  };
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
      // Canonical screen-observation mapping (main interview session is authoritative).
      screen_observation_session_id: session.screenObservationSessionId || session.id,
      // Corrected server-side context endpoint (observer-secret protected). No VoiceKit injection claimed.
      screen_context_tool_endpoint: `/api/ai-video-interview/observer/session/${session.id}/screen-context`,
      screen_context_note: 'Server-side observer context endpoint. Requires observer auth; not a browser endpoint and not auto-injected into VoiceKit.',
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

  // Trusted room identity only. Never decode JWT payload without verification.
  let roomIdentity = { roomName: null, roomSid: null, source: null, verified: false, unavailableReason: 'not_resolved' };
  try {
    roomIdentity = resolveRoomIdentityForJoin({ voicekitResponse, livekitToken });
  } catch (err) {
    // Mismatch is a hard error; do not guess.
    if (err && err.code === 'LIVEKIT_ROOM_IDENTITY_MISMATCH') throw err;
    roomIdentity = { roomName: null, roomSid: null, source: null, verified: false, unavailableReason: 'resolution_error' };
  }

  session.status = 'in-progress';
  session.startedAt = session.startedAt || new Date().toISOString();
  session.updatedAt = new Date().toISOString();
  session.voicekitSessionId = session.voicekitSessionId || session.id;
  session.screenObservationSessionId = session.screenObservationSessionId || session.id;
  if (roomIdentity.roomName) {
    session.livekitRoomName = String(roomIdentity.roomName);
    session.livekitRoomSid = roomIdentity.roomSid ? String(roomIdentity.roomSid) : (session.livekitRoomSid || null);
    session.observerStatus = session.observerStatus && session.observerStatus !== 'idle' ? session.observerStatus : 'ready';
  } else {
    // Fail closed for observer mapping: do not persist an unverified room name.
    session.livekitRoomName = null;
    session.livekitRoomSid = null;
    session.observerStatus = 'room_identity_unavailable';
  }
  saveSession(session);

  // Automatic observer orchestration (Phase 5C). Never block the candidate join.
  if (session.livekitRoomName) {
    try {
      const observerOrchestration = require('./observerOrchestrationService');
      observerOrchestration.requestStartForSession(session.id, { reason: 'join' }).catch((err) => {
        console.error('[observer-orchestration] start request failed:', err && err.code ? err.code : 'error');
      });
    } catch (err) {
      console.error('[observer-orchestration] start request could not be scheduled:', err && err.code ? err.code : 'error');
    }
  }

  return {
    success: true,
    token: livekitToken,
    wsUrl,
    roomName: session.livekitRoomName || null,
    screenObservationSessionId: session.screenObservationSessionId,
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

  try {
    const observerOrchestration = require('./observerOrchestrationService');
    await observerOrchestration.stopObserverForSession(session.id, { reason: 'interview_completed' });
  } catch (err) {
    console.error('[observer-orchestration] stop on finalize failed:', err && err.code ? err.code : 'error');
  }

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
  try {
    const observerOrchestration = require('./observerOrchestrationService');
    await observerOrchestration.stopObserverForSession(session.id, { reason: 'interview_completed_legacy' });
  } catch (err) {
    console.error('[observer-orchestration] stop on legacy complete failed:', err && err.code ? err.code : 'error');
  }
  return { success: true, score: 0, verdict: 'Hold' };
}

function assertObserverSecret(providedSecret) {
  const livekitLab = require('./livekitLabService');
  return livekitLab.assertObserverSecret(providedSecret);
}

function buildObserverTokenResponse(session, config, observerToken, observerIdentity) {
  return {
    success: true,
    sessionId: session.id,
    interviewSessionId: session.id,
    screenObservationSessionId: session.screenObservationSessionId || session.id,
    roomName: session.livekitRoomName,
    status: session.status,
    observer: {
      identity: observerIdentity,
      token: observerToken,
      wsUrl: config.wsUrl,
    },
  };
}

async function mintObserverTokenForSession(session) {
  const roomName = session.livekitRoomName;
  if (!roomName) {
    const err = new Error('Trusted LiveKit room identity is not available for this interview session. Observer access is blocked.');
    err.statusCode = 409;
    err.code = 'LIVEKIT_ROOM_IDENTITY_UNAVAILABLE';
    throw err;
  }
  const config = getLiveKitConfigForObserver();
  const { AccessToken } = require('livekit-server-sdk');
  const observerIdentity = `observer-${session.id}`;
  const at = new AccessToken(config.apiKey, config.apiSecret, {
    identity: observerIdentity,
    name: 'screen-intelligence-observer',
    ttl: 10 * 60,
    metadata: JSON.stringify({ role: 'observer', interviewSessionId: session.id, screenObservationSessionId: session.screenObservationSessionId || session.id }),
  });
  at.addGrant({
    roomJoin: true,
    room: roomName,
    canPublish: false,
    canSubscribe: true,
    canPublishData: false,
  });
  const observerToken = await at.toJwt();
  session.observerStatus = 'credentials_issued';
  session.observerLastSeenAt = new Date().toISOString();
  session.updatedAt = session.observerLastSeenAt;
  saveSession(session);
  return buildObserverTokenResponse(session, config, observerToken, observerIdentity);
}

async function issueObserverTokenForInterview(token, providedSecret) {
  assertObserverSecret(providedSecret);
  const session = requireSession(token);
  if (!isObservationEligibleStatus(session.status)) {
    const err = new Error('Interview session is not eligible for observer access.');
    err.statusCode = 409;
    err.code = 'INTERVIEW_SESSION_NOT_OBSERVABLE';
    throw err;
  }
  return mintObserverTokenForSession(session);
}

async function issueObserverTokenForSessionId(sessionId, providedSecret) {
  assertObserverSecret(providedSecret);
  const session = requireSessionForObserver(sessionId);
  return mintObserverTokenForSession(session);
}

function getObserverSessionStatus(sessionId, providedSecret) {
  assertObserverSecret(providedSecret);
  const session = getSessionById(sessionId);
  if (!session) {
    const err = new Error('Interview session not found.');
    err.statusCode = 404;
    err.code = 'INTERVIEW_SESSION_NOT_FOUND';
    throw err;
  }
  const window = evaluateSessionWindow({
    expiresAt: session.expiresAt,
    started_at: session.startedAt,
    status: session.status,
  }, new Date());
  const expired = !window.ok || session.status === 'expired';
  const completed = session.status === 'completed';
  const observationPermitted = !expired && !completed && isObservationEligibleStatus(session.status) && Boolean(session.livekitRoomName);

  let runtime = null;
  try {
    const observerOrchestration = require('./observerOrchestrationService');
    const runtimeStatus = observerOrchestration.getObserverRuntimeStatus(session.id);
    runtime = runtimeStatus ? runtimeStatus.observer : null;
  } catch (_err) {
    runtime = null;
  }

  return {
    success: true,
    session: {
      sessionId: session.id,
      interviewSessionId: session.id,
      screenObservationSessionId: session.screenObservationSessionId || session.id,
      status: expired ? 'expired' : session.status,
      observationPermitted,
      roomMapped: Boolean(session.livekitRoomName),
      observerStatus: session.observerStatus || 'idle',
      updatedAt: session.updatedAt || null,
      endedAt: session.completedAt || null,
    },
    runtime,
  };
}

async function getScreenContextForSessionId(sessionId, providedSecret) {
  assertObserverSecret(providedSecret);
  const session = getSessionById(sessionId);
  if (!session) {
    const err = new Error('Interview session not found.');
    err.statusCode = 404;
    err.code = 'INTERVIEW_SESSION_NOT_FOUND';
    throw err;
  }
  // Resolve via canonical mapping only; never accept arbitrary observation IDs from caller.
  const observationSessionId = session.screenObservationSessionId || session.id;
  const screenIntel = require('./screenIntelligenceLabService');
  const result = await screenIntel.getQuestionCandidateContext(observationSessionId);
  return {
    ...result,
    interviewSessionId: session.id,
    screenObservationSessionId: observationSessionId,
  };
}

async function getScreenContextForInterviewToken(token, providedSecret) {
  assertObserverSecret(providedSecret);
  const session = requireSession(token);
  const observationSessionId = session.screenObservationSessionId || session.id;
  const screenIntel = require('./screenIntelligenceLabService');
  const result = await screenIntel.getQuestionCandidateContext(observationSessionId);
  return {
    ...result,
    interviewSessionId: session.id,
    screenObservationSessionId: observationSessionId,
  };
}

async function stopObserverForSessionId(sessionId, providedSecret) {
  assertObserverSecret(providedSecret);
  const session = getSessionById(sessionId);
  if (!session) {
    const err = new Error('Interview session not found.');
    err.statusCode = 404;
    err.code = 'INTERVIEW_SESSION_NOT_FOUND';
    throw err;
  }
  const observerOrchestration = require('./observerOrchestrationService');
  const result = await observerOrchestration.stopObserverForSession(session.id, { reason: 'authorized_stop' });
  return {
    success: true,
    sessionId: session.id,
    interviewSessionId: session.id,
    screenObservationSessionId: session.screenObservationSessionId || session.id,
    observer: result,
  };
}

function assertVoicekitWebhookSecret(providedSecret) {
  const expected = String(process.env.VOICEKIT_WEBHOOK_SECRET || '').trim();
  if (!expected) {
    const err = new Error('VoiceKit webhook secret is not configured.');
    err.statusCode = 503;
    err.code = 'VOICEKIT_WEBHOOK_NOT_CONFIGURED';
    throw err;
  }
  const provided = String(providedSecret || '').trim();
  if (!provided) {
    const err = new Error('Missing VoiceKit webhook secret.');
    err.statusCode = 401;
    err.code = 'VOICEKIT_WEBHOOK_UNAUTHORIZED';
    throw err;
  }
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    const err = new Error('Invalid VoiceKit webhook secret.');
    err.statusCode = 401;
    err.code = 'VOICEKIT_WEBHOOK_UNAUTHORIZED';
    throw err;
  }
}

function getActiveInterviewSessionById(sessionId) {
  if (!sessionId) return null;
  const session = getSessionById(String(sessionId));
  if (!session) return null;
  if (session.status === 'completed' || session.status === 'expired') return null;
  return session;
}

async function getVoicekitInterviewGuidance({ body = {}, headers = {} } = {}) {
  const providedSecret = headers['x-voicekit-webhook-secret'] || headers['x-webhook-secret'] || (typeof headers.authorization === 'string' && headers.authorization.startsWith('Bearer ') ? headers.authorization.slice(7) : '');
  assertVoicekitWebhookSecret(providedSecret);

  const sessionId = String(body.session_id || body.sessionId || body.interview_session_id || body.interviewSessionId || body.screen_observation_session_id || body.screenObservationSessionId || '').trim();
  const session = getActiveInterviewSessionById(sessionId);
  if (!session) {
    const err = new Error('Active interview session not found for webhook request.');
    err.statusCode = 404;
    err.code = 'INTERVIEW_SESSION_NOT_FOUND';
    throw err;
  }

  // Only allow guidance for eligible/in-progress mapped sessions.
  const obsId = session.screenObservationSessionId || session.id;
  seedInterviewIntelligenceConfig(session);

  const currentQuestion = String(body.current_question || body.currentQuestion || '').trim().slice(0, 1000);
  const candidateAnswer = String(body.candidate_answer || body.candidateAnswer || body.latest_candidate_answer || body.transcript_text || '').trim().slice(0, 4000);

  // Persist latest candidate answer into local history (deduped) when provided by tool call.
  if (candidateAnswer) {
    const last = Array.isArray(session.transcriptHistory) ? session.transcriptHistory[session.transcriptHistory.length - 1] : null;
    if (!(last && last.role === 'candidate' && last.text === candidateAnswer)) {
      session.transcriptHistory = Array.isArray(session.transcriptHistory) ? session.transcriptHistory : [];
      session.transcriptHistory.push({ role: 'candidate', text: candidateAnswer, timestamp: new Date().toISOString(), source: 'voicekit_tool' });
      if (session.transcriptHistory.length > 60) session.transcriptHistory = session.transcriptHistory.slice(-60);
      session.updatedAt = new Date().toISOString();
      saveSession(session);
      try {
        const interviewIntel = require('./interviewIntelligenceLabService');
        interviewIntel.appendTurn(obsId, { role: 'candidate', text: candidateAnswer, source: 'voicekit_tool' });
      } catch (_err) {}
    }
  }

  const interviewIntel = require('./interviewIntelligenceLabService');
  let screenContext = null;
  try {
    const contextResult = await getScreenContextForSessionId(session.id, process.env.LAB_OBSERVER_SECRET || '');
    screenContext = contextResult && contextResult.context ? contextResult.context : null;
  } catch (_err) {
    screenContext = null; // Screen context unavailable; continue with answer/JD-based guidance.
  }

  let decisionResult = null;
  try {
    decisionResult = await interviewIntel.decideNextTurn(obsId, {
      transcriptText: candidateAnswer,
      latestCandidateAnswer: candidateAnswer,
      currentQuestion,
      skipAppend: true, // already appended/deduped above
      config: {
        jdText: session.jobSummary || '',
        roleSkills: [...(session.mustSkills || []), ...(session.goodSkills || [])],
        candidateName: session.candidateName || '',
        jobTitle: session.jobTitle || '',
      },
    });
  } catch (err) {
    // Safe fallback: do not break interview. Return no-op guidance.
    return {
      success: true,
      session_id: session.id,
      interview_session_id: session.id,
      screen_observation_session_id: obsId,
      decision: { action: 'wait', should_speak: false, question: null, reason: 'Interview intelligence unavailable; continue with normal interview flow.', confidence: 0, evidence: { screen: screenContext } },
      guidance: { action: 'wait', should_speak: false, question: null },
      screen_context_available: Boolean(screenContext && screenContext.observation),
      degraded: true,
      error_code: err && err.code ? String(err.code) : 'GUIDANCE_UNAVAILABLE',
    };
  }

  const decision = decisionResult && decisionResult.decision ? decisionResult.decision : null;
  return {
    success: true,
    session_id: session.id,
    interview_session_id: session.id,
    screen_observation_session_id: obsId,
    decision,
    guidance: decision ? {
      action: decision.action,
      should_speak: Boolean(decision.should_speak),
      question: decision.question || null,
      reason: decision.reason || null,
      confidence: typeof decision.confidence === 'number' ? decision.confidence : null,
    } : null,
    screen_context_available: Boolean(screenContext && screenContext.observation),
    degraded: false,
  };
}

function seedInterviewIntelligenceConfig(session) {
  try {
    const interviewIntel = require('./interviewIntelligenceLabService');
    const obsId = session.screenObservationSessionId || session.id;
    interviewIntel.setConfig(obsId, {
      jdText: session.jobSummary || '',
      roleSkills: [...(session.mustSkills || []), ...(session.goodSkills || [])],
      candidateName: session.candidateName || '',
      jobTitle: session.jobTitle || '',
    });
    return obsId;
  } catch (_err) {
    return session.screenObservationSessionId || session.id;
  }
}

async function recordCandidateTranscript(token, body = {}) {
  const session = requireSession(token);
  const text = String(body.text || body.transcriptText || body.transcript_text || '').trim().slice(0, 4000);
  if (!text) return { success: true, ignored: true, reason: 'empty' };
  const ts = body.timestamp || new Date().toISOString();
  const source = String(body.source || 'livekit_transcription').slice(0, 64);
  const segmentId = body.segmentId || body.segment_id || null;

  // Dedupe by segment id / recent identical text.
  session.transcriptSeenIds = Array.isArray(session.transcriptSeenIds) ? session.transcriptSeenIds : [];
  if (segmentId && session.transcriptSeenIds.includes(String(segmentId))) {
    return { success: true, ignored: true, reason: 'duplicate_segment' };
  }
  const last = Array.isArray(session.transcriptHistory) && session.transcriptHistory.length
    ? session.transcriptHistory[session.transcriptHistory.length - 1]
    : null;
  if (last && last.role === 'candidate' && last.text === text) {
    return { success: true, ignored: true, reason: 'duplicate_text' };
  }

  session.transcriptHistory = Array.isArray(session.transcriptHistory) ? session.transcriptHistory : [];
  session.transcriptHistory.push({ role: 'candidate', text, timestamp: ts, source, segmentId: segmentId ? String(segmentId) : null });
  if (session.transcriptHistory.length > 60) session.transcriptHistory = session.transcriptHistory.slice(-60);
  if (segmentId) {
    session.transcriptSeenIds.push(String(segmentId));
    if (session.transcriptSeenIds.length > 200) session.transcriptSeenIds = session.transcriptSeenIds.slice(-200);
  }
  session.updatedAt = new Date().toISOString();
  saveSession(session);

  // Mirror into interview intelligence in-memory state (best-effort, session-scoped).
  try {
    const interviewIntel = require('./interviewIntelligenceLabService');
    const obsId = seedInterviewIntelligenceConfig(session);
    interviewIntel.appendTurn(obsId, { role: 'candidate', text, timestamp: ts, source });
  } catch (_err) {
    // Do not fail transcript capture if intelligence state mirroring fails.
  }

  return { success: true, sessionId: session.id, screenObservationSessionId: session.screenObservationSessionId || session.id };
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
  issueObserverTokenForSessionId,
  getObserverSessionStatus,
  getCanonicalObserverMapping,
  getScreenContextForSessionId,
  getScreenContextForInterviewToken,
  stopObserverForSessionId,
  recordCandidateTranscript,
  seedInterviewIntelligenceConfig,
  getVoicekitInterviewGuidance,
  resolveRoomIdentityForJoin,
};
