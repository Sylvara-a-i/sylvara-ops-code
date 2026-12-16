'use strict';

const { check } = require('./ledger');
const { createArrival } = require('./alias-arrival');
const { createDevelopmentAliasReceiver } = require('./development-receipt-reader');

// Separate Advanced I/O mount. Registration is deliberately excluded.
// The host supplies an independently enrolled key, never a request header.
function createAliasWebhook({ settings, signingKey, initialize } = {}) {
  if (settings?.enabled !== true) return undefined;
  const { env, binding, timeoutMs } = settings;
  const { origin, job: { projectId } } = binding;
  check(typeof initialize === 'function');
  const receive = createDevelopmentAliasReceiver(settings, signingKey);
  return createArrival({ origin, projectId, env, timeoutMs, open(req, signal) {
    check(settings.enabled === true && settings.env === env && settings.binding === binding
      && binding.origin === origin && binding.job.projectId === projectId);
    return (raw, headers) => {
      const { config } = initialize(req);
      check(config.projectId === projectId && config.environment.toLowerCase() === 'development');
      return receive(raw, headers, signal);
    };
  } });
}

module.exports = { createAliasWebhook };
