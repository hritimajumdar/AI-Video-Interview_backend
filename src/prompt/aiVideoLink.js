'use strict';

const crypto = require('crypto');

// The AI-video invite link is derived, not stored: only sha256(rawToken) lives
// on the candidate, so a retry could never rebuild the link already delivered.
// Deriving the token from (candidateId, sessionId) under a server secret lets a
// retry re-send the identical link, while lookup, validation and every
// previously issued link keep working through the stored tokenHash alone —
// none of those paths ever touch the secret.

const MIN_SECRET_LENGTH = 32;
const DERIVATION_LABEL = 'ai-video-link:v1';

class AiLinkSecretMissingError extends Error {
  constructor() {
    super('AI_VIDEO_LINK_SECRET is not configured (at least 32 characters required); AI interview invites cannot be created.');
    this.name = 'AiLinkSecretMissingError';
    this.statusCode = 503;
    this.code = 'AI_LINK_SECRET_MISSING';
  }
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function isUsableSecret(value) {
  return typeof value === 'string' && value.trim().length >= MIN_SECRET_LENGTH;
}

// Creating or rotating a session fails closed when the secret is absent or
// too short: no random-token fallback, so nothing is written half-created.
function requireCurrentSecret() {
  const secret = process.env.AI_VIDEO_LINK_SECRET;
  if (!isUsableSecret(secret)) throw new AiLinkSecretMissingError();
  return secret.trim();
}

// Current key first, then any AI_VIDEO_LINK_SECRET_PREVIOUS entries (comma
// separated) so a rotation does not make already-issued sessions unrecoverable.
function candidateSecrets() {
  const secrets = [];
  if (isUsableSecret(process.env.AI_VIDEO_LINK_SECRET)) secrets.push(process.env.AI_VIDEO_LINK_SECRET.trim());
  String(process.env.AI_VIDEO_LINK_SECRET_PREVIOUS || '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(isUsableSecret)
    .forEach((entry) => secrets.push(entry));
  return secrets;
}

function deriveRawToken(secret, candidateId, sessionId) {
  return crypto
    .createHmac('sha256', secret)
    .update(`${DERIVATION_LABEL}:${String(candidateId)}:${String(sessionId)}`)
    .digest('hex');
}

// Issues the token for a brand-new session under the current secret.
function issueSessionToken(candidateId) {
  const secret = requireCurrentSecret();
  const sessionId = crypto.randomUUID();
  const rawToken = deriveRawToken(secret, candidateId, sessionId);
  return { sessionId, rawToken, tokenHash: sha256Hex(rawToken) };
}

// A fresh token for an EXISTING session (6.12 reissue). It is random, not derived, so it cannot be
// re-derived later (recoverRawToken returns null for such a session): it exists only for the delivery
// that follows the reissue, and a later retry reissues again (capped at 3 by the repository verb).
function issueReissuedToken() {
  const rawToken = crypto.randomBytes(32).toString('hex');
  return { rawToken, tokenHash: sha256Hex(rawToken) };
}

function hashesMatch(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

// Re-derives the raw token of an existing session, accepted only when its hash
// equals the stored tokenHash (the hash proves which key was used, so no key id
// is stored). Returns null for sessions that cannot be recovered: a legacy
// session with no sessionId, or one created under a key that is no longer
// configured. Such a session is never invalidated — only its re-send is.
function recoverRawToken(candidate) {
  const session = candidate?.ai_video_interview;
  if (!session?.sessionId || !session?.tokenHash) return null;
  for (const secret of candidateSecrets()) {
    const rawToken = deriveRawToken(secret, candidate._id, session.sessionId);
    if (hashesMatch(sha256Hex(rawToken), session.tokenHash)) return rawToken;
  }
  return null;
}

function buildLinkUrl(rawToken) {
  const base = (process.env.FRONTEND_BASE_URL || 'http://localhost:3000').replace(/\/$/, '');
  return `${base}/ai-video-interview/${rawToken}`;
}

module.exports = {
  AiLinkSecretMissingError,
  MIN_SECRET_LENGTH,
  sha256Hex,
  requireCurrentSecret,
  deriveRawToken,
  issueSessionToken,
  issueReissuedToken,
  recoverRawToken,
  buildLinkUrl,
};
