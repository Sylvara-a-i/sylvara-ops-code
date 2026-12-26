'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const guard = require('./helpers/offline-guard').installOfflineGuard();
const { journey } = require('./helpers/pilot-admission');
const { proposal, answering, ref } = require('./helpers/pilot-coverage');
test.after(() => { guard.restore(); assert.deepEqual(guard.blocked, []); });

const hour = 3600000;
const week = 168 * hour;
const off = r => {
  assert.equal(r.liveAuthority, false);
  assert.equal(r.billingEnabled, false);
  assert.equal(r.bookingEnabled, false);
};

test('all approved first-answer choices reserve one owner and count only an independently connected conversation', async () => {
  for (const mode of ['AfterHoursOnly', 'NoAnswerOverflowOnly', 'AfterHoursAndOverflow', 'AlwaysOn', 'CustomHours']) {
    for (const priority of mode === 'NoAnswerOverflowOnly' ? ['unanswered'] : ['first', 'unanswered']) {
      const f = journey({ ...proposal(mode), answering: answering(mode, priority) });
      const at = mode === 'NoAnswerOverflowOnly' ? 10 : 19;
      const { callRef } = f.arrival(1, at, priority === 'first' ? 'direct' : 'missed');
      const first = await f.host()(callRef);
      off(first);
      assert.equal(first.status, 'admitted', mode);
      assert.equal(f.rows('admission').length, 1);
      assert.equal((await f.open().read(f.deployment)).connected, 0);
      assert.equal((await f.host()(callRef)).status, 'duplicate');
      assert.ok(await f.confirm(first.entry));
      assert.ok(await f.confirm(first.entry));
      assert.equal((await f.open().read(f.deployment)).connected, 1);
      assert.equal(f.rows('connection').length, 1);
      assert.equal(f.runtime.mailAccesses, 0);
      assert.equal(f.runtime.initialized, 0);
    }
  }
});

test('a staff answer and out-of-window offer never request consent or write an admission', async () => {
  const f = journey(proposal('NoAnswerOverflowOnly'));
  let reads = 0;
  const admit = f.host({ readConsent: async () => { reads++; } });
  const daytime = f.arrival(1, 10, 'answered');
  assert.equal((await admit(daytime.callRef)).status, 'staff');
  const night = f.arrival(2, 19, 'outside');
  assert.equal((await admit(night.callRef)).status, 'outside_window');
  assert.equal(reads, 0);
  assert.equal(f.rows('admission').length, 0);
});

test('a signed choice alone, a changed rehearsal or a missing independent permission cannot claim a call', async () => {
  for (const change of [
    (f, v) => { v.consent.decision = 'declined'; }, (f, v) => { v.consent.noticeRef = ref(69); },
    (f, v) => { v.consent.chosenAt = v.consent.noticeEndedAt; }, (f, v) => { v.consent.activationRef = ref(44); },
    (f, v) => { v.consent.validUntil = f.clock.value; }, (f, v) => { v.consent.legRef = v.consent.sessionRef; },
    (f, v) => { v.consent.scope = { ...f.plan.scope, companyId: 'other' }; },
    (f, v) => { v.offer.setup.probes[0].callRef = ref(99); },
    (f, v) => { v.offer.office.assignmentRef = ref(98); },
    (f, v) => { v.offer.office.inbox.receiptRef = ref(97); },
    (f, v) => { v.offer.setup.verifiedAt++; }, (f, v) => { v.offer.route.approvedAt++; },
    (f, v) => { v.offer.route.activeSince++; }, (f, v) => { v.offer.limit.startedAt--; },
    f => { f.deployment.stoppedAt = new Date(f.clock.value).toISOString(); },
    f => { f.state.version++; }, f => { f.state.readbackRef = ref(39); }, f => { f.state.reportRef = ref(40); },
    f => { f.state.access = 'pending'; }, f => { f.deployment.row.ROWID = '2'; },
    f => { f.deployment.coverageMode = 'AlwaysOn'; },
    f => { f.deployment.expiresAt = new Date(f.start + week + 1).toISOString(); },
  ]) {
    const f = journey();
    const offer = f.arrival(1, 10, 'missed');
    change(f, offer);
    const r = await f.host()(offer.callRef);
    assert.equal(r.status, 'hold');
    off(r);
    assert.equal(f.rows('admission').length, 0);
  }
  const f = journey();
  assert.throws(() => f.host({ activation: structuredClone(f.readers.activation) }));
  assert.throws(() => f.host({ activation: journey().readers.activation }));
});

test('permission expiry, consent withdrawal and Stop while reserving remain closed', async () => {
  for (const change of [
    (f, c) => { c.consent.decision = 'declined'; }, f => { f.held.at = f.clock.value; },
    (f, c) => { c.offer.route.connectedCalls++; }, (f, c) => { c.offer.call.staff = 'answered'; },
    f => { f.clock.value += 5000; }, f => { f.state.permissionRef = ref(46); },
  ]) {
    const f = journey();
    const sample = f.arrival(1, 19, 'direct');
    const r = await f.host({ claim: (...args) => {
      change(f, sample);
      return f.readers.claim(...args);
    } })(sample.callRef);
    assert.equal(r.status, 'reconcile');
    assert.equal(f.rows('admission').length, 0);
  }
});

test('an independent Stop blocks admission even while the active deployment still shows no Stop', async () => {
  for (const phase of ['before', 'consent', 'reserved', 'refreshed']) {
    const f = journey();
    const { callRef } = f.arrival(1, 19, 'direct');
    let writes = 0, reads = 0;
    if (phase === 'before') f.held.at = f.clock.value;
    const admit = f.host({
      readConsent: async (...args) => {
        const answer = await f.readers.readConsent(...args);
        reads++;
        if (phase === (reads === 1 ? 'consent' : 'refreshed')) f.held.at = f.clock.value;
        return answer;
      },
      claim: async (...args) => {
        writes++;
        const saved = await f.readers.claim(...args);
        if (phase === 'reserved') f.held.at = f.clock.value;
        return saved;
      },
    });
    const reserved = phase === 'reserved' || phase === 'refreshed';
    const result = await admit(callRef);
    off(result);
    assert.equal(result.status, reserved ? 'reconcile' : 'hold', phase);
    assert.ok(!('entry' in result) && !('pickupBefore' in result));
    assert.equal((await admit(callRef)).status, 'hold');
    assert.equal(reads, phase === 'before' ? 0 : reserved ? 2 : 1);
    assert.equal(writes, Number(reserved));
    assert.equal(f.deployment.stoppedAt, null);
    assert.equal(f.rows('admission').length, writes);
    assert.equal(f.rows('connection').length, 0);
  }
});

test('each admission check needs fresh and complete Stop evidence for this activation', async () => {
  for (const stage of [1, 2, 3]) {
    for (const change of [
      row => { delete row.stop; }, row => { row.stop = null; }, row => { row.stop.complete = false; },
      row => { row.stop.scope.companyId = 'other'; }, row => { row.stop.activationRef = ref(84); },
      row => { row.stop.deploymentId = 'other'; }, row => { row.stop.observedAt--; },
      row => { row.stop.observedAt++; }, row => { row.observedAt--; row.stop.observedAt--; },
    ]) {
      const f = journey();
      const { callRef } = f.arrival(1, 19, 'direct');
      let count = 0;
      const result = await f.host({ readState: async (...args) => {
        const row = await f.readers.readState(...args);
        if (++count === stage) change(row);
        return row;
      } })(callRef);
      assert.equal(result.status, stage === 3 ? 'reconcile' : 'hold');
      assert.equal(count, stage);
      assert.equal(f.rows('admission').length, Number(stage === 3));
      assert.equal(f.rows('connection').length, 0);
    }
  }
});

test('a lost claim reply or final revocation can leave a single owner but cannot release media or retry', async () => {
  for (const revoke of [true, false]) {
    const f = journey();
    const { callRef } = f.arrival(1, 19, 'direct');
    let attempts = 0;
    const admit = f.host({ claim: async (...args) => {
      attempts++;
      const result = await f.readers.claim(...args);
      if (!revoke) throw new Error('lost');
      f.state.access = 'revoked';
      return result;
    } });
    assert.equal((await admit(callRef)).status, 'reconcile');
    assert.equal((await admit(callRef)).status, revoke ? 'hold' : 'duplicate');
    assert.equal(attempts, 1);
    assert.equal(f.rows('admission').length, 1);
    assert.equal(f.rows('connection').length, 0);
  }
});

test('withdrawal after insertion, a stale consent read or a lost final read cannot admit the caller', async () => {
  for (const change of [
    row => { row.decision = 'declined'; }, row => { row.observedAt--; },
    row => { row.sessionRef = ref(81); }, row => { row.consentRef = ref(84); },
    row => { row.validUntil = row.chosenAt; }, () => { throw new Error('unavailable'); },
  ]) {
    const f = journey();
    const sample = f.arrival(1, 19, 'direct');
    let reads = 0;
    const result = await f.host({ readConsent: async () => {
      const row = structuredClone(sample.consent);
      if (++reads === 2) change(row);
      return row;
    } })(sample.callRef);
    assert.equal(result.status, 'reconcile');
    assert.equal(f.rows('admission').length, 1);
    assert.equal(f.rows('connection').length, 0);
    assert.equal((await f.host()(sample.callRef)).status, 'duplicate');
  }
});

test('a staff pickup, stale observation or changed route after the winning claim holds media', async () => {
  for (const change of [
    (offer, plan) => { offer.call.staff = 'answered'; offer.call.path = [plan.mainRef]; },
    offer => { offer.call.observedAt--; }, offer => { offer.call.ringStartedAt--; },
    offer => { offer.route.permission = 'revoked'; }, offer => { offer.route.approvedAt++; },
    offer => { offer.setup.probes[0].callRef = ref(91); }, offer => { offer.followUp.ownerId = 'other'; },
    offer => { offer.office.owner.evidenceRef = ref(95); }, offer => { offer.office.backup = null; },
    () => { throw new Error('unavailable'); },
  ]) {
    const f = journey();
    const sample = f.arrival(1, 10, 'missed');
    let offers = 0;
    const admit = f.host({ readOffer: async () => {
      const offer = structuredClone(sample.offer);
      if (++offers === 2) change(offer, f.plan);
      return offer;
    } });
    const result = await admit(sample.callRef);
    assert.equal(result.status, 'reconcile');
    assert.equal(result.entry, undefined);
    assert.equal(f.rows('admission').length, 1);
    assert.equal(f.rows('connection').length, 0);
    assert.equal((await f.host()(sample.callRef)).status, 'duplicate');
  }
});

test('a fresh pickup may renew observation times and reorder the same counted calls', async () => {
  const f = journey();
  for (const i of [1, 2]) {
    const prior = await f.host()(f.arrival(i, 8 + i, 'missed').callRef);
    assert.ok(await f.confirm(prior.entry));
    f.deployment.countedCallKeys.push(prior.entry.callKey);
  }
  const sample = f.arrival(3, 11, 'missed');
  const result = await f.host({ claim: async (...args) => {
    const write = await f.readers.claim(...args);
    f.clock.value += 10;
    for (const row of [sample.consent, sample.offer.call, sample.offer.route, sample.offer.limit,
      sample.offer.setup, sample.offer.followUp]) {
      row.observedAt = f.clock.value;
      row.validUntil = f.clock.value + 1000;
    }
    f.deployment.countedCallKeys.reverse();
    sample.offer.limit.connections.reverse();
    return write;
  } })(sample.callRef);
  assert.equal(result.status, 'admitted');
  assert.equal(f.rows('admission').length, 3);
  assert.equal(f.rows('connection').length, 2);
});

test('timed-out reads cancel the pending lookup before any write', async () => {
  const f = journey();
  const { callRef } = f.arrival(1, 19, 'direct');
  let observed;
  const result = await f.host({ timeoutMs: 25, readState: (_, signal) => {
    observed = signal;
    return new Promise(resolve => signal.addEventListener('abort', () => resolve(null), { once: true }));
  } })(callRef);
  assert.equal(result.status, 'hold');
  assert.equal(observed.aborted, true);
  assert.equal(f.rows('admission').length, 0);
});

test('the journey counter survives restart and checks every connection, not only the sum', async () => {
  const f = journey();
  const a = await f.host()(f.arrival(1, 19, 'direct').callRef);
  assert.ok(await f.confirm(a.entry));
  const b = f.arrival(2, 34, 'missed');
  b.offer.limit.connections[0].conversationRef = ref(80);
  assert.equal((await f.host()(b.callRef)).status, 'hold');
  b.offer.route.connectedCalls = 0;
  b.offer.limit.connections = [];
  assert.equal((await f.host()(b.callRef)).status, 'hold');
  const c = f.arrival(3, 35, 'missed');
  const [one, two] = await Promise.all([f.host()(c.callRef), f.host()(c.callRef)]);
  assert.deepEqual([one.status, two.status].sort(), ['admitted', 'duplicate']);
  assert.ok(await f.confirm((one.entry ?? two.entry)));
  assert.equal((await f.open().read(f.deployment)).connected, 2);
});

test('no other call may inherit consent, a session or a leg from an existing reservation', async () => {
  for (const field of ['consentRef', 'sessionRef', 'legRef']) {
    const f = journey(proposal('AlwaysOn'));
    const first = f.arrival(1, 10, 'direct');
    assert.equal((await f.host()(first.callRef)).status, 'admitted');
    const next = f.arrival(2, 11, 'direct');
    next.consent[field] = first.consent[field];
    assert.equal((await f.host()(next.callRef)).status, 'hold');
    assert.equal(f.rows('admission').length, 1);
  }

  const f = journey(proposal('AlwaysOn'));
  const one = f.arrival(1, 10, 'direct');
  const two = f.arrival(2, 10, 'direct');
  two.consent.consentRef = one.consent.consentRef;
  const outcomes = await Promise.all([f.host()(one.callRef), f.host()(two.callRef)]);
  assert.equal(outcomes.filter(outcome => outcome.status === 'admitted').length, 1);
  assert.equal(f.rows('admission').length, 1);
});

test('the pickup deadline ends at a priority change and a late connection remains counted for review', async () => {
  for (const mode of ['AfterHoursOnly', 'AfterHoursAndOverflow']) {
    for (const offset of [-1, 0, 1]) {
      const f = journey(proposal(mode));
      const opening = f.start + 8 * hour;
      const sample = f.arrival(1, 8 - 25200 / hour, 'direct');
      assert.equal(f.clock.value, opening - 100);
      const decision = await f.host()(sample.callRef);
      assert.equal(decision.status, 'admitted');
      assert.equal(decision.pickupBefore, opening);
      f.clock.value = opening + offset;
      assert.equal(Boolean(await f.confirm(decision.entry)), offset < 0);
      assert.equal((await f.open().read(f.deployment)).connected, 1);
    }
  }
});

test('a connection race at the cap preserves prior claims and refuses new offers', async () => {
  const f = journey(proposal('AlwaysOn'));
  for (let i = 0; i < 24; i++) {
    const r = await f.host()(f.arrival(i, 1 + i / 60, 'direct').callRef);
    assert.equal(r.status, 'admitted');
    assert.ok(await f.confirm(r.entry));
  }
  const a = f.arrival(24, 2, 'direct');
  const b = f.arrival(25, 2, 'direct');
  const waiting = f.arrival(26, 2, 'direct');
  const [x, y] = await Promise.all([f.host()(a.callRef), f.host()(b.callRef)]);
  const boundary = f.clock.value;
  assert.ok(await f.confirm(x.entry));
  assert.equal((await f.host()(waiting.callRef)).status, 'hold');
  f.clock.value++;
  assert.ok(await f.confirm(y.entry, boundary));
  const seen = await f.open().read(f.deployment);
  assert.equal(seen.connected, 26);
  assert.equal(seen.reachedAt, boundary);
  assert.equal(seen.lateStart, false);
  assert.ok(await f.open().witnessed(seen, new Date(boundary).toISOString()));
  assert.equal((await f.host()(f.arrival(27, 3, 'direct').callRef)).status, 'hold');
  assert.equal(f.rows('admission').length, 26);
});

test('verified activation sets the exact elapsed cutoff even if a consent check is finishing', async () => {
  for (const offset of [-1, 0, 1]) {
    const f = journey(proposal('AlwaysOn'));
    const sample = f.arrival(1, (week - 25100 + offset) / hour, 'direct');
    assert.equal(f.clock.value, f.start + week + offset);
    const result = await f.host()(sample.callRef);
    assert.equal(result.status, offset < 0 ? 'admitted' : 'hold');
    if (offset < 0) {
      f.clock.value++;
      assert.equal(await f.confirm(result.entry), null);
    }
    assert.equal(f.rows('connection').length, 0);
  }
});
