"use strict";

const axios = require("axios");
const { getQuestionCandidateContext, resolveBaseUrlForSession } = require("./screenIntelligenceLabService");

function getConfig() {
  const baseUrl = String(process.env.SCREEN_INTELLIGENCE_BASE_URL || "").trim().replace(/\/$/, "");
  const apiSecret = String(process.env.SCREEN_INTELLIGENCE_API_SECRET || "").trim();
  return { baseUrl, apiSecret };
}

function assertConfigured(sessionId) {
  const { apiSecret } = getConfig();
  const baseUrl = sessionId ? resolveBaseUrlForSession(sessionId) : getConfig().baseUrl;
  if (!baseUrl || !apiSecret) {
    const err = new Error("Screen intelligence service is not configured.");
    err.statusCode = 503;
    err.code = "SCREEN_INTELLIGENCE_NOT_CONFIGURED";
    throw err;
  }
  return { baseUrl, apiSecret };
}

const MAX_HISTORY = 40;
const sessions = new Map(); // sessionId -> { history: [], config: {}, updatedAt }

function getState(sessionId) {
  const s = sessions.get(sessionId);
  if (s) return s;
  const fresh = { history: [], config: {}, updatedAt: null, evidence: [] };
  sessions.set(sessionId, fresh);
  return fresh;
}

function sanitizeText(value, max = 4000) {
  return String(value || "").trim().slice(0, max);
}

function sanitizeSkills(value) {
  if (!Array.isArray(value)) return [];
  return value.map((v) => sanitizeText(v, 80)).filter(Boolean).slice(0, 30);
}

function sanitizeHistory(value) {
  if (!Array.isArray(value)) return [];
  return value
    .map((t) => ({
      role: t?.role === "interviewer" ? "interviewer" : "candidate",
      text: sanitizeText(t?.text, 2000),
      timestamp: t?.timestamp || null,
      question_id: t?.question_id || undefined,
      source: t?.source || undefined,
    }))
    .filter((t) => t.text)
    .slice(-MAX_HISTORY);
}

function setConfig(sessionId, config = {}) {
  const state = getState(sessionId);
  state.config = {
    jdText: sanitizeText(config.jdText ?? config.jd_text, 12000),
    roleSkills: sanitizeSkills(config.roleSkills ?? config.role_skills),
    candidateName: sanitizeText(config.candidateName ?? config.candidate_name, 120),
    jobTitle: sanitizeText(config.jobTitle ?? config.job_title, 200),
    experienceLevel: sanitizeText(config.experienceLevel ?? config.experience_level, 60),
    interviewDurationMinutes: Number.isFinite(Number(config.interviewDurationMinutes)) ? Number(config.interviewDurationMinutes) : undefined,
  };
  state.updatedAt = new Date().toISOString();
  sessions.set(sessionId, state);
  return state.config;
}

function appendTurn(sessionId, turn) {
  const state = getState(sessionId);
  const normalized = {
    role: turn?.role === "interviewer" ? "interviewer" : "candidate",
    text: sanitizeText(turn?.text, 2000),
    timestamp: turn?.timestamp || new Date().toISOString(),
    question_id: turn?.question_id || undefined,
    source: turn?.source || undefined,
  };
  if (!normalized.text) return state;
  state.history.push(normalized);
  if (state.history.length > MAX_HISTORY) state.history = state.history.slice(-MAX_HISTORY);
  state.updatedAt = normalized.timestamp;
  return state;
}

function getInterviewState(sessionId) {
  const state = getState(sessionId);
  return {
    sessionId,
    config: state.config || {},
    history: state.history || [],
    evidence: (state.evidence || []).slice(-20),
    updatedAt: state.updatedAt,
  };
}

async function decideNextTurn(sessionId, payload = {}) {
  const { baseUrl, apiSecret } = assertConfigured(sessionId);
  const state = getState(sessionId);

  // Update config if provided.
  if (payload.config) setConfig(sessionId, { ...state.config, ...payload.config });

  // Optional: append an incoming candidate transcript/answer turn.
  const transcriptText = sanitizeText(payload.transcriptText ?? payload.transcript_text, 6000);
  const latestAnswer = sanitizeText(payload.latestCandidateAnswer ?? payload.latest_candidate_answer ?? transcriptText, 6000);
  if (payload.appendCandidateTurn && latestAnswer) {
    appendTurn(sessionId, { role: "candidate", text: latestAnswer, source: payload.source || "speech" });
  } else if (latestAnswer && !payload.skipAppend) {
    // Avoid duplicating identical trailing candidate turn.
    const last = state.history[state.history.length - 1];
    if (!(last && last.role === "candidate" && last.text === latestAnswer)) {
      appendTurn(sessionId, { role: "candidate", text: latestAnswer, source: payload.source || "speech" });
    }
  }

  const mergedConfig = { ...state.config, ...(payload.config || {}) };
  const body = {
    session_id: sessionId,
    transcript_text: transcriptText,
    latest_candidate_answer: latestAnswer,
    current_question: sanitizeText(payload.currentQuestion ?? payload.current_question, 1000) || undefined,
    jd_text: sanitizeText(mergedConfig.jdText ?? mergedConfig.jd_text, 12000) || undefined,
    role_skills: sanitizeSkills(mergedConfig.roleSkills ?? mergedConfig.role_skills),
    interview_history: sanitizeHistory(payload.interviewHistory ?? state.history),
    candidate_profile: {
      candidate_name: sanitizeText(mergedConfig.candidateName ?? mergedConfig.candidate_name, 120) || undefined,
      job_title: sanitizeText(mergedConfig.jobTitle ?? mergedConfig.job_title, 200) || undefined,
      experience_level: sanitizeText(mergedConfig.experienceLevel ?? mergedConfig.experience_level, 60) || undefined,
      interview_duration_minutes: mergedConfig.interviewDurationMinutes,
    },
    force_ask: Boolean(payload.forceAsk ?? payload.force_ask),
    allow_repeat: Boolean(payload.allowRepeat ?? payload.allow_repeat),
  };

  const url = `${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/interview/turn`;
  let resp;
  try {
    resp = await axios.post(url, body, {
      timeout: 20000,
      headers: {
        "Content-Type": "application/json",
        "x-screen-intelligence-secret": apiSecret,
      },
      validateStatus: () => true,
    });
  } catch (err) {
    const wrapped = new Error("Screen intelligence interview request failed.");
    wrapped.statusCode = 502;
    wrapped.code = "SCREEN_INTELLIGENCE_UNAVAILABLE";
    wrapped.cause = err && err.message ? err.message : String(err);
    throw wrapped;
  }

  if (resp.status < 200 || resp.status >= 300) {
    const err = new Error((resp.data && (resp.data.detail || resp.data.message)) || "Interview intelligence request failed.");
    err.statusCode = 502;
    err.code = "SCREEN_INTELLIGENCE_BAD_RESPONSE";
    throw err;
  }

  const decision = resp.data;
  // Store interviewer question in history for coherence.
  if (decision && decision.should_speak && decision.question) {
    const qText = sanitizeText(decision.question, 1000);
    const last = state.history[state.history.length - 1];
    if (!(last && last.role === "interviewer" && last.text === qText)) {
      appendTurn(sessionId, { role: "interviewer", text: qText, source: "interview_engine" });
    }
  }
  // Store evidence snapshot (bounded).
  state.evidence = state.evidence || [];
  state.evidence.push({
    at: new Date().toISOString(),
    action: decision?.action,
    question: decision?.question || null,
    reason: decision?.reason || null,
    evidence: decision?.evidence || null,
    evaluation_signals: decision?.evaluation_signals || null,
  });
  if (state.evidence.length > 50) state.evidence = state.evidence.slice(-50);
  state.updatedAt = new Date().toISOString();
  sessions.set(sessionId, state);

  return {
    success: true,
    decision,
    state: getInterviewState(sessionId),
  };
}

async function getContextAndState(sessionId) {
  const [context] = await Promise.all([getQuestionCandidateContext(sessionId)]);
  return { success: true, context, state: getInterviewState(sessionId) };
}

function resetInterviewState(sessionId) {
  sessions.delete(sessionId);
  return { success: true, sessionId };
}

module.exports = {
  setConfig,
  appendTurn,
  getInterviewState,
  decideNextTurn,
  getContextAndState,
  resetInterviewState,
};
