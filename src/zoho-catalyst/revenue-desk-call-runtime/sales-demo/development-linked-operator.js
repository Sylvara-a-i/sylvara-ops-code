'use strict';

const { isDeepStrictEqual } = require('node:util');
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
  if (Object.hasOwn(reader, 'resolveReader')) {
    exact(reader, ['enabled', 'binding', 'env', 'now', 'resolveReader']);
    const { resolveReader } = reader;
    const custom = Object.hasOwn(transport, 'insertVisit');
    exact(transport, ['ready', 'initialize', ...(custom ? ['insertVisit'] : [])]);
    check(typeof resolveReader === 'function' && typeof reader.now === 'function'
      && (!custom || typeof transport.insertVisit === 'function'));
    const { ready, insertVisit } = transport;
    // Resolve only for an authenticated, assigned visit. An expired reader
    // must never disable Stop or turn a failed lookup into a practice visit.
    return operator(reader, transport, () => {
      let selected;
      async function readResult(scope, link, signal, checkInbox) {
        signal.throwIfAborted();
        check(!checkInbox && !selected && reader.resolveReader === resolveReader);
        const { projectId, operator, revision } = scope;
        const selector = Object.freeze({ projectId, operator, revision, visitKey: link.visitKey });
        const target = await resolveReader(selector, signal);
        signal.throwIfAborted();
        const readback = target?.telnyx?.readback;
        check(reader.resolveReader === resolveReader && readback?.grant
          && isDeepStrictEqual(readback.selector, selector));
        selected = bindDisplay(reader, target, ready).readResult;
        return selected(scope, link, signal, false);
      }
      readResult.requireCurrent = () => {
        check(reader.resolveReader === resolveReader);
        selected.requireCurrent();
      };
      return { readResult, insertVisit };
    });
  }
  exact(transport, ['ready', 'initialize']);
  check(reader.mail?.aliasOnly === true);
  // The receipt factory verifies the branded writer-free alias store. No
  // listener, inbox credentials or office actions belong to the operator.
  const readResult = createDevelopmentReceiptReader(reader, transport.ready);
  check(typeof readResult === 'function');
  return operator(reader, transport, { readResult });
}

function claimTransport(transport) {
  const custom = ['insertClaim', 'insertVisit'].filter(name => Object.hasOwn(transport, name));
  exact(transport, ['ready', 'initialize', ...custom]);
  check(custom.every(name => typeof transport[name] === 'function'));
  return { ready: transport.ready, insert: transport.insertClaim };
}

// The host owns the alias-only reader. Lead resolution must never choose
// the telephone account, mailbox or the signing keys used for receipts.
function bindDisplay(host, reader, ready) {
  if (reader === undefined) return {};
  const { keySecret, eventSecret } = reader;
  function current() {
    check(host.enabled === true && reader.enabled === true && reader.mail?.aliasOnly === true && reader.env === host.env
      && reader.now === host.now && reader.binding.origin === host.binding.origin
      && reader.binding.job.projectId === host.binding.job.projectId
      && reader.binding.operatorDigest === host.binding.operatorDigest
      && reader.keySecret === keySecret && reader.eventSecret === eventSecret);
  }
  current();
  const read = createDevelopmentReceiptReader(reader, ready);
  check(typeof read === 'function');
  function separate(lead) {
    check(![lead.keySecret, lead.claims.keySecret].some(key => key === keySecret || key === eventSecret));
  }
  async function readResult(...args) {
    current();
    return read(...args);
  }
  readResult.requireCurrent = () => { current(); read.requireCurrent?.(); };
  return { separate, readResult };
}

function createDevelopmentSavedLeadOperator(lead, transport = sdk, reader) {
  if (lead?.enabled !== true) return undefined;
  const leadVisit = createSavedLeadVisit(lead, claimTransport(transport));
  const { separate, readResult } = bindDisplay(lead, reader, transport.ready);
  separate?.(lead);
  return operator(lead, transport, { leadVisit, readResult, insertVisit: transport.insertVisit });
}

// Resolve only after the operator has authenticated this request. Keep the
// capability local to this invocation, even when the host serves two tablets.
function createDevelopmentResolvedOperator(host, transport = sdk, reader) {
  if (host?.enabled !== true) return undefined;
  const names = ['enabled', 'env', 'binding', 'now', 'resolve'];
  exact(host, names);
  const { env, binding, now, resolve } = host;
  const { origin, operatorDigest, job: { projectId } } = binding;
  check(typeof now === 'function' && typeof resolve === 'function');
  const claims = claimTransport(transport);
  const { separate, readResult } = bindDisplay(host, reader, transport.ready);
  function current() {
    exact(host, names);
    check(host.enabled === true && host.env === env && host.now === now && host.resolve === resolve
      && host.binding === binding && binding.origin === origin && binding.job.projectId === projectId
      && binding.operatorDigest === operatorDigest && env.X_ZOHO_CATALYST_ENVIRONMENT === 'Development'
      && env.ZC_SECURE?.toLowerCase() !== 'override');
  }
  async function resolveLead(scope, signal, predecessor) {
    current();
    // After Start, scope.revision is the active visit. The launch is still
    // indexed by its original predecessor, including on a cold worker.
    const lead = await resolve(scope, signal, predecessor);
    check(!signal.aborted && lead?.enabled === true);
    function assertCurrent() {
      current();
      separate?.(lead);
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
  return operator(host, transport, { resolveLead, readResult, insertVisit: transport.insertVisit });
}

function operator(host, { ready, initialize }, capabilities) {
  check(typeof ready === 'function' && typeof initialize === 'function');
  const { env, now } = host;
  const binding = Object.freeze({ ...host.binding, job: Object.freeze({ ...host.binding.job }) });
  return async function linkedOperator(req, res) {
    try {
      check(host.enabled === true && ready() === true);
      const local = typeof capabilities === 'function' ? capabilities() : capabilities;
      return await handle(req, res, { initialize, env, binding, now, ...local });
    } catch {
      res.setHeader('Cache-Control', 'no-store');
      res.statusCode = 503;
      return res.end('Operator unavailable.');
    }
  };
}

module.exports = { createDevelopmentLinkedOperator, createDevelopmentSavedLeadOperator,
  createDevelopmentResolvedOperator };
