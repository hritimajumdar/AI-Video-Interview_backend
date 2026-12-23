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
  const lines = [];
  t.mock.method(console, 'log', (line) => lines.push(line));
  let request;
  process.env.VISION_API_BASE_URL = await listen(
    t,
    http.createServer(async (req, res) => {
      let text = '';
      for await (const chunk of req) text += chunk;
      request = JSON.parse(text);
      const content = JSON.stringify({
        view: 'editor',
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
  assert.equal((await post('playback', JSON.stringify({ event: 'claim' }))).status, 404);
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
  const logs = lines.filter((line) => line.includes('"event":')).map((line) => {
    assert.doesNotMatch(line, /[\r\n]|server-only|base64|Bearer/);
    return JSON.parse(line);
  });
  assert.equal(logs.filter((log) => log.event === 'screenshot_received').length, 1);
  assert.ok(logs.some((log) => log.event === 'webhook_finished' && log.status === 401 && log.code === 'VOICEKIT_WEBHOOK_UNAUTHORIZED'));
  assert.equal(logs.filter((log) => log.event === 'webhook_received').length, 8);
  assert.ok(logs.some(log => log.event === 'webhook_finished' && log.context === 'ready' && log.action === 'ask'));
  assert.equal(logs.filter((log) => log.event === 'tool' && log.source === 'webhook').length, 7);
  assert.deepEqual(logs.filter((log) => log.event === 'question_generated').map((log) => log.question), ['Why offset?']);
  assert.deepEqual(logs.filter((log) => log.event === 'tool').map((log) => log.name), [
    ...Array(3).fill('start_screen_analysis'),
    ...Array(3).fill('get_screen_question'),
    'stop_screen_analysis',
  ]);
});

test('practical sharing starts analysis immediately, preserves the real turn and stops on disconnect', async (t) => {
  const controls = require('../src/services/screen/controls');
  const { EventEmitter } = require('node:events');
  const id = randomUUID();
  const response = new EventEmitter();
  const events = [];
  response.writeHead = () => {};
  response.write = (line) => events.push(JSON.parse(line.slice(6)));
  response.end = () => response.emit('close');
  t.after(() => controls.disconnect(id));
  controls.connect(id, { practical: true, demo: true, lab: false }, response);
  const run = screen.current(id);
  assert.ok(run);
  controls.call(id, 'start_screen_analysis');
  assert.equal(screen.current(id), run);
  screen.enqueue(run, Buffer.from('sample'), 1);
  await new Promise(setImmediate);
  assert.equal(events.at(-1).questionReady, true);
  assert.doesNotMatch(JSON.stringify(events), /large offset/);
  assert.equal(screen.state(id).questions[0].status, 'ready');
  const actual = controls.call(id, 'get_screen_question', { turn_id: 'real' });
  assert.equal(actual.guidance.action, 'ask');
  assert.equal(events.at(-1).questionReady, undefined);
  response.emit('close');
  assert.equal(screen.current(id), undefined);
  controls.connect(id, { practical: true, demo: true, lab: false }, response);
  controls.call(id, 'stop_screen_analysis');
  assert.equal(screen.current(id), undefined);
});

test('latest pending frame wins and late results cannot revive a stopped share', async (t) => {
  const id = randomUUID();
  screen.start(id, 'test', false, true);
  const run = screen.current(id);
  const pending = [];
  t.mock.method(vision, 'analyze', () => new Promise((resolve) => pending.push(resolve)));
  for (const seq of [1, 2, 3]) screen.enqueue(run, Buffer.from('image'), seq);
  assert.equal(run.pending.seq, 3);
  const result = { view: 'editor', observation: 'Loop in code', summary: 'test', question: 'Why?' };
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

test('only VoiceKit retrieves a practical question, once', async (t) => {
  const controls = require('../src/services/screen/controls');
  const { EventEmitter } = require('node:events');
  const id = randomUUID();
  const response = Object.assign(new EventEmitter(), { writeHead() {}, write() {}, end() { this.emit('close'); } });
  t.after(() => controls.disconnect(id));
  controls.connect(id, { practical: true, demo: true, lab: false }, response);
  controls.call(id, 'start_screen_analysis');
  const run = screen.current(id);
  screen.enqueue(run, Buffer.from('sample'), 1);
  await new Promise(setImmediate);
  assert.equal(run.questionReady, true);
  assert.equal(screen.state(id).questions[0].status, 'ready');
  const result = controls.call(id, 'get_screen_question');
  assert.match(result.guidance.question, /large offset/);
  assert.equal(run.questionReady, false);
  assert.equal(controls.call(id, 'get_screen_question').guidance.action, 'wait');
});

test('prototype tools accept empty POSTs and select only one consented interview', async (t) => {
  const old = process.env.VOICEKIT_SCREEN_PROTOTYPE;
  process.env.VOICEKIT_SCREEN_PROTOTYPE = 'true';
  t.after(() => {
    if (old === undefined) delete process.env.VOICEKIT_SCREEN_PROTOTYPE;
    else process.env.VOICEKIT_SCREEN_PROTOTYPE = old;
  });
  const url = await listen(t, http.createServer(createApp()));
  const post = name => fetch(url + '/api/ai-video-interview/webhook/' + name, { method: 'POST' });
  assert.equal((await post('voicekit-guidance')).status, 401);
  assert.equal((await (await post('start_screen_analysis')).json()).active, false);
  const events = await fetch(url + '/api/screen/events', {
    method: 'POST', headers: { authorization: 'Bearer candidate' },
  });
  t.after(() => events.body.cancel());
  assert.equal((await (await post('start_screen_analysis')).json()).active, true);
  const result = await (await post('get_screen_question')).json();
  assert.equal(result.guidance.action, 'wait');
  assert.equal(result.session_id, undefined);
  assert.deepEqual(result.screen_context, { status: 'pending' });
  const run = screen.current(session.id);
  let step = 0;
  t.mock.method(vision, 'analyze', async (_, context) => {
    step++;
    assert.equal(context.summary, step === 1 ? undefined : 'Wrote a loop');
    return step === 1
      ? { view: 'editor', observation: 'Loop in editor', summary: 'Wrote a loop', question: 'Why a loop?' }
      : { view: 'interview', observation: 'Interview preview', summary: 'Returned from editor', question: 'Why share?' };
  });
  const capture = async seq => {
    if (seq > 1) await delay(850);
    const upload = await fetch(url + '/api/screen/frames', {
      method: 'POST',
      headers: {
        authorization: 'Bearer candidate', 'content-type': 'image/jpeg',
        'x-screen-share': run.share, 'x-sequence': String(seq),
      },
      body: Buffer.from([255, 216, seq, 255, 217]),
    });
    assert.equal(upload.status, 202);
    for (let i = 0; i < 100 && run.busy; i++) await delay(10);
    assert.equal(run.busy, false);
    return (await post('get_screen_question')).json();
  };
  const first = await capture(1);
  assert.equal(first.guidance.action, 'ask');
  assert.equal(first.guidance.question, 'Why a loop?');
  assert.equal(first.screen_context.latest_observation, 'Loop in editor');
  const second = await capture(2);
  const transcript = await fetch(url + '/api/ai-video-interview/transcript/candidate', {
    method: 'POST', headers: { authorization: 'Bearer candidate', 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'Can you see my screen right now?' }),
  });
  assert.equal(transcript.status, 200);
  const description = await (await post('get_screen_question')).json();
  assert.equal(description.screen_answer, 'Interview preview');
  assert.equal(description.guidance.action, 'wait');
  assert.equal(second.guidance.action, 'wait');
  assert.equal(first.screen_context.frame, 1);
  assert.equal(first.screen_context.view, 'editor');
  assert.equal(second.screen_context.view, 'interview');
  assert.equal(second.screen_context.previous_work.observation, 'Loop in editor');
  assert.equal(second.screen_context.summary, 'Returned from editor');
  assert.deepEqual(second.screen_context.recent_steps, ['Loop in editor']);
  assert.equal(second.screen_context.latest_observation, 'Interview preview');
  run.captured -= 200000;
  assert.deepEqual(screen.screenContext(run), { status: 'stale' });
  const controls = require('../src/services/screen/controls');
  const mock = t.mock.method(controls, 'interviewConnections', () => [session.id, session.id]);
  assert.equal((await post('stop_screen_analysis')).status, 409);
  mock.mock.restore();
  assert.equal((await (await post('stop_screen_analysis')).json()).active, false);
  assert.deepEqual((await (await post('get_screen_question')).json()).screen_context, { status: 'inactive' });
  await post('start_screen_analysis');
  assert.deepEqual((await (await post('get_screen_question')).json()).screen_context, { status: 'pending' });
  await post('stop_screen_analysis');
});

test('live analysis skips backlog and ignores a slow blank editor after code appears', async (t) => {
  const id = randomUUID();
  screen.start(id, 'write code', false, false);
  t.after(() => screen.stop(id));
  const run = screen.current(id);
  const requests = new Map();
  t.mock.method(vision, 'analyze', image => new Promise(resolve => requests.set(image.toString(), resolve)));
  const push = seq => screen.enqueue(run, Buffer.from(String(seq)), seq);
  const blank = { view: 'empty_editor', observation: 'Blank', summary: 'Opened editor', question: null };
  push(1);
  requests.get('1')(blank);
  await new Promise(setImmediate);
  assert.equal(screen.screenContext(run).view, 'empty_editor');
  for (const seq of [2, 3, 4, 5]) push(seq);
  assert.equal(run.workers, 2);
  assert.equal(run.pending.seq, 5);
  assert.equal(screen.screenContext(run).updating, true);
  requests.get('3')({ view: 'editor', observation: 'Loop', summary: 'Added loop', question: 'Why a loop?' });
  await new Promise(setImmediate);
  assert.equal(requests.has('4'), false);
  assert.equal(requests.has('5'), true);
  requests.get('5')({ view: 'editor', observation: 'Tests', summary: 'Added tests', question: null });
  await new Promise(setImmediate);
  requests.get('2')(blank);
  await new Promise(setImmediate);
  const context = screen.screenContext(run);
  assert.equal(context.frame, 5);
  assert.equal(context.latest_observation, 'Tests');
  assert.equal(context.updating, false);
  assert.equal(run.busy, false);
});

test('interview previews override other labels and never ask candidates to open an editor', async t => {
  const id = randomUUID();
  screen.start(id, 'code', false, false);
  t.after(() => screen.stop(id));
  const run = screen.current(id);
  const frames = [
    ['other', 'AI video interview platform showing recursive shared screen feed; no code editor visible.', 'How would you optimize the function?', 'interview'],
    ['other', 'Interview interface with candidate video and shared screen.', 'Can you share your code editor?', 'interview'],
    ['other', 'Desktop wallpaper', 'Which data structure would you use?', 'other'],
    ['editor', 'Editor with a for loop', 'Can you share your code editor window with your implementation?', 'editor'],
    ['editor', 'Blank editor with no code visible', 'Why use a set?', 'empty_editor'],
  ];
  t.mock.method(vision, 'analyze', async image => {
    const [view, observation, question] = frames[image[0]];
    return { view, observation, summary: observation, question };
  });
  for (const [index, [, , , expected]] of frames.entries()) {
    screen.enqueue(run, Buffer.from([index]), index + 1);
    await new Promise(setImmediate);
    assert.equal(screen.screenContext(run).view, expected);
    assert.equal(screen.guidance(id, String(index)).guidance.action, 'wait');
  }
  assert.equal(screen.state(id).questions.length, 0);
});

test('a screen request takes priority without consuming a technical question', async t => {
  const controls = require('../src/services/screen/controls');
  const id = randomUUID();
  screen.start(id, 'code', false, false);
  t.after(() => screen.stop(id));
  const run = screen.current(id);
  t.mock.method(vision, 'analyze', async () => ({
    view: 'editor', observation: 'A JavaScript loop is visible.', summary: 'Loop', question: 'Why a loop?',
  }));
  screen.enqueue(run, Buffer.from('editor'), 1);
  await new Promise(setImmediate);
  for (const text of ['Can you see my screen right now?', 'What can you see in my screen right now?']) {
    controls.candidateTurn(id, text);
    const reply = controls.call(id, 'get_screen_question');
    assert.equal(reply.guidance.action, 'wait');
    assert.equal(reply.guidance.question, null);
    assert.equal(reply.screen_answer, 'A JavaScript loop is visible.');
    assert.equal(screen.state(id).questions[0].status, 'ready');
  }
  controls.candidateTurn(id, 'I used a loop to check the array.');
  assert.equal(controls.call(id, 'get_screen_question').guidance.question, 'Why a loop?');
});
