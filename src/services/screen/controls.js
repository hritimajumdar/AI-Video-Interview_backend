'use strict';

const { randomUUID } = require('node:crypto');
const screen = require('./analysis');
const vision = require('./vision');

// A connection means the candidate is sharing and has opted in.
// A separate analysis run exists only between the start and stop tools.
const connections = new Map();

function disconnect(id) {
  const connection = connections.get(id);
  connections.delete(id);
  screen.stop(id);
  connection?.end();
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
      error: run?.error,
      paused: run?.paused,
      intervalMs: screen.intervalMs,
      // Candidates must never receive the interviewer's saved questions.
      snapshot: options.lab ? screen.state(id) : undefined,
    };
    response.write('data: ' + JSON.stringify(data) + '\n\n');
  }

  const connection = { ...options, sendStatus, end: () => response.end() };
  connections.set(id, connection);
  const heartbeat = setInterval(() => {
    if (options.lab) sendStatus();
    else response.write(': connected\n\n');
  }, 15000);
  response.on('close', () => {
    clearInterval(heartbeat);
    if (connections.get(id) === connection) disconnect(id);
  });
  sendStatus();
}

function call(id, tool, body = {}) {
  const connection = connections.get(id);
  switch (tool) {
    case 'start_screen_analysis': {
      if (!connection) return { active: false, reason: 'Waiting for screen sharing and consent' };
      if (!connection.demo && !vision.available()) {
        throw Object.assign(new Error('Configure VISION_API_KEY on the backend.'), { statusCode: 503 });
      }
      if (!screen.current(id)) {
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
      const result = screen.guidance(id, turn, String(body.spoken_question_id || ''));
      connection?.sendStatus();
      return result;
    }
    default:
      throw Object.assign(new Error('Unknown screen tool'), { statusCode: 404 });
  }
}

module.exports = { connect, disconnect, call };
