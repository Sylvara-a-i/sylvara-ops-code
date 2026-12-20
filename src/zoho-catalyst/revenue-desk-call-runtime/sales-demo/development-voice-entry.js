'use strict';

const { json } = require('../functions/revenue_desk_call_gateway/lib/http');
const { createDevelopmentVoiceHost } = require('./development-voice-host');
const { voiceSettings } = require('./development-voice-settings');

// Only the callback sees the original, unparsed request. Never expose
// reconcileTerminal or inspect as HTTP operations.
module.exports = async function callback(req, res) {
  try {
    const host = createDevelopmentVoiceHost(voiceSettings('demo_voice'));
    return await host.callback(req, res);
  } catch {
    if (!res.headersSent && !res.writableEnded) json(res, 409, { accepted: false });
  }
};
