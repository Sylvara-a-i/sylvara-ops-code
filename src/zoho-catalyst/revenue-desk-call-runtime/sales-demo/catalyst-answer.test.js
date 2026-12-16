'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { createCatalystEffects, EffectPending, TABLE } = require('./catalyst-effects');

const hex = digit => digit.repeat(64);
const callKey = 'call_' + hex('a');
const legRef = hex('b');
const ref = { callKey, legRef };
const command = { ...ref, action: 'answer', visitKey: hex('c'), binding: hex('d') };

function fixture() {
  const config = Object.freeze({ projectId: '101', environment: 'Development' });
  const rows = new Map();
  const attempts = [];
  const state = {};
  const writer = { app: { config }, projectId: config.projectId };
  const auditor = { config, zcql: () => ({ executeZCQLQuery(query) {
    if (state.offline) throw new Error('Unavailable');
    const keys = [...query.matchAll(/OPERATION_KEY = '([a-f0-9]{64})'/g)].map(m => m[1]);
    assert.ok(keys.length === 1 || keys.length === 2);
    const where = keys.map(key => "OPERATION_KEY = '" + key + "'").join(' OR ');
    assert.equal(query, 'SELECT * FROM DemoVoiceEffectsV1 WHERE ' + where + ' LIMIT ' + (keys.length + 1));
    return keys.filter(key => rows.has(key)).map(key => ({ [TABLE]: { ...rows.get(key) } }));
  } }) };
  const open = () => createCatalystEffects({ table: TABLE, environment: 'development', writer, auditor,
    timeoutMs: 500, keySecret: hex('e') }, async (target, row) => {
    assert.equal(target.app, writer.app);
    attempts.push(row.KIND);
    if (rows.has(row.OPERATION_KEY) || [...rows.values()].some(r => r.CALL_KEY === row.CALL_KEY)) return 'duplicate';
    rows.set(row.OPERATION_KEY, { ...row, ROWID: String(rows.size + 1) });
    if (row.KIND === state.lose) throw new Error('Reply lost');
    return 'success';
  });
  const first = open();
  async function claim() {
    const owner = await first.claimCommand(command);
    return { visit: command.visitKey, identity: hex('1'), release: hex('2'), revision: hex('3'),
      eventId: hex('4'), eventDigest: hex('5'), binding: command.binding, owner,
      prepared: 1, initiatedAt: 2, commandAt: 2, acknowledgedAt: 3 };
  }
  return { open, state, first, claim, auditor, rows, attempts,
    row: kind => [...rows.values()].find(r => r.KIND === kind) };
}

test('a second worker can verify the receipt but cannot record it or rearm the command', async () => {
  const f = fixture();
  const answer = await f.claim();
  const second = f.open();
  assert.equal(second.projectId, '101');
  await assert.rejects(second.readAnswer(ref), EffectPending);
  await assert.rejects(second.recordAnswer({ ...ref, answer }));
  f.state.lose = 'answer_receipt';
  const results = await Promise.allSettled([1, 2].map(() => f.first.recordAnswer({ ...ref, answer })));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  const saved = await second.readAnswer(ref);
  assert.ok(Object.isFrozen(saved));
  assert.deepEqual(saved, answer);
  await assert.rejects(second.recordAnswer({ ...ref, answer: saved }));
  await assert.rejects(second.readAnswer({ ...ref, legRef: hex('7') }));
  await assert.rejects(second.readAnswer({ ...ref, callKey: 'call_' + hex('7') }));
  for (const kind of ['answer', 'reservation']) f.rows.delete(f.row(kind).OPERATION_KEY);
  await assert.rejects(second.readAnswer(ref));
  assert.equal(await second.claimCommand(command), null);
  assert.deepEqual(f.attempts, ['answer', 'reservation', 'answer_receipt']);
});

test('reject malformed or non-canonical acknowledgment evidence before writing', async () => {
  const f = fixture();
  const answer = await f.claim();
  for (const input of [{ ...answer, extra: 'other' }, { owner: answer.owner, ...answer },
    { ...answer, prepared: 0 }, { ...answer, acknowledgedAt: Number.MAX_SAFE_INTEGER + 1 },
    { ...answer, initiatedAt: 3 }, { ...answer, commandAt: 1 }, { ...answer, eventId: 'provider-id' },
    { ...answer, owner: randomUUID() }, { ...answer, get eventDigest() { throw new Error('getter'); } }]) {
    await assert.rejects(f.first.recordAnswer({ ...ref, answer: input }), /Demo evidence unavailable/);
  }
  assert.equal(f.rows.size, 2);
});

test('bound pending owners and never reclaim an expired or over-capacity command', async t => {
  let clock = 1;
  t.mock.method(performance, 'now', () => clock);
  const f = fixture();
  const answer = await f.claim();
  const other = number => {
    const token = number.toString(16).padStart(64, '0');
    return { ...command, visitKey: token, callKey: 'call_' + token, legRef: token };
  };
  for (let i = 1; i < 64; i++) assert.ok(await f.first.claimCommand(other(i)));
  await assert.rejects(f.first.claimCommand(other(64)));
  clock += 60_000;
  await assert.rejects(f.first.recordAnswer({ ...ref, answer }));
  assert.equal(await f.first.claimCommand(command), null);
  assert.equal(await f.first.claimCommand(other(64)), null);
  assert.ok(await f.first.claimCommand(other(65)));
});

test('replaced command or reservation, altered visit, binding or leg cannot mint a receipt', async () => {
  for (const fault of ['answer', 'reservation', 'visit', 'binding', 'leg']) {
    const f = fixture();
    const answer = await f.claim();
    if (f.row(fault)) f.row(fault).ROWID = '99';
    const altered = ['visit', 'binding'].includes(fault) ? { ...answer, [fault]: hex('7') } : answer;
    await assert.rejects(f.first.recordAnswer({ callKey, legRef: fault === 'leg' ? hex('7') : legRef, answer: altered }));
    await assert.rejects(f.first.recordAnswer({ ...ref, answer }));
    assert.equal(f.rows.size, 2);
  }
});

test('receipt readback detects lost rows, replaced physical identities and damaged evidence', async () => {
  const f = fixture();
  await f.first.recordAnswer({ ...ref, answer: await f.claim() });
  const second = f.open();
  for (const kind of ['answer', 'reservation', 'answer_receipt']) {
    const row = f.row(kind);
    const fields = kind === 'answer_receipt' ? ['CONTENT', 'SEAL'] : ['ROWID', 'SEAL', 'OWNER', 'CALL_KEY', 'RECEIPT_KEY'];
    for (const name of fields) {
      const original = row[name];
      row[name] = name === 'ROWID' ? '77' : hex('9');
      await assert.rejects(second.readAnswer(ref));
      row[name] = original;
    }
    f.rows.delete(row.OPERATION_KEY);
    await assert.rejects(second.readAnswer(ref));
    f.rows.set(row.OPERATION_KEY, row);
  }
});

test('stop is independent of answer success and remains effective across workers and audit failures', async () => {
  const f = fixture();
  const second = f.open();
  await f.first.requireOpen(callKey);
  f.state.lose = 'call_stop';
  await Promise.all([second.stopCall(callKey), f.first.stopCall(callKey)]);
  assert.equal(f.rows.size, 1);
  const other = 'call_' + hex('8');
  await second.requireOpen(other);
  await assert.rejects(f.first.requireOpen(callKey));
  f.row('call_stop').SEAL = hex('1');
  await assert.rejects(f.open().requireOpen(callKey));
  await assert.rejects(second.requireOpen('invalid'));
  f.state.offline = true;
  await assert.rejects(second.requireOpen(other), EffectPending);
  f.state.offline = false;
  f.auditor.config = Object.freeze({ projectId: '102', environment: 'Development' });
  await assert.rejects(second.requireOpen(other));
});
