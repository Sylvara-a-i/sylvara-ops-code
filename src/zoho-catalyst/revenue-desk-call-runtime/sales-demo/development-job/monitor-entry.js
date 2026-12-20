'use strict';

const { voiceJob } = require('../development-voice-settings');
const { createMonitorJob } = require('./monitor');

module.exports = voiceJob('demo_call_watch', createMonitorJob);
