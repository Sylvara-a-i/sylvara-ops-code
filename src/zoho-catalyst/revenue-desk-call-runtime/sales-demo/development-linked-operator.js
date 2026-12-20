'use strict';

const { developmentSdkReady } = require('./catalyst-insert');
const { handle } = require('./development-operator');
const { createDevelopmentReceiptReader } = require('./development-receipt-reader');
const { createSavedLeadVisit } = require('./lead-saved-visit');
const { exact } = require('./evidence');
const { check } = require('./ledger');

const sdk = Object.freeze({
  ready: developmentSdkReady,
  initialize: (input, options) => require('zcatalyst-sdk-node').initialize(input, options),
});

// The private host supplies a reader once. Neither a request nor a visit can
// select a provider, approval, sender or recipient. The existing operator
// retains authenticated Start and Stop and owns the linked lookup deadline.
function createDevelopmentLinkedOperator(reader, transport = sdk) {
  if (reader?.enabled !== true) return undefined;
  exact(transport, ['ready', 'initialize']);
  check(reader.mail?.aliasOnly === true);
  // The receipt factory verifies the branded writer-free alias store. No
  // listener, inbox credentials or office actions belong to the operator.
  const readResult = createDevelopmentReceiptReader(reader);
  check(typeof readResult === 'function');
  return operator(reader, transport, { readResult });
}

function claimTransport(transport) {
  const custom = ['insertClaim', 'insertVisit'].filter(name => Object.hasOwn(transport, name));
  exact(transport, ['ready', 'initialize', ...custom]);
  check(custom.every(name => typeof transport[name] === 'function'));
  return { ready: transport.ready, insert: transport.insertClaim };
}

// A saved CRM review can run without a telephone or a mailbox. If a private
// result reader is also supplied it must belong to this very same operator.
function createDevelopmentSavedLeadOperator(lead, transport = sdk, reader) {
  if (lead?.enabled !== true) return undefined;
  const leadVisit = createSavedLeadVisit(lead, claimTransport(transport));
  let readResult;
  if (reader !== undefined) {
    check(reader?.enabled === true && reader.mail?.aliasOnly === true && reader.env === lead.env
      && reader.now === lead.now && reader.binding.origin === lead.binding.origin
      && reader.binding.job.projectId === lead.binding.job.projectId
      && reader.binding.operatorDigest === lead.binding.operatorDigest
      && ![lead.keySecret, lead.claims.keySecret].some(key => [reader.keySecret, reader.eventSecret].includes(key)));
    readResult = createDevelopmentReceiptReader(reader);
    check(typeof readResult === 'function');
  }
  return operator(lead, transport, { leadVisit, readResult, insertVisit: transport.insertVisit });
}

// Resolve only after the operator has authenticated this request. Keep the
// capability local to this invocation, even when the host serves two tablets.
function createDevelopmentResolvedOperator(host, transport = sdk) {
  if (host?.enabled !== true) return undefined;
  const names = ['enabled', 'env', 'binding', 'now', 'resolve'];
  exact(host, names);
  const { env, binding, now, resolve } = host;
  const { origin, operatorDigest, job: { projectId } } = binding;
  check(typeof now === 'function' && typeof resolve === 'function');
  const claims = claimTransport(transport);
  function current() {
    exact(host, names);
    check(host.enabled === true && host.env === env && host.now === now && host.resolve === resolve
      && host.binding === binding && binding.origin === origin && binding.job.projectId === projectId
      && binding.operatorDigest === operatorDigest && env.X_ZOHO_CATALYST_ENVIRONMENT === 'Development'
      && env.ZC_SECURE?.toLowerCase() !== 'override');
  }
  async function resolveLead(scope, signal, predecessor) {
    current();
    const lead = await resolve(scope, signal);
    check(!signal.aborted && lead?.enabled === true);
    function assertCurrent() {
      current();
      const at = now();
      check(lead.enabled === true && lead.env === env && lead.now === now && lead.binding.origin === origin
        && lead.binding.job.projectId === projectId && lead.binding.operatorDigest === operatorDigest
        && lead.launch.projectId === scope.projectId && lead.launch.operator === scope.operator
        && lead.launch.browser === scope.browser && lead.launch.predecessor === predecessor
        && Number.isSafeInteger(at) && at >= lead.launch.issuedAt && at < lead.launch.expiresAt);
    }
    assertCurrent();
    return { visit: createSavedLeadVisit(lead, claims), assertCurrent };
  }
  return operator(host, transport, { resolveLead, insertVisit: transport.insertVisit });
}

function operator(host, { ready, initialize }, capabilities) {
  check(typeof ready === 'function' && typeof initialize === 'function');
  const { env, now } = host;
  const binding = Object.freeze({ ...host.binding, job: Object.freeze({ ...host.binding.job }) });
  return async function linkedOperator(req, res) {
    try {
      check(host.enabled === true && ready() === true);
      return await handle(req, res, { initialize, env, binding, now, ...capabilities });
    } catch {
      res.setHeader('Cache-Control', 'no-store');
      res.statusCode = 503;
      return res.end('Operator unavailable.');
    }
  };
}

module.exports = { createDevelopmentLinkedOperator, createDevelopmentSavedLeadOperator,
  createDevelopmentResolvedOperator };
