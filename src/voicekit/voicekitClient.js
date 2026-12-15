'use strict';

// VoiceKit REST client — THE single owner of the external VoiceKit server
// contract (https://voicekit-api.indusnettechnologies.com).
//
// VoiceKit is NOT LiveKit. The two share an operator but not credentials:
//
//   - Standard LiveKit infrastructure (media server, room access JWTs) signs
//     with LIVEKIT_API_KEY + LIVEKIT_API_SECRET — see
//     src/domain/interviews/video.js. That is a LiveKit SDK concern and does
//     NOT belong here.
//   - The external VoiceKit REST API authenticates EVERY request with
//     `Authorization: Bearer $VYOM_API_KEY`.
//
// The REST host is configured through LIVEKIT_EXTERNAL_SERVER (historically
// named — it is the VoiceKit server, not the LiveKit websocket URL).
//
// Every VoiceKit REST request in this codebase MUST go through this module so
// the credential, base URL, headers, HTTP configuration and error mapping have
// exactly one home. Do not build a `Bearer` header anywhere else.

const { livekitAxios } = require('./livekitClient');

const VOICEKIT_TOKEN_PATH = '/api/web-call/get-token';
const VOICEKIT_OUTBOUND_PATH = '/api/call/outbound';
const VOICEKIT_END_PATH = '/api/call/end';
const VOICEKIT_HANGUP_PATH = '/api/call/hangup';
const VOICEKIT_STOP_PATH = '/api/call/stop';

// Consistent VoiceKit error shape. statusCode/code are what the HTTP layer
// already maps (502 upstream failure, 500 misconfiguration); upstreamStatus
// carries the VoiceKit HTTP status when there was a response.
class VoiceKitError extends Error {
  constructor(message, { statusCode = 502, code = 'VOICEKIT_REQUEST_FAILED', upstreamStatus = null, response = null } = {}) {
    super(message);
    this.name = 'VoiceKitError';
    this.statusCode = statusCode;
    this.code = code;
    if (upstreamStatus != null) this.upstreamStatus = upstreamStatus;
    if (response) this.response = response;
  }
}

// Host of the VoiceKit REST server, normalized without a trailing slash.
// Returns null when unset so callers can degrade gracefully.
function voiceKitBaseUrl() {
  const baseUrl = process.env.LIVEKIT_EXTERNAL_SERVER;
  return baseUrl ? String(baseUrl).replace(/\/$/, '') : null;
}

// Resolve the auth credential + base URL, or throw the established
// VOICEKIT_NOT_CONFIGURED error (variable NAMES only — never values).
function readVoiceKitConfig() {
  const apiKey = process.env.VYOM_API_KEY;
  const baseUrl = voiceKitBaseUrl();
  const missing = [];
  if (!apiKey) missing.push('VYOM_API_KEY');
  if (!baseUrl) missing.push('LIVEKIT_EXTERNAL_SERVER');
  if (missing.length > 0) {
    throw new VoiceKitError(`Voice Kit configuration is incomplete (missing ${missing.join(', ')})`, {
      statusCode: 500,
      code: 'VOICEKIT_NOT_CONFIGURED',
    });
  }
  return { apiKey, baseUrl };
}

// The raw Authorization value, or null when unconfigured. Used by callers that
// already stream a VoiceKit-hosted resource (recording downloads) and cannot
// route through request().
function voiceKitAuthorizationHeader() {
  const apiKey = process.env.VYOM_API_KEY;
  return apiKey ? `Bearer ${apiKey}` : null;
}

function voiceKitAuthHeaders() {
  const { apiKey } = readVoiceKitConfig();
  return { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` };
}

// fetch transport for the injectable test seam. Same header/payload shape and
// the same error mapping as the axios path.
async function requestViaFetch({ url, method, headers, data, label, fetchImpl }) {
  let res;
  try {
    res = await fetchImpl(url, {
      method,
      headers,
      body: data === undefined ? undefined : JSON.stringify(data),
    });
  } catch {
    throw new VoiceKitError(`Voice Kit ${label} failed (network)`);
  }
  if (!res || !res.ok) {
    // Same as the axios path: keep the provider's status, so callers can tell a refusal from an unknown outcome.
    throw new VoiceKitError(`Voice Kit ${label} failed (status ${res ? res.status : 'unknown'})`, res ? { upstreamStatus: res.status } : {});
  }
  try {
    return await res.json();
  } catch {
    throw new VoiceKitError('Invalid Voice Kit response', { code: 'VOICEKIT_INVALID_RESPONSE' });
  }
}

// Low-level transport. Production uses the shared keepalive axios instance
// (livekitAxios) — the same "common HTTP configuration" the previous direct
// calls used. fetchImpl is an injectable test seam; when supplied the request
// is issued with fetch and the exact same header/payload shape.
async function request({ method = 'POST', path, data, timeout, fetchImpl, label = 'request' } = {}) {
  const { baseUrl } = readVoiceKitConfig();
  const url = `${baseUrl}${path}`;
  const headers = voiceKitAuthHeaders();

  if (typeof fetchImpl === 'function') {
    return requestViaFetch({ url, method, headers, data, label, fetchImpl });
  }

  const config = { method, url, headers, data };
  if (timeout != null) config.timeout = timeout;
  try {
    const res = await livekitAxios.request(config);
    return res.data;
  } catch (err) {
    const upstreamStatus = err?.response?.status;
    if (upstreamStatus != null) {
      throw new VoiceKitError(`Voice Kit ${label} failed (status ${upstreamStatus})`, {
        upstreamStatus,
        response: err.response,
      });
    }
    throw new VoiceKitError(`Voice Kit ${label} failed (network)`);
  }
}

// POST /api/web-call/get-token
// Body: { user_id, assistant_id, text_only?, metadata? }
// Returns the parsed VoiceKit payload ({ data: { token } }); token extraction
// stays with the web-call domain so its error shape is preserved.
async function getToken({ userId, assistantId, textOnly = false, metadata = null, fetchImpl } = {}) {
  readVoiceKitConfig();
  const resolvedUserId = userId || process.env.LIVEKIT_USER_ID;
  const resolvedAssistantId = assistantId || process.env.LIVEKIT_DEFAULT_ASSISTANT_ID;
  const missing = [];
  if (!resolvedUserId) missing.push('LIVEKIT_USER_ID');
  if (!resolvedAssistantId) missing.push('LIVEKIT_DEFAULT_ASSISTANT_ID');
  if (missing.length > 0) {
    throw new VoiceKitError(`Voice Kit configuration is incomplete (missing ${missing.join(', ')})`, {
      statusCode: 500,
      code: 'VOICEKIT_NOT_CONFIGURED',
    });
  }

  const body = { user_id: resolvedUserId, assistant_id: resolvedAssistantId };
  if (textOnly) body.text_only = true;
  if (metadata && typeof metadata === 'object' && Object.keys(metadata).length > 0) {
    body.metadata = metadata;
  }

  return request({ method: 'POST', path: VOICEKIT_TOKEN_PATH, data: body, label: 'token request', fetchImpl });
}

// POST /api/call/outbound
// Body: { user_id, assistant_id, trunk_id, to_number, webhook_url, metadata }
// Returns the parsed VoiceKit payload ({ data: { room_name, queue_id } }).
async function outbound({ userId, assistantId, trunkId, toNumber, webhookUrl, metadata, timeout, fetchImpl } = {}) {
  return request({
    method: 'POST',
    path: VOICEKIT_OUTBOUND_PATH,
    data: {
      user_id: userId,
      assistant_id: assistantId,
      trunk_id: trunkId,
      to_number: toNumber,
      webhook_url: webhookUrl,
      metadata,
    },
    timeout,
    fetchImpl,
    label: 'outbound request',
  });
}

async function end(data, { timeout, fetchImpl } = {}) {
  return request({ method: 'POST', path: VOICEKIT_END_PATH, data, timeout, fetchImpl, label: 'end request' });
}

async function hangup(data, { timeout, fetchImpl } = {}) {
  return request({ method: 'POST', path: VOICEKIT_HANGUP_PATH, data, timeout, fetchImpl, label: 'hangup request' });
}

async function stop(data, { timeout, fetchImpl } = {}) {
  return request({ method: 'POST', path: VOICEKIT_STOP_PATH, data, timeout, fetchImpl, label: 'stop request' });
}

module.exports = {
  VoiceKitError,
  VOICEKIT_TOKEN_PATH,
  VOICEKIT_OUTBOUND_PATH,
  VOICEKIT_END_PATH,
  VOICEKIT_HANGUP_PATH,
  VOICEKIT_STOP_PATH,
  voiceKitBaseUrl,
  readVoiceKitConfig,
  voiceKitAuthorizationHeader,
  voiceKitAuthHeaders,
  request,
  getToken,
  outbound,
  end,
  hangup,
  stop,
};
