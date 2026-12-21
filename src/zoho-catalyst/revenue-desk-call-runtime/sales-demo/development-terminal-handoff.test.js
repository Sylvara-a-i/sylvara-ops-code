'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { isDeepStrictEqual } = require('node:util');
const { terminalHandoff } = require('./development-terminal-handoff');

function fixture(now = () => 2) {
  const settings = {
    selector: { projectId: '3', operator: 'o', visitKey: 'visit', revision: 'revision' },
    telnyx: { watchdog: { maxCallMs: 10000 } },
    permit: { rowId: '1', review: { sourceRevision: 'a'.repeat(40), decisionDigest: 'b'.repeat(64) } },
    terminal: { poolId: '7', functionId: '4', jobName: 'example', opensAt: 1, expiresAt: 60001 },
    now, keySecret: 'synthetic-only'.repeat(3),
  };
  const call = 'call_' + 'd'.repeat(64);
  const records = new Map([['assigned', call]]);
  const state = { cohort: 'c'.repeat(64), permits: 0, checks: 0, dispatches: 0 };
  const commands = {
    answer: { owner: '11111111-1111-4111-8111-111111111111', binding: '1'.repeat(64) },
    ai_assistant_start: { owner: '22222222-2222-4222-8222-222222222222', binding: '2'.repeat(64) },
  };
  const progress = {
    address: (visit, revision) => visit + revision,
    async command(visit, action) {
      assert.equal(visit, 'visit');
      assert.ok(Object.hasOwn(commands, action));
      return commands[action];
    },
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
  const observer = terminalHandoff(settings, permit, undefined, () => performance.now() + 5000);
  const run = () => terminalHandoff(settings, permit, worker).run(progress, async selector => {
    assert.deepEqual(selector, settings.selector);
    await observer.requirePickup(progress, call, {});
    state.dispatches++;
    return 'created';
  });
  return { progress, state, call, settings, records, run, observer, commands };
}

test('two Job invocations with identical metadata cannot both own pickup', async () => {
  const f = fixture();
  const outcomes = await Promise.allSettled([f.run(), f.run()]);
  assert.deepEqual(outcomes.filter(row => row.status === 'fulfilled').map(row => row.value), ['created']);
  assert.equal(outcomes.filter(row => row.status === 'rejected').length, 1);
  assert.equal(f.state.dispatches, 1);
  assert.equal(await f.observer.observe(f.progress, f.call), 'observed');
});

test('pickup deadline includes the first read and a late positive proof cannot beat a stalled timer', async t => {
  let tick = 0;
  t.mock.method(performance, 'now', () => tick);
  for (const tool of [true, false]) {
    for (const slow of ['terminal', 'terminal_pickup', 'assigned', 'requireClear']) {
      const f = fixture();
      await f.run();
      const reads = [];
      const observe = stage => {
        reads.push(stage);
        if (stage === slow) tick += 1500;
      };
      const progress = { ...f.progress,
        async terminal(key) { observe('terminal'); return f.progress.terminal(key); },
        async load(key, stage) { observe(stage); return f.progress.load(key, stage); },
        async requireClear(key) { observe('requireClear'); return f.progress.requireClear(key); },
      };
      assert.equal(await f.observer.observe(progress, f.call, tool), tool ? 'hold' : 'retry_pickup');
      assert.equal(reads.at(-1), slow);
      assert.equal(f.state.dispatches, 1);
    }
  }
});

test('pickup deadline bounds an outstanding read and prevents follow-on lookups when it eventually resolves', async t => {
  t.mock.method(performance, 'now', () => 10);
  const f = fixture();
  await f.run();
  const stalled = Promise.withResolvers();
  const reads = [];
  const progress = { ...f.progress, async load(key, stage) {
    reads.push(stage);
    if (stage === 'terminal_pickup') await stalled.promise;
    return f.progress.load(key, stage);
  } };
  const receiver = terminalHandoff(f.settings, async () => {}, undefined, () => performance.now() + 50);
  const fallback = setTimeout(stalled.resolve, 600);
  try {
    assert.equal(await receiver.observe(progress, f.call, true), 'hold');
  } finally {
    clearTimeout(fallback);
    stalled.resolve();
  }
  await require('node:timers/promises').setImmediate();
  assert.deepEqual(reads, ['terminal_pickup']);
  assert.equal(await f.observer.observe(f.progress, f.call), 'observed');
  assert.equal(f.state.dispatches, 1);
});

test('a delayed transient pickup rejection respects the clock and preserves contradictory evidence', async t => {
  let tick = 10;
  t.mock.method(performance, 'now', () => tick);
  const { EffectPending } = require('./catalyst-effects');
  for (const tool of [false, true]) {
    const f = fixture();
    await f.run();
    const late = error => f.observer.observe({ ...f.progress, async load() {
      tick += 1500;
      throw error;
    } }, f.call, tool);
    assert.equal(await late(new EffectPending()), tool ? 'hold' : 'retry_pickup');
    await assert.rejects(late(new Error('contradiction')), /contradiction/);
    assert.equal(f.state.dispatches, 1);
  }
});

test('expiry during pickup holds a stored intake without reporting contradictory evidence', async () => {
  for (const tool of [false, true]) {
    let clock = 2;
    const f = fixture(() => clock);
    await f.run();
    const reads = [];
    const progress = { ...f.progress, async load(key, stage) {
      reads.push(stage);
      clock = f.settings.terminal.expiresAt;
      return f.progress.load(key, stage);
    } };
    assert.equal(await f.observer.observe(progress, f.call, tool), 'hold');
    assert.deepEqual(reads, ['terminal_pickup']);
    assert.equal(f.state.dispatches, 1);
    await assert.rejects(f.observer.requirePickup(f.progress, f.call, {}));
  }
});

test('an unverified pickup deadline holds both replies without reopening private settlement', async () => {
  const f = fixture();
  await f.run();
  const observer = terminalHandoff(f.settings, async () => {}, undefined, () => null);
  for (const tool of [false, true]) {
    assert.equal(await observer.observe({}, f.call, tool), 'hold');
  }
  await observer.requirePickup(f.progress, f.call, {});
  assert.equal(f.state.dispatches, 1);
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
  for (const fault of [{ late: 1 }, { late: 2 }, { late: 3 }, { late: 4 },
    { withdraw: 1 }, { withdraw: 2 }, { withdraw: 3 }, { withdraw: 4 },
    { lost: 'terminal_worker' }, { lost: 'terminal_answer' }, { lost: 'terminal_start' }, { blocked: true }]) {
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

test('answer and assistant proof bind the command, worker, visit and current execution budget', async () => {
  const f = fixture();
  await f.run();
  let at = 2;
  const receiver = terminalHandoff({ ...f.settings, now: () => at }, async () => {});
  const signal = new AbortController().signal;
  for (const [stage, action] of [['terminal_answer', 'answer'], ['terminal_start', 'ai_assistant_start']]) {
    const { owner, binding } = f.commands[action];
    const original = f.records.get(stage);
    async function verify() {
      const proof = await receiver.confirmCommand(f.progress, action, owner, binding, signal, () => {});
      return receiver.requireReady(f.progress, proof);
    }
    at = 2;
    const fresh = await verify();
    fresh();
    at += 1500;
    assert.throws(fresh);
    await assert.rejects(verify());
    at = 2;
    for (const change of [{ job: '12' }, { nonce: 'wrong' }, { startedAt: 1 }, { until: original.until - 1 },
      { owner: 'other' }, { binding: '4'.repeat(64) }, { action: 'other' }, { decision: 'other' },
      { observedAt: 3 }, { availableUntil: 25002 }, { availableUntil: original.until + 1 }, { extra: true }]) {
      f.records.set(stage, { ...original, ...change });
      await assert.rejects(verify());
    }
    f.records.set(stage, original);
  }
  assert.equal(f.state.checks, 4);
  assert.equal(f.state.dispatches, 1);
});

test('an aborted wait or expired step cannot release a late proof or poll again', async () => {
  const f = fixture();
  await f.run();
  const { owner, binding } = f.commands.answer;
  for (const reason of ['aborted', 'deadline']) {
    const controller = new AbortController();
    let reads = 0;
    const progress = { ...f.progress, async load(key, stage) {
      reads++;
      if (reason === 'aborted') controller.abort();
      return f.progress.load(key, stage);
    } };
    await assert.rejects(f.observer.confirmCommand(progress, 'answer', owner, binding, controller.signal, () => {
      if (reason === 'deadline' && reads) throw Error('Expired step');
    }));
    assert.equal(reads, 1);
  }
});
