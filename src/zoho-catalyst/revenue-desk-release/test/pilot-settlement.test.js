'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const guard = require('./helpers/offline-guard').installOfflineGuard();
const { journey } = require('./helpers/pilot-admission');
const { proposal, ref } = require('./helpers/pilot-coverage');

test.after(() => { guard.restore(); assert.deepEqual(guard.blocked, []); });

async function scenario(connected = true) {
  const f = journey(proposal('AlwaysOn'));
  const { callRef } = f.arrival(1, 19, 'direct');
  const decision = await f.host()(callRef);
  assert.equal(decision.status, 'admitted');
  const { entry } = decision;
  f.clock.value += 100;
  const connection = f.witness(entry, connected ? f.clock.value : null);
  function finish() {
    f.clock.value += 45000;
    return f.end(entry, f.clock.value, connected ? 'call-one' : null, connected ? 'evidence-one' : null);
  }
  return { f, entry, connection, finish, decision };
}

function off(result, status) {
  assert.deepEqual(result, { status, liveAuthority: false, deliveryEnabled: false,
    bookingEnabled: false, billingEnabled: false });
}

test('the connection counts immediately and the independently read terminal settles once across restarts', async () => {
  const { f, entry, finish } = await scenario();
  const host = f.settler({ readConnection: async (...args) => {
    f.clock.value++;
    return f.settlement.readConnection(...args);
  } });
  off(await host.observe(entry), 'observed');
  assert.equal((await f.open().read(f.deployment)).connected, 1);
  assert.deepEqual(f.deployment.countedCallKeys, []);
  assert.equal(f.rows('terminal').length, 0);
  finish();
  off(await f.settler().settle(structuredClone(entry)), 'settled');
  const prior = structuredClone(f.rows('terminal'));
  f.clock.value += 3600000;
  off(await f.settler().observe(entry), 'observed');
  const reordered = Object.fromEntries(Object.entries(entry.admission).reverse());
  off(await f.settler().settle({ ...entry, admission: reordered }), 'settled');
  assert.deepEqual(f.rows('terminal'), prior);
  assert.equal(f.rows('connection').length, 1);
  assert.equal(f.rows('settlement_attempt').length, 2);
  assert.deepEqual(f.deployment.countedCallKeys, [entry.callKey]);
  assert.equal(f.runtime.mailAccesses, 0);
  assert.equal(f.runtime.initialized, 0);
});

test('an early disconnect closes the reservation without using a conversation or inventing an office call', async () => {
  const { f, entry, finish } = await scenario(false);
  const ended = finish();
  ended.callId = 'unexpected';
  off(await f.settler().settle(entry), 'hold');
  assert.equal(f.rows('connection').length, 0);
  ended.callId = null;
  off(await f.settler().settle(entry), 'settled');
  off(await f.settler().settle(entry), 'settled');
  const facts = JSON.parse(f.rows('terminal')[0].EVENT_DATA_JSON);
  for (const key of ['callId', 'sourceEvidenceId', 'conversationRef', 'connectedAt']) assert.equal(facts[key], null);
  assert.deepEqual(f.deployment.countedCallKeys, []);
  assert.equal((await f.open().read(f.deployment)).connected, 0);
  f.witness(entry, f.clock.value);
  off(await f.settler().observe(entry), 'hold');
  assert.equal(f.rows('connection').length, 1);
  assert.equal(f.rows('terminal').length, 1);
});

test('a hangup cannot backfill a pickup, move a deadline or overwrite a different physical owner', async () => {
  const { f, entry, connection, finish } = await scenario();
  const ended = finish();
  off(await f.settler().settle(entry), 'hold');
  assert.equal(f.rows('connection').length, 0);
  // An original connection recorded independently by the existing gateway is sufficient.
  assert.ok(await f.confirm(entry, connection.connectedAt));
  for (const patch of [{ connectedAt: ended.connectedAt + 1 }, { conversationRef: ref(90) },
    { admissionSeal: ref(91) }, { admissionDigest: ref(92) }, { sessionRef: ref(93) },
    { endedAt: f.clock.value + 1 }, { endedAt: ended.connectedAt - 1 }, { sourceEvidenceId: null }]) {
    const changes = { readTerminal: async (...args) => ({ ...await f.settlement.readTerminal(...args), ...patch }) };
    off(await f.settler(changes).settle(entry), 'hold');
  }
  assert.equal(f.rows('terminal').length, 0);
  off(await f.settler().settle(entry), 'settled');
  ended.callId = 'different';
  assert.notEqual((await f.settler().settle(entry)).status, 'settled');
  ended.callId = 'call-one';
  f.rows('admission')[0].ROWID = '999';
  assert.notEqual((await f.settler().settle(entry)).status, 'settled');
  assert.deepEqual(f.deployment.countedCallKeys, [entry.callKey]);
});

test('a manual Stop wins a tie, a prior pickup can finish and a late pickup remains unresolved', async () => {
  const { f, entry, connection, finish } = await scenario();
  f.held.at = connection.connectedAt;
  off(await f.settler().observe(entry), 'hold');
  assert.equal(f.rows('connection').length, 0);
  f.held.at++;
  f.clock.value++;
  f.deployment.stoppedAt = new Date(f.held.at).toISOString();
  off(await f.settler().observe(entry), 'observed');
  finish();
  off(await f.settler().settle(entry), 'settled');
  assert.equal(f.deployment.stoppedAt, new Date(f.held.at).toISOString());
  const late = await scenario();
  late.connection.connectedAt = late.f.clock.value = late.decision.pickupBefore;
  assert.notEqual((await late.f.settler().observe(late.entry)).status, 'observed');
  assert.equal(late.f.rows('connection').length, 1);
  late.finish();
  assert.notEqual((await late.f.settler().settle(late.entry)).status, 'settled');
  assert.equal(late.f.rows('terminal').length, 0);
});

test('the final grant can shorten the reservation, including after a worker restart', async () => {
  for (const offset of [-1, 0, 1]) {
    const f = journey(proposal('AlwaysOn'));
    const sample = f.arrival(1, 19, 'direct');
    const until = f.clock.value + 120;
    let reads = 0;
    const decision = await f.host({ readConsent: async () => {
      const consent = structuredClone(sample.consent);
      if (++reads === 2) consent.validUntil = until;
      return consent;
    } })(sample.callRef);
    const { entry } = decision;
    const reserved = JSON.parse(f.rows('admission')[0].EVENT_DATA_JSON).pickupBefore;
    assert.ok(reserved > until);
    assert.equal(decision.pickupBefore, until);
    f.clock.value = until + offset;
    f.witness(entry, f.clock.value);
    const seen = await f.settler().observe(structuredClone(entry));
    assert.equal(seen.status === 'observed', offset < 0);
    // A real but late pickup still contributes to the cap and needs review.
    assert.equal((await f.open().read(f.deployment)).connected, 1);
    f.clock.value += 45000;
    f.end(entry, f.clock.value, 'call-one', 'proof-one');
    const finished = await f.settler().settle(structuredClone(entry));
    assert.equal(finished.status === 'settled', offset < 0);
    assert.equal(f.rows('terminal').length, Number(offset < 0));
    for (const altered of [{ ...entry, pickup: { ...entry.pickup, before: reserved } },
      Object.fromEntries(Object.entries(entry).filter(([key]) => key !== 'pickup'))]) {
      assert.notEqual((await f.settler().settle(altered)).status, 'settled');
    }
    assert.equal(f.rows('connection').length, 1);
    assert.equal(f.deployment.countedCallKeys.length, Number(offset < 0));
  }
});

test('a reservation held before release can only reconcile a verified disconnect', async () => {
  const f = journey(proposal('AlwaysOn'));
  const sample = f.arrival(1, 19, 'direct');
  let owner;
  const result = await f.host({ claim: async (args, signal) => {
    owner = structuredClone(args.entry);
    const reply = await f.readers.claim(args, signal);
    f.held.at = ++f.clock.value;
    return reply;
  } })(sample.callRef);
  assert.equal(result.status, 'reconcile');
  assert.equal(result.entry, undefined);
  off(await f.settler().observe(owner), 'hold');
  f.witness(owner, null);
  f.end(owner, ++f.clock.value);
  off(await f.settler().settle(owner), 'settled');
  off(await f.settler().settle(structuredClone(owner)), 'settled');
  assert.equal(f.rows('terminal').length, 1);
  assert.equal(f.deployment.countedCallKeys.length, 0);
});

test('concurrent workers compete for one durable observation and one counted terminal', async () => {
  const { f, entry, finish } = await scenario();
  let attempts = 0;
  const worker = () => f.settler({ commit: (...args) => { attempts++; return f.settlement.commit(...args); } });
  for (const [method, status] of [['observe', 'observed'], ['settle', 'settled']]) {
    if (method === 'settle') finish();
    const results = await Promise.all([worker()[method](entry), worker()[method](entry)]);
    assert.ok(results.some(r => r.status === status));
    off(await worker()[method](entry), status);
  }
  assert.equal(attempts, 2);
  assert.equal(f.rows('connection').length, 1);
  assert.equal(f.rows('terminal').length, 1);
  assert.deepEqual(f.deployment.countedCallKeys, [entry.callKey]);
});

for (const method of ['observe', 'settle']) {
  test(method + ' reconciles a lost reply once and never repeats an uncertain effect after restart', async () => {
    for (const outcome of ['saved', 'unknown', 'false_success']) {
      const { f, entry, finish } = await scenario();
      if (method === 'settle') {
        off(await f.settler().observe(entry), 'observed');
        finish();
      }
      let attempts = 0;
      const worker = () => f.settler({ commit: async (...args) => {
        attempts++;
        if (outcome === 'saved') await f.settlement.commit(...args);
        if (outcome === 'false_success') return { inserted: true, row: args[0].row };
        throw new Error('unconfirmed');
      } });
      const expected = outcome === 'saved' ? (method === 'settle' ? 'settled' : 'observed') : 'reconcile';
      off(await worker()[method](entry), expected);
      f.clock.value++;
      off(await worker()[method](structuredClone(entry)), expected);
      assert.equal(attempts, 1);
      assert.equal(f.rows(method === 'settle' ? 'terminal' : 'connection').length, Number(outcome === 'saved'));
    }
  });
}

test('a lost pickup at the cap blocks new admission without retrying the spent observation', async () => {
  const f = journey(proposal('AlwaysOn'));
  let commits = 0;
  const missing = { commit: () => { commits++; throw new Error('unknown'); } };
  for (let i = 0; i < 25; i++) {
    const { entry } = await f.host()(f.arrival(i, 1 + i / 60, 'direct').callRef);
    f.witness(entry, ++f.clock.value);
    if (i < 24) off(await f.settler().observe(entry), 'observed');
    else {
      off(await f.settler(missing).observe(entry), 'reconcile');
      off(await f.settler(missing).observe(structuredClone(entry)), 'reconcile');
    }
  }
  assert.equal(commits, 1);
  assert.equal(f.connections().length, 24);
  const { callRef } = f.arrival(25, 2, 'direct');
  assert.equal((await f.host()(callRef)).status, 'hold');
  assert.equal(f.rows('admission').length, 25);
  assert.equal(f.rows('settlement_attempt').length, 25);
});

test('a missing disconnect marker holds admission but a verified disconnect uses no call', async () => {
  for (const lost of ['connection', 'terminal']) {
    const { f, entry, finish } = await scenario(false);
    finish();
    const worker = f.settler({ commit: (proposal, signal) => {
      if (proposal.row.RECEIPT_KIND.endsWith('_' + lost)) throw new Error('unknown');
      return f.settlement.commit(proposal, signal);
    } });
    off(await worker.settle(entry), 'reconcile');
    const next = f.arrival(2, 20, 'direct');
    assert.equal((await f.host()(next.callRef)).status, lost === 'connection' ? 'hold' : 'admitted');
    assert.equal(f.connections().length, 0);
    assert.equal(f.rows('terminal').length, 0);
  }
});

test('a pickup attempt during the final consent check withholds the new reservation from media', async () => {
  const { f, entry } = await scenario();
  const next = f.arrival(2, 19.01, 'direct');
  let reads = 0;
  const admit = f.host({ readConsent: async (...args) => {
    if (++reads === 2) {
      const worker = f.settler({ commit() { throw new Error('unknown'); } });
      off(await worker.observe(entry), 'reconcile');
    }
    return f.readers.readConsent(...args);
  } });
  assert.equal((await admit(next.callRef)).status, 'reconcile');
  assert.equal(reads, 2);
  assert.equal(f.rows('settlement_attempt').length, 1);
  assert.equal(f.rows('admission').length, 2);
  assert.equal((await f.host()(next.callRef)).status, 'duplicate');
});

test('a pickup racing the last permission read prevents release even before the count settles', async () => {
  for (const published of [false, true]) {
    const { f, entry } = await scenario();
    const next = f.arrival(2, 19.01, 'direct');
    let reads = 0;
    const admit = f.host({ readState: async (...args) => {
      if (++reads === 3) {
        const worker = f.settler(published ? {} : { commit() { throw new Error('unknown'); } });
        off(await worker.observe(entry), published ? 'observed' : 'reconcile');
      }
      return f.readers.readState(...args);
    } });
    assert.equal((await admit(next.callRef)).status, 'reconcile');
    assert.equal(reads, 3);
    assert.equal(f.rows('admission').length, 2);
    assert.equal(f.connections().length, Number(published));
    assert.equal(f.deployment.countedCallKeys.length, 0);
  }
});

test('claim and release need the same current pickup identities, activation and Stop snapshot', async () => {
  for (const stage of [1, 2]) {
    for (const change of [
      row => { delete row.pickup; }, row => { row.pickup.complete = false; },
      row => { row.pickup.scope.companyId = 'second-shop'; }, row => { row.pickup.activationRef = ref(83); },
      row => { row.pickup.observedAt--; }, row => { row.stop.observedAt--; },
      row => { row.pickup.connectedCallKeys[0] = 'call_' + ref(87); },
      row => { row.pickup.connectedCallKeys.push(row.pickup.connectedCallKeys[0]); },
      row => { row.pickup.unresolved = 1; },
    ]) {
      const { f, entry } = await scenario();
      off(await f.settler().observe(entry), 'observed');
      const next = f.arrival(2, 20, 'direct');
      let checks = 0;
      const admit = f.host({ readState: async (...args) => {
        const row = await f.readers.readState(...args);
        if (row.pickup && ++checks === stage) change(row);
        return row;
      } });
      assert.equal((await admit(next.callRef)).status, stage === 1 ? 'hold' : 'reconcile');
      assert.equal(checks, stage);
      assert.equal(f.rows('admission').length, stage);
      assert.equal(f.connections().length, 1);
    }
  }
});

test('a missing counted key stays unresolved and cannot trigger another write', async () => {
  const { f, entry, finish } = await scenario();
  off(await f.settler().observe(entry), 'observed');
  finish();
  let attempts = 0;
  const changes = { commit: async (...args) => {
    attempts++;
    await f.settlement.commit(...args);
    f.deployment.countedCallKeys.pop();
  } };
  off(await f.settler(changes).settle(entry), 'reconcile');
  assert.notEqual((await f.settler(changes).settle(entry)).status, 'settled');
  assert.equal(attempts, 1);
  assert.equal(f.rows('terminal').length, 1);
});

test('a replay cannot replace the original terminal time or hide an unconfirmed attempt', async () => {
  const { f, entry, finish } = await scenario(false);
  finish();
  off(await f.settler().settle(entry), 'settled');
  const [saved] = f.rows('terminal');
  const at = saved.RECEIVED_AT;
  saved.PROCESSED_AT = saved.RECEIVED_AT = new Date(++f.clock.value).toISOString();
  off(await f.settler().settle(entry), 'hold');
  saved.PROCESSED_AT = saved.RECEIVED_AT = at;
  f.rows('settlement_attempt').at(-1).STATUS = 'Unconfirmed';
  off(await f.settler().settle(entry), 'hold');
  assert.equal(f.rows('terminal').length, 1);
});

test('a lost claim reply and a Stop during the conditional write both withhold pickup', async () => {
  for (const phase of ['claim', 'write']) {
    const { f, entry } = await scenario();
    const { store } = f.settlement.options;
    const insert = store.insertUnique.bind(store);
    if (phase === 'claim') store.insertUnique = async (...args) => {
      await insert(...args);
      throw new Error('uncertain attempt');
    };
    let writes = 0;
    const changes = { commit: (...args) => {
      writes++;
      f.held.at = f.clock.value;
      return f.settlement.commit(...args);
    } };
    off(await f.settler(changes).observe(entry), 'reconcile');
    assert.notEqual((await f.settler(changes).observe(entry)).status, 'observed');
    assert.equal(writes, Number(phase === 'write'));
    assert.equal(f.rows('settlement_attempt').length, 1);
    assert.equal(f.rows('connection').length, 0);
  }
});

test('reject a detached activation, another company, stale access, a changed Stop or an expired read', async () => {
  const { f, entry } = await scenario();
  assert.throws(() => f.settler({ activation: structuredClone(f.readers.activation) }));
  const input = proposal('AlwaysOn');
  input.scope.companyId = 'shop-B';
  const other = journey(input);
  off(await other.settler().observe(entry), 'hold');
  assert.equal(other.rows('settlement_attempt').length, 0);
  for (const change of [
    row => { row.access = 'withdrawn'; }, row => { row.permissionRef = ref(97); },
    row => { row.stop.observedAt--; }, row => { row.stop.complete = false; },
    row => { row.deployment.row.ROWID = '22'; }, row => { row.deployment.activation.scope.companyId = 'other'; },
    row => { row.validUntil = f.clock.value; }, row => { row.deployment.stoppedAt = new Date(f.start).toISOString(); },
  ]) {
    const worker = f.settler({ readState: async (...args) => {
      const state = await f.readers.readState(...args);
      change(state);
      return state;
    } });
    off(await worker.observe(entry), 'hold');
  }
  let observed;
  const worker = f.settler({ timeoutMs: 30, readConnection: (_, signal) => {
    observed = signal;
    return new Promise(resolve => signal.addEventListener('abort', () => resolve(null), { once: true }));
  } });
  off(await worker.observe(entry), 'hold');
  assert.equal(observed.aborted, true);
  assert.equal(f.rows('settlement_attempt').length, 0);
  assert.equal(f.rows('connection').length, 0);
});
