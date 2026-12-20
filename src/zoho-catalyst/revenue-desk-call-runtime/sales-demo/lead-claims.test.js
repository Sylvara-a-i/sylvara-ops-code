'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { createLeadClaims } = require('./lead-claims');

const hex = () => randomBytes(32).toString('hex');
const digest = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const claim = () => Object.freeze({ key: hex(), owner: randomUUID(), content: hex() });

function fixture() {
  const projectId = '101';
  const state = { rows: [], reads: 0, writes: [], ready: true };
  const app = () => ({ config: Object.freeze({ projectId, environment: 'Development' }),
    credential: { strictScope: true, getCurrentUser: () => 'admin' } });
  const writer = app(), auditor = app();
  auditor.zcql = () => ({ async executeZCQLQuery(query) {
    state.reads++;
    const batch = /^SELECT \* FROM DemoOperatorEventsV1 WHERE OPERATION_KEY IN \(([^)]+)\) OR REVISION_KEY IN \(([^)]+)\) LIMIT 5$/.exec(query);
    if (batch) {
      const [operations, revisions] = batch.slice(1).map(list => {
        const fields = list.split(',');
        assert.equal(fields.length, 4);
        assert.equal(new Set(fields).size, 4);
        return fields.map(value => /^'([a-f0-9]{64})'$/.exec(value)[1]);
      });
      const hits = state.rows.filter(row => operations.includes(row.OPERATION_KEY) || revisions.includes(row.REVISION_KEY));
      await state.onRead?.();
      return hits.slice(0, 5).map(row => ({ DemoOperatorEventsV1: { ...row } }));
    }
    const match = /^SELECT \* FROM DemoOperatorEventsV1 WHERE OPERATION_KEY = '([a-f0-9]{64})' OR REVISION_KEY = '([a-f0-9]{64})' LIMIT 2$/.exec(query);
    assert.ok(match);
    const selected = state.rows.filter(row => row.OPERATION_KEY === match[1] || row.REVISION_KEY === match[2]);
    await state.onRead?.();
    return selected.map(row => ({ DemoOperatorEventsV1: { ...row } }));
  } });
  const settings = { enabled: true, projectId, writer, auditor, keySecret: hex(),
    env: { X_ZOHO_CATALYST_ENVIRONMENT: 'Development' }, timeoutMs: 3000 };
  const cold = () => createLeadClaims(settings, { ready: () => state.ready, async insert(target, row) {
    state.writes.push({ target, row });
    if (state.disconnected) throw new Error('synthetic private details');
    const exists = state.rows.some(prior => prior.OPERATION_KEY === row.OPERATION_KEY
      || prior.REVISION_KEY === row.REVISION_KEY);
    if (!exists) state.rows.push({ ...row, ROWID: String(state.rows.length + 1) });
    if (state.lost) throw new Error('synthetic private details');
    return exists ? 'duplicate' : 'success';
  } });
  return { settings, state, cold };
}

test('Lead claims require a pinned Development project and distinct strict admin apps', () => {
  assert.equal(createLeadClaims(), undefined);
  assert.equal(createLeadClaims({ enabled: false }), undefined);
  for (const edit of [
    s => { s.env.X_ZOHO_CATALYST_ENVIRONMENT = 'Production'; },
    s => { s.env.ZC_SECURE = 'override'; },
    s => { s.projectId = '102'; },
    s => { s.writer = s.auditor; },
    s => { s.writer.credential = s.auditor.credential; },
    s => { s.writer.credential.strictScope = false; },
    s => { s.auditor.credential.getCurrentUser = () => 'user'; },
    s => { s.auditor.config = { ...s.auditor.config }; },
    s => { s.writer.config = Object.freeze({ ...s.writer.config, environment: 'Production' }); },
    s => { s.keySecret = ''; },
    s => { s.table = 'other'; },
    s => { s.timeoutMs = 3501; },
  ]) {
    const { settings, cold } = fixture();
    edit(settings);
    assert.throws(cold);
  }
});

test('sealed claims survive restart and cannot reserve an operator predecessor directly', async () => {
  const { settings, state, cold } = fixture();
  const item = claim(), store = cold();
  assert.equal(await store.receipt(item.key), null);
  assert.equal(await store.reserve(item), 'inserted');
  assert.equal(state.reads, 3);
  const [{ target, row }] = state.writes;
  assert.ok(Object.isFrozen(target) && Object.isFrozen(row));
  assert.equal(target.app, settings.writer);
  assert.equal(target.projectId, settings.projectId);
  assert.equal(row.EVENT_KIND, 'lead_claim');
  assert.equal(row.OPERATION_KEY, digest('lead-claim/1', settings.projectId, item.key));
  assert.equal(row.REVISION_KEY, digest('lead-claim-revision/1', settings.projectId, item.key));
  assert.equal(JSON.stringify(row).includes(item.key), false);
  assert.equal(JSON.stringify(row).includes(settings.keySecret), false);
  const saved = await cold().receipt(item.key);
  assert.deepEqual(saved, item);
  assert.ok(Object.isFrozen(saved));
  assert.equal(await cold().reserve(item), 'duplicate');
  assert.equal(await cold().reserve({ ...claim(), key: item.key }), 'duplicate');
  assert.equal(state.writes.length, 1);
  settings.keySecret = hex();
  await assert.rejects(cold().reserve(item), /Lead action unconfirmed/);
  assert.equal(state.writes.length, 1);
});

test('one fresh history read maps unordered slots, missing actions and later corrections across restarts', async () => {
  const { cold, state } = fixture();
  const items = Array.from({ length: 4 }, claim);
  const keys = items.map(item => item.key);
  const store = cold();
  assert.deepEqual(await store.history(...keys), [null, null, null, null]);
  assert.equal(state.reads, 1);
  for (const i of [3, 2]) assert.equal(await cold().reserve(items[i]), 'inserted');
  const before = state.reads;
  assert.deepEqual(await store.history(...keys), [null, null, items[2], items[3]]);
  assert.equal(state.reads, before + 1);
  for (const i of [1, 0]) assert.equal(await cold().reserve(items[i]), 'inserted');
  assert.deepEqual(await store.history(...keys), items);
  assert.equal(state.writes.length, 4);
});

test('history rejects invalid keys, partial index hits, duplicate rows, damaged content and withdrawn access', async () => {
  const { cold, state, settings } = fixture();
  const items = Array.from({ length: 4 }, claim);
  const keys = items.map(item => item.key);
  const read = cold().history;
  await assert.rejects(read(...keys.slice(1)));
  await assert.rejects(read(keys[1], ...keys.slice(1)));
  await assert.rejects(read('invalid', ...keys.slice(1)));
  assert.equal(state.reads, 0);
  for (const item of items) await cold().reserve(item);
  const [a, b, c, d] = state.rows;
  for (const rows of [
    [{ ...a, OPERATION_KEY: hex() }], [{ ...a, REVISION_KEY: hex() }],
    [{ ...a, REVISION_KEY: b.REVISION_KEY }], [{ ...a, CONTENT: b.CONTENT }],
    [a, { ...b, ROWID: a.ROWID }], [a, { ...a, ROWID: '99' }], [a, b, c, d, { ...a, ROWID: '99' }],
  ]) {
    state.rows = rows;
    await assert.rejects(read(...keys), { message: 'Lead action unconfirmed.' });
  }
  state.rows = [];
  state.onRead = () => { settings.enabled = false; };
  await assert.rejects(read(...keys), /Lead action unconfirmed/);
  assert.equal(state.writes.length, 4);
});

test('only digest fields and a random owner may cross the storage boundary', async () => {
  const { cold, state } = fixture();
  const store = cold(), item = claim();
  for (const delta of [{ key: 'visit' }, { content: 'company' }, { owner: 'lead' }, { leadId: '101' },
    { key: [item.key] }, { content: [item.content] }, { [Symbol()]: 'extra' }]) {
    await assert.rejects(store.reserve({ ...item, ...delta }));
  }
  await assert.rejects(store.receipt('another key'));
  assert.equal(state.reads, 0);
  assert.equal(state.writes.length, 0);
});

test('missing acknowledgment reconciles one exact write, never dispatches again or reflects provider errors', async () => {
  const { state, cold } = fixture();
  state.lost = true;
  const item = claim();
  assert.equal(await cold().reserve(item), 'inserted');
  assert.deepEqual(await cold().receipt(item.key), item);
  state.disconnected = true;
  await assert.rejects(cold().reserve(claim()), { message: 'Lead action unconfirmed.' });
  assert.equal(state.writes.length, 2);
  assert.equal(state.rows.length, 1);
});

test('competing cold workers never share ownership even with the same input and lost responses', async () => {
  for (const lost of [false, true]) {
    const { state, cold } = fixture(), gate = Promise.withResolvers(), item = claim();
    state.lost = lost;
    state.onRead = () => {
      if (state.reads === 2) gate.resolve();
      return gate.promise;
    };
    const results = await Promise.allSettled([cold().reserve(item), cold().reserve(item)]);
    assert.equal(results.filter(result => result.value === 'inserted').length, 1);
    assert.equal(results.filter(result => lost ? result.status === 'rejected' : result.value === 'duplicate').length, 1);
    assert.equal(state.writes.length, 2);
    assert.equal(state.rows.length, 1);
    assert.deepEqual(await cold().receipt(item.key), item);
  }
});

test('unverified, duplicated or transplanted rows hold both lookup and acquisition', async () => {
  const { state, cold } = fixture();
  const a = claim(), b = claim();
  await cold().reserve(a);
  await cold().reserve(b);
  const [first, second] = state.rows;
  for (const delta of [{ ROWID: '' }, { EVENT_KIND: 'visit' }, { OPERATION_KEY: hex() }, { REVISION_KEY: hex() },
    { CONTENT: second.CONTENT }, { CONTENT: ' ' + first.CONTENT }, { CONTENT: 'invalid' },
    { CONTENT: JSON.stringify({ ...JSON.parse(first.CONTENT), owner: randomUUID() }) }]) {
    state.rows = [{ ...first, ...delta }];
    await assert.rejects(cold().receipt(a.key), /Lead action unconfirmed/);
    await assert.rejects(cold().reserve(a), /Lead action unconfirmed/);
  }
  state.rows = [first, first];
  await assert.rejects(cold().receipt(a.key));
  assert.equal(state.writes.length, 2);
});

test('authorization and SDK scope are checked across every asynchronous boundary', async () => {
  for (const edit of [
    s => { s.enabled = false; },
    s => { s.writer.config = Object.freeze({ ...s.writer.config }); },
    s => { s.auditor.credential.strictScope = false; },
    s => { s.writer.credential.getCurrentUser = () => 'user'; },
    s => { s.env.X_ZOHO_CATALYST_ENVIRONMENT = 'Production'; },
    (_, state) => { state.ready = false; },
  ]) {
    for (const read of [1, 2]) {
      const { settings, state, cold } = fixture();
      state.onRead = () => { if (state.reads === read) edit(settings, state); };
      await assert.rejects(cold().reserve(claim()), /Lead action unconfirmed/);
      assert.equal(state.writes.length, read - 1);
    }
  }
});

test('a timed-out preflight cannot resume into a write', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { state, cold } = fixture(), started = Promise.withResolvers(), read = Promise.withResolvers();
  state.onRead = () => { started.resolve(); return read.promise; };
  const pending = cold().reserve(claim());
  await started.promise;
  t.mock.timers.tick(3000);
  await assert.rejects(pending, /Lead action unconfirmed/);
  read.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.writes.length, 0);
});
