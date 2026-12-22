'use strict';

const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { createDirectOperator } = require('./direct-operator');
const { bindDirectReaders } = require('./direct-readers');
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

async function displayFor(digest, selector, signal) {
  signal.throwIfAborted();
  const source = await privateRole('resolveDisplay', digest)(selector, signal);
  signal.throwIfAborted();
  const qualification = source?.mode === 'qualification';
  exact(source, ['source', 'selected', 'selector', 'keySecret', 'review',
    ...(qualification ? ['mode'] : ['mailFrom', 'qaMailbox']),
    'reader', 'effectAuditor', 'timeoutMs', 'readApproval', 'readConfirmation']);
  check(Object.isFrozen(source));
  const { reader, effectAuditor, ...settings } = source;
  // Refresh and final recheck have independent lifetimes. Keep only the
  // identity pins across them, never the completed resolver's signal.
  const bound = bindDirectReaders({ reader, effectAuditor, projectId: selector.projectId });
  const effects = createAliasEffects({ environment: 'development', table: TABLE,
    auditor: bound.effectAuditor, keySecret: settings.keySecret, timeoutMs: settings.timeoutMs });
  return Object.freeze({ ...settings, reader: bound.reader, effects,
    enabled: true, mode: qualification ? 'qualification' : 'alias', now: Date.now });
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
