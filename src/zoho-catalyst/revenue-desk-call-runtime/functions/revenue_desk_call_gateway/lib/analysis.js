'use strict';

const {
  COVERAGE_TRIGGERS, COVERAGE_TRIGGER_COMPATIBILITY, UNKNOWN_COVERAGE_TRIGGER_POLICY,
  VALUE_EVIDENCE_CLASSES, MVP_REPORT_VALUE_EVIDENCE_CLASSES,
  RETELL_REQUIRED_RUNTIME_ANALYSIS_FIELDS, CUSTOMER_TYPES, URGENCIES,
} = require('./contracts');
const { invariant } = require('./errors');
const { optionalString, integer, boolean, e164, validateOutcome, hasPropertyAccessDetails } = require('./validation');

const REQUEST_KINDS = new Set(['new_service_request', 'existing_job_follow_up', 'unknown']);
const BOOKABLE_OUTCOMES = new Set(['potential_job', 'urgent_potential_job']);
const VALUE_EVIDENCE_BY_SOURCE = Object.freeze({
  retell: MVP_REPORT_VALUE_EVIDENCE_CLASSES,
});

function text(value, name, maximum) {
  return optionalString(value, name, { maximum });
}

function containsObviousSensitiveData(values) {
  const joined = values.filter((value) => typeof value === 'string').join(' ');
  return hasPropertyAccessDetails(joined)
    || /\b[0-9]{3}-[0-9]{2}-[0-9]{4}\b/.test(joined)
    || /\b(?:[0-9][ -]?){13,19}\b/.test(joined)
    || /\b(?:ssn|social security(?: number)?|bank routing|routing number|bank account|account number)\b\s*(?:is|:)?\s*(?:[0-9][ -]?){4,}/i.test(joined)
    || /\b(?:password|passcode|authentication code|verification code|one[- ]time code|otp|government id|driver'?s license|passport number|state id)\b\s*(?:is|:)?\s*[A-Za-z0-9-]{4,}/i.test(joined)
    || /\b(?:medical|diagnosis|diagnosed|health condition|patient|medication|prescription)\b/i.test(joined);
}

function isHighConfidencePaymentCard(value) {
  if (typeof value !== 'string') return false;
  const digits = value.replace(/[^0-9]/g, '');
  if (digits.length < 13 || digits.length > 19
    || !/^(?:4|3[47]|5[1-5]|2(?:2[2-9]|[3-6][0-9]|7[01]|720)|6(?:011|5)|35)/.test(digits)) return false;
  let sum = 0;
  let doubled = false;
  for (let index = digits.length - 1; index >= 0; index -= 1) {
    let digit = Number(digits[index]);
    if (doubled) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    doubled = !doubled;
  }
  return sum % 10 === 0;
}

function validateValueEvidence(data, documentedMethods = new Set(), source = 'retell') {
  const evidenceClass = data.value_evidence_class || 'unknown';
  invariant(VALUE_EVIDENCE_CLASSES.has(evidenceClass), 'INVALID_ANALYSIS', 'Value evidence class is invalid.');
  invariant(VALUE_EVIDENCE_BY_SOURCE[source]?.has(evidenceClass), 'UNAUTHORIZED_VALUE_EVIDENCE',
    'Value evidence class is not authorized for this source.');
  const supplied = data.value_minor_units !== undefined && data.value_minor_units !== null;
  const valueMinorUnits = supplied ? integer(data.value_minor_units, 'value_minor_units', 0, 1_000_000_000) : null;
  const currency = supplied ? text(data.value_currency, 'value_currency', 3) : null;
  if (currency) invariant(/^[A-Z]{3}$/.test(currency), 'INVALID_ANALYSIS', 'Value currency is invalid.');
  const methodId = text(data.value_method_id, 'value_method_id', 100);
  const methodVersion = text(data.value_method_version, 'value_method_version', 100);
  if (evidenceClass === 'unknown') invariant(!supplied && !methodId && !methodVersion,
    'INVALID_ANALYSIS', 'Unknown value cannot carry an estimate.');
  else invariant(supplied && currency, 'INVALID_ANALYSIS', 'Value evidence requires amount and currency.');
  if (evidenceClass === 'internal_estimate_with_method') invariant(methodId && methodVersion
    && documentedMethods.has(`${methodId}:${methodVersion}`), 'UNDOCUMENTED_VALUE_METHOD',
  'Internal estimate methodology is not documented.');
  else invariant(!methodId && !methodVersion, 'INVALID_ANALYSIS',
    'Method identifiers are reserved for documented internal estimates.');
  return Object.freeze({ evidenceClass, valueMinorUnits, currency, methodId, methodVersion, source });
}

function assertOutcomeUrgencyConsistency(outcome, urgency, code = 'INVALID_ANALYSIS') {
  invariant(outcome !== 'urgent_potential_job' || urgency === 'urgent', code,
    'Urgent potential job outcome requires urgent classification.');
  invariant(outcome !== 'potential_job'
    || (urgency !== 'urgent' && urgency !== 'immediate_danger'), code,
  'Potential job outcome conflicts with urgency classification.');
  invariant(urgency !== 'immediate_danger'
    || new Set(['unresolved', 'sensitive_data_ended', 'configuration_failure']).has(outcome), code,
    'Immediate danger must use the unresolved safety outcome.');
}

function extractAnalysis(call, documentedMethods = new Set()) {
  const analysis = call?.call_analysis && typeof call.call_analysis === 'object' ? call.call_analysis : {};
  const data = analysis.custom_analysis_data && typeof analysis.custom_analysis_data === 'object'
    ? analysis.custom_analysis_data : {};
  const configuredAnalysisComplete = [...RETELL_REQUIRED_RUNTIME_ANALYSIS_FIELDS]
    .every((field) => Object.hasOwn(data, field));
  // Missing required fields are normalized to conservative fallbacks, but the
  // completeness bit remains false so reporting cannot present inferred values
  // as complete provider evidence. Present values must use exact canonical tokens.
  const outcome = Object.hasOwn(data, 'outcome')
    ? validateOutcome(data.outcome) : 'unresolved';
  const coverageTrigger = Object.hasOwn(data, 'coverage_trigger')
    ? data.coverage_trigger : 'Unknown';
  invariant(COVERAGE_TRIGGERS.has(coverageTrigger), 'INVALID_ANALYSIS', 'Coverage trigger is invalid.');
  const customerType = Object.hasOwn(data, 'customer_type')
    ? data.customer_type : 'unknown';
  invariant(CUSTOMER_TYPES.has(customerType),
    'INVALID_ANALYSIS', 'Customer type is invalid.');
  const requestKind = Object.hasOwn(data, 'request_kind') ? data.request_kind : 'unknown';
  invariant(REQUEST_KINDS.has(requestKind), 'INVALID_ANALYSIS', 'Request kind is invalid.');
  const urgency = Object.hasOwn(data, 'urgency') ? data.urgency : 'unknown';
  invariant(URGENCIES.has(urgency), 'INVALID_ANALYSIS', 'Urgency is invalid.');
  const sensitiveDataDetected = Object.hasOwn(data, 'sensitive_data_detected')
    ? boolean(data.sensitive_data_detected, 'sensitive_data_detected') : false;
  const workflowFailureEvidenceComplete = Object.hasOwn(data, 'workflow_failure_code')
    && Object.hasOwn(data, 'workflow_failure_text');
  const sensitive = sensitiveDataDetected || outcome === 'sensitive_data_ended'
    || isHighConfidencePaymentCard(data.callback_number) || containsObviousSensitiveData([
      data.caller_name, data.caller_intent, data.issue_summary, data.city_or_zip,
      data.specific_person_requested, data.workflow_failure_text,
    ]);
  // Configuration failure has no authority to retain caller details. Preserve
  // its terminal outcome while applying the same conservative erasure policy.
  if (sensitive || outcome === 'configuration_failure') return Object.freeze({
    outcome: outcome === 'configuration_failure' ? outcome : 'sensitive_data_ended',
    coverageTrigger: COVERAGE_TRIGGERS.has(data.coverage_trigger) ? data.coverage_trigger : 'Unknown',
    callerName: null, callbackNumber: null, callbackNumberConfirmed: null,
    customerType: 'unknown', requestKind: 'unknown', callerIntent: null,
    // An explicit danger category is nonpersonal safety evidence, not permission
    // to retain descriptions or arrange an emergency response.
    issueSummary: null, cityOrZip: null,
    urgency: urgency === 'immediate_danger' ? urgency : 'unknown', specificPersonRequested: null,
    // Privacy minimization deliberately withholds these provider assertions.
    // Null prevents downstream reporting from turning erased true values into
    // a confident zero.
    bookableOpportunity: null, officeFollowUpRequired: null,
    workflowFailureCode: null, workflowFailureText: null,
    value: Object.freeze({ evidenceClass: 'unknown', valueMinorUnits: null, currency: null,
      methodId: null, methodVersion: null, source: 'retell' }),
    sensitiveDataMinimized: true, configuredAnalysisComplete,
    workflowFailureEvidenceComplete: false,
  });
  const suppliedCallbackNumber = data.callback_number === undefined || data.callback_number === null
    || data.callback_number === '' ? null : e164(data.callback_number, 'callback_number');
  const callbackNumberConfirmed = data.callback_number_confirmed === undefined
    || data.callback_number_confirmed === null ? null
    : boolean(data.callback_number_confirmed, 'callback_number_confirmed');
  invariant(callbackNumberConfirmed !== true || suppliedCallbackNumber !== null,
    'INVALID_ANALYSIS', 'Confirmed callback evidence requires a callback number.');
  // Caller ID and a well-formed extraction are not confirmation. Until the
  // separately reviewed provider field exists, omit the unconfirmed number
  // from durable actionable content instead of presenting it as callable.
  const callbackNumber = callbackNumberConfirmed === true ? suppliedCallbackNumber : null;
  const suppliedBookableOpportunity = data.bookable_opportunity === undefined
    || data.bookable_opportunity === null ? null
    : boolean(data.bookable_opportunity, 'bookable_opportunity');
  invariant(suppliedBookableOpportunity !== true || requestKind !== 'existing_job_follow_up',
    'INVALID_ANALYSIS', 'Existing-job follow-up cannot be positive new-opportunity evidence.');
  const bookableOpportunity = suppliedBookableOpportunity === true && requestKind === 'unknown'
    ? null : suppliedBookableOpportunity;
  const officeFollowUpRequired = data.office_follow_up_required === undefined
    || data.office_follow_up_required === null ? null
    : boolean(data.office_follow_up_required, 'office_follow_up_required');
  const workflowFailureCode = text(data.workflow_failure_code, 'workflow_failure_code', 64);
  const workflowFailureText = text(data.workflow_failure_text, 'workflow_failure_text', 240);
  invariant(!workflowFailureCode || /^[a-z][a-z0-9_]{0,63}$/.test(workflowFailureCode),
    'INVALID_ANALYSIS', 'Workflow failure code is invalid.');
  invariant(!workflowFailureText || workflowFailureCode,
    'INVALID_ANALYSIS', 'Workflow failure text requires a canonical code.');
  invariant(suppliedBookableOpportunity !== true || BOOKABLE_OUTCOMES.has(outcome),
  'INVALID_ANALYSIS', 'Bookable opportunity conflicts with the call outcome.');
  assertOutcomeUrgencyConsistency(outcome, urgency);
  return Object.freeze({
    outcome, coverageTrigger, callerName: text(data.caller_name, 'caller_name', 120), callbackNumber,
    callbackNumberConfirmed,
    customerType, requestKind, callerIntent: text(data.caller_intent, 'caller_intent', 160),
    issueSummary: text(data.issue_summary, 'issue_summary', 500),
    cityOrZip: text(data.city_or_zip, 'city_or_zip', 120), urgency,
    specificPersonRequested: text(data.specific_person_requested, 'specific_person_requested', 120),
    bookableOpportunity, officeFollowUpRequired, workflowFailureCode, workflowFailureText,
    value: validateValueEvidence(data, documentedMethods), sensitiveDataMinimized: false,
    configuredAnalysisComplete, workflowFailureEvidenceComplete,
  });
}

// Compatibility comparison only. Never use this historical projection for
// processing, reporting, notification generation or new durable writes.
function priorTerminalAnalysis(call, documentedMethods = new Set()) {
  const data = call?.call_analysis?.custom_analysis_data;
  if (!data || typeof data !== 'object') return null;
  let prior;
  if (data.outcome === 'configuration_failure') {
    prior = extractAnalysis({ ...call, call_analysis: { ...call.call_analysis,
      custom_analysis_data: { ...data, outcome: 'unresolved' } } }, documentedMethods);
    if (prior.outcome === 'unresolved') {
      // The previous contract rejected this inconsistent combination.
      if (data.bookable_opportunity === true || data.urgency === 'immediate_danger') return null;
      prior = { ...prior, outcome: 'configuration_failure' };
    }
  } else {
    prior = extractAnalysis(call, documentedMethods);
    if (!prior.sensitiveDataMinimized || data.urgency !== 'immediate_danger') return null;
  }
  if (prior.sensitiveDataMinimized) prior = { ...prior, urgency: 'unknown' };
  prior = { ...prior };
  if (!Object.hasOwn(data, 'request_kind')) {
    delete prior.requestKind;
    if (!prior.sensitiveDataMinimized) prior.bookableOpportunity = data.bookable_opportunity ?? null;
  }
  return Object.freeze(prior);
}

// Exact receipt comparison only. Missing old evidence is never added to a
// canonical record, and this old projection never authorizes processing/effects.
function priorRequestIntentAnalysis(call, documentedMethods = new Set()) {
  const data = call?.call_analysis?.custom_analysis_data;
  if (!data || Object.hasOwn(data, 'request_kind')) return null;
  const prior = { ...extractAnalysis({ ...call, call_analysis: { ...call.call_analysis,
    custom_analysis_data: { ...data, request_kind: 'new_service_request' } } }, documentedMethods) };
  delete prior.requestKind;
  return Object.freeze(prior);
}

function triggerAllowedForMode(trigger, coverageMode) {
  const compatible = COVERAGE_TRIGGER_COMPATIBILITY.get(coverageMode);
  if (!compatible || !COVERAGE_TRIGGERS.has(trigger)) return false;
  if (trigger === UNKNOWN_COVERAGE_TRIGGER_POLICY.value) {
    return UNKNOWN_COVERAGE_TRIGGER_POLICY.allowed_for_all_canonical_coverage_modes;
  }
  return compatible.has(trigger);
}

function makeNotificationPayload(call, configuration) {
  const legacy = {
    callerName: call.callerName, callbackNumber: call.callbackNumber,
    customerType: call.customerType, cityOrZip: call.cityOrZip,
    issueSummary: call.issueSummary, urgency: call.urgency,
    specificPersonRequested: call.specificPersonRequested,
    callTimestamp: call.startedAt,
    callOutcome: call.outcome,
  };
  // The durable call selects the template generation. Omission means the old
  // payload exactly: upgrades must not change an existing notification key.
  if (call.notificationPayloadVersion !== 2) return Object.freeze(legacy);
  invariant(configuration && configuration.notificationRecipient,
    'INVALID_NOTIFICATION', 'Server-owned notification configuration is required.');
  const confirmed = call.callbackNumberConfirmed === true && call.callbackNumber !== null;
  let nextAction = confirmed
    ? 'Review this request and arrange human follow-up using the confirmed callback number.'
    : 'Review this request. No confirmed callback number is available; verify contact details through an approved source before calling.';
  if (call.outcome === 'spam' || call.outcome === 'unsupported_service' || call.outcome === 'out_of_area') {
    nextAction = 'Review the classification before closing the request. Do not discard an uncertain or incomplete service request as spam.';
  }
  if (call.sensitiveDataMinimized) nextAction = 'Sensitive details were withheld. Review the safe status under the approved handling procedure; do not recover a recording or transcript.';
  if (call.urgency === 'urgent' || call.urgency === 'immediate_danger') {
    nextAction = `Review the urgency under the business\'s approved procedure. ${nextAction} No dispatch or emergency response is arranged.`;
  }
  return Object.freeze({
    notificationPayloadVersion: 2,
    businessName: configuration.companyName,
    followUpOwner: configuration.notificationRecipient.name,
    timeZone: configuration.notificationHandoff?.timeZone || 'UTC',
    ...legacy,
    callbackNumber: confirmed ? call.callbackNumber : null,
    callbackNumberConfirmed: confirmed,
    nextAction,
  });
}

module.exports = {
  extractAnalysis, priorTerminalAnalysis, priorRequestIntentAnalysis, validateValueEvidence, triggerAllowedForMode,
  makeNotificationPayload, containsObviousSensitiveData, isHighConfidencePaymentCard, VALUE_EVIDENCE_BY_SOURCE,
  assertOutcomeUrgencyConsistency,
};
