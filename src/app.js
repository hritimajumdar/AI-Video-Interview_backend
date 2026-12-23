'use strict';

const express = require('express');
const cors = require('cors');
const aiVideoRoutes = require('./routes/aiVideoInterview.routes');
const ctrl = require('./controllers/aiVideoInterviewController');
const logScreen = require('./services/screen/log');
const { randomUUID } = require('node:crypto');

function createApp() {
  const app = express();
  app.use(cors({ origin: true, credentials: true }));
  app.use('/api/ai-video-interview/webhook/:tool', (req, res, next) => {
    const info = { request: randomUUID().slice(0, 8), method: req.method, name: req.params.tool.slice(0, 64) };
    logScreen('-', 'webhook_received', info);
    res.once('finish', () => logScreen(res.locals.screenId || '-', 'webhook_finished', {
      ...info, status: res.statusCode, code: res.locals.webhookError,
      context: res.locals.screenContext, action: res.locals.questionAction, active: res.locals.analysisActive,
    }));
    if (req.method !== 'POST') return res.set('Allow', 'POST').status(405).json({ message: 'Use POST for VoiceKit tools.' });
    next();
  });
  app.use(express.json({ limit: '2mb' }));

  app.get('/api/health', (_req, res) => res.json({ ok: true, service: 'hirebot-ai-interview-lab-backend' }));

  app.use('/api/screen', require('./routes/screen').router);

  // Lab helpers
  app.post('/api/lab/sessions', ctrl.createDemoSession);
  app.get('/api/lab/sessions', ctrl.listSessions);

  // AI video interview (real flow)
  app.use('/api/ai-video-interview', aiVideoRoutes);

  app.use((err, _req, res, _next) => {
    const status = err.statusCode || err.status || 500;
    if (err.type !== 'entity.parse.failed') console.error(err);
    res.status(status).json({ message: err.message || 'Internal Server Error', code: err.code });
  });

  return app;
}

module.exports = { createApp };
