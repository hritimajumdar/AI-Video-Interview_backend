'use strict';

const { randomUUID } = require('node:crypto');
const screen = require('./analysis');
const vision = require('./vision');
const logScreen = require('./log');

// A connection means the candidate is sharing a window for analysis.
// A separate analysis run exists only between the start and stop tools.
const connections = new Map();

function disconnect(id) {
  const connection = connections.get(id);
  if (!connection) return;
  if (connection.practical && screen.current(id)) call(id, 'stop_screen_analysis', {}, 'share');
  connections.delete(id);
  screen.stop(id);
  connection.end();
  logScreen(id, 'screen_disconnected', { lab: connection.lab });
}

function connect(id, options, response) {
  disconnect(id);
  response.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    'X-Accel-Buffering': 'no',
  });

  function sendStatus() {
    const run = screen.current(id);
    const data = {
      id,
      share: run?.share,
      error: run?.error || connection.error,
      questionReady: options.practical && run?.questionReady ? true : undefined,
      describeRequest: options.practical ? run?.describeRequest : undefined,
      view: options.practical && !run?.error ? run?.view : undefined,
      paused: run?.paused,
      intervalMs: screen.intervalMs,
      // Candidates must never receive the interviewer's saved questions.
      snapshot: options.lab ? screen.state(id) : undefined,
    };
    response.write('data: ' + JSON.stringify(data) + '\n\n');
  }

  const connection = { ...options, sendStatus, end: () => response.end() };
  connections.set(id, connection);
  logScreen(id, 'screen_connected', { lab: options.lab, practical: options.practical });
  // A live interview share starts the same tool as VoiceKit. Repeated starts reuse the run.
  if (options.practical) {
    try {
      call(id, 'start_screen_analysis', {}, 'share');
    } catch {
      connection.error = 'Analysis unavailable. Check backend settings.';
    }
  }
  const heartbeat = setInterval(() => {
    if (options.lab) sendStatus();
    else response.write(': connected\n\n');
  }, 15000);
  response.on('close', () => {
    clearInterval(heartbeat);
    if (connections.get(id) === connection) disconnect(id);
  });
  if (!screen.current(id)) sendStatus();
}

function call(id, tool, body = {}, source = 'webhook') {
  const name = tool.slice(0, 64);
  try {
    const result = execute(id, tool, body, source);
    logScreen(id, 'tool', { source, name, active: result.active, action: result.guidance?.action,
      reason: result.reason });
    return result;
  } catch (error) {
    logScreen(id, 'tool', { source, name, status: error.statusCode || 500 });
    throw error;
  }
}

function candidateTurn(id, text) {
  const run = screen.current(id);
  if (!run) return;
  const asksAboutScreen = /\b(?:can|could|do|are|what|whether|is|describe|tell me)\b.{0,80}\b(?:see|seeing|visible|showing|looking at|on my screen|in my screen|sharing|what I(?:'m| am) doing)\b/i.test(text);
  run.describeUntil = asksAboutScreen ? Date.now() + 12000 : 0;
  if (asksAboutScreen) {
    run.describeRequest = (run.describeRequest || 0) + 1;
    run.notify();
  }
}

function execute(id, tool, body, source) {
  const connection = connections.get(id);
  switch (tool) {
    case 'start_screen_analysis': {
      if (!connection) return { active: false, reason: 'Waiting for screen sharing' };
      if (!connection.demo && !vision.available()) {
        throw Object.assign(new Error('Configure VISION_API_KEY on the backend.'), { statusCode: 503 });
      }
      if (!screen.current(id)) {
        connection.error = null;
        screen.start(id, connection.task, connection.demo, connection.lab, connection.sendStatus);
        connection.sendStatus();
      }
      return { active: true, intervalMs: screen.intervalMs };
    }
    case 'stop_screen_analysis':
      screen.stop(id);
      return { active: false };
    case 'get_screen_question': {
      const turn = String(body.turn_id || randomUUID()).slice(0, 128);
      const run = screen.current(id);
      const spoken = String(body.spoken_question_id || '');
      const describe = source === 'webhook' && Date.now() < run?.describeUntil;
      const result = screen.guidance(id, turn, spoken, describe);
      if (source === 'webhook') {
        result.screen_context = screen.screenContext(run);
        if (describe && result.screen_context.status === 'ready') {
          result.screen_answer = result.screen_context.latest_observation;
        }
        logScreen(id, 'screen_context_returned', {
          describe,
          frame: result.screen_context.frame, ageSeconds: result.screen_context.age_seconds, updating: result.screen_context.updating,
          view: result.screen_context.view, status: result.screen_context.status,
        });
        result.screen_context_available = result.screen_context.status === 'ready';
      }
      if (run && result.guidance.action === 'ask') {
        run.questionReady = false;
        logScreen(id, 'question_delivered', { source, questionId: result.guidance.question_id });
      }
      connection?.sendStatus();
      return result;
    }
    default:
      throw Object.assign(new Error('Unknown screen tool'), { statusCode: 404 });
  }
}

function interviewConnections() {
  return [...connections].filter(([, connection]) => !connection.lab).map(([id]) => id);
}

module.exports = { interviewConnections, connect, disconnect, call, candidateTurn };
