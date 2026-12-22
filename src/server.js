'use strict';

require('dotenv').config();
const { createApp } = require('./app');
const { createSession, listSessions } = require('./services/interviewService');
const observerOrchestration = require('./services/observerOrchestrationService');

const port = Number(process.env.PORT || 4010);
const app = createApp();

const server = app.listen(port, () => {
  console.log(`[ai-interview-lab-backend] listening on http://localhost:${port}`);
  console.log(`[ai-interview-lab-backend] health: http://localhost:${port}/api/health`);
  observerOrchestration.startPeriodicReconcile();
  const sessions = listSessions();
  if (sessions.length === 0) {
    const { token } = createSession({
      candidateName: 'Demo Candidate',
      jobTitle: 'Backend Engineer',
      companyName: process.env.COMPANY_NAME || 'HireBot Lab',
      mustSkills: ['Node.js', 'APIs'],
      goodSkills: ['MongoDB'],
      questions: [
        'Tell me about yourself and your backend experience.',
        'How do you design a reliable API for a new feature?',
        'Describe a production bug you debugged and how you fixed it.',
        'How do you handle validation and security for external inputs?',
      ],
    });
    const base = (process.env.FRONTEND_BASE_URL || 'http://localhost:5173').replace(/\/$/, '');
    console.log(`[ai-interview-lab-backend] demo interview link: ${base}/ai-video-interview/${token}`);
  } else {
    const s = sessions[0];
    const base = (process.env.FRONTEND_BASE_URL || 'http://localhost:5173').replace(/\/$/, '');
    console.log(`[ai-interview-lab-backend] existing session link: ${base}/ai-video-interview/${s.rawTokenForLab}`);
  }
});

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[ai-interview-lab-backend] shutdown requested (${signal})`);
  observerOrchestration.stopPeriodicReconcile();
  try {
    await observerOrchestration.shutdownAll({ reason: `backend_shutdown_${String(signal).toLowerCase()}` });
  } catch (err) {
    console.error('[observer-orchestration] shutdown cleanup failed:', err && err.code ? err.code : 'error');
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 10000).unref?.();
}

process.on('SIGINT', () => { shutdown('SIGINT'); });
process.on('SIGTERM', () => { shutdown('SIGTERM'); });
