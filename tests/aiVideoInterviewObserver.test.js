"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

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

function loadServiceFresh() {
  for (const mod of [
    "../src/services/sessionStore",
    "../src/services/interviewService",
    "../src/services/livekitLabService",
    "../src/voicekit/livekitRoomIdentity",
  ]) {
    delete require.cache[require.resolve(mod)];
  }
  return require("../src/services/interviewService");
}

function loadSessionStoreFresh() {
  for (const mod of ["../src/services/sessionStore"]) {
    delete require.cache[require.resolve(mod)];
  }
  return require("../src/services/sessionStore");
}

function signHs256Jwt(payload, secret) {
  const header = { alg: "HS256", typ: "JWT" };
  const enc = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
  const data = `${enc(header)}.${enc(payload)}`;
  const sig = crypto.createHmac("sha256", secret).update(data).digest("base64url");
  return `${data}.${sig}`;
}

function decodeJwtPayload(token) {
  const parts = String(token).split(".");
  return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
}

test("resolveTrustedLivekitRoomIdentity accepts verified LiveKit JWT room claim", () => {
  const { resolveTrustedLivekitRoomIdentity } = require("../src/voicekit/livekitRoomIdentity");
  const token = signHs256Jwt(
    { iss: "APIKEY123", sub: "candidate-1", video: { room: "room-abc", roomJoin: true }, exp: Math.floor(Date.now() / 1000) + 600 },
    "secret456",
  );
  const identity = resolveTrustedLivekitRoomIdentity({
    livekitToken: token,
    livekitApiKey: "APIKEY123",
    livekitApiSecret: "secret456",
    voicekitResponse: { data: { token } },
  });
  assert.equal(identity.roomName, "room-abc");
  assert.equal(identity.source, "verified-livekit-jwt");
  assert.equal(identity.verified, true);
});

test("resolveTrustedLivekitRoomIdentity rejects unverified/invalid JWT and does not trust payload decode", () => {
  const { resolveTrustedLivekitRoomIdentity } = require("../src/voicekit/livekitRoomIdentity");
  const token = signHs256Jwt(
    { iss: "APIKEY123", sub: "candidate-1", video: { room: "room-abc" }, exp: Math.floor(Date.now() / 1000) + 600 },
    "wrong-secret",
  );
  const identity = resolveTrustedLivekitRoomIdentity({
    livekitToken: token,
    livekitApiKey: "APIKEY123",
    livekitApiSecret: "secret456",
    voicekitResponse: { data: { token } },
  });
  assert.equal(identity.roomName, null);
  assert.equal(identity.source, null);
  assert.equal(identity.verified, false);
});

test("resolveTrustedLivekitRoomIdentity accepts trusted VoiceKit response room_name when JWT cannot be verified", () => {
  const { resolveTrustedLivekitRoomIdentity } = require("../src/voicekit/livekitRoomIdentity");
  const identity = resolveTrustedLivekitRoomIdentity({
    livekitToken: "not-a-jwt",
    livekitApiKey: null,
    livekitApiSecret: null,
    voicekitResponse: { data: { room_name: "room-from-voicekit", token: "not-a-jwt" } },
  });
  assert.equal(identity.roomName, "room-from-voicekit");
  assert.equal(identity.source, "voicekit-response");
});

test("resolveTrustedLivekitRoomIdentity fails closed when no trusted source exists", () => {
  const { resolveTrustedLivekitRoomIdentity } = require("../src/voicekit/livekitRoomIdentity");
  const identity = resolveTrustedLivekitRoomIdentity({
    livekitToken: "not-a-jwt",
    livekitApiKey: null,
    livekitApiSecret: null,
    voicekitResponse: { data: { token: "not-a-jwt" } },
  });
  assert.equal(identity.roomName, null);
  assert.equal(identity.verified, false);
});

test("session mapping persists canonical fields and resolves by interview session id", () => {
  const backup = backupDataFile();
  const prev = { ...process.env };
  try {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    fs.writeFileSync(DATA_FILE, JSON.stringify({ sessions: [] }, null, 2));
    const store = loadSessionStoreFresh();
    const { session } = store.createSession({ candidateName: "Test", jobTitle: "Role" });
    assert.equal(session.screenObservationSessionId, session.id);
    assert.equal(session.observerStatus, "idle");
    assert.equal(session.livekitRoomName, null);

    session.livekitRoomName = "room-xyz";
    session.voicekitSessionId = "vk-1";
    session.observerStatus = "ready";
    session.updatedAt = new Date().toISOString();
    store.saveSession(session);

    const store2 = loadSessionStoreFresh();
    const loaded = store2.getSessionById(session.id);
    assert.equal(loaded.id, session.id);
    assert.equal(loaded.livekitRoomName, "room-xyz");
    assert.equal(loaded.voicekitSessionId, "vk-1");
    assert.equal(loaded.screenObservationSessionId, session.id);
    assert.equal(loaded.observerStatus, "ready");
  } finally {
    process.env = prev;
    restoreDataFile(backup);
  }
});

test("observer token by session id requires secret, rejects invalid sessions, and is subscribe-only", async () => {
  const backup = backupDataFile();
  const prev = { ...process.env };
  try {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    fs.writeFileSync(DATA_FILE, JSON.stringify({ sessions: [] }, null, 2));
    process.env.LAB_OBSERVER_SECRET = "test-secret";
    process.env.LIVEKIT_URL = "wss://livekit.example";
    process.env.LIVEKIT_API_KEY = "APIKEY123";
    process.env.LIVEKIT_API_SECRET = "secret456";

    const store = loadSessionStoreFresh();
    const svc = loadServiceFresh();
    const { session, token } = store.createSession({ candidateName: "Test", jobTitle: "Role" });
    session.status = "in-progress";
    session.startedAt = new Date().toISOString();
    session.livekitRoomName = "room-abc";
    session.screenObservationSessionId = session.id;
    store.saveSession(session);

    await assert.rejects(() => svc.issueObserverTokenForSessionId(session.id, "wrong"), (err) => err.code === "LAB_OBSERVER_UNAUTHORIZED");
    await assert.rejects(() => svc.issueObserverTokenForSessionId("missing", "test-secret"), (err) => err.code === "INTERVIEW_SESSION_NOT_FOUND");

    const result = await svc.issueObserverTokenForSessionId(session.id, "test-secret");
    assert.equal(result.success, true);
    assert.equal(result.interviewSessionId, session.id);
    assert.equal(result.screenObservationSessionId, session.id);
    assert.equal(result.roomName, "room-abc");
    assert.equal(result.observer.wsUrl, "wss://livekit.example");
    assert.ok(result.observer.token);
    assert.ok(!String(JSON.stringify(result)).includes("secret456"));
    assert.ok(!String(JSON.stringify(result)).includes("test-secret"));

    const grants = decodeJwtPayload(result.observer.token).video || {};
    assert.equal(grants.room, "room-abc");
    assert.equal(grants.roomJoin, true);
    assert.equal(grants.canSubscribe, true);
    assert.equal(grants.canPublish, false);
    assert.equal(grants.canPublishData, false);

    // Completed session is rejected
    session.status = "completed";
    session.completedAt = new Date().toISOString();
    store.saveSession(session);
    await assert.rejects(() => svc.issueObserverTokenForSessionId(session.id, "test-secret"), (err) => err.code === "AI_INTERVIEW_ALREADY_COMPLETED");
  } finally {
    process.env = prev;
    restoreDataFile(backup);
  }
});

test("observer token issuance fails closed when trusted room identity is unavailable", async () => {
  const backup = backupDataFile();
  const prev = { ...process.env };
  try {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    fs.writeFileSync(DATA_FILE, JSON.stringify({ sessions: [] }, null, 2));
    process.env.LAB_OBSERVER_SECRET = "test-secret";
    process.env.LIVEKIT_URL = "wss://livekit.example";
    process.env.LIVEKIT_API_KEY = "APIKEY123";
    process.env.LIVEKIT_API_SECRET = "secret456";

    const store = loadSessionStoreFresh();
    const svc = loadServiceFresh();
    const { session } = store.createSession({ candidateName: "Test", jobTitle: "Role" });
    session.status = "in-progress";
    session.startedAt = new Date().toISOString();
    session.livekitRoomName = null; // no trusted mapping
    session.screenObservationSessionId = session.id;
    store.saveSession(session);

    await assert.rejects(() => svc.issueObserverTokenForSessionId(session.id, "test-secret"), (err) => err.code === "LIVEKIT_ROOM_IDENTITY_UNAVAILABLE");
  } finally {
    process.env = prev;
    restoreDataFile(backup);
  }
});

test("observer session status returns safe fields and no secrets", () => {
  const backup = backupDataFile();
  const prev = { ...process.env };
  try {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    fs.writeFileSync(DATA_FILE, JSON.stringify({ sessions: [] }, null, 2));
    process.env.LAB_OBSERVER_SECRET = "test-secret";
    const store = loadSessionStoreFresh();
    const svc = loadServiceFresh();
    const { session } = store.createSession({ candidateName: "Test", jobTitle: "Role" });
    session.status = "in-progress";
    session.startedAt = new Date().toISOString();
    session.livekitRoomName = "room-abc";
    session.screenObservationSessionId = session.id;
    store.saveSession(session);

    const res = svc.getObserverSessionStatus(session.id, "test-secret");
    assert.equal(res.success, true);
    assert.equal(res.session.interviewSessionId, session.id);
    assert.equal(res.session.screenObservationSessionId, session.id);
    assert.equal(res.session.status, "in-progress");
    assert.equal(res.session.observationPermitted, true);
    assert.equal(res.session.roomMapped, true);
    const json = JSON.stringify(res);
    assert.ok(!json.includes("rawTokenForLab"));
    assert.ok(!json.includes("tokenHash"));
    assert.ok(!json.includes("test-secret"));
  } finally {
    process.env = prev;
    restoreDataFile(backup);
  }
});

test("canonical screen context resolves mapped observation session id and rejects bad auth", async () => {
  const backup = backupDataFile();
  const prev = { ...process.env };
  try {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    fs.writeFileSync(DATA_FILE, JSON.stringify({ sessions: [] }, null, 2));
    process.env.LAB_OBSERVER_SECRET = "test-secret";
    process.env.SCREEN_INTELLIGENCE_BASE_URL = "http://127.0.0.1:59999";
    process.env.SCREEN_INTELLIGENCE_API_SECRET = "si-secret";

    const store = loadSessionStoreFresh();
    const svc = loadServiceFresh();
    const { session } = store.createSession({ candidateName: "Test", jobTitle: "Role" });
    session.status = "in-progress";
    session.startedAt = new Date().toISOString();
    session.livekitRoomName = "room-abc";
    session.screenObservationSessionId = "obs-canonical-1";
    store.saveSession(session);

    await assert.rejects(() => svc.getScreenContextForSessionId(session.id, "wrong"), (err) => err.code === "LAB_OBSERVER_UNAUTHORIZED");

    // Will fail to reach python service, but we can assert it tried the canonical id by intercepting fetchJson via module cache.
    const screenSvcPath = require.resolve("../src/services/screenIntelligenceLabService");
    const original = require.cache[screenSvcPath];
    require.cache[screenSvcPath] = { exports: { getQuestionCandidateContext: async (id) => ({ success: true, context: { session_id: id } }) } };
    delete require.cache[require.resolve("../src/services/interviewService")];
    const svc2 = require("../src/services/interviewService");
    const res = await svc2.getScreenContextForSessionId(session.id, "test-secret");
    assert.equal(res.screenObservationSessionId, "obs-canonical-1");
    assert.equal(res.interviewSessionId, session.id);
    assert.equal(res.context.session_id, "obs-canonical-1");

    // restore
    if (original) require.cache[screenSvcPath] = original; else delete require.cache[screenSvcPath];
  } finally {
    process.env = prev;
    restoreDataFile(backup);
  }
});
