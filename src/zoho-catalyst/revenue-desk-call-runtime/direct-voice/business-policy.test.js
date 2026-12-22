'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { company, keySecret, finalNumber } = require('../sales-demo/demo-fixture');
const { preparePlan } = require('../sales-demo/evidence');
const { intake } = require('../sales-demo/telnyx-intake');
const { excludedServices, demoHours } = require('../sales-demo/visit-scenarios');
const { prepareBusinessPolicy } = require('./business-policy');
const { configuration } = require('./openai-protocol');

const template = Object.freeze({ enabled: true, instructions: 'synthetic-live', voice: 'marin',
  backendModel: 'fixture-model', backendInstructions: 'synthetic-workflow' });

function prepare(source, selected, policy = template) {
  return prepareBusinessPolicy({ source, selected, keySecret, policy });
}

function profile({ policy }) {
  const session = configuration(policy);
  const data = session.instructions.slice(template.instructions.length + 2);
  assert.equal(session.instructions, template.instructions + '\n\n' + data);
  assert.equal(session.delegation.responses.instructions, template.backendInstructions + '\n\n' + data);
  const parsed = JSON.parse(data);
  assert.deepEqual(Object.keys(parsed), ['residentialPlumbingDemoV1']);
  return parsed.residentialPlumbingDemoV1;
}

test('the projection uses only the selected approved snapshot in both instruction sets', () => {
  const source = { ...company('a'), trade: 'plumbing',
    alternatives: { names: ['Harbor North'], hours: ['Sat 8-12 CT'] } };
  const selected = { companyName: 'Harbor North', hours: 'Sat 8-12 CT',
    services: ['Drains'], serviceArea: ['00011'] };
  const bound = prepare(source, selected);
  assert.ok(Object.isFrozen(bound) && Object.isFrozen(bound.plan) && Object.isFrozen(bound.policy));
  assert.deepEqual(bound.plan, preparePlan(source, keySecret, selected));
  assert.deepEqual(bound, prepare(source, selected));
  const data = profile(bound);
  assert.deepEqual(data, { ...selected, excludedServices: ['Fixtures', 'Water heaters'], handling: data.handling });
  assert.notEqual(bound.plan.route.visitKey, prepare(source).plan.route.visitKey);
  assert.notDeepEqual(bound.policy, prepare(source).policy);
  selected.services.push('Fixtures');
  source.hours = 'Daily 7-4 CT';
  assert.deepEqual(profile(bound), data);
  assert.deepEqual(bound.plan.services, ['Drains']);
});

test('different companies never share business data and route metadata stays private', () => {
  const first = company('a');
  const second = company('b');
  const a = prepare(first);
  const b = prepare(second);
  assert.equal(profile(a).companyName, first.companyName);
  assert.deepEqual(profile(b), { companyName: second.companyName, hours: second.hours, services: second.services,
    serviceArea: second.serviceArea, excludedServices: ['Drains', 'Fixtures'], handling: profile(a).handling });
  const moved = prepare({ ...first, owner: second.owner + '-other', route: second.route });
  assert.notEqual(a.plan.route.visitKey, moved.plan.route.visitKey);
  assert.deepEqual(a.policy, moved.policy);
  assert.equal(profile(prepare({ ...second, hours: demoHours('24/7') })).hours, demoHours('24/7'));
});

test('the practice catalog has one stable complement per selection across every preset', () => {
  for (const preset of ['drain', 'heater']) {
    assert.deepEqual(excludedServices(preset, ['Water heaters', 'Drains']), ['Fixtures']);
    assert.deepEqual(excludedServices(preset, ['Water heaters', 'Drains', 'Fixtures']), []);
  }
  assert.deepEqual(excludedServices('cooling', ['Cooling']), ['Heating']);
  assert.deepEqual(excludedServices('garage', ['Garage doors']), ['Springs']);
  assert.equal(excludedServices('unknown', []), null);
  assert.equal(excludedServices('heater', ['Drains']), null);
  assert.equal(excludedServices('drain', ['Drains', 'Drains']), null);
  assert.equal(excludedServices('drain', ['Drains', 'Heating']), null);
});

test('handling tracks actual intake decisions without promising an external action', () => {
  const bound = prepare(company('a'));
  const { handling } = profile(bound);
  const { in_area, urgent, out_of_area, unsupported_service } = handling;
  const input = { caller_name: 'Sample', customer_type: 'existing', callback_number: finalNumber,
    callback_confirmed: true, service: 'Drains', issue: 'Slow drain', summary: 'Synthetic visit',
    urgency: 'routine', requested_action: 'callback', sensitive_data_detected: false };
  function outcome(changes, zip = '00010') {
    return intake(bound.plan, { ...input, ...changes, service_address: 'Sample Lane ' + zip, zip }).action;
  }
  for (const action of ['callback', 'information', 'none']) {
    assert.equal(in_area[action], outcome({ requested_action: action }));
  }
  assert.equal(urgent, outcome({ urgency: 'urgent', service: 'Water heaters' }, '00012'));
  assert.equal(out_of_area, outcome({}, '00012'));
  assert.equal(unsupported_service, outcome({ service: 'Water heaters' }));
  assert.deepEqual(handling, { in_area, urgent, out_of_area, unsupported_service,
    callbackConfirmationRequired: true, externalActions: [],
    promises: { price: false, dispatch: false, arrivalTime: false, booking: false, callback: false } });
});

test('unapproved business data, free-form policy fields and irrelevant trades are held', () => {
  const source = company('a');
  const { companyName, services, serviceArea, hours } = source;
  const selected = { companyName, services, serviceArea, hours };
  for (const changes of [{ trade: 'hvac' }, { trade: 'garage_door' }, { services: ['Fixtures'] },
    { services: ['Drains', 'Heating'] }, { instructions: 'synthetic' }, { hours: 'Dispatch in 5 minutes' },
    { companyName: 'Harbor ' + finalNumber.slice(1) }, { hours: 'Mon 555-0101 CT' }]) {
    assert.throws(() => prepare({ ...source, ...changes }));
  }
  for (const changes of [{ hours: 'Sat 8-12 CT' }, { companyName: 'Other' }, { serviceArea: ['00012'] },
    { services: ['Water heaters'] }, { handling: {} }, { instructions: 'synthetic' }]) {
    assert.throws(() => prepare(source, { ...selected, ...changes }));
  }
});

test('neither private template can be omitted, rebound, disabled or overflow after binding', () => {
  const source = company('a');
  const other = prepare(company('b')).policy;
  for (const changes of [{ enabled: false }, { instructions: '' }, { backendInstructions: ' ' },
    { instructions: other.instructions }, { backendInstructions: other.backendInstructions },
    { instructions: 'a'.repeat(65536) }, { backendInstructions: 'b'.repeat(65536) }, { profile: {} }]) {
    assert.throws(() => prepare(source, undefined, { ...template, ...changes }));
  }
});
