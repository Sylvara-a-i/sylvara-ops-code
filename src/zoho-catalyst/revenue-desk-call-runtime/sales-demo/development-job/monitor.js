'use strict';

const { createDevelopmentVoiceHost } = require('../development-voice-host');
const { developmentSdkReady } = require('../catalyst-insert');
const { check } = require('../ledger');
const { createMonitorIdentity } = require('./terminal-identity');

// Private, prestarted, single-visit Job. No caller-supplied call identifier,
// deadline or action. Never submit this Job from an incoming callback.
function createMonitorJob(settings, { ready = developmentSdkReady, version = process.versions.node,
  initialize, insert, confirmVisit, bindInvocation } = {}) {
  if (settings?.enabled !== true || !settings.monitor || !settings.terminal) return undefined;
  const { monitor: binding, now, env } = settings;
  let spent = false;
  return async function watch(job, context) {
    try {
      check(!spent && settings.monitor === binding && settings.now === now && settings.env === env);
      spent = true;
      const supervisor = createMonitorIdentity({ job, context, binding, initialize, env, now, ready, version, confirmVisit });
      const host = createDevelopmentVoiceHost(bindInvocation ? bindInvocation() : settings, { ready, insert, supervisor });
      const result = await host.watchVisit();
      supervisor.verify();
      // A submitted hangup, a missing callback or an empty listing alone
      // leaves physical closure unresolved. Never mark it successful.
      check(result === 'closed');
    } catch {
      return context.closeWithFailure();
    }
    return context.closeWithSuccess();
  };
}

module.exports = { createMonitorJob };
