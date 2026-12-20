'use strict';

const { createDevelopmentVoiceHost } = require('../development-voice-host');
const { developmentSdkReady } = require('../catalyst-insert');
const { check } = require('../ledger');
const { createTerminalIdentity } = require('./terminal-identity');

// Private library only. The reviewed host supplies the visit configuration.
// Neither parameters nor an HTTP caller can supply a call, route or recipient.
function createTerminalJob(settings, { ready = developmentSdkReady, version = process.versions.node,
  initialize, insert, confirmVisit, bindInvocation } = {}) {
  if (settings?.enabled !== true || !settings.terminal) return undefined;
  const { terminal: binding, now, env } = settings;
  let spent = false;
  return async function settle(job, context) {
    try {
      check(!spent && settings.terminal === binding && settings.now === now && settings.env === env);
      spent = true;
      const worker = createTerminalIdentity({ job, context, binding, initialize, env, now, ready, version, confirmVisit });
      const host = createDevelopmentVoiceHost(bindInvocation ? bindInvocation() : settings, { ready, insert, worker });
      const outcome = await host.settleVisit();
      worker.verify();
      check(['created', 'replay', 'private_settlement'].includes(outcome));
    } catch {
      // A timeout or missing confirmation remains a private reconciliation
      // case. No provider error or customer field belongs in the Job log.
      return context.closeWithFailure();
    }
    return context.closeWithSuccess();
  };
}

module.exports = { createTerminalJob };
