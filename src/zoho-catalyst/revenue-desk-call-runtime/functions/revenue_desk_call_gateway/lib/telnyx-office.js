'use strict';

const { canonicalJson } = require('./analytics-outbox');
const { makeNotificationPayload, containsObviousSensitiveData, isHighConfidencePaymentCard } = require('./analysis');
const { messageContent, validateHandoffPayload } = require('./catalyst-mail');
const { keyedDigest } = require('./security');
const { invariant } = require('./errors');
const { assertNotificationHandoffReady, e164, exactKeys, isPlainObject } = require('./validation');

function requireOffice(ok) {
  invariant(ok, 'TELNYX_EVIDENCE_HELD', 'Private office review is unavailable.', { httpStatus: 409 });
}

// The protected source retains a different random 32-byte nonce per request.
// Retain the original confirmed details. Derive both references after the
// disconnect is final, before the independent signers attest the intake.
// A historical opaque identifier cannot authenticate a newly supplied number.
function officeReferences({ scope, admissionDigest, terminalDigest, confirmedAt }, details) {
  requireOffice(isPlainObject(details));
  exactKeys(details, ['nonce', 'callerName', 'callbackNumber', 'issueSummary', 'specificPersonRequested'], 'office');
  const { nonce, callerName, callbackNumber, issueSummary, specificPersonRequested } = details;
  requireOffice([scope, admissionDigest, terminalDigest, nonce].every(value =>
    typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)) && Number.isSafeInteger(confirmedAt));
  e164(callbackNumber, 'office.callbackNumber');
  requireOffice(!isHighConfidencePaymentCard(callbackNumber));
  const safeLine = (value, length) => typeof value === 'string' && value.length <= length
    && value.trim() === value && value.normalize('NFKC') === value && /\p{L}/u.test(value)
    && !/[\p{C}\p{Zl}\p{Zp}@]|\p{Nd}|https?:|www\./iu.test(value);
  requireOffice(safeLine(callerName, 96) && safeLine(issueSummary, 240)
    && (specificPersonRequested === null || safeLine(specificPersonRequested, 96))
    && !containsObviousSensitiveData([callerName, issueSummary, specificPersonRequested]));
  // A second call or a correction still belongs to the original request.
  // Bind mutable details to the independently confirmed callback, keeping
  // the unique request claim stable for this deployment and source nonce.
  const requestRef = keyedDigest(nonce, 'telnyx-office-request/1', [scope]);
  const callbackRef = keyedDigest(nonce, 'telnyx-office-callback/1', [
    scope, requestRef, admissionDigest, terminalDigest, confirmedAt, callbackNumber,
    canonicalJson({ callerName, issueSummary, specificPersonRequested }),
  ]);
  return Object.freeze({ requestRef, callbackRef });
}

function officeDraft({ configuration, request, facts, details, startedAt, now, seal }) {
  const handoff = assertNotificationHandoffReady(configuration, { now });
  const { requestRef, callbackRef } = officeReferences(request, details);
  requireOffice(request.requestRef === requestRef && request.callbackRef === callbackRef
    && facts.officeFollowUpRequired === true && typeof facts.callbackRequested === 'boolean');
  const reviewOnly = !facts.callbackRequested;
  const { callerName, callbackNumber, issueSummary, specificPersonRequested } = details;
  const payload = makeNotificationPayload({
    notificationPayloadVersion: 2, callerName, issueSummary, specificPersonRequested,
    callbackNumber: reviewOnly ? null : callbackNumber, callbackNumberConfirmed: !reviewOnly,
    cityOrZip: request.zip, startedAt, customerType: facts.customerType,
    outcome: facts.outcome, urgency: facts.urgency,
  }, configuration);
  const alert = reviewOnly ? { ...payload, nextAction: (facts.urgency === 'urgent'
    ? 'Review urgency under the approved procedure. ' : '') + 'Review internally. No callback was requested.' } : payload;
  validateHandoffPayload(alert);
  const { email } = configuration.notificationRecipient;
  requireOffice(typeof email === 'string' && /^[^\s@,;<>]+@[^\s@,;<>]+$/.test(email));
  const content = messageContent(alert, { reviewOnly });
  return Object.freeze({ recipient: email, content,
    fingerprint: seal('office-draft/1', canonicalJson(handoff), email, content) });
}

module.exports = { officeReferences, officeDraft };
