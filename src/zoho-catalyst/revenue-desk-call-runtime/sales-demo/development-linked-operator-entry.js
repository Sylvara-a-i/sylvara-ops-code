'use strict';

const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { assistedApprovalId, createDevelopmentLinkedOperator } = require('./development-linked-operator');
const { createAliasEffects } = require('./catalyst-effects');
const { TABLE } = require('./catalyst-effect-records');
const { exact } = require('./evidence');
const { check } = require('./ledger');
const { hash, HEX } = require('./visit-journal');

// Only the reviewed private assembly supplies this file. It receives
// neither the HTTP request nor an administrator client. Stop and unlinked
// visits need no account lookup, even if the receipt host is unavailable.
function privateHost(digest) {
  const bytes = readFileSync(join(__dirname, 'private-display-host.js'));
  check(hash(bytes) === digest);
  const host = require('./private-display-host.js');
  exact(host, ['resolveReader']);
  check(Object.isFrozen(host) && typeof host.resolveReader === 'function');
  return host;
}

// Check separation against deployment pins on both paths. A display read must
// work after the CRM review expires, without resolving another Lead or key.
async function resolve(binding, digest, req, selector, signal, saved) {
  const source = await privateHost(digest).resolveReader(selector, signal);
  signal.throwIfAborted();
  exact(source, ['enabled', 'timeoutMs', 'keySecret', 'eventSecret', 'plans', 'readConfirmation',
    'mail', 'telnyx', 'effectAuditor']);
  const { effectAuditor, telnyx, ...reader } = source;
  if (saved) check(hash(reader.keySecret) === saved.receiptKeySha256 && hash(reader.eventSecret) === saved.eventKeySha256);
  const { readback, tablet } = telnyx;
  const { grant } = readback;
  exact(grant, ['connectionId', 'expiresAt', 'grantDigest']);
  check(Object.isFrozen(source) && Object.isFrozen(telnyx) && Object.isFrozen(readback)
    && Object.isFrozen(grant) && reader.enabled === true && reader.mail?.aliasOnly === true
    && !Object.hasOwn(telnyx, 'effects') && effectAuditor !== tablet.auditor
    && Array.isArray(reader.plans) && reader.plans.length === 1);
  // A private query facade may omit SDK credentials. Where present, require
  // separate strict-user clients. Read-only grants still need external review.
  const credentials = [effectAuditor.credential, tablet.auditor.credential].filter(value => value !== undefined);
  check(new Set(credentials).size === credentials.length && credentials.every(credential =>
    credential?.strictScope === true && credential.getCurrentUser() === 'user'
    && credential.getCurrentUserType() === 'user'));
  const effects = createAliasEffects({ environment: 'development', table: TABLE,
    auditor: effectAuditor, keySecret: reader.keySecret, timeoutMs: reader.timeoutMs });
  // The SDK's managed connection is used only by the existing restricted
  // inventory reader. Neither independent storage reader may reuse it.
  const app = require('zcatalyst-sdk-node').initialize(req, { scope: 'admin' });
  check(app !== effectAuditor && app !== tablet.auditor
    && app.credential && !credentials.includes(app.credential));
  Object.freeze(app.config);
  return { ...reader, env: process.env, now: Date.now, binding, telnyx: { ...telnyx, effects,
    readback: Object.freeze({ ...readback, grant: Object.freeze({ ...grant, app }) }) } };
}

function form1Bridge(launch, digest) {
  check(launch.form1.approvalId === assistedApprovalId(launch, digest)
    && hash(readFileSync(join(__dirname, 'private-form1-host.js'))) === digest);
  // This module receives no browser request, SDK client or CRM writer.
  // The independent worker alone may issue or recover a session.
  const bridge = require('./private-form1-host.js');
  const fields = ['enabled', 'accessPage', 'readApproval', 'issueOrResume', 'verifyIssued'];
  exact(bridge, fields);
  check(Object.isFrozen(bridge) && Reflect.ownKeys(bridge).length === fields.length
    && fields.every(name => Object.hasOwn(Object.getOwnPropertyDescriptor(bridge, name), 'value')));
  return bridge;
}

async function resolveSaved(binding, saved, req, scope, signal, predecessor) {
  const assisted = Object.hasOwn(saved, 'form1HostSha256');
  // A saved-only build never consults the Lead host on Request. A continuation
  // must resolve the prior selection, not a new Lead on the active revision.
  check(scope.revision === predecessor ? ['lead-review', 'lead-prepare', 'start'].includes(scope.action)
    : assisted && ['request', 'lead-continue'].includes(scope.action));
  signal.throwIfAborted();
  check(hash(readFileSync(join(__dirname, 'private-lead-host.js'))) === saved.hostSha256);
  const host = require('./private-lead-host.js');
  exact(host, ['resolveSelection']);
  check(Object.isFrozen(host) && typeof host.resolveSelection === 'function');
  const source = await host.resolveSelection(scope, signal, predecessor);
  signal.throwIfAborted();
  const names = ['enabled', 'review', 'authorize', 'read', 'audit', 'auditor', 'keySecret',
    'claimKey', 'selectionKey', 'timeoutMs'];
  exact(source, names);
  check(Object.isFrozen(source) && Reflect.ownKeys(source).length === names.length
    && names.every(name => Object.hasOwn(Object.getOwnPropertyDescriptor(source, name), 'value')));
  const { review, authorize, read, audit, auditor, keySecret, claimKey, selectionKey, timeoutMs } = source;
  const { launch } = review;
  const secrets = [keySecret, claimKey, selectionKey];
  check(source.enabled === true && Object.hasOwn(launch, 'form1') === assisted
    && secrets.every(key => typeof key === 'string' && key.length >= 32)
    && new Set([...secrets.map(hash), saved.receiptKeySha256, saved.eventKeySha256]).size === 5);
  const writer = require('zcatalyst-sdk-node').initialize(req, { scope: 'admin' });
  Object.freeze(writer.config);
  const { projectId } = scope;
  check(writer.config.projectId === projectId && writer.config.environment.toLowerCase() === 'development'
    && writer.credential.strictScope === true && writer.credential.getCurrentUser() === 'admin'
    && writer !== auditor && writer.credential !== auditor.credential);
  const common = { enabled: true, env: process.env };
  const { createSavedLeadSelection } = require('./lead-selection');
  const selection = createSavedLeadSelection({ ...common, now: Date.now, review, authorize, auditor,
    claimKey, selectionKey, timeoutMs });
  const claims = Object.freeze({ ...common, projectId, writer, auditor, keySecret: claimKey, timeoutMs });
  const lead = Object.freeze({ ...common, now: Date.now, binding, launch, keySecret, authorize, read, audit, claims,
    ...(assisted ? { form1: form1Bridge(launch, saved.form1HostSha256) } : {}) });
  return selection.resolver(lead)(scope, signal, predecessor);
}

module.exports = async function linkedOperator(req, res) {
  try {
    const config = require('./linked-operator-binding.json');
    const { operator, hostSha256 } = config;
    const enabled = Object.hasOwn(config, 'savedLead');
    exact(config, ['operator', 'hostSha256', ...(enabled ? ['savedLead'] : [])]);
    const saved = enabled && Object.freeze({ ...config.savedLead });
    check(typeof hostSha256 === 'string' && HEX.test(hostSha256) && (!saved || !Object.values(saved).includes(hostSha256)));
    const binding = Object.freeze({ ...operator, job: Object.freeze({ ...operator.job }) });
    const handler = createDevelopmentLinkedOperator({ enabled: true, binding, env: process.env, now: Date.now,
      ...(enabled ? { savedLead: saved,
        resolve: (scope, signal, previous) => resolveSaved(binding, saved, req, scope, signal, previous) } : {}),
      resolveReader: (selector, signal) => resolve(binding, hostSha256, req, selector, signal, saved) });
    return await handler(req, res);
  } catch {
    res.setHeader('Cache-Control', 'no-store');
    res.statusCode = 503;
    return res.end('Operator unavailable.');
  }
};
