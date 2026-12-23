'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { startSample } = require('../prospect-demo/role-play');
const { scenarios } = require('./visit-scenarios');
const { intake } = require('./telnyx-intake');
const { finalNumber } = require('./demo-fixture');

function follow(sample, ...choices) {
  let view = sample.view();
  for (const choice of choices) {
    assert.ok(Object.hasOwn(view.choices, choice), view.step + ' must offer ' + choice);
    view = sample.choose(choice);
    assert.equal(view, sample.view());
  }
  return view;
}

// Use distinct exercise windows without resetting the process-wide guards.
let now = 0;
function rehearsal(t) {
  t.mock.method(Date, 'now', () => now);
  return (...choices) => {
    now += 120_000;
    const sample = startSample();
    follow(sample, ...choices);
    return sample;
  };
}

test('the sample loads only the private fit exercise and the self-contained practice catalog', () => {
  const entry = require.cache[require.resolve('../prospect-demo/role-play')];
  assert.deepEqual(entry.children.map(child => child.filename).sort(),
    [require.resolve('./visit-scenarios'), require.resolve('../prospect-demo/fit')].sort());
  for (const child of entry.children) assert.equal(child.children.length, 0);
  assert.throws(() => startSample({ route: 'synthetic' }), /unavailable/);
});

test('the fictional opening requires a choice and only the example office sees the result', t => {
  const open = rehearsal(t);
  const sample = open();
  const notice = sample.view();
  assert.match(notice.message, /simulates an AI receptionist for fictional Harbor Plumbing/);
  assert.equal(notice.choices.drain, undefined);
  const offer = follow(sample, 'start', 'heater', 'inside', 'opening');
  assert.match(offer.message, /Friday afternoon water heater estimate/);
  assert.equal(offer.office, undefined);
  const result = follow(sample, 'accept');
  assert.deepEqual(result.office, { sample: true, reason: 'Water heater estimate', area: 'in_area',
    status: 'sample_selected', owner: 'Dispatcher',
    sampleWindow: 'Friday afternoon water heater estimate',
    next: 'Check the selected time with the office. No appointment is confirmed.' });
  assert.match(result.message, /Selected example only. Friday afternoon water heater estimate/);
  assert.match(result.message, /Nothing was booked or sent/);
  assert.ok(Object.isFrozen(result) && Object.isFrozen(result.choices) && Object.isFrozen(result.office));
  const swapped = follow(sample, 'again', 'drain', 'inside', 'opening', 'accept');
  assert.equal(swapped.office.sampleWindow, 'Friday morning drain visit');
  assert.doesNotMatch(JSON.stringify(swapped), /heater/);
});

test('callback-only practice keeps one dispatcher task through a fictional correction and never an appointment', t => {
  const open = rehearsal(t);
  const sample = open('start', 'drain', 'inside', 'callback');
  const first = sample.view();
  assert.equal(first.office.status, 'callback');
  assert.equal(first.office.owner, 'Dispatcher');
  assert.match(first.office.next, /No time is booked/);
  assert.equal(first.choices.accept, undefined);
  const corrected = follow(sample, 'correct');
  assert.equal(corrected.office.status, 'callback_corrected');
  assert.equal(corrected.office.reason, first.office.reason);
  assert.match(corrected.office.next, /Two calls, one request/);
  assert.match(corrected.office.next, /corrected number/);
  assert.equal(corrected.choices.correct, undefined);
  assert.doesNotMatch(JSON.stringify(follow(sample, 'end')), /callback|drain|corrected/i);
  const sales = open('start', 'sales').view();
  assert.equal(sales.office.status, 'flagged_review');
  assert.match(sales.office.next, /restore/i);
  assert.equal(sales.choices.correct, undefined);
});

test('the plumbing catalog and service boundary agree with the existing intake on fictional jobs', t => {
  const open = rehearsal(t);
  const plan = { services: [scenarios.drain.required, scenarios.heater.required], serviceArea: ['00010'] };
  function expected(service, zip) {
    return intake(plan, { caller_name: 'Sample', customer_type: 'new', callback_number: finalNumber,
      callback_confirmed: true, service, issue: 'Synthetic request', summary: 'Synthetic request',
      service_address: 'Sample Lane ' + zip, zip, urgency: 'routine', requested_action: 'callback',
      sensitive_data_detected: false }).fit;
  }
  for (const preset of ['drain', 'heater']) {
    const service = scenarios[preset].required;
    const outside = open('start', preset, 'outside').view().office;
    assert.equal(outside.status, expected(service, '00011'));
    const inside = open('start', preset, 'inside', 'full').view().office;
    assert.equal(inside.area, expected(service, '00010'));
  }
  assert.equal(open('start', 'fixtures').view().office.status, expected(scenarios.drain.extra, '00010'));
});

test('a full day, failed check, lost opening or declined time never produces a selected window', t => {
  const open = rehearsal(t);
  for (const [path, status] of [[['full'], 'full'], [['failed'], 'check_failed'],
    [['opening', 'changed'], 'conflict'], [['opening', 'decline'], 'declined']]) {
    const sample = open('start', 'drain', 'inside', ...path);
    const view = sample.view();
    assert.equal(view.office.status, status);
    assert.equal(view.office.owner, 'Dispatcher');
    assert.match(view.message, /Nothing was booked or sent/);
    assert.doesNotMatch(view.office.next, /Friday morning/);
    assert.equal(view.choices.accept, undefined);
    assert.equal(view.office.sampleWindow, undefined);
    const callback = follow(sample, 'callback');
    assert.equal(callback.office.status, 'callback');
    assert.equal(callback.office.reason, view.office.reason);
    assert.equal(callback.office.area, 'in_area');
    assert.equal(callback.office.sampleWindow, undefined);
    assert.equal(callback.choices.callback, undefined);
    assert.match(follow(sample, 'correct').message, /Two calls, one request/);
    const person = open('start', 'drain', 'inside', ...path, 'person').view();
    assert.equal(person.office.status, 'office_review');
    assert.equal(person.office.reason, view.office.reason);
    assert.equal(person.office.area, 'in_area');
    assert.equal(person.office.sampleWindow, undefined);
  }
});

test('a request for a person preserves only the job details already known to the office', t => {
  const open = rehearsal(t);
  for (const [path, reason, area] of [
    [[], 'Ask for a person', 'unchecked'],
    [['heater'], 'Water heater estimate', 'unchecked'],
    [['heater', 'inside'], 'Water heater estimate', 'in_area'],
    [['heater', 'inside', 'opening'], 'Water heater estimate', 'in_area'],
    [['heater', 'inside', 'opening', 'change'], 'Ask for a person', 'unchecked'],
  ]) {
    const sample = open('start', ...path, 'person');
    const view = sample.view();
    assert.equal(view.office.reason, reason);
    assert.equal(view.office.area, area);
    assert.equal(view.office.status, 'office_review');
    assert.match(view.message, /No transfer was made.*Nothing was booked or sent/);
    assert.equal(view.message.includes('Inside the service area'), area === 'in_area');
    assert.doesNotMatch(JSON.stringify(view), /Friday|sampleWindow|afternoon/);
    assert.doesNotMatch(JSON.stringify(follow(sample, 'end')), /heater|inside|in_area|Dispatcher/i);
    assert.equal(follow(sample, 'decline').step, 'closed');
  }
});

test('interruptions discard the earlier job and preserve unknown arrival and transfer status', t => {
  const open = rehearsal(t);
  const sample = open('start', 'drain', 'inside', 'opening');
  const existing = follow(sample, 'change', 'existing');
  assert.equal(existing.office.status, 'existing_visit');
  assert.match(existing.office.next, /Arrival time is unknown. No new request/);
  assert.doesNotMatch(JSON.stringify(existing), /drain/i);
  const person = follow(sample, 'again', 'heater', 'person');
  assert.equal(person.office.status, 'office_review');
  assert.match(person.office.next, /No transfer was made/);
  assert.equal(person.choices.again, undefined);
  assert.equal(sample.choose('accept').step, 'closed');
});

test('the owner discussion requires a separate affirmative choice after the role-play ends', t => {
  const open = rehearsal(t);
  assert.equal(open('start', 'existing').choose('discuss').step, 'closed');
  const sample = open('start', 'drain', 'inside', 'full');
  const permission = follow(sample, 'end');
  assert.equal(permission.step, 'permission');
  assert.match(permission.message, /role-play has ended/);
  assert.doesNotMatch(JSON.stringify(permission), /drain|Friday|office|after_hours/i);
  const closed = follow(sample, 'decline');
  assert.equal(closed.step, 'closed');
  assert.equal(sample.choose('discuss'), closed);
  assert.equal(open('start', 'existing', 'end').choose('after_hours').step, 'closed');
});

test('each free callback schedule needs its own check before the test can start', t => {
  const open = rehearsal(t);
  for (const [schedule, check] of [
    ['after_hours', /closing.*on-call team answers first.*reopening/],
    ['daytime', /office first.*busy.*unanswered.*separately/],
    ['both', /daytime overflow.*staff first.*Separately.*first after closing/],
    ['always_on', /first, day and night.*overflow/],
    ['custom_hours', /first.*inside and outside.*overnight/],
  ]) {
    for (const scheduling of ['office', 'software']) {
      const sample = open('start', 'existing', 'end', 'discuss');
      assert.equal(sample.view().step, 'coverage');
      assert.match(sample.view().message, /team, phones and software/);
      assert.equal(follow(sample, schedule).step, 'capacity');
      assert.equal(follow(sample, 'room').step, 'scheduling');
      const result = follow(sample, scheduling);
      assert.equal(result.step, 'test_fit');
      assert.equal(result.office, undefined);
      assert.match(result.message, /free test is optional and covers callbacks only/);
      assert.match(result.message, check);
      assert.match(result.message, scheduling === 'office' ? /return/ : /software/);
      assert.doesNotMatch(result.message, /paid|booked|approved|enrolled|activated/i);
      assert.deepEqual(Object.keys(result.choices), ['human', 'exit', 'real_service', 'emergency']);
      const manual = follow(sample, 'human');
      assert.equal(manual.step, 'closed');
      assert.match(manual.message, /Hand the device back.*Meeting scheduling is unavailable/);
      assert.match(manual.message, /No meeting was booked and no message was sent/);
      assert.equal(sample.choose('book'), manual);
    }
  }
});

test('covered, full or uncertain shops get no assumed gap or test recommendation', t => {
  const open = rehearsal(t);
  for (const [answers, result, prompt] of [
    [['covered'], 'wait', /Keep the current setup/], [['always_on', 'full'], 'wait', /room for more work/],
    [['unsure'], 'review', /already cover/], [['daytime', 'unsure'], 'review', /more work/],
    [['custom_hours', 'room', 'unsure'], 'review', /who returns calls/],
    [['both', 'room', 'unassigned'], 'review', /return calls and a backup/],
  ]) {
    const sample = open('start', 'existing', 'end', 'discuss', ...answers);
    const recommendation = sample.view();
    assert.equal(recommendation.step, result);
    assert.match(recommendation.message, prompt);
    assert.equal(recommendation.choices.office, undefined);
    assert.equal(recommendation.choices.room, undefined);
    assert.equal(recommendation.office, undefined);
    assert.doesNotMatch(recommendation.message, /free test|paid|before it starts/i);
    if (result === 'wait') {
      assert.equal(recommendation.choices.human, undefined);
      assert.equal(follow(sample, 'exit').step, 'closed');
      continue;
    }
    const manual = follow(sample, 'human');
    assert.equal(manual.step, 'closed');
    assert.match(manual.message, /No meeting was booked and no message was sent/);
  }
});

test('refusal, real service and emergency exits remain available in both conversations', t => {
  const open = rehearsal(t);
  for (const path of [[], ['start', 'heater', 'inside'], ['start', 'person', 'end', 'discuss']]) {
    for (const exit of ['exit', 'emergency', 'real_service']) {
      const sample = open(...path);
      const closed = follow(sample, exit);
      assert.equal(closed.step, 'closed');
      assert.deepEqual(closed.choices, {});
      if (exit === 'emergency') assert.match(closed.message, /emergency services directly/);
      if (exit === 'real_service') assert.match(closed.message, /local plumber directly/);
      assert.equal(sample.choose('start'), closed);
    }
  }
});

test('cross-system commands, malformed values and extra data close without being retained or echoed', t => {
  const open = rehearsal(t);
  for (const value of ['crm', 'calendar', 'tenant', 'lead', 'cooling', '__proto__', 'constructor', null,
    ['drain'], { toString() { throw new Error('Must never coerce this input'); } }]) {
    const closed = open('start').choose(value);
    assert.deepEqual(closed, { step: 'closed', message: 'Exercise ended. No action was taken.', choices: {} });
  }
  assert.equal(open('start').choose('heater', 'extra').step, 'closed');
  assert.equal(open('start', 'person', 'end', 'discuss').choose('calendar').step, 'closed');
});

test('a visible emergency or real service exit still directs the visitor at expiry', t => {
  const open = rehearsal(t);
  for (const [choice, message] of [['emergency', /emergency services directly/], ['real_service', /local plumber directly/]]) {
    const sample = open('start', 'drain');
    now += 120_000;
    const end = sample.choose(choice);
    assert.equal(end.step, 'closed');
    assert.match(end.message, message);
    assert.equal(sample.choose('start'), end);
  }
});

test('one active exercise expires at its deadline and cannot interfere with a successor', t => {
  const sample = rehearsal(t)('start', 'person', 'end', 'discuss');
  assert.throws(() => startSample(), /unavailable/);
  now += 119_999;
  assert.equal(sample.view().step, 'coverage');
  now++;
  const successor = startSample();
  assert.equal(sample.choose('after_hours').step, 'closed');
  assert.equal(successor.view().step, 'disclosure');
  assert.throws(() => startSample(), /unavailable/);
  now--;
  assert.equal(successor.view().step, 'closed');
});

test('changing the job consumes an attempt and rapid new starts are limited', t => {
  const sample = rehearsal(t)('start', 'drain', 'change', 'heater', 'change', 'drain');
  assert.equal(sample.view().choices.change, undefined);
  assert.equal(follow(sample, 'outside').choices.again, undefined);
  follow(sample, 'exit');
  for (let n = 0; n < 2; n++) follow(startSample(), 'exit');
  assert.throws(() => startSample(), /pause/);
  now += 60_000;
  follow(startSample(), 'exit');
});
