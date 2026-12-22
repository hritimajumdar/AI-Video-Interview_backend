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
  child.pid = 5151;
  child.killed = false;
  child.kill = (signal) => {
    child.killed = true;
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
  process.env.OBSERVER_STARTUP_TIMEOUT_MS = "100";
  process.env.OBSERVER_SHUTDOWN_TIMEOUT_MS = "100";
  process.env.OBSERVER_MAX_RESTARTS = "1";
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

test("observer orchestration handles spawn failure safely", async () => {
  const backup = backupDataFile();
  const prev = { ...process.env };
  const restoreSpawn = installSpawnMock(() => { throw new Error("spawn failed"); });
  try {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    fs.writeFileSync(DATA_FILE, JSON.stringify({ sessions: [] }, null, 2));
    baseEnv();
    const { sessionStore, orchestration } = loadFresh();
    const session = makeEligibleSession(sessionStore);
    const res = await orchestration.requestStartForSession(session.id, { reason: "join" });
    assert.equal(res.started, false);
    assert.equal(res.reason, "spawn_failed");
    const status = orchestration.getObserverRuntimeStatus(session.id);
    assert.equal(status.observer.state, "failed");
    assert.equal(status.observer.lastErrorCategory, "Error");
  } finally {
    restoreSpawn();
    process.env = prev;
    restoreDataFile(backup);
  }
});

test("observer orchestration does not start for completed sessions", async () => {
  const backup = backupDataFile();
  const prev = { ...process.env };
  const restoreSpawn = installSpawnMock(() => { throw new Error("spawn should not be called"); });
  try {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    fs.writeFileSync(DATA_FILE, JSON.stringify({ sessions: [] }, null, 2));
    baseEnv();
    const { sessionStore, orchestration } = loadFresh();
    const session = makeEligibleSession(sessionStore);
    session.status = "completed";
    session.completedAt = new Date().toISOString();
    sessionStore.saveSession(session);

    const res = await orchestration.requestStartForSession(session.id, { reason: "join" });
    assert.equal(res.started, false);
    assert.equal(res.reason, "completed");
  } finally {
    restoreSpawn();
    process.env = prev;
    restoreDataFile(backup);
  }
});

test("observer orchestration concurrent start requests do not spawn duplicates", async () => {
  const backup = backupDataFile();
  const prev = { ...process.env };
  let spawnCount = 0;
  const child = makeFakeChild();
  const restoreSpawn = installSpawnMock(() => { spawnCount += 1; return child; });
  try {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    fs.writeFileSync(DATA_FILE, JSON.stringify({ sessions: [] }, null, 2));
    baseEnv();
    process.env.OBSERVER_STARTUP_TIMEOUT_MS = "200";
    const { sessionStore, orchestration } = loadFresh();
    const session = makeEligibleSession(sessionStore);

    const p1 = orchestration.requestStartForSession(session.id, { reason: "join" });
    const p2 = orchestration.requestStartForSession(session.id, { reason: "join2" });
    setImmediate(() => child.stdout.write(JSON.stringify({ status: "running" }) + "\n"));
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(spawnCount, 1);
    // One started, other saw in-progress lock.
    const reasons = [r1.reason, r2.reason].sort();
    assert.ok(reasons.includes("start_in_progress"));
  } finally {
    restoreSpawn();
    process.env = prev;
    restoreDataFile(backup);
  }
});
