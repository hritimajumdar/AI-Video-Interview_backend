"use strict";

const livekitLab = require("../services/livekitLabService");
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
