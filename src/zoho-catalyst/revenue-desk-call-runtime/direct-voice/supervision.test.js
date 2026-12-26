'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { setTimeout: pause } = require('node:timers/promises');
const { createEffectRows } = require('../sales-demo/catalyst-effect-records');
const { directVisit } = require('./visit');
const { createJournal } = require('./journal');
const { fixture, NOW, parent, disputed } = require('./test-fixture');
const { hangup, reject } = require('./twilio');

test('a delayed carrier callback cannot revoke a completed call or cause an unnecessary disconnect', async () => {
  const f = fixture();
  await f.dial();
  const worker = f.voice({ timeoutMs: 900 });
  assert.equal(await worker.incoming(f.incoming()), 'attached');
  await f.screen();
  f.state.at = NOW + 15000;
  await f.tool(1, false, { callback_number: disputed, callback_confirmed: false });
  f.state.at = NOW + 22000;
  await f.tool(2, true);
  f.state.at = NOW + 32000;
  assert.equal(await f.close(), 'closed');
  f.state.completed = { status: 'completed', end_time: new Date(f.state.at).toUTCString(), duration: '32' };
  await pause(3100);
  assert.equal(await f.voice().settle(), 'held');
  assert.equal(f.state.end.length, 0);
  await f.hangup();
  assert.equal(await f.voice().settle(), 'stored');
  assert.equal(await f.dispatch(), 'accepted');
});

test('local monitoring holds a signed parent end with a different Live session', async () => {
  const f = fixture();
  await f.dial();
  const worker = f.voice();
  assert.equal(await worker.incoming(f.incoming()), 'attached');
  await f.screen();
  const { release, review } = directVisit(f.options);
  const journal = createJournal({ effects: f.db.open(), keySecret: f.options.keySecret, release });
  const callKey = 'call_' + journal.seal('carrier', review.account, parent);
  const session = journal.seal('session', 'earlier');
  f.state.at = NOW + 32000;
  assert.ok(await journal.record('terminal', callKey, { session, event: journal.seal('terminal', session, 'prior'),
    verified: true, reason: 'remote_hangup', supplierSeconds: 20, backendTokens: { inputTokens: 1, outputTokens: 1 } }));
  await f.post('closed', { CallStatus: 'completed', CallDuration: '32' });
  for (let i = 0; i < 100 && !await journal.read('control_stop', callKey); ++i) await pause(50);
  assert.equal(await journal.read('control_stop', callKey), true);
  assert.equal(await worker.settle(), 'held');
  assert.equal(f.count('request'), 0);
  assert.deepEqual(f.state.end, []);
});

test('a signed parent hangup and verified terminal wait for a delayed child even when REST is stale', async () => {
  const f = fixture();
  await f.dial();
  const worker = f.voice({ timeoutMs: 900 });
  assert.equal(await worker.incoming(f.incoming()), 'attached');
  await f.screen();
  f.state.at = NOW + 15000;
  await f.tool(1, false, { callback_number: disputed, callback_confirmed: false });
  f.state.at = NOW + 22000;
  await f.tool(2, true);
  f.state.at = NOW + 32000;
  await f.close();
  await f.post('closed', { CallStatus: 'completed', CallDuration: '32' });
  await pause(2600);
  assert.equal(await worker.settle(), 'held');
  assert.equal(f.count('request'), 0);
  await f.hangup({ CallStatus: 'completed' });
  assert.equal(await worker.settle(), 'stored');
  assert.equal(await f.dispatch(), 'accepted');
  assert.deepEqual(f.state.end, []);
});

test('a verified terminal event still contains a parent that remains in progress', async () => {
  const f = fixture();
  await f.dial();
  const worker = f.voice({ timeoutMs: 900 });
  assert.equal(await worker.incoming(f.incoming()), 'attached');
  await f.screen();
  f.state.at = NOW + 32000;
  await f.close();
  for (let i = 0; i < 100 && !f.state.end.length; ++i) await pause(50);
  assert.deepEqual(f.state.end, [parent]);
  assert.equal(await f.voice().settle(), 'held');
  assert.equal(await f.read(), null);
});

test('a persisted Live close vetoes screening while both carrier legs still look active', async () => {
  for (const reason of ['remote_hangup', 'connection_lost']) {
    const f = fixture();
    await f.dial();
    const worker = f.voice();
    assert.equal(await worker.incoming(f.incoming()), 'attached');
    f.state.at = NOW + 12000;
    assert.equal(await f.send('session.started', { session: f.state.snapshot }), 'ready');
    await f.post('leg', { SequenceNumber: '1' });
    f.state.at += 1000;
    assert.equal(await f.close({ reason, usage: { seconds: 1 } }), reason === 'remote_hangup' ? 'closed' : 'hold');
    assert.equal(await f.post('screen', { SipCallId: 'leg@example.invalid' }), hangup);
    assert.equal(await f.voice().settle(), 'held');
    await worker.stop();
  }
});

test('Stop wins between the last active read and return of a Dial or screening instruction', async () => {
  for (const step of ['choice', 'screen']) {
    const f = fixture();
    const worker = f.voice();
    if (step === 'choice') {
      await f.post('inbound');
      f.state.at += 5000;
      await f.post('notice');
      f.state.at += 5000;
    } else {
      await f.dial();
      assert.equal(await worker.incoming(f.incoming()), 'attached');
      f.state.at = NOW + 12000;
      assert.equal(await f.send('session.started', { session: f.state.snapshot }), 'ready');
      await f.post('leg', { SequenceNumber: '1' });
    }
    const { release, review } = directVisit(f.options);
    const { keySecret } = f.options;
    const { seal } = createJournal({ effects: f.db.open(), keySecret, release });
    const callKey = 'call_' + seal('carrier', review.account, parent);
    const operation = kind => createEffectRows(keySecret).callOperation(f.scope.projectId,
      'progress/direct_event', 'call_' + seal('journal', kind, callKey));
    const final = operation(step === 'choice' ? 'dial' : 'screen');
    const audit = f.db.options.auditor;
    const original = audit.zcql;
    let stopping;
    audit.zcql = () => ({ executeZCQLQuery(sql) {
      const prior = original().executeZCQLQuery(sql);
      if (sql.includes(operation('bridged')) && f.db.rows.has(final)) {
        audit.zcql = original;
        stopping = worker.stop();
      }
      return prior;
    } });
    const fields = step === 'choice' ? { Digits: '1' } : { SipCallId: 'leg@example.invalid' };
    assert.equal(await f.post(step, fields, worker), hangup);
    assert.equal(await stopping, 'restoration_pending');
    assert.deepEqual(f.state.end, [parent]);
    assert.equal(await f.voice().settle(), 'held');
  }
});

test('a lost Stop write independently suspends a visit before another worker can use it', async () => {
  for (const point of ['ready', 'connected', 'stored']) {
    const f = fixture();
    let worker = f.voice();
    if (point === 'connected') worker = await f.connect();
    if (point === 'stored') {
      worker = await f.corrected();
      await f.close();
      await f.hangup();
      assert.equal(await worker.settle(), 'stored');
    }
    f.db.state.unavailable = true;
    assert.equal(await worker.stop(), 'restoration_pending');
    assert.equal(f.state.suspended, true);
    f.db.state.unavailable = false;
    if (point === 'connected') {
      assert.equal(f.state.requests.filter(v => v.path.endsWith('/hangup')).length, 1);
      for (let i = 0; i < 60 && !f.state.end.length; ++i) await pause(50);
      assert.deepEqual(f.state.end, [parent]);
    }
    assert.equal(await f.post('inbound'), reject);
    assert.equal(await f.read(), null);
    assert.equal(await f.dispatch(), 'held');
    assert.equal(f.state.messages.length, 0);
  }
});

test('loss of both Stop acknowledgements is explicit and only the local veto can retry', async () => {
  const f = fixture();
  let attempts = 0;
  const worker = f.voice({ suspendVisit() { attempts++; throw new Error('uncertain'); } });
  f.db.state.unavailable = true;
  assert.equal(await worker.stop(), 'stop_unconfirmed');
  f.db.state.unavailable = false;
  for (let i = 0; i < 60 && f.db.rows.size === 2; ++i) await pause(50);
  assert.equal(await f.post('inbound'), reject);
  assert.equal(attempts, 1);
});

test('no call can start without a valid webhook key, separate Stop or unambiguous carrier verification', () => {
  const f = fixture();
  for (const webhookSecret of ['', 'whsec_bad', undefined, Buffer.alloc(32)]) {
    assert.throws(() => f.voice({ webhookSecret }));
  }
  assert.throws(() => f.voice({ suspendVisit: undefined }));
  for (const authToken of [' '.repeat(32), null, Buffer.alloc(32)]) {
    assert.throws(() => f.voice({ carrier: { ...f.options.carrier, authToken } }));
  }
});

test('an exact signed choice replay has no command rights while a conflicting keypad result vetoes delivery', async () => {
  for (const digit of ['1', '0']) {
    const f = fixture();
    await f.corrected();
    assert.equal(await f.post('choice', { Digits: digit }), hangup);
    await f.close();
    await f.hangup();
    assert.equal(await f.voice().settle(), digit === '1' ? 'stored' : 'held');
    assert.equal(f.count('admission'), 1);
    assert.equal(f.state.requests.filter(v => v.path.endsWith('/accept')).length, 1);
  }
});

test('a normal end between tool acknowledgement and response preserves final usage without a new reply', async () => {
  const f = fixture();
  await f.connect();
  f.state.at = NOW + 15000;
  await f.tool(1, false);
  const before = f.state.commands.length;
  f.state.at = NOW + 22000;
  f.state.afterReply = async () => {
    f.state.at = NOW + 32000;
    await f.hangup();
  };
  assert.equal(await f.tool(2, true), 'received');
  assert.equal(f.state.commands.length, before + 1);
  assert.equal(await f.close(), 'closed');
  assert.equal(await f.voice().settle(), 'stored');
  assert.equal(f.state.requests.length, 1);
  assert.equal(f.state.end.length, 0);
});

test('a late final tool needs the independently witnessed pre-close intake and cannot speak or revive Stop', async () => {
  for (const outcome of ['matched', 'missing', 'mismatch', 'late', 'stopped']) {
    const f = fixture();
    await f.connect();
    f.state.at = NOW + 15000;
    await f.tool(1, false, { callback_number: disputed, callback_confirmed: false });
    const replies = f.state.commands.length;
    f.state.at = NOW + 32000;
    await f.hangup();
    if (outcome === 'stopped') await f.voice().stop();
    f.state.at += outcome === 'late' ? f.options.timeoutMs : 250;
    if (outcome !== 'missing') f.state.confirmed.finalIntake = f.witness();
    if (outcome === 'mismatch') f.state.confirmed.finalIntake = { ...f.witness(), issue: 'Another issue' };
    assert.equal(await f.tool(2, true), outcome === 'stopped' ? 'hold' : 'received');
    assert.equal(f.state.commands.length, replies);
    if (outcome !== 'stopped') assert.equal(await f.close(), 'closed');
    const stored = outcome === 'matched';
    assert.equal(await f.voice().settle(), stored ? 'stored' : 'held', outcome);
    assert.equal(f.count('request'), Number(stored));
    assert.equal(f.count('notification'), 0);
  }
});

test('a confirmation reader cannot add unapproved fields to the private observation', async () => {
  const f = fixture();
  await f.corrected();
  await f.close();
  await f.hangup();
  f.state.confirmed = { providerDetail: 'unexpected' };
  assert.equal(await f.voice().settle(), 'held');
  assert.equal(f.count('request'), 0);
  f.state.confirmed = {};
  assert.equal(await f.voice().settle(), 'stored');
  f.state.confirmed = { fullText: 'unexpected' };
  assert.equal(await f.read(), null);
  assert.equal(await f.dispatch(), 'held');
  assert.equal(f.count('notification'), 0);
});

test('a confirmed callback in the final fractional second stays bounded by exact media closure', async () => {
  const f = fixture();
  await f.connect();
  f.state.at = NOW + 15000;
  await f.tool(1, false, { callback_number: disputed, callback_confirmed: false });
  f.state.at = NOW + 32040;
  await f.tool(2, true);
  f.state.at = NOW + 32550;
  f.state.confirmed = { confirmedAt: NOW + 32010, closedAtMs: f.state.at };
  await f.close();
  await f.hangup();
  assert.equal(await f.voice().settle(), 'stored');
  const result = await f.read();
  assert.ok(result.hangupAt >= result.request.confirmedAt);
  f.state.confirmed.confirmedAt = NOW + 32551;
  assert.equal(await f.read(), null);
});

test('the first completed carrier leg bounds spoken confirmation and late final evidence', async () => {
  for (const first of ['child', 'parent']) {
    for (const outcome of ['in_time', 'late_confirmation', 'missing_witness', 'late_with_witness']) {
      const f = fixture();
      await f.connect();
      f.state.at = NOW + 15000;
      await f.tool(1, false);
      // The earlier carrier timestamp is truncated to second 31. The media
      // witness can fall within clock tolerance yet extend beyond that second.
      f.state.at = NOW + (outcome === 'in_time' ? 31999 : 32000);
      await f.tool(2, true);
      f.state.at = NOW + 32800;
      f.state.confirmed = { confirmedAt: NOW + (outcome === 'late_confirmation' ? 32000 : 31998),
        closedAtMs: NOW + 32700 };
      if (['late_confirmation', 'late_with_witness'].includes(outcome)) f.state.confirmed.finalIntake = f.witness();
      await f.close();
      const parentEnd = first === 'parent' ? 31 : 32;
      const childEnd = first === 'child' ? 31 : 32;
      f.state.completed = { status: 'completed', end_time: new Date(NOW + parentEnd * 1000).toUTCString(),
        duration: String(parentEnd) };
      f.state.child = { status: 'completed', end_time: new Date(NOW + childEnd * 1000).toUTCString(),
        duration: String(childEnd - 12) };
      await f.post('closed', { CallStatus: 'completed', CallDuration: String(parentEnd) });
      await f.post('exit', { DialCallStatus: 'completed', DialCallSid: 'CA' + '2'.repeat(32),
        DialSipCallId: 'leg@example.invalid', DialBridged: 'true' });
      await f.post('leg', { CallStatus: 'completed', SequenceNumber: '2', CallDuration: String(childEnd - 12),
        Timestamp: new Date(NOW + childEnd * 1000).toUTCString() });
      const stored = outcome === 'in_time' || outcome === 'late_with_witness';
      assert.equal(await f.voice().settle(), stored ? 'stored' : 'held', first + ' ' + outcome);
      assert.equal(f.count('request'), Number(stored));
    }
  }
});

// Remove a single synthetic receipt without granting the production reader
// an enumeration or deletion capability.
function independentReceipts(f, extra = []) {
  const { keySecret } = f.options;
  const { release, review } = directVisit(f.options);
  const effects = f.db.open();
  const { seal } = createJournal({ effects, keySecret, release });
  const { callOperation } = createEffectRows(keySecret);
  const callKey = 'call_' + seal('carrier', review.account, parent);
  return ['notice', 'keypad', 'consent', 'child', 'event', 'webhook', 'session', 'revision/2', ...extra].map(kind => {
    const id = kind === 'event' ? seal(kind, 'evt_test') : kind === 'webhook' ? seal(kind, 'msg_test')
      : kind === 'session' ? seal(kind, 'live_test') : callKey;
    const key = 'call_' + seal('journal', kind, id);
    return callOperation(effects.projectId, 'progress/direct_event', key);
  });
}

function traceReceipts(f, names) {
  const reads = Object.fromEntries(names.map(name => [name, []]));
  const keys = independentReceipts(f, names).slice(-names.length);
  // The synthetic auditor advances reads once per query, even for missing rows.
  f.db.state.onRead = key => {
    const name = names[keys.indexOf(key)];
    if (name) reads[name].push(f.db.state.reads);
  };
  return reads;
}

test('a terminal event before a Live offer spends no carrier lookup or session', async () => {
  for (const leg of ['closed', 'leg']) {
    const f = fixture();
    await f.dial();
    await f.post(leg, { CallStatus: 'completed', CallDuration: '1', ...(leg === 'leg' && { SequenceNumber: '2' }) });
    let reads = 0;
    const voice = f.voice({ readCall() { reads++; return null; } });
    assert.equal(await voice.incoming(f.incoming()), 'held');
    assert.equal(reads, 0, leg);
    assert.equal(f.state.requests.length, 0);
  }
});

test('a signed hangup during Call propagation prevents repeat lookups of both legs', async () => {
  const f = fixture();
  await f.dial();
  let reads = 0;
  let closing;
  const voice = f.voice({ async readCall() {
    reads++;
    closing ??= f.post('closed', { CallStatus: 'completed', CallDuration: '11' });
    await closing;
    return null;
  } });
  assert.equal(await voice.incoming(f.incoming()), 'held');
  assert.equal(reads, 2);
  assert.equal(f.state.requests.length, 0);
});

test('Live admission reads the original parent with consent and the initiated child with its vetoes', async () => {
  const f = fixture();
  await f.dial();
  const reads = traceReceipts(f, ['parent', 'notice', 'consent', 'dial', 'child', 'accept', 'answered']);
  assert.equal(await f.voice().incoming(f.incoming()), 'attached');
  delete f.db.state.onRead;
  assert.ok(reads.parent[0] > 0 && reads.child[0] > reads.parent[0]);
  assert.equal(reads.parent[0], reads.notice[0]);
  assert.equal(reads.parent[0], reads.consent[0]);
  assert.equal(reads.parent[0], reads.dial[0]);
  assert.equal(reads.child[0], reads.accept[0]);
  assert.equal(reads.child[0], reads.answered[0]);
});

test('a previously reserved webhook or event holds the offer before it spends a fresh session', async () => {
  for (const [kind, id] of [['webhook', 'msg_test'], ['event', 'evt_test']]) {
    const f = fixture();
    await f.dial();
    const { keySecret } = f.options;
    const { release } = directVisit(f.options);
    const journal = createJournal({ effects: f.db.open(), keySecret, release });
    assert.ok(await journal.claim(kind, journal.seal(kind, id), journal.seal('session', 'live_prior')));
    const before = f.db.state.attempts.length;
    assert.equal(await f.voice().incoming(f.incoming()), 'held');
    assert.equal(f.db.state.attempts.length, before);
    assert.equal(await journal.read('session', journal.seal('session', 'live_test')), null);
    assert.equal(f.state.requests.length, 0);
  }
});

test('losing the second reservation readback cannot publish the binding or spend it again on restart', async () => {
  const f = fixture();
  await f.dial();
  const keys = independentReceipts(f, ['session', 'webhook', 'event', 'accept']).slice(-4);
  const before = f.db.state.attempts.length;
  f.db.state.onRead = key => {
    if (key === keys[0] && f.db.rows.has(key)) f.db.state.unavailable = true;
  };
  assert.equal(await f.voice().incoming(f.incoming()), 'held');
  delete f.db.state.onRead;
  f.db.state.unavailable = false;
  assert.deepEqual(keys.map(key => f.db.rows.has(key)), [true, true, false, false]);
  assert.equal(await f.voice().incoming(f.incoming()), 'held');
  assert.equal(f.db.state.attempts.length, before + 2);
  assert.equal(f.state.requests.length, 0);
});

test('one offer preflight still reads back every winning reservation in order', async () => {
  const f = fixture();
  await f.dial();
  const keys = independentReceipts(f, ['session', 'webhook', 'event', 'accept']).slice(-4);
  const before = f.db.state.attempts.length;
  const reads = [];
  let preflight;
  f.db.state.onRead = key => {
    const index = keys.indexOf(key);
    if (index >= 0 && f.db.rows.has(key) && reads[index] === undefined) {
      reads[index] = f.db.state.attempts.length - before;
    }
  };
  f.db.state.onAbsenceRead = () => { preflight = f.db.state.attempts.length; };
  f.db.state.lose = true;
  assert.equal(await f.voice().incoming(f.incoming()), 'attached');
  delete f.db.state.onRead;
  delete f.db.state.onAbsenceRead;
  assert.equal(preflight, before);
  assert.deepEqual(reads, [1, 2, 3, 4]);
  assert.equal(f.db.state.attempts.length, before + 4);
  assert.equal(f.state.requests.length, 1);
});

test('corrected intake groups its revision checks and rechecks the screen with each tool and reply owner', async () => {
  const f = fixture();
  await f.connect();
  f.state.at = NOW + 15000;
  assert.equal(await f.tool(1, false, { callback_number: disputed, callback_confirmed: false }), 'received');
  const reads = traceReceipts(f, ['accept', 'screen', 'final', 'revision/1']);
  f.state.at = NOW + 22000;
  assert.equal(await f.tool(2, true), 'received');
  delete f.db.state.onRead;
  assert.equal(new Set(reads.accept).size, 3);
  assert.deepEqual({ screen: reads.screen, previous: reads['revision/1'] },
    { screen: reads.accept, previous: [reads.final[0]] });
  f.state.at = NOW + 32000;
  await f.hangup();
  await f.close();
  assert.equal(await f.voice().settle(), 'stored');
  assert.equal(f.count('request'), 1);
});

test('a missing screen or draft blocks a correction before its final claim', async () => {
  for (const missing of ['screen', 'revision/1']) {
    const f = fixture();
    await f.connect();
    assert.equal(await f.tool(1, false), 'received');
    const [key, final] = independentReceipts(f, [missing, 'final']).slice(-2);
    assert.ok(f.db.rows.delete(key));
    const sent = f.state.commands.length;
    assert.equal(await f.tool(2, true), 'hold');
    assert.equal(f.state.commands.length, sent);
    assert.equal(f.db.rows.has(final), false);
    assert.equal(f.count('request'), 0);
  }
});

test('missing original consent, leg, delivery or session ownership blocks settlement and every later effect', async () => {
  const f = fixture();
  await f.corrected();
  await f.close();
  await f.hangup();
  for (const key of independentReceipts(f)) {
    const saved = f.db.rows.get(key);
    assert.ok(f.db.rows.delete(key));
    assert.equal(await f.voice().settle(), 'held');
    assert.equal(f.count('request'), 0);
    f.db.rows.set(key, saved);
  }
  assert.equal(await f.voice().settle(), 'stored');
  for (const key of independentReceipts(f, ['parent_end', 'child_end'])) {
    const saved = f.db.rows.get(key);
    assert.ok(f.db.rows.delete(key));
    assert.equal(await f.read(), null);
    assert.equal(await f.dispatch(), 'held');
    assert.equal(f.count('notification'), 0);
    f.db.rows.set(key, saved);
  }
});
