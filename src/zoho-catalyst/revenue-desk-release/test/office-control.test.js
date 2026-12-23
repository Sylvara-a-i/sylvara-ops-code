'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { installOfflineGuard } = require('./helpers/offline-guard');
const guard = installOfflineGuard();
const { officeFixture } = require('./helpers/office-follow-through');
const { createOfficeFollowThrough } = require('../lib/office-follow-through');
const { createOfficeControl } = require('../lib/office-control');

test.after(() => { guard.restore(); assert.deepEqual(guard.blocked, []); });
const origin = 'https://office.invalid';
const privateFields = /shop-A|location-A|period-A|drain-A|contact-one|staff-red|staff-blue|evidence-first/i;

function desk() {
  const f = officeFixture({ ownerId: 'staff-red', backupOwnerId: 'staff-blue' });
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
  return { f, host, owner: control('staff-red', 'a'.repeat(64)), backup: control('staff-blue', 'b'.repeat(64)) };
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

async function claim(control, snapshot) {
  const data = fields(await control.render(snapshot), ['claim']);
  data.append('action', 'claim');
  return { origin, method: 'POST', contentType: 'application/x-www-form-urlencoded', body: Buffer.from(data.toString()) };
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
