'use strict';

const express = require('express');
const cors = require('cors');
const aiVideoRoutes = require('./routes/aiVideoInterview.routes');
const ctrl = require('./controllers/aiVideoInterviewController');
const livekitLabCtrl = require('./controllers/livekitLabController');

function createApp() {
  const app = express();
  app.use(cors({ origin: true, credentials: true }));
  app.use(express.json({ limit: '2mb' }));

  app.get('/api/health', (_req, res) => res.json({ ok: true, service: 'hirebot-ai-interview-lab-backend' }));

  // Lab helpers
  app.post('/api/lab/sessions', ctrl.createDemoSession);
  app.get('/api/lab/sessions', ctrl.listSessions);

  // Independent LiveKit lab (screen-share testing; no VoiceKit)
  app.post('/api/lab/livekit/sessions', livekitLabCtrl.createSession);
  app.get('/api/lab/livekit/sessions', livekitLabCtrl.listSessions);
  app.post('/api/lab/livekit/sessions/:sessionId/candidate-token', livekitLabCtrl.candidateToken);
  app.get('/api/lab/livekit/sessions/:sessionId/observer-token', livekitLabCtrl.observerToken);
  app.get('/api/lab/livekit/sessions/:sessionId/status', livekitLabCtrl.getSessionStatus);
  app.get('/api/lab/livekit/sessions/:sessionId/screen-context', livekitLabCtrl.getScreenContext);
  app.get('/api/lab/livekit/sessions/:sessionId/screen-latest', livekitLabCtrl.getScreenLatest);
  app.get('/api/lab/livekit/sessions/:sessionId/interview/state', livekitLabCtrl.getInterviewState);
  app.post('/api/lab/livekit/sessions/:sessionId/interview/configure', livekitLabCtrl.configureInterview);
  app.post('/api/lab/livekit/sessions/:sessionId/interview/turn', livekitLabCtrl.interviewTurn);
  app.post('/api/lab/livekit/sessions/:sessionId/interview/reset', livekitLabCtrl.resetInterview);
  app.get('/api/lab/livekit/sessions/:sessionId/interview/context-tool', livekitLabCtrl.getInterviewContextTool);
  app.post('/api/lab/livekit/sessions/:sessionId/interview/context-tool', livekitLabCtrl.getInterviewContextTool);
  app.post('/api/lab/livekit/sessions/:sessionId/end', livekitLabCtrl.endSession);

  // AI video interview (real flow)
  app.use('/api/ai-video-interview', aiVideoRoutes);

  app.use((err, _req, res, _next) => {
    const status = err.statusCode || err.status || 500;
    console.error(err);
    res.status(status).json({ message: err.message || 'Internal Server Error', code: err.code });
  });

  return app;
}

module.exports = { createApp };
