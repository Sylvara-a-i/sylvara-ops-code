'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const entry = require('./development-job/progress');
const { createProgressJob, verifyStoredStop } = entry;
const { hash, TTL } = require('./visit-journal');
const { createCatalystEffects } = require('./catalyst-effects');
const { createProgress } = require('./telnyx-progress');
const { keyedDigest } = require('../functions/revenue_desk_call_gateway/lib/security');

const at = Date.UTC(2026, 10, 12, 10);
const operator = hash('fictional-operator');
const active = { companyName: 'Harbor Plumbing', hours: 'Mon-Fri 8 AM-5 PM CT', preset: 'drain',
  services: ['Drains', 'Fixtures'], serviceArea: ['00010', '00011'], expiresAt: at + TTL };

function event(previous, visit, time, owner = operator) {
  const content = JSON.stringify({ operator: owner, at: time, id: randomUUID(), visit });
  return { ROWID: visit ? '1001' : '1002', EVENT_KIND: 'visit', CONTENT: content, OPERATION_KEY: previous,
    REVISION_KEY: hash(JSON.stringify(['visit', previous, content])) };
}

function fixture({ visit = active, ended = at + 10000, owner = operator } = {}) {
  const initial = event(hash('fictional previous'), visit, at, owner);
  const final = event(initial.REVISION_KEY, null, ended, owner);
  const binding = { projectId: '11', poolId: '12', operatorDigest: operator, revision: initial.REVISION_KEY,
    stopRevision: final.REVISION_KEY, expiresAt: new Date(at + 1800000).toISOString() };
  const state = { clock: at + 1000000, events: [initial, final], stored: [], writes: 0, initialized: 0, closes: [] };
  const config = { projectId: '11', environment: 'Development' };
  const zcql = () => ({ async executeZCQLQuery(query) {
    const found = /^SELECT \* FROM (DemoOperatorEventsV1|DemoVoiceEffectsV1) WHERE (OPERATION_KEY|REVISION_KEY) = '([a-f0-9]{64})'(?: OR OPERATION_KEY = '([a-f0-9]{64})')? LIMIT ([23])$/.exec(query);
    assert.ok(found);
    const [, table, column, key, stop, limit] = found;
    assert.equal(limit, stop ? '3' : '2');
    if (stop) assert.ok(table === 'DemoVoiceEffectsV1' && column === 'OPERATION_KEY' && stop !== key);
    const rows = (table === 'DemoOperatorEventsV1' ? state.events : state.stored)
      .filter(row => row[column] === key || (stop && row[column] === stop));
    if (state.assigned && table === 'DemoOperatorEventsV1' && column === 'OPERATION_KEY' && key !== binding.revision) {
      rows.push({ EVENT_KIND: 'telephone_visit', ROWID: '1003', OPERATION_KEY: key, CONTENT: '{}' });
    }
    state.onRead?.(table, rows);
    return rows.map(row => ({ [table]: structuredClone(row) }));
  } });
  const app = { zcql, config, credential: { strictScope: true, getCurrentUser: () => 'admin' } };
  const context = { closeWithSuccess() { state.closes.push(true); }, closeWithFailure() { state.closes.push(false); } };
  const job = { getProjectDetails: () => ({ id: '11' }), getJobpoolDetails: () => ({ id: 12, type: 'Function' }),
    getAllJobParams: () => ({ mode: 'verify_stopped_visit' }) };
  const options = { binding, now: () => state.clock, version: '24.24.0', ready: () => true,
    initialize: (ctx, params) => {
      state.initialized++;
      assert.equal(ctx, context);
      assert.deepEqual(params, { scope: 'admin' });
      return app;
    },
    insert: async (target, row) => {
      state.writes++;
      assert.ok(Object.isFrozen(target.app.config) && target.app === app && target.projectId === '11');
      state.stored.push({ ...row, ROWID: '2001' });
      if (state.loseReply) throw Error('pending');
      return state.result ?? 'success';
    } };
  const start = () => createProgressJob(options);
  return { state, options, job, context, app, start, invoke: (run = start()) => run(job, context) };
}

test('only the closed fictional revision can write one stop marker, readable by a separate cold voice worker', async () => {
  const f = fixture();
  const run = f.start();
  await f.invoke(run);
  assert.deepEqual(f.state.closes, [true]);
  const [row] = f.state.stored;
  assert.equal(row.KIND, 'call_progress');
  assert.doesNotMatch(JSON.stringify(row), /Harbor|Plumbing|Drains|visit|blocked|true|fictional/i);
  const { binding } = f.options;
  assert.ok(verifyStoredStop(binding, row));
  const { projectId, operatorDigest, revision, stopRevision } = binding;
  const keySecret = hash(JSON.stringify(['stopped-practice/1', projectId, operatorDigest, revision, stopRevision]));
  const seal = (...parts) => keyedDigest(keySecret, 'telnyx-demo-v1', parts);
  const effects = createCatalystEffects({ environment: 'development', table: 'DemoVoiceEffectsV1',
    writer: { projectId, app: { config: Object.freeze({ ...f.app.config }) } }, auditor: f.app, keySecret, timeoutMs: 1000 });
  const reader = createProgress({ effects, seal, release: keySecret });
  const address = reader.address(revision, stopRevision);
  assert.equal(await reader.load(address, 'blocked'), true);
  await assert.rejects(reader.requireClear(address));
  assert.equal(await reader.load(address, 'assigned'), null);
  await f.invoke(run);
  await f.invoke();
  assert.deepEqual(f.state.closes, [true, false, false]);
  assert.equal(f.state.writes, 1);
});

test('unbound, unavailable or unapproved job exits before opening a writer', async () => {
  const unbound = fixture();
  await unbound.invoke(entry);
  assert.deepEqual(unbound.state.closes, [false]);
  for (const change of [
    f => f.options.ready = () => false, f => f.options.version = '24.22.0',
    f => f.options.binding.newField = 'not allowed', f => f.options.binding.poolId = '14',
    f => f.options.binding.projectId = '15', f => f.options.binding.revision = f.options.binding.operatorDigest,
    f => f.options.binding.expiresAt = new Date(f.state.clock).toISOString(),
    f => f.options.binding.expiresAt = new Date(f.state.clock + 7200001).toISOString(),
    f => f.job.getAllJobParams = () => ({ mode: 'verify_stopped_visit', target: 'other' }),
    f => f.job.getJobpoolDetails = () => ({ id: 12, type: 'Webhook' }),
  ]) {
    const f = fixture();
    change(f);
    await f.invoke();
    assert.deepEqual(f.state.closes, [false]);
    assert.equal(f.state.initialized, 0);
  }
});

test('wrong tenant, active or changed visit, assignment and access drift prevent any insert', async () => {
  const list = [fixture({ visit: { ...active, companyName: 'Other Company' } }),
    fixture({ ended: active.expiresAt }), fixture({ owner: hash('other owner') })];
  for (const change of [
    f => f.app.config.environment = 'Production', f => f.app.config.projectId = '22',
    f => f.app.credential.strictScope = false, f => f.app.credential.getCurrentUser = () => 'user',
    f => f.state.events.pop(), f => f.state.events.push(f.state.events[0]),
    f => f.options.binding.stopRevision = hash('other stop'), f => f.state.assigned = true,
    f => f.state.onRead = () => { f.app.config = { ...f.app.config }; },
    f => f.state.onRead = () => { f.state.clock += 1800000; },
  ]) {
    const f = fixture();
    change(f);
    list.push(f);
  }
  for (const f of list) {
    await f.invoke();
    assert.deepEqual(f.state.closes, [false]);
    assert.equal(f.state.writes, 0);
  }
});

test('transport loss, contradictory response or changed readback stays held and cannot be replayed', async () => {
  for (const change of [
    f => f.state.loseReply = true, f => f.state.result = 'unknown', f => f.state.result = 'duplicate',
    f => f.state.onRead = (table, rows) => { if (f.state.writes && table === 'DemoVoiceEffectsV1') rows[0].CONTENT = '{}'; },
    f => f.state.onRead = () => { if (f.state.writes) f.state.assigned = true; },
  ]) {
    const f = fixture();
    change(f);
    await f.invoke();
    f.options.binding.expiresAt = new Date(f.state.clock + 300000).toISOString();
    await f.invoke();
    assert.deepEqual(f.state.closes, [false, false]);
    assert.equal(f.state.writes, 1);
  }
});

test('independent audit binds the exact scope and all immutable fields without renewing authority', async () => {
  const f = fixture();
  await f.invoke();
  const [row] = f.state.stored;
  const { binding } = f.options;
  f.state.clock = Date.parse(binding.expiresAt) + 1;
  assert.equal(verifyStoredStop(binding, row), true);
  for (const key of Object.keys(row)) {
    assert.throws(() => verifyStoredStop(binding, { ...row, [key]: key === 'OWNER' ? randomUUID() : 'changed' }));
  }
  for (const key of ['operatorDigest', 'revision', 'stopRevision', 'projectId']) {
    assert.throws(() => verifyStoredStop({ ...binding, [key]: key === 'projectId' ? '321' : hash(key) }, row));
  }
  await f.invoke();
  assert.deepEqual(f.state.closes, [true, false]);
});
