'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const http = require('node:http');
const { randomUUID } = require('node:crypto');
process.env.SCREEN_DB_PATH = ':memory:';
process.env.VISION_API_KEY = 'test-only';
process.env.VOICEKIT_WEBHOOK_SECRET = 'server-only';
const store = require('../src/services/sessionStore');
const session = { id: randomUUID(), status: 'in-progress', jobTitle: 'Developer' };
store.getSessionByToken = (token) => (token === 'candidate' ? session : null);
store.getSessionById = (id) => (id === session.id ? session : null);
store.saveSession = () => {};
const screen = require('../src/services/screen/analysis');
const vision = require('../src/services/screen/vision');
const { createApp } = require('../src/app');

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return 'http://127.0.0.1:' + server.address().port;
}

test('candidate image to vision provider to authenticated webhook, with isolation and turn retries', async (t) => {
  let request;
  process.env.VISION_API_BASE_URL = await listen(
    t,
    http.createServer(async (req, res) => {
      let text = '';
      for await (const chunk of req) text += chunk;
      request = JSON.parse(text);
      const content = JSON.stringify({
        observation: 'Query',
        summary: 'Pagination',
        question: 'Why offset?',
      });
      res.end(JSON.stringify({ choices: [{ message: { content } }] }));
    }),
  );
  const url = await listen(t, http.createServer(createApp()));
  const headers = { authorization: 'Bearer candidate', 'content-type': 'application/json' };
  const post = (path, body = '{}') =>
    fetch(url + '/api/screen/' + path, { method: 'POST', headers, body });
  const command = (name, secret = 'server-only') =>
    fetch(url + '/api/ai-video-interview/webhook/' + name, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-voicekit-webhook-secret': secret },
      body: JSON.stringify({ session_id: session.id }),
    });
  assert.equal((await command('start_screen_analysis', 'bad')).status, 401);
  assert.equal((await (await command('start_screen_analysis')).json()).active, false);
  const events = await post('events', '{"demo":true}');
  const reader = events.body.getReader();
  t.after(() => reader.cancel());
  const read = async () => JSON.parse(new TextDecoder().decode((await reader.read()).value).slice(6));
  assert.equal((await read()).share, undefined);
  assert.equal((await post('frames')).status, 409);
  assert.equal((await command('start_screen_analysis')).status, 200);
  const { share, snapshot } = await read();
  assert.equal(snapshot, undefined);
  await command('start_screen_analysis');
  assert.equal(screen.current(session.id).share, share);
  assert.ok(share);
  headers['x-screen-share'] = share;
  assert.equal((await post('tools/start_screen_analysis')).status, 403);
  headers['content-type'] = 'image/jpeg';
  headers['x-sequence'] = '1';
  assert.equal((await post('frames', 'invalid')).status, 400);
  const jpeg = Buffer.from([255, 216, 1, 255, 217]);
  assert.equal((await post('frames', jpeg)).status, 202);
  assert.equal((await post('frames', jpeg)).status, 409);
  for (let i = 0; i < 100 && screen.state(session.id).busy; i++) await delay(10);
  assert.match(request.messages[1].content[1].image_url.url, /^data:image\/jpeg;base64,/);
  assert.equal(screen.state(session.id).events[0].summary, 'Pagination');
  assert.equal(screen.guidance(randomUUID(), 'turn').guidance.action, 'wait');
  const tool = async (turn, spoken) => {
    const res = await fetch(url + '/api/ai-video-interview/webhook/get_screen_question', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-voicekit-webhook-secret': 'server-only' },
      body: JSON.stringify({ session_id: session.id, turn_id: turn, spoken_question_id: spoken }),
    });
    return (await res.json()).guidance;
  };
  const first = await tool('one');
  assert.equal(first.question, 'Why offset?');
  assert.deepEqual(await tool('one'), first);
  assert.equal((await tool('two', first.question_id)).action, 'wait');
  assert.equal(screen.state(session.id).questions[0].status, 'asked');
  assert.equal((await command('stop_screen_analysis')).status, 200);
  assert.equal((await post('frames', jpeg)).status, 409);
});

test('latest pending frame wins and late results cannot revive a stopped share', async (t) => {
  const id = randomUUID();
  screen.start(id, 'test', false, true);
  const run = screen.current(id);
  const pending = [];
  t.mock.method(vision, 'analyze', () => new Promise((resolve) => pending.push(resolve)));
  for (const seq of [1, 2, 3]) screen.enqueue(run, Buffer.from('image'), seq);
  assert.equal(run.pending.seq, 3);
  const result = { observation: 'test', summary: 'test', question: 'Why?' };
  pending.shift()(result);
  await delay(0);
  screen.stop(id);
  pending.shift()(result);
  await delay(0);
  assert.deepEqual(
    screen.state(id).events.map((e) => e.seq),
    [1],
  );
  assert.equal(screen.state(id).questions[0].status, 'expired');
  assert.equal(screen.guidance(id, 'turn').guidance.action, 'wait');
});

test('quota exhaustion pauses the queue and discards pending images', async (t) => {
  const id = randomUUID();
  screen.start(id, 'test', false, true);
  t.mock.method(global, 'fetch', async () =>
    Response.json({ error: { code: 'credit_balance_exhausted' } }, { status: 429 }),
  );
  const run = screen.current(id);
  screen.enqueue(run, Buffer.from('image'), 1);
  screen.enqueue(run, Buffer.from('image'), 2);
  await delay(10);
  assert.equal(screen.state(id).paused, true);
  assert.equal(run.pending, null);
  assert.equal(global.fetch.mock.callCount(), 1);
  screen.stop(id);
});

test('keyless lab accepts only local development origins and rejects production access', async (t) => {
  const url = await listen(t, http.createServer(createApp()));
  const start = (origin) =>
    fetch(url + '/api/screen/events', {
      method: 'POST',
      headers: { origin, 'x-screen-lab': 'local', 'content-type': 'application/json' },
      body: '{"demo":true}',
    });
  const local = 'http://localhost:5173';
  assert.equal((await start('https://example.org')).status, 403);
  const response = await start(local);
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  const { id } = JSON.parse(new TextDecoder().decode((await reader.read()).value).slice(6));
  const tool = (name) =>
    fetch(url + '/api/screen/tools/' + name, {
      method: 'POST',
      headers: { origin: local, 'x-screen-lab': 'local', 'x-screen-session': id },
    });
  assert.equal((await tool('start_screen_analysis')).status, 200);
  assert.ok(screen.current(id));
  assert.equal((await (await tool('get_screen_question')).json()).guidance.action, 'wait');
  await tool('stop_screen_analysis');
  assert.equal(screen.current(id), undefined);
  await tool('start_screen_analysis');
  await reader.cancel();
  for (let i = 0; i < 50 && screen.current(id); i++) await delay(10);
  assert.equal(screen.current(id), undefined);
  const old = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = 'production';
    assert.equal((await start(local)).status, 403);
  } finally {
    if (old === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = old;
  }
});
