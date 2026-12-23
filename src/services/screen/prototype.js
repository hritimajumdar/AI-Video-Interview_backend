'use strict';

exports.enabled = () =>
  process.env.NODE_ENV !== 'production' && process.env.VOICEKIT_SCREEN_PROTOTYPE === 'true';
