'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { fixture, pendingAssignment } = require('./test-fixture');

async function savedEvents() {
  const f = fixture();
  const { journal, permit } = pendingAssignment(f);
  const pairs = Array.from({ length: 16 }, (_, i) => ['evidence_' + i, permit]);
  const values = [];
  for (const [i, pair] of pairs.entries()) {
    const value = i % 3 === 1 ? null : { version: i };
    if (value) assert.equal(await journal.record(...pair, value), true);
    values.push(value);
  }
  return { db: f.db, journal, pairs, values };
}

test('one query observes the entire direct decision in order, including absent effects', async () => {
  const { db, journal, pairs, values } = await savedEvents();
  const writes = db.state.attempts.length;
  for (const count of [1, 5, 6, 7, 14, 15]) {
    const before = db.state.reads;
    assert.deepEqual(await journal.batch(pairs.slice(0, count)), values.slice(0, count));
    assert.equal(db.state.reads - before, 1);
  }
  const observed = db.state.reads;
  for (const invalid of [[], pairs, [pairs[0], pairs[0]]]) await assert.rejects(journal.batch(invalid));
  assert.equal(db.state.reads, observed);
  assert.equal(db.state.attempts.length, writes);
});

test('an ambiguous direct decision never returns a partial result or repeats a failed read', async () => {
  const { db, journal, pairs, values } = await savedEvents();
  const { auditor } = db.options;
  const read = auditor.zcql;
  const keys = pairs.slice(0, 7);
  const writes = db.state.attempts.length;
  const other = [...db.rows.values()].find(row => row.KIND === 'call_progress');
  for (const change of [
    () => { throw new Error('unavailable'); },
    rows => [rows[0], ...rows],
    rows => [{ DemoVoiceEffectsV1: { ...other, OPERATION_KEY: 'f'.repeat(64) } }, ...rows],
    rows => rows.map((row, i) => i ? row : { DemoVoiceEffectsV1: { ...row.DemoVoiceEffectsV1,
      ROWID: rows[1].DemoVoiceEffectsV1.ROWID } }),
    rows => rows.map((row, i) => i ? row : { DemoVoiceEffectsV1: { ...row.DemoVoiceEffectsV1, CONTENT: 'changed' } }),
  ]) {
    auditor.zcql = () => ({ async executeZCQLQuery(sql) { return change(await read().executeZCQLQuery(sql)); } });
    const before = db.state.reads;
    await assert.rejects(journal.batch(keys));
    assert.equal(db.state.reads - before, 1);
    auditor.zcql = read;
    assert.deepEqual(await journal.batch(keys), values.slice(0, keys.length));
  }
  assert.equal(db.state.attempts.length, writes);
});
