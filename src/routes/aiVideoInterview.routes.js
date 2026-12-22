'use strict';

const express = require('express');
const multer = require('multer');
const os = require('os');
const ctrl = require('../controllers/aiVideoInterviewController');

const router = express.Router();
const videoUpload = multer({ dest: os.tmpdir(), limits: { fileSize: 1024 * 1024 * 1024 } });

router.get('/session/:token', ctrl.session);
router.post('/join/:token', ctrl.join);
router.post('/join-meet/:token', ctrl.joinMeet);
router.post('/complete/:token', videoUpload.single('video'), ctrl.complete);
router.post('/upload/init/:token', express.json(), ctrl.initUpload);
router.put('/upload/chunk/:token/:uploadId/:index', express.raw({ type: 'application/octet-stream', limit: 3 * 1024 * 1024 }), ctrl.putChunk);
router.get('/upload/status/:token/:uploadId', ctrl.uploadStatus);
router.post('/upload/finalize/:token/:uploadId', express.json(), ctrl.finalizeUpload);
router.delete('/upload/:token/:uploadId', ctrl.abortUpload);
router.get('/media/:token', ctrl.media);
router.post('/transcript/:token', express.json(), ctrl.postTranscript);

// VoiceKit custom tool webhook (server-to-server, secret protected).
router.post('/webhook/voicekit-guidance', express.json(), ctrl.voicekitGuidanceWebhook);
router.post('/webhook/voicekit-guidance/:sessionId', express.json(), ctrl.voicekitGuidanceWebhook);

// Screen-intelligence observer integration (lab-only, observer-secret protected)
router.get('/observer-token/:token', ctrl.observerToken);
router.get('/screen-context/:token', ctrl.getScreenContext);

// Main interview observer contract (server-to-server, observer-secret protected).
// Session-id based endpoints for the Python observer runner.
router.get('/observer/session/:sessionId/token', ctrl.observerTokenBySession);
router.get('/observer/session/:sessionId/status', ctrl.observerSessionStatus);
router.get('/observer/session/:sessionId/screen-context', ctrl.getScreenContextBySession);
router.post('/observer/session/:sessionId/stop', ctrl.stopObserverBySession);

module.exports = router;
