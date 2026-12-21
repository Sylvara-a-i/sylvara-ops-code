'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createCatalystEffects, createAliasEffects, createEffectRows, EffectPending, TABLE } = require('./catalyst-effects');

const keySecret = 's'.repeat(64);
const claimed = Date.UTC(2026, 0, 1);
const observedAt = claimed + 300;
const input = Object.freeze({ operationKey: 'demo_' + 'a'.repeat(64), payloadDigest: 'b'.repeat(64),
  messageKey: 'c'.repeat(64), report: '{"issue":"Synthetic issue"}', claimed });

test('the alias tablet needs only the pinned auditor and the listener adds one operation', async () => {
  const config = Object.freeze({ projectId: '101', environment: 'Development' });
  const writer = { app: { config }, projectId: config.projectId };
  let reads = 0, writes = 0;
  const auditor = { config, zcql: () => ({ executeZCQLQuery() { reads++; return []; } }) };
  const settings = { environment: 'development', table: TABLE, auditor, keySecret, timeoutMs: 300 };
  const display = createAliasEffects(settings);
  const listener = createAliasEffects({ ...settings, writer }, () => { writes++; });
  const methods = ['projectId', 'readAnsweredCall', 'readProgress', 'readProgressBatch',
    'verify', 'verifyNotification', 'readAliasArrival', 'requireUnclaimedRequest'];
  assert.deepEqual(Reflect.ownKeys(display).sort(), [...methods].sort());
  assert.deepEqual(Reflect.ownKeys(listener).sort(), [...methods, 'recordAliasArrival'].sort());
  for (const view of [display, listener]) {
    assert.ok(Object.isFrozen(view));
    assert.equal(view.projectId, config.projectId);
    await assert.rejects(view.verify('request', input.operationKey, input.payloadDigest, input.report, null, false),
      EffectPending);
    assert.equal(await view.readAliasArrival(input, 'd'.repeat(64)), null);
  }
  assert.equal(reads, 4);
  writer.app.config = Object.freeze({ ...config });
  await assert.rejects(listener.readAliasArrival(input, 'd'.repeat(64)));
  assert.equal(await display.readAliasArrival(input, 'd'.repeat(64)), null);
  auditor.config = Object.freeze({ ...config });
  await assert.rejects(display.readAliasArrival(input, 'd'.repeat(64)));
  assert.equal(reads, 5);
  assert.equal(writes, 0);
});

test('no accidental alias writer, mixed clients, wrong environment or general worker without a writer', () => {
  const config = Object.freeze({ projectId: '101', environment: 'Development' });
  const auditor = { config, zcql() {} };
  const writer = { app: { config }, projectId: config.projectId };
  const settings = { environment: 'development', table: TABLE, auditor, keySecret, timeoutMs: 300 };
  assert.throws(() => createCatalystEffects(settings));
  assert.throws(() => createAliasEffects(settings, () => {}));
  assert.throws(() => createAliasEffects({ ...settings, writer }, null));
  for (const patch of [{ environment: 'production' }, { table: 'Other' }, { auditor: { ...auditor, config: { ...config } } },
    { auditor: { ...auditor, config: Object.freeze({ ...config, environment: 'Production' }) } },
    { writer: undefined }, { writer: { ...writer, app: auditor } }, { writer: { ...writer, projectId: '102' } },
    { writer: { ...writer, send() {} } }, { submit() {} }, { outbound: {} }, { [Symbol()]: 'extra' }]) {
    assert.throws(() => createAliasEffects({ ...settings, ...patch }));
  }
});

async function fixture() {
  const rows = new Map();
  const attempts = [];
  const state = {};
  function connect(projectId = '101') {
    const config = Object.freeze({ projectId, environment: 'Development' });
    const writer = { app: { config }, projectId };
    const auditor = { config, zcql: () => ({ executeZCQLQuery(sql) {
      const keys = [...sql.matchAll(/OPERATION_KEY = '([a-f0-9]{64})'/g)].map(match => match[1]);
      const where = keys.map(key => "OPERATION_KEY = '" + key + "'").join(' OR ');
      const matches = keys.flatMap(key => rows.has(key) ? [{ [TABLE]: { ...rows.get(key) } }] : []);
      if (sql.startsWith('SELECT OPERATION_KEY ')) {
        const binding = / OR BINDING = '([a-f0-9]{64})'/.exec(sql)?.[1];
        assert.equal(keys.length, 4);
        assert.ok(binding);
        assert.equal(sql, 'SELECT OPERATION_KEY FROM ' + TABLE + ' WHERE ' + where + " OR BINDING = '" + binding + "' LIMIT 1");
        return matches.slice(0, 1);
      }
      assert.ok(keys.length === 1 || keys.length === 2);
      assert.equal(sql, 'SELECT * FROM ' + TABLE + ' WHERE ' + where + ' LIMIT ' + (keys.length + 1));
      if (keys.length === 2) state.onPair?.();
      if (state.unavailable) throw new Error('Unavailable');
      if (state.duplicate && matches[0]?.[TABLE].KIND === 'alias_arrival') return matches.concat(matches);
      return matches;
    } }) };
    return createCatalystEffects({ environment: 'development', table: TABLE, writer, auditor, keySecret, timeoutMs: 300 },
      async (target, row) => {
        assert.equal(target.app, writer.app);
        attempts.push(row.KIND);
        if (rows.has(row.OPERATION_KEY)) return 'duplicate';
        rows.set(row.OPERATION_KEY, { ...row, ROWID: String(rows.size + 1) });
        if (row.KIND === 'alias_arrival') {
          state.onInsert?.();
          if (state.lost) throw new Error('Lost reply');
        }
        return 'success';
      });
  }
  function open(projectId) {
    const effects = connect(projectId);
    return { ...effects, recordAliasArrival: (request, winner, at, signal) =>
      effects.recordAliasArrival(request, winner, at, signal, () => assert.ok(!state.revoked)) };
  }
  const store = open();
  await store.commit('request', input.operationKey, input.payloadDigest, input.report);
  const winner = await (await store.claimNotification(input))();
  const find = kind => [...rows.values()].find(row => row.KIND === kind);
  return { rows, attempts, state, open, winner, find };
}

test('a lost alias reply is independently recoverable without another write or a replacement send', async () => {
  const { open, winner, rows, attempts, state, find } = await fixture();
  assert.equal(await open().readAliasArrival(input, winner), null);
  state.lost = true;
  assert.equal(await open().recordAliasArrival(input, winner, observedAt), observedAt);
  assert.equal(await open().readAliasArrival(input, winner), observedAt);
  assert.equal(await open().recordAliasArrival(input, winner, observedAt), observedAt);
  const saved = find('alias_arrival');
  assert.equal(saved.CONTENT, String(observedAt));
  assert.doesNotMatch(JSON.stringify(saved), /Synthetic|demo_|@/);
  await assert.rejects(open().recordAliasArrival(input, winner, observedAt + 1));
  assert.equal(rows.size, 3);
  rows.delete(find('notification').OPERATION_KEY);
  await assert.rejects(open().recordAliasArrival(input, winner, observedAt), EffectPending);
  await assert.rejects(open().claimNotification(input));
  assert.deepEqual(attempts, ['request', 'notification', 'alias_arrival']);
});

test('competing observations have one immutable timestamp and verify the parent again before insertion', async () => {
  const { open, winner, rows, attempts, find } = await fixture();
  for (const change of [{ operationKey: input.operationKey.slice(5) }, { messageKey: 'd'.repeat(64) },
    { payloadDigest: 'e'.repeat(64) }, { report: '{"issue":"other"}' }, { claimed: String(claimed) }]) {
    await assert.rejects(open().recordAliasArrival({ ...input, ...change }, winner, observedAt));
  }
  for (const invalid of [claimed - 1, claimed + 60001, String(observedAt), NaN, observedAt + 0.5]) {
    await assert.rejects(open().recordAliasArrival(input, winner, invalid));
  }
  const notification = find('notification');
  const original = notification.ROWID;
  notification.ROWID = '999';
  await assert.rejects(open().recordAliasArrival(input, winner, observedAt));
  notification.ROWID = original;
  assert.deepEqual(attempts, ['request', 'notification']);
  const results = await Promise.allSettled([claimed, claimed + 60000].map(at =>
    open().recordAliasArrival(input, winner, at)));
  const successes = results.filter(item => item.status === 'fulfilled');
  assert.equal(successes.length, 1);
  assert.equal(await open().readAliasArrival(input, winner), successes[0].value);
  assert.equal(rows.size, 3);
});

test('missing, unavailable, duplicate, rebound or malformed alias evidence have distinct outcomes', async () => {
  const { open, state, winner, find, rows } = await fixture();
  state.unavailable = true;
  await assert.rejects(open().readAliasArrival(input, winner), EffectPending);
  state.unavailable = false;
  await open().recordAliasArrival(input, winner, observedAt);
  await assert.rejects(open('102').readAliasArrival(input, winner));
  await assert.rejects(open().readAliasArrival(input, 'f'.repeat(64)));
  await assert.rejects(open().readAliasArrival({ ...input, claimed: claimed - 1 }, winner));
  await assert.rejects(open().readAliasArrival({ ...input, messageKey: 'd'.repeat(64) }, winner));
  state.duplicate = true;
  await assert.rejects(open().readAliasArrival(input, winner));
  state.duplicate = false;
  const saved = find('alias_arrival');
  const { seal } = createEffectRows(keySecret);
  const fields = { operation: saved.OPERATION_KEY, kind: saved.KIND, content: saved.CONTENT, binding: saved.BINDING,
    owner: saved.OWNER, call: saved.CALL_KEY, leg: saved.LEG_KEY, receipt: saved.RECEIPT_KEY };
  for (const changed of [
    { ...saved, ROWID: '' }, { ...saved, SEAL: '0'.repeat(64) }, { ...saved, CONTENT: String(observedAt + 1) },
    ...[{ content: saved.CONTENT + '.0' }, { content: String(claimed - 1) }, { owner: 'bad' },
      { binding: '0'.repeat(64) }, { call: 'd'.repeat(64) }, { kind: 'inbox' }].map(change =>
      ({ ...seal({ ...fields, ...change }), ROWID: saved.ROWID })),
  ]) {
    rows.set(saved.OPERATION_KEY, changed);
    await assert.rejects(open().readAliasArrival(input, winner));
  }
});

test('loss of authority during the final pair read or insert prevents an acknowledgment', async () => {
  const { open, state, winner, attempts } = await fixture();
  state.onPair = () => { state.revoked = true; };
  await assert.rejects(open().recordAliasArrival(input, winner, observedAt));
  assert.deepEqual(attempts, ['request', 'notification']);
  delete state.onPair;
  state.revoked = false;
  state.onInsert = () => { state.revoked = true; };
  await assert.rejects(open().recordAliasArrival(input, winner, observedAt));
  assert.equal(await open().readAliasArrival(input, winner), observedAt);
});

test('a cancelled alias lookup or parent check cannot dispatch an insert, and an issued write stays spent', async () => {
  const { open, state, winner, attempts } = await fixture();
  const controller = new AbortController();
  state.onPair = () => controller.abort();
  await assert.rejects(open().recordAliasArrival(input, winner, observedAt, controller.signal), { name: 'AbortError' });
  await assert.rejects(open().readAliasArrival(input, winner, controller.signal), { name: 'AbortError' });
  assert.deepEqual(attempts, ['request', 'notification']);
  const issued = new AbortController();
  state.onInsert = () => issued.abort();
  await assert.rejects(open().recordAliasArrival(input, winner, observedAt, issued.signal), { name: 'AbortError' });
  assert.equal(await open().readAliasArrival(input, winner), observedAt);
  assert.deepEqual(attempts, ['request', 'notification', 'alias_arrival']);
});
