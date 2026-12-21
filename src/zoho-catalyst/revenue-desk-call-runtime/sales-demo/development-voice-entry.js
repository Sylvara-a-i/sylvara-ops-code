'use strict';

const { json } = require('../functions/revenue_desk_call_gateway/lib/http');
const { createDevelopmentVoiceHost } = require('./development-voice-host');
const { voiceSettings, bindVoiceInvocation } = require('./development-voice-settings');
const { callbackHost, callbackReader } = require('./development-invocation');
const { check } = require('./ledger');

// Only the callback sees the original, unparsed request. Never expose
// reconcileTerminal or inspect as HTTP operations.
module.exports = async function callback(req, res) {
  const callbackStarted = performance.now();
  try {
    const source = voiceSettings('demo_voice');
    check(['/admit', '/final-intake', '/server/demo_voice/admit', '/server/demo_voice/final-intake'].includes(req.url));
    const invocation = callbackHost(req, source.origin, source.selector.projectId);
    const settings = bindVoiceInvocation(source, invocation);
    const initialize = callbackReader(req, source.origin, source.selector.projectId, invocation, settings.writer.app);
    const host = createDevelopmentVoiceHost(Object.freeze({ ...settings, initialize }));
    return await host.callback(req, res, callbackStarted);
  } catch {
    if (!res.headersSent && !res.writableEnded) json(res, 409, { accepted: false });
  }
};
