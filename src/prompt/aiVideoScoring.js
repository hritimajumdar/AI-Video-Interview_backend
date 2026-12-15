'use strict';

// Overall AI-video score from the evaluator's per-question scores.
//
// Intended behaviour (from the evaluator prompt): the overall score is the mean
// of the answered questions' scores, skipped/unanswered questions (null) are
// excluded, and the holistic `score` is only the fallback when no per-question
// score is usable. The model output is untrusted, so each entry is sanitised
// before it can move the mean: a bad entry is dropped, never reinterpreted.

const MAX_QUESTIONS = 12;

function numericScore(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/**
 * @param {unknown} questionScores model-supplied `question_scores` array
 * @param {number} [expectedCount] questions in the stored plan (0/unknown = legacy session)
 * @returns {{ mean: number|null, used: number, dropped: number }}
 *   mean is null when no entry is usable (caller falls back to the holistic score).
 */
function aggregateQuestionScores(questionScores, expectedCount = 0) {
  if (!Array.isArray(questionScores)) return { mean: null, used: 0, dropped: 0 };
  const limit = expectedCount > 0 ? Math.min(expectedCount, MAX_QUESTIONS) : MAX_QUESTIONS;
  const seen = new Set();
  const scores = [];
  let dropped = 0;
  questionScores.slice(0, MAX_QUESTIONS * 2).forEach((entry, position) => {
    if (!entry || typeof entry !== 'object' || entry.score === null || entry.score === undefined) return;
    const n = Number.isInteger(entry.n) ? entry.n : position + 1;
    const value = numericScore(entry.score);
    if (value === null || n < 1 || n > limit || seen.has(n)) {
      dropped += 1;
      return;
    }
    seen.add(n);
    scores.push(Math.max(0, Math.min(100, value)));
  });
  if (scores.length === 0) return { mean: null, used: 0, dropped };
  return { mean: scores.reduce((a, b) => a + b, 0) / scores.length, used: scores.length, dropped };
}

/**
 * Final 0-100 integer score for a parsed evaluator response: the mean of the
 * usable per-question scores, else the holistic `score`.
 */
function overallScore(parsed, expectedCount = 0) {
  const { mean, dropped } = aggregateQuestionScores(parsed.question_scores, expectedCount);
  const raw = mean === null ? Number(parsed.score) || 0 : mean;
  return { score: Math.max(0, Math.min(100, Math.round(raw))), dropped };
}

module.exports = { aggregateQuestionScores, overallScore, MAX_QUESTIONS };
