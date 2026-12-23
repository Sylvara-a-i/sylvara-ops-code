'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { installOfflineGuard } = require('./helpers/offline-guard');
const guard = installOfflineGuard();
const { createOfficeFollowThrough } = require('../lib/office-follow-through');
const { officeFixture, THURSDAY, development, canonical, nonRequest } = require('./helpers/office-follow-through');

test.after(() => { guard.restore(); assert.deepEqual(guard.blocked, []); });

function desk({ flagged = false, scope = development, callSource = 'reviewed' } = {}) {
  let at = THURSDAY;
  const f = officeFixture({ scope, callSource, now: () => at });
  const { source, changes } = f;
  const [first] = source.calls;
  const { periodId } = source;
  const kind = flagged ? 'flagged_call' : 'request';
  const id = flagged ? first.callId : first.details.requestId;
  if (flagged) {
    const record = f.call(id, 'likely_spam');
    source.calls[0] = callSource === 'canonical' ? canonical(record, nonRequest, 'wrong_number') : record;
  }
  const target = { scope, periodId, kind, id };
  const grant = { actorId: 'dispatcher', access: 'office_update', formToken: 'a'.repeat(64) };
  const review = { evidenceId: first.evidenceId, reviewId: 'review-one', category: 'service_request',
    details: first.details, access: 'approved' };
  const writes = [];
  const host = { grant, review, writes, ...f };
  function observe(key, signal, value) {
    assert.deepEqual(key, target);
    assert.ok(Object.isFrozen(key) && Object.isFrozen(key.scope) && !signal.aborted);
    return { target: key, observedAt: at, validUntil: at + 30000, ...value };
  }
  // One in-memory record. Commit only if the version and its audit head
  // still match. No await separates the final comparison and the append.
  async function append(command, signal) {
    const { expectedVersion, next, deadline, reviewId } = command;
    writes.push(structuredClone(command));
    host.beforeWrite?.();
    const current = await f.snapshot();
    const head = changes.at(-1) ?? source.calls[0];
    if (host.fault === 'expired') at = deadline;
    if (signal.aborted || !Number.isSafeInteger(deadline) || at >= deadline || current.version !== expectedVersion
        || head.evidenceId !== next.previous) return false;
    assert.deepEqual(command.target, target);
    if (flagged) assert.equal(reviewId, review.reviewId);
    if (host.fault === 'false_ack') return true;
    source.changeIds.push(next.evidenceId);
    if (host.fault === 'partial') return true;
    changes.push(structuredClone(next));
    if (host.fault === 'lost_ack') throw new Error('Reply unavailable');
    if (host.fault === 'revoked_after_save') grant.access = 'revoked';
    return true;
  }
  host.actions = createOfficeFollowThrough(f.config).actions({ periodId, kind, id, append,
    authorize: async (key, signal) => observe(key, signal, grant),
    ...(flagged ? { readRestoration: async (key, signal) => observe(key, signal, review) } : {}) });
  return host;
}

async function command(f, action) {
  const form = await f.actions.open();
  assert.equal(form.status, 'ready');
  assert.ok(form.actions.includes(action));
  return { formToken: form.formToken, version: form.version, action };
}

test('claim, resolve and reopen keep the original owner, history and one callback', async () => {
  for (const action of ['unknown', 'close']) {
    const f = desk();
    assert.ok(Object.isFrozen(f.actions));
    const before = await f.snapshot();
    f.grant.actorId = 'supervisor';
    const claim = await command(f, 'claim');
    assert.deepEqual(await f.actions.save(claim), { status: 'saved' });
    assert.equal(f.writes[0].expectedVersion, before.version);
    assert.notEqual(claim.version, before.version);
    const resolve = await command(f, action);
    f.grant.actorId = 'dispatcher';
    assert.deepEqual(await f.actions.save(resolve), { status: 'denied' });
    assert.equal(f.writes.length, 1);
    f.grant.actorId = 'supervisor';
    assert.deepEqual(await f.actions.save(resolve), { status: 'saved' });
    const settled = await f.snapshot();
    assert.equal(settled.callbacks.length, 0);
    assert.equal(settled.requests[0].state, action === 'close' ? 'closed' : 'unknown');
    assert.deepEqual(await f.actions.save(await command(f, 'reopen')), { status: 'saved' });
    const reopened = await f.snapshot();
    assert.equal(reopened.callbacks.length, 1);
    const [task] = reopened.callbacks;
    assert.equal(task.ownerId, 'dispatcher');
    assert.equal(task.claimedBy, null);
    assert.equal(task.dueAt, before.callbacks[0].dueAt);
    assert.deepEqual(f.changes.map(row => row.action), ['claim', action, 'reopen']);
    assert.ok(f.changes.every(row => row.actorId === 'supervisor' && row.source === 'office'));
    assert.deepEqual(f.changes.map(row => row.previous),
      [before.callbacks[0].evidenceId, ...f.changes.slice(0, 2).map(row => row.evidenceId)]);
  }
});

test('a request form cannot choose its actor, target, evidence or an external effect', async () => {
  const f = desk();
  const claim = await command(f, 'claim');
  for (const payload of [null, [], { ...claim, actorId: 'supervisor' }, { ...claim, id: 'other' },
    { ...claim, evidenceId: 'forged' }, { ...claim, formToken: 'b'.repeat(64) }, { ...claim, version: '' },
    ...['close', 'restore', 'office_booking', 'send'].map(action => ({ ...claim, action }))]) {
    assert.deepEqual(await f.actions.save(payload), { status: 'denied' });
  }
  assert.equal(f.writes.length, 0);
});

test('the owner can claim an unknown request and the backup cannot take it over', async () => {
  const f = desk();
  f.adjust({ action: 'unknown' });
  const claim = await command(f, 'claim');
  assert.deepEqual(await f.actions.save(claim), { status: 'saved' });
  assert.equal((await f.snapshot()).requests[0].claimedBy, 'dispatcher');
  f.grant.actorId = 'supervisor';
  assert.deepEqual(await f.actions.open(), { status: 'denied' });
  assert.equal(f.writes.length, 1);
});

test('another tenant, unrelated actor, revoked access or expired permission blocks a previously open form', async () => {
  for (const patch of [{ actorId: 'unrelated' }, { access: 'revoked' }, { validUntil: THURSDAY },
    { target: { scope: { ...development, companyId: 'other' }, periodId: 'period-A', kind: 'request', id: 'drain-A' } }]) {
    const f = desk();
    const claim = await command(f, 'claim');
    Object.assign(f.grant, patch);
    assert.deepEqual(await f.actions.open(), { status: 'denied' });
    assert.deepEqual(await f.actions.save(claim), { status: 'denied' });
    assert.equal(f.writes.length, 0);
  }
});

test('grant expiry during the source read prevents any subsequent history lookup', async () => {
  let at = THURSDAY, auditReads = 0, writes = 0;
  const f = officeFixture({ now: () => at });
  f.adjust({ action: 'unknown' });
  const office = createOfficeFollowThrough({ ...f.config,
    async readOffice() {
      const row = await f.readOffice();
      at += 100;
      return row;
    },
    async readApprovedChanges() { auditReads++; return f.readApprovedChanges(); },
  });
  const actions = office.actions({
    periodId: f.source.periodId, kind: 'request', id: f.source.calls[0].details.requestId,
    authorize: async target => ({ target, actorId: 'dispatcher', access: 'office_update',
      formToken: 'a'.repeat(64), observedAt: at, validUntil: at + 100 }),
    async append() { writes++; },
  });
  assert.deepEqual(await actions.open(), { status: 'denied' });
  assert.equal(auditReads, 0);
  assert.equal(writes, 0);
});

test('a stale form and a competing save at commit both preserve the first claimant', async () => {
  for (const raced of [false, true]) {
    const f = desk();
    const claim = await command(f, 'claim');
    const other = () => f.adjust({ action: 'claim', actorId: 'supervisor' });
    if (raced) f.beforeWrite = other;
    else other();
    const result = await f.actions.save(claim);
    assert.equal(result.status, raced ? 'unconfirmed' : 'stale');
    assert.equal(f.writes.length, raced ? 1 : 0);
    assert.equal(f.changes.length, 1);
    assert.equal((await f.snapshot()).requests[0].claimedBy, 'supervisor');
  }
});

test('only independent readback confirms a save, without retrying an ambiguous append', async () => {
  for (const fault of ['lost_ack', 'false_ack', 'partial', 'expired', 'revoked_after_save']) {
    const f = desk();
    f.fault = fault;
    const claim = await command(f, 'claim');
    const committed = ['lost_ack', 'revoked_after_save'].includes(fault);
    assert.deepEqual(await f.actions.save(claim), { status: fault === 'lost_ack' ? 'saved' : 'unconfirmed' });
    assert.equal(f.writes.length, 1);
    assert.equal(f.changes.length, committed ? 1 : 0);
    if (committed) {
      assert.equal((await f.snapshot()).requests[0].claimedBy, 'dispatcher');
      assert.notEqual((await f.actions.save(claim)).status, 'saved');
      assert.equal(f.writes.length, 1);
    }
  }
});

test('unresolved saves or transfers stay with the office and cannot be closed', async () => {
  for (const patch of [{ saveStatus: 'uncertain' }, { transferResult: 'blocked' }]) {
    const f = desk({ scope: { ...development, profile: 'launch_v1' } });
    Object.assign(f.source.calls[0].details, patch);
    f.adjust({ action: 'claim' });
    const form = await f.actions.open();
    assert.ok(!form.actions?.includes('close'));
    const close = { formToken: form.formToken, version: form.version, action: 'close' };
    assert.deepEqual(await f.actions.save(close), { status: 'denied' });
    assert.equal(f.writes.length, 0);
    assert.equal((await f.snapshot()).unresolved.length, 1);
  }
});

test('a verified correction preserves the screened call and its connected time exactly once', async () => {
  for (const profile of ['free_test', 'launch_v1']) {
    const f = desk({ flagged: true, scope: { ...development, profile }, callSource: 'canonical' });
    const before = await f.snapshot();
    assert.equal(before.flagged[0].category, 'wrong_number');
    const restore = await command(f, 'restore');
    assert.equal((await f.actions.save(restore)).status, 'saved');
    assert.equal((await f.actions.save(restore)).status, 'stale');
    const after = await f.snapshot();
    assert.equal(after.flagged.length, 0);
    assert.equal(after.callbacks.length, 1);
    assert.equal(after.calls.length, 1);
    assert.equal(after.calls[0].connectedMs, before.calls[0].connectedMs);
    assert.deepEqual(after.calls[0].history.map(row => row.action), ['wrong_number', 'service_request']);
    assert.equal(f.writes.length, 1);
    assert.equal(f.source.calls[0].nonService, 'wrong_number');
  }
});

test('only a pinned independent review restores one flagged call without overwriting the original', async () => {
  const f = desk({ flagged: true });
  const original = structuredClone(f.source.calls);
  const form = await f.actions.open();
  assert.deepEqual(form.actions, ['restore']);
  const restore = await command(f, 'restore');
  assert.deepEqual(await f.actions.save({ ...restore, details: f.review.details }), { status: 'denied' });
  assert.deepEqual(await f.actions.save(restore), { status: 'saved' });
  assert.deepEqual(f.source.calls, original);
  assert.equal(f.writes.length, 1);
  assert.equal(f.writes[0].reviewId, f.review.reviewId);
  assert.equal(f.changes[0].action, 'reclassify');
  assert.equal(f.changes[0].reviewId, f.review.reviewId);
  assert.deepEqual(f.changes[0].details, f.review.details);
  const result = await f.snapshot();
  assert.equal(result.flagged.length, 0);
  assert.equal(result.callbacks.length, 1);
  assert.deepEqual(result.callbacks[0].callIds, ['first']);
  assert.equal(result.calls[0].history.at(-1).reviewId, f.review.reviewId);
  assert.equal(result.callbacks[0].history.at(-1).reviewId, f.review.reviewId);
  assert.deepEqual(await f.actions.open(), { status: 'denied' });
});

test('malformed review details are rejected before a custom serializer can run', async () => {
  const f = desk({ flagged: true });
  const restore = await command(f, 'restore');
  let invoked = false;
  f.review.details = { ...f.review.details, toJSON() { invoked = true; return null; } };
  assert.deepEqual(await f.actions.open(), { status: 'denied' });
  assert.deepEqual(await f.actions.save(restore), { status: 'denied' });
  assert.equal(invoked, false);
  assert.equal(f.writes.length, 0);
});

test('changed, expired, unrelated or incomplete restoration evidence never reaches the writer', async () => {
  for (const patch of [{ reviewId: 'replacement' }, { evidenceId: 'other' }, { validUntil: THURSDAY },
    { details: null }, { details: { ownerId: 'someone-else' } }, { access: 'revoked' }]) {
    const f = desk({ flagged: true });
    const restore = await command(f, 'restore');
    if (patch.details) patch.details = { ...f.review.details, ...patch.details };
    Object.assign(f.review, patch);
    assert.notEqual((await f.actions.save(restore)).status, 'saved');
    assert.equal(f.writes.length, 0);
    assert.equal((await f.snapshot()).flagged.length, 1);
  }
});
