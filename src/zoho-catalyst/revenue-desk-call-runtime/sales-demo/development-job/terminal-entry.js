'use strict';

const { voiceJob } = require('../development-voice-settings');
const { createTerminalJob } = require('./terminal');

module.exports = voiceJob('demo_terminal_check', createTerminalJob);
