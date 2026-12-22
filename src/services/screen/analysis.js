'use strict';

const { randomUUID } = require('node:crypto');
const vision = require('./vision');
const store = require('./store');
const { getSessionById } = require('../sessionStore');
const intervalMs = Number(process.env.SCREEN_CAPTURE_INTERVAL_MS || 3000);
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
    share: randomUUID(),
    controller: new AbortController(),
    last: Date.now(),
    seq: 0,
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
  const { events, questions } = store.recent(run.id);
  const history = run.lab ? [] : getSessionById(run.id)?.transcriptHistory || [];
  return {
    task: run.task,
    summary: events[0]?.summary,
    events: events.map((event) => event.observation).reverse(),
    questions: questions.map((item) => item.question),
    answers: history.slice(-3).map((turn) => String(turn.text).slice(0, 500)),
  };
}

async function analyzeFrame(run, frame) {
  const context = buildContext(run);
  const signal = AbortSignal.any([run.controller.signal, AbortSignal.timeout(20000)]);
  const result = await vision.analyze(frame.image, context, run.demo, signal);

  // Stop or restart may have happened while we waited for the provider.
  if (current(run.id) !== run) return;
  store.save(run.id, run.share, frame.seq, frame.captured, result, context.questions);
  run.hasObservation = true;
  run.error = null;
}

// One worker per interview. If the model falls behind, only the newest frame waits.
async function processFrames(run) {
  run.busy = true;
  while (run.pending && current(run.id) === run) {
    const frame = run.pending;
    run.pending = null;
    try {
      await analyzeFrame(run, frame);
    } catch (err) {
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
  run.busy = false;
  if (sessions.get(run.id) === run) run.notify();
}

function enqueue(run, image, seq) {
  run.last = Date.now();
  run.seq = seq;
  run.pending = { image, seq, captured: run.last };
  if (!run.busy) void processFrames(run);
  run.notify();
}

function guidance(id, turn, spoken) {
  const run = current(id);
  const available = !!run && !run.error;
  store.confirmSpoken(id, spoken);
  const q = available ? store.nextQuestion(id, run.share, turn) : null;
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

module.exports = { intervalMs, current, start, stop, state, enqueue, guidance };
