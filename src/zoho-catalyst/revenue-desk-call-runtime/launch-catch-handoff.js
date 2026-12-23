'use strict';

const { randomBytes } = require('node:crypto');
const { keyedDigest } = require('./functions/revenue_desk_call_gateway/lib/security');
const { e164, string, hasPropertyAccessDetails } = require('./functions/revenue_desk_call_gateway/lib/validation');
const { invariant } = require('./functions/revenue_desk_call_gateway/lib/errors');

// Dormant build component: no route, provider adapter, deployment schema or paid
// activation. The existing Free Test worker must not consume these records.
// Eligibility is server-owned. The default resolver holds every request.
const CONTRACT_VERSION = 'launch-catch-handoff/2';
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

function bindingFor(value, profile) {
  exactObject(value, BINDING_FIELDS);
  const binding = Object.fromEntries(BINDING_FIELDS.map((key) => [key, reference(value[key])]));
  invariant(binding.profile === profile && binding.environment === 'development',
    'LAUNCH_BINDING_INVALID', 'Launch build requires its exact Development binding.');
  return Object.freeze(binding);
}

const snapshotBinding = value => bindingFor(value, 'launch_v1');
const snapshotDemoBinding = value => bindingFor(value, 'sales_demo_v04');

// Stable across corrections, delivery retries and changes of call leg. Both
// the private admission record and the office receipt use this same key.
function launchOperationKey(keySecret, binding, logicalRequestId) {
  if (binding.profile === 'sales_demo_v04') {
    return 'demo_' + keyedDigest(keySecret, 'demo-request/1',
      [binding.environment, binding.companyId, reference(logicalRequestId)]);
  }
  return `launch_${keyedDigest(keySecret, 'launch-logical-request/1',
    [binding.environment, binding.companyId, reference(logicalRequestId)])}`;
}

function singleLine(value, field, maximum) {
  const normalized = string(value, field, { maximum });
  invariant(!/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(normalized),
    'LAUNCH_INPUT_INVALID', 'Launch requires single-line text.');
  return normalized;
}

function normalizedIntake(value) {
  exactObject(value, ['issue', 'serviceAddress', 'callbackNumber']);
  const issue = singleLine(value.issue, 'issue', 240);
  const serviceAddress = singleLine(value.serviceAddress, 'serviceAddress', 200);
  invariant(!hasPropertyAccessDetails(issue) && !hasPropertyAccessDetails(serviceAddress),
    'LAUNCH_INPUT_INVALID', 'Property access requires separate human handling.');
  return Object.freeze({ issue, serviceAddress, callbackNumber: e164(value.callbackNumber, 'callbackNumber') });
}

// The mail formatter and durable claim must use the same evidence domain.
// A phone digest may never fall back to a plain intake comparison.
function intakeDigest(keySecret, intake, phoneEvidenceKey = null) {
  const payload = JSON.stringify(normalizedIntake(intake));
  if (phoneEvidenceKey === null) return keyedDigest(keySecret, 'launch-intake/1', [payload]);
  invariant(typeof phoneEvidenceKey === 'string' && /^[a-f0-9]{64}$/.test(phoneEvidenceKey),
    'LAUNCH_INPUT_INVALID', 'Phone evidence key is invalid.');
  return keyedDigest(keySecret, 'launch-phone-intake/1', [phoneEvidenceKey, payload]);
}

/** Prepare fields for one independently pinned QA mailbox. No transport or receipt authority. */
function createLaunchQaMailEnvelope(config, phoneEvidenceKey = null) {
  return mailEnvelope(config, phoneEvidenceKey, false);
}

function createDemoMailEnvelope(config, phoneEvidenceKey) {
  invariant(typeof phoneEvidenceKey === 'string', 'LAUNCH_INPUT_INVALID', 'Demo requires phone evidence.');
  return mailEnvelope(config, phoneEvidenceKey, true);
}

function mailEnvelope(config, phoneEvidenceKey, demo) {
  exactObject(config, ['binding', 'keySecret', 'mailFrom', 'qaMailbox']);
  const snapshot = demo ? snapshotDemoBinding : snapshotBinding;
  const binding = snapshot(config.binding);
  const { keySecret, mailFrom, qaMailbox } = config;
  // This QA profile accepts simple ASCII mailboxes only. Reject address lists,
  // display names and control characters, including trailing line breaks.
  const mailbox = /^[A-Za-z0-9_-]+(?:[.][A-Za-z0-9_-]+)*@[A-Za-z0-9-]+(?:[.][A-Za-z0-9-]+)+$/;
  invariant([mailFrom, qaMailbox].every(value => typeof value === 'string'
    && value.length <= 254 && value === value.trim() && mailbox.test(value)), 'LAUNCH_BINDING_INVALID', 'Invalid QA mail address.');
  const pin = keyedDigest(keySecret, 'launch-qa-mail-destination/1', [binding.environment,
    binding.profile, binding.companyId, binding.agentId, binding.configurationVersion, mailFrom, qaMailbox]);
  invariant(binding.destinationId === 'qa_' + pin, 'LAUNCH_BINDING_INVALID', 'QA mail binding differs.');

  return function prepare(request) {
    exactObject(request, ['operationKey', 'binding', 'intake', 'payloadDigest']);
    const bound = snapshot(request.binding);
    invariant(BINDING_FIELDS.every(field => bound[field] === binding[field])
      && typeof request.operationKey === 'string'
      && (demo ? /^demo_[a-f0-9]{64}$/ : /^launch_[a-f0-9]{64}$/).test(request.operationKey),
    'LAUNCH_BINDING_INVALID', 'QA handoff identity differs.');
    const intake = normalizedIntake(request.intake);
    invariant(request.payloadDigest === intakeDigest(keySecret, intake, phoneEvidenceKey),
      'LAUNCH_INPUT_INVALID', 'QA intake digest differs.');
    return Object.freeze({ from_email: mailFrom, to_email: Object.freeze([qaMailbox]),
      subject: (demo ? 'Demo internal QA request ' : 'Launch internal QA handoff ') + request.operationKey,
      content: ['Issue: ' + intake.issue, 'Service address: ' + intake.serviceAddress,
        'Confirmed callback: ' + intake.callbackNumber].join('\n'), html_mode: false });
  };
}

function displayName(value, field) {
  const name = singleLine(value, field, 96);
  invariant(/^[\p{L}\p{N}][\p{L}\p{M}\p{N} '&’.\-]*$/u.test(name),
    'LAUNCH_CONFIGURATION_INVALID', 'Launch requires a valid display name.');
  return name;
}

function result(outcome, operationKey = null, intakeCaptureConfirmed = false, officeAcknowledged = false) {
  return Object.freeze({ outcome, operationKey, intakeCaptureConfirmed,
    handoffAcceptanceConfirmed: outcome === 'adapter_accepted',
    // Only a separately read office receipt can advance the handoff beyond sent.
    handoffStatus: officeAcknowledged ? 'acknowledged' : outcome === 'adapter_accepted' ? 'sent' : 'unconfirmed',
    officeAcknowledged, deliveryConfirmed: officeAcknowledged, humanResponseConfirmed: false,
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

function validReceipt(receipt, request, status) {
  try {
    exactObject(receipt, ['status', 'operationKey', 'binding', 'payloadDigest', 'receiptRef']);
    return receipt.status === status && receipt.operationKey === request.operationKey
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
 * Only the three bounded intake facts reach the office adapter. The trusted
 * eligibility source must independently verify permission and the caller's
 * confirmation of the final callback number for this exact request and digest.
 * Only synthetic data are authorized in this build.
 */
function createLaunchCatchHandoff({ store, table, binding: suppliedBinding, keySecret,
  resolveEligibility = async () => null, readGreetingConfig = async () => null,
  readOfficeAcknowledgment = async () => undefined, handoff, now = Date.now, timeoutMs = 5000,
  phoneEvidenceKey = null }) {
  const binding = snapshotBinding(suppliedBinding);
  const bindingJson = JSON.stringify(binding);
  invariant(store && ['unique', 'insertUnique', 'mutate'].every((name) => typeof store[name] === 'function')
    && typeof table === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(table)
    && typeof keySecret === 'string' && keySecret.length >= 32 && keySecret.length <= 256
    && (phoneEvidenceKey === null || (typeof phoneEvidenceKey === 'string' && /^[a-f0-9]{64}$/.test(phoneEvidenceKey)))
    && typeof resolveEligibility === 'function' && typeof handoff === 'function'
    && typeof readGreetingConfig === 'function' && typeof readOfficeAcknowledgment === 'function'
    && typeof now === 'function' && Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 60_000,
  'LAUNCH_CONFIGURATION_INVALID', 'Launch build dependencies are invalid.');

  function clock() {
    const value = now();
    invariant(Number.isSafeInteger(value) && value >= 0 && value < 8_640_000_000_000_000 - timeoutMs,
      'LAUNCH_CLOCK_INVALID', 'Launch clock is invalid.');
    return value;
  }

  // Resolve the server-owned configuration at every post-notice call start.
  // A failed lookup cannot silently reuse a previous name or tenant.
  async function startCall() {
    const config = await bounded(() => readGreetingConfig(binding), timeoutMs);
    exactObject(config, ['binding', 'companyName', 'assistantName'], ['binding', 'companyName']);
    invariant(JSON.stringify(snapshotBinding(config.binding)) === bindingJson,
      'LAUNCH_BINDING_INVALID', 'Greeting configuration binding differs.');
    const company = displayName(config.companyName, 'companyName');
    const name = config.assistantName == null
      || (typeof config.assistantName === 'string' && !config.assistantName.trim())
      ? '' : displayName(config.assistantName, 'assistantName');
    const identity = name ? `I’m ${name}, the team’s virtual assistant.` : 'I’m the team’s virtual assistant.';
    return `Thank you for calling ${company}. ${identity} How can I help you today?`;
  }

  async function readResult(row, expected, request, history = false) {
    if (!matches(row, expected)) return result('identity_conflict', request.operationKey);
    if (!validChronology(row) || Date.parse(row.UPDATED_AT) > clock()
      || ![1, '1', 2, '2'].includes(row.OPERATION_VERSION)) {
      return result('storage_hold', request.operationKey);
    }
    if (row.STATUS === 'Accepted' && [2, '2'].includes(row.OPERATION_VERSION)) {
      let receipt;
      try { receipt = JSON.parse(row.ACCEPTANCE_JSON); } catch { /* Hold corrupt evidence. */ }
      if (null === row.SEND_TOKEN && validReceipt(receipt, request, 'accepted')
        && row.PROVIDER_RESULT_REFERENCE === receipt.receiptRef) {
        let acknowledged = false, current = false;
        try {
          const at = clock();
          const started = performance.now();
          const office = await bounded(() => readOfficeAcknowledgment(Object.freeze({
            operationKey: request.operationKey, binding, payloadDigest: request.payloadDigest,
            receiptRef: receipt.receiptRef,
          })), timeoutMs);
          // A stalled reader can resolve before the queued timeout fires.
          // Expired evidence leaves the send intact for a fresh read.
          const end = clock();
          const left = timeoutMs - Math.max(end - at, Math.floor(performance.now() - started));
          const matched = validReceipt(office, request, 'office_acknowledged')
            && office.receiptRef === receipt.receiptRef;
          // A normal delivery read preserves a durable send even if the
          // office is unavailable. History needs current permission for
          // either status, including an explicit absence of acknowledgment.
          if (end >= at && left > 0 && (matched || (history && office === null))) {
            const latest = await officeDecision(request, left);
            const finished = clock();
            current = latest?.status === 'eligible_normal_intake'
              && latest.ruleVersion === expected.QUALIFICATION_VERSION
              && finished >= end && finished - at < timeoutMs && performance.now() - started < timeoutMs;
            acknowledged = matched && current;
          }
        } catch { /* Missing office evidence leaves the durable send intact. */ }
        const sent = result('adapter_accepted', request.operationKey, true, acknowledged);
        if (!history) return sent;
        if (!current) return result('eligibility_hold', request.operationKey);
        // Bind the reviewed copy without disclosing the private receipt.
        return Object.freeze({ ...sent, callRevision: keyedDigest(keySecret, 'launch-call-copy/1',
          [phoneEvidenceKey, receipt.receiptRef]) });
      }
    }
    // Sending also covers a crash between claim and invocation. Zero or one
    // effects are possible; it never grants a new attempt, including on restart.
    return result('handoff_uncertain', request.operationKey, true);
  }

  async function officeDecision(request, budget) {
    try {
      const decision = await bounded(() => resolveEligibility(request), budget);
      const fields = ['status', 'operationKey', 'binding', 'payloadDigest', 'ruleVersion'];
      exactObject(decision, [...fields, 'confirmedCallbackNumber'], fields);
      const { status, ruleVersion } = decision;
      if (decision.operationKey !== request.operationKey || decision.payloadDigest !== request.payloadDigest
        || JSON.stringify(snapshotBinding(decision.binding)) !== bindingJson) return null;
      reference(ruleVersion);
      if (status !== 'urgent_destination_unavailable' && (status !== 'eligible_normal_intake'
        || decision.confirmedCallbackNumber !== request.intake.callbackNumber)) return null;
      return { status, ruleVersion };
    } catch { return null; }
  }

  async function handle(input, mode) {
    let logicalRequestId;
    let intake;
    try {
      exactObject(input, ['logicalRequestId', 'binding', 'action', 'intake']);
      logicalRequestId = reference(input.logicalRequestId);
      if (JSON.stringify(snapshotBinding(input.binding)) !== bindingJson) return result('binding_hold');
      if (input.action !== 'capture_and_handoff') return result('unsupported_action_hold');
      intake = normalizedIntake(input.intake);
    } catch { return result('input_hold'); }

    // The request key excludes mutable facts/configuration/destination. Changing
    // any of those must conflict with this operation, never create a second send.
    const operationKey = launchOperationKey(keySecret, binding, logicalRequestId);
    const payloadJson = JSON.stringify(intake);
    // Keep the idempotency key stable. A historical non-phone receipt or a
    // different bridge cannot satisfy this attempt, even for identical facts.
    const payloadDigest = intakeDigest(keySecret, intake, phoneEvidenceKey);
    const request = Object.freeze({ operationKey, binding, intake, payloadDigest });
    const eligibility = await officeDecision(request, timeoutMs);
    if (!eligibility) return result('eligibility_hold', operationKey);
    if (eligibility.status === 'urgent_destination_unavailable') return result('urgent_unresolved', operationKey);

    const token = randomBytes(16).toString('hex');
    const at = clock();
    const expected = { OPERATION_KEY: operationKey, CONTRACT_VERSION, CLIENT_ID: binding.companyId,
      BINDING_JSON: bindingJson, PAYLOAD_JSON: payloadJson, PAYLOAD_DIGEST: payloadDigest,
      QUALIFICATION_VERSION: eligibility.ruleVersion };
    // A repeated terminal event can reconcile an office acknowledgment but
    // cannot recreate a lost operation or start a previously interrupted send.
    if (mode !== 'process') {
      try {
        const row = await bounded(() => store.unique(table, 'OPERATION_KEY', operationKey), timeoutMs);
        return row ? readResult(row, expected, request, mode === 'history') : result('storage_hold', operationKey);
      } catch { return result('storage_hold', operationKey); }
    }
    const started = performance.now();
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
        return await readResult(settled, expected, request);
      } catch { return result('storage_hold', operationKey, true); }
    }

    // Only the winner rechecks. Permission, urgency or the confirmed number
    // can change during insert and readback. A failed review spends the claim.
    let last = at;
    function remaining() {
      const current = clock();
      if (current < last) return 0;
      last = current;
      return timeoutMs - Math.max(current - at, Math.floor(performance.now() - started));
    }
    let acceptance = null;
    try {
      const reviewBudget = remaining();
      if (reviewBudget <= 0) return settle(null);
      const decision = await officeDecision(request, reviewBudget);
      const sendBudget = remaining();
      if (!decision || decision.ruleVersion !== expected.QUALIFICATION_VERSION || sendBudget <= 0) return settle(null);
      if (decision.status === 'urgent_destination_unavailable') {
        const stopped = await settle(null);
        return stopped.outcome === 'handoff_uncertain' ? result('urgent_unresolved', operationKey, true) : stopped;
      }
      // Finish the bounded review before scheduling any invocation. A late
      // eligibility promise must never resume directly into a provider call.
      const receipt = await bounded(() => {
        const left = remaining();
        invariant(left > 0, 'LAUNCH_CLAIM_EXPIRED', 'Launch claim expired before invocation.');
        return handoff(request, { signal: AbortSignal.timeout(left),
          ...(phoneEvidenceKey === null ? {} : { phoneEvidenceKey }) });
      }, sendBudget);
      if (remaining() > 0 && validReceipt(receipt, request, 'accepted')) {
        // Snapshot the exact validated echo; mutable adapter objects cannot alter
        // the evidence later while durable settlement awaits readback.
        acceptance = Object.freeze({ status: 'accepted', operationKey, binding,
          payloadDigest, receiptRef: receipt.receiptRef });
      }
    } catch { /* Invocation/acknowledgment uncertain: no automatic retry. */ }
    return settle(acceptance);
  }

  return Object.freeze({ startCall, process: input => handle(input, 'process'), read: input => handle(input, 'read'),
    ...(phoneEvidenceKey === null ? {} : { readHistory: input => handle(input, 'history') }) });
}

module.exports = { createLaunchCatchHandoff, createLaunchQaMailEnvelope, CONTRACT_VERSION,
  snapshotBinding, snapshotDemoBinding, createDemoMailEnvelope, launchOperationKey, intakeDigest,
  normalizedIntake, displayName, bounded };
