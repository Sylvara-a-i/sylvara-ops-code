'use strict';

const { randomBytes } = require('node:crypto');
const { keyedDigest } = require('./functions/revenue_desk_call_gateway/lib/security');
const { invariant } = require('./functions/revenue_desk_call_gateway/lib/errors');

// Dormant build component: no route, provider adapter, deployment schema or paid
// activation. The existing Free Test worker must not consume these records.
// Eligibility and caller wording remain separate, unresolved contracts. The
// default resolver holds everything; a caller cannot supply its own eligibility.
const CONTRACT_VERSION = 'launch-catch-handoff/1';
const BINDING_FIELDS = ['companyId', 'agentId', 'configurationVersion',
  'destinationId', 'environment', 'profile'];
const IMMUTABLE = ['OPERATION_KEY', 'CONTRACT_VERSION', 'CLIENT_ID', 'BINDING_JSON',
  'PAYLOAD_JSON', 'PAYLOAD_DIGEST', 'QUALIFICATION_VERSION'];

function exactObject(value, allowed, required = allowed) {
  invariant(value && Object.getPrototypeOf(value) === Object.prototype
    && Object.keys(value).every((key) => allowed.includes(key))
    && required.every((key) => Object.hasOwn(value, key)),
  'LAUNCH_INPUT_INVALID', 'Launch requires an exact bounded object.');
}

function reference(value) {
  invariant(typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/.test(value),
    'LAUNCH_INPUT_INVALID', 'Launch requires a bounded reference.');
  return value;
}

function snapshotBinding(value) {
  exactObject(value, BINDING_FIELDS);
  const binding = Object.fromEntries(BINDING_FIELDS.map((key) => [key, reference(value[key])]));
  invariant(binding.profile === 'launch_v1' && binding.environment === 'development',
    'LAUNCH_BINDING_INVALID', 'Launch build requires its exact Development binding.');
  return Object.freeze(binding);
}

function result(outcome, operationKey = null, intakeCaptureConfirmed = false) {
  return Object.freeze({ outcome, operationKey, intakeCaptureConfirmed,
    handoffAcceptanceConfirmed: outcome === 'adapter_accepted',
    // Adapter acceptance is neither delivery nor a human response. There is no
    // caller-language generator or booking/estimate/time commitment capability.
    deliveryConfirmed: false, humanResponseConfirmed: false,
    booking: null, estimate: null, responseTime: null, callerMessage: null,
    runtimeAuthority: false });
}

function matches(row, expected) {
  return row && IMMUTABLE.every((field) => row[field] === expected[field]);
}

function exactClaim(row, proposed) {
  return row && Object.entries(proposed).every(([key, value]) => key === 'OPERATION_VERSION'
    ? row[key] === value || row[key] === String(value) : row[key] === value);
}

function validChronology(row) {
  const values = ['CREATED_AT', 'UPDATED_AT', 'CLAIM_EXPIRES_AT'].map((key) => {
    const parsed = Date.parse(row[key]);
    return Number.isFinite(parsed) && new Date(parsed).toISOString() === row[key] ? parsed : NaN;
  });
  return values.every(Number.isFinite) && values[1] >= values[0]
    && values[2] > values[0] && values[2] - values[0] <= 60_000;
}

function validAcceptance(receipt, request) {
  try {
    exactObject(receipt, ['status', 'operationKey', 'binding', 'payloadDigest', 'receiptRef']);
    return receipt.status === 'accepted' && receipt.operationKey === request.operationKey
      && JSON.stringify(snapshotBinding(receipt.binding)) === JSON.stringify(request.binding)
      && receipt.payloadDigest === request.payloadDigest && Boolean(reference(receipt.receiptRef));
  } catch { return false; }
}

async function bounded(operation, timeoutMs) {
  let timer;
  try {
    return await Promise.race([Promise.resolve().then(operation), new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Launch operation unconfirmed.')), timeoutMs);
    })]);
  } finally { clearTimeout(timer); }
}

/**
 * Internal normalized-intake boundary, not a callable paid-agent API. The server
 * composition owns binding, stable keySecret, table, eligibility resolver and
 * adapter. Never source those from model/caller fields. The supplied store must
 * implement the shared Catalyst store's unique insert + readback and versioned
 * CAS semantics. Native table partitioning and adapter wiring remain HOLD.
 *
 * Intake contains references to already minimized facts, never transcripts or
 * arbitrary instructions. The resolver must verify notice, safety, service,
 * geography, contact disposition and destination for this exact request; absent
 * approved rules it returns HOLD. Synthetic acceptance supplies a local resolver.
 */
function createLaunchCatchHandoff({ store, table, binding: suppliedBinding, keySecret,
  resolveEligibility = async () => null, handoff, now = Date.now, timeoutMs = 5000 }) {
  const binding = snapshotBinding(suppliedBinding);
  const bindingJson = JSON.stringify(binding);
  invariant(store && ['unique', 'insertUnique', 'mutate'].every((name) => typeof store[name] === 'function')
    && typeof table === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(table)
    && typeof keySecret === 'string' && keySecret.length >= 32 && keySecret.length <= 256
    && typeof resolveEligibility === 'function' && typeof handoff === 'function'
    && typeof now === 'function' && Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 60_000,
  'LAUNCH_CONFIGURATION_INVALID', 'Launch build dependencies are invalid.');

  function clock() {
    const value = now();
    invariant(Number.isSafeInteger(value) && value >= 0 && value < 8_640_000_000_000_000 - timeoutMs,
      'LAUNCH_CLOCK_INVALID', 'Launch clock is invalid.');
    return value;
  }

  function readResult(row, expected, request) {
    if (!matches(row, expected)) return result('identity_conflict', request.operationKey);
    if (!validChronology(row) || Date.parse(row.UPDATED_AT) > clock()
      || ![1, '1', 2, '2'].includes(row.OPERATION_VERSION)) {
      return result('storage_hold', request.operationKey);
    }
    if (row.STATUS === 'Accepted' && [2, '2'].includes(row.OPERATION_VERSION)) {
      let receipt;
      try { receipt = JSON.parse(row.ACCEPTANCE_JSON); } catch { /* Hold corrupt evidence. */ }
      if (null === row.SEND_TOKEN && validAcceptance(receipt, request)
        && row.PROVIDER_RESULT_REFERENCE === receipt.receiptRef) {
        return result('adapter_accepted', request.operationKey, true);
      }
    }
    // Sending also covers a crash between claim and invocation. Zero or one
    // effects are possible; it never grants a new attempt, including on restart.
    return result('handoff_uncertain', request.operationKey, true);
  }

  async function process(input) {
    let logicalRequestId;
    let intake;
    try {
      exactObject(input, ['logicalRequestId', 'binding', 'action', 'intake']);
      logicalRequestId = reference(input.logicalRequestId);
      if (JSON.stringify(snapshotBinding(input.binding)) !== bindingJson) return result('binding_hold');
      if (input.action !== 'capture_and_handoff') return result('unsupported_action_hold');
      exactObject(input.intake, ['serviceRef', 'localityRef', 'contactRef'], ['serviceRef', 'localityRef']);
      intake = Object.freeze({ serviceRef: reference(input.intake.serviceRef),
        localityRef: reference(input.intake.localityRef),
        contactRef: input.intake.contactRef == null ? null : reference(input.intake.contactRef) });
    } catch { return result('input_hold'); }

    // The request key excludes mutable facts/configuration/destination. Changing
    // any of those must conflict with this operation, never create a second send.
    const operationKey = `launch_${keyedDigest(keySecret, 'launch-logical-request/1',
      [binding.environment, binding.companyId, logicalRequestId])}`;
    const payloadJson = JSON.stringify(intake);
    const payloadDigest = keyedDigest(keySecret, 'launch-intake/1', [payloadJson]);
    const request = Object.freeze({ operationKey, binding, intake, payloadDigest });
    let eligibility;
    try {
      eligibility = await bounded(() => resolveEligibility(request), timeoutMs);
      exactObject(eligibility, ['status', 'operationKey', 'binding', 'payloadDigest', 'ruleVersion']);
      if (eligibility.status !== 'eligible_normal_intake'
        || eligibility.operationKey !== operationKey || eligibility.payloadDigest !== payloadDigest
        || JSON.stringify(snapshotBinding(eligibility.binding)) !== bindingJson) return result('eligibility_hold', operationKey);
      reference(eligibility.ruleVersion);
    } catch { return result('eligibility_hold', operationKey); }

    const token = randomBytes(16).toString('hex');
    const at = clock();
    const expected = { OPERATION_KEY: operationKey, CONTRACT_VERSION, CLIENT_ID: binding.companyId,
      BINDING_JSON: bindingJson, PAYLOAD_JSON: payloadJson, PAYLOAD_DIGEST: payloadDigest,
      QUALIFICATION_VERSION: eligibility.ruleVersion };
    const proposed = { ...expected, OPERATION_VERSION: 1, STATUS: 'Sending', SEND_TOKEN: token,
      PROVIDER_RESULT_REFERENCE: null, ACCEPTANCE_JSON: null,
      CLAIM_EXPIRES_AT: new Date(at + timeoutMs).toISOString(),
      CREATED_AT: new Date(at).toISOString(), UPDATED_AT: new Date(at).toISOString() };
    let claim;
    try {
      claim = (await store.insertUnique(table, 'OPERATION_KEY', proposed, IMMUTABLE)).row;
    } catch (error) {
      return result(error?.code === 'DURABLE_IDEMPOTENCY_CONFLICT' ? 'identity_conflict' : 'storage_hold', operationKey);
    }
    if (!matches(claim, expected)) return result('identity_conflict', operationKey);
    if (claim.SEND_TOKEN !== token || claim.STATUS !== 'Sending') return readResult(claim, expected, request);
    // A token alone cannot authenticate a malformed/incomplete claim readback.
    // Accept only the exact initial record (Catalyst may stringify integers).
    if (!exactClaim(claim, proposed)) return result('storage_hold', operationKey);

    async function settle(receipt) {
      try {
        const settled = await store.mutate(table, 'OPERATION_KEY', operationKey, 'OPERATION_VERSION', (row) => {
          if (!exactClaim(row, proposed)) return null;
          return { STATUS: receipt ? 'Accepted' : 'Ambiguous', SEND_TOKEN: null,
            PROVIDER_RESULT_REFERENCE: receipt ? receipt.receiptRef : null,
            ACCEPTANCE_JSON: receipt ? JSON.stringify(receipt) : null, UPDATED_AT: new Date(clock()).toISOString() };
        });
        return readResult(settled, expected, request);
      } catch { return result('storage_hold', operationKey, true); }
    }

    // A slow/uncertain claim readback cannot start an expired invocation.
    const remaining = Date.parse(claim.CLAIM_EXPIRES_AT) - clock();
    if (!Number.isFinite(remaining) || remaining <= 0 || remaining > timeoutMs) return settle(null);
    let acceptance = null;
    try {
      const receipt = await bounded(() => {
        invariant(clock() < Date.parse(claim.CLAIM_EXPIRES_AT),
          'LAUNCH_CLAIM_EXPIRED', 'Launch claim expired before invocation.');
        return handoff(request);
      }, remaining);
      if (clock() < Date.parse(claim.CLAIM_EXPIRES_AT) && validAcceptance(receipt, request)) {
        // Snapshot the exact validated echo; mutable adapter objects cannot alter
        // the evidence later while durable settlement awaits readback.
        acceptance = Object.freeze({ status: 'accepted', operationKey, binding,
          payloadDigest, receiptRef: receipt.receiptRef });
      }
    } catch { /* Invocation/acknowledgment uncertain: no automatic retry. */ }
    return settle(acceptance);
  }

  return Object.freeze({ process });
}

module.exports = { createLaunchCatchHandoff, CONTRACT_VERSION };
