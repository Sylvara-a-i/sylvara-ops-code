'use strict';

const { timingSafeEqual } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { check } = require('./ledger');
const { line, withoutNumbers, exact, servicePattern, zipPattern, screenText } = require('./evidence');
const { displayName, normalizedIntake } = require('../launch-catch-handoff');

// Configure these names on the approved assistant's final intake tool.
// The trusted call reference is a preset body field, outside the model schema.
const fields = Object.freeze(['caller_name', 'customer_type', 'callback_number', 'callback_confirmed',
  'service_address', 'zip', 'service', 'issue', 'urgency', 'summary', 'requested_action', 'sensitive_data_detected']);

// Only a unique, authenticated reference can put an earlier submission
// on hold. Do not carry any of the rejected answers into error handling.
class IncompleteIntake extends Error {
  constructor(ref) {
    super('Incomplete final intake');
    Object.defineProperty(this, 'visitRef', { value: ref });
  }
}

function authenticateTool({ body, headers }, toolSecret) {
  check(Buffer.isBuffer(body) && body.length <= 4096 && headers instanceof Headers
    && headers.get('content-type')?.split(';')[0].trim() === 'application/json');
  const auth = Buffer.from(headers.get('authorization') ?? '');
  const expected = Buffer.from('Bearer ' + toolSecret);
  check(auth.length === expected.length && timingSafeEqual(auth, expected));
  const raw = new TextDecoder('utf-8', { fatal: true }).decode(body);
  const payload = JSON.parse(raw);
  // A caller can decline before every answer is known. Authenticate a
  // unique, unambiguous call reference before acting on that stop signal.
  // Only a full submission can ever supply positive intake.
  const names = Object.keys(payload);
  check(Object.getPrototypeOf(payload) === Object.prototype && Object.hasOwn(payload, 'visit_ref')
    && typeof payload.visit_ref === 'string' && /^[a-f0-9]{64}$/.test(payload.visit_ref)
    && raw.replace(/"(?:[^"\\]|\\.)*"/g, '').split(':').length === names.length + 1
    && names.every(name => (name === 'visit_ref' || fields.includes(name))
      && (payload[name] === null || typeof payload[name] !== 'object')));
  if (payload.sensitive_data_detected === true || payload.callback_confirmed === false) {
    return { visit_ref: payload.visit_ref, stop: true };
  }
  if (names.length !== fields.length + 1) throw new IncompleteIntake(payload.visit_ref);
  exact(payload, ['visit_ref', ...fields]);
  return payload;
}

// Validate the submitted facts before a route read can fail. Only the
// recovered, approved plan can determine service fit and the next action.
function prepareIntake(input) {
  check(input.sensitive_data_detected === false && input.callback_confirmed === true
    && ['new', 'existing'].includes(input.customer_type)
    && ['routine', 'urgent'].includes(input.urgency)
    && ['callback', 'information', 'none'].includes(input.requested_action));
  const name = displayName(line(input.caller_name, 96), 'caller');
  const requested = line(input.service, 48);
  const zip = line(input.zip, 5);
  const clean = (value, maximum, addressZip) => {
    let text = line(value, maximum).normalize('NFKC');
    screenText(text);
    if (addressZip !== undefined) {
      check(zipPattern.test(addressZip) && text.endsWith(' ' + addressZip));
      // A short, labelled unit and the ZIP can look like one local phone
      // number. Separate only that suffix before masking the whole address.
      text = text.replace(/ (?:apt\.?|apartment|unit|suite) [0-9]{2,4}(?= [0-9]{5}$)/i, '$&,');
    }
    const result = withoutNumbers(text);
    check(/\p{L}/u.test(result.replaceAll('[number removed]', '')) && result.length <= maximum);
    return result;
  };
  const address = clean(input.service_address, 200, zip);
  screenText(name);
  screenText(requested);
  check(!/\p{Nd}/u.test(name)
    && servicePattern.test(requested) && address.endsWith(' ' + zip));
  const details = normalizedIntake({ issue: clean(input.issue, 240), serviceAddress: address,
    callbackNumber: input.callback_number });
  const { customer_type: customerType, urgency, requested_action: requestedAction } = input;
  const summary = clean(input.summary, 160);
  function projection(service, fit, action) {
    return { ...details, callerName: name, customerType, service, urgency, fit, summary, action, requestedAction };
  }

  function qualify(plan) {
    // Spoken labels have no reliable capitalization. Resolve only one
    // configured label, before comparing duplicate submissions or saving it.
    const matches = plan.services.filter(label => label.toLowerCase() === requested.toLowerCase());
    check(matches.length <= 1);
    const service = matches[0] ?? requested;
    const fit = !matches.length ? 'unsupported_service'
      : !plan.serviceArea.includes(zip) ? 'out_of_area' : 'in_area';
    const action = urgency === 'urgent' ? 'urgent_unresolved'
      : fit !== 'in_area' ? 'outside_scope'
        : requestedAction === 'callback' ? 'internal_review' : 'no_callback';
    return projection(service, fit, action);
  }

  // A comparison can stop a stale intake but cannot grant a new one.
  // Reuse only the two derived decisions and the approved service spelling.
  function matches(staged, sealCallback) {
    const { fit, action, service } = staged;
    const label = fit !== 'unsupported_service' && requested.toLowerCase() === service.toLowerCase()
      ? service : requested;
    const { callbackNumber, ...facts } = projection(label, fit, action);
    return isDeepStrictEqual(staged, { ...facts, callbackRef: sealCallback(callbackNumber) });
  }

  return { qualify, matches };
}

function intake(plan, input) {
  return prepareIntake(input).qualify(plan);
}

module.exports = { authenticateTool, intake, fields, IncompleteIntake, prepareIntake };
