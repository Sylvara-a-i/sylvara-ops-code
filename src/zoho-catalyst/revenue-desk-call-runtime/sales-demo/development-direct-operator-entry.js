'use strict';

const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { createDirectOperator } = require('./direct-operator');
const { createOperatorClient } = require('../direct-voice/operator-link');
const { createAliasEffects } = require('./catalyst-effects');
const { TABLE } = require('./catalyst-effect-records');
const { exact, checkRuntime } = require('./development-job/job-identity');
const { check } = require('./ledger');
const { hash, HEX, ID } = require('./visit-journal');

// Resolve a role only after sign-in, never on a bare bookmark or to
// authorize the other role. A failed display lookup cannot disable Stop.
function privateRole(role, digest) {
  const display = role === 'resolveDisplay';
  const path = display ? 'private-visit-display.js' : 'private-visit-control.js';
  check(hash(readFileSync(join(__dirname, path))) === digest);
  const host = display ? require('./private-visit-display.js') : require('./private-visit-control.js');
  exact(host, [role]);
  check(Object.isFrozen(host) && typeof host[role] === 'function');
  return host[role];
}

function restricted(reader, projectId) {
  exact(reader, ['config', 'credential', 'zcql']);
  const { config, credential, zcql } = reader;
  const { getCurrentUser, getCurrentUserType } = credential;
  check(Object.isFrozen(config) && config.projectId === projectId && config.environment === 'Development'
    && typeof zcql === 'function');
  return function current() {
    exact(reader, ['config', 'credential', 'zcql']);
    check(reader.config === config && reader.credential === credential && reader.zcql === zcql
      && credential.strictScope === true && credential.getCurrentUser === getCurrentUser
      && credential.getCurrentUserType === getCurrentUserType
      && credential.getCurrentUser() === 'user' && credential.getCurrentUserType() === 'user');
  };
}

// Catalyst clients can change scope between awaits. Neither user reader
// may continue a lookup or return its result after either identity changes.
function readOnly(client, current) {
  const { config, credential } = client;
  return Object.freeze({ config, credential, zcql: () => ({
    async executeZCQLQuery(sql) {
      current();
      const query = client.zcql();
      current();
      const result = await query.executeZCQLQuery(sql);
      current();
      return result;
    },
  }) });
}

async function displayFor(digest, selector, signal) {
  signal.throwIfAborted();
  const source = await privateRole('resolveDisplay', digest)(selector, signal);
  signal.throwIfAborted();
  exact(source, ['source', 'selected', 'selector', 'keySecret', 'review', 'mailFrom', 'qaMailbox',
    'reader', 'effectAuditor', 'timeoutMs', 'readApproval', 'readConfirmation']);
  const { effectAuditor, ...settings } = source;
  const { reader, keySecret, timeoutMs } = settings;
  const checkAuditor = restricted(effectAuditor, selector.projectId);
  const checkReader = restricted(reader, selector.projectId);
  // Refresh and final recheck have independent lifetimes. Keep only the
  // identity pins across them, never the completed resolver's signal.
  function current() {
    checkReader();
    checkAuditor();
  }
  current();
  check(Object.isFrozen(source) && reader.credential !== effectAuditor.credential);
  const effects = createAliasEffects({ environment: 'development', table: TABLE,
    auditor: readOnly(effectAuditor, current), keySecret, timeoutMs });
  return Object.freeze({ ...settings, reader: readOnly(reader, current), effects,
    enabled: true, mode: 'alias', now: Date.now });
}

function assemble(config) {
  exact(config, ['operator', 'displaySha256', 'controlSha256']);
  const { operator, displaySha256, controlSha256 } = config;
  exact(operator, ['target', 'origin', 'operatorDigest', 'operatorSubjectDigest', 'projectId']);
  const { projectId, ...settings } = operator;
  const pins = [operator.operatorDigest, operator.operatorSubjectDigest, displaySha256, controlSha256];
  check(operator.target === 'demo_direct_operator' && typeof projectId === 'string' && ID.test(projectId)
    && new Set(pins).size === pins.length && pins.every(p => typeof p === 'string' && HEX.test(p)));
  // Only the project is shared with the historic job binding. This build
  // has no historical request ID, Job permission, Lead or inbox capability.
  const binding = Object.freeze({ ...settings, job: Object.freeze({ projectId }) });
  const visitOwner = createOperatorClient({ enabled: true, now: Date.now, timeoutMs: 3500,
    resolve: (selector, signal) => privateRole('resolveControl', controlSha256)(selector, signal) });
  return createDirectOperator(Object.freeze({ enabled: true, binding, env: process.env, now: Date.now,
    resolveDirect: (selector, signal) => displayFor(displaySha256, selector, signal) }),
  undefined, { visitOwner, manualReview: true });
}

module.exports = async function directOperator(req, res) {
  try {
    check(process.env.SYLVARA_DIRECT_OPERATOR === 'enabled'
      && process.env.X_ZOHO_CATALYST_ENVIRONMENT === 'Development');
    checkRuntime(process.versions.node);
    const handle = assemble(require('./direct-operator-binding.json'));
    return await handle(req, res);
  } catch {
    res.setHeader('Cache-Control', 'no-store');
    res.statusCode = 503;
    return res.end('Operator unavailable.');
  }
};
