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
const leaseMs = Math.max(35000, intervalMs * 3);
function stop(id) {
  const run = sessions.get(id);
  if (!run) return;
  sessions.delete(id);
  run.controller.abort();
  run.pending = null;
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
    questionReady: false,
    share: randomUUID(),
    controller: new AbortController(),
    last: Date.now(),
    seq: 0,
    observations: [],
    workers: 0,
    get busy() { return this.workers > 0; },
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
    events: run.observations.slice(-3),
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

async function analyzeFrame(run, frame) {
  const started = Date.now();
  const context = buildContext(run);
  const signal = AbortSignal.any([run.controller.signal, AbortSignal.timeout(20000)]);
  const result = await vision.analyze(frame.image, context, run.demo, signal);

  // An older response must never overwrite a newer screen or revive a stopped share.
  if (current(run.id) !== run || run.paused || frame.seq <= (run.analyzedFrame || 0)) return;
  logScreen(run.id, 'frame_analyzed', {
    frame: frame.seq, queueMs: started - frame.captured, visionMs: Date.now() - started,
  });
  const view = visibleView(result);
  if (run.view !== view) {
    if (run.questionReady) store.expire(run.id);
    run.questionReady = false;
    run.view = view;
    logScreen(run.id, 'screen_view', { frame: frame.seq, view });
  }
  if (view === 'editor' || view === 'empty_editor' || view === 'terminal') {
    run.lastWork = { view, observation: result.observation, captured: frame.captured };
  }
  result.question = technicalQuestion(view, result.question);
  const created = store.save(run.id, run.share, frame.seq, frame.captured, result, context.questions);
  if (created) {
    run.questionReady = true;
    logScreen(run.id, 'question_generated', { frame: frame.seq, question: result.question, elapsedMs: Date.now() - frame.captured });
  }
  run.summary = result.summary;
  run.captured = frame.captured;
  run.analyzedFrame = frame.seq;
  if (run.observations.at(-1) !== result.observation) {
    run.observations = [...run.observations.slice(-7), result.observation];
  }
  run.hasObservation = true;
  run.error = null;
}

// One worker per interview. If the model falls behind, only the newest frame waits.
async function processFrames(run) {
  run.workers++;
  while (run.pending && current(run.id) === run) {
    const frame = run.pending;
    run.pending = null;
    try {
      await analyzeFrame(run, frame);
    } catch (err) {
      if (current(run.id) !== run || run.paused || frame.seq <= (run.analyzedFrame || 0)) continue;
      logScreen(run.id, 'analysis_failed', { frame: frame.seq, permanent: !!err.permanent });
      if (err.permanent) {
        run.error = err.message;
        run.paused = true;
        run.pending = null;
        break;
      }
      run.error = 'Analysis failed. Check vision settings and retry on the next capture.';
    }
    if (run.pending) run.notify();
  }
  run.workers--;
  if (sessions.get(run.id) === run) run.notify();
}

function enqueue(run, image, seq) {
  run.last = Date.now();
  run.seq = seq;
  run.pending = { image, seq, captured: run.last };
  logScreen(run.id, 'screenshot_received', { frame: seq, bytes: image.length });
  if (run.workers < (run.lab ? 1 : 2)) void processFrames(run);
  run.notify();
}

function screenContext(run) {
  if (!run) return { status: 'inactive' };
  if (run.error || run.paused) return { status: 'unavailable' };
  if (!run.hasObservation) return { status: 'pending' };
  const age = Date.now() - run.captured;
  if (age > leaseMs) return { status: 'stale' };
  return {
    status: 'ready',
    updating: run.seq > run.analyzedFrame,
    view: run.view,
    frame: run.analyzedFrame,
    previous_work: run.lastWork && run.lastWork.captured !== run.captured ? {
      view: run.lastWork.view,
      observation: run.lastWork.observation,
      age_seconds: Math.floor((Date.now() - run.lastWork.captured) / 1000),
    } : undefined,
    age_seconds: Math.floor(age / 1000),
    latest_observation: run.observations.at(-1),
    summary: run.summary,
    recent_steps: run.observations.slice(-4, -1),
  };
}

function guidance(id, turn, spoken, describe = false) {
  const run = current(id);
  const available = !!run && !run.error;
  store.confirmSpoken(id, spoken);
  const q = available && !describe && screenContext(run).status === 'ready'
    ? store.nextQuestion(id, run.share, turn) : null;
  const decision = {
    action: q ? 'ask' : 'wait',
    should_speak: !!q,
    question: q?.question || null,
    question_id: q?.id || null,
  };
  return {
    success: true,
    session_id: id,
    guidance: decision,
    decision,
    screen_context_available: available && !!run.hasObservation,
  };
}

module.exports = { intervalMs, current, start, stop, state, enqueue, guidance, screenContext };
