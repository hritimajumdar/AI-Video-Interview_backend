'use strict';

const { appendFile } = require('node:fs');
const path = require('node:path');
const trace = path.join(__dirname, '../../../data/voicekit-webhooks.log');

module.exports = function logScreen(id, event, fields) {
  const record = {
    time: new Date().toISOString(),
    session: id.slice(-8),
    event,
    ...fields,
  };
  console.log(JSON.stringify(record).replace(/[\u0085\u2028\u2029]/g, ' '));
  if (!process.env.NODE_TEST_CONTEXT && process.env.VOICEKIT_SCREEN_PROTOTYPE === 'true' &&
      ['webhook_received', 'webhook_finished', 'voicekit_join', 'screen_connected', 'screen_disconnected',
        'question_generated', 'question_delivered', 'analysis_failed', 'screen_view', 'screen_context_returned', 'frame_analyzed'].includes(event)) {
    delete record.question;
    appendFile(trace, JSON.stringify(record) + '\n', err => {
      if (err) console.warn('Could not save webhook trace', err.code);
    });
  }
};
