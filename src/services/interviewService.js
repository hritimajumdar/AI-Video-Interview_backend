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

const controls = require('./screen/controls');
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
    'For the practical task, please share a sample editor window. Sharing starts AI analysis of screenshots automatically. You can decline or stop sharing anytime.',
    'Write a function to find duplicate numbers in an array and explain your approach.',
    'The practical task is complete. Please stop sharing your screen.',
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
    session_id: session.id,
    base_prompt: context.interviewPrompt,
    context: {
      ...context.metadata.context,
      session_id: session.id,
      room_id: session.roomId,
      question_count: plan.questions.length,
      base_prompt: context.interviewPrompt,
      interview_prompt: context.interviewPrompt,
    },
  };
  require('./screen/log')(session.id, 'voicekit_join', { assistantSuffix: assistantId?.slice(-6), questions: plan.questions.length });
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
    roomIdentity = resolveTrustedLivekitRoomIdentity({
      voicekitResponse, livekitToken,
      livekitApiKey: process.env.LIVEKIT_API_KEY,
      livekitApiSecret: process.env.LIVEKIT_API_SECRET,
    });
  } catch (err) {
    // Mismatch is a hard error; do not guess.
    if (err && err.code === 'LIVEKIT_ROOM_IDENTITY_MISMATCH') throw err;
    roomIdentity = { roomName: null, roomSid: null, source: null, verified: false, unavailableReason: 'resolution_error' };
  }

  session.status = 'in-progress';
  session.startedAt = session.startedAt || new Date().toISOString();
  session.updatedAt = new Date().toISOString();
  session.livekitRoomName = roomIdentity.roomName || null;
  saveSession(session);

  return {
    success: true,
    token: livekitToken,
    wsUrl,
    roomName: session.livekitRoomName || null,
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

  controls.disconnect(session.id);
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
  controls.disconnect(session.id);
  return { success: true, score: 0, verdict: 'Hold' };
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
  if (session.status !== 'in-progress') return null;
  if (!evaluateSessionWindow({ status: session.status, started_at: session.startedAt, expiresAt: session.expiresAt }).ok) return null;
  return session;
}

const prototypeTools = new Set(['start_screen_analysis', 'get_screen_question', 'stop_screen_analysis']);

function runPrototypeTool(tool) {
  const ids = controls.interviewConnections().filter(getActiveInterviewSessionById);
  if (ids.length > 1) {
    throw Object.assign(new Error('Multiple interviews sharing. Use one interview in prototype mode.'), { statusCode: 409 });
  }
  if (!ids.length) {
    if (tool === 'get_screen_question') {
      const guidance = { action: 'wait', should_speak: false, question: null, question_id: null };
      return { success: true, guidance, decision: guidance, screen_context_available: false, screen_context: { status: 'inactive' } };
    }
    return tool === 'stop_screen_analysis' ? { active: false }
      : { active: false, reason: 'Waiting for screen sharing' };
  }
  const { session_id, ...result } = controls.call(ids[0], tool, {});
  return result;
}

async function runVoiceTool({ body = {}, headers = {}, tool } = {}) {
  if (require('./screen/prototype').enabled() && prototypeTools.has(tool)) {
    return runPrototypeTool(tool);
  }
  tool ??= 'get_screen_question';
  const providedSecret = headers['x-voicekit-webhook-secret'] || headers['x-webhook-secret'] || (typeof headers.authorization === 'string' && headers.authorization.startsWith('Bearer ') ? headers.authorization.slice(7) : '');
  assertVoicekitWebhookSecret(providedSecret);

  const sessionId = String(body.session_id || body.sessionId || body.interview_session_id || body.interviewSessionId || '').trim();
  const session = getActiveInterviewSessionById(sessionId);
  if (!session) {
    const err = new Error('Active interview session not found for webhook request.');
    err.statusCode = 404;
    err.code = 'INTERVIEW_SESSION_NOT_FOUND';
    throw err;
  }

  if (tool !== 'get_screen_question') return controls.call(session.id, tool, body);
  const answer = String(body.candidate_answer || body.latest_candidate_answer || body.transcript_text || '').trim().slice(0, 4000);
  if (answer && session.transcriptHistory?.at(-1)?.text !== answer) {
    session.transcriptHistory = [...(session.transcriptHistory || []), {
      role: 'candidate', text: answer, timestamp: new Date().toISOString(), source: 'voicekit_tool',
    }].slice(-60);
    saveSession(session);
  }
  return controls.call(session.id, tool, body);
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
  // A repeated visibility question still needs a fresh answer even if its text is unchanged.
  controls.candidateTurn(session.id, text);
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

  return { success: true, sessionId: session.id };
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
  recordCandidateTranscript,
  runVoiceTool,
};
