'use strict';

// Pure decisions for AI-video invitations and session access. No I/O, so the
// invite routine, the controllers and the tests share one definition of "what
// is allowed in this state".

// Candidates past the AI round. `screened` is here too: the AI-pass handoff is
// what writes it, and a screened candidate must never be re-invited or have a
// session replaced, by an automatic event or by the manual button.
const PROTECTED_CANDIDATE_STATUSES = [
  'screened',
  'ai_video_completed',
  'l1_scheduling_requested',
  'l1_scheduled',
  'l1_completed',
  'l2_scheduling_requested',
  'l2_scheduled',
  'l2_completed',
  'hired',
];

// Statuses an AUTOMATIC invite may act on. Anything else — rejected, hold,
// shortlisted, hr_review — is closed out of the automatic pipeline and an
// event must not revive it.
const AUTO_INVITE_CANDIDATE_STATUSES = ['new', 'contacted', 'ai_video_requested'];

const INVITE_TTL_HOURS = 48;
const DEFAULT_COMPLETION_GRACE_MINUTES = 120;
const MAX_COMPLETION_GRACE_MINUTES = 720;

// How long after `expiresAt` a candidate who JOINED BEFORE it may still
// reconnect and submit. 0 restores the previous hard-expiry behaviour.
function completionGraceMs(env = process.env) {
  const raw = env.AI_VIDEO_COMPLETION_GRACE_MINUTES;
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return DEFAULT_COMPLETION_GRACE_MINUTES * 60 * 1000;
  }
  const minutes = Number(raw);
  if (!Number.isFinite(minutes) || minutes < 0) return DEFAULT_COMPLETION_GRACE_MINUTES * 60 * 1000;
  return Math.min(minutes, MAX_COMPLETION_GRACE_MINUTES) * 60 * 1000;
}

function time(value) {
  if (!value) return null;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

// Legacy Google Meet sessions are preserved untouched: this step neither
// replaces nor converts them.
function isLegacyMeetSession(aiSession) {
  return !!aiSession && (aiSession.mode === 'google_meet' || !!aiSession.meetSpaceName || !!aiSession.meetUrl);
}

function isSessionExpired(aiSession, now = new Date()) {
  const expiresAt = time(aiSession?.expiresAt);
  return expiresAt !== null && expiresAt < now.getTime();
}

// Access rule for a WebRTC session (view, join, media, complete).
//   - before expiry: allowed;
//   - after expiry: allowed only for a session that was already joined at or
//     before expiry, is in-progress (or just completed), and is still inside
//     the grace window. A session never joined in time is expired.
function evaluateSessionWindow(aiSession, now = new Date(), graceMs = completionGraceMs()) {
  const expiresAt = time(aiSession?.expiresAt);
  if (expiresAt === null || now.getTime() <= expiresAt) return { ok: true, graceUsed: false };
  const startedAt = time(aiSession?.started_at);
  const joinedInTime = startedAt !== null && startedAt <= expiresAt;
  const status = aiSession?.status;
  const eligibleStatus = status === 'in-progress' || status === 'completed';
  if (joinedInTime && eligibleStatus && now.getTime() <= expiresAt + graceMs) {
    return { ok: true, graceUsed: true };
  }
  return { ok: false, reason: 'EXPIRED' };
}

const REFUSALS = {
  PROTECTED: { code: 'AI_INTERVIEW_CANDIDATE_PAST_AI', message: 'This candidate has already progressed past the AI interview; an invitation cannot be created.' },
  IN_PROGRESS: { code: 'AI_INTERVIEW_IN_PROGRESS', message: 'The candidate has started the AI interview; the session cannot be replaced.' },
  COMPLETED: { code: 'AI_INTERVIEW_ALREADY_COMPLETED', message: 'The AI interview has already been completed; no new invitation can be created.' },
  QUESTIONS_NOT_READY: { code: 'AI_INTERVIEW_QUESTIONS_NOT_READY', message: 'This role has no saved AI-interview questions yet. Add them to the job description before inviting the candidate.' },
  LEGACY_MEET: { code: 'AI_INTERVIEW_LEGACY_MEET_SESSION', message: 'This candidate has a Google Meet interview session, which this action does not replace or convert.' },
};

// A never-joined session: active ones are reused (or rotated on explicit
// request); expired ones are renewed by the manual button and left alone by
// an automatic event.
function classifyRequested(ai, { manual, rotate, now, expected, statusOverride }) {
  if (isSessionExpired(ai, now)) {
    return manual
      ? { action: 'replace', expected, statusOverride, reason: 'renew_expired' }
      : { action: 'noop', reason: 'session_expired' };
  }
  if (manual && rotate) return { action: 'replace', expected, statusOverride, reason: 'rotate' };
  return { action: 'reuse', statusOverride, reason: 'reuse_active' };
}

// Classifies what an invite request may do given the candidate and trigger.
//   create  — no usable session: reserve a new one
//   reuse   — an active, never-joined session: re-deliver its link
//   replace — a never-joined session the recruiter renews or explicitly rotates
//   refuse  — manual request that must not proceed (409 with `refusal`)
//   noop    — automatic request that must do nothing
// Session state alone never makes a closed-out candidate (rejected/hold/...)
// eligible for an AUTOMATIC invite; the manual button remains the explicit
// override for those, reported to the caller as `statusOverride`.
function classifyInvite(candidate, { trigger, rotate = false, now = new Date() }) {
  const manual = trigger === 'manual';
  const blocked = (refusal, reason) => (manual ? { action: 'refuse', refusal, reason } : { action: 'noop', reason });

  if (PROTECTED_CANDIDATE_STATUSES.includes(candidate.status)) return blocked(REFUSALS.PROTECTED, 'candidate_protected');
  const autoEligible = AUTO_INVITE_CANDIDATE_STATUSES.includes(candidate.status);
  if (!manual && !autoEligible) return { action: 'noop', reason: 'candidate_status_not_eligible' };

  const ai = candidate.ai_video_interview || {};
  if (isLegacyMeetSession(ai)) return blocked(REFUSALS.LEGACY_MEET, 'legacy_meet_session');

  const statusOverride = manual && !autoEligible;
  const expected = { tokenHash: ai.tokenHash || null, status: ai.status || null };
  const status = ai.status || 'not_started';

  if (status === 'completed') return blocked(REFUSALS.COMPLETED, 'session_completed');
  if (status === 'in-progress') return blocked(REFUSALS.IN_PROGRESS, 'session_in_progress');
  if (status === 'requested') return classifyRequested(ai, { manual, rotate, now, expected, statusOverride });
  return { action: 'create', expected, statusOverride, reason: 'no_session' };
}

module.exports = {
  PROTECTED_CANDIDATE_STATUSES,
  AUTO_INVITE_CANDIDATE_STATUSES,
  INVITE_TTL_HOURS,
  REFUSALS,
  completionGraceMs,
  isLegacyMeetSession,
  isSessionExpired,
  evaluateSessionWindow,
  classifyInvite,
};
