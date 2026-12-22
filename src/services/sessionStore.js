'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_FILE = path.join(__dirname, '..', '..', 'data', 'sessions.json');

function ensureStore() {
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  if (!fs.existsSync(DATA_FILE)) fs.writeFileSync(DATA_FILE, JSON.stringify({ sessions: [] }, null, 2));
}

function readStore() {
  ensureStore();
  return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
}

function writeStore(store) {
  fs.writeFileSync(DATA_FILE, JSON.stringify(store, null, 2));
}

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function newId() {
  return crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex');
}

function nowIso() {
  return new Date().toISOString();
}

function getSessionByToken(token) {
  const store = readStore();
  const tokenHash = hashToken(token);
  const session = store.sessions.find((s) => s.tokenHash === tokenHash) || null;
  return session ? normalizeSession(session) : null;
}

function saveSession(session) {
  const store = readStore();
  const idx = store.sessions.findIndex((s) => s.id === session.id);
  if (idx >= 0) store.sessions[idx] = session;
  else store.sessions.push(session);
  writeStore(store);
  return session;
}

function normalizeSession(session) {
  if (!session || typeof session !== 'object') return session;
  // Canonical screen-observation mapping defaults (backward-compatible).
  if (!session.screenObservationSessionId) session.screenObservationSessionId = session.id;
  if (!session.observerStatus) session.observerStatus = 'idle';
  if (!Object.prototype.hasOwnProperty.call(session, 'observerStartedAt')) session.observerStartedAt = null;
  if (!Object.prototype.hasOwnProperty.call(session, 'observerLastSeenAt')) session.observerLastSeenAt = null;
  if (!Object.prototype.hasOwnProperty.call(session, 'voicekitSessionId')) session.voicekitSessionId = null;
  if (!Object.prototype.hasOwnProperty.call(session, 'livekitRoomName')) session.livekitRoomName = null;
  if (!Object.prototype.hasOwnProperty.call(session, 'livekitRoomSid')) session.livekitRoomSid = null;
  return session;
}

function getSessionById(sessionId) {
  const store = readStore();
  const session = store.sessions.find((s) => s.id === sessionId) || null;
  return session ? normalizeSession(session) : null;
}

function createSession(input) {
  const token = input.token || crypto.randomBytes(24).toString('hex');
  const id = newId();
  const session = normalizeSession({
    id,
    tokenHash: hashToken(token),
    rawTokenForLab: token, // lab-only convenience; production stores hash only
    candidateId: input.candidateId || newId(),
    candidateName: input.candidateName || 'Candidate',
    candidateFirstName: input.candidateFirstName || String(input.candidateName || 'Candidate').split(' ')[0],
    candidateLastName: input.candidateLastName || '',
    jobTitle: input.jobTitle || 'AI Interview',
    jobSummary: input.jobSummary || '',
    mustSkills: input.mustSkills || [],
    goodSkills: input.goodSkills || [],
    questionBank: input.questions || [],
    companyName: input.companyName || process.env.COMPANY_NAME || 'HireBot Lab',
    hiringClientName: input.hiringClientName || null,
    status: 'requested',
    mode: 'webrtc',
    roomId: `ai-video-${newId().slice(0, 8)}`,
    // Canonical main-interview <-> observer mapping.
    voicekitSessionId: null,
    livekitRoomName: null,
    livekitRoomSid: null,
    screenObservationSessionId: id,
    observerStatus: 'idle',
    observerStartedAt: null,
    observerLastSeenAt: null,
    expiresAt: input.expiresAt || new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString(),
    createdAt: nowIso(),
    updatedAt: nowIso(),
    startedAt: null,
    completedAt: null,
    questionPlan: null,
    result: null,
    uploads: {},
  });
  saveSession(session);
  return { session, token };
}

function listSessions() {
  return readStore().sessions;
}

module.exports = { hashToken, getSessionByToken, getSessionById, saveSession, createSession, listSessions, normalizeSession };
