'use strict';

const { randomUUID } = require('node:crypto');
const vision = require('./vision');
const store = require('./store');
const logScreen = require('./log');
const { getSessionById } = require('../sessionStore');
const intervalMs = Number(process.env.SCREEN_CAPTURE_INTERVAL_MS || 1000);
if (!Number.isSafeInteger(intervalMs) || intervalMs < 1000 || intervalMs > 60000) {
  throw new Error('SCREEN_CAPTURE_INTERVAL_MS must be between 1000 and 60000');
}

// Keep images only in memory. Cancel a run if the browser stops sending frames.
const sessions = new Map();
const maxBatch = 5; // Most screenshots sent in one analysis.
const questionGapMs = 30000; // Time to answer one screen question before the next. Raise it if follow-ups feel rushed.
const leaseMs = Math.max(35000, intervalMs * 3);
function stop(id) {
  const run = sessions.get(id);
  if (!run) return;
  sessions.delete(id);
  run.controller.abort();
  run.pending = [];
  store.expire(id);
  run.notify();
}

function start(id, task, demo, lab, notify = () => {}) {
  stop(id);
  const run = {
    id,
    task,
    demo,
    lab,
    notify,
    questionReady: 0, // Capture time of the announced question, or 0.
    askedAt: 0, // When the interviewer last received a question, or 0.
    share: randomUUID(),
    controller: new AbortController(),
    last: Date.now(),
    seq: 0,
    pending: [],
    steps: [], // What the candidate did, oldest first: { captured, action }.
    busy: false,
    error: null,
  };
  sessions.set(id, run);
  return run.share;
}

function current(id) {
  const run = sessions.get(id);
  if (run && Date.now() - run.last > leaseMs) stop(id);
  return sessions.get(id);
}
setInterval(() => {
  for (const id of sessions.keys()) current(id);
}, 10000).unref();

function state(id) {
  const run = current(id);
  return {
    active: !!run,
    paused: !!run?.paused,
    busy: !!run?.busy,
    error: run?.error,
    received: run?.seq || 0,
    ...store.recent(id),
  };
}

function buildContext(run) {
  const { questions } = store.recent(run.id);
  const history = run.lab ? [] : getSessionById(run.id)?.transcriptHistory || [];
  return {
    task: run.task,
    summary: run.summary,
    steps: run.steps.slice(-5).map((step) => step.action),
    previous_screen: run.observation,
    questions: questions.slice(0, 6).map((item) => item.question),
    answers: history.slice(-3).map((turn) => String(turn.text).slice(0, 500)),
  };
}

// The model can describe a mirrored interview correctly while labeling it "other".
function visibleView({ view, observation }) {
  if (/\b(video interview|interview (interface|platform|window|screen|page)|recursive (shared )?(screen|display|mirror))\b/i.test(observation)
      && !/\b(editor|terminal)\b/i.test(view)) return 'interview';
  if (view === 'editor' && /\b(blank|empty) (code )?(editor|file)\b|\bno (visible )?code\b/i.test(observation)) {
    return 'empty_editor';
  }
  return view || 'unclear';
}

function technicalQuestion(view, question) {
  if (!question || !['editor', 'terminal'].includes(view)) return null;
  if (/\b(share|re-?share|show|open|switch to|display|bring up)\b.{0,90}\b(editor|window|screen|implementation|code|terminal|IDE)\b/i.test(question)) return null;
  return question;
}

async function analyzeFrames(run, frames) {
  const frame = frames.at(-1);
  const started = Date.now();
  const context = buildContext(run);
  const signal = AbortSignal.any([run.controller.signal, AbortSignal.timeout(20000)]);
  const result = await vision.analyze(frames.map((item) => item.image), context, run.demo, signal);

  // A late response must never revive a stopped share.
  if (current(run.id) !== run) return;
  logScreen(run.id, 'frame_analyzed', {
    frame: frame.seq, images: frames.length, queueMs: started - frame.captured, visionMs: Date.now() - started,
  });
  const view = visibleView(result);
  if (run.view !== view) {
    if (run.questionReady) store.expire(run.id);
    run.questionReady = 0;
    run.view = view;
    logScreen(run.id, 'screen_view', { frame: frame.seq, view });
  }
  // Ask only about visible work, and leave time to answer. Otherwise every delivered
  // question is replaced by a reworded one and the interviewer calls the tool in a loop.
  const answering = Date.now() - run.askedAt < questionGapMs;
  result.question = answering ? null : technicalQuestion(view, result.question);
  const created = store.save(run.id, run.share, frame.seq, frame.captured, result, context.questions);
  if (created) {
    // Announce again only after the last announced question has expired unread.
    if (frame.captured - run.questionReady > store.QUESTION_TTL_MS) run.questionReady = frame.captured;
    logScreen(run.id, 'question_generated', { frame: frame.seq, question: result.question, elapsedMs: Date.now() - frame.captured });
  }
  run.summary = result.summary;
  run.captured = frame.captured;
  run.observation = result.observation;
  if (result.action) run.steps = [...run.steps.slice(-7), { captured: frame.captured, action: result.action }];
  run.error = null;
}

// One analysis at a time, so each one continues from the last. Screenshots that arrive
// meanwhile are analyzed together, in order, in the next request.
async function processFrames(run) {
  run.busy = true;
  while (run.pending.length && current(run.id) === run) {
    const frames = run.pending;
    run.pending = [];
    try {
      await analyzeFrames(run, frames);
    } catch (err) {
      if (current(run.id) !== run) break;
      logScreen(run.id, 'analysis_failed', { frame: frames.at(-1).seq, permanent: !!err.permanent });
      if (err.permanent) {
        run.error = err.message;
        run.paused = true;
        run.pending = [];
        break;
      }
      run.error = 'Analysis failed. Check vision settings and retry on the next capture.';
    }
    if (run.pending.length) run.notify();
  }
  run.busy = false;
  if (sessions.get(run.id) === run) run.notify();
}

function enqueue(run, image, seq) {
  run.last = Date.now();
  run.seq = seq;
  // ponytail: a slow model drops the oldest waiting images. Raise maxBatch if steps go missing.
  run.pending = [...run.pending, { image, seq, captured: run.last }].slice(-maxBatch);
  logScreen(run.id, 'screenshot_received', { frame: seq, bytes: image.length });
  if (!run.busy) void processFrames(run);
  run.notify();
}

function status(run) {
  if (!run) return 'inactive';
  if (run.error || run.paused) return 'unavailable';
  if (!run.captured) return 'pending';
  return Date.now() - run.captured > leaseMs ? 'unavailable' : 'ready';
}

// The complete get_screen_question reply. Fields other than status are null until ready.
// While describing, the candidate asked about their screen: answer that and keep the question.
function reply(id, turn, describe = false) {
  const run = current(id);
  const ready = status(run) === 'ready';
  const question = (ready && !describe && store.nextQuestion(id, run.share, turn)?.question) || null;
  if (question) run.askedAt = Date.now();
  return {
    status: status(run),
    question,
    screen: ready ? run.observation : null,
    steps: ready ? run.steps.map((step) => `${Math.round((Date.now() - step.captured) / 1000)}s ago: ${step.action}`) : null,
    summary: ready ? run.summary : null,
  };
}

module.exports = { intervalMs, current, start, stop, state, enqueue, reply };
