'use strict';

const { canonicalJson } = require('./analytics-outbox');
const { assertOutcomeUrgencyConsistency } = require('./analysis');
const { CONTRACT } = require('./contracts');
const { serviceAreaDecision } = require('./service-area-tool');
const { invariant } = require('./errors');

// Keep protected request details with the intake service. Both signers
// attest its opaque identity, final callback and, when enabled, request kind.
const OBSERVATION = ['scope', 'admissionDigest', 'admissionSeal', 'terminalDigest', 'conversationRef',
  'challenge', 'observedAt', 'status'];
const COMMON = [...OBSERVATION, 'requestRef', 'callbackRef', 'confirmedAt'];
const INTAKE = [...COMMON, 'service', 'zip', 'addressKind', 'customerType', 'urgency', 'requestedAction', 'capturedAt'];
const REQUEST_KINDS = new Set(CONTRACT.optional_handoff_analysis.request_kind.values);
const DISPOSITION = [...OBSERVATION, 'outcome', 'requestedAction', 'officeFollowUp'];
const NON_REQUESTS = ['caller_abandoned', 'spam'];
const PROJECTION = ['outcome', 'customerType', 'urgency', 'officeFollowUpRequired'];

function check(ok) {
  invariant(ok, 'TELNYX_EVIDENCE_HELD', 'Telnyx intake is unavailable or inconsistent.', { httpStatus: 409 });
}

function eligibleOutcome({ customerType, requestedAction, requestKind, urgency }) {
  // Only the legacy scope permits an absent field. Retain its original
  // outcome on replay and never add a request kind to those receipts.
  const legacy = requestKind === undefined;
  if (legacy && customerType === 'existing') return 'existing_customer';
  if (requestKind === 'existing_job_follow_up') {
    return customerType === 'existing' ? 'existing_customer' : 'unresolved';
  }
  if (requestedAction === 'information') return 'other_general_inquiry';
  if (requestedAction === 'callback' && (legacy || requestKind === 'new_service_request')) {
    return urgency === 'urgent' ? 'urgent_potential_job' : 'potential_job';
  }
  return 'unresolved';
}

function classify(configuration, intake, postalSnapshot) {
  const { service, zip, addressKind, customerType, urgency, requestedAction, capturedAt } = intake;
  check(typeof service === 'string' && service.length > 0 && service === service.trim()
    && typeof zip === 'string' && /^\d{5}$/.test(zip) && addressKind === 'physical'
    && ['new', 'existing'].includes(customerType) && ['routine', 'urgent'].includes(urgency)
    && ['callback', 'information', 'none'].includes(requestedAction));
  const supported = configuration.servicesHandled.includes(service);
  const unsupported = configuration.unsupportedServices.includes(service);
  check(!(supported && unsupported));
  const area = serviceAreaDecision(configuration, { zip, addressKind }, postalSnapshot,
    new Date(capturedAt).toISOString().slice(0, 10));
  // A declared ZIP or an unknown service is insufficient to qualify a lead.
  // Use the same contractor-approved geography as the service-area tool.
  let outcome = 'unresolved';
  if (unsupported) outcome = 'unsupported_service';
  else if (area.status === 'ineligible') outcome = 'out_of_area';
  else if (supported && area.status === 'eligible') outcome = eligibleOutcome(intake);
  assertOutcomeUrgencyConsistency(outcome, urgency, 'TELNYX_EVIDENCE_HELD');
  const callbackRequested = requestedAction === 'callback';
  return { outcome, customerType, urgency, callbackRequested, officeFollowUpRequired: callbackRequested
    || urgency === 'urgent' || customerType === 'existing' || outcome === 'unresolved' };
}

// Challenges prove fresh observation, not a different business result on
// each replay. Never put addresses, phone numbers or provider IDs in the row.
async function verifiedPair({ input, reference, terminal, terminalDigest, signedRead, started, now, maxAge, timeout },
  source, reviewer) {
  const rows = await Promise.all([
    signedRead(source.read, input.terminalKey, source.kind, source.fields, reference, timeout),
    signedRead(reviewer.read, input.admissionKey, reviewer.kind, reviewer.fields, reference, timeout),
  ]);
  const end = now();
  check(end >= started && end - started <= maxAge);
  for (const row of rows) {
    check(Number.isSafeInteger(row.observedAt) && row.observedAt >= started && row.observedAt <= end
      && Object.entries(reference).every(([name, value]) => row[name] === value)
      && row.admissionSeal === terminal.admissionSeal && row.terminalDigest === terminalDigest
      && row.conversationRef === terminal.conversationRef);
  }
  return rows;
}

async function verifiedIntake(context) {
  const { input, terminal, configuration, requestKindRequired, seal } = context;
  const withIntent = fields => requestKindRequired ? [...fields, 'requestKind'] : fields;
  const [request, confirmation] = await verifiedPair(context,
    { read: input.readIntake, kind: 'intake', fields: withIntent(INTAKE) },
    { read: input.readConfirmation, kind: 'confirmation', fields: withIntent(COMMON) });
  if (requestKindRequired) {
    check(REQUEST_KINDS.has(request.requestKind) && request.requestKind === confirmation.requestKind);
  }
  check(request.status === 'complete' && confirmation.status === 'confirmed_final'
    && ['requestRef', 'callbackRef'].every(name => typeof request[name] === 'string'
      && /^[a-f0-9]{64}$/.test(request[name]) && request[name] === confirmation[name])
    && request.requestRef !== request.callbackRef && request.confirmedAt === confirmation.confirmedAt
    && Number.isSafeInteger(request.confirmedAt) && Number.isSafeInteger(request.capturedAt)
    && request.confirmedAt >= terminal.connectedAt && request.confirmedAt <= request.capturedAt
    && request.capturedAt <= Math.min(terminal.conversationEndedAt, terminal.disconnectedAt));
  const { challenge, observedAt, ...stable } = request;
  const facts = { requestDigest: seal('intake-request', request.requestRef),
    intakeDigest: seal('confirmed-intake', canonicalJson(stable)),
    ...(requestKindRequired ? { requestKind: request.requestKind } : {}),
    ...classify(configuration, request, input.postalSnapshot) };
  // Keep the private lookup separate from the only projection permitted
  // in durable call records. Recreate it from fresh signatures on each read.
  return context.includeRequest ? { facts, request: Object.freeze(stable) } : facts;
}

// A completed conversation with no request still counts. Both sources must
// attest the same final decision, including absence of a callback request.
// A short call, incomplete analysis or missing confirmation proves none of it.
async function verifiedDisposition(context) {
  const { input, seal } = context;
  const [source, reviewer] = await verifiedPair(context,
    { read: input.readDisposition, kind: 'disposition', fields: DISPOSITION },
    { read: input.readDispositionConfirmation, kind: 'disposition_confirmation', fields: DISPOSITION });
  check([source, reviewer].every(row => row.status === 'no_request_final' && row.requestedAction === 'none')
    && NON_REQUESTS.includes(source.outcome) && source.outcome === reviewer.outcome
    && ['none', 'review'].includes(source.officeFollowUp) && source.officeFollowUp === reviewer.officeFollowUp);
  const { challenge, observedAt, ...stable } = source;
  return { intakeDigest: seal('confirmed-disposition', canonicalJson(stable)), noRequest: true,
    outcome: source.outcome, callbackRequested: false, officeFollowUpRequired: source.officeFollowUp === 'review' };
}

function projection(data) {
  if (data.noRequest === true) {
    check(NON_REQUESTS.includes(data.outcome) && data.callbackRequested === false
      && typeof data.officeFollowUpRequired === 'boolean');
    return { noRequest: true, outcome: data.outcome, callbackRequested: false,
      officeFollowUpRequired: data.officeFollowUpRequired };
  }
  const fields = Object.fromEntries(PROJECTION.map(name => [name, data[name]]));
  // Historical receipts attest follow-up only. An urgent or existing customer
  // can require an office review without having requested a callback.
  if (Object.hasOwn(data, 'callbackRequested')) {
    check(typeof data.callbackRequested === 'boolean');
    fields.callbackRequested = data.callbackRequested;
  }
  if (Object.hasOwn(data, 'requestKind')) {
    check(REQUEST_KINDS.has(data.requestKind) && typeof data.callbackRequested === 'boolean');
    fields.requestKind = data.requestKind;
  }
  return fields;
}

module.exports = { verifiedIntake, verifiedDisposition, projection };
