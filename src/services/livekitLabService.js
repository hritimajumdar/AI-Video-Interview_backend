"use strict";

const crypto = require("crypto");
const { AccessToken, RoomServiceClient, TrackSource } = require("livekit-server-sdk");
const {
  createLabLiveKitSession,
  getLabLiveKitSession,
  endLabLiveKitSession,
} = require("./livekitLabStore");

const CANDIDATE_TTL_SECONDS = 10 * 60;
const OBSERVER_TTL_SECONDS = 10 * 60;

function readRequiredEnv(name) {
  const value = process.env[name];
  if (!value || !String(value).trim()) {
    const err = new Error(`LiveKit lab configuration is incomplete (missing ${name})`);
    err.statusCode = 500;
    err.code = "LIVEKIT_LAB_NOT_CONFIGURED";
    throw err;
  }
  return String(value).trim();
}

function getLiveKitConfig() {
  const wsUrl = readRequiredEnv("LIVEKIT_URL");
  const apiKey = readRequiredEnv("LIVEKIT_API_KEY");
  const apiSecret = readRequiredEnv("LIVEKIT_API_SECRET");
  return { wsUrl, apiKey, apiSecret };
}

function toHttpHost(wsUrl) {
  // RoomServiceClient expects an HTTP(S) host, e.g. https://<project>.livekit.cloud
  if (wsUrl.startsWith("wss://")) return `https://${wsUrl.slice("wss://".length)}`;
  if (wsUrl.startsWith("ws://")) return `http://${wsUrl.slice("ws://".length)}`;
  if (wsUrl.startsWith("https://") || wsUrl.startsWith("http://")) return wsUrl;
  return `https://${wsUrl.replace(/^\/\//, "")}`;
}

function makeId(prefix) {
  return `${prefix}-${crypto.randomBytes(8).toString("hex")}`;
}

function buildCandidateGrants(roomName) {
  return {
    roomJoin: true,
    room: roomName,
    canPublish: true,
    canSubscribe: false,
    canPublishData: true,
    canPublishSources: [
      TrackSource.MICROPHONE,
      TrackSource.CAMERA,
      TrackSource.SCREEN_SHARE,
      TrackSource.SCREEN_SHARE_AUDIO,
    ],
  };
}

function buildObserverGrants(roomName) {
  return {
    roomJoin: true,
    room: roomName,
    canPublish: false,
    canSubscribe: true,
    canPublishData: false,
    // No publish sources. Observer is receive-only.
  };
}

async function mintToken({ apiKey, apiSecret, identity, name, ttlSeconds, grant, metadata }) {
  const token = new AccessToken(apiKey, apiSecret, {
    identity,
    name,
    ttl: ttlSeconds,
    metadata,
  });
  token.addGrant(grant);
  return token.toJwt();
}

async function ensureRoomExists(config, roomName) {
  const roomClient = new RoomServiceClient(toHttpHost(config.wsUrl), config.apiKey, config.apiSecret);
  // Explicit creation makes room lifecycle visible and fails fast on bad config.
  // If the room already exists, treat that as fine.
  try {
    await roomClient.createRoom({
      name: roomName,
      emptyTimeout: 10 * 60,
      departureTimeout: 5 * 60,
      maxParticipants: 10,
      metadata: JSON.stringify({ source: "hirebot-ai-interview-lab", purpose: "screen-intelligence-livekit-lab" }),
    });
  } catch (err) {
    try {
      const rooms = await roomClient.listRooms([roomName]);
      if (Array.isArray(rooms) && rooms.some((r) => r.name === roomName)) return;
    } catch {
      // ignore secondary lookup failure; throw original
    }
    const message = err && err.message ? err.message : "Failed to create LiveKit room";
    const wrapped = new Error(`LiveKit room creation failed: ${message}`);
    wrapped.statusCode = 502;
    wrapped.code = "LIVEKIT_ROOM_CREATE_FAILED";
    throw wrapped;
  }
}

function makeSessionControlKey() {
  return crypto.randomBytes(24).toString("hex");
}

function timingSafeEqualString(a, b) {
  const aBuf = Buffer.from(String(a || ""));
  const bBuf = Buffer.from(String(b || ""));
  if (aBuf.length !== bBuf.length) return false;
  return crypto.timingSafeEqual(aBuf, bBuf);
}

async function createLabSession({ candidateName, jobTitle } = {}) {
  const config = getLiveKitConfig();
  const sessionId = makeId("lksession");
  const roomName = makeId("lab-screen");
  const candidateIdentity = makeId("candidate");
  const observerIdentity = makeId("observer");
  const sessionControlKey = makeSessionControlKey();

  await ensureRoomExists(config, roomName);

  const session = createLabLiveKitSession({
    sessionId,
    roomName,
    candidateIdentity,
    observerIdentity,
    candidateName: String(candidateName || "Lab Candidate").trim() || "Lab Candidate",
    jobTitle: String(jobTitle || "LiveKit Screen Share Lab").trim() || "LiveKit Screen Share Lab",
    wsUrl: config.wsUrl,
    sessionControlKey,
  });

  const candidateToken = await mintToken({
    apiKey: config.apiKey,
    apiSecret: config.apiSecret,
    identity: candidateIdentity,
    name: session.candidateName,
    ttlSeconds: CANDIDATE_TTL_SECONDS,
    grant: buildCandidateGrants(roomName),
    metadata: JSON.stringify({ role: "candidate", labSessionId: sessionId }),
  });

  return {
    success: true,
    sessionId: session.sessionId,
    roomName: session.roomName,
    sessionControlKey,
    candidate: {
      identity: candidateIdentity,
      token: candidateToken,
      wsUrl: config.wsUrl,
    },
    session: {
      sessionId: session.sessionId,
      roomName: session.roomName,
      candidateName: session.candidateName,
      jobTitle: session.jobTitle,
      createdAt: session.createdAt,
      status: session.status,
    },
  };
}

function requireLabSession(sessionId, { allowEnded = true } = {}) {
  const session = getLabLiveKitSession(sessionId);
  if (!session) {
    const err = new Error("LiveKit lab session not found.");
    err.statusCode = 404;
    err.code = "LIVEKIT_LAB_SESSION_NOT_FOUND";
    throw err;
  }
  if (!allowEnded && session.status === "ended") {
    const err = new Error("LiveKit lab session has ended.");
    err.statusCode = 409;
    err.code = "LIVEKIT_LAB_SESSION_ENDED";
    throw err;
  }
  return session;
}

async function issueCandidateToken(sessionId) {
  const config = getLiveKitConfig();
  const session = requireLabSession(sessionId, { allowEnded: false });
  const token = await mintToken({
    apiKey: config.apiKey,
    apiSecret: config.apiSecret,
    identity: session.candidateIdentity,
    name: session.candidateName,
    ttlSeconds: CANDIDATE_TTL_SECONDS,
    grant: buildCandidateGrants(session.roomName),
    metadata: JSON.stringify({ role: "candidate", labSessionId: session.sessionId }),
  });
  return {
    success: true,
    sessionId: session.sessionId,
    roomName: session.roomName,
    candidate: {
      identity: session.candidateIdentity,
      token,
      wsUrl: config.wsUrl,
    },
  };
}

function assertObserverSecret(providedSecret) {
  const expected = process.env.LAB_OBSERVER_SECRET;
  if (!expected || !String(expected).trim()) {
    const err = new Error("LiveKit lab observer secret is not configured.");
    err.statusCode = 500;
    err.code = "LAB_OBSERVER_SECRET_NOT_CONFIGURED";
    throw err;
  }
  const provided = String(providedSecret || "");
  const expectedBuf = Buffer.from(String(expected));
  const providedBuf = Buffer.from(provided);
  if (expectedBuf.length !== providedBuf.length || !crypto.timingSafeEqual(expectedBuf, providedBuf)) {
    const err = new Error("Unauthorized observer request.");
    err.statusCode = 401;
    err.code = "LAB_OBSERVER_UNAUTHORIZED";
    throw err;
  }
}

async function issueObserverToken(sessionId, providedSecret) {
  assertObserverSecret(providedSecret);
  const config = getLiveKitConfig();
  const session = requireLabSession(sessionId, { allowEnded: false });
  const token = await mintToken({
    apiKey: config.apiKey,
    apiSecret: config.apiSecret,
    identity: session.observerIdentity,
    name: "screen-intelligence-observer",
    ttlSeconds: OBSERVER_TTL_SECONDS,
    grant: buildObserverGrants(session.roomName),
    metadata: JSON.stringify({ role: "observer", labSessionId: session.sessionId }),
  });
  return {
    success: true,
    sessionId: session.sessionId,
    roomName: session.roomName,
    observer: {
      identity: session.observerIdentity,
      token,
      wsUrl: config.wsUrl,
    },
  };
}

function assertSessionControlAuth(session, { observerSecret, sessionControlKey } = {}) {
  // Observer secret is accepted for controller/observer automation.
  const expectedObserver = process.env.LAB_OBSERVER_SECRET;
  if (observerSecret && expectedObserver && String(expectedObserver).trim()) {
    try {
      assertObserverSecret(observerSecret);
      return "observer-secret";
    } catch {
      // fall through to control-key check
    }
  } else if (observerSecret && (!expectedObserver || !String(expectedObserver).trim())) {
    // If observer secret was provided but not configured, do not leak config details here;
    // fall back to control key validation below.
  }

  // Candidate/browser end flow uses per-session control key returned at creation.
  const providedControlKey = String(sessionControlKey || "");
  const expectedControlKey = String(session?.sessionControlKey || "");
  if (providedControlKey && expectedControlKey && timingSafeEqualString(providedControlKey, expectedControlKey)) {
    return "session-control-key";
  }

  const err = new Error("Unauthorized lab session request.");
  err.statusCode = 401;
  err.code = "LAB_SESSION_UNAUTHORIZED";
  throw err;
}

function toSafeSessionStatus(session) {
  return {
    sessionId: session.sessionId,
    roomName: session.roomName,
    status: session.status,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt || null,
    endedAt: session.endedAt || null,
  };
}

function getLabSessionStatus(sessionId, providedObserverSecret) {
  assertObserverSecret(providedObserverSecret);
  const session = requireLabSession(sessionId);
  return {
    success: true,
    session: toSafeSessionStatus(session),
  };
}

function endLabSession(sessionId, { observerSecret, sessionControlKey } = {}) {
  const session = requireLabSession(sessionId);
  assertSessionControlAuth(session, { observerSecret, sessionControlKey });
  const ended = endLabLiveKitSession(sessionId) || session;
  return {
    success: true,
    session: toSafeSessionStatus(ended),
  };
}

module.exports = {
  CANDIDATE_TTL_SECONDS,
  OBSERVER_TTL_SECONDS,
  getLiveKitConfig,
  toHttpHost,
  buildCandidateGrants,
  buildObserverGrants,
  mintToken,
  ensureRoomExists,
  createLabSession,
  issueCandidateToken,
  issueObserverToken,
  assertObserverSecret,
  assertSessionControlAuth,
  getLabSessionStatus,
  endLabSession,
  requireLabSession,
  toSafeSessionStatus,
};
