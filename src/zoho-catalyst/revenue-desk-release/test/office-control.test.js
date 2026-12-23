'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { installOfflineGuard } = require('./helpers/offline-guard');
const guard = installOfflineGuard();
const { officeFixture } = require('./helpers/office-follow-through');
const { locationFixture } = require('./helpers/launch-setup');
const { reviewOfficeShift } = require('../lib/managed-office-review');
const { createOfficeFollowThrough } = require('../lib/office-follow-through');
const { createOfficeControl } = require('../lib/office-control');

test.after(() => { guard.restore(); assert.deepEqual(guard.blocked, []); });
const origin = 'https://office.invalid';
const privateFields = /shop-A|location-A|period-A|drain-A|contact-one|staff-red|staff-blue|evidence-first|fixture-company|fixture-shop|dispatcher|supervisor/i;

function desk({ ownerId = 'staff-red', backupOwnerId = 'staff-blue', ...options } = {}) {
  const f = officeFixture({ ownerId, backupOwnerId, ...options });
  const { periodId } = f.source;
  const host = { access: 'office_update', attempts: 0, persist: true };
  const now = f.config.now;
  async function append({ expectedVersion, next, deadline }, signal) {
    host.attempts++;
    const view = await f.snapshot();
    const head = f.changes.at(-1) ?? f.source.calls[0];
    if (signal.aborted || now() >= deadline || expectedVersion !== view.version || next.previous !== head.evidenceId) {
      return false;
    }
    if (host.persist) f.adjust(structuredClone(next));
    return true;
  }
  function control(actorId, formToken) {
    const actions = f.actions({ periodId, kind: 'request', id: 'drain-A', append,
      authorize: async target => ({ target, actorId, formToken, access: host.access,
        observedAt: now(), validUntil: now() + 30000 }) });
    return createOfficeControl({ origin, actions });
  }
  return { f, host, owner: control(ownerId, 'a'.repeat(64)), backup: control(backupOwnerId, 'b'.repeat(64)) };
}

// Submit the values actually rendered for this reader. An independently
// opened action could conceal a stale or incorrectly wired form.
function fields(html, allowed) {
  assert.match(html, /<form\b[^>]*\bmethod="post"/i);
  assert.doesNotMatch(html, /<script\b|\s(?:form)?action\s*=|\son\w+\s*=|https?:\/\//i);
  assert.doesNotMatch(html, privateFields);
  const values = new URLSearchParams();
  for (const [input] of html.matchAll(/<input\b[^>]*>/gi)) {
    assert.match(input, /\btype="hidden"/i);
    values.append(input.match(/\bname="(\w+)"/)[1], input.match(/\bvalue="([0-9a-f]{64})"/)[1]);
  }
  assert.deepEqual([...values.keys()].sort(), ['formToken', 'version']);
  const buttons = [...html.matchAll(/<button\b[^>]*>/gi)].map(([button]) => {
    assert.match(button, /\bname="action"/);
    return button.match(/\bvalue="(\w+)"/)[1];
  });
  assert.deepEqual(buttons.sort(), allowed);
  return values;
}

function claimForm(html) {
  const data = fields(html, ['claim']);
  data.append('action', 'claim');
  return { origin, method: 'POST', contentType: 'application/x-www-form-urlencoded', body: Buffer.from(data.toString()) };
}

async function claim(control, snapshot) {
  return claimForm(await control.render(snapshot));
}

async function expectStatus(control, request, status) {
  const result = await control.submit(request);
  assert.deepEqual(Object.keys(result).sort(), ['message', 'status']);
  assert.equal(result.status, status);
  assert.equal(typeof result.message, 'string');
  assert.ok(result.message.trim());
  assert.doesNotMatch(result.message, privateFields);
  assert.doesNotMatch(result.message, /[0-9a-f]{64}/);
}

test('two current claim forms yield one owner and a stale response without a second append', async () => {
  const { f, owner, backup, host } = desk();
  const before = await f.snapshot();
  const first = await claim(owner, before);
  const second = await claim(backup, before);
  await expectStatus(owner, first, 'saved');
  await expectStatus(backup, second, 'stale');
  assert.equal(host.attempts, 1);
  assert.equal(f.changes.length, 1);
  assert.equal(f.changes[0].actorId, 'staff-red');
  assert.equal(await owner.render(before), '');
  const current = await f.snapshot();
  assert.equal(current.callbacks[0].claimedBy, 'staff-red');
  fields(await owner.render(current), ['close', 'unknown']);
  assert.equal(await backup.render(current), '');
});

test('identical data from another reader, copied snapshots and revoked grants cannot expose a control', async () => {
  const { f, owner, host } = desk();
  const current = await f.snapshot();
  const request = await claim(owner, current);
  const other = await createOfficeFollowThrough(f.config).snapshot();
  assert.deepEqual(other, current);
  for (const value of [other, structuredClone(current), null]) assert.equal(await owner.render(value), '');
  host.access = 'revoked';
  assert.equal(await owner.render(current), '');
  await expectStatus(owner, request, 'denied');
  assert.equal(host.attempts, 0);
});

test('only a same-origin POST with one complete office command may reach the writer', async () => {
  const { f, owner, host } = desk();
  const request = await claim(owner, await f.snapshot());
  const body = request.body.toString();
  const malformed = ['', body.replace('&action=claim', ''), body.replace('action=claim', 'action='),
    body.replace('action=claim', 'action=' + 'x'.repeat(8192)), body + '&actorId=staff-blue',
    ...body.split('&').map(field => body + '&' + field)];
  for (const patch of [{ origin: origin + '.invalid' }, { method: 'GET' }, { contentType: 'application/json' },
    ...malformed.map(value => ({ body: Buffer.from(value) }))]) {
    await expectStatus(owner, { ...request, ...patch }, 'denied');
  }
  assert.equal(host.attempts, 0);
  assert.equal(f.changes.length, 0);
});

test('a positive acknowledgment without the independent audit row stays unconfirmed', async () => {
  const { f, owner, host } = desk();
  host.persist = false;
  await expectStatus(owner, await claim(owner, await f.snapshot()), 'unconfirmed');
  assert.equal(host.attempts, 1);
  assert.equal((await f.snapshot()).callbacks[0].claimedBy, null);
});

const minute = 60000;
const friday = Date.parse('2027-01-08T08:00:00-06:00');
const hasPrompt = html => html.includes('You are the backup');

async function fridayDesk(faster = false) {
  let at = friday - 15 * minute;
  const now = () => at;
  const site = locationFixture({ now });
  if (faster) {
    assert.equal((await site.choose(1)).view.message, 'saved');
    site.accept();
  }
  at = friday;
  const plan = await site.verify();
  const controls = desk({ now, scope: plan.scope, ownerId: plan.ownerId, backupOwnerId: plan.backupOwnerId });
  const { source } = controls.f;
  Object.assign(source, { lineRef: plan.coverage.mainRef, scheduleRef: plan.coverage.routeRef });
  const [call] = source.calls;
  assert.equal(call.connectedAt, friday - 5 * minute);
  call.details.dueAt = friday + 15 * minute;
  call.details.backupAt = Math.min(call.details.dueAt, call.connectedAt + plan.backupMinutes * minute);
  async function review() {
    const displayed = await controls.f.snapshot();
    return [displayed, await reviewOfficeShift(await site.verify(), displayed)];
  }
  return { ...controls, site, review, advance(ms) { at += ms; } };
}

test('the Friday 08:15 check prompts only the backup and the rendered claim survives one competing owner', async () => {
  const { f, host, owner, backup, review, advance } = await fridayDesk();
  advance(15 * minute - 1);
  const early = await review();
  const normal = await backup.render(...early);
  assert.equal(hasPrompt(normal), false);
  fields(normal, ['claim']);
  advance(1);
  assert.ok(await backup.render(...early) === '');
  const due = await review();
  assert.deepEqual(due[1].attention[0].flags, ['overdue', 'unclaimed']);
  const original = await owner.render(...due);
  assert.equal(hasPrompt(original), false);
  const ownerForm = claimForm(original);
  const regular = await backup.render(due[0]);
  fields(regular, ['claim']);
  assert.equal(hasPrompt(regular), false);
  assert.equal(hasPrompt(await backup.render(...due)), true);
  advance(minute);
  const refreshed = await review();
  const alerted = await backup.render(...refreshed);
  assert.equal(hasPrompt(alerted), true);
  assert.ok(alerted.includes('The assignment deadline has passed.'));
  await expectStatus(backup, claimForm(alerted), 'saved');
  await expectStatus(owner, ownerForm, 'stale');
  assert.equal(host.attempts, 1);
  assert.equal(f.changes.length, 1);
  assert.ok(await backup.render(...refreshed) === '');
  const after = await review();
  const record = after[0].callbacks[0];
  const saved = record.history.at(-1);
  assert.equal(record.claimedBy, 'supervisor');
  assert.deepEqual([saved.action, saved.actorId, saved.at], ['claim', 'supervisor', friday + 16 * minute]);
  assert.deepEqual(after[1].attention[0].flags, ['overdue']);
  const claimed = await backup.render(...after);
  assert.equal(hasPrompt(claimed), false);
  fields(claimed, ['close', 'unknown']);
});

test('the faster approved check reaches the backup at 08:05 before the 08:15 deadline', async () => {
  const { backup, review, advance } = await fridayDesk(true);
  advance(5 * minute - 1);
  const early = await review();
  assert.equal(hasPrompt(await backup.render(...early)), false);
  advance(1);
  const due = await review();
  assert.deepEqual(due[1].attention, [{ requestId: 'drain-A', reviewer: 'supervisor',
    flags: ['unclaimed'], dueAt: friday + 15 * minute }]);
  const alert = await backup.render(...due);
  assert.equal(hasPrompt(alert), true);
  assert.ok(alert.includes('No one has claimed this request yet.'));
  assert.ok(!alert.includes('The assignment deadline has passed.'));
  fields(alert, ['claim']);
  advance(minute);
  const refreshed = await review();
  await expectStatus(backup, claimForm(await backup.render(...refreshed)), 'saved');
  const after = await review();
  assert.deepEqual(after[1].attention, []);
  assert.equal(after[0].callbacks[0].history.at(-1).at, friday + 6 * minute);
  assert.equal(hasPrompt(await backup.render(...after)), false);
});

test('a missing primary owner directs just the assigned backup to review the request immediately', async () => {
  const { f, backup, owner, review, host } = await fridayDesk();
  f.source.calls[0].details.ownerId = null;
  const current = await review();
  assert.deepEqual(current[1].attention[0].flags, ['unassigned']);
  assert.ok(await owner.render(...current) === '');
  const alert = await backup.render(...current);
  assert.equal(hasPrompt(alert), true);
  assert.ok(alert.includes('This request has no primary owner.'));
  assert.ok(!alert.includes('The assignment deadline has passed.'));
  fields(alert, ['claim']);
  assert.equal(host.attempts, 0);
});

test('a copied or unrelated shift and withdrawn office or installation permission suppress the form', async () => {
  const { backup, review, advance, host, site } = await fridayDesk();
  const other = await fridayDesk();
  advance(15 * minute);
  other.advance(15 * minute);
  const [displayed, shift] = await review();
  const [foreign, wrong] = await other.review();
  assert.deepEqual(foreign, displayed);
  assert.deepEqual(wrong, shift);
  for (const pair of [[{ ...displayed }, shift], [displayed, { ...shift }], [displayed, wrong], [foreign, wrong]]) {
    assert.ok(await backup.render(...pair) === '');
  }
  host.access = 'revoked';
  assert.ok(await backup.render(displayed, shift) === '');
  host.access = 'office_update';
  assert.equal(hasPrompt(await backup.render(displayed, shift)), true);
  site.approval.decision = 'withdrawn';
  assert.ok(await backup.render(displayed, shift) === '');
  assert.equal(host.attempts, 0);
});

test('a managed prompt expires with the installation grant even while the office record stays current', async () => {
  const { backup, review, advance } = await fridayDesk();
  advance(15 * minute);
  const prior = await review();
  advance(5000);
  assert.ok(await backup.render(...prior) === '');
  fields(await backup.render(prior[0]), ['claim']);
  const current = await review();
  assert.equal(hasPrompt(await backup.render(...current)), true);
  advance(minute);
  assert.ok(await backup.render(...current) === '');
  assert.ok(await backup.render(current[0]) === '');
});

test('an assisted request cannot inherit a paid reminder for the same staff and request', async () => {
  const paid = await fridayDesk();
  paid.advance(15 * minute);
  const [page, shift] = await paid.review();
  const testDesk = desk({ scope: { ...page.scope, profile: 'free_test' },
    ownerId: 'dispatcher', backupOwnerId: 'supervisor', now: paid.f.config.now });
  const free = await testDesk.f.snapshot();
  assert.equal(free.requests[0].requestId, shift.attention[0].requestId);
  assert.equal(await testDesk.backup.render(free, shift), '');
  const ordinary = await testDesk.backup.render(free);
  fields(ordinary, ['claim']);
  assert.equal(hasPrompt(ordinary), false);
  assert.equal(testDesk.host.attempts, 0);
});

test('refresh the backup decision if the deadline passes during the final access check', async () => {
  const { f, review, advance } = await fridayDesk(true);
  advance(15 * minute - 1);
  const [displayed, shift] = await review();
  assert.deepEqual(shift.attention[0].flags, ['unclaimed']);
  let checks = 0;
  const now = f.config.now;
  const actions = f.actions({ periodId: displayed.periodId, kind: 'request', id: 'drain-A',
    append: assert.fail,
    authorize: async target => {
      if (++checks === 2) advance(1);
      return { target, actorId: 'supervisor', formToken: 'c'.repeat(64),
        access: 'office_update', observedAt: now(), validUntil: now() + 30000 };
    } });
  const control = createOfficeControl({ origin, actions });
  assert.equal(await control.render(displayed, shift), '');
  assert.equal(checks, 2);
  assert.match(await control.render(...await review()), /assignment deadline has passed/);
});
