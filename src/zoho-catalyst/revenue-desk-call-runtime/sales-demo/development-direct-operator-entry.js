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

// Keep the practice reader, CRM writes and assisted enrollment out of this
// package. Request, Clean display and Stop never open the Lead host.
async function savedFor(binding, saved, req, scope, signal, predecessor) {
  check(scope.revision === predecessor && ['pair', 'lead-review', 'lead-prepare', 'start'].includes(scope.action)
    && process.env.SYLVARA_DIRECT_SAVED_LEAD === 'enabled');
  signal.throwIfAborted();
  check(hash(readFileSync(join(__dirname, 'private-lead-host.js'))) === saved.hostSha256);
  const role = require('./private-lead-host.js');
  exact(role, ['resolveSelection']);
  check(Object.isFrozen(role) && typeof role.resolveSelection === 'function');
  const source = await role.resolveSelection(scope, signal, predecessor);
  signal.throwIfAborted();
  check(process.env.SYLVARA_DIRECT_SAVED_LEAD === 'enabled');
  const { resolveSavedLead, pairDirectTablet } = require('./lead-selection');
  const action = scope.action === 'pair' ? pairDirectTablet : resolveSavedLead;
  return action({ binding, saved, scope, source, signal, predecessor, env: process.env, now: Date.now,
    openWriter: () => require('zcatalyst-sdk-node').initialize(req, { scope: 'admin' }) });
}

function assemble(config, req) {
  const enabled = Object.hasOwn(config, 'savedLead');
  exact(config, ['operator', 'displaySha256', 'controlSha256', ...(enabled ? ['savedLead'] : [])]);
  const { operator, displaySha256, controlSha256 } = config;
  exact(operator, ['target', 'origin', 'operatorDigest', 'operatorSubjectDigest', 'projectId']);
  const { projectId, ...settings } = operator;
  const pins = [operator.operatorDigest, operator.operatorSubjectDigest, displaySha256, controlSha256];
  const saved = enabled && config.savedLead;
  if (enabled) {
    exact(saved, ['hostSha256', 'receiptKeySha256', 'selectionKeySha256']);
    pins.push(saved.hostSha256, saved.receiptKeySha256, saved.selectionKeySha256);
  }
  check(operator.target === 'demo_direct_operator' && typeof projectId === 'string' && ID.test(projectId)
    && new Set(pins).size === pins.length && pins.every(p => typeof p === 'string' && HEX.test(p)));
  // Only the project is shared with the historic job binding. This build
  // has no historical request ID, Job permission or inbox capability.
  const binding = Object.freeze({ ...settings, job: Object.freeze({ projectId }) });
  const visitOwner = createOperatorClient({ enabled: true, now: Date.now, timeoutMs: 3500,
    resolve: (selector, signal) => privateRole('resolveControl', controlSha256)(selector, signal) });
  const savedLead = enabled && Object.freeze({ ...saved });
  return createDirectOperator(Object.freeze({ enabled: true, binding, env: process.env, now: Date.now,
    ...(enabled ? { savedLead, resolve: (scope, signal, predecessor) =>
      savedFor(binding, savedLead, req, scope, signal, predecessor) } : {}),
    resolveDirect: (selector, signal) => displayFor(displaySha256, selector, signal) }),
  undefined, { visitOwner, manualReview: true });
}

module.exports = async function directOperator(req, res) {
  try {
    check(process.env.SYLVARA_DIRECT_OPERATOR === 'enabled'
      && process.env.X_ZOHO_CATALYST_ENVIRONMENT === 'Development');
    checkRuntime(process.versions.node);
    const handle = assemble(require('./direct-operator-binding.json'), req);
    return await handle(req, res);
  } catch {
    res.setHeader('Cache-Control', 'no-store');
    res.statusCode = 503;
    return res.end('Operator unavailable.');
  }
};
