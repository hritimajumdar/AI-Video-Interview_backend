'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const store = require('../src/services/sessionStore');
const voicekit = require('../src/voicekit/voicekitClient');

test('joining sends candidate details but no prompt, so the VoiceKit prompt is the only one', async (t) => {
  const session = { id: 's1', status: 'created', candidateFirstName: 'Asha', jobTitle: 'Developer' };
  t.mock.method(store, 'getSessionByToken', () => session);
  t.mock.method(store, 'saveSession', () => {});
  const getToken = t.mock.method(voicekit, 'getToken', async () => ({}));
  // Loaded after the mocks because the service copies some functions on load.
  const { joinSession } = require('../src/services/interviewService');
  await assert.rejects(joinSession('token'), { code: 'VOICEKIT_INVALID_RESPONSE' });
  const { metadata } = getToken.mock.calls[0].arguments[0];
  assert.equal(metadata.session_id, 's1');
  assert.equal(metadata.context.candidate_first_name, 'Asha');
  assert.doesNotMatch(JSON.stringify(metadata), /prompt|question/);
});
