'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
function signHs256Jwt(payload, secret) {
  const header = { alg: 'HS256', typ: 'JWT' };
  const enc = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const data = `${enc(header)}.${enc(payload)}`;
  const sig = crypto.createHmac('sha256', secret).update(data).digest('base64url');
  return `${data}.${sig}`;
}
test('resolveTrustedLivekitRoomIdentity accepts verified LiveKit JWT room claim', () => {
  const { resolveTrustedLivekitRoomIdentity } = require('../src/voicekit/livekitRoomIdentity');
  const token = signHs256Jwt(
    {
      iss: 'APIKEY123',
      sub: 'candidate-1',
      video: { room: 'room-abc', roomJoin: true },
      exp: Math.floor(Date.now() / 1000) + 600,
    },
    'secret456',
  );
  const identity = resolveTrustedLivekitRoomIdentity({
    livekitToken: token,
    livekitApiKey: 'APIKEY123',
    livekitApiSecret: 'secret456',
    voicekitResponse: { data: { token } },
  });
  assert.equal(identity.roomName, 'room-abc');
  assert.equal(identity.source, 'verified-livekit-jwt');
  assert.equal(identity.verified, true);
});

test('resolveTrustedLivekitRoomIdentity rejects unverified/invalid JWT and does not trust payload decode', () => {
  const { resolveTrustedLivekitRoomIdentity } = require('../src/voicekit/livekitRoomIdentity');
  const token = signHs256Jwt(
    {
      iss: 'APIKEY123',
      sub: 'candidate-1',
      video: { room: 'room-abc' },
      exp: Math.floor(Date.now() / 1000) + 600,
    },
    'wrong-secret',
  );
  const identity = resolveTrustedLivekitRoomIdentity({
    livekitToken: token,
    livekitApiKey: 'APIKEY123',
    livekitApiSecret: 'secret456',
    voicekitResponse: { data: { token } },
  });
  assert.equal(identity.roomName, null);
  assert.equal(identity.source, null);
  assert.equal(identity.verified, false);
});

test('resolveTrustedLivekitRoomIdentity accepts trusted VoiceKit response room_name when JWT cannot be verified', () => {
  const { resolveTrustedLivekitRoomIdentity } = require('../src/voicekit/livekitRoomIdentity');
  const identity = resolveTrustedLivekitRoomIdentity({
    livekitToken: 'not-a-jwt',
    livekitApiKey: null,
    livekitApiSecret: null,
    voicekitResponse: { data: { room_name: 'room-from-voicekit', token: 'not-a-jwt' } },
  });
  assert.equal(identity.roomName, 'room-from-voicekit');
  assert.equal(identity.source, 'voicekit-response');
});

test('resolveTrustedLivekitRoomIdentity fails closed when no trusted source exists', () => {
  const { resolveTrustedLivekitRoomIdentity } = require('../src/voicekit/livekitRoomIdentity');
  const identity = resolveTrustedLivekitRoomIdentity({
    livekitToken: 'not-a-jwt',
    livekitApiKey: null,
    livekitApiSecret: null,
    voicekitResponse: { data: { token: 'not-a-jwt' } },
  });
  assert.equal(identity.roomName, null);
  assert.equal(identity.verified, false);
});
