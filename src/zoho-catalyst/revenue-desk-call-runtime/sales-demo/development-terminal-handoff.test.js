'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { isDeepStrictEqual } = require('node:util');
const { terminalHandoff } = require('./development-terminal-handoff');

function fixture() {
  const settings = {
    selector: { projectId: '3', operator: 'o', visitKey: 'visit', revision: 'revision' },
    telnyx: { watchdog: { maxCallMs: 10000 } },
    permit: { rowId: '1', review: { sourceRevision: 'a'.repeat(40), decisionDigest: 'b'.repeat(64) } },
    terminal: { poolId: '7', functionId: '4', jobName: 'example', opensAt: 1, expiresAt: 60001 },
    now: () => 2, keySecret: 'synthetic-only'.repeat(3),
  };
  const call = 'call_' + 'd'.repeat(64);
  const records = new Map([['assigned', call]]);
  const state = { cohort: 'c'.repeat(64), permits: 0, checks: 0, dispatches: 0 };
  const progress = {
    address: (visit, revision) => visit + revision,
    async load(key, stage) {
      assert.equal(key, stage === 'terminal_pickup' ? call : 'visitrevision');
      return structuredClone(records.get(stage) ?? null);
    },
    async save(key, stage, record) {
      assert.equal(key, stage === 'terminal_pickup' ? call : 'visitrevision');
      if (!records.has(stage)) records.set(stage, structuredClone(record));
      if (stage === state.lost) throw Error('Synthetic lost readback');
      if (!isDeepStrictEqual(record, records.get(stage))) throw Error('Ownership lost');
    },
    async requireClear(key) {
      assert.equal(key, call);
      if (state.blocked) throw Error('Blocked');
    },
    async terminal(key) {
      assert.equal(key, call);
      return state.cohort;
    },
  };
  const permit = async () => {
    if (++state.permits === state.withdraw) throw Error('Revoked');
  };
  const worker = { id: '21', verify: () => 30000, async running() {
    return ++state.checks === state.late ? 14000 : 30000;
  } };
  const observer = terminalHandoff(settings, permit);
  const run = () => terminalHandoff(settings, permit, worker).run(progress, async selector => {
    assert.deepEqual(selector, settings.selector);
    await observer.requirePickup(progress, call, {});
    state.dispatches++;
    return 'created';
  });
  return { progress, state, call, settings, records, run, observer };
}

test('two Job invocations with identical metadata cannot both own pickup', async () => {
  const f = fixture();
  const outcomes = await Promise.allSettled([f.run(), f.run()]);
  assert.deepEqual(outcomes.filter(row => row.status === 'fulfilled').map(row => row.value), ['created']);
  assert.equal(outcomes.filter(row => row.status === 'rejected').length, 1);
  assert.equal(f.state.dispatches, 1);
  assert.equal(await f.observer.observe(f.progress, f.call), 'observed');
});

test('a lost pickup readback is reconciled by the exact private reader, never a replacement Job', async () => {
  const f = fixture();
  f.state.lost = 'terminal_pickup';
  await assert.rejects(f.run());
  await assert.rejects(f.run());
  assert.equal(f.state.dispatches, 0);
  await f.observer.requirePickup(f.progress, f.call, {});
  for (const [field, value] of [['decision', 'other'], ['nonce', 'other'], ['cohort', 'other'], ['job', '45']]) {
    const receipt = f.records.get('terminal_pickup');
    f.records.set('terminal_pickup', { ...receipt, [field]: value });
    await assert.rejects(f.observer.requirePickup(f.progress, f.call, {}));
    f.records.set('terminal_pickup', receipt);
  }
  f.settings.terminal.jobName = 'unrelated';
  const other = terminalHandoff(f.settings, async () => {});
  await assert.rejects(other.requirePickup(f.progress, f.call, {}));
  f.records.delete('assigned');
  await assert.rejects(f.observer.requirePickup(f.progress, f.call, {}));
});

test('pickup with insufficient execution time, revoked consent or an uncertain worker stays held', async () => {
  for (const fault of [{ late: 1 }, { late: 2 }, { withdraw: 1 }, { withdraw: 2 },
    { lost: 'terminal_worker' }, { blocked: true }]) {
    const f = fixture();
    Object.assign(f.state, fault);
    await assert.rejects(f.run());
    assert.equal(f.state.dispatches, 0);
    assert.equal(f.records.has('terminal_pickup'), false);
    await assert.rejects(f.observer.requirePickup(f.progress, f.call, {}));
  }
});

test('a changed cohort, expired visit or missing owner cannot reuse a pickup', async () => {
  const f = fixture();
  await f.run();
  const check = () => assert.rejects(f.observer.requirePickup(f.progress, f.call, {}));
  const original = f.state.cohort;
  f.state.cohort = 'a'.repeat(64);
  await check();
  f.state.cohort = null;
  await check();
  assert.equal(await f.observer.observe(f.progress, f.call), 'waiting');
  f.state.cohort = original;
  f.settings.now = () => f.settings.terminal.expiresAt;
  await assert.rejects(terminalHandoff(f.settings, async () => {}).requirePickup(f.progress, f.call, {}));
  f.records.delete('terminal_worker');
  await check();
});

test('admission requires a committed worker and enough observed time to finish the whole call', async () => {
  const f = fixture();
  await assert.rejects(f.observer.requireReady(f.progress));
  await f.run();
  const { until } = f.records.get('terminal_worker');
  let at = until - 25001;
  const observer = terminalHandoff({ ...f.settings, now: () => at }, async () => {});
  const fresh = await observer.requireReady(f.progress);
  fresh();
  at++;
  assert.throws(fresh);
  await assert.rejects(observer.requireReady(f.progress));
  f.records.get('terminal_worker').until = f.settings.terminal.expiresAt + 1;
  await assert.rejects(f.observer.requireReady(f.progress));
});
