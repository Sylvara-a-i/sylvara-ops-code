'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { launchOperationKey } = require('../launch-catch-handoff');
const { createJournal } = require('./journal');
const { directVisit, deliveryVisit } = require('./visit');
const { prepareHandsetCheck, handsetReview } = require('./handset');
const { fixture, disputed, finalNumber, NOW } = require('./test-fixture');
const { split } = require('./split-fixture');

function setup(timing, backendTerms) {
  const f = fixture('a', undefined, { mode: 'qualification', handset: true, timing, backendTerms });
  const { state, options } = f;
  const { keySecret, selector } = options;
  const s = split(f);
  const journal = createJournal({ effects: f.db.open(), keySecret, release: s.settings.release });
  const permit = journal.seal('permit', selector.projectId, selector.operator, selector.revision);
  async function read(name) {
    const { callKey } = await journal.read('visit', permit);
    if (name === 'request') {
      const { route } = directVisit(options).plan;
      return journal.read(name, launchOperationKey(keySecret, route.binding, route.journeyId));
    }
    return journal.read(name, callKey);
  }

  async function connect(t) {
    await s.dial();
    const worker = s.render();
    t.after(() => worker.shutdown());
    assert.equal((await s.incoming(worker)).status, 204);
    await s.screen();
  }

  async function draft(number = disputed) {
    state.at = NOW + 15000;
    return f.tool(1, false, { callback_number: number, callback_confirmed: false });
  }

  async function correction(number = finalNumber) {
    state.at = NOW + 19000;
    return f.tool(2, false, { callback_number: number, callback_confirmed: false });
  }

  function key(change) {
    state.at = NOW + 21000;
    return f.send('transport.dtmf.received', { event: '2', ...change });
  }

  async function finish() {
    state.at = NOW + 22000;
    assert.equal(await f.tool(3, true), 'received');
    state.at = NOW + 32000;
    assert.equal(await f.close(), 'closed');
    await s.finishCarrier();
  }

  return { ...s, read, connect, draft, correction, key, finish, journal, permit };
}

test('the independent correction is private to one approved fictional phone visit', () => {
  const { f, settings } = setup();
  const { selector, keySecret, carrier } = f.options;
  const prepare = (a, b) => prepareHandsetCheck(keySecret, selector.revision, a, b);
  const check = prepare(disputed, finalNumber);
  assert.ok(Object.isFrozen(check));
  assert.deepEqual(Object.keys(check), ['first', 'last', 'timing']);
  assert.equal(check.timing, 'independent');
  assert.throws(() => prepareHandsetCheck(keySecret, selector.revision, disputed, finalNumber, 'infer'));
  const held = { ...carrier, handset: { ...check, timing: 'hold' } };
  assert.notEqual(directVisit({ ...f.options, carrier: held }).release, settings.release);
  assert.throws(() => handsetReview({ handset: { ...check, timing: 'infer' } }, 'qualification'));
  assert.deepEqual(handsetReview({ handset: check }, 'qualification').handset, check);
  assert.equal(JSON.stringify(check).includes(finalNumber), false);
  assert.throws(() => prepare(finalNumber, finalNumber));
  assert.throws(() => prepare(disputed, '+12035550104'));
  assert.throws(() => prepare(disputed, '+13035550101'));
  assert.throws(() => prepare(disputed, '+12025550204'));
  assert.throws(() => handsetReview({ handset: check }, 'alias'));
  assert.throws(() => handsetReview({ handset: check }, 'dedicated'));
  assert.throws(() => handsetReview({ handset: { ...check, other: true } }, 'qualification'));
  assert.throws(() => handsetReview({ handset: { ...check, last: check.first } }, 'qualification'));
  assert.equal(deliveryVisit(f.delivery).release, settings.release);
  const { handset, ...ordinary } = carrier;
  assert.deepEqual(handset, check);
  assert.notEqual(directVisit({ ...f.options, carrier: ordinary }).release, settings.release);
  assert.equal(settings.policy.handsetCheck, true);
  for (const privateValue of [check.first, check.last, disputed, finalNumber]) {
    assert.equal(JSON.stringify(settings.policy).includes(privateValue), false);
  }
});

test('one inbound acknowledgment of a corrected draft yields one independently timed request after restart', async t => {
  const s = setup();
  const { f, state, read, actions, authority } = s;
  await s.connect(t);
  assert.equal(await s.draft(), 'received');
  assert.equal(await s.correction(), 'received');
  const replay = { event_id: 'repeat' };
  assert.equal(await s.key(replay), 'acknowledged');
  assert.equal(await s.key(replay), 'replay');
  const mark = await read('handset');
  assert.equal(mark.confirmedAt, NOW + 21000);
  assert.deepEqual(Object.keys(mark).sort(), ['admissionKey', 'confirmedAt', 'draft', 'event', 'session']);
  const messages = actions.filter(row => row.action === 'handset');
  assert.equal(messages.length, 1);
  assert.deepEqual(Object.keys(messages[0].payload).sort(), ['eventId', 'instance', 'sessionId']);
  await s.finish();

  state.missing = true;
  assert.equal(await authority().settle(), 'held');
  state.missing = false;
  for (const change of [
    { callbackNumber: disputed }, { admissionKey: 'other' }, { sessionKey: 'other' }, { callKey: 'other' },
    { status: 'callback_preselected' }, { status: 'final_confirmed' }, { confirmedAt: NOW + 21000 }, { connectedAtMs: NOW + 22000 },
    { closedAtMs: NOW + 21000 },
  ]) {
    state.confirmed = change;
    assert.equal(await authority().settle(), 'held');
    assert.equal(f.count('request'), 0);
  }
  state.confirmed = {};
  assert.equal(await authority().settle(), 'stored');
  assert.equal(await authority().settle(), 'reconciled');
  assert.equal(f.count('request'), 1);
  assert.equal(state.messages.length, 0);
  assert.equal((await read('final')).facts.callbackNumber, finalNumber);
  state.grant.handsetApproved = false;
  assert.equal(await authority().settle(), 'held');
});

test('only a fresh qualification binds both standard tier and the operator-supplied maximum', () => {
  const { f, settings, render } = setup('hold');
  const { policy } = f.options;
  const selected = { ...policy, backendServiceTier: 'default', backendMaxOutputTokens: 32 };
  for (const patch of [{ backendServiceTier: 'default' }, { backendMaxOutputTokens: 32 },
    { ...selected, backendServiceTier: 'auto' }, { ...selected, backendServiceTier: 'priority' },
    ...[15, 16.5, null, '32', Number.MAX_SAFE_INTEGER + 1]
      .map(backendMaxOutputTokens => ({ ...selected, backendMaxOutputTokens }))]) {
    assert.throws(() => directVisit({ ...f.options, policy: { ...policy, ...patch } }));
    assert.throws(() => render({ policy: { ...settings.policy, ...patch } }));
  }
  for (const mode of ['alias', 'dedicated']) assert.throws(() => fixture('a', undefined, { mode, backendTerms: selected }));
  const release = maximum => directVisit({ ...f.options,
    policy: { ...selected, backendMaxOutputTokens: maximum } }).release;
  assert.notEqual(release(16), settings.release);
  assert.notEqual(release(16), release(32));
});

test('a changed or legacy worker cannot use a qualification approved with different backend terms', async t => {
  const s = setup('hold', { backendServiceTier: 'default', backendMaxOutputTokens: 16 });
  const { backendMaxOutputTokens, backendServiceTier, ...previous } = s.settings.policy;
  await s.dial();
  const before = s.f.db.rows.size;
  for (const policy of [previous, { ...s.settings.policy, backendMaxOutputTokens: 32 }]) {
    const worker = s.render({ policy });
    t.after(() => worker.shutdown());
    await s.incoming(worker);
    assert.equal(s.state.requests.length, 0);
    assert.equal(s.f.db.rows.size, before);
  }
});

test('the cold terminal reader refuses impossible or unapproved cost summaries before a write', async t => {
  const s = setup('hold', { backendServiceTier: 'default', backendMaxOutputTokens: 16 });
  await s.connect(t);
  const identity = s.actions.find(action => action.action === 'attach').payload;
  const terminal = { ...identity, eventId: 'terminal', reason: 'remote_hangup', verified: true, usageSeconds: 20,
    backendTokens: { inputTokens: 40, outputTokens: 24 } };
  assert.equal(await s.run('terminal', terminal), 'held');
  const summary = { status: 'matched', responseCount: 2, peakOutputTokens: 12 };
  for (const change of [{ status: 'billed' }, { responseCount: -1 }, { responseCount: 0 },
    { responseCount: 1.5 }, { responseCount: 3000 }, { peakOutputTokens: 11 }, { peakOutputTokens: 17 },
    { peakOutputTokens: 25, status: 'held' }, { peakOutputTokens: null }, { responseId: 'extra' }]) {
    assert.equal(await s.run('terminal', { ...terminal, backendCost: { ...summary, ...change } }), 'held');
  }
  assert.equal(await s.run('terminal', { ...terminal, verified: false, backendCost: summary }), 'held');
  assert.equal(await s.read('terminal'), null);
});

test('a supplier terms discrepancy preserves the corrected request and keeps cost evidence private', async t => {
  for (const change of ['none', 'missing', 'different', 'close']) {
    const terms = { backendServiceTier: 'default', backendMaxOutputTokens: 32 };
    const s = setup('hold', terms);
    const { f, state, read, authority } = s;
    await s.connect(t);
    const backend = state.snapshot.delegation.responses;
    assert.equal(backend.max_output_tokens, 32);
    assert.equal(backend.service_tier, 'default');
    state.responseTerms = { model: backend.model, service_tier: 'default', max_output_tokens: 32 };
    assert.equal(await s.draft(), 'received');
    const original = state.responseTerms;
    if (change === 'missing') state.responseTerms = {};
    if (change === 'different') state.responseTerms = { ...original, service_tier: 'priority' };
    assert.equal(await s.correction(), 'received');
    state.responseTerms = original;
    assert.equal(await s.key(), 'acknowledged');
    if (change === 'close') {
      state.snapshot = structuredClone(state.snapshot);
      delete state.snapshot.delegation.responses.max_output_tokens;
    }
    await s.finish();
    const terminal = await read('terminal');
    assert.equal(terminal.verified, true);
    assert.deepEqual(terminal.backendCost, { responseCount: 6, peakOutputTokens: 3,
      status: change === 'none' ? 'matched' : 'held' });
    assert.equal(await authority().settle(), 'stored');
    assert.equal(await authority().settle(), 'reconciled');
    const request = await read('request');
    assert.equal(request.usage.billable, false);
    assert.equal(Object.hasOwn(request.usage, 'backendCost'), false);
    assert.equal(f.count('request'), 1);
    assert.equal(state.messages.length, 0);
  }
});

test('a cold control host refuses contradictory supplier counters before reserving the terminal', async t => {
  const s = setup('hold');
  await s.connect(t);
  const identity = s.actions.find(action => action.action === 'attach').payload;
  const usage = { inputTokens: 20, outputTokens: 2, cachedInputTokens: 7, cacheWriteTokens: 5 };
  assert.equal(await s.run('terminal', { ...identity, eventId: 'terminal', reason: 'remote_hangup',
    usageSeconds: 20, verified: true, backendTokens: usage,
    backendCost: { status: 'matched', responseCount: 1, peakOutputTokens: 2 } }), 'held');
  for (const backendTokens of [
    null,
    { ...usage, cachedInputTokens: -1 }, { ...usage, cacheWriteTokens: 14 },
    { ...usage, cacheWrite30mTokens: 2 }, { ...usage, cacheWrite30mTokens: 3, cacheWrite12hTokens: 1 },
    { ...usage, extra: 'discard' }, { inputTokens: 20, outputTokens: 2, cacheWriteTokens: 0 },
  ]) {
    assert.equal(await s.run('terminal', { ...identity, eventId: 'terminal', reason: 'remote_hangup',
      usageSeconds: 20, verified: true, backendTokens }), 'held');
  }
  assert.equal(await s.read('terminal'), null);
  assert.equal(s.f.count('request'), 0);
});

test('a preapproved unmeasured phone check saves the request while explicitly withholding usage', async t => {
  const s = setup('hold');
  const { f, state, read, authority } = s;
  state.inputTokenDetails = { cached_tokens: 2, cache_write_tokens: 3,
    cache_write_tokens_details: { ttl_30m_tokens: 2, ttl_12h_tokens: 1 }, unrelated: 'discard' };
  const expected = { release: s.settings.release, revision: f.options.selector.revision };
  const originalReader = f.options.readConfirmation;
  const queries = [];
  f.options.readConfirmation = (target, signal) => {
    queries.push(target);
    return originalReader(target, signal);
  };
  await s.connect(t);
  assert.equal(await s.draft(), 'received');
  assert.equal(await s.correction(), 'received');
  assert.equal(await s.key(), 'acknowledged');
  await s.finish();

  const original = state.grant.handset;
  state.grant.handset = { ...original, timing: 'independent' };
  assert.equal(await authority().settle(), 'held');
  state.grant.handset = original;
  state.missing = true;
  assert.equal(await authority().settle(), 'held');
  state.missing = false;
  for (const change of [
    { status: 'media_observed' }, { connectedAtMs: NOW + 12500 }, { closedAtMs: NOW + 31500 },
    { release: 'another-release' }, { revision: 'another-visit' }, { callKey: 'unverified' },
    { status: 'final_confirmed' }, { callbackNumber: disputed }, { admissionKey: 'other' }, { sessionKey: 'other' },
  ]) {
    state.confirmed = change;
    assert.equal(await authority().settle(), 'held');
    assert.equal(f.count('request'), 0);
  }
  state.confirmed = {};
  assert.equal(await authority().settle(), 'stored');
  assert.equal(await authority().settle(), 'reconciled');
  assert.ok(queries.length > 0);
  for (const query of queries) {
    assert.ok(Object.isFrozen(query));
    assert.deepEqual(query, expected);
  }
  const { usage } = await read('request');
  assert.equal(usage.status, 'held');
  assert.equal(usage.billable, false);
  assert.equal(usage.supplierSeconds, 20);
  // Each of the three calls to the tool also resumed the backend once.
  assert.deepEqual(usage.backendTokens, { inputTokens: 42, outputTokens: 18, cachedInputTokens: 12,
    cacheWriteTokens: 18, cacheWrite30mTokens: 12, cacheWrite12hTokens: 6 });
  assert.deepEqual(usage.backendTokens, (await read('terminal')).backendTokens);
  for (const field of ['durationMs', 'connectedAtMs', 'closedAtMs']) assert.equal(Object.hasOwn(usage, field), false);
  assert.equal(f.count('request'), 1);
  assert.equal(state.messages.length, 0);
});

test('an unmeasured test refuses a final arriving inside the carrier end second', async t => {
  const s = setup('hold');
  await s.connect(t);
  assert.equal(await s.draft(), 'received');
  assert.equal(await s.correction(), 'received');
  assert.equal(await s.key(), 'acknowledged');
  s.state.at = NOW + 32000;
  assert.equal(await s.f.tool(3, true), 'received');
  assert.equal(await s.f.close(), 'closed');
  await s.finishCarrier();
  assert.equal(await s.authority().settle(), 'held');
  assert.equal(s.f.count('request'), 0);
});

// Pause the synthetic writer once the final revision exists but before
// control has returned to the worker that owns the restricted intake.
function afterReservation(s, action) {
  const { state } = s.f.db;
  state.pauseAction = 'call_progress';
  state.pauseCommand = async () => {
    if (!await s.read('revision/3')) return;
    state.pauseAction = null;
    await action();
  };
}

test('a veto or lost authority during the last reservation keeps the final intake out of storage', async t => {
  for (const fault of ['revoked', 'control_stop', 'stop', 'denied', 'unreadable', 'ended', 'late', 'expired']) {
    const s = setup();
    const { f, state, journal, permit, read } = s;
    await s.connect(t);
    assert.equal(await s.draft(), 'received');
    assert.equal(await s.correction(), 'received');
    assert.equal(await s.key(), 'acknowledged');
    const { callKey } = await journal.read('visit', permit);
    const approval = f.options.readApproval;
    let paused = false;
    f.options.readApproval = (...args) => {
      if (paused && fault === 'unreadable') throw new Error('Unavailable.');
      return approval(...args);
    };
    afterReservation(s, async () => {
      paused = true;
      if (fault === 'denied') state.approval = false;
      if (fault === 'expired') state.at = s.settings.expiresAt;
      if (fault === 'late') state.at += f.options.timeoutMs;
      if (fault === 'ended') await s.carrier('closed', { CallStatus: 'completed', CallDuration: '22' });
      if (['revoked', 'control_stop', 'stop'].includes(fault)) {
        await journal.record(fault, fault === 'revoked' ? permit : callKey, true);
      }
    });
    state.at = NOW + 22000;
    const status = await f.tool(3, true);
    assert.ok(paused, fault);
    assert.ok(await read('final') === null, fault);
    assert.equal(status, 'hold', fault);
    const reservation = await read('revision/3');
    assert.ok(reservation?.terminal && await journal.read('tool', reservation.event) === callKey);
    state.approval = true;
    f.options.readApproval = approval;
    const last = s.actions.filter(row => row.action === 'tool').at(-1);
    assert.equal(await s.run('tool', last.payload), 'held', fault);
    assert.ok(await read('final') === null, fault);
    assert.equal(f.count('request') + state.messages.length, 0);
  }
});

test('a slow reservation cannot backdate a handset final across the carrier end second', async t => {
  const s = setup('hold');
  await s.connect(t);
  assert.equal(await s.draft(), 'received');
  assert.equal(await s.correction(), 'received');
  assert.equal(await s.key(), 'acknowledged');
  afterReservation(s, () => { s.state.at += 100; });
  s.state.at = NOW + 31900;
  assert.equal(await s.f.tool(3, true), 'received');
  assert.equal((await s.read('final')).at, NOW + 32000);
  assert.equal(await s.f.close(), 'closed');
  await s.finishCarrier();
  assert.equal(await s.authority().settle(), 'held');
  assert.equal(s.f.count('request'), 0);
});

test('an acknowledgment before the corrected draft cannot be recycled for later words', async t => {
  const s = setup();
  await s.connect(t);
  assert.equal(await s.draft(), 'received');
  assert.equal(await s.key(), 'hold');
  assert.equal(await s.read('handset'), null);
});

test('a new delegation blocks the handset key before the first response starts', async t => {
  const s = setup();
  await s.connect(t);
  await s.draft();
  await s.correction();
  const work = s.f.send('session.delegation.created', { delegation: { id: 'check', target: 'responses' } });
  const key = s.key();
  assert.equal(await work, 'pending');
  assert.equal(await key, 'hold');
  assert.equal(await s.read('handset'), null);
});

test('the key follows the ordered delegation frames even when the socket does not await them', async t => {
  for (const completed of [false, true]) {
    const s = setup();
    await s.connect(t);
    assert.equal(await s.draft(), 'received');
    assert.equal(await s.correction(), 'received');
    const send = (type, response) => s.f.send('response.event', { delegation_id: 'check', event: { type, response } });
    const started = send('response.created', { id: 'readback' });
    if (completed) assert.equal(await started, 'pending');
    const previous = completed ? send('response.completed', {
      id: 'readback', status: 'completed', usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    }) : started;
    const key = s.key();
    assert.equal(await previous, completed ? 'completed' : 'pending');
    assert.equal(await key, completed ? 'acknowledged' : 'hold');
    assert.equal(Boolean(await s.read('handset')), completed);
    assert.equal(s.f.count('request'), 0);
  }
});

test('withdrawal after the key still blocks the final request', async t => {
  const s = setup();
  await s.connect(t);
  assert.equal(await s.draft(), 'received');
  assert.equal(await s.correction(), 'received');
  assert.equal(await s.key(), 'acknowledged');
  s.state.at = NOW + 22000;
  assert.equal(await s.f.tool(3, false, {}, 'withdraw_consent'), 'hold');
  assert.equal(await s.read('final'), null);
  assert.equal(await s.authority().settle(), 'held');
  assert.equal(s.f.count('request'), 0);
  assert.equal(s.state.messages.length, 0);
});

test('early, missing, repeated, outgoing or unrelated keys cannot confirm a callback', async t => {
  for (const fault of ['early', 'missing', 'wrong', 'extra', 'initial', 'twice', 'outgoing', 'other', 'final', 'lost', 'issue', 'callback']) {
    const s = setup();
    const { f, state } = s;
    await s.connect(t);
    if (fault === 'initial') {
      assert.equal(await s.draft(finalNumber), 'hold');
    } else if (fault === 'early') {
      assert.equal(await s.key(), 'hold');
    } else {
      assert.equal(await s.draft(), 'received');
      if (fault === 'callback') {
        assert.equal(await s.correction(disputed), 'hold');
        assert.equal(await s.read('revision/2'), null);
        continue;
      }
      assert.equal(await s.correction(), 'received');
      if (fault === 'missing') {
        state.at = NOW + 22000;
        assert.equal(await f.tool(3, true), 'hold');
      } else if (['final', 'issue'].includes(fault)) {
        assert.equal(await s.key(), 'acknowledged');
        state.at = NOW + 22000;
        const changes = fault === 'issue' ? { issue: 'Other request' } : { callback_number: disputed };
        assert.equal(await f.tool(3, true, changes), 'hold');
      } else {
        if (fault === 'lost') state.lostAction = 'handset';
        if (fault === 'twice') assert.equal(await s.key(), 'acknowledged');
        const change = { wrong: { event: '1' }, extra: { field: 'unexpected' },
          outgoing: { type: 'transport.dtmf.sent' }, other: { session_id: 'live_other' } }[fault];
        assert.equal(await s.key(change), 'hold');
      }
    }
    assert.equal(f.count('request'), 0);
    assert.equal(await s.read('final'), null);
    assert.equal(state.messages.length, 0);
  }
});
