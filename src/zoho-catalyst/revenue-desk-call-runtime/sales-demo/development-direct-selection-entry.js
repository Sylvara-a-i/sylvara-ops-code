'use strict';

const { isDeepStrictEqual: same } = require('node:util');
const { bounded } = require('../launch-catch-handoff');
const { developmentSdkReady } = require('./catalyst-insert');
const { exact, checkRuntime } = require('./development-job/job-identity');
const { callbackHost, invocationAdmin, pinAdmin } = require('./development-invocation');
const { loadPrivateSource } = require('./development-private-source');
const { createDirectLeadClaims } = require('./lead-claims');
const { directPairKey, createDirectLeadSelection } = require('./lead-selection');
const { check } = require('./ledger');
const { current } = require('./tablet-binding');
const { hash, HEX, ID } = require('./visit-journal');

const mount = '/server/demo_direct_select';

function enabled() {
  check(process.env.SYLVARA_DIRECT_SELECT === 'enabled' && process.env.SYLVARA_DIRECT_SAVED_LEAD === 'enabled'
    && process.env.X_ZOHO_CATALYST_ENVIRONMENT === 'Development' && developmentSdkReady()
    && !process.env.DEBUG && (!process.env.ZC_LOG_LVL || process.env.ZC_LOG_LVL === 'NONE'));
}

async function selectionBody(req, signal) {
  const { headers, headersDistinct } = req;
  check(/^application\/json(?:;\s*charset=utf-8)?$/i.test(headers['content-type'])
    && headersDistinct['content-type']?.length === 1 && headersDistinct['content-type'][0] === headers['content-type']
    && !('content-encoding' in headers) && !('cookie' in headers) && !('origin' in headers));
  const length = headers['content-length'];
  if (length !== undefined) {
    check(headersDistinct['content-length']?.length === 1 && headersDistinct['content-length'][0] === length
      && /^[1-9]\d{0,2}$/.test(length) && Number(length) <= 512 && !('transfer-encoding' in headers));
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    signal.throwIfAborted();
    size += Buffer.byteLength(chunk);
    check(size <= 512);
    chunks.push(Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  // Exactly four simple string pairs. Duplicate keys, escapes and numeric
  // identifiers rounded by a JSON parser cannot identify a saved Lead.
  check((length === undefined || Number(length) === size) && !raw.includes('\\') && raw.split('"').length === 17);
  const data = JSON.parse(raw);
  exact(data, ['crmModule', 'recordId', 'organizationId', 'userId']);
  const { crmModule, recordId, organizationId, userId } = data;
  check(crmModule === 'Leads' && typeof recordId === 'string' && /^[1-9]\d{9,29}$/.test(recordId)
    && [organizationId, userId].every(id => typeof id === 'string' && ID.test(id)));
  return Object.freeze({ orgHash: hash(organizationId), crmUserDigest: hash(JSON.stringify([organizationId, userId])),
    target: Object.freeze({ orgHash: hash(organizationId), module: crmModule, leadId: recordId }) });
}

function checkedSource(input, binding) {
  exact(input, ['origin', 'sourceRevision', 'operator', 'connectionSubjectDigest', 'crmUserDigest', 'orgHash',
    'claimKey', 'selectionKey', 'auditor', 'readReview', 'authorize', 'read', 'audit', 'timeoutMs']);
  const { operator, connectionSubjectDigest, crmUserDigest, orgHash, claimKey, selectionKey,
    readReview, authorize, read, audit, timeoutMs } = input;
  const reads = [readReview, authorize, read, audit];
  const pins = [operator, connectionSubjectDigest, crmUserDigest, orgHash];
  check(Object.isFrozen(input) && input.origin === binding.origin && input.sourceRevision === binding.sourceRevision
    && reads.every(fn => typeof fn === 'function' && fn !== globalThis.fetch) && new Set(reads).size === reads.length
    && pins.every(pin => typeof pin === 'string' && HEX.test(pin)) && new Set(pins).size === pins.length
    && [claimKey, selectionKey].every(key => typeof key === 'string' && key.length >= 32)
    && claimKey !== selectionKey && Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 3500);
  return input;
}

// The OAuth connection is independently pinned. Its user is not evidence
// of which CRM user clicked the button, or of a current tablet pairing.
async function select(req, signal, deadline) {
  enabled();
  checkRuntime(process.versions.node);
  const path = req.url;
  check(path === '/' || path === mount || path === mount + '/');
  const { binding, host } = loadPrivateSource('demo_direct_select');
  const { projectId, origin } = binding;
  const invocation = callbackHost(req, origin, projectId);
  const source = checkedSource(host.resolveLeadAction(), binding);
  const { operator, connectionSubjectDigest, crmUserDigest, orgHash, claimKey, selectionKey,
    auditor, readReview, authorize, read, audit, timeoutMs } = source;
  const sdk = require('zcatalyst-sdk-node');
  const user = sdk.initialize(invocation, { scope: 'user' });
  const { config, credential } = user;
  Object.freeze(config);
  const started = Date.now();
  function connection() {
    signal.throwIfAborted();
    check(performance.now() < deadline);
    enabled();
    check(req.url === path && same(callbackHost(req, origin, projectId), invocation)
      && user.config === config && config.projectId === projectId && config.environment.toLowerCase() === 'development'
      && user.credential === credential && credential.strictScope === true && credential.getCurrentUser() === 'user'
      && credential.getCurrentUserType() === 'user');
  }
  connection();
  const identity = await bounded(() => user.userManagement().getCurrentUser(), timeoutMs);
  connection();
  check(identity?.status === 'ACTIVE' && identity.is_confirmed === true && identity.role_details?.role_name === 'App User'
    && typeof identity.user_id === 'string' && ID.test(identity.user_id)
    && hash(JSON.stringify(['crm-demo-connection/1', projectId, identity.user_id])) === connectionSubjectDigest);
  const body = await selectionBody(req, signal);
  connection();
  check(body.orgHash === orgHash && body.crmUserDigest === crmUserDigest);

  const writer = invocationAdmin(invocation, projectId, sdk.initialize.bind(sdk));
  const checkWriter = pinAdmin(writer, projectId, 'datastore', writer.config.environment);
  const clients = [user, auditor, writer];
  check(new Set(clients).size === 3 && new Set(clients.map(app => app.credential)).size === 3);
  let expiry;
  function now() {
    connection();
    checkWriter();
    const at = Date.now();
    check(Number.isSafeInteger(at) && at >= started && (expiry === undefined || at < expiry));
    return at;
  }
  // A timeout can race the SDK's final insert. Recheck at the write boundary
  // as well as after every external read. An uncertain claim stays spent.
  const ready = () => { now(); return true; };
  const common = { enabled: true, env: process.env, auditor, timeoutMs };
  const claims = createDirectLeadClaims({ ...common, projectId, writer, keySecret: claimKey }, { ready });
  const state = await current(auditor, operator, now, true);
  now();
  check(!state.visit);
  const pair = await claims.receipt(directPairKey(projectId, operator, state.revision));
  check(pair);
  const request = Object.freeze({ projectId, operator, crmUserDigest, target: body.target,
    browser: pair.content, predecessor: state.revision });
  async function approvedPair() {
    const rows = await bounded(() => readReview(request, signal), timeoutMs);
    now();
    check(Array.isArray(rows) && rows.length === 1 && Object.hasOwn(rows, 0));
    return structuredClone(rows[0]);
  }
  const review = await approvedPair();
  const { launch } = review;
  check(launch.projectId === projectId && launch.operator === operator && launch.predecessor === state.revision
    && launch.browser === pair.content && same(launch.saved.target, body.target) && !Object.hasOwn(launch, 'form1'));
  expiry = launch.expiresAt;
  const selection = createDirectLeadSelection({ ...common, now, review, authorize, claimKey, selectionKey }, ready);
  const present = await selection.alreadySelected(signal);
  for (const reader of [read, audit]) {
    check(same(await bounded(() => reader(body.target, signal), timeoutMs), launch.saved));
    now();
  }
  // Recheck both the paired browser and the idle decision. A matching replay
  // only verifies the original selection, it cannot reserve a second visit.
  check(same(await approvedPair(), review));
  if (!present && !await selection.alreadySelected(signal)) {
    const result = await claims.reserve(selection.selected);
    check(result === 'inserted' || result === 'duplicate');
  }
  check(same(await approvedPair(), review) && await selection.authorize(launch, signal, true));
  now();
}

module.exports = async function selectLead(req, res) {
  const controller = new AbortController();
  let selected = false;
  try {
    // A busy worker may run promise continuations before its timeout.
    // Use elapsed time as well as cancellation for writes and success.
    const budget = 12000;
    const deadline = performance.now() + budget;
    await bounded(() => select(req, controller.signal, deadline), budget);
    check(performance.now() < deadline);
    selected = true;
  } catch { /* Keep all identifiers and provider errors out of the response. */ }
  finally { controller.abort(); }
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.statusCode = selected ? 200 : 409;
  res.end(selected ? 'selected' : 'unconfirmed');
};
