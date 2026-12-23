'use strict';

const express = require('express');
const { randomUUID } = require('node:crypto');
const screen = require('../services/screen/analysis');
const controls = require('../services/screen/controls');
const { requireSession } = require('../services/interviewService');

const router = express.Router();
const localOrigins = new Set(['http://localhost:5173', 'http://127.0.0.1:5173']);
const loopback = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

router.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  const token = req.get('authorization')?.match(/^Bearer (.+)$/)?.[1];
  if (req.get('x-screen-lab') === 'local') {
    if (
      process.env.NODE_ENV === 'production' ||
      req.get('authorization') ||
      !loopback.has(req.socket.remoteAddress) ||
      !localOrigins.has(req.get('origin'))
    ) {
      return res.sendStatus(403);
    }
    req.lab = true;
    req.screenId = req.get('x-screen-session') || '';
    if (req.path !== '/events' && !/^lab-[a-f0-9-]{36}$/.test(req.screenId)) return res.sendStatus(403);
  } else {
    if (!token) return res.sendStatus(401);
    const session = requireSession(token);
    if (session.status !== 'in-progress') return res.sendStatus(403);
    req.screenId = session.id;
    req.task = [
      session.jobTitle,
      session.jobSummary,
      ...(session.questionPlan?.questions || []).map((q) => q.text || q),
    ]
      .join(' ')
      .slice(0, 2000);
  }
  next();
});

// Keep this request open for control events. Live interview shares start analysis on connect.
router.post('/events', (req, res) => {
  const id = req.lab ? 'lab-' + randomUUID() : req.screenId;
  controls.connect(
    id,
    {
      lab: !!req.lab,
      practical: !req.lab && req.body?.practical === true,
      demo: !!req.lab && req.body?.demo === true,
      task: req.lab ? String(req.body?.task || '').slice(0, 1000) : req.task,
    },
    res,
  );
});

router.post('/tools/:tool', (req, res) => {
  if (!req.lab) return res.sendStatus(403);
  res.json(controls.call(req.screenId, req.params.tool, req.body, 'lab'));
});

router.use((req, res, next) => {
  const run = screen.current(req.screenId);
  if (!run || run.share !== req.get('x-screen-share'))
    return res.status(409).json({ message: 'Capture expired. Restart sharing.' });
  req.run = run;
  next();
});

router.post('/frames', express.raw({ type: 'image/jpeg', limit: '3mb' }), (req, res) => {
  const seq = Number(req.get('x-sequence'));
  const image = req.body;
  if (
    !Buffer.isBuffer(image) ||
    image.length < 4 ||
    image.readUInt16BE(0) !== 0xffd8 ||
    image.readUInt16BE(image.length - 2) !== 0xffd9 ||
    !Number.isSafeInteger(seq) ||
    seq < 1
  ) {
    return res.sendStatus(400);
  }
  const run = req.run;
  if (screen.current(req.screenId) !== run || seq <= run.seq) return res.sendStatus(409);
  if (run.seq && Date.now() - run.last < 800) return res.sendStatus(429);
  if (run.paused) return res.json({ paused: true, error: run.error });
  screen.enqueue(run, image, seq);
  res.status(202).json({ accepted: true, seq });
});

module.exports = { router };
