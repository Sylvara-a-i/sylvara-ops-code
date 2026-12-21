'use strict';

const { types } = require('node:util');
const { invariant } = require('./errors');

function check(ok) {
  invariant(ok, 'TELNYX_EVIDENCE_HELD', 'Office connection unavailable.', { httpStatus: 409 });
}

function fields(record, names) {
  check(record && !types.isProxy(record) && Object.getPrototypeOf(record) === Object.prototype
    && Reflect.ownKeys(record).length === names.length && names.every(name =>
      Object.getOwnPropertyDescriptor(record, name)?.value !== undefined));
}

// The host verifies the actual grant separately. A header alone cannot
// distinguish a Mail reader from a sender or prove the mailbox binding.
function credentials(result) {
  fields(result, ['headers', 'parameters']);
  fields(result.parameters, []);
  check(result.headers && !types.isProxy(result.headers));
  const [name] = Reflect.ownKeys(result.headers);
  fields(result.headers, [name]);
  const value = result.headers[name];
  check(typeof name === 'string' && name.toLowerCase() === 'authorization'
    && typeof value === 'string' && /^Zoho-oauthtoken [A-Za-z0-9._-]{16,4096}$/.test(value));
  return value;
}

function pinDevelopmentApp(app, projectId) {
  const { config, credential, connections } = app;
  check(typeof config?.environment === 'string' && typeof credential?.getCurrentUser === 'function');
  const principal = credential.getCurrentUser;
  return () => {
    check(process.env.X_ZOHO_CATALYST_ENVIRONMENT === 'Development'
      && (!process.env.X_ZOHO_CATALYST_CONSOLE_URL || process.env.X_ZOHO_CATALYST_CONSOLE_URL === 'https://api.catalyst.zoho.com')
      && (!process.env.ZC_LOG_LVL || process.env.ZC_LOG_LVL === 'NONE')
      && process.env.ZC_SECURE?.toLowerCase() !== 'override' && !process.env.DEBUG && !process.env.NODE_DEBUG
      && process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '0' && process.env.X_ZOHO_CATALYST_IS_LOCAL !== 'true'
      && app.config === config && Object.isFrozen(config) && config.environment.toLowerCase() === 'development'
      && config.projectId === projectId && typeof connections === 'function' && app.connections === connections
      && app.credential === credential && credential.strictScope === true && credential.getCurrentUser === principal
      && principal.call(credential) === 'admin');
  };
}

module.exports = { fields, credentials, pinDevelopmentApp };
