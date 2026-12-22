"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { EventEmitter } = require("events");
const { PassThrough } = require("stream");

const DATA_FILE = path.join(__dirname, "..", "data", "sessions.json");

function backupDataFile() {
  return fs.existsSync(DATA_FILE) ? fs.readFileSync(DATA_FILE, "utf8") : null;
}
function restoreDataFile(backup) {
  if (backup === null) fs.rmSync(DATA_FILE, { force: true });
  else {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    fs.writeFileSync(DATA_FILE, backup);
  }
}

function loadFresh() {
  for (const mod of [
    "../src/services/sessionStore",
    "../src/services/interviewService",
    "../src/services/observerOrchestrationService",
    "../src/services/livekitLabService",
    "../src/voicekit/livekitRoomIdentity",
  ]) {
    try { delete require.cache[require.resolve(mod)]; } catch {}
  }
  const sessionStore = require("../src/services/sessionStore");
  const interviewService = require("../src/services/interviewService");
  const orchestration = require("../src/services/observerOrchestrationService");
  return { sessionStore, interviewService, orchestration };
}

function makeFakeChild() {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.pid = 4242;
  child.killed = false;
  child.kill = (signal) => {
    child.killed = true;
    child._killedWith = signal;
    // Simulate exit asynchronously.
    setImmediate(() => {
      if (!child._exited) {
        child._exited = true;
        child.emit("exit", 0, signal || null);
      }
    });
    return true;
  };
  return child;
}

function installSpawnMock(spawnImpl) {
  const cp = require("child_process");
  const original = cp.spawn;
  cp.spawn = spawnImpl;
  return () => { cp.spawn = original; };
}

function baseEnv() {
  process.env.LAB_OBSERVER_SECRET = "test-secret";
  process.env.SCREEN_INTELLIGENCE_API_SECRET = "si-secret";
  process.env.OBSERVER_PYTHON_BIN = "python";
  process.env.OBSERVER_PYTHON_PROJECT_DIR = "C:/tmp/fake-screen-intelligence";
  process.env.OBSERVER_BACKEND_BASE_URL = "http://127.0.0.1:4010";
  process.env.OBSERVER_MODE = "main_interview";
  process.env.OBSERVER_API_HOST = "127.0.0.1";
  process.env.OBSERVER_API_PORT = "8090";
  process.env.OBSERVER_STARTUP_TIMEOUT_MS = "500";
  process.env.OBSERVER_SHUTDOWN_TIMEOUT_MS = "200";
  process.env.OBSERVER_MAX_RESTARTS = "2";
  process.env.OBSERVER_RESTART_ENABLED = "true";
  process.env.OBSERVER_AUTO_START_ENABLED = "true";
}

function makeEligibleSession(store) {
  const { session } = store.createSession({ candidateName: "Test", jobTitle: "Role" });
  session.status = "in-progress";
  session.startedAt = new Date().toISOString();
  session.livekitRoomName = "room-abc";
  session.screenObservationSessionId = session.id;
  session.observerStatus = "ready";
  store.saveSession(session);
  return session;
}

test("observer orchestration does not start when room identity is missing", async () => {
  const backup = backupDataFile();
  const prev = { ...process.env };
  const restoreSpawn = installSpawnMock(() => { throw new Error("spawn should not be called"); });
  try {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    fs.writeFileSync(DATA_FILE, JSON.stringify({ sessions: [] }, null, 2));
    baseEnv();
    const { sessionStore, orchestration } = loadFresh();
    const { session } = sessionStore.createSession({ candidateName: "Test", jobTitle: "Role" });
    session.status = "in-progress";
    session.startedAt = new Date().toISOString();
    session.livekitRoomName = null;
    sessionStore.saveSession(session);

    const res = await orchestration.requestStartForSession(session.id, { reason: "test" });
    assert.equal(res.started, false);
    assert.equal(res.reason, "room_identity_unavailable");
    const status = orchestration.getObserverRuntimeStatus(session.id);
    assert.equal(status.observer.state, "room_identity_unavailable");
  } finally {
    restoreSpawn();
    process.env = prev;
    restoreDataFile(backup);
  }
});

test("observer orchestration fails closed when required config is missing", async () => {
  const backup = backupDataFile();
  const prev = { ...process.env };
  const restoreSpawn = installSpawnMock(() => { throw new Error("spawn should not be called"); });
  try {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    fs.writeFileSync(DATA_FILE, JSON.stringify({ sessions: [] }, null, 2));
    baseEnv();
    delete process.env.OBSERVER_PYTHON_PROJECT_DIR;
    const { sessionStore, orchestration } = loadFresh();
    const session = makeEligibleSession(sessionStore);
    const res = await orchestration.requestStartForSession(session.id, { reason: "test" });
    assert.equal(res.started, false);
    assert.equal(res.reason, "config_missing");
    assert.ok(res.missing.includes("OBSERVER_PYTHON_PROJECT_DIR"));
  } finally {
    restoreSpawn();
    process.env = prev;
    restoreDataFile(backup);
  }
});

test("observer orchestration starts once and prevents duplicate active start", async () => {
  const backup = backupDataFile();
  const prev = { ...process.env };
  let spawnCount = 0;
  const child = makeFakeChild();
  const restoreSpawn = installSpawnMock(() => { spawnCount += 1; return child; });
  try {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    fs.writeFileSync(DATA_FILE, JSON.stringify({ sessions: [] }, null, 2));
    baseEnv();
    const { sessionStore, orchestration } = loadFresh();
    const session = makeEligibleSession(sessionStore);

    const p1 = orchestration.requestStartForSession(session.id, { reason: "join" });
    // Emit readiness line.
    setImmediate(() => {
      child.stdout.write(JSON.stringify({ status: "running", session_id: session.id, screen_observation_session_id: session.id }) + "\n");
    });
    const r1 = await p1;
    assert.equal(r1.started, true);
    assert.equal(spawnCount, 1);

    const r2 = await orchestration.requestStartForSession(session.id, { reason: "duplicate" });
    assert.equal(r2.started, false);
    assert.equal(r2.reason, "already_running");
    assert.equal(spawnCount, 1);

    const status = orchestration.getObserverRuntimeStatus(session.id);
    assert.equal(status.observer.processRunning, true);
    assert.equal(status.observer.state, "ready");
  } finally {
    restoreSpawn();
    process.env = prev;
    restoreDataFile(backup);
  }
});

test("observer orchestration reports startup timeout as degraded (no fake ready)", async () => {
  const backup = backupDataFile();
  const prev = { ...process.env };
  const child = makeFakeChild();
  const restoreSpawn = installSpawnMock(() => child);
  try {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    fs.writeFileSync(DATA_FILE, JSON.stringify({ sessions: [] }, null, 2));
    baseEnv();
    process.env.OBSERVER_STARTUP_TIMEOUT_MS = "100";
    const { sessionStore, orchestration } = loadFresh();
    const session = makeEligibleSession(sessionStore);

    const res = await orchestration.requestStartForSession(session.id, { reason: "join" });
    // Process started but no readiness line.
    assert.equal(res.started, true);
    assert.equal(res.reason, "startup_timeout");
    const status = orchestration.getObserverRuntimeStatus(session.id);
    assert.equal(status.observer.state, "degraded");
    assert.equal(status.observer.processRunning, true);
  } finally {
    restoreSpawn();
    process.env = prev;
    restoreDataFile(backup);
  }
});

test("observer orchestration stops on completed session and stop is idempotent", async () => {
  const backup = backupDataFile();
  const prev = { ...process.env };
  const child = makeFakeChild();
  const restoreSpawn = installSpawnMock(() => child);
  try {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    fs.writeFileSync(DATA_FILE, JSON.stringify({ sessions: [] }, null, 2));
    baseEnv();
    const { sessionStore, orchestration } = loadFresh();
    const session = makeEligibleSession(sessionStore);

    const p = orchestration.requestStartForSession(session.id, { reason: "join" });
    setImmediate(() => child.stdout.write(JSON.stringify({ status: "running" }) + "\n"));
    await p;

    const stop1 = await orchestration.stopObserverForSession(session.id, { reason: "interview_completed" });
    assert.equal(stop1.stopped, true);
    const status1 = orchestration.getObserverRuntimeStatus(session.id);
    assert.equal(status1.observer.state, "stopped");

    const stop2 = await orchestration.stopObserverForSession(session.id, { reason: "interview_completed" });
    assert.equal(stop2.stopped, true);
  } finally {
    restoreSpawn();
    process.env = prev;
    restoreDataFile(backup);
  }
});

test("observer orchestration does not restart after explicit stop", async () => {
  const backup = backupDataFile();
  const prev = { ...process.env };
  let spawnCount = 0;
  const restoreSpawn = installSpawnMock(() => { spawnCount += 1; return makeFakeChild(); });
  try {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    fs.writeFileSync(DATA_FILE, JSON.stringify({ sessions: [] }, null, 2));
    baseEnv();
    const { sessionStore, orchestration } = loadFresh();
    const session = makeEligibleSession(sessionStore);

    // start
    const startP = orchestration.requestStartForSession(session.id, { reason: "join" });
    // need to emit running on the spawned child
    // grab runtime to access child
    // Not directly accessible; instead rely on timeout/degraded behavior with short timeout.
    await startP;
    assert.equal(spawnCount, 1);

    await orchestration.stopObserverForSession(session.id, { reason: "completed" });
    // wait a tick for any restart timer (should not happen)
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(spawnCount, 1);
  } finally {
    restoreSpawn();
    process.env = prev;
    restoreDataFile(backup);
  }
});

test("observer runtime status includes safe fields and no secrets", async () => {
  const backup = backupDataFile();
  const prev = { ...process.env };
  const child = makeFakeChild();
  const restoreSpawn = installSpawnMock(() => child);
  try {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    fs.writeFileSync(DATA_FILE, JSON.stringify({ sessions: [] }, null, 2));
    baseEnv();
    const { sessionStore, orchestration } = loadFresh();
    const session = makeEligibleSession(sessionStore);
    const p = orchestration.requestStartForSession(session.id, { reason: "join" });
    setImmediate(() => child.stdout.write(JSON.stringify({ status: "active", source_active: false, frames_received: 0, observations_produced: 0 }) + "\n"));
    setImmediate(() => child.stdout.write(JSON.stringify({ status: "running" }) + "\n"));
    await p;
    const status = orchestration.getObserverRuntimeStatus(session.id);
    const json = JSON.stringify(status);
    assert.ok(!json.includes("test-secret"));
    assert.ok(!json.includes("si-secret"));
    assert.ok(!json.includes("LAB_OBSERVER_SECRET"));
    assert.equal(status.session.roomMapped, true);
    assert.equal(typeof status.observer.processRunning, "boolean");
  } finally {
    restoreSpawn();
    process.env = prev;
    restoreDataFile(backup);
  }
});
