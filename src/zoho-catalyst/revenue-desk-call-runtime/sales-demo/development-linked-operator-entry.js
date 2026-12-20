'use strict';

const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { createDevelopmentLinkedOperator } = require('./development-linked-operator');
const { createAliasEffects } = require('./catalyst-effects');
const { TABLE } = require('./catalyst-effect-records');
const { exact } = require('./evidence');
const { check } = require('./ledger');

// Only the reviewed private assembly supplies this file. It receives
// neither the HTTP request nor an administrator client. Stop and unlinked
// visits need no account lookup, even if the receipt host is unavailable.
function privateHost(digest) {
  const bytes = readFileSync(join(__dirname, 'private-display-host.js'));
  check(createHash('sha256').update(bytes).digest('hex') === digest);
  const host = require('./private-display-host.js');
  exact(host, ['resolveReader']);
  check(Object.isFrozen(host) && typeof host.resolveReader === 'function');
  return host;
}

async function resolve(binding, digest, req, selector, signal) {
  const source = await privateHost(digest).resolveReader(selector, signal);
  signal.throwIfAborted();
  exact(source, ['enabled', 'timeoutMs', 'keySecret', 'eventSecret', 'plans', 'readConfirmation',
    'mail', 'telnyx', 'effectAuditor']);
  const { effectAuditor, telnyx, ...reader } = source;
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

module.exports = async function linkedOperator(req, res) {
  try {
    const { operator, hostSha256 } = require('./linked-operator-binding.json');
    const binding = Object.freeze({ ...operator, job: Object.freeze({ ...operator.job }) });
    const handler = createDevelopmentLinkedOperator({ enabled: true, binding, env: process.env, now: Date.now,
      resolveReader: (selector, signal) => resolve(binding, hostSha256, req, selector, signal) });
    return await handler(req, res);
  } catch {
    res.setHeader('Cache-Control', 'no-store');
    res.statusCode = 503;
    return res.end('Operator unavailable.');
  }
};
