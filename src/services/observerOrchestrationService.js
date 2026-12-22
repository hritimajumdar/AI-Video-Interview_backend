'use strict';

const { spawn } = require('child_process');
const path = require('path');
const { getSessionById, saveSession } = require('./sessionStore');

const DEFAULTS = {
  startupTimeoutMs: 30000,
  shutdownTimeoutMs: 10000,
  maxRestarts: 2,
  pollIntervalMs: 5000,
  apiPortBase: 18100,
  apiPortMax: 18200,
};

const runtimes = new Map(); // sessionId -> runtime
const startLocks = new Map(); // sessionId -> Promise

function nowIso() {
  return new Date().toISOString();
}

function safeString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function readInt(name, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const raw = process.env[name];
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  const i = Math.floor(n);
  if (i < min || i > max) return fallback;
  return i;
}

function readBool(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const v = String(raw).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(v)) return true;
  if (['0', 'false', 'no', 'off'].includes(v)) return false;
  return fallback;
}

function getConfig() {
  const port = Number(process.env.PORT || 4010);
  const pythonBin = safeString(process.env.OBSERVER_PYTHON_BIN) || 'python';
  const pythonProjectDir = safeString(process.env.OBSERVER_PYTHON_PROJECT_DIR);
  const backendBaseUrl = safeString(process.env.OBSERVER_BACKEND_BASE_URL) || `http://127.0.0.1:${port}`;
  const mode = safeString(process.env.OBSERVER_MODE) || 'main_interview';
  const apiHost = safeString(process.env.OBSERVER_API_HOST) || '127.0.0.1';
  // Base port for per-session observer APIs. Each session gets a unique port to avoid conflicts.
  const apiPortBase = readInt('OBSERVER_API_PORT_BASE', readInt('OBSERVER_API_PORT', DEFAULTS.apiPortBase, { min: 1, max: 65535 }), { min: 1, max: 65535 });
  const apiPortMax = readInt('OBSERVER_API_PORT_MAX', DEFAULTS.apiPortMax, { min: apiPortBase, max: 65535 });
  const apiSecret = safeString(process.env.OBSERVER_API_SECRET) || safeString(process.env.SCREEN_INTELLIGENCE_API_SECRET);
  const observerSecret = safeString(process.env.LAB_OBSERVER_SECRET);
  const startupTimeoutMs = readInt('OBSERVER_STARTUP_TIMEOUT_MS', DEFAULTS.startupTimeoutMs, { min: 100, max: 300000 });
  const shutdownTimeoutMs = readInt('OBSERVER_SHUTDOWN_TIMEOUT_MS', DEFAULTS.shutdownTimeoutMs, { min: 100, max: 120000 });
  const maxRestarts = readInt('OBSERVER_MAX_RESTARTS', DEFAULTS.maxRestarts, { min: 0, max: 10 });
  const restartEnabled = readBool('OBSERVER_RESTART_ENABLED', true);
  const autoStartEnabled = readBool('OBSERVER_AUTO_START_ENABLED', true);
  const livekitUrlOverride = safeString(process.env.OBSERVER_LIVEKIT_URL);
  return {
    pythonBin,
    pythonProjectDir,
    backendBaseUrl,
    mode,
    apiHost,
    apiPortBase,
    apiPortMax,
    apiSecret,
    observerSecret,
    startupTimeoutMs,
    shutdownTimeoutMs,
    maxRestarts,
    restartEnabled,
    autoStartEnabled,
    livekitUrlOverride,
  };
}

function validateConfig(config) {
  const missing = [];
  if (!config.pythonProjectDir) missing.push('OBSERVER_PYTHON_PROJECT_DIR');
  if (!config.backendBaseUrl) missing.push('OBSERVER_BACKEND_BASE_URL');
  if (!config.observerSecret) missing.push('LAB_OBSERVER_SECRET');
  if (!config.apiSecret) missing.push('OBSERVER_API_SECRET or SCREEN_INTELLIGENCE_API_SECRET');
  if (!config.mode) missing.push('OBSERVER_MODE');
  return { ok: missing.length === 0, missing };
}

function makeRuntime(sessionId) {
  return {
    sessionId,
    state: 'idle', // idle|starting|ready|running|degraded|stopping|stopped|failed|room_identity_unavailable
    pid: null,
    process: null,
    startedAt: null,
    readyAt: null,
    lastHeartbeatAt: null,
    lastObservationAt: null,
    lastErrorCategory: null,
    lastErrorMessage: null,
    restartCount: 0,
    stopRequested: false,
    lastExitCode: null,
    lastExitSignal: null,
    stdoutTail: [],
    stderrTail: [],
    sourceActive: false,
    framesReceived: 0,
    observationsProduced: 0,
    apiHost: null,
    apiPort: null,
    credentialsRequestedAt: null,
    credentialsReceivedAt: null,
    livekitConnectStartedAt: null,
    livekitConnectedAt: null,
  };
}

function getRuntime(sessionId) {
  if (!runtimes.has(sessionId)) runtimes.set(sessionId, makeRuntime(sessionId));
  return runtimes.get(sessionId);
}

function isPortInUseByOtherRuntime(port, sessionId) {
  for (const [id, rt] of runtimes.entries()) {
    if (id === sessionId) continue;
    if (rt.apiPort === port && rt.process && rt.pid && !rt.process.killed && ['starting', 'ready', 'running', 'degraded', 'stopping'].includes(rt.state)) {
      return true;
    }
  }
  return false;
}

function allocateApiPort(sessionId, config) {
  const runtime = getRuntime(sessionId);
  if (runtime.apiPort && !isPortInUseByOtherRuntime(runtime.apiPort, sessionId)) {
    return runtime.apiPort;
  }
  for (let p = config.apiPortBase; p <= config.apiPortMax; p += 1) {
    if (!isPortInUseByOtherRuntime(p, sessionId)) {
      runtime.apiPort = p;
      return p;
    }
  }
  throw Object.assign(new Error('No free observer API port available.'), { code: 'OBSERVER_PORT_EXHAUSTED' });
}

function pushTail(arr, line, max = 20) {
  if (!line) return;
  arr.push(line);
  if (arr.length > max) arr.splice(0, arr.length - max);
}

function redact(line) {
  if (!line) return line;
  let out = String(line);
  // Redact obvious secret/token-like fields if they ever appear.
  out = out.replace(/("token"\s*:\s*")[^"]+(")/gi, '$1[REDACTED]$2');
  out = out.replace(/("observer_secret"\s*:\s*")[^"]+(")/gi, '$1[REDACTED]$2');
  out = out.replace(/("api_secret"\s*:\s*")[^"]+(")/gi, '$1[REDACTED]$2');
  out = out.replace(/(x-lab-observer-secret\s*[:=]\s*)([^\s,;]+)/gi, '$1[REDACTED]');
  out = out.replace(/(Bearer\s+)[A-Za-z0-9\-._~+/]+=*/g, '$1[REDACTED]');
  return out;
}

function safeErrorCategory(err) {
  const code = err && (err.code || err.name || '');
  if (!code) return 'error';
  return String(code).slice(0, 64);
}

function persistObserverStatus(sessionId, patch) {
  try {
    const session = getSessionById(sessionId);
    if (!session) return null;
    if (patch.observerStatus !== undefined) session.observerStatus = patch.observerStatus;
    if (patch.observerStartedAt !== undefined) session.observerStartedAt = patch.observerStartedAt;
    if (patch.observerLastSeenAt !== undefined) session.observerLastSeenAt = patch.observerLastSeenAt;
    if (patch.observerLastError !== undefined) session.observerLastError = patch.observerLastError;
    session.updatedAt = nowIso();
    saveSession(session);
    return session;
  } catch (_err) {
    return null;
  }
}

function getSessionSafeState(session) {
  if (!session) return { exists: false, eligible: false, reason: 'session_not_found' };
  const status = session.status;
  if (status === 'completed') return { exists: true, eligible: false, reason: 'completed', status };
  if (status === 'expired') return { exists: true, eligible: false, reason: 'expired', status };
  const expiresAt = session.expiresAt ? new Date(session.expiresAt).getTime() : null;
  if (expiresAt && Number.isFinite(expiresAt) && expiresAt < Date.now()) {
    return { exists: true, eligible: false, reason: 'expired', status };
  }
  if (status !== 'requested' && status !== 'in-progress') {
    return { exists: true, eligible: false, reason: 'not_eligible_status', status };
  }
  if (!session.livekitRoomName) {
    return { exists: true, eligible: false, reason: 'room_identity_unavailable', status };
  }
  return { exists: true, eligible: true, reason: null, status };
}

function buildStatus(sessionId) {
  const runtime = getRuntime(sessionId);
  const session = getSessionById(sessionId);
  const sessionState = getSessionSafeState(session);
  const processRunning = Boolean(runtime.process && runtime.pid && !runtime.process.killed && runtime.state !== 'stopped' && runtime.state !== 'failed');
  return {
    success: true,
    sessionId,
    interviewSessionId: sessionId,
    screenObservationSessionId: session ? (session.screenObservationSessionId || session.id) : sessionId,
    observer: {
      state: runtime.state,
      processRunning,
      pid: runtime.pid || null,
      startedAt: runtime.startedAt,
      readyAt: runtime.readyAt,
      lastHeartbeatAt: runtime.lastHeartbeatAt,
      lastObservationAt: runtime.lastObservationAt,
      lastErrorCategory: runtime.lastErrorCategory,
      restartCount: runtime.restartCount,
      sourceActive: runtime.sourceActive,
      framesReceived: runtime.framesReceived,
      observationsProduced: runtime.observationsProduced,
      stopRequested: runtime.stopRequested,
      apiHost: runtime.apiHost || null,
      apiPort: runtime.apiPort || null,
      credentialsRequestedAt: runtime.credentialsRequestedAt || null,
      credentialsReceivedAt: runtime.credentialsReceivedAt || null,
      livekitConnectStartedAt: runtime.livekitConnectStartedAt || null,
      livekitConnectedAt: runtime.livekitConnectedAt || null,
    },
    session: session ? {
      status: sessionState.reason === 'expired' ? 'expired' : session.status,
      observationPermitted: sessionState.eligible,
      roomMapped: Boolean(session.livekitRoomName),
      observerStatus: session.observerStatus || 'idle',
      updatedAt: session.updatedAt || null,
      endedAt: session.completedAt || null,
    } : null,
  };
}

function parseJsonLine(line) {
  const trimmed = String(line || '').trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function handleStdoutLine(runtime, line) {
  const redactedLine = redact(line);
  pushTail(runtime.stdoutTail, redactedLine);
  const msg = parseJsonLine(line);
  if (!msg || typeof msg !== 'object') return;

  if (msg.status === 'requesting_credentials') {
    runtime.lastHeartbeatAt = nowIso();
    runtime.credentialsRequestedAt = runtime.credentialsRequestedAt || runtime.lastHeartbeatAt;
    return;
  }

  if (msg.status === 'credentials_received') {
    runtime.lastHeartbeatAt = nowIso();
    runtime.credentialsReceivedAt = runtime.lastHeartbeatAt;
    persistObserverStatus(runtime.sessionId, { observerStatus: 'credentials_received', observerLastSeenAt: runtime.lastHeartbeatAt });
    return;
  }

  if (msg.status === 'connecting_livekit') {
    runtime.lastHeartbeatAt = nowIso();
    runtime.livekitConnectStartedAt = runtime.livekitConnectStartedAt || runtime.lastHeartbeatAt;
    persistObserverStatus(runtime.sessionId, { observerStatus: 'connecting_livekit', observerLastSeenAt: runtime.lastHeartbeatAt });
    return;
  }

  if (msg.status === 'running') {
    runtime.readyAt = runtime.readyAt || nowIso();
    runtime.livekitConnectedAt = runtime.livekitConnectedAt || runtime.readyAt;
    if (runtime.state === 'starting') runtime.state = 'ready';
    runtime.lastHeartbeatAt = nowIso();
    if (msg.api_port) runtime.apiPort = Number(msg.api_port) || runtime.apiPort;
    if (msg.api_host) runtime.apiHost = String(msg.api_host);
    persistObserverStatus(runtime.sessionId, { observerStatus: 'livekit_connected', observerLastSeenAt: runtime.lastHeartbeatAt });
    return;
  }

  if (msg.status === 'active') {
    runtime.lastHeartbeatAt = nowIso();
    runtime.sourceActive = Boolean(msg.source_active);
    runtime.framesReceived = Number(msg.frames_received || runtime.framesReceived || 0);
    runtime.observationsProduced = Number(msg.observations_produced || runtime.observationsProduced || 0);
    if (msg.last_observation_at) runtime.lastObservationAt = String(msg.last_observation_at);
    // Distinguish process ready/running from actual screen activity.
    if (runtime.sourceActive || runtime.framesReceived > 0 || runtime.observationsProduced > 0) {
      runtime.state = 'running';
    } else if (runtime.state === 'ready' || runtime.state === 'starting') {
      runtime.state = 'ready'; // connected/started but no screen-share frames observed
    }
    persistObserverStatus(runtime.sessionId, {
      observerStatus: runtime.state === 'running' ? 'running' : 'ready',
      observerLastSeenAt: runtime.lastHeartbeatAt,
    });
    return;
  }

  if (msg.status === 'stopped') {
    runtime.lastHeartbeatAt = nowIso();
    // Final state is handled by exit handler; keep reason hint.
    runtime.lastErrorCategory = msg.reason ? `stopped:${String(msg.reason).slice(0, 48)}` : runtime.lastErrorCategory;
  }
}

function handleStderrLine(runtime, line) {
  const redactedLine = redact(line);
  pushTail(runtime.stderrTail, redactedLine);
  // Keep stderr as diagnostics only; do not treat every line as fatal.
  if (/error|exception|traceback/i.test(redactedLine)) {
    runtime.lastErrorCategory = runtime.lastErrorCategory || 'stderr_error';
  }
}

function attachProcessOutput(runtime, child) {
  let stdoutBuf = '';
  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk.toString('utf8');
    let idx;
    while ((idx = stdoutBuf.indexOf('\n')) >= 0) {
      const line = stdoutBuf.slice(0, idx).replace(/\r$/, '');
      stdoutBuf = stdoutBuf.slice(idx + 1);
      if (line.trim()) handleStdoutLine(runtime, line);
    }
  });
  child.stdout.on('end', () => {
    if (stdoutBuf.trim()) handleStdoutLine(runtime, stdoutBuf.trim());
    stdoutBuf = '';
  });

  let stderrBuf = '';
  child.stderr.on('data', (chunk) => {
    stderrBuf += chunk.toString('utf8');
    let idx;
    while ((idx = stderrBuf.indexOf('\n')) >= 0) {
      const line = stderrBuf.slice(0, idx).replace(/\r$/, '');
      stderrBuf = stderrBuf.slice(idx + 1);
      if (line.trim()) handleStderrLine(runtime, line);
    }
  });
  child.stderr.on('end', () => {
    if (stderrBuf.trim()) handleStderrLine(runtime, stderrBuf.trim());
    stderrBuf = '';
  });
}

function waitForReady(runtime, timeoutMs) {
  if (runtime.readyAt) return Promise.resolve(true);
  return new Promise((resolve) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (runtime.readyAt) {
        clearInterval(timer);
        resolve(true);
        return;
      }
      if (runtime.state === 'failed' || runtime.state === 'stopped') {
        clearInterval(timer);
        resolve(false);
        return;
      }
      if (Date.now() - started >= timeoutMs) {
        clearInterval(timer);
        resolve(false);
        return;
      }
    }, 200);
  });
}

function buildPythonArgs(config, sessionId, apiPort) {
  const args = [
    '-m', 'app.livekit_lab_runner',
    '--session-id', String(sessionId),
    '--backend-url', config.backendBaseUrl,
    '--mode', config.mode,
    '--serve-api',
    '--api-host', config.apiHost,
    '--api-port', String(apiPort),
  ];
  // Pass observer secret via env to the child process, not as a CLI arg (CLI args can leak in process listings).
  // The runner also supports LAB_OBSERVER_SECRET from env.
  // We also pass --api-secret via env/setting; runner supports --api-secret arg but avoid exposing it in argv.
  if (config.livekitUrlOverride) {
    args.push('--livekit-url', config.livekitUrlOverride);
  }
  return args;
}

async function startObserverProcess(sessionId, { reason = 'manual' } = {}) {
  const config = getConfig();
  const validation = validateConfig(config);
  if (!validation.ok) {
    const runtime = getRuntime(sessionId);
    runtime.state = 'failed';
    runtime.lastErrorCategory = 'config_missing';
    runtime.lastErrorMessage = `Missing config: ${validation.missing.join(', ')}`;
    persistObserverStatus(sessionId, { observerStatus: 'failed', observerLastError: 'config_missing' });
    return { started: false, reason: 'config_missing', missing: validation.missing };
  }

  const session = getSessionById(sessionId);
  const sessionState = getSessionSafeState(session);
  if (!sessionState.exists) {
    return { started: false, reason: 'session_not_found' };
  }
  if (!sessionState.eligible) {
    const runtime = getRuntime(sessionId);
    if (sessionState.reason === 'room_identity_unavailable') {
      runtime.state = 'room_identity_unavailable';
      persistObserverStatus(sessionId, { observerStatus: 'room_identity_unavailable' });
    }
    return { started: false, reason: sessionState.reason };
  }

  const runtime = getRuntime(sessionId);
  if (runtime.process && runtime.pid && !runtime.process.killed && ['starting', 'ready', 'running'].includes(runtime.state)) {
    return { started: false, reason: 'already_running', state: runtime.state };
  }

  let apiPort;
  try {
    apiPort = allocateApiPort(sessionId, config);
  } catch (err) {
    runtime.state = 'failed';
    runtime.lastErrorCategory = safeErrorCategory(err);
    runtime.lastErrorMessage = 'No observer API port available.';
    persistObserverStatus(sessionId, { observerStatus: 'failed', observerLastError: runtime.lastErrorCategory });
    return { started: false, reason: 'port_exhausted' };
  }

  runtime.stopRequested = false;
  runtime.state = 'starting';
  runtime.startedAt = nowIso();
  runtime.readyAt = null;
  runtime.lastErrorCategory = null;
  runtime.lastErrorMessage = null;
  runtime.lastExitCode = null;
  runtime.lastExitSignal = null;
  runtime.sourceActive = false;
  runtime.apiHost = config.apiHost;
  runtime.apiPort = apiPort;
  runtime.credentialsRequestedAt = null;
  runtime.credentialsReceivedAt = null;
  runtime.livekitConnectStartedAt = null;
  runtime.livekitConnectedAt = null;
  persistObserverStatus(sessionId, { observerStatus: 'starting', observerStartedAt: runtime.startedAt, observerLastError: null });

  const args = buildPythonArgs(config, sessionId, apiPort);
  const childEnv = {
    ...process.env,
    // Required by runner (reads from env / dotenv; we pass explicitly).
    LAB_SESSION_ID: String(sessionId),
    LAB_BACKEND_URL: config.backendBaseUrl,
    LAB_OBSERVER_SECRET: config.observerSecret,
    LAB_OBSERVER_MODE: config.mode,
    SCREEN_INTELLIGENCE_API_SECRET: config.apiSecret,
    SCREEN_INTELLIGENCE_SERVE_API: 'true',
    SCREEN_INTELLIGENCE_API_HOST: config.apiHost,
    SCREEN_INTELLIGENCE_API_PORT: String(apiPort),
  };
  if (config.livekitUrlOverride) childEnv.LIVEKIT_URL = config.livekitUrlOverride;

  let child;
  try {
    child = spawn(config.pythonBin, args, {
      cwd: config.pythonProjectDir,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } catch (err) {
    runtime.state = 'failed';
    runtime.lastErrorCategory = safeErrorCategory(err);
    runtime.lastErrorMessage = 'Failed to spawn observer process.';
    persistObserverStatus(sessionId, { observerStatus: 'failed', observerLastError: runtime.lastErrorCategory });
    return { started: false, reason: 'spawn_failed' };
  }

  runtime.process = child;
  runtime.pid = child.pid || null;
  attachProcessOutput(runtime, child);

  child.on('error', (err) => {
    runtime.lastErrorCategory = safeErrorCategory(err);
    runtime.lastErrorMessage = 'Observer process error.';
    runtime.state = 'failed';
    persistObserverStatus(sessionId, { observerStatus: 'failed', observerLastError: runtime.lastErrorCategory });
  });

  child.on('exit', (code, signal) => {
    runtime.lastExitCode = code;
    runtime.lastExitSignal = signal;
    runtime.process = null;
    runtime.pid = null;
    const wasStopRequested = runtime.stopRequested;
    const sessionNow = getSessionById(sessionId);
    const sessionStateNow = getSessionSafeState(sessionNow);

    if (wasStopRequested || sessionStateNow.reason === 'completed' || sessionStateNow.reason === 'expired') {
      runtime.state = 'stopped';
      persistObserverStatus(sessionId, { observerStatus: 'stopped', observerLastSeenAt: nowIso() });
      return;
    }

    // Unexpected exit. Bounded restart if still eligible.
    runtime.state = 'failed';
    runtime.lastErrorCategory = runtime.lastErrorCategory || (code === 0 ? 'exit_zero_unexpected' : 'exit_nonzero');
    persistObserverStatus(sessionId, { observerStatus: 'failed', observerLastError: runtime.lastErrorCategory, observerLastSeenAt: nowIso() });

    const cfg = getConfig();
    if (cfg.restartEnabled && runtime.restartCount < cfg.maxRestarts && sessionStateNow.eligible) {
      runtime.restartCount += 1;
      const delayMs = Math.min(10000, 1000 * (2 ** Math.max(0, runtime.restartCount - 1)));
      setTimeout(() => {
        // Fire-and-forget restart; guarded by lock inside requestStartForSession.
        requestStartForSession(sessionId, { reason: 'restart', bypassAutoStart: true }).catch(() => {});
      }, delayMs).unref?.();
    }
  });

  // Wait for readiness signal (runner prints {"status":"running"...}) with timeout.
  const ready = await waitForReady(runtime, config.startupTimeoutMs);
  if (ready) {
    if (runtime.state === 'starting') runtime.state = 'ready';
    persistObserverStatus(sessionId, { observerStatus: 'ready', observerLastSeenAt: nowIso() });
    return { started: true, reason, state: runtime.state };
  }

  // No readiness signal in time.
  if (runtime.process && !runtime.stopRequested) {
    runtime.lastErrorCategory = runtime.lastErrorCategory || 'startup_timeout';
    runtime.state = 'degraded'; // process exists but no readiness evidence yet
    persistObserverStatus(sessionId, { observerStatus: 'starting', observerLastError: 'startup_timeout' });
    // Do not kill immediately; it may still connect. Mark degraded and let status show it.
    return { started: true, reason: 'startup_timeout', state: runtime.state };
  }

  return { started: false, reason: runtime.lastErrorCategory || 'not_ready' };
}

async function requestStartForSession(sessionId, { reason = 'join', bypassAutoStart = false } = {}) {
  const config = getConfig();
  if (!bypassAutoStart && !config.autoStartEnabled) {
    return { started: false, reason: 'auto_start_disabled' };
  }

  const existingLock = startLocks.get(sessionId);
  if (existingLock) {
    return existingLock.then(() => ({ started: false, reason: 'start_in_progress' })).catch(() => ({ started: false, reason: 'start_in_progress' }));
  }

  const p = (async () => {
    try {
      return await startObserverProcess(sessionId, { reason });
    } finally {
      startLocks.delete(sessionId);
    }
  })();

  startLocks.set(sessionId, p);
  return p;
}

async function stopObserverForSession(sessionId, { reason = 'stop', timeoutMs } = {}) {
  const runtime = getRuntime(sessionId);
  const config = getConfig();
  const effectiveTimeout = typeof timeoutMs === 'number' ? timeoutMs : config.shutdownTimeoutMs;
  runtime.stopRequested = true;

  const child = runtime.process;
  if (!child || !runtime.pid) {
    runtime.state = 'stopped';
    persistObserverStatus(sessionId, { observerStatus: 'stopped', observerLastSeenAt: nowIso() });
    return { stopped: true, reason: 'not_running' };
  }

  runtime.state = 'stopping';
  persistObserverStatus(sessionId, { observerStatus: 'stopping' });

  try {
    // Graceful signal. Python runner handles SIGINT/SIGTERM and stops service.
    child.kill('SIGTERM');
  } catch (_err) {
    try { child.kill(); } catch (_e) {}
  }

  const exited = await new Promise((resolve) => {
    if (!runtime.process) return resolve(true);
    const timer = setTimeout(() => resolve(false), effectiveTimeout);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve(true);
    });
  });

  if (!exited && runtime.process) {
    try {
      // Windows fallback.
      if (process.platform === 'win32' && runtime.pid) {
        spawn('taskkill', ['/pid', String(runtime.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      } else {
        runtime.process.kill('SIGKILL');
      }
    } catch (_err) {
      try { runtime.process.kill('SIGKILL'); } catch (_e) {}
    }
  }

  runtime.state = 'stopped';
  runtime.process = null;
  runtime.pid = null;
  persistObserverStatus(sessionId, { observerStatus: 'stopped', observerLastSeenAt: nowIso() });
  return { stopped: true, reason };
}

async function shutdownAll({ reason = 'backend_shutdown' } = {}) {
  const ids = Array.from(runtimes.keys());
  const results = [];
  for (const sessionId of ids) {
    try {
      results.push({ sessionId, ...(await stopObserverForSession(sessionId, { reason })) });
    } catch (err) {
      results.push({ sessionId, stopped: false, reason: safeErrorCategory(err) });
    }
  }
  return { stopped: true, results };
}

function reconcileSessionState(sessionId) {
  const session = getSessionById(sessionId);
  const runtime = getRuntime(sessionId);
  const state = getSessionSafeState(session);
  if (!state.exists) return { action: 'none', reason: 'session_not_found' };
  if ((state.reason === 'completed' || state.reason === 'expired') && runtime.process) {
    stopObserverForSession(sessionId, { reason: state.reason }).catch(() => {});
    return { action: 'stopping', reason: state.reason };
  }
  if (state.reason === 'room_identity_unavailable' && runtime.state === 'idle') {
    runtime.state = 'room_identity_unavailable';
  }
  return { action: 'none', reason: state.reason };
}

function getObserverRuntimeStatus(sessionId) {
  const runtime = getRuntime(sessionId);
  const session = getSessionById(sessionId);
  // Backend restart recovery: process handle is gone but persisted status may claim running.
  if (!runtime.process && session && ['starting', 'ready', 'running'].includes(runtime.state) === false) {
    const persisted = String(session.observerStatus || '');
    if (['starting', 'ready', 'running', 'stopping'].includes(persisted)) {
      const state = getSessionSafeState(session);
      if (state.eligible) {
        runtime.state = 'failed';
        runtime.lastErrorCategory = runtime.lastErrorCategory || 'backend_restart_lost_process';
      } else if (state.reason === 'completed' || state.reason === 'expired') {
        runtime.state = 'stopped';
      }
    }
  }
  reconcileSessionState(sessionId);
  return buildStatus(sessionId);
}

let sweepTimer = null;
function startPeriodicReconcile() {
  if (sweepTimer) return;
  sweepTimer = setInterval(() => {
    for (const sessionId of runtimes.keys()) {
      try { reconcileSessionState(sessionId); } catch (_err) {}
    }
  }, DEFAULTS.pollIntervalMs);
  sweepTimer.unref?.();
}

function stopPeriodicReconcile() {
  if (sweepTimer) {
    clearInterval(sweepTimer);
    sweepTimer = null;
  }
}

function getObserverApiBaseUrlForSession(sessionId) {
  const runtime = runtimes.get(sessionId);
  if (runtime && runtime.apiPort) {
    const host = runtime.apiHost || '127.0.0.1';
    return `http://${host}:${runtime.apiPort}`;
  }
  return null;
}

module.exports = {
  getConfig,
  validateConfig,
  getObserverRuntimeStatus,
  getObserverApiBaseUrlForSession,
  requestStartForSession,
  stopObserverForSession,
  shutdownAll,
  startPeriodicReconcile,
  stopPeriodicReconcile,
  _internals: {
    runtimes,
    startLocks,
    buildPythonArgs,
    parseJsonLine,
    redact,
  },
};
