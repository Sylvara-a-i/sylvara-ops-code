'use strict';

const { canonicalJson } = require('./analytics-outbox');
const { assertOutcomeUrgencyConsistency } = require('./analysis');
const { serviceAreaDecision } = require('./service-area-tool');
const { invariant } = require('./errors');

// The protected request remains with the intake service. Only its opaque
// identity and the final callback commitment cross both signing boundaries.
const COMMON = ['scope', 'admissionDigest', 'admissionSeal', 'terminalDigest', 'conversationRef',
  'challenge', 'observedAt', 'status', 'requestRef', 'callbackRef', 'confirmedAt'];
const INTAKE = [...COMMON, 'service', 'zip', 'addressKind', 'customerType', 'urgency', 'requestedAction', 'capturedAt'];
const PROJECTION = ['outcome', 'customerType', 'urgency', 'officeFollowUpRequired'];

function check(ok) {
  invariant(ok, 'TELNYX_EVIDENCE_HELD', 'Telnyx intake is unavailable or inconsistent.', { httpStatus: 409 });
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
  else if (supported && area.status === 'eligible') {
    if (customerType === 'existing') outcome = 'existing_customer';
    else if (requestedAction === 'callback') outcome = urgency === 'urgent' ? 'urgent_potential_job' : 'potential_job';
    else if (requestedAction === 'information') outcome = 'other_general_inquiry';
  }
  assertOutcomeUrgencyConsistency(outcome, urgency, 'TELNYX_EVIDENCE_HELD');
  const callbackRequested = requestedAction === 'callback';
  return { outcome, customerType, urgency, callbackRequested, officeFollowUpRequired: callbackRequested
    || urgency === 'urgent' || customerType === 'existing' || outcome === 'unresolved' };
}

// Challenges prove fresh observation, not a different business result on
// each replay. Never put addresses, phone numbers or provider IDs in the row.
async function verifiedIntake({ input, reference, terminal, terminalDigest, configuration,
  signedRead, seal, started, now, maxAge, timeout }) {
  const [request, confirmation] = await Promise.all([
    signedRead(input.readIntake, input.terminalKey, 'intake', INTAKE, reference, timeout),
    signedRead(input.readConfirmation, input.admissionKey, 'confirmation', COMMON, reference, timeout),
  ]);
  const end = now();
  check(end >= started && end - started <= maxAge);
  for (const row of [request, confirmation]) {
    check(Number.isSafeInteger(row.observedAt) && row.observedAt >= started && row.observedAt <= end
      && Object.entries(reference).every(([name, value]) => row[name] === value)
      && row.admissionSeal === terminal.admissionSeal && row.terminalDigest === terminalDigest
      && row.conversationRef === terminal.conversationRef);
  }
  check(request.status === 'complete' && confirmation.status === 'confirmed_final'
    && ['requestRef', 'callbackRef'].every(name => typeof request[name] === 'string'
      && /^[a-f0-9]{64}$/.test(request[name]) && request[name] === confirmation[name])
    && request.requestRef !== request.callbackRef && request.confirmedAt === confirmation.confirmedAt
    && Number.isSafeInteger(request.confirmedAt) && Number.isSafeInteger(request.capturedAt)
    && request.confirmedAt >= terminal.connectedAt && request.confirmedAt <= request.capturedAt
    && request.capturedAt <= Math.min(terminal.conversationEndedAt, terminal.disconnectedAt));
  const { challenge, observedAt, ...stable } = request;
  return { requestDigest: seal('intake-request', request.requestRef),
    intakeDigest: seal('confirmed-intake', canonicalJson(stable)),
    ...classify(configuration, request, input.postalSnapshot) };
}

function projection(data) {
  const fields = Object.fromEntries(PROJECTION.map(name => [name, data[name]]));
  // Historical receipts attest follow-up only. An urgent or existing customer
  // can require an office review without having requested a callback.
  if (Object.hasOwn(data, 'callbackRequested')) {
    check(typeof data.callbackRequested === 'boolean');
    fields.callbackRequested = data.callbackRequested;
  }
  return fields;
}

module.exports = { verifiedIntake, projection };
