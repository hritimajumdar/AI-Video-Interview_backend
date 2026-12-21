"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const DATA_FILE = path.join(__dirname, "..", "data", "livekit-lab-sessions.json");

function loadStoreFresh() {
  delete require.cache[require.resolve("../src/services/livekitLabStore")];
  return require("../src/services/livekitLabStore");
}

function loadServiceFresh() {
  delete require.cache[require.resolve("../src/services/livekitLabService")];
  delete require.cache[require.resolve("../src/services/livekitLabStore")];
  return require("../src/services/livekitLabService");
}

test("endLabLiveKitSession is idempotent and cannot be reactivated", () => {
  const backup = fs.existsSync(DATA_FILE) ? fs.readFileSync(DATA_FILE, "utf8") : null;
  try {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    fs.writeFileSync(DATA_FILE, JSON.stringify({ sessions: [] }, null, 2));
    const store = loadStoreFresh();
    const created = store.createLabLiveKitSession({
      sessionId: "lksession-end-test",
      roomName: "lab-room-end-test",
      candidateIdentity: "cand-1",
      observerIdentity: "obs-1",
      candidateName: "C",
      jobTitle: "J",
      wsUrl: "wss://livekit.example",
      sessionControlKey: "control-key-1",
    });
    assert.equal(created.status, "created");
    assert.equal(created.endedAt, null);

    const ended1 = store.endLabLiveKitSession("lksession-end-test");
    assert.equal(ended1.status, "ended");
    assert.ok(ended1.endedAt);

    const ended2 = store.endLabLiveKitSession("lksession-end-test");
    assert.equal(ended2.status, "ended");
    assert.equal(ended2.endedAt, ended1.endedAt); // idempotent, no new timestamp

    // No reactivation path exists; record remains ended.
    const fetched = store.getLabLiveKitSession("lksession-end-test");
    assert.equal(fetched.status, "ended");
  } finally {
    if (backup === null) {
      fs.rmSync(DATA_FILE, { force: true });
    } else {
      fs.writeFileSync(DATA_FILE, backup);
    }
  }
});

test("endLabSession accepts observer secret or session control key; rejects invalid auth", async () => {
  const backup = fs.existsSync(DATA_FILE) ? fs.readFileSync(DATA_FILE, "utf8") : null;
  const prev = { ...process.env };
  try {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    fs.writeFileSync(DATA_FILE, JSON.stringify({ sessions: [] }, null, 2));
    process.env.LAB_OBSERVER_SECRET = "test-secret";
    const store = loadStoreFresh();
    store.createLabLiveKitSession({
      sessionId: "lksession-auth-test",
      roomName: "lab-room-auth-test",
      candidateIdentity: "cand-1",
      observerIdentity: "obs-1",
      candidateName: "C",
      jobTitle: "J",
      wsUrl: "wss://livekit.example",
      sessionControlKey: "control-key-abc",
    });

    const svc = loadServiceFresh();
    // Invalid auth
    assert.throws(() => svc.endLabSession("lksession-auth-test", { observerSecret: "wrong", sessionControlKey: "wrong" }), (err) => err.code === "LAB_SESSION_UNAUTHORIZED");

    // Valid control key
    const ended = svc.endLabSession("lksession-auth-test", { sessionControlKey: "control-key-abc" });
    assert.equal(ended.session.status, "ended");

    // Idempotent with observer secret
    const endedAgain = svc.endLabSession("lksession-auth-test", { observerSecret: "test-secret" });
    assert.equal(endedAgain.session.status, "ended");
    assert.equal(endedAgain.session.endedAt, ended.session.endedAt);
  } finally {
    process.env = prev;
    if (backup === null) fs.rmSync(DATA_FILE, { force: true });
    else fs.writeFileSync(DATA_FILE, backup);
  }
});

test("getLabSessionStatus requires observer secret and returns safe fields", () => {
  const backup = fs.existsSync(DATA_FILE) ? fs.readFileSync(DATA_FILE, "utf8") : null;
  const prev = { ...process.env };
  try {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    fs.writeFileSync(DATA_FILE, JSON.stringify({ sessions: [] }, null, 2));
    process.env.LAB_OBSERVER_SECRET = "test-secret";
    const store = loadStoreFresh();
    store.createLabLiveKitSession({
      sessionId: "lksession-status-test",
      roomName: "lab-room-status-test",
      candidateIdentity: "cand-1",
      observerIdentity: "obs-1",
      candidateName: "C",
      jobTitle: "J",
      wsUrl: "wss://livekit.example",
      sessionControlKey: "control-key-secret",
    });
    const svc = loadServiceFresh();
    assert.throws(() => svc.getLabSessionStatus("lksession-status-test", "wrong"), (err) => err.code === "LAB_OBSERVER_UNAUTHORIZED");
    const res = svc.getLabSessionStatus("lksession-status-test", "test-secret");
    assert.equal(res.session.status, "created");
    assert.equal(res.session.sessionControlKey, undefined);
    assert.equal(res.session.candidateIdentity, undefined);
    assert.equal(res.session.observerIdentity, undefined);
  } finally {
    process.env = prev;
    if (backup === null) fs.rmSync(DATA_FILE, { force: true });
    else fs.writeFileSync(DATA_FILE, backup);
  }
});
