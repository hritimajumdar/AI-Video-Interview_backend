'use strict';

const express = require('express');
const cors = require('cors');
const aiVideoRoutes = require('./routes/aiVideoInterview.routes');
const ctrl = require('./controllers/aiVideoInterviewController');

function createApp() {
  const app = express();
  app.use(cors({ origin: true, credentials: true }));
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
    console.error(err);
    res.status(status).json({ message: err.message || 'Internal Server Error', code: err.code });
  });

  return app;
}

module.exports = { createApp };
