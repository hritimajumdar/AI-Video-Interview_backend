"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

function loadService() {
  // Fresh module load so env changes are picked up.
  delete require.cache[require.resolve("../src/services/livekitLabService")];
  return require("../src/services/livekitLabService");
}

test("toHttpHost converts ws/wss urls", () => {
  const svc = loadService();
  assert.equal(svc.toHttpHost("wss://example.livekit.cloud"), "https://example.livekit.cloud");
  assert.equal(svc.toHttpHost("ws://localhost:7880"), "http://localhost:7880");
  assert.equal(svc.toHttpHost("https://already-https"), "https://already-https");
});

test("buildCandidateGrants allows candidate publish but no admin and scoped room", () => {
  const svc = loadService();
  const grants = svc.buildCandidateGrants("lab-room-1");
  assert.equal(grants.roomJoin, true);
  assert.equal(grants.room, "lab-room-1");
  assert.equal(grants.canPublish, true);
  assert.equal(grants.canPublishData, true);
  assert.equal(grants.canSubscribe, false);
  assert.ok(Array.isArray(grants.canPublishSources));
  // Must include screen share and mic. Camera is allowed for lab.
  const { TrackSource } = require("livekit-server-sdk");
  assert.ok(grants.canPublishSources.includes(TrackSource.SCREEN_SHARE));
  assert.ok(grants.canPublishSources.includes(TrackSource.MICROPHONE));
  assert.ok(!("roomAdmin" in grants));
  assert.ok(!("roomCreate" in grants));
});

test("buildObserverGrants denies publishing and allows subscribe only", () => {
  const svc = loadService();
  const grants = svc.buildObserverGrants("lab-room-1");
  assert.equal(grants.roomJoin, true);
  assert.equal(grants.room, "lab-room-1");
  assert.equal(grants.canPublish, false);
  assert.equal(grants.canPublishData, false);
  assert.equal(grants.canSubscribe, true);
  assert.equal(grants.canPublishSources, undefined);
  assert.ok(!("roomAdmin" in grants));
});

test("getLiveKitConfig fails safely when env missing", () => {
  const prev = { ...process.env };
  delete process.env.LIVEKIT_URL;
  delete process.env.LIVEKIT_API_KEY;
  delete process.env.LIVEKIT_API_SECRET;
  const svc = loadService();
  assert.throws(() => svc.getLiveKitConfig(), (err) => {
    assert.equal(err.code, "LIVEKIT_LAB_NOT_CONFIGURED");
    assert.match(err.message, /missing LIVEKIT_URL/);
    // Must not mention secret values (there are none).
    return true;
  });
  process.env = prev;
});

test("assertObserverSecret rejects missing/invalid secret and accepts correct one", () => {
  const prev = { ...process.env };
  const svc = loadService();
  process.env.LAB_OBSERVER_SECRET = "test-secret";
  assert.throws(() => svc.assertObserverSecret("wrong"), (err) => err.code === "LAB_OBSERVER_UNAUTHORIZED");
  assert.throws(() => svc.assertObserverSecret(""), (err) => err.code === "LAB_OBSERVER_UNAUTHORIZED");
  assert.doesNotThrow(() => svc.assertObserverSecret("test-secret"));

  delete process.env.LAB_OBSERVER_SECRET;
  assert.throws(() => svc.assertObserverSecret("test-secret"), (err) => err.code === "LAB_OBSERVER_SECRET_NOT_CONFIGURED");
  process.env = prev;
});
