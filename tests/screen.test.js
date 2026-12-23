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
  assert.equal((await command('get_screen_question', 'bad')).status, 401);
  for (const removed of ['start_screen_analysis', 'stop_screen_analysis']) {
    assert.equal((await command(removed)).status, 404);
  }
  const events = await post('events', '{"demo":true,"practical":true}');
  const reader = events.body.getReader();
  t.after(() => reader.cancel());
  const read = async () => JSON.parse(new TextDecoder().decode((await reader.read()).value).slice(6));
  assert.equal((await post('frames')).status, 409);
  const { share, snapshot } = await read();
  assert.equal(snapshot, undefined);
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
  assert.equal(screen.reply(randomUUID(), 'turn').status, 'inactive');
  const tool = async (turn) => {
    const res = await fetch(url + '/api/ai-video-interview/webhook/get_screen_question', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-voicekit-webhook-secret': 'server-only' },
      body: JSON.stringify({ session_id: session.id, turn_id: turn }),
    });
    return res.json();
  };
  const first = await tool('one');
  assert.deepEqual(Object.keys(first), ['status', 'question', 'screen', 'steps', 'summary']);
  assert.equal(first.question, 'Why offset?');
  assert.deepEqual(await tool('one'), first);
  assert.equal((await tool('two')).question, null);
  assert.equal(screen.state(session.id).questions[0].status, 'delivered');
  await reader.cancel();
  for (let i = 0; i < 100 && screen.current(session.id); i++) await delay(10);
  assert.equal((await post('frames', jpeg)).status, 409);
  const logs = lines.filter((line) => line.includes('"event":')).map((line) => {
    assert.doesNotMatch(line, /[\r\n]|server-only|base64|Bearer/);
    return JSON.parse(line);
  });
  assert.equal(logs.filter((log) => log.event === 'screenshot_received').length, 1);
  assert.ok(logs.some((log) => log.event === 'webhook_finished' && log.status === 401 && log.code === 'VOICEKIT_WEBHOOK_UNAUTHORIZED'));
  assert.equal(logs.filter((log) => log.event === 'webhook_received').length, 6);
  assert.ok(logs.some(log => log.event === 'webhook_finished' && log.context === 'ready' && log.asked));
  assert.equal(logs.filter((log) => log.event === 'tool' && log.source === 'webhook').length, 3);
  assert.deepEqual(logs.filter((log) => log.event === 'question_generated').map((log) => log.question), ['Why offset?']);
  assert.deepEqual(logs.filter((log) => log.event === 'tool').map((log) => log.name), [
    'start_screen_analysis',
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
  assert.ok(events.at(-1).questionReady > 0);
  assert.doesNotMatch(JSON.stringify(events), /large offset/);
  assert.equal(screen.state(id).questions[0].status, 'ready');
  const actual = controls.call(id, 'get_screen_question', { turn_id: 'real' });
  assert.match(actual.question, /large offset/);
  assert.equal(events.at(-1).questionReady, undefined);
  response.emit('close');
  assert.equal(screen.current(id), undefined);
  controls.connect(id, { practical: true, demo: true, lab: false }, response);
  controls.call(id, 'stop_screen_analysis');
  assert.equal(screen.current(id), undefined);
});

test('waiting frames are kept in order and late results cannot revive a stopped share', async (t) => {
  const id = randomUUID();
  screen.start(id, 'test', false, true);
  const run = screen.current(id);
  const pending = [];
  t.mock.method(vision, 'analyze', () => new Promise((resolve) => pending.push(resolve)));
  for (const seq of [1, 2, 3]) screen.enqueue(run, Buffer.from('image'), seq);
  assert.deepEqual(run.pending.map((f) => f.seq), [2, 3]);
  const result = { view: 'editor', observation: 'test', summary: 'test', question: 'Why?' };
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
  assert.equal(screen.reply(id, 'turn').question, null);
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
  assert.deepEqual(run.pending, []);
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
  assert.equal((await (await tool('get_screen_question')).json()).question, null);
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
  assert.ok(run.questionReady > 0);
  assert.equal(screen.state(id).questions[0].status, 'ready');
  const result = controls.call(id, 'get_screen_question');
  assert.match(result.question, /large offset/);
  assert.equal(run.questionReady, 0);
  assert.equal(controls.call(id, 'get_screen_question').question, null);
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
  assert.equal((await post('start_screen_analysis')).status, 404);
  assert.deepEqual(await (await post('get_screen_question')).json(), { status: 'inactive', question: null, screen: null, steps: null, summary: null });
  const events = await fetch(url + '/api/screen/events', {
    method: 'POST',
    headers: { authorization: 'Bearer candidate', 'content-type': 'application/json' },
    body: '{"practical":true}',
  });
  t.after(() => events.body.cancel());
  const result = await (await post('get_screen_question')).json();
  assert.deepEqual(result, { status: 'pending', question: null, screen: null, steps: null, summary: null });
  const run = screen.current(session.id);
  let step = 0;
  t.mock.method(vision, 'analyze', async (_, context) => {
    step++;
    assert.equal(context.summary, step === 1 ? undefined : 'Wrote a loop');
    return step === 1
      ? { view: 'editor', observation: 'Loop in editor', action: 'Wrote a loop', summary: 'Wrote a loop', question: 'Why a loop?' }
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
  assert.deepEqual(first, {
    status: 'ready', question: 'Why a loop?', screen: 'Loop in editor', steps: ['0s ago: Wrote a loop'], summary: 'Wrote a loop',
  });
  assert.deepEqual(await capture(2), {
    status: 'ready', question: null, screen: 'Interview preview', steps: ['1s ago: Wrote a loop'], summary: 'Returned from editor',
  });
  const transcript = await fetch(url + '/api/ai-video-interview/transcript/candidate', {
    method: 'POST', headers: { authorization: 'Bearer candidate', 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'Can you see my screen right now?' }),
  });
  assert.equal(transcript.status, 200);
  assert.equal(run.describeRequest, 1);
  const description = await (await post('get_screen_question')).json();
  assert.equal(description.screen, 'Interview preview');
  assert.equal(description.question, null);
  run.captured -= 200000;
  assert.equal(screen.reply(session.id, 'late').status, 'unavailable');
  const controls = require('../src/services/screen/controls');
  const mock = t.mock.method(controls, 'interviewConnections', () => [session.id, session.id]);
  assert.equal((await post('get_screen_question')).status, 409);
  mock.mock.restore();
  assert.equal((await post('stop_screen_analysis')).status, 404);
  controls.disconnect(session.id);
  assert.deepEqual(await (await post('get_screen_question')).json(), { status: 'inactive', question: null, screen: null, steps: null, summary: null });
});

test('each analysis continues from the last and takes every waiting screenshot in order', async (t) => {
  const id = randomUUID();
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  screen.start(id, 'write code', false, false);
  t.after(() => screen.stop(id));
  const run = screen.current(id);
  const calls = [];
  t.mock.method(vision, 'analyze', (images, context) => new Promise((resolve) => {
    calls.push({ images: images.map(String), context, resolve });
  }));
  const push = (seq) => screen.enqueue(run, Buffer.from(String(seq)), seq);
  const finish = async (action, observation) => {
    calls.at(-1).resolve({ view: 'editor', observation, action, summary: 'Work', question: null });
    await new Promise(setImmediate);
  };
  push(1);
  for (const seq of [2, 3, 4]) push(seq);
  assert.equal(calls.length, 1, 'one analysis at a time');
  await finish('Wrote a loop', 'Loop');
  assert.deepEqual(calls[1].images, ['2', '3', '4']);
  assert.deepEqual(calls[1].context.steps, ['Wrote a loop']);
  assert.equal(calls[1].context.previous_screen, 'Loop');
  for (const seq of [5, 6, 7, 8, 9, 10]) push(seq);
  now += 6000;
  await finish('Ran it, saw an error, then fixed it', 'Tests pass');
  assert.deepEqual(calls[2].images, ['6', '7', '8', '9', '10'], 'a batch is limited to the newest five');
  await finish(null, 'Tests pass');
  const reply = screen.reply(id, 'now');
  assert.deepEqual(reply.steps, ['6s ago: Wrote a loop', '6s ago: Ran it, saw an error, then fixed it']);
  assert.equal(reply.screen, 'Tests pass');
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
  t.mock.method(vision, 'analyze', async ([image]) => {
    const [view, observation, question] = frames[image[0]];
    return { view, observation, summary: observation, question };
  });
  for (const [index, [, , , expected]] of frames.entries()) {
    screen.enqueue(run, Buffer.from([index]), index + 1);
    await new Promise(setImmediate);
    assert.equal(run.view, expected);
    assert.equal(screen.reply(id, String(index)).question, null);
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
    assert.equal(reply.question, null);
    assert.equal(reply.screen, 'A JavaScript loop is visible.');
    assert.equal(screen.state(id).questions[0].status, 'ready');
  }
  controls.candidateTurn(id, 'I used a loop to check the array.');
  assert.equal(controls.call(id, 'get_screen_question').question, 'Why a loop?');
});

test('a new question is announced again once the unread one expires', async (t) => {
  const controls = require('../src/services/screen/controls');
  const id = randomUUID();
  const flags = [];
  const response = {
    writeHead() {},
    on(_event, close) { this.end = close; }, // Ending closes, which clears the heartbeat.
    write(text) { if (text.startsWith('data: ')) flags.push(JSON.parse(text.slice(6)).questionReady); },
  };
  let count = 0;
  t.mock.method(vision, 'analyze', async () => ({
    view: 'editor', observation: 'Code', summary: 'Work', question: `Why choice ${++count}?`,
  }));
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  controls.connect(id, { practical: true, task: 'code' }, response);
  t.after(() => controls.disconnect(id));
  const run = screen.current(id);
  const capture = async (seq) => {
    screen.enqueue(run, Buffer.from('x'), seq);
    await new Promise(setImmediate);
    return flags.at(-1);
  };
  const first = await capture(1);
  assert.ok(first > 0);
  for (const seq of [2, 3, 4]) {
    now += 30000;
    assert.equal(await capture(seq), first, 'no repeat while the first is still fresh');
  }
  now += 30000;
  const second = await capture(5);
  assert.ok(second > first);
  assert.ok(controls.call(id, 'get_screen_question').question);
  assert.equal(flags.at(-1), undefined);
});

test('a delivered question is not replaced at once, and only visible work gets questions', async (t) => {
  const controls = require('../src/services/screen/controls');
  const id = randomUUID();
  let view = 'unclear';
  let count = 0;
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  t.mock.method(vision, 'analyze', async () => ({
    view, observation: 'Screen', summary: 'Work', question: `Why choice ${++count}?`,
  }));
  const response = { writeHead() {}, write() {}, on(_event, close) { this.end = close; } };
  controls.connect(id, { practical: true, task: 'code' }, response);
  t.after(() => controls.disconnect(id));
  const run = screen.current(id);
  let seq = 0;
  const capture = async () => {
    screen.enqueue(run, Buffer.from('x'), ++seq);
    await new Promise(setImmediate);
    return run.questionReady > 0;
  };
  for (view of ['unclear', 'other', 'interview', 'empty_editor']) assert.equal(await capture(), false, view);
  view = 'editor';
  assert.equal(await capture(), true);
  assert.ok(controls.call(id, 'get_screen_question').question);
  for (view of ['editor', 'terminal', 'editor']) {
    now += 9000;
    assert.equal(await capture(), false, 'no announcement while the candidate answers');
    assert.equal(controls.call(id, 'get_screen_question').question, null);
  }
  now += 4000;
  assert.equal(await capture(), true, 'the next question follows after the gap');
});
