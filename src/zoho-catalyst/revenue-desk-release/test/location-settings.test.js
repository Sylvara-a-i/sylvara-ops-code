'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { createLocationSettings } = require('../lib/location-settings');
const { createLocationPage } = require('../lib/location-page');

const binding = { environment: 'development', profile: 'launch_v1', companyId: 'alpha',
  agentId: 'agent-A', configurationVersion: 'c1', destinationId: 'office-A' };
const origin = 'https://operator.invalid';
const actor = 'a'.repeat(64);
const formToken = 'b'.repeat(64);

function configuration(locationId = 'north') {
  const all = { hours: 'After hours', area: 'North', services: ['Leaks', 'Drains'],
    newCaller: 'callback', existingCaller: 'callback', callbackFallback: false };
  return { binding, locationId, name: 'Example Plumbing', office: 'North desk', templateVersion: 't1',
    options: [all, { ...all, existingCaller: 'warm_transfer', callbackFallback: true },
      { ...all, hours: 'Weekends', newCaller: 'warm_transfer' }] };
}

function setup(tweaks = {}) {
  const plan = createLocationSettings(configuration());
  const { key } = plan;
  const rows = [plan.initial(0, actor, 50)];
  const envelope = { ...key, observedAt: 100, validUntil: 5000 };
  const auth = { ...envelope, actor, formToken, permission: 'edit' };
  const editor = plan.editor({
    authorize: async () => [auth],
    readDraft: async () => [{ ...envelope, current: rows.at(-1), previous: rows.at(-2) ?? null }],
    append: async ({ expected, next }) => {
      if (rows.at(-1).ruleVersion === expected) rows.push(next);
      throw new Error('Lost acknowledgment');
    },
    now: () => 100,
    ...tweaks,
  });
  const page = createLocationPage({ editor, origin });
  const choose = (option, ruleVersion = rows.at(-1).ruleVersion) =>
    ({ formToken, ruleVersion, option: String(option) });
  const submit = (form, more) => page({ method: 'POST', origin, contentType: 'application/x-www-form-urlencoded',
    body: Buffer.from(new URLSearchParams(form).toString()), ...more });
  return { editor, page, rows, choose, submit, plan, auth };
}

test('private page binds one location, reconciles a lost receipt and restores by appending', async () => {
  const { page, rows, choose, submit } = setup();
  const first = await page({ method: 'GET' });
  assert.equal(first.status, 200);
  assert.match(first.body, /Example Plumbing/);
  const sheet = first.body.match(/<style>([^]*?)<\/style>/)[1];
  const hash = createHash('sha256').update(sheet).digest('base64');
  assert.ok(first.headers['Content-Security-Policy'].includes("'sha256-" + hash + "'"));
  assert.match(first.headers['Cache-Control'], /no-store/);
  assert.equal(first.headers['Referrer-Policy'], 'same-origin');
  assert.ok(!first.body.includes(actor) && !first.body.includes(binding.destinationId));
  const change = choose(1);
  const second = await submit(change);
  assert.equal(second.status, 200);
  assert.match(second.body, /New version saved/);
  assert.match(second.body, /Restore as new version/);
  assert.equal((await submit(change)).status, 409);
  assert.match((await submit(choose(1))).body, /No new version was created/);
  assert.match((await submit(choose(0))).body, /Version 3/);
  assert.deepEqual(rows.map(r => [r.sequence, r.option, r.action]),
    [[1, 0, 'initial'], [2, 1, 'change'], [3, 0, 'restore']]);
  assert.equal(rows[2].previous, rows[1].ruleVersion);
  assert.notEqual(rows[2].ruleVersion, rows[0].ruleVersion);
});

test('a location or approved catalog change cannot move a draft to the new selection', async () => {
  const { editor, choose, rows, plan } = setup();
  const original = configuration();
  const saved = plan.initial(1, actor, 50);
  for (const other of [configuration('south'), { ...original, templateVersion: 't2' },
    { ...original, options: original.options.slice().reverse() },
    { ...original, binding: { ...binding, companyId: 'beta' } }]) {
    const second = createLocationSettings(other);
    const pin = second.initial(1, actor, 50);
    assert.notEqual(pin.ruleVersion, saved.ruleVersion);
    assert.equal((await editor.save(choose(1, pin.ruleVersion))).view.message, 'stale');
    assert.throws(() => second.office({ approved: saved, now: () => 51, readReview() {}, readRelease() {} }));
  }
  assert.equal(rows.length, 1);
});

test('a single compare-and-append winner owns the next version', async () => {
  const { editor, choose, rows } = setup();
  const outcomes = await Promise.all([editor.save(choose(1)), editor.save(choose(2))]);
  assert.equal(rows.length, 2);
  assert.equal(outcomes.filter(r => r.view?.message === 'saved').length, 1);
  assert.equal(outcomes.filter(r => r.status === 'unconfirmed' || r.view?.message === 'stale').length, 1);
});

test('form fields cannot change the actor, scope, order or origin', async () => {
  const { submit, choose, rows, editor } = setup();
  const valid = choose(1);
  for (const body of [{ ...valid, option: '01' }, { ...valid, option: '3' }, { ...valid, actor },
    { ...valid, companyId: 'beta' }, { ...valid, formToken: actor }, { ...valid, ruleVersion: '' },
    { ...valid, option: -1 }, { ...valid, option: '\n1' }]) {
    assert.equal((await submit(body)).status, 403);
  }
  for (const more of [{ method: 'PUT' }, { origin: 'https://elsewhere.invalid' }, { origin: null }, { origin: 'null' },
    { contentType: 'text/plain' }, { body: Buffer.alloc(257) },
    { body: Buffer.from(new URLSearchParams(valid) + '&option=0') }]) {
    assert.equal((await submit(valid, more)).status, 403);
  }
  assert.throws(() => createLocationPage({ editor, origin: 'http://elsewhere.invalid' }));
  assert.equal((await editor.save()).status, 'unavailable');
  assert.equal(rows.length, 1);
});

test('check permission before writing and again before revealing the latest draft', async () => {
  for (const revoke of [1, 2, 3]) {
    let checks = 0;
    const { auth, rows, editor, choose } = setup({
      authorize: async () => ++checks === revoke ? [] : [auth],
    });
    const result = await editor.save(choose(1));
    assert.equal(result.status, revoke < 3 ? 'unavailable' : 'unconfirmed');
    assert.equal(rows.length, revoke < 3 ? 1 : 2);
    assert.equal(result.view, undefined);
  }
});

test('uncertain writes, expired authorization and ambiguous or altered history never show success', async () => {
  let attempts = 0;
  const { submit, choose, rows, auth, editor } = setup({ append: async () => { attempts++; } });
  const lost = await submit(choose(1));
  assert.equal(lost.status, 409);
  assert.match(lost.body, /Save unconfirmed/);
  assert.doesNotMatch(lost.body, /Example Plumbing|<form/);
  assert.equal(attempts, 1);
  rows[0] = { ...rows[0], option: 1 };
  assert.equal((await editor.open()).status, 'unavailable');
  for (const authorize of [async () => [auth, auth], async () => [{ ...auth, validUntil: 100 }],
    async () => [{ ...auth, permission: 'read' }], async () => [{ ...auth, scope: actor }]]) {
    assert.equal((await setup({ authorize }).editor.open()).status, 'unavailable');
  }
  for (const readDraft of [async () => [], async () => [null, null], async () => { throw new Error('Private'); }]) {
    assert.deepEqual(await setup({ readDraft }).editor.open(), { status: 'unavailable' });
  }
});

test('the approved presets are fixed and cannot carry a prompt, destination or malformed service list', () => {
  const value = configuration();
  const base = value.options[0];
  for (const option of [{ ...base, prompt: 'other' }, { ...base, destination: 'other' }, { ...base, name: 'other' },
    { ...base, services: ['Leaks', 'Leaks'] }, { ...base, hours: 'bad\nline' }, { ...base, services: Array(1) },
    { ...base, existingCaller: 'route' }, { ...base, callbackFallback: true }]) {
    assert.throws(() => createLocationSettings({ ...value, options: [option] }));
  }
  assert.throws(() => createLocationSettings({ ...value, options: [base, base] }));
  assert.throws(() => createLocationSettings({ ...value, binding: { ...binding, environment: 'production' } }));
});


function releaseCase(option = 0) {
  const { plan, rows } = setup();
  const approved = option === 0 ? rows[0] : plan.initial(option, actor, 50);
  const intake = { callbackNumber: '+12025550143', issue: 'fixture', serviceAddress: 'fixture' };
  const key = { binding, operationKey: 'launch_' + '1'.repeat(64), payloadDigest: 'f'.repeat(64) };
  const request = { ...key, intake };
  const release = { ...plan.key, ruleVersion: approved.ruleVersion, status: 'active', observedAt: 100, validUntil: 105 };
  const warm = { transferDestinationId: binding.destinationId, transferApproved: true, nextAction: 'warm_transfer' };
  const decision = { ...key, ruleVersion: approved.ruleVersion, observedAt: 100, validUntil: 105, service: 'active',
    activationVerified: true, permission: 'current', customer: 'existing', coverage: 'eligible', serviceSupported: true,
    callbackConfirmed: true, consentVerified: true, confirmedCallbackNumber: intake.callbackNumber, urgency: 'routine',
    office: 'available', officeDestinationId: binding.destinationId, nextAction: 'callback', transfer: 'unattempted',
    callbackApproved: true, callbackQueueMonitored: true, ...(option === 1 ? warm : {}) };
  const match = { scope: plan.key.scope, hours: option === 2 ? 'Weekends' : 'After hours',
    area: 'North', serviceName: 'Leaks', decision };
  const parameters = { approved, readRelease: async () => [release], now: () => 100, readReview: async () => match };
  return { plan, request, release, warm, decision, match, parameters };
}

test('a new draft cannot change a pinned call, and a new release cannot silently take over that call', async () => {
  const { plan, request, release, match, parameters } = releaseCase();
  const { editor, rows, choose } = setup();
  const policy = plan.office(parameters);
  const result = await policy.resolveEligibility(request);
  assert.equal(result.status, 'eligible_normal_intake');
  assert.equal(result.ruleVersion, rows[0].ruleVersion);
  assert.equal((await editor.save(choose(1))).view.version, 2);
  assert.deepEqual(await policy.resolveEligibility(request), result);
  release.ruleVersion = rows[1].ruleVersion;
  assert.equal(await policy.resolveEligibility(request), null);
  const second = plan.office({ ...parameters, approved: rows[1] });
  assert.equal((await second.review(request)).disposition, 'hold');
  Object.assign(match.decision, { ruleVersion: release.ruleVersion, nextAction: 'warm_transfer',
    transferDestinationId: binding.destinationId, transferApproved: true });
  assert.deepEqual(await second.review(request), { disposition: 'review_warm_transfer', eligibility: null });
});

test('a fresh release cannot authorize a cached routing decision from before this review', async () => {
  for (const option of [0, 1]) {
    const { plan, request, decision, parameters } = releaseCase(option);
    const policy = plan.office(parameters);
    for (const at of [49, 99]) {
      decision.observedAt = at;
      assert.deepEqual(await policy.review(request), { disposition: 'hold', eligibility: null });
    }
    decision.urgency = 'immediate_danger';
    assert.deepEqual(await policy.review(request), { disposition: 'safety_escalation', eligibility: null });
  }
});

test('a clock reset cannot authorize ordinary service before the pinned revision existed', async () => {
  const { plan, request, decision, release, parameters } = releaseCase();
  let clock = 100;
  const policy = plan.office({ ...parameters, now: () => clock });
  clock = 49;
  decision.observedAt = release.observedAt = clock;
  assert.deepEqual(await policy.review(request), { disposition: 'hold', eligibility: null });
});

test('a released location checks supported services, area, hours and the caller type before callback', async () => {
  const { plan, request, decision, match, parameters, warm } = releaseCase(1);
  const policy = plan.office(parameters);
  assert.equal((await policy.review(request)).disposition, 'review_warm_transfer');
  decision.customer = 'new';
  assert.equal(await policy.resolveEligibility(request), null);
  decision.nextAction = 'callback';
  assert.equal((await policy.resolveEligibility(request)).status, 'eligible_normal_intake');
  for (const mismatch of [{ hours: 'Weekends' }, { serviceName: 'Heating' }, { area: 'South' },
    { scope: actor }, { decision: { ...decision, consentVerified: false } },
    { decision: { ...decision, service: 'inactive' } }, { decision: { ...decision, ruleVersion: actor } }]) {
    const wrong = plan.office({ ...parameters, readReview: async () => ({ ...match, ...mismatch }) });
    assert.deepEqual(await wrong.review(request), { disposition: 'hold', eligibility: null });
  }
  Object.assign(decision, warm, { transfer: 'unavailable', callbackFallbackApproved: true, customer: 'existing' });
  assert.equal((await policy.review(request)).disposition, 'callback');
  decision.transfer = 'uncertain';
  assert.equal((await policy.review(request)).disposition, 'reconcile_transfer');
  match.serviceName = 'Heating';
  decision.urgency = 'immediate_danger';
  assert.deepEqual(await policy.review(request), { disposition: 'safety_escalation', eligibility: null });
});

test('a monitored queue alone cannot enable a fallback when the location did not approve it', async () => {
  const { plan, request, decision, parameters, warm } = releaseCase(2);
  const policy = plan.office(parameters);
  Object.assign(decision, warm, { customer: 'new', transfer: 'unavailable', callbackFallbackApproved: true });
  assert.deepEqual(await policy.review(request), { disposition: 'hold', eligibility: null });
});

test('the same release must still be active after independent office evidence arrives', async () => {
  const { plan, request, decision, release, parameters } = releaseCase(1);
  Object.assign(decision, { transfer: 'connected', transferAttemptId: 'attempt-A', connectedAt: 90 });
  const readAcceptance = async (key, signal) => {
    assert.equal(signal.aborted, false);
    return [{ ...key, transferDestinationId: binding.destinationId, connectedAt: 90, acceptedAt: 95, observedAt: 100,
      validUntil: 102, answeredBy: 'human', status: 'accepted', connection: 'active' }];
  };
  const run = overrides => plan.office({ ...parameters, readAcceptance, ...overrides }).review(request);
  assert.equal((await run()).disposition, 'human_accepted');
  for (const after of [[{ ...release, status: 'stopped' }], [{ ...release, scope: actor }],
    [{ ...release, catalog: actor }], [{ ...release, observedAt: 99 }], [release, release], []]) {
    let reads = 0;
    const outcome = await run({ readRelease: async () => ++reads === 1 ? [release] : after });
    assert.deepEqual(outcome, { disposition: 'hold', eligibility: null });
    assert.equal(reads, 2);
  }
  let clock = 100;
  let visits = 0;
  const result = await run({ now: () => clock, readRelease: async () => {
    if (++visits === 2) clock = 102;
    return [{ ...release, observedAt: clock }];
  } });
  assert.equal(result.disposition, 'hold');
});

test('invalid requests and expired host decisions stay private', async () => {
  const { page } = setup();
  for (const value of [null, undefined, { method: 'GET', body: {} }]) {
    assert.equal((await page(value)).status, 403);
  }
  let clock = 100;
  let writes = 0;
  const { auth, editor, choose } = setup({
    authorize: async () => {
      const row = { ...auth, observedAt: clock, validUntil: clock + 1 };
      clock++;
      return [row];
    },
    append: async () => { writes++; },
    now: () => clock,
  });
  assert.deepEqual(await editor.save(choose(1)), { status: 'unavailable' });
  assert.equal(writes, 0);
});
