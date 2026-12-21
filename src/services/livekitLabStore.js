"use strict";

const fs = require("fs");
const path = require("path");

const DATA_FILE = path.join(__dirname, "..", "..", "data", "livekit-lab-sessions.json");

function ensureStore() {
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  if (!fs.existsSync(DATA_FILE)) fs.writeFileSync(DATA_FILE, JSON.stringify({ sessions: [] }, null, 2));
}

function readStore() {
  ensureStore();
  return JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
}

function writeStore(store) {
  fs.writeFileSync(DATA_FILE, JSON.stringify(store, null, 2));
}

function createLabLiveKitSession(session) {
  const store = readStore();
  const record = {
    ...session,
    status: "created",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    endedAt: null,
  };
  store.sessions.push(record);
  writeStore(store);
  return record;
}

function getLabLiveKitSession(sessionId) {
  const store = readStore();
  return store.sessions.find((s) => s.sessionId === sessionId) || null;
}

function listLabLiveKitSessions() {
  return readStore().sessions;
}

function endLabLiveKitSession(sessionId) {
  const store = readStore();
  const session = store.sessions.find((s) => s.sessionId === sessionId) || null;
  if (!session) return null;
  if (session.status === "ended") {
    return session;
  }
  session.status = "ended";
  session.endedAt = new Date().toISOString();
  session.updatedAt = session.endedAt;
  writeStore(store);
  return session;
}

module.exports = {
  createLabLiveKitSession,
  getLabLiveKitSession,
  listLabLiveKitSessions,
  endLabLiveKitSession,
};
