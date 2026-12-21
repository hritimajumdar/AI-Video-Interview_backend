"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

function loadAppWithMock() {
  // Mock the service before loading app.
  const servicePath = require.resolve("../src/services/livekitLabService");
  const storePath = require.resolve("../src/services/livekitLabStore");
  delete require.cache[servicePath];
  delete require.cache[storePath];
  delete require.cache[require.resolve("../src/controllers/livekitLabController")];
  delete require.cache[require.resolve("../src/app")];

  const svc = require("../src/services/livekitLabService");
  svc.createLabSession = async () => ({
    success: true,
    sessionId: "lksession-test",
    roomName: "lab-screen-test",
    candidate: { identity: "candidate-test", token: "candidate-jwt", wsUrl: "wss://livekit.example" },
    session: { sessionId: "lksession-test", roomName: "lab-screen-test", candidateName: "C", jobTitle: "J", createdAt: "now", status: "created" },
  });
  svc.issueCandidateToken = async (sessionId) => ({
    success: true,
    sessionId,
    roomName: "lab-screen-test",
    candidate: { identity: "candidate-test", token: "candidate-jwt-2", wsUrl: "wss://livekit.example" },
  });
  svc.issueObserverToken = async (sessionId, secret) => {
    if (secret !== "expected-secret") {
      const err = new Error("Unauthorized observer request.");
      err.statusCode = 401;
      err.code = "LAB_OBSERVER_UNAUTHORIZED";
      throw err;
    }
    return {
      success: true,
      sessionId,
      roomName: "lab-screen-test",
      observer: { identity: "observer-test", token: "observer-jwt", wsUrl: "wss://livekit.example" },
    };
  };
  svc.getLabSessionStatus = (sessionId, secret) => {
    if (secret !== "expected-secret") {
      const err = new Error("Unauthorized observer request.");
      err.statusCode = 401;
      err.code = "LAB_OBSERVER_UNAUTHORIZED";
      throw err;
    }
    if (sessionId !== "lksession-test") {
      const err = new Error("LiveKit lab session not found.");
      err.statusCode = 404;
      err.code = "LIVEKIT_LAB_SESSION_NOT_FOUND";
      throw err;
    }
    return { success: true, session: { sessionId, roomName: "lab-screen-test", status: "created", createdAt: "now", updatedAt: "now", endedAt: null } };
  };
  svc.endLabSession = (sessionId, { observerSecret, sessionControlKey } = {}) => {
    if (sessionId !== "lksession-test") {
      const err = new Error("LiveKit lab session not found.");
      err.statusCode = 404;
      err.code = "LIVEKIT_LAB_SESSION_NOT_FOUND";
      throw err;
    }
    const ok = observerSecret === "expected-secret" || sessionControlKey === "control-key-test";
    if (!ok) {
      const err = new Error("Unauthorized lab session request.");
      err.statusCode = 401;
      err.code = "LAB_SESSION_UNAUTHORIZED";
      throw err;
    }
    return { success: true, session: { sessionId, roomName: "lab-screen-test", status: "ended", createdAt: "now", updatedAt: "later", endedAt: "later" } };
  };

  const { createApp } = require("../src/app");
  return createApp();
}

async function listen(app) {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

async function close(server) {
  await new Promise((resolve) => server.close(resolve));
}

test("candidate session creation returns candidate token but no observer token", async () => {
  const app = loadAppWithMock();
  const { server, baseUrl } = await listen(app);
  try {
    const res = await fetch(`${baseUrl}/api/lab/livekit/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ candidateName: "Test", jobTitle: "Role" }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.candidate.identity, "candidate-test");
    assert.equal(body.candidate.token, "candidate-jwt");
    assert.equal(body.observer, undefined);
    assert.equal(JSON.stringify(body).includes("observer-jwt"), false);
  } finally {
    await close(server);
  }
});

test("observer token endpoint requires secret and returns observer token", async () => {
  const app = loadAppWithMock();
  const { server, baseUrl } = await listen(app);
  try {
    const noSecret = await fetch(`${baseUrl}/api/lab/livekit/sessions/lksession-test/observer-token`);
    assert.equal(noSecret.status, 401);

    const ok = await fetch(`${baseUrl}/api/lab/livekit/sessions/lksession-test/observer-token`, {
      headers: { "x-lab-observer-secret": "expected-secret" },
    });
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(body.observer.identity, "observer-test");
    assert.equal(body.observer.token, "observer-jwt");
    assert.equal(body.candidate, undefined);
  } finally {
    await close(server);
  }
});

test("session status requires observer secret and returns safe status", async () => {
  const app = loadAppWithMock();
  const { server, baseUrl } = await listen(app);
  try {
    const noSecret = await fetch(`${baseUrl}/api/lab/livekit/sessions/lksession-test/status`);
    assert.equal(noSecret.status, 401);

    const bad = await fetch(`${baseUrl}/api/lab/livekit/sessions/lksession-test/status`, {
      headers: { "x-lab-observer-secret": "wrong" },
    });
    assert.equal(bad.status, 401);

    const ok = await fetch(`${baseUrl}/api/lab/livekit/sessions/lksession-test/status`, {
      headers: { "x-lab-observer-secret": "expected-secret" },
    });
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(body.success, true);
    assert.equal(body.session.sessionId, "lksession-test");
    assert.equal(body.session.status, "created");
    assert.equal(body.session.endedAt, null);
    assert.equal(body.observer, undefined);
    assert.equal(body.session.sessionControlKey, undefined);
  } finally {
    await close(server);
  }
});

test("session status returns 404 for unknown session with valid auth", async () => {
  const app = loadAppWithMock();
  const { server, baseUrl } = await listen(app);
  try {
    const res = await fetch(`${baseUrl}/api/lab/livekit/sessions/missing/status`, {
      headers: { "x-lab-observer-secret": "expected-secret" },
    });
    assert.equal(res.status, 404);
    const body = await res.json();
    assert.equal(body.code, "LIVEKIT_LAB_SESSION_NOT_FOUND");
  } finally {
    await close(server);
  }
});

test("end session requires auth and accepts observer secret", async () => {
  const app = loadAppWithMock();
  const { server, baseUrl } = await listen(app);
  try {
    const noAuth = await fetch(`${baseUrl}/api/lab/livekit/sessions/lksession-test/end`, { method: "POST" });
    assert.equal(noAuth.status, 401);

    const ok = await fetch(`${baseUrl}/api/lab/livekit/sessions/lksession-test/end`, {
      method: "POST",
      headers: { "x-lab-observer-secret": "expected-secret" },
    });
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(body.success, true);
    assert.equal(body.session.status, "ended");
    assert.equal(typeof body.session.endedAt, "string");
  } finally {
    await close(server);
  }
});

test("end session accepts candidate session control key (lab-only browser flow)", async () => {
  const app = loadAppWithMock();
  const { server, baseUrl } = await listen(app);
  try {
    const ok = await fetch(`${baseUrl}/api/lab/livekit/sessions/lksession-test/end`, {
      method: "POST",
      headers: { "x-lab-session-control-key": "control-key-test" },
    });
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(body.session.status, "ended");
  } finally {
    await close(server);
  }
});

test("end session returns 404 for unknown session", async () => {
  const app = loadAppWithMock();
  const { server, baseUrl } = await listen(app);
  try {
    const res = await fetch(`${baseUrl}/api/lab/livekit/sessions/missing/end`, {
      method: "POST",
      headers: { "x-lab-observer-secret": "expected-secret" },
    });
    assert.equal(res.status, 404);
  } finally {
    await close(server);
  }
});
