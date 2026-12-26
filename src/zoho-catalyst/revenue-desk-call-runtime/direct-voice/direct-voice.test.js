'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { renderTablet } = require('../sales-demo/development-tablet');
const { hangup, reject } = require('./twilio');
const { directVisit, deliveryVisit } = require('./visit');
const { createDirectHost, createDirectVoice, createVisitDelivery, createVisitAnalytics } = require('./index');
const { fixture, disputed, NOW, parent, finalNumber, pendingAssignment } = require('./test-fixture');
const { createEffectRows } = require('../sales-demo/catalyst-effect-records');

function visitReceipt(f, kind) {
  const { options, journal, permit } = pendingAssignment(f);
  const { callOperation } = createEffectRows(options.keySecret);
  return callOperation(options.effects.projectId, 'progress/direct_event', 'call_' + journal.seal('journal', kind, permit));
}

for (const first of ['carrier', 'session']) {
  test(first + ' closes first, one corrected request survives restart and appears on the original tablet', async () => {
    const f = fixture();
    const { state, scope, db, count } = f;
    assert.deepEqual(await f.read(), { revision: scope.revision, linkedUntil: NOW + 120000, request: null });
    db.state.lose = true;
    await f.corrected();
    if (first === 'carrier') await f.hangup();
    else assert.equal(await f.close(), 'closed');
    assert.equal(await f.voice().settle(), 'held');
    assert.equal(count('request'), 0);
    assert.equal((await f.read()).request, null);
    if (first === 'carrier') assert.equal(await f.close(), 'closed');
    else await f.hangup();
    await f.hangup();
    const results = await Promise.all([f.voice().settle(), f.voice().settle()]);
    assert.equal(results.filter(result => result === 'stored').length, 1);
    assert.equal(await f.voice().settle(), 'reconciled');
    assert.equal(db.state.attempts.filter(kind => kind === 'request').length, 1);
    assert.equal((await f.read()).request.callbackNumber, finalNumber);
    assert.deepEqual((await Promise.all([f.dispatch(), f.dispatch()])).sort(), ['accepted', 'replay']);
    assert.equal(state.messages.length, 1);
    const before = await f.read();
    assert.equal(before.delivery.status, 'accepted');
    assert.equal(before.delivery.sylvaraObservedAt, undefined);
    state.at += 10000;
    assert.equal(await f.receive(), state.at);
    assert.equal(await f.receive(), state.at);
    assert.equal(await f.dispatch(), 'replay');
    assert.deepEqual(['admission', 'request', 'notification', 'submission', 'alias_arrival'].map(count), [1, 1, 1, 1, 1]);
    assert.ok(!JSON.stringify([...db.rows.values()]).includes(disputed));
    const result = await f.read();
    assert.equal(result.revision, scope.revision);
    assert.equal(result.delivery.sylvaraObservedAt, state.at);
    const html = renderTablet({ ...result, visitRevision: result.revision, page: 'display', assignment: 'linked',
      now: state.at, visit: scope.visit });
    for (const value of [finalNumber, '15 Fiction Lane 00010', 'Slow drain', 'Received by Sylvara',
      'Demo mailbox only', 'Unconfirmed', 'Unverified']) assert.ok(html.includes(value), value);
    for (const value of [disputed, parent, state.hint, 'live_test', 'synthetic-workflow']) assert.ok(!html.includes(value));
    assert.equal(await f.read({ ...scope, operator: 'b'.repeat(64) }), null);
    state.active = false;
    assert.equal(await f.read(), null);
    assert.equal(await f.dispatch(), 'held');
  });
}

test('only the original admitted parent can mark a visit as having received its call', async () => {
  const f = fixture();
  assert.equal((await f.read()).callStarted, undefined);
  assert.equal(await f.post('inbound', { To: finalNumber }), reject);
  assert.equal((await f.read()).callStarted, undefined);
  await f.dial();
  assert.deepEqual(await f.read(), { revision: f.scope.revision, linkedUntil: NOW + 120000,
    request: null, callStarted: true });
  await f.post('closed', { CallStatus: 'completed', CallDuration: '11' });
  const closing = await f.read();
  assert.equal(closing.callStarted, undefined);
  assert.equal(closing.pendingEnd, 'end_reported');
  assert.equal(f.count('request') + f.count('notification'), 0);
});

test('a surviving request without its original call cannot reopen a waiting display', async () => {
  const f = fixture();
  await f.corrected();
  await f.close();
  await f.hangup();
  assert.equal(await f.voice().settle(), 'stored');
  assert.ok(f.db.rows.delete(visitReceipt(f, 'visit')));
  assert.ok(await f.read() === null);
  assert.equal(f.count('request'), 1);
  assert.equal(f.count('notification'), 0);
});

function budgeted(parentBudgetSeconds) {
  return fixture('a', undefined, { mode: 'qualification', parentBudgetSeconds });
}

test('a qualification parent budget is independently release-bound and cannot enable delivery', async () => {
  const f = budgeted(68);
  const visit = directVisit(f.options);
  assert.equal(deliveryVisit(f.delivery).release, visit.release);
  const changed = { ...f.delivery.review, parentBudgetSeconds: 69 };
  assert.notEqual(deliveryVisit({ ...f.delivery, review: changed }).release, visit.release);
  assert.throws(() => directVisit({ ...f.options, mode: 'alias' }));
  assert.throws(() => deliveryVisit({ ...f.delivery, mode: 'dedicated' }));
  for (const invalid of [null, 0, -1, 10.5, '68', 901]) assert.throws(() => budgeted(invalid));
  assert.match(await budgeted().consent(), /timeLimit="60"/);
  assert.match(await f.consent(), /timeLimit="32"/);
});

function capped(seconds = 60) {
  return fixture('a', undefined, { mode: 'qualification', parentBudgetSeconds: seconds, applyParentLimit: true });
}

const cue = Object.freeze({ url: 'https://media.example.invalid/ready.wav', durationMs: 800, sha256: 'c'.repeat(64) });
const cued = (options = {}) => fixture('a', undefined, { keypadCue: { ...cue }, ...options });

async function gather(f) {
  const play = await f.post('inbound');
  assert.match(play, /<Play>.*disclose<\/Play><Redirect/);
  assert.doesNotMatch(play, /ready\.wav|Gather|Dial/);
  f.state.at += 5000;
  return f.post('notice');
}

test('only the approved cue and duration can enter the second step or be replayed by settlement', async () => {
  const f = cued();
  const { carrier } = f.options;
  const { release, review } = directVisit(f.options);
  assert.equal(deliveryVisit(f.delivery).release, release);
  assert.equal(review.keypadCueMs, cue.durationMs);
  assert.doesNotMatch(JSON.stringify(review), /ready\.wav|sha256/);
  const { keypadCueMs, ...prior } = review;
  assert.notEqual(deliveryVisit({ ...f.delivery, review: prior }).release, release);
  for (const duration of [0, 1.2, '800', 3001]) {
    assert.throws(() => deliveryVisit({ ...f.delivery, review: { ...review, keypadCueMs: duration } }));
  }
  for (const keypadCue of [null, undefined, {}, { ...cue, extra: 1 }, { ...cue, durationMs: 0 },
    { ...cue, sha256: 'bad' }, { ...cue, url: carrier.notice }, { ...cue, url: carrier.alternative },
    { ...cue, url: cue.url + '?other' }, { ...cue, url: 'http://media.example.invalid/ready.wav' }]) {
    assert.throws(() => directVisit({ ...f.options, carrier: { ...carrier, keypadCue } }));
  }
  for (const change of [{ durationMs: 801 }, { url: cue.url + '.new' }, { sha256: 'd'.repeat(64) }]) {
    const changed = { ...carrier, keypadCue: { ...cue, ...change } };
    assert.notEqual(directVisit({ ...f.options, carrier: changed }).release, release);
    assert.equal(await f.post('inbound', {}, f.voice({ carrier: changed })), reject);
  }
  assert.equal(f.db.rows.size, 2);
  const ready = await gather(f);
  assert.match(ready, /<Gather input="dtmf" finishOnKey="" numDigits="2" timeout="5" actionOnEmptyResult="true"/);
  assert.ok(ready.endsWith('><Play>' + cue.url + '</Play></Gather><Hangup/></Response>'));
  assert.equal(await f.post('notice'), hangup);
});

test('silent callbacks with no Digits spend the choice both with and without a cue', async () => {
  for (const f of [fixture(), cued()]) {
    const ready = await gather(f);
    if (!f.options.carrier.keypadCue) assert.match(ready, /actionOnEmptyResult="true".*choice"\/><Hangup\/>/);
    f.state.at += 5800;
    assert.equal(await f.post('choice', {}), hangup);
    assert.equal((await f.read()).callDisposition, 'invalid');
    assert.equal(await f.post('choice', { Digits: '1' }), hangup);
    assert.equal(f.count('admission'), 0);
  }
});

test('a first key can interrupt the cue, or arrive after it and the full keypad window', async () => {
  for (const elapsed of [5000, 14800]) {
    for (const Digits of ['0', '1']) {
      const f = cued({ mode: 'qualification', parentBudgetSeconds: 60, applyParentLimit: true });
      assert.match(await gather(f), /ready\.wav/);
      f.state.at += elapsed;
      const result = await f.post('choice', { Digits });
      if (Digits === '0') assert.match(result, /fallback<\/Play><Hangup\/>/);
      else {
        assert.match(result, elapsed === 5000 ? /timeLimit="24"/ : /timeLimit="14"/);
        f.state.hint = result.match(/X-Sylvara-Link=([a-f0-9]{64})/)[1];
        f.state.child = { date_created: new Date(f.state.at).toUTCString() };
        await f.post('leg', { CallStatus: 'initiated' });
        f.state.at += 1000;
        assert.equal(await f.voice().incoming(f.incoming()), 'attached');
      }
      assert.equal(await f.post('choice', { Digits }), hangup);
      assert.equal(f.count('admission'), Number(Digits === '1'));
      assert.equal(f.state.limits ?? 0, Number(Digits === '1'));
    }
  }
});

test('a cue cannot reopen an early, expired, malformed, withdrawn or stopped choice', async () => {
  for (const [elapsed, fields] of [[4999, { Digits: '1' }], [14801, { Digits: '1' }], [14801, { Digits: '0' }],
    [6000, { Digits: '11' }], [6000, { Digits: '1', SpeechResult: 'unexpected' }]]) {
    const f = cued();
    await gather(f);
    f.state.at += elapsed;
    assert.equal(await f.post('choice', fields), hangup);
    f.state.at++;
    assert.equal(await f.post('choice', { Digits: '1' }), hangup);
    assert.equal(f.count('admission'), 0);
  }
  const stopped = cued();
  await gather(stopped);
  await stopped.voice().stop();
  stopped.state.at += 5000;
  assert.equal(await stopped.post('choice', { Digits: '1' }), hangup);
  assert.equal(stopped.count('admission'), 0);
  const withdrawn = cued();
  await withdrawn.corrected();
  assert.equal(await withdrawn.post('choice', { Digits: '0' }), hangup);
  await withdrawn.close();
  await withdrawn.hangup();
  assert.equal(await withdrawn.voice().settle(), 'held');
  assert.equal(withdrawn.count('request'), 0);
});

test('notice and keypad checks reserve the cue before promising time to collect input', async () => {
  assert.match(await budgeted(46).post('inbound'), /<Play>/);
  const short = cued({ mode: 'qualification', parentBudgetSeconds: 46 });
  assert.equal(await short.post('inbound'), reject);
  for (const options of [{}, { mode: 'qualification', parentBudgetSeconds: 60 }]) {
    const f = cued(options);
    assert.match(await f.post('inbound'), /<Play>/);
    f.state.at += (options.parentBudgetSeconds ?? 120) * 1000 - 14800;
    assert.equal(await f.post('notice'), hangup);
  }
});

test('a carrier duration command needs its own reviewed qualification and cannot be injected into a worker', () => {
  const f = capped();
  const { applyParentLimit, ...prior } = f.delivery.review;
  assert.equal(applyParentLimit, true);
  const visit = directVisit(f.options);
  assert.equal(deliveryVisit(f.delivery).release, visit.release);
  assert.notEqual(deliveryVisit({ ...f.delivery, review: prior }).release, visit.release);
  for (const applyParentLimit of [false, 1, 'true', null]) {
    assert.throws(() => directVisit({ ...f.options, carrier: { ...f.options.carrier, applyParentLimit } }));
  }
  assert.throws(() => capped(59));
  assert.throws(() => directVisit({ ...f.options, mode: 'alias' }));
  assert.throws(() => f.voice({ limitParent: undefined }));
  assert.throws(() => budgeted(60).voice({ limitParent: assert.fail }));
  assert.throws(() => createDirectHost({ ...f.privateOptions(), limitParent: assert.fail }, {}));
  assert.throws(() => createVisitDelivery({ ...f.delivery, limitParent: assert.fail }, { offline: true }));
});

test('the winning affirmative choice applies one parent limit before any admission or Dial', async () => {
  const f = capped();
  assert.match(await f.post('inbound'), /<Play>/);
  f.state.at += 5000;
  assert.match(await f.post('notice'), /<Gather /);
  assert.equal(f.state.limits, undefined);
  f.state.at += 5000;
  f.state.onLimit = () => {
    assert.equal(f.count('admission'), 0);
    f.state.at += 1000;
    return 'acknowledged';
  };
  const responses = await Promise.all([f.post('choice', { Digits: '1' }), f.post('choice', { Digits: '1' })]);
  assert.equal(responses.filter(xml => /<Dial .*timeLimit="23"/.test(xml)).length, 1);
  assert.equal(responses.filter(xml => xml === hangup).length, 1);
  assert.equal(await f.post('choice', { Digits: '1' }), hangup);
  assert.equal(f.state.limits, 1);
  assert.equal(f.count('admission'), 1);
  assert.deepEqual(f.state.end, []);
});

test('a lost or late limit response spends the original choice without a new admission', async () => {
  for (const change of [
    () => { throw new Error('uncertain'); },
    () => 'completed',
    f => { f.state.at += 25000; return 'acknowledged'; },
    f => { f.state.approval = false; return 'acknowledged'; },
    async f => { await f.post('closed', { CallStatus: 'completed', CallDuration: '11' }); return 'acknowledged'; },
  ]) {
    const f = capped();
    f.state.onLimit = () => change(f);
    assert.equal(await f.consent(), hangup);
    f.state.approval = true;
    assert.equal(await f.post('choice', { Digits: '1' }), hangup);
    assert.equal(f.state.limits, 1);
    assert.equal(f.count('admission'), 0);
    assert.equal(f.count('request'), 0);
  }
});

test('no duration command is issued for a refusal, premature input or an unconfirmed active parent', async () => {
  for (const Digits of ['0', '', '11', '2']) {
    const f = capped();
    const response = await f.consent(Digits);
    if (Digits === '0') assert.match(response, /<Play>.*<Hangup\/>/);
    else assert.equal(response, hangup);
    assert.equal(f.state.limits, undefined);
  }
  for (const rest of [null, { status: 'ringing' }, { date_created: new Date(NOW + 1000).toUTCString() }]) {
    const f = capped();
    await f.post('inbound');
    f.state.at += 5000;
    await f.post('notice');
    if (rest) f.state.at += 5000;
    f.state.rest = rest;
    assert.equal(await f.post('choice', { Digits: '1' }), hangup);
    assert.equal(f.state.limits, undefined);
    assert.equal(f.count('admission'), 0);
  }
});

test('a parent limit acknowledgment cannot replace either terminal read or permit a later overrun', async () => {
  for (const elapsed of [32, 61]) {
    const f = capped();
    await f.corrected();
    assert.equal(f.state.limits, 1);
    assert.equal(await f.close(), 'closed');
    assert.equal(await f.voice().settle(), 'held');
    f.state.at = NOW + elapsed * 1000;
    await f.hangup();
    assert.equal(await f.voice().settle(), elapsed === 32 ? 'stored' : 'held');
    assert.equal(f.count('request'), Number(elapsed === 32));
    assert.equal(f.state.limits, 1);
  }
});

test('a qualification parent budget accounts for time before ingress and preserves a timely refusal', async () => {
  const delayed = budgeted(68);
  delayed.state.at += 3000;
  assert.match(await delayed.consent(), /timeLimit="29"/);
  const late = budgeted(68);
  late.state.at += 30000;
  assert.equal(await late.post('inbound'), reject);
  assert.equal(late.count('admission'), 0);
  for (const Digits of ['0', '1']) {
    const f = budgeted(68);
    f.state.rest = { status: 'ringing' };
    assert.match(await f.post('inbound', { CallStatus: 'ringing' }), /<Play>/);
    f.state.rest = {};
    f.state.at += 42000;
    assert.match(await f.post('notice'), /<Gather /);
    f.state.at += 5000;
    const result = await f.post('choice', { Digits });
    if (Digits === '0') assert.match(result, /<Play>.*<Hangup\/>/);
    else assert.equal(result, hangup);
    assert.equal(f.count('admission'), 0);
  }
});

test('a qualification parent budget vetoes late keypad and screening responses', async () => {
  const waiting = budgeted(68);
  assert.match(await waiting.post('inbound'), /<Play>/);
  waiting.state.at += 54000;
  assert.equal(await waiting.post('notice'), hangup);
  const f = budgeted(68);
  await f.dial();
  assert.equal(await f.voice().incoming(f.incoming()), 'attached');
  f.state.at += 1000;
  assert.equal(await f.send('session.started', { session: f.state.snapshot }), 'ready');
  await f.post('leg', { SequenceNumber: '1' });
  f.state.at = NOW + 64000;
  const sip = JSON.parse(f.incoming().rawBody).data.sip_headers.find(h => h.name === 'Call-ID').value;
  assert.equal(await f.post('screen', { SipCallId: sip }), hangup);
  const { journal } = pendingAssignment(f);
  const callKey = 'call_' + journal.seal('carrier', f.delivery.review.account, parent);
  assert.equal(await journal.read('stop', callKey), true);
});

test('a qualification parent budget holds a late carrier close even with matching rounded durations', async () => {
  for (const seconds of [32, 68, 69]) {
    const f = budgeted(68);
    await f.corrected();
    f.state.at = NOW + seconds * 1000;
    f.state.confirmed.closedAtMs = f.state.at - 500;
    const child = String(seconds - 12);
    assert.equal(await f.close({ usage: { seconds: Number(child) } }), 'closed');
    f.state.completed = { status: 'completed', duration: String(seconds), end_time: new Date(f.state.at).toUTCString() };
    f.state.child = { ...f.state.completed, duration: child };
    await f.post('closed', { CallStatus: 'completed', CallDuration: String(seconds) });
    await f.post('leg', { CallStatus: 'completed', SequenceNumber: '2', CallDuration: child });
    assert.equal(await f.voice().settle(), seconds === 32 ? 'stored' : 'held');
    assert.equal(f.count('request'), Number(seconds === 32));
  }
});

test('loss of either preparation receipt during the last inbound approval withholds the greeting', async () => {
  for (const kind of ['prepare_owner', 'prepared']) {
    const f = fixture();
    const original = visitReceipt(f, kind);
    let checks = 0;
    const voice = f.voice({ readApproval: async (...args) => {
      const grant = f.options.readApproval(...args);
      // The last observation follows the parent, visit and notice writes.
      if (++checks === 4) {
        await new Promise(resolve => setImmediate(resolve));
        assert.ok(f.db.rows.delete(original));
      }
      return grant;
    } });
    const greeting = await f.post('inbound', {}, voice);
    assert.equal(checks, 4);
    assert.ok(!greeting.includes('<Play>'));
    assert.equal(greeting, reject);
  }
});

test('a delayed inbound or screening callback cannot spend another Call read', async () => {
  const f = fixture();
  await f.connect();
  let reads = 0;
  const voice = f.voice({ readCall() { reads++; return null; } });
  const id = JSON.parse(f.incoming().rawBody).data.sip_headers.find(row => row.name === 'Call-ID').value;
  for (const step of ['inbound', 'screen']) {
    assert.equal(await f.post(step, step === 'screen' ? { SipCallId: id } : {}, voice), step === 'inbound' ? reject : hangup);
    assert.equal(reads, 0, step);
  }
});

test('a withdrawn visit during an inbound Call lookup permits no retry', async () => {
  const f = fixture();
  let reads = 0;
  const voice = f.voice({ readCall() {
    reads++;
    f.state.suspended = true;
    return null;
  } });
  assert.equal(await f.post('inbound', {}, voice), reject);
  assert.equal(reads, 1);
  assert.equal(f.count('admission'), 0);
});

test('disabled, stale and ambiguous configurations have no call effects', async () => {
  assert.equal(createDirectVoice(), undefined);
  assert.equal(createVisitDelivery({ enabled: 'true' }), undefined);
  const f = fixture();
  const { carrier, policy } = f.options;
  assert.throws(() => createVisitDelivery({ ...f.delivery, effects: f.db.alias(false), carrier }, { offline: true }));
  assert.throws(() => createVisitDelivery({ ...f.delivery, effects: f.db.alias(false), policy }, { offline: true }));
  assert.throws(() => f.voice({ carrier: { ...carrier, route: {} } }));
  for (const change of [{ carrier: { ...carrier, project: 'proj_other' } },
    { carrier: { ...carrier, notice: 'https://media.example.invalid/other' } },
    { policy: { ...policy, instructions: 'other' } },
    { selected: undefined }, { readApproval: () => [] }]) {
    assert.equal(await f.post('inbound', {}, f.voice(change)), reject);
  }
  for (const field of ['noticeVerified', 'recordingDisabled', 'internalOnly', 'preMediaIsolation', 'alternativeVerified']) {
    f.state.grant = { [field]: false };
    assert.equal(await f.post('inbound'), reject);
  }
  assert.equal(f.db.rows.size, 2);
});

test('signature covers the exact URL and all fields, wrong account, line, caller or recording fails closed', async () => {
  const f = fixture();
  for (const input of [{ To: finalNumber }, { From: finalNumber }, { RecordingUrl: 'ignored' },
    { AccountSid: 'AC' + '9'.repeat(32) }, { ParentCallSid: parent }, { Digits: '1' }]) {
    assert.equal(await f.post('inbound', input), reject);
  }
  for (const suffix of ['&Caller=invalid', '&callsid=' + parent, '&Malformed=%ff', '&Extra=%00']) {
    const input = f.twilio('inbound');
    input.rawBody = Buffer.concat([input.rawBody, Buffer.from(suffix)]);
    assert.equal(await f.voice().twilio('inbound', input), reject);
  }
  assert.equal(await f.voice().twilio('inbound', f.twilio('notice')), reject);
  assert.equal(f.db.rows.size, 2);
});

test('refusal, ambiguous digits, early input and replay cannot spend another admission', async () => {
  for (const digits of ['0', '', '11', '2', '#', '01']) {
    const f = fixture();
    const body = await f.consent(digits);
    if (digits === '0') assert.match(body, /fallback<\/Play><Hangup/);
    else assert.equal(body, hangup);
    assert.equal(await f.post('choice', { Digits: '1' }), hangup);
    assert.equal(f.count('admission'), 0);
    assert.equal(f.state.requests.length, 0);
  }
  const f = fixture();
  await f.post('inbound');
  f.state.at += 4999;
  assert.equal(await f.post('notice'), hangup);
  f.state.at++;
  assert.equal(await f.post('notice'), hangup);
  const early = fixture();
  await early.post('inbound');
  early.state.at += 5000;
  await early.post('notice');
  early.state.at += 4999;
  assert.equal(await early.post('choice', { Digits: '1' }), hangup);
  assert.equal(early.count('admission'), 0);
});

test('late signed keypad conflicts veto new effects after either close, exact replays do not', async () => {
  for (const stage of ['carrier', 'session', 'stored']) {
    const f = fixture();
    await f.corrected();
    if (stage !== 'session') await f.hangup();
    if (stage !== 'carrier') await f.close();
    if (stage === 'stored') {
      assert.equal(await f.post('choice', { Digits: '1' }), hangup);
      assert.equal(await f.voice().settle(), 'stored');
    }
    assert.equal(await f.post('choice', { Digits: '0' }), hangup);
    if (stage === 'carrier') await f.close();
    if (stage === 'session') await f.hangup();
    assert.equal(await f.voice().settle(), 'held', stage);
    assert.equal(await f.read(), null);
    assert.equal(await f.dispatch(), 'held');
    assert.equal(f.count('admission'), 1);
    assert.equal(f.count('request'), Number(stage === 'stored'));
    assert.equal(f.count('notification'), 0);
  }
});

test('a signed hangup during the greeting or before accept overrules stale active carrier reads', async () => {
  const f = fixture();
  await f.post('inbound');
  f.state.at += 1000;
  await f.post('closed', { CallStatus: 'completed', CallDuration: '1' });
  f.state.at += 4000;
  assert.equal(await f.post('notice'), hangup);
  const g = fixture();
  await g.dial();
  await g.post('closed', { CallStatus: 'completed', CallDuration: '11' });
  assert.equal(await g.voice().incoming(g.incoming()), 'held');
  assert.equal(g.state.requests.length, 0);
});

test('a visit veto before inbound survives restart and blocks the first media instruction', async () => {
  const f = fixture();
  assert.equal(await f.voice().stop(), 'restoration_pending');
  assert.equal(await f.post('inbound'), reject);
  assert.equal(await f.read(), null);
  assert.equal(f.count('admission'), 0);
  assert.deepEqual(f.state.end, []);
});

test('a slow approval read cannot make an early notice callback or digit valid', async () => {
  for (const step of ['notice', 'choice']) {
    const f = fixture();
    await f.post('inbound');
    if (step === 'choice') {
      f.state.at += 5000;
      await f.post('notice');
    }
    f.state.at += 4999;
    const worker = f.voice({ readApproval() { f.state.at += 2; return f.options.readApproval(); } });
    assert.equal(await f.post(step, step === 'notice' ? {} : { Digits: '1' }, worker), hangup);
    assert.equal(f.count('admission'), 0);
  }
});

test('a contradictory terminal callback or reused progress sequence vetoes mail even after storage', async () => {
  for (const conflict of [{ CallDuration: '90' }, { SequenceNumber: '1' }]) {
    const f = fixture();
    await f.corrected();
    await f.hangup();
    await f.close();
    assert.equal(await f.voice().settle(), 'stored');
    await f.post('leg', { CallStatus: 'completed', SequenceNumber: '2', CallDuration: '20', ...conflict });
    assert.equal(await f.voice().settle(), 'held');
    assert.equal(await f.read(), null);
    assert.equal(await f.dispatch(), 'held');
    assert.equal(f.count('notification'), 0);
  }
});

test('the REST child may omit the SIP scheme only for the exact approved project and host', async () => {
  const f = fixture();
  await f.dial();
  const worker = f.voice();
  const address = f.options.carrier.project + '@sip.api.openai.com';
  for (const to of [address.replace('proj_', 'proj_other_'), address + '.invalid', address.toUpperCase(),
    'sips:' + address, address + ':5061', address + ';transport=tls', address + '?x=1', address + ' ']) {
    f.state.child = { to };
    assert.equal(await worker.incoming(f.incoming()), 'held');
  }
  assert.equal(f.state.requests.length, 0);
  f.state.child = { to: address };
  assert.equal(await worker.incoming(f.incoming()), 'attached');
  await f.screen();
  assert.equal(f.state.requests.length, 1);
  await worker.stop();
});

test('two owners racing on a verified SIP webhook get one accept and no second command', async () => {
  const f = fixture();
  await f.dial();
  const tampered = f.incoming();
  tampered.rawBody[0] ^= 1;
  assert.equal(await f.voice().incoming(tampered), 'held');
  assert.equal(await f.voice().incoming(f.incoming('wrong')), 'held');
  f.state.rest = { parent_call_sid: 'CA' + '4'.repeat(32) };
  assert.equal(await f.voice().incoming(f.incoming()), 'held');
  f.state.rest = {};
  const otherProject = 'proj_other';
  for (const change of [{ to: 'sip:' + otherProject + '@sip.api.openai.com' }, { date_created: new Date(NOW).toUTCString() }]) {
    f.state.child = change;
    assert.equal(await f.voice().incoming(f.incoming()), 'held');
  }
  f.state.child = {};
  const call = f.incoming(f.state.hint, [{ name: 'X-Company', value: 'ignored' }]);
  assert.deepEqual((await Promise.all([f.voice().incoming(call), f.voice().incoming(call)])).sort(), ['attached', 'held']);
  assert.equal(await f.voice().incoming(call), 'held');
  assert.equal(f.state.requests.length, 1);
  const [prefix, data] = f.state.snapshot.instructions.split('\n\n');
  assert.equal(prefix, 'synthetic-a');
  const { residentialPlumbingDemoV1: business } = JSON.parse(data);
  assert.equal(business.companyName, f.scope.visit.companyName);
  assert.deepEqual(business.services, f.scope.visit.services);
  assert.deepEqual(business.serviceArea, f.scope.visit.serviceArea);
  assert.ok(f.state.snapshot.delegation.responses.instructions.endsWith('\n\n' + data));
  await f.screen();
  assert.equal(await f.post('screen', { SipCallId: 'wrong' }), hangup);
  await f.state.socket.disconnect();
  assert.equal(await f.voice().settle(), 'held');
});

test('no tools before screening, and a wrong leg cannot join the caller', async () => {
  const f = fixture();
  await f.dial();
  assert.equal(await f.voice().incoming(f.incoming()), 'attached');
  assert.equal(await f.send('session.started', { session: f.state.snapshot }), 'ready');
  assert.equal(await f.post('screen', { SipCallId: 'unrelated' }), hangup);
  assert.equal(await f.tool(1, true), 'hold');
  assert.equal(f.state.commands.length, 0);
  assert.equal(f.count('request'), 0);
});

test('an unapproved session trigger prevents a screened connection', async () => {
  const f = fixture();
  await f.dial();
  assert.equal(await f.voice().incoming(f.incoming()), 'attached');
  f.state.snapshot.triggers.push({ type: 'unapproved' });
  assert.equal(await f.send('session.started', { session: f.state.snapshot }), 'hold');
  assert.equal(f.count('request'), 0);
});

test('a minimal parent callback blocks the leg but only completed REST evidence permits settlement', async () => {
  const f = fixture();
  await f.corrected();
  await f.hangup();
  await f.close();
  for (const change of [{ status: 'in-progress' }, { duration: '19' }, { end_time: null }, { from: finalNumber }]) {
    const actual = f.state.completed;
    f.state.completed = { ...actual, ...change };
    assert.equal(await f.voice().settle(), 'held');
    assert.equal(f.count('request'), 0);
    f.state.completed = actual;
  }
  f.state.at += 20000;
  assert.equal(await f.voice().settle(), 'stored');
  assert.equal((await f.read()).hangupAt, NOW + 32000);
});

test('an unmarked property code on the corrected request stops the call before final storage', async () => {
  const f = fixture();
  await f.connect();
  f.state.at += 2000;
  assert.equal(await f.tool(1, false), 'received');
  f.state.at += 1000;
  assert.equal(await f.tool(2, true, { summary: 'Side door PIN provided' }), 'hold');
  assert.equal(f.state.requests.filter(command => command.path.endsWith('/hangup')).length, 1);
  assert.equal(await f.voice().settle(), 'held');
  for (const kind of ['request', 'notification', 'submission']) assert.equal(f.count(kind), 0);
});

test('a stale tool revision, a post-final correction or explicit withdrawal closes intake', async () => {
  for (const choice of ['stale', 'replacement', 'withdraw']) {
    const f = fixture();
    await f.connect();
    f.state.at += 2000;
    assert.equal(await f.tool(1, choice !== 'stale'), 'received');
    const result = choice === 'withdraw' ? await f.tool(2, true, {}, 'withdraw_consent')
      : await f.tool(choice === 'stale' ? 1 : 2, true);
    assert.equal(result, 'hold');
    assert.equal(f.state.requests.filter(command => command.path.endsWith('/hangup')).length, 1);
    assert.equal(await f.voice().settle(), 'held');
    assert.equal(f.count('request'), 0);
  }
});

test('missing or conflicting final evidence, wrong leg, expired visit and correction drift stay on hold', async () => {
  for (const failure of ['usage', 'duration', 'callback', 'session', 'revision', 'end', 'bridge', 'expiry', 'readback']) {
    const f = fixture();
    await f.corrected();
    await f.hangup(failure === 'bridge' ? { DialBridged: 'false' } : {});
    await f.close(failure === 'usage' ? { usage: undefined } : failure === 'duration' ? { usage: { seconds: 30 } } : {});
    if (failure === 'callback') f.state.confirmed.callbackNumber = disputed;
    if (failure === 'session') f.state.confirmed.sessionKey = 'other';
    if (failure === 'revision') f.state.confirmed.revision = 1;
    if (failure === 'end') f.state.confirmed.closedAtMs = NOW + 26000;
    if (failure === 'expiry') f.state.at = NOW + 120000;
    if (failure === 'readback') f.db.state.unavailable = true;
    assert.equal(await f.voice().settle(), 'held', failure);
    assert.equal(f.count('request'), 0, failure);
    assert.equal(f.count('notification'), 0, failure);
  }
});

test('controlled rejection and lost acknowledgement keep their one claim across restart', async () => {
  for (const failure of ['rejected', 'lost']) {
    const f = fixture();
    await f.corrected();
    await f.close();
    await f.hangup();
    assert.equal(await f.voice().settle(), 'stored');
    f.state[failure] = true;
    assert.equal(await f.dispatch(), failure === 'lost' ? 'uncertain' : 'failed');
    assert.equal(await f.dispatch(), 'replay');
    assert.equal(f.state.messages.length, 1);
    assert.equal((await f.read()).delivery.sylvaraObservedAt, undefined);
    if (failure === 'rejected') assert.equal(await f.receive(), null);
    else {
      assert.equal(await f.receive(), f.state.at);
      assert.equal((await f.read()).delivery.status, 'uncertain');
    }
  }
});

test('a late arrival from the prior visit never appears on a second business or issues a second send', async () => {
  const f = fixture();
  await f.corrected();
  await f.hangup();
  await f.close();
  await f.voice().settle();
  await f.dispatch();
  const other = fixture('b', f.db);
  f.state.head = other.scope.revision;
  assert.equal(await f.receive(), null);
  assert.equal(await f.read(), null);
  assert.equal((await other.read()).request, null);
  assert.equal(await other.read(f.scope, f.link), null);
  assert.equal(await other.voice().incoming(other.incoming(f.state.hint)), 'held');
  assert.equal(f.count('notification'), 1);
});

test('simultaneous companies keep conflicting callbacks, approvals and receipts separate on one store', async () => {
  const a = fixture();
  const b = fixture('b', a.db, { secondLine: true });
  const visits = [a, b];
  // The same inbound caller and same controlled mailbox are intentional.
  assert.equal(await b.voice().twilio('inbound', a.twilio('inbound')), reject);
  await Promise.all(visits.map(f => f.dial()));
  for (const [f, other] of [[a, b], [b, a]]) {
    assert.equal(await f.voice().incoming(other.incoming()), 'held');
    assert.equal(await f.voice().incoming(f.incoming(other.state.hint)), 'held');
    assert.equal(f.state.requests.length, 0);
  }
  await Promise.all(visits.map(async f => {
    assert.equal(await f.voice().incoming(f.incoming()), 'attached');
    await f.screen();
    f.state.at = NOW + 15000;
    assert.equal(await f.tool(1, false, { callback_number: f === a ? disputed : finalNumber,
      callback_confirmed: false }), 'received');
    f.state.at = NOW + 22000;
    if (f === b) f.state.confirmed.callbackNumber = disputed;
    assert.equal(await f.tool(2, true, f === a ? {} : { callback_number: disputed, service: 'Water heaters',
      service_address: '22 Example Street 00012', zip: '00012', issue: 'No hot water' }), 'received');
    f.state.at = NOW + 32000;
    await f.hangup();
    assert.equal(await f.close(), 'closed');
    assert.equal(await f.voice().settle(), 'stored');
    assert.equal(await f.dispatch(), 'accepted');
  }));
  assert.equal(a.count('admission'), 2);
  assert.equal(a.count('request'), 2);
  assert.equal(a.count('notification'), 2);
  for (const [f, other, number] of [[a, b, finalNumber], [b, a, disputed]]) {
    assert.equal(await f.read(other.scope, other.link), null);
    assert.equal(await f.receive(other.state.messages[0]), null);
    const view = await f.read();
    assert.equal(view.request.callbackNumber, number);
    assert.equal(view.delivery.sylvaraObservedAt, undefined);
  }
  a.state.approval = false;
  assert.equal(await a.receive(), null);
  assert.equal(await a.read(), null);
  assert.equal(await b.receive(), b.state.at);
  assert.equal((await b.read()).delivery.sylvaraObservedAt, b.state.at);
  assert.equal(a.count('alias_arrival'), 1);
});

test('private QA replaces one current snapshot, separates both clocks and never treats alias receipt as office proof', async () => {
  const f = fixture();
  const options = { ...f.delivery, effects: f.db.alias(false) };
  const offline = { offline: true };
  assert.equal(createVisitAnalytics(), undefined);
  for (const key of ['submit', 'readInbox', 'authenticateArrival', 'carrier', 'policy']) {
    assert.throws(() => createVisitAnalytics({ ...options, [key]: assert.fail }, offline));
  }
  const { readAnalytics } = createVisitAnalytics(options, offline);
  assert.equal(await readAnalytics(), null);
  await f.corrected();
  await f.close();
  await f.hangup();
  assert.equal(await readAnalytics(), null);
  assert.equal(await f.voice().settle(), 'stored');
  assert.equal(await f.dispatch(), 'accepted');
  const initial = await readAnalytics();
  const expected = { scope: 'offline_synthetic_v04', visitCount: 1, billable: false, customerSyncAllowed: false,
    followUpStatus: 'unverified', callStatus: 'completed', connectedCalls: 1, aiDurationMs: 19000,
    supplierSeconds: 20, carrierSeconds: 32, sipSeconds: 20, serviceRequests: 1, urgentRequests: 0,
    wrongFitCalls: 0, existingCustomerCalls: 0, callbackRequests: 1, notificationStatus: 'accepted',
    officeAcknowledged: false, inboxVerified: false, hangupToInboxMs: null,
    demoMailboxVerified: false, hangupToDemoMailboxMs: null };
  assert.deepEqual(initial, expected);
  f.state.at += 7000;
  await f.receive();
  const before = f.db.state.attempts.length;
  const fresh = await createVisitAnalytics(options, offline).readAnalytics();
  assert.deepEqual(fresh, { ...expected, demoMailboxVerified: true, hangupToDemoMailboxMs: 7000 });
  assert.ok(Object.isFrozen(initial) && Object.isFrozen(fresh));
  f.state.confirmed.callbackNumber = disputed;
  assert.equal(await readAnalytics(), null);
  f.state.confirmed = {};
  f.state.active = false;
  assert.equal(await readAnalytics(), null);
  assert.equal(f.db.state.attempts.length, before);
});

test('repeated Stop blocks a warm session and cold continuation without claiming restoration', async () => {
  const f = fixture();
  const live = await f.connect();
  assert.equal(await live.stop(), 'restoration_pending');
  assert.equal(await f.voice().stop(), 'restoration_pending');
  assert.deepEqual(f.state.end, [parent]);
  assert.equal(f.state.requests.filter(x => x.path.endsWith('/hangup')).length, 1);
  assert.equal(await f.voice().settle(), 'held');
  assert.equal(await f.read(), null);
  assert.equal(f.count('request'), 0);
});

test('a lost AI session without carrier termination contains the parent exactly once', async () => {
  const f = fixture();
  const worker = await f.connect();
  assert.equal(await f.close({ reason: 'connection_lost' }), 'hold');
  const { setTimeout: pause } = require('node:timers/promises');
  for (let i = 0; i < 50 && f.state.end.length === 0; ++i) await pause(50);
  assert.deepEqual(f.state.end, [parent]);
  await worker.stop();
  assert.deepEqual(f.state.end, [parent]);
  assert.equal(await f.read(), null);
});
