'use strict';

const crypto = require('crypto');

// The questions a WebRTC AI interview may ask. Pure: no I/O.
//
// Source of truth is the JD's saved `ai` interview round, and nothing else. The
// screening sections, the `l1` round and free-form generation are NOT fallbacks
// here: a JD with no usable AI-round question has no AI interview to run.
// (`questionBank.status` only records JD publication, never AI-question
// approval, so it is deliberately not consulted.)

// Deterministic rotation over the stored AI-round bank (10 stored -> 5-7 asked).
// Same candidateId always yields the same subset (stable across rejoins);
// different candidates spread across the bank via sha256 offset.
const AI_ROTATION_TARGET = 6;
const AI_ROTATION_MIN_BANK = 8;

// How a persisted plan came to exist.
//   ai-round               selected from the saved AI round at first start
//   legacy-rejoin          first selected on a REJOIN of a session that started
//                          before plans were stored (AI round at rejoin time)
//   legacy-rejoin-fallback same, but the AI round was empty and the pre-change
//                          fallback sources were used to keep that rejoin alive
// A legacy-* plan is what the interviewer is told NOW. It is never a record of
// what an earlier connection of that session actually asked.
const PLAN_SOURCES = ['ai-round', 'legacy-rejoin', 'legacy-rejoin-fallback'];

function hashOffset(candidateId, len) {
  if (!len || len <= 0) return 0;
  const id = String(candidateId || 'guest');
  const hex = crypto.createHash('sha256').update(id).digest('hex').slice(0, 8);
  return parseInt(hex, 16) % len;
}

function selectAiSubset(questions, candidateId, target = AI_ROTATION_TARGET) {
  const list = Array.isArray(questions) ? questions.filter(Boolean) : [];
  if (list.length < AI_ROTATION_MIN_BANK) return [...list];
  const count = Math.min(Math.max(5, target), 7, list.length);
  const start = hashOffset(candidateId, list.length);
  const out = [];
  for (let i = 0; i < count; i += 1) out.push(list[(start + i) % list.length]);
  return out;
}

const INDICATOR_ORDER = ['A', 'B', 'C', 'D', 'E', 'F'];
const UNKEYED = '';

// One spoken line per question: the text a recruiter saved, trimmed, with any
// internal line breaks flattened so a question cannot add prompt structure.
function questionText(question) {
  const raw = typeof question === 'string' ? question : question?.text;
  return typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
}

// The full saved AI-round bank, in saved order, blanks removed. Empty when the
// JD has no AI round or its round holds no usable question.
function usableAiQuestions(job) {
  if (!job || !Array.isArray(job.interviewQuestions)) return [];
  const aiRound = job.interviewQuestions.find((round) => String(round?.round || '').toLowerCase() === 'ai');
  if (!aiRound || !Array.isArray(aiRound.questions)) return [];
  return aiRound.questions.map(questionText).filter(Boolean);
}

// The saved bank as { text, indicatorKey } items, same order and blank filtering
// as usableAiQuestions. indicatorKey is '' for manual and pre-indicator questions.
function usableAiBank(job) {
  if (!job || !Array.isArray(job.interviewQuestions)) return [];
  const aiRound = job.interviewQuestions.find((round) => String(round?.round || '').toLowerCase() === 'ai');
  if (!aiRound || !Array.isArray(aiRound.questions)) return [];
  return aiRound.questions
    .map((q) => ({ text: questionText(q), indicatorKey: keyOf(q) }))
    .filter((item) => item.text);
}

function keyOf(item) {
  return item && typeof item === 'object' && typeof item.indicatorKey === 'string' ? item.indicatorKey.trim() : UNKEYED;
}

const dedupeKey = (text) => text.toLowerCase().replace(/\s+/g, ' ').trim();

// Tie-break order for buckets: A-F, any other key, then the unkeyed bucket last.
function bucketRank(key) {
  if (key === UNKEYED) return 1000;
  const i = INDICATOR_ORDER.indexOf(key);
  return i >= 0 ? i : 100;
}

// Slots per bucket for `target` picks, from bucket sizes. Pure.
//   1. Proportional largest remainder on size / total. Ties on the remainder go
//      to the larger bucket, then to bucket order (A-F, other keys, unkeyed last).
//   2. A bucket never gets more slots than it has questions; a surplus goes to
//      the next bucket in the same priority order that still has room.
//   3. Zero-slot repair: each non-empty bucket left with 0 slots (larger first,
//      then bucket order) takes one slot from the bucket holding the most slots
//      (ties: larger bucket, then later order), only while that donor keeps at
//      least 1. With more buckets than slots, some buckets necessarily stay at 0.
// The result is an approximate integer allocation, not an exact proportion.
function allocateSlots(buckets, target) {
  const total = buckets.reduce((sum, b) => sum + b.size, 0);
  const rows = buckets.map((b) => {
    const exact = (target * b.size) / total;
    const floor = Math.floor(exact);
    return { key: b.key, size: b.size, rank: bucketRank(b.key), slots: Math.min(b.size, floor), remainder: exact - floor };
  });
  const priority = [...rows].sort((a, b) => b.remainder - a.remainder || b.size - a.size || a.rank - b.rank);
  let leftover = target - rows.reduce((sum, r) => sum + r.slots, 0);
  while (leftover > 0) {
    let gave = false;
    for (const row of priority) {
      if (leftover <= 0) break;
      if (row.slots >= row.size) continue;
      row.slots += 1;
      leftover -= 1;
      gave = true;
    }
    if (!gave) break;
  }
  const starved = rows.filter((r) => r.slots === 0).sort((a, b) => b.size - a.size || a.rank - b.rank);
  for (const row of starved) {
    const donor = rows
      .filter((r) => r.slots > 1)
      .sort((a, b) => b.slots - a.slots || b.size - a.size || b.rank - a.rank)[0];
    if (!donor) break;
    donor.slots -= 1;
    row.slots += 1;
  }
  return new Map(rows.map((r) => [r.key, r.slots]));
}

// Coverage-aware selection of `target` questions from a bank that has indicator
// keys. Pure and deterministic per candidate.
//   - Available = non-blank text, de-duplicated case-insensitively (the first
//     saved occurrence wins).
//   - Fewer than AI_ROTATION_MIN_BANK available: all of them, in saved order.
//   - Buckets are the indicator keys plus one unkeyed bucket (manual questions
//     and any keyless item), sized by availability and allocated by allocateSlots.
//   - Within a bucket: a contiguous wrapping window starting at
//     hashOffset(candidateId:key, size). Output is in saved bank order.
function selectCoverageSubset(items, candidateId, target = AI_ROTATION_TARGET) {
  const seen = new Set();
  const available = [];
  for (const item of Array.isArray(items) ? items : []) {
    const text = questionText(item);
    const dedupe = dedupeKey(text);
    if (!text || seen.has(dedupe)) continue;
    seen.add(dedupe);
    available.push({ text, key: keyOf(item) });
  }
  if (available.length < AI_ROTATION_MIN_BANK) return available.map((q) => q.text);

  const groups = new Map();
  available.forEach((q, index) => {
    if (!groups.has(q.key)) groups.set(q.key, []);
    groups.get(q.key).push(index);
  });
  const buckets = [...groups].map(([key, indexes]) => ({ key, size: indexes.length }));
  const slots = allocateSlots(buckets, Math.min(target, available.length));

  const chosen = new Set();
  for (const [key, indexes] of groups) {
    const count = slots.get(key) || 0;
    const start = hashOffset(`${candidateId}:${key}`, indexes.length);
    for (let i = 0; i < count; i += 1) chosen.add(indexes[(start + i) % indexes.length]);
  }
  return available.filter((_, index) => chosen.has(index)).map((q) => q.text);
}

// The screen-sharing exercise: from the question asking the candidate to share
// through the one asking them to stop. Null unless both are present in order.
function practicalBlock(texts) {
  const stop = texts.findIndex((text) => /\bstop (?:screen )?sharing\b/i.test(text)
    && !/\bshare\b/i.test(text));
  const start = texts.findIndex((text) => /\bshare\b.*\b(?:screen|window|editor)\b/i.test(text));
  return start >= 0 && start < stop ? { start, stop } : null;
}

// Keeps the whole exercise, fills the remaining slots by rotation, and returns
// saved order so sharing always comes before the task and stopping after it.
// ponytail: ignores indicator keys here; add coverage selection if keyed banks get exercises.
function selectAroundPractical(texts, { start, stop }, candidateId) {
  const others = texts.map((_, i) => i).filter((i) => i < start || i > stop);
  const count = Math.min(others.length, Math.max(1, AI_ROTATION_TARGET - (stop - start + 1)));
  const offset = hashOffset(candidateId, others.length);
  const chosen = new Set(Array.from({ length: count }, (_, i) => others[(offset + i) % others.length]));
  return texts.filter((_, i) => (i >= start && i <= stop) || chosen.has(i));
}

// `bank` is the saved AI-round bank: strings (legacy) or { text, indicatorKey }
// items. A bank with no keyed item takes the legacy path unchanged (fewer than
// AI_ROTATION_MIN_BANK: ask all; otherwise a contiguous window of 6). Any keyed
// item switches the bank to coverage-aware selection.
function buildQuestionPlan({ bank, candidateId, source = 'ai-round', now = new Date() }) {
  const list = Array.isArray(bank) ? bank : [];
  const keyed = list.some((q) => keyOf(q));
  const texts = list.map((q) => (typeof q === 'string' ? q : questionText(q))).filter(Boolean);
  const practical = texts.length >= AI_ROTATION_MIN_BANK ? practicalBlock(texts) : null;
  let questions;
  if (practical) questions = selectAroundPractical(texts, practical, candidateId);
  else questions = keyed ? selectCoverageSubset(list, candidateId) : selectAiSubset(texts, candidateId);
  if (questions.length === 0) return null;
  return { questions, selectedAt: now, source, bankSize: list.length };
}

// A stored plan, normalised from a hydrated or lean `ai_video_interview`, or
// null when the session has none (sessions that started before plans existed).
function readQuestionPlan(aiSession) {
  const plan = aiSession?.questionPlan;
  if (!plan || !Array.isArray(plan.questions) || plan.questions.length === 0) return null;
  return {
    questions: plan.questions.map(String),
    selectedAt: plan.selectedAt || null,
    source: plan.source || 'ai-round',
    bankSize: plan.bankSize ?? null,
  };
}

function sameQuestions(a, b) {
  const left = a?.questions;
  const right = b?.questions;
  return Array.isArray(left) && Array.isArray(right)
    && left.length === right.length
    && left.every((q, i) => q === right[i]);
}

module.exports = {
  AI_ROTATION_TARGET,
  AI_ROTATION_MIN_BANK,
  PLAN_SOURCES,
  hashOffset,
  selectAiSubset,
  usableAiQuestions,
  usableAiBank,
  allocateSlots,
  selectCoverageSubset,
  buildQuestionPlan,
  readQuestionPlan,
  sameQuestions,
};
