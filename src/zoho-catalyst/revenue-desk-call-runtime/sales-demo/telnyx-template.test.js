'use strict';

const assert = require('node:assert/strict');
const { createHash, randomBytes } = require('node:crypto');
const test = require('node:test');
const { receptionistTemplate } = require('./telnyx-template');
const { authenticateTool, fields, intake } = require('./telnyx-intake');

const primary = 'openai/gpt-5.4-mini';
const comparison = 'moonshotai/Kimi-K2.6';
const plan = { serviceArea: ['00010'], services: ['Drains'] };
const facts = { caller_name: 'Alex Example', customer_type: 'existing', callback_number: '+12025550109',
  callback_confirmed: true, service_address: '12 Example Road 00010', zip: '00010', service: 'Drains',
  issue: 'Fictional slow drain', urgency: 'routine', summary: 'Corrected from (202) 555-0107',
  requested_action: 'callback', sensitive_data_detected: false };

test('explicit model choice pins an immutable review contract without enabling fallback', () => {
  for (const model of [undefined, null, 'default', 'openai/gpt-5.4-mini ', 'moonshotai/kimi-k2.6', { model: primary }]) {
    assert.throws(() => receptionistTemplate(model));
  }
  const { digest, ...source } = receptionistTemplate(primary);
  assert.equal(digest, createHash('sha256').update(JSON.stringify(source)).digest('hex'));
  assert.equal(digest, receptionistTemplate(primary).digest);
  assert.notEqual(digest, receptionistTemplate(comparison).digest);
  for (const model of [primary, comparison]) {
    const template = receptionistTemplate(model);
    assert.equal(template.model, model);
    assert.equal(template.enabled, false);
    assert.equal(template.mode, 'offline_synthetic_v04');
    assert.equal(template.modelFallback, false);
    assert.throws(() => { template.enabled = true; }, TypeError);
    assert.throws(() => { template.finalTool.webhook.body_parameters.properties.issue.maxLength = 999; }, TypeError);
    assert.throws(() => template.allowedTools.push('transfer'), TypeError);
  }
});

test('the preset call reference is separate from the exact model schema and reaches authenticated intake', () => {
  const { finalTool, identity } = receptionistTemplate(primary);
  const { webhook } = finalTool;
  const schema = webhook.body_parameters;
  assert.equal(finalTool.type, 'webhook');
  assert.equal(webhook.method, 'POST');
  assert.deepEqual(webhook.preset_body_fields, { visit_ref: '{{visit_ref}}' });
  assert.deepEqual(Object.keys(schema.properties), fields);
  assert.deepEqual(schema.required, ['callback_confirmed', 'sensitive_data_detected']);
  assert.equal(schema.additionalProperties, false);
  assert.ok(!identity.businessVariables.includes('visit_ref'));
  for (const name of fields) {
    const rule = schema.properties[name];
    const value = facts[name];
    assert.equal(typeof value, rule.type);
    if (rule.enum) assert.ok(rule.enum.includes(value));
    if (rule.pattern) assert.match(value, new RegExp(rule.pattern));
    if (rule.maxLength) assert.ok(value.length >= rule.minLength && value.length <= rule.maxLength);
  }
  const secret = randomBytes(32).toString('hex');
  const visit_ref = randomBytes(32).toString('hex');
  const headers = new Headers({ 'content-type': 'application/json', authorization: 'Bearer ' + secret });
  const body = Buffer.from(JSON.stringify({ ...facts, visit_ref }));
  const payload = authenticateTool({ body, headers }, secret);
  assert.equal(payload.visit_ref, visit_ref);
  const result = intake(plan, payload);
  assert.equal(result.callbackNumber, facts.callback_number);
  assert.doesNotMatch(JSON.stringify(result), /0107|visit_ref/);
  assert.equal(result.action, 'internal_review');
});

test('both models can stop before personal details but no partial positive intake is accepted', () => {
  const secret = randomBytes(32).toString('hex');
  const visit_ref = randomBytes(32).toString('hex');
  const headers = new Headers({ 'content-type': 'application/json', authorization: 'Bearer ' + secret });
  const read = value => authenticateTool({ body: Buffer.from(JSON.stringify({ visit_ref, ...value })), headers }, secret);
  for (const model of [primary, comparison]) {
    const template = receptionistTemplate(model);
    assert.equal(template.revision, 'sales_demo_v04_telnyx_3');
    assert.deepEqual(template.intake.positiveFields, fields);
    for (const flags of [{ callback_confirmed: false, sensitive_data_detected: false },
      { callback_confirmed: true, sensitive_data_detected: true },
      { callback_confirmed: false, sensitive_data_detected: true }]) {
      assert.deepEqual(template.finalTool.webhook.body_parameters.required, Object.keys(flags));
      assert.deepEqual(read(flags), { visit_ref, stop: true });
    }
  }
  for (const field of fields) {
    const partial = { ...facts };
    delete partial[field];
    assert.throws(() => read(partial));
  }
  assert.throws(() => read({ ...facts, destination: 'other' }));
});

test('a spoken service must match one configured label and the confirmed ZIP must agree', () => {
  const { properties } = receptionistTemplate(primary).finalTool.webhook.body_parameters;
  assert.match(properties.service_address.description, /same five digits/);
  assert.match(properties.zip.description, /leading zero/);
  assert.match(properties.service.description, /unsupported/);
  const configured = { ...plan, services: ['Water heaters', 'Drain cleaning'] };
  const expected = intake(configured, { ...facts, service: 'Water heaters' });
  assert.equal(expected.action, 'internal_review');
  for (const service of ['water heaters', 'WATER HEATERS', 'Water Heaters']) {
    assert.deepEqual(intake(configured, { ...facts, service }), expected);
  }
  for (const service of ['Water heater', 'Water heaters and boilers', 'Water-heaters', 'Drains']) {
    const result = intake(configured, { ...facts, service });
    assert.equal(result.fit, 'unsupported_service');
    assert.equal(result.action, 'outside_scope');
    assert.equal(result.service, service);
  }
  assert.throws(() => intake({ ...plan, services: ['Drains', 'drains'] }, facts));
  for (const service_address of ['12 Example Road', '12 Example Road 00011', '12 Example Road 10']) {
    assert.throws(() => intake(plan, { ...facts, service_address }));
  }
  const other = intake(plan, { ...facts, service: 'drains', zip: '00011', service_address: '12 Example Road 00011' });
  assert.equal(other.fit, 'out_of_area');
});

test('a property entry instruction stays out of intake without blocking ordinary plumbing details', () => {
  for (const change of [{ issue: 'Use the entry code on arrival' }, { summary: 'Alarm disarm code provided' },
    { service_address: '12 Example Road, keypad PIN supplied 00010' }, { caller_name: 'Door Code Provided' }]) {
    assert.throws(() => intake(plan, { ...facts, ...change }));
  }
  for (const issue of ['Heater error code on display', 'Leak beside garage door', 'Water alarm sounding',
    'Leaking gate valve', 'Needs cleanout access', 'Building code inspection']) {
    assert.equal(intake(plan, { ...facts, issue }).issue, issue);
  }
});

test('a labelled unit survives a matching ZIP without restoring a superseded callback', () => {
  for (const unit of ['Apt 12', 'Apartment 104', 'UNIT 201', 'Suite 1234']) {
    const service_address = '12 Example Road ' + unit + ' 00010';
    const request = intake(plan, { ...facts, service_address });
    assert.equal(request.serviceAddress, '12 Example Road ' + unit + ', 00010');
    assert.equal(request.callbackNumber, facts.callback_number);
    assert.equal(request.fit, 'in_area');
    assert.deepEqual(intake(plan, { ...facts, service_address: request.serviceAddress }), request);
  }
  const request = intake(plan, { ...facts, service_address: '12 Example Road (202) 555-0107 Apt 12 00010',
    issue: 'Reported Apt 12 00010' });
  assert.match(request.serviceAddress, /\[number removed\] Apt 12, 00010$/);
  assert.doesNotMatch(JSON.stringify(request), /0107/);
  assert.equal(request.issue, 'Reported Apt [number removed]');
});

test('a ZIP cannot rescue a phone number, an ambiguous digit sequence or conflicting address', () => {
  for (const [suffix, zip] of [
    ['Apt 12 00011', '00010'], ['Unit 12 0010', '00010'], ['12 00010', '00010'],
    ['20255 50107', '50107'], ['Apt 20255 50107', '50107'], ['Unit (202) 55 50107', '50107'],
    ['Suite 555-0107 00010', '00010'], ['Apt 12 00010', '0010'],
  ]) {
    assert.throws(() => intake(plan, { ...facts, service_address: '12 Example Road ' + suffix, zip }));
  }
});

test('only an unambiguous negative tool call can stop with incomplete details', () => {
  const secret = randomBytes(32).toString('hex');
  const visit_ref = randomBytes(32).toString('hex');
  const headers = new Headers({ 'content-type': 'application/json', authorization: 'Bearer ' + secret });
  const read = raw => authenticateTool({ body: Buffer.from(raw), headers }, secret);
  for (const warning of [{ callback_confirmed: false }, { sensitive_data_detected: true }]) {
    assert.deepEqual(read(JSON.stringify({ visit_ref, issue: 'Discard', ...warning })), { visit_ref, stop: true });
  }
  const base = JSON.stringify({ visit_ref, callback_confirmed: false });
  for (const extra of [{ callback_confirmed: true }, { callback_confirmed: 'false' }, { stop: true },
    { callback_confirmed: false, destination: 'other' }, { sensitive_data_detected: true, summary: [] }]) {
    assert.throws(() => read(JSON.stringify({ visit_ref, ...extra })));
  }
  for (const key of ['visit_ref', 'callback_confirmed', 'callback_\\u0063onfirmed']) {
    assert.throws(() => read('{"' + key + '":true,' + base.slice(1)));
  }
});

test('policy forbids unreviewed effects and preserves withdrawal, safety and correction controls', () => {
  const review = receptionistTemplate(primary);
  assert.deepEqual(review.allowedTools, [review.finalTool.webhook.name, 'hangup']);
  assert.ok(Object.values(review.permissions).every(value => value === false));
  assert.equal(review.entry.autoAnswer || review.entry.directNumber || review.entry.fallbackAgent, false);
  assert.equal(review.entry.start, 'same_leg_after_verified_keypad_consent');
  assert.equal(review.intake.withdrawal, 'stop_revoke_consent_and_hang_up');
  assert.equal(review.intake.immediateDanger, 'stop_intake_use_separately_approved_safety_procedure');
  assert.equal(review.intake.correction, 'discard_prior_number_and_reconfirm');
  assert.equal(review.privacy.crossCallMemory || review.privacy.recording || review.privacy.transcriptRetention, false);
  assert.equal(review.privacy.postConversationProcessing, false);
  for (const patch of [{ callback_confirmed: false }, { sensitive_data_detected: true }]) {
    assert.throws(() => intake(plan, { ...facts, ...patch }));
  }
  assert.equal(intake(plan, { ...facts, urgency: 'urgent' }).action, review.intake.urgent);
  assert.equal(intake(plan, { ...facts, requested_action: 'none' }).action, 'no_callback');
});
