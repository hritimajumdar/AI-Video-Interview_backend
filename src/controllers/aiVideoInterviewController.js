'use strict';

const svc = require('../services/interviewService');

function errStatus(err) { return err.statusCode || err.status || 500; }
function errBody(err) {
  return { message: err.message || 'Internal Server Error', code: err.code || undefined };
}

exports.session = async (req, res) => {
  try {
    const session = svc.requireSession(req.params.token);
    res.json(svc.sessionPayload(session));
  } catch (err) {
    res.status(errStatus(err)).json(errBody(err));
  }
};

exports.join = async (req, res) => {
  try {
    const result = await svc.joinSession(req.params.token);
    res.json(result);
  } catch (err) {
    res.status(errStatus(err)).json(errBody(err));
  }
};

exports.joinMeet = async (_req, res) => {
  res.status(501).json({ message: 'Google Meet mode is not enabled in the lab backend. Use WebRTC mode.', code: 'MEET_NOT_ENABLED' });
};

exports.complete = async (req, res) => {
  try {
    const videoBuffer = req.file ? require('fs').readFileSync(req.file.path) : null;
    const transcriptText = req.body?.transcriptText || '';
    const result = await svc.completeLegacy(req.params.token, { videoBuffer, transcriptText });
    // cleanup temp file
    if (req.file?.path) try { require('fs').unlinkSync(req.file.path); } catch {}
    res.json(result);
  } catch (err) {
    res.status(errStatus(err)).json(errBody(err));
  }
};

exports.initUpload = async (req, res) => {
  try {
    const out = svc.initUpload(req.params.token, req.body || {});
    res.json(out);
  } catch (err) {
    res.status(errStatus(err)).json(errBody(err));
  }
};

exports.putChunk = async (req, res) => {
  try {
    const buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body || []);
    const out = svc.putChunk(req.params.token, req.params.uploadId, req.params.index, buffer);
    res.json({ ok: true, ...out });
  } catch (err) {
    res.status(errStatus(err)).json(errBody(err));
  }
};

exports.uploadStatus = async (req, res) => {
  try {
    const out = svc.uploadStatus(req.params.token, req.params.uploadId);
    res.json(out);
  } catch (err) {
    res.status(errStatus(err)).json(errBody(err));
  }
};

exports.finalizeUpload = async (req, res) => {
  try {
    const out = await svc.finalizeUpload(req.params.token, req.params.uploadId, {
      transcriptText: req.body?.transcriptText || '',
      videoMimeType: req.body?.videoMimeType || null,
    });
    res.json(out);
  } catch (err) {
    const body = errBody(err);
    if (err.received) body.received = err.received;
    if (err.retryAfter) res.set('Retry-After', String(err.retryAfter));
    res.status(errStatus(err)).json(body);
  }
};

exports.abortUpload = async (req, res) => {
  try {
    svc.abortUpload(req.params.token, req.params.uploadId);
    res.json({ ok: true });
  } catch (err) {
    res.status(errStatus(err)).json(errBody(err));
  }
};

exports.media = async (_req, res) => {
  res.status(404).json({ message: 'Media serving not implemented in lab backend.' });
};

// Lab helper endpoints
exports.createDemoSession = async (req, res) => {
  try {
    const { session, token } = svc.createSession(req.body || {});
    const base = (process.env.FRONTEND_BASE_URL || 'http://localhost:5173').replace(/\/$/, '');
    res.json({ success: true, token, interviewUrl: `${base}/ai-video-interview/${token}`, session: svc.sessionPayload(session) });
  } catch (err) {
    res.status(errStatus(err)).json(errBody(err));
  }
};

exports.listSessions = async (_req, res) => {
  res.json({ sessions: svc.listSessions().map((s) => ({ id: s.id, candidateName: s.candidateName, jobTitle: s.jobTitle, status: s.status, token: s.rawTokenForLab, createdAt: s.createdAt })) });
};

exports.postTranscript = async (req, res) => {
  try {
    const result = await svc.recordCandidateTranscript(req.params.token, req.body || {});
    res.json(result);
  } catch (err) {
    console.error('[ai-video-interview] postTranscript failed:', err.code || err.message);
    res.status(errStatus(err)).json(errBody(err));
  }
};

exports.voicekitGuidanceWebhook = async (req, res) => {
  try {
    const body = { ...(req.body || {}) };
    if (req.params && req.params.sessionId && !body.session_id && !body.sessionId) body.session_id = req.params.sessionId;
    if (req.query && req.query.session_id && !body.session_id && !body.sessionId) body.session_id = String(req.query.session_id);
    const result = await svc.getVoicekitInterviewGuidance({ body, headers: req.headers || {} });
    res.json(result);
  } catch (err) {
    console.error('[ai-video-interview] voicekitGuidanceWebhook failed:', err.code || err.message);
    res.status(errStatus(err)).json(errBody(err));
  }
};

// Observer token for screen-intelligence (lab-only). Allows the Python observer to join the
// same LiveKit room as the AI video interview. Authorized by LAB_OBSERVER_SECRET.
exports.observerToken = async (req, res) => {
  try {
    const providedSecret = req.header('x-lab-observer-secret') || '';
    const result = await svc.issueObserverTokenForInterview(req.params.token, providedSecret);
    res.json(result);
  } catch (err) {
    console.error('[ai-video-interview] observerToken failed:', err.code || err.message);
    res.status(errStatus(err)).json(errBody(err));
  }
};

exports.observerTokenBySession = async (req, res) => {
  try {
    const providedSecret = req.header('x-lab-observer-secret') || '';
    const result = await svc.issueObserverTokenForSessionId(req.params.sessionId, providedSecret);
    res.json(result);
  } catch (err) {
    console.error('[ai-video-interview] observerTokenBySession failed:', err.code || err.message);
    res.status(errStatus(err)).json(errBody(err));
  }
};

exports.observerSessionStatus = async (req, res) => {
  try {
    const providedSecret = req.header('x-lab-observer-secret') || '';
    const result = svc.getObserverSessionStatus(req.params.sessionId, providedSecret);
    res.json(result);
  } catch (err) {
    console.error('[ai-video-interview] observerSessionStatus failed:', err.code || err.message);
    res.status(errStatus(err)).json(errBody(err));
  }
};

exports.getScreenContext = async (req, res) => {
  try {
    const providedSecret = req.header('x-lab-observer-secret') || '';
    const result = await svc.getScreenContextForInterviewToken(req.params.token, providedSecret);
    res.json(result);
  } catch (err) {
    console.error('[ai-video-interview] getScreenContext failed:', err.code || err.message);
    res.status(errStatus(err)).json(errBody(err));
  }
};

exports.getScreenContextBySession = async (req, res) => {
  try {
    const providedSecret = req.header('x-lab-observer-secret') || '';
    const result = await svc.getScreenContextForSessionId(req.params.sessionId, providedSecret);
    res.json(result);
  } catch (err) {
    console.error('[ai-video-interview] getScreenContextBySession failed:', err.code || err.message);
    res.status(errStatus(err)).json(errBody(err));
  }
};

exports.stopObserverBySession = async (req, res) => {
  try {
    const providedSecret = req.header('x-lab-observer-secret') || '';
    const result = await svc.stopObserverForSessionId(req.params.sessionId, providedSecret);
    res.json(result);
  } catch (err) {
    console.error('[ai-video-interview] stopObserverBySession failed:', err.code || err.message);
    res.status(errStatus(err)).json(errBody(err));
  }
};
