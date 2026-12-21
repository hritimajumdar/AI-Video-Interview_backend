"use strict";

const livekitLab = require("../services/livekitLabService");
const screenIntel = require("../services/screenIntelligenceLabService");
const interviewIntel = require("../services/interviewIntelligenceLabService");
const { listLabLiveKitSessions } = require("../services/livekitLabStore");

function errStatus(err) {
  return err.statusCode || err.status || 500;
}
function errBody(err) {
  return { message: err.message || "Internal Server Error", code: err.code || undefined };
}

exports.createSession = async (req, res) => {
  try {
    const result = await livekitLab.createLabSession(req.body || {});
    res.json(result);
  } catch (err) {
    console.error("[livekit-lab] createSession failed:", err.code || err.message);
    res.status(errStatus(err)).json(errBody(err));
  }
};

exports.candidateToken = async (req, res) => {
  try {
    const result = await livekitLab.issueCandidateToken(req.params.sessionId);
    res.json(result);
  } catch (err) {
    console.error("[livekit-lab] candidateToken failed:", err.code || err.message);
    res.status(errStatus(err)).json(errBody(err));
  }
};

exports.observerToken = async (req, res) => {
  try {
    const providedSecret = req.header("x-lab-observer-secret") || "";
    const result = await livekitLab.issueObserverToken(req.params.sessionId, providedSecret);
    res.json(result);
  } catch (err) {
    // Do not log secrets/tokens. Only log safe error code.
    console.error("[livekit-lab] observerToken failed:", err.code || err.message);
    res.status(errStatus(err)).json(errBody(err));
  }
};

exports.getSessionStatus = async (req, res) => {
  try {
    const providedSecret = req.header("x-lab-observer-secret") || "";
    const result = livekitLab.getLabSessionStatus(req.params.sessionId, providedSecret);
    res.json(result);
  } catch (err) {
    console.error("[livekit-lab] getSessionStatus failed:", err.code || err.message);
    res.status(errStatus(err)).json(errBody(err));
  }
};

exports.endSession = async (req, res) => {
  try {
    const observerSecret = req.header("x-lab-observer-secret") || "";
    const sessionControlKey = req.header("x-lab-session-control-key") || (req.body && req.body.sessionControlKey) || "";
    const result = livekitLab.endLabSession(req.params.sessionId, { observerSecret, sessionControlKey });
    res.json(result);
  } catch (err) {
    // Do not log secrets/tokens/control keys.
    console.error("[livekit-lab] endSession failed:", err.code || err.message);
    res.status(errStatus(err)).json(errBody(err));
  }
};

exports.getScreenContext = async (req, res) => {
  try {
    const observerSecret = req.header("x-lab-observer-secret") || "";
    const sessionControlKey = req.header("x-lab-session-control-key") || "";
    // Validate session exists and caller is authorized (observer secret or session control key).
    const session = livekitLab.requireLabSession(req.params.sessionId);
    livekitLab.assertSessionControlAuth(session, { observerSecret, sessionControlKey });
    const result = await screenIntel.getQuestionCandidateContext(req.params.sessionId);
    res.json(result);
  } catch (err) {
    console.error("[livekit-lab] getScreenContext failed:", err.code || err.message);
    res.status(errStatus(err)).json(errBody(err));
  }
};

exports.getScreenLatest = async (req, res) => {
  try {
    const observerSecret = req.header("x-lab-observer-secret") || "";
    const sessionControlKey = req.header("x-lab-session-control-key") || "";
    const session = livekitLab.requireLabSession(req.params.sessionId);
    livekitLab.assertSessionControlAuth(session, { observerSecret, sessionControlKey });
    const result = await screenIntel.getLatestObservation(req.params.sessionId);
    res.json(result);
  } catch (err) {
    console.error("[livekit-lab] getScreenLatest failed:", err.code || err.message);
    res.status(errStatus(err)).json(errBody(err));
  }
};

function assertSessionAuth(req) {
  const observerSecret = req.header("x-lab-observer-secret") || "";
  const sessionControlKey = req.header("x-lab-session-control-key") || "";
  const session = livekitLab.requireLabSession(req.params.sessionId);
  livekitLab.assertSessionControlAuth(session, { observerSecret, sessionControlKey });
  return session;
}

exports.getInterviewState = async (req, res) => {
  try {
    assertSessionAuth(req);
    const result = interviewIntel.getInterviewState(req.params.sessionId);
    res.json({ success: true, ...result });
  } catch (err) {
    console.error("[livekit-lab] getInterviewState failed:", err.code || err.message);
    res.status(errStatus(err)).json(errBody(err));
  }
};

exports.configureInterview = async (req, res) => {
  try {
    assertSessionAuth(req);
    const config = interviewIntel.setConfig(req.params.sessionId, req.body || {});
    res.json({ success: true, sessionId: req.params.sessionId, config });
  } catch (err) {
    console.error("[livekit-lab] configureInterview failed:", err.code || err.message);
    res.status(errStatus(err)).json(errBody(err));
  }
};

exports.interviewTurn = async (req, res) => {
  try {
    assertSessionAuth(req);
    const result = await interviewIntel.decideNextTurn(req.params.sessionId, req.body || {});
    res.json(result);
  } catch (err) {
    console.error("[livekit-lab] interviewTurn failed:", err.code || err.message);
    res.status(errStatus(err)).json(errBody(err));
  }
};

exports.resetInterview = async (req, res) => {
  try {
    assertSessionAuth(req);
    const result = interviewIntel.resetInterviewState(req.params.sessionId);
    res.json(result);
  } catch (err) {
    console.error("[livekit-lab] resetInterview failed:", err.code || err.message);
    res.status(errStatus(err)).json(errBody(err));
  }
};

exports.getInterviewContextTool = async (req, res) => {
  try {
    assertSessionAuth(req);
    const sessionId = req.params.sessionId;
    const [contextResult, state] = await Promise.all([
      screenIntel.getQuestionCandidateContext(sessionId),
      Promise.resolve(interviewIntel.getInterviewState(sessionId)),
    ]);
    const ctx = contextResult && contextResult.context ? contextResult.context : null;
    const lastCandidate = [...(state.history || [])].reverse().find((t) => t.role === 'candidate');
    const lastInterviewer = [...(state.history || [])].reverse().find((t) => t.role === 'interviewer');
    const latestEvidence = (state.evidence || []).slice(-1)[0] || null;
    res.json({
      success: true,
      tool: 'get_interview_context',
      session_id: sessionId,
      current_screen_context: ctx,
      candidate_latest_transcript: lastCandidate ? { text: lastCandidate.text, timestamp: lastCandidate.timestamp || null, source: lastCandidate.source || null } : null,
      current_interview_question: lastInterviewer ? { text: lastInterviewer.text, timestamp: lastInterviewer.timestamp || null } : (latestEvidence && latestEvidence.question ? { text: latestEvidence.question, timestamp: latestEvidence.at || null } : null),
      job_description: (state.config && state.config.jdText) || null,
      required_skills: (state.config && state.config.roleSkills) || [],
      relevant_interview_history: (state.history || []).slice(-12),
      suggested_contextual_follow_up: latestEvidence && latestEvidence.question ? { question: latestEvidence.question, reason: latestEvidence.reason || null, action: latestEvidence.action || null } : null,
      confidence: latestEvidence && latestEvidence.evidence ? (latestEvidence.evidence.latest_confidence ?? null) : null,
      evidence: latestEvidence ? latestEvidence.evidence || null : null,
      note: 'Structured context for an interviewer agent/tool. No raw screenshots. Screen context may be stale/unavailable.',
    });
  } catch (err) {
    console.error('[livekit-lab] getInterviewContextTool failed:', err.code || err.message);
    res.status(errStatus(err)).json(errBody(err));
  }
};

exports.listSessions = async (_req, res) => {
  const sessions = listLabLiveKitSessions().map((s) => ({
    sessionId: s.sessionId,
    roomName: s.roomName,
    candidateName: s.candidateName,
    jobTitle: s.jobTitle,
    status: s.status,
    createdAt: s.createdAt,
    endedAt: s.endedAt || null,
    // Intentionally omit identities/tokens/ws/control secrets.
  }));
  res.json({ sessions });
};
