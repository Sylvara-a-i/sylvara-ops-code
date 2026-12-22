'use strict';

const { isDeepStrictEqual } = require('node:util');
const { developmentSdkReady } = require('./catalyst-insert');
const { handle } = require('./development-operator');
const { exact } = require('./evidence');
const { check } = require('./ledger');
const { hash, HEX } = require('./visit-journal');

const sdk = Object.freeze({
  ready: developmentSdkReady,
  initialize: (input, options) => require('zcatalyst-sdk-node').initialize(input, options),
});

// A standalone fictional operator uses neither the legacy receipt client
// nor saved selections. Keep both out of its startup dependency graph.
function createDevelopmentReceiptReader(...args) {
  return require('./development-receipt-reader').createDevelopmentReceiptReader(...args);
}

function createSavedLeadVisit(...args) {
  return require('./lead-saved-visit').createSavedLeadVisit(...args);
}

// The reviewer computes this identifier before reserving the saved selection.
// Replacing the private bridge must invalidate the original launch, even
// when the replacement presents the same access page after a cold start.
function assistedApprovalId(launch, form1HostSha256) {
  check(typeof form1HostSha256 === 'string' && HEX.test(form1HostSha256));
  const { projectId, operator, browser, predecessor, launchKey, form1 } = launch;
  return hash(JSON.stringify(['saved-operator-form1/1', projectId, operator, browser, predecessor,
    launchKey, form1.destinationDigest, form1HostSha256]));
}

// The private host supplies a reader once. Neither a request nor a visit can
// select a provider, approval, sender or recipient. The existing operator
// retains authenticated Start and Stop and owns the linked lookup deadline.
function createDevelopmentLinkedOperator(reader, transport = sdk, directReader, selectCorrection) {
  if (reader?.enabled !== true) return undefined;
  const direct = typeof directReader === 'function';
  check(direct === Object.hasOwn(reader, 'resolveDirect'));
  const correction = selectCorrection !== undefined;
  if (correction) check(direct && typeof selectCorrection === 'function' && reader.savedLead
    && !Object.hasOwn(reader.savedLead, 'form1HostSha256'));
  if (direct || Object.hasOwn(reader, 'resolveReader')) {
    const saved = Object.hasOwn(reader, 'savedLead');
    const role = direct ? 'resolveDirect' : 'resolveReader';
    const names = ['enabled', 'binding', 'env', 'now', role, ...(saved ? ['resolve', 'savedLead'] : [])];
    exact(reader, names);
    const { [role]: resolveReader, savedLead } = reader;
    check(typeof resolveReader === 'function' && typeof reader.now === 'function'
      && resolveReader !== reader.resolve && (saved || !Object.hasOwn(transport, 'insertClaim')));
    const claims = claimTransport(transport);
    let resolveLead;
    if (saved) {
      const assisted = Object.hasOwn(savedLead, 'form1HostSha256');
      // A mounted direct selection has its own seal and no legacy event credential.
      const mounted = direct && reader.binding.target === 'demo_direct_operator';
      check(!mounted || (!assisted && !correction));
      const separation = mounted ? 'selectionKeySha256' : 'eventKeySha256';
      const fields = ['hostSha256', 'receiptKeySha256', separation, ...(assisted ? ['form1HostSha256'] : [])];
      exact(savedLead, fields);
      const { receiptKeySha256 } = savedLead;
      check(Object.isFrozen(savedLead) && Object.values(savedLead).every(pin => typeof pin === 'string' && HEX.test(pin))
        && new Set(Object.values(savedLead)).size === fields.length);
      // Unlike a fixed reader, the lazy reader and the saved Lead may never
      // be loaded together. Compare each against the same immutable key pins.
      resolveLead = savedLeadResolver(reader, names, claims, lead => {
        check(reader.savedLead === savedLead && Object.hasOwn(lead.launch, 'form1') === assisted
          && Object.hasOwn(lead, 'form1') === assisted
          && (!assisted || (Object.isFrozen(lead.form1)
            && lead.launch.form1.approvalId === assistedApprovalId(lead.launch, savedLead.form1HostSha256)))
          && new Set([hash(lead.keySecret), hash(lead.claims.keySecret), receiptKeySha256, savedLead[separation]]).size === 4);
      }, selectCorrection);
    }
    const { ready, insertVisit } = transport;
    if (direct) {
      // Keep the private composition outside the deployed reader's
      // import list. A configuration flag alone cannot load a new role.
      const pairTablet = saved && reader.binding.target === 'demo_direct_operator'
        ? async (scope, signal, checkActor) => {
          const pair = await reader.resolve(scope, signal, scope.revision);
          signal.throwIfAborted();
          check(reader.savedLead === savedLead && typeof pair === 'function');
          return pair(claims, checkActor);
        } : undefined;
      return operator(reader, transport, () => ({
        readResult: directReader(reader, resolveReader, savedLead), insertVisit, resolveLead, correction, pairTablet,
      }));
    }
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
        if (saved) check(reader.savedLead === savedLead && hash(target.keySecret) === savedLead.receiptKeySha256
          && hash(target.eventSecret) === savedLead.eventKeySha256);
        selected = bindDisplay(reader, target, ready).readResult;
        return selected(scope, link, signal, false);
      }
      readResult.requireCurrent = () => {
        check(reader.resolveReader === resolveReader);
        selected.requireCurrent();
      };
      return { readResult, insertVisit, resolveLead };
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
  const { separate, readResult } = bindDisplay(host, reader, transport.ready);
  const resolveLead = savedLeadResolver(host, names, claimTransport(transport), separate);
  return operator(host, transport, { resolveLead, readResult, insertVisit: transport.insertVisit });
}

function savedLeadResolver(host, names, claims, separate, selectCorrection) {
  const { env, binding, now, resolve } = host;
  const { origin, operatorDigest, job: { projectId } } = binding;
  check(typeof now === 'function' && typeof resolve === 'function');
  function current() {
    exact(host, names);
    check(host.enabled === true && host.env === env && host.now === now && host.resolve === resolve
      && host.binding === binding && binding.origin === origin && binding.job.projectId === projectId
      && binding.operatorDigest === operatorDigest && env.X_ZOHO_CATALYST_ENVIRONMENT === 'Development'
      && env.ZC_SECURE?.toLowerCase() !== 'override');
  }
  return async function resolveLead(scope, signal, predecessor) {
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
    // The visit claim can wait on both an empty-slot read and an SDK
    // login. Recheck the same sealed selection before the actual insert.
    const transport = binding.target === 'demo_direct_operator'
      ? { ...claims, ready() { assertCurrent(); return claims.ready(); } } : claims;
    const saved = createSavedLeadVisit(lead, transport);
    if (!selectCorrection || !['lead-review', 'lead-prepare', 'start'].includes(scope.action)) {
      return { visit: saved, assertCurrent };
    }
    const visit = await selectCorrection({ lead, claims, scope, signal, saved });
    signal.throwIfAborted();
    assertCurrent();
    return { visit, assertCurrent };
  };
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

module.exports = { assistedApprovalId, createDevelopmentLinkedOperator, createDevelopmentSavedLeadOperator,
  createDevelopmentResolvedOperator };
