'use strict';

const { timingSafeEqual } = require('node:crypto');
const { check } = require('./ledger');
const { line, withoutNumbers, exact, servicePattern, zipPattern, screenText } = require('./evidence');
const { displayName, normalizedIntake } = require('../launch-catch-handoff');

// Configure these names on the approved assistant's final intake tool.
// The trusted call reference is a preset body field, outside the model schema.
const fields = Object.freeze(['caller_name', 'customer_type', 'callback_number', 'callback_confirmed',
  'service_address', 'zip', 'service', 'issue', 'urgency', 'summary', 'requested_action', 'sensitive_data_detected']);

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
  exact(payload, ['visit_ref', ...fields]);
  return payload;
}

function intake(plan, input) {
  check(input.sensitive_data_detected === false && input.callback_confirmed === true
    && ['new', 'existing'].includes(input.customer_type)
    && ['routine', 'urgent'].includes(input.urgency)
    && ['callback', 'information', 'none'].includes(input.requested_action));
  const name = displayName(line(input.caller_name, 96), 'caller');
  const requested = line(input.service, 48);
  const zip = line(input.zip, 5);
  const clean = (value, maximum) => {
    const text = line(value, maximum).normalize('NFKC');
    screenText(text);
    const result = withoutNumbers(text);
    check(/\p{L}/u.test(result.replaceAll('[number removed]', '')) && result.length <= maximum);
    return result;
  };
  const address = clean(input.service_address, 200);
  screenText(name);
  screenText(requested);
  check(!/\p{Nd}/u.test(name)
    && servicePattern.test(requested) && zipPattern.test(zip) && address.endsWith(' ' + zip));
  // Spoken labels have no reliable capitalization. Resolve only one
  // configured label, before comparing duplicate submissions or saving it.
  const matches = plan.services.filter(label => label.toLowerCase() === requested.toLowerCase());
  check(matches.length <= 1);
  const service = matches[0] ?? requested;
  const details = normalizedIntake({ issue: clean(input.issue, 240), serviceAddress: address,
    callbackNumber: input.callback_number });
  const fit = !matches.length ? 'unsupported_service'
    : !plan.serviceArea.includes(zip) ? 'out_of_area' : 'in_area';
  const action = input.urgency === 'urgent' ? 'urgent_unresolved'
    : fit !== 'in_area' ? 'outside_scope'
      : input.requested_action === 'callback' ? 'internal_review' : 'no_callback';
  return { ...details, callerName: name, customerType: input.customer_type, service,
    urgency: input.urgency, fit, summary: clean(input.summary, 160), action, requestedAction: input.requested_action };
}

module.exports = { authenticateTool, intake, fields };
