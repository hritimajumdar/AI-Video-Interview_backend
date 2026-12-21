"use strict";

const axios = require("axios");

function getConfig() {
  const baseUrl = String(process.env.SCREEN_INTELLIGENCE_BASE_URL || "").trim().replace(/\/$/, "");
  const apiSecret = String(process.env.SCREEN_INTELLIGENCE_API_SECRET || "").trim();
  return { baseUrl, apiSecret };
}

function assertConfigured() {
  const { baseUrl, apiSecret } = getConfig();
  if (!baseUrl || !apiSecret) {
    const err = new Error("Screen intelligence service is not configured.");
    err.statusCode = 503;
    err.code = "SCREEN_INTELLIGENCE_NOT_CONFIGURED";
    throw err;
  }
  return { baseUrl, apiSecret };
}

async function fetchJson(pathname) {
  const { baseUrl, apiSecret } = assertConfigured();
  const url = `${baseUrl}${pathname}`;
  try {
    const resp = await axios.get(url, {
      timeout: 5000,
      headers: { "x-screen-intelligence-secret": apiSecret },
      validateStatus: () => true,
    });
    return { status: resp.status, data: resp.data };
  } catch (err) {
    const wrapped = new Error("Screen intelligence service request failed.");
    wrapped.statusCode = 502;
    wrapped.code = "SCREEN_INTELLIGENCE_UNAVAILABLE";
    wrapped.cause = err && err.message ? err.message : String(err);
    throw wrapped;
  }
}

async function getQuestionCandidateContext(sessionId) {
  const { status, data } = await fetchJson(`/api/sessions/${encodeURIComponent(sessionId)}/context`);
  if (status === 404) {
    return { success: false, unavailable: true, reason: "session_not_found", sessionId };
  }
  if (status < 200 || status >= 300) {
    const err = new Error((data && data.detail) || "Screen intelligence context request failed.");
    err.statusCode = status === 401 ? 502 : 502;
    err.code = "SCREEN_INTELLIGENCE_BAD_RESPONSE";
    throw err;
  }
  return { success: true, context: data };
}

async function getLatestObservation(sessionId) {
  const { status, data } = await fetchJson(`/api/sessions/${encodeURIComponent(sessionId)}/observation/latest`);
  if (status === 404) {
    return { success: false, unavailable: true, reason: "session_not_found", sessionId };
  }
  if (status < 200 || status >= 300) {
    const err = new Error((data && data.detail) || "Screen intelligence observation request failed.");
    err.statusCode = 502;
    err.code = "SCREEN_INTELLIGENCE_BAD_RESPONSE";
    throw err;
  }
  return { success: true, ...data };
}

module.exports = {
  getConfig,
  getQuestionCandidateContext,
  getLatestObservation,
};
