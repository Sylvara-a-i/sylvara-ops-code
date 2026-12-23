'use strict';

const assert = require('node:assert/strict');
const { createSecretKey, randomBytes } = require('node:crypto');
const test = require('node:test');
const { setImmediate: turn } = require('node:timers/promises');
const { createEffectRows } = require('../sales-demo/catalyst-effect-records');
const { readQualifiedConversation } = require('../scripts/qualified-conversation-review');
const { readQualifiedConversationRetention } = require('../scripts/qualified-conversation-retention');
const { directNoticeVersion } = require('../scripts/review-direct-media');
const { createJournal } = require('./journal');
const { split } = require('./split-fixture');
const { fixture, NOW } = require('./test-fixture');

const hex = () => randomBytes(32).toString('hex');

// Exercise the split-host admission and archive. Only opaque placeholders
// enter the caption path, and no plaintext appears in an assertion.
async function stored(t, limited = false, loseAck = false) {
  const noticeVersion = directNoticeVersion({ noticeSha256: hex(), alternativeSha256: hex() });
  const policy = { archiveRef: hex(), reviewerRef: hex(), purpose: 'fictional_qa', noticeVersion,
    deleteAt: NOW + 86400000 };
  const f = fixture('a', undefined, { mode: 'qualification', conversation: policy,
    ...(limited && { parentBudgetSeconds: 120, applyParentLimit: true }) });
  const { state, db } = f;
  Object.assign(state.grant, { conversation: policy, transcriptionApproved: true, deletionVerified: true });
  const key = createSecretKey(randomBytes(32));
  const records = [];
  const presence = new Set();
  const inspect = id => records.filter(record => record.reviewKey === id);
  f.options.archive = Object.freeze({ archiveRef: policy.archiveRef, key, inspect,
    insertOnce(record) {
      records.push(record);
      presence.add(record.reviewKey);
      if (loseAck) throw new Error('Archive acknowledgment missing.');
      return 'inserted';
    } });
  const s = split(f);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await s.dial();
  const worker = s.render();
  t.after(() => worker.shutdown());
  assert.equal((await s.incoming(worker)).status, 204);
  await s.screen();
  t.mock.timers.tick(1000);
  await turn();
  for (const direction of ['input', 'output']) {
    await f.send('session.' + direction + '_transcript.delta', { delta: '_'.repeat(3), start_ms: 1100, end_ms: 1200 });
  }
  state.at = NOW + 32000;
  assert.equal(await f.close(), 'closed');
  assert.equal(records.length, 1);
  const { mode, selector, keySecret, source, selected, review, now, timeoutMs } = f.delivery;
  const { release } = s.settings;
  const journal = createJournal({ effects: db.open(), release, keySecret });
  const { projectId, operator, revision } = selector;
  const permit = journal.seal('permit', projectId, operator, revision);
  const { callKey } = await journal.read('visit', permit);
  const { consentReceiptRef } = (await journal.read('dial', callKey)).admission;
  const grant = { release, reviewerRef: policy.reviewerRef, archiveRef: policy.archiveRef, purpose: policy.purpose,
    status: 'review_authorized', consentCurrent: true, consentReceiptRef, validUntil: policy.deleteAt };
  const counters = { grants: 0, reads: 0 };
  const binding = { selection: { mode, selector, keySecret, source, selected, review }, release, key, now, timeoutMs,
    effects: db.alias(false),
    readPermission() { counters.grants++; return [{ ...grant, observedAt: now() }]; },
    read(id) { counters.reads++; return inspect(id); } };
  const open = (override, signal = new AbortController().signal) =>
    readQualifiedConversation({ ...binding, ...override }, signal);
  const { callOperation } = createEffectRows(keySecret);
  const operation = (stage, id = callKey) =>
    callOperation(projectId, 'progress/direct_event', 'call_' + journal.seal('journal', stage, id));
  return { binding, open, counters, state, grant, db, journal, operation, callKey, permit, presence };
}

test('a cold private reader joins the original keypad, terminal and archive after phone expiry without writes', async t => {
  const { binding, open, counters, state, db } = await stored(t);
  const before = db.state.attempts.length;
  const { reads, batches } = db.state;
  const start = batches.length;
  state.at = binding.selection.source.route.expiresAt + 1;
  const view = await open();
  assert.ok(view?.status === 'review_required' && view.rows.length === 2);
  assert.deepEqual(Object.keys(view), ['status', 'rows']);
  assert.deepEqual(counters, { grants: 3, reads: 1 });
  // Two bounded journal and admission checks around the single archive read.
  assert.deepEqual(batches.slice(start), [4, 11, 9, 4, 11, 9]);
  assert.equal(db.state.reads - reads, 8);
  assert.equal(db.state.attempts.length, before);
  assert.equal(state.messages.length, 0);
});

async function replaceRow(f, kind, value) {
  // Keep the physical identity. A duplicate synthetic ROWID would cause
  // the batch reader to reject the fixture before checking its contents.
  const row = f.operation(kind);
  const { ROWID } = f.db.rows.get(row);
  f.db.rows.delete(row);
  assert.equal(await f.journal.record(kind, f.callKey, value), true);
  f.db.rows.set(row, { ...f.db.rows.get(row), ROWID });
}

test('new and historical reservations require an independent, matching confirmation', async t => {
  const f = await stored(t);
  const owner = await f.journal.read('review_owner', f.callKey);
  const { reviewKey, status, digest } = owner;
  for (const value of [{ ...owner, digest: hex() }, { ...owner, deleteAt: owner.deleteAt + 1 },
    { reviewKey, status, digest }]) {
    await replaceRow(f, 'review_owner', value);
    assert.ok(await f.open() === null);
  }
  assert.equal(f.counters.reads, 0);
  await replaceRow(f, 'review_owner', { reviewKey, status });
  assert.ok(await f.open());
  f.db.rows.delete(f.operation('review'));
  assert.ok(await f.open() === null);
  assert.equal(f.counters.reads, 1);
});

test('an acknowledged parent limit stays bound to the original qualification', async t => {
  const { binding, open, state, journal, callKey, operation, db, counters } = await stored(t, true);
  const dial = await journal.read('dial', callKey);
  assert.equal(dial.acknowledgedLimit, binding.selection.review.parentBudgetSeconds);
  assert.equal(state.limits, 1);
  assert.ok(await open());
  await replaceRow({ db, journal, callKey, operation }, 'dial',
    { ...dial, acknowledgedLimit: dial.acknowledgedLimit + 1 });
  assert.equal((await journal.read('dial', callKey)).acknowledgedLimit, dial.acknowledgedLimit + 1);
  const writes = db.state.attempts.length;
  assert.ok(await open() === null);
  assert.equal(counters.reads, 1);
  assert.equal(db.state.attempts.length, writes);
  assert.equal(state.limits, 1);
});

test('no writer, copied reader, relabeled release or caller-provided target can enter review', async t => {
  const { open, binding, counters, db } = await stored(t);
  const { selection, effects } = binding;
  for (const patch of [
    { effects: db.open() }, { effects: db.alias(true) }, { effects: { ...effects } },
    { target: {} }, { release: hex() }, { selection: { ...selection, mode: 'alias' } },
    { selection: { ...selection, review: { ...selection.review,
      conversation: { ...selection.review.conversation, reviewerRef: hex() } } } },
  ]) assert.ok(await open(patch) === null);
  assert.deepEqual(counters, { grants: 0, reads: 0 });
});

test('permission must identify one current reviewer and the original accepted choice', async t => {
  const { open, counters, state, grant } = await stored(t);
  const valid = { ...grant, observedAt: state.at };
  const altered = [{ reviewerRef: hex() }, { release: hex() }, { archiveRef: hex() }, { consentReceiptRef: hex() },
    { consentCurrent: false }, { receiptConfirmed: true }, { purpose: 'other' }, { status: 'withdrawn' },
    { observedAt: state.at - 1 }, { observedAt: state.at + 1 }, { validUntil: state.at }];
  for (const rows of [[], [valid, valid], ...altered.map(patch => [{ ...valid, ...patch }])]) {
    assert.ok(await open({ readPermission: () => rows }) === null);
  }
  assert.equal(counters.reads, 0);
});

test('a missing journal link or independent admission keeps even a confirmed archive closed', async t => {
  const { open, counters, db, operation, permit, journal, callKey } = await stored(t);
  const { session, webhook, event } = await journal.read('accept', callKey);
  const keys = ['parent', 'notice', 'keypad', 'consent', 'dial', 'ready', 'screen', 'accept',
    'live_accept', 'live_attached', 'terminal', 'review_owner', 'review'].map(stage => operation(stage));
  keys.push(operation('session', session), operation('webhook', webhook), operation('event', event),
    ...['visit', 'prepare_owner', 'prepared'].map(stage => operation(stage, permit)));
  for (const key of keys) {
    const saved = db.rows.get(key);
    assert.ok(saved);
    db.rows.delete(key);
    assert.ok(await open() === null);
    db.rows.set(key, saved);
  }
  db.state.hideKind = 'admission';
  assert.ok(await open() === null);
  db.state.hideKind = null;
  await journal.record('live_worker', callKey, hex());
  assert.ok(await open() === null);
  assert.equal(counters.reads, 0);
});

test('cancel or lose permission during the archive read without replaying it', async t => {
  const { open, binding, counters } = await stored(t);
  const controller = new AbortController();
  assert.ok(await open({ read(id) { controller.abort(); return binding.read(id); } }, controller.signal) === null);
  assert.ok(await open({}, controller.signal) === null);
  assert.equal(counters.reads, 1);
  assert.ok(await open({ readPermission: () => { throw new Error('unavailable'); } }) === null);
  assert.equal(counters.reads, 1);
});

test('permission, the original clock and the confirmed receipt still govern after slow reads', async t => {
  const { open, binding, grant, state, counters, db, operation } = await stored(t);
  const start = state.at;
  const readThen = action => async id => {
    const rows = binding.read(id);
    await action();
    return rows;
  };
  for (const patch of [{ consentCurrent: false }, { reviewerRef: hex() }, { consentReceiptRef: hex() }]) {
    const original = { ...grant };
    assert.ok(await open({ read: readThen(() => Object.assign(grant, patch)) }) === null);
    Object.assign(grant, original);
  }
  const end = grant.validUntil;
  for (const at of [start - 1, start + 1, end]) {
    grant.validUntil = start + 1;
    assert.ok(await open({ read: readThen(() => { state.at = at; grant.validUntil = end; }) }) === null);
    state.at = start;
  }
  grant.validUntil = end + 1;
  assert.ok(await open({ read: readThen(() => { state.at = end; }) }) === null);
  const reads = counters.reads;
  assert.ok(await open() === null);
  assert.equal(counters.reads, reads);
  state.at = start;
  assert.ok(await open({ read: readThen(() => db.rows.delete(operation('review'))) }) === null);
  assert.equal(counters.reads, reads + 1);
});

for (const stop of ['stop', 'control_stop', 'revoked']) {
  test('a concurrent ' + stop + ' prevents release and a second read', async t => {
    const { binding, open, counters, journal, permit, callKey } = await stored(t);
    const read = async id => {
      const rows = binding.read(id);
      await journal.record(stop, stop === 'revoked' ? permit : callKey, true);
      return rows;
    };
    assert.ok(await open({ read }) === null);
    assert.ok(await open() === null);
    assert.equal(counters.reads, 1);
  });
}

function retention(f) {
  const { selection, release, now, timeoutMs } = f.binding;
  const { archiveRef, deleteAt } = selection.review.conversation;
  const [reviewKey] = f.presence;
  const until = selection.source.route.opensAt + 30 * 86400000;
  const lookups = [];
  function readPresence(target) {
    lookups.push(target);
    return { source: 'independent_readback', access: 'approved', complete: true, archiveRef, reviewKey,
      present: f.presence.has(reviewKey), observedAt: now() };
  }
  const observe = (changes, signal = new AbortController().signal) => readQualifiedConversationRetention(
    { selection, release, now, timeoutMs, effects: f.db.alias(false), readPresence, ...changes }, signal);
  return { archiveRef, reviewKey, deleteAt, until, lookups, readPresence, observe };
}

test('retention observes absence and reappearance without opening the archive or extending the visit', async t => {
  const f = await stored(t);
  const { archiveRef, reviewKey, deleteAt, until, lookups, observe } = retention(f);
  const attempts = f.db.state.attempts.length;
  const reads = f.db.state.reads;
  f.state.at = deleteAt - 1;
  assert.equal(await observe(), null);
  assert.equal(f.db.state.reads, reads);
  f.state.at = deleteAt;
  assert.deepEqual(await observe(), { present: true, observedAt: deleteAt });
  f.presence.delete(reviewKey);
  f.state.at++;
  assert.deepEqual(await observe(), { present: false, observedAt: deleteAt + 1 });
  f.presence.add(reviewKey);
  f.state.at = until - 1;
  assert.deepEqual(await observe(), { present: true, observedAt: until - 1 });
  f.state.at = until;
  assert.equal(await observe(), null);
  assert.equal(lookups.length, 3);
  assert.ok(lookups.every(row => Object.keys(row).length === 2 && row.archiveRef === archiveRef && row.reviewKey === reviewKey));
  assert.deepEqual(f.counters, { grants: 0, reads: 0 });
  assert.equal(f.db.state.attempts.length, attempts);
});

test('retention follows spent keys after lost acknowledgment, withdrawal and older reservations', async t => {
  const f = await stored(t, false, true);
  const { reviewKey, deleteAt, lookups, observe } = retention(f);
  assert.equal(await f.journal.read('review', f.callKey), null);
  for (const kind of ['stop', 'control_stop', 'revoked']) {
    await f.journal.record(kind, kind === 'revoked' ? f.permit : f.callKey, true);
  }
  f.grant.consentCurrent = false;
  f.state.at = deleteAt;
  assert.deepEqual(await observe(), { present: true, observedAt: deleteAt });
  const previous = { reviewKey, status: 'review_required' };
  await replaceRow(f, 'review_owner', previous);
  assert.deepEqual(await observe(), { present: true, observedAt: deleteAt });
  for (const change of [{ reviewKey: hex() }, { status: 'withheld' }, { digest: hex() }, { deleteAt }]) {
    await replaceRow(f, 'review_owner', { ...previous, ...change });
    assert.equal(await observe(), null);
  }
  f.db.rows.delete(f.operation('review_owner'));
  assert.equal(await observe(), null);
  assert.equal(lookups.length, 2);
  assert.deepEqual(f.counters, { grants: 0, reads: 0 });
});

test('retention requires an exact original release, reservation, admission and terminal with read-only access', async t => {
  const f = await stored(t);
  const { deleteAt, lookups, observe } = retention(f);
  const { selection, effects, key, read } = f.binding;
  f.state.at = deleteAt;
  for (const patch of [
    { key }, { read }, { reviewKey: hex() }, { release: hex() }, { effects: f.db.open() },
    { effects: f.db.alias(true) }, { effects: { ...effects } },
    { selection: { ...selection, selector: { ...selection.selector, revision: hex() } } },
  ]) assert.equal(await observe(patch), null);
  for (const [kind, change] of [['review_owner', { deleteAt: deleteAt + 1 }], ['review', { digest: hex() }],
    ['terminal', { event: hex() }], ['accept', { session: hex() }], ['consent', { disposition: 'declined' }]]) {
    const row = await f.journal.read(kind, f.callKey);
    await replaceRow(f, kind, { ...row, ...change });
    assert.equal(await observe(), null);
    await replaceRow(f, kind, row);
  }
  f.db.state.hideKind = 'admission';
  assert.equal(await observe(), null);
  assert.equal(lookups.length, 0);
  assert.deepEqual(f.counters, { grants: 0, reads: 0 });
});

test('retention holds denied, ambiguous, stale, cancelled and overdue observations', async t => {
  const f = await stored(t);
  const { archiveRef, reviewKey, deleteAt, until, readPresence, observe } = retention(f);
  f.state.at = deleteAt + 10;
  const absent = { ...readPresence({ archiveRef, reviewKey }), present: false };
  const mismatches = [{ source: 'write_response' }, { access: 'denied' }, { complete: false }, { present: null },
    { archiveRef: hex() }, { reviewKey: hex() }, { observedAt: f.state.at - 1 }, { observedAt: f.state.at + 1 }, { extra: true }];
  for (const result of [null, {}, [], [absent], [absent, absent], ...mismatches.map(patch => ({ ...absent, ...patch }))]) {
    assert.equal(await observe({ readPresence: () => result }), null);
  }
  assert.equal(await observe({ readPresence: () => { throw new Error('unavailable'); } }), null);
  const controller = new AbortController();
  assert.equal(await observe({ readPresence() { controller.abort(); return absent; } }, controller.signal), null);
  const waiting = Promise.withResolvers();
  let attempts = 0;
  const pending = observe({ readPresence() { attempts++; return waiting.promise; } });
  await turn();
  t.mock.timers.tick(f.binding.timeoutMs);
  assert.equal(await pending, null);
  waiting.resolve(absent);
  await turn();
  assert.equal(attempts, 1);
  f.state.at = until - 1;
  assert.equal(await observe({ readPresence() { f.state.at = until; return { ...absent, observedAt: until - 1 }; } }), null);
});
