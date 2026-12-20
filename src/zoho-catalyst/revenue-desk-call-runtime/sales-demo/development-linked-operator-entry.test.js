'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { Readable } = require('node:stream');
const { compileFunction } = require('node:vm');
const { hash, EVENTS } = require('./visit-journal');
const { createDevelopmentLinkedOperator } = require('./development-linked-operator');

function tablet() {
  const user = { user_id: '10', role_details: { role_name: 'App User' }, email_id: 'owner@example.invalid',
    is_confirmed: true, status: 'ACTIVE' };
  const projectId = '101';
  const operator = hash(user.email_id);
  const origin = 'https://sample.development.catalystserverless.com';
  const config = Object.freeze({ projectId, environment: 'Development' });
  const rows = [];
  const calls = [];
  const state = { user, rows, calls };
  const source = { enabled: true, env: { X_ZOHO_CATALYST_ENVIRONMENT: 'Development' },
    binding: { origin, operatorDigest: operator, job: { projectId } },
    now: () => Date.parse('2026-05-10T12:00:00Z'),
    resolveReader(...args) {
      calls.push(args);
      if (state.resolve) return state.resolve(...args);
      throw new Error('private reader failure');
    } };
  const transport = {
    ready: () => true,
    initialize(req, { scope }) {
      if (scope === 'user') return { config, userManagement: () => ({ getCurrentUser: () => user }) };
      return { config, zcql: () => ({ executeZCQLQuery(sql) {
        const match = /WHERE (OPERATION_KEY|REVISION_KEY) = '([a-f0-9]{64})' LIMIT 2$/.exec(sql);
        const records = match ? rows.filter(r => r[match[1]] === match[2])
          : rows.filter(r => r.EVENT_KIND === 'visit').slice(-1);
        return records.map(row => ({ [EVENTS]: row }));
      } }) };
    },
    insertVisit(target, row) {
      rows.push({ ...row, ROWID: String(rows.length + 1) });
      return 'success';
    },
  };
  let cookie;
  state.page = async (url, form) => {
    // A fresh handler for every request also covers Stop on a cold worker.
    const handle = state.entry ?? createDevelopmentLinkedOperator(source, transport);
    const req = Object.assign(Readable.from([new URLSearchParams(form).toString()]), {
      url, method: form ? 'POST' : 'GET', headers: { origin, cookie, 'content-type': 'application/x-www-form-urlencoded' } });
    const res = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, end(body = '') {
      this.body = body;
      this.proof = /name="proof" value="([a-f0-9]+)"/.exec(body)?.[1];
    } };
    await handle(req, res);
    if (res.headers['Set-Cookie']) cookie = res.headers['Set-Cookie'].split(';')[0];
    return res;
  };
  state.start = async () => {
    const prepare = await state.page('/prepare');
    const started = await state.page('/start', { proof: prepare.proof, companyName: 'Harbor Plumbing',
      hours: 'Mon-Fri 8 AM-5 PM CT', preset: 'drain', services: 'Drains, Fixtures', serviceArea: '00010, 00011' });
    assert.equal(started.statusCode, 303);
    return state.page(started.headers.Location);
  };
  state.assign = () => {
    const revision = rows.at(-1).REVISION_KEY;
    const visitKey = hash('approved visit');
    rows.push({ ROWID: String(rows.length + 1), EVENT_KIND: 'telephone_visit',
      OPERATION_KEY: hash(JSON.stringify(['operator-visit-v1', projectId, operator, revision])),
      REVISION_KEY: hash(JSON.stringify(['telephone-visit-v1', visitKey])),
      CONTENT: JSON.stringify({ visitKey, seal: hash('unverified') }) });
    return { projectId, operator, revision, visitKey };
  };
  state.assemble = () => {
    const load = compileFunction(readFileSync(require.resolve('./development-linked-operator-entry'), 'utf8'),
      ['module', 'require', '__dirname', 'process', 'Date']);
    const entry = {};
    state.logins = 0;
    load(entry, name => {
      if (name === './linked-operator-binding.json') return { operator: source.binding, hostSha256: hash('fixture') };
      if (name === 'node:fs') return { readFileSync: () => Buffer.from('fixture') };
      if (name === './private-display-host.js') return Object.freeze({ resolveReader: source.resolveReader });
      if (name === './development-linked-operator') return {
        createDevelopmentLinkedOperator: reader => createDevelopmentLinkedOperator(reader, transport) };
      if (name === 'zcatalyst-sdk-node') return { initialize() {
        state.logins++;
        return { config, credential: {} };
      } };
      return require(name);
    }, __dirname, { env: source.env }, { now: source.now });
    state.entry = entry.exports;
  };
  return state;
}

test('the linked entry is closed without the separately assembled binding', async () => {
  const entry = require('./development-linked-operator-entry');
  const res = { setHeader(k, v) { this[k] = v; }, end(body) { this.body = body; } };
  await entry({ url: '/prepare', method: 'GET' }, res);
  assert.equal(res.statusCode, 503);
  assert.equal(res['Cache-Control'], 'no-store');
  assert.equal(res.body, 'Operator unavailable.');
});

test('the assembled entry rejects shared or elevated storage credentials before managed login', async () => {
  const t = tablet();
  t.assemble();
  await t.start();
  const selector = t.assign();
  const config = Object.freeze({ projectId: selector.projectId, environment: 'Development' });
  const user = () => ({ strictScope: true, getCurrentUser: () => 'user', getCurrentUserType: () => 'user' });
  const shared = user();
  const auditor = credential => ({ credential, config, zcql() { throw Error('unexpected storage read'); } });
  const grant = Object.freeze({ connectionId: 'test', expiresAt: 1, grantDigest: hash('grant') });
  // The incomplete grant must hold even after the independent reader checks pass.
  for (const [effects, journal, accepted] of [
    [shared, shared, false], [{ ...user(), getCurrentUser: () => 'admin' }, user(), false],
    [user(), { ...user(), getCurrentUserType: () => 'admin' }, false],
    [user(), { ...user(), strictScope: false }, false], [user(), user(), true], [undefined, undefined, true],
  ]) {
    t.resolve = () => Object.freeze({ enabled: true, timeoutMs: 1000, keySecret: hash('key'),
      eventSecret: hash('event'), plans: [{}], readConfirmation() {}, mail: { aliasOnly: true },
      effectAuditor: auditor(effects), telnyx: Object.freeze({ tablet: { auditor: auditor(journal) },
        readback: Object.freeze({ grant, selector }) }) });
    const before = t.logins;
    assert.match((await t.page('/request')).body, /verification on hold/);
    assert.equal(t.logins - before, Number(accepted));
  }
  assert.equal(t.calls.length, 6);
  const manage = await t.page('/prepare');
  assert.equal((await t.page('/stop', { proof: manage.proof })).statusCode, 303);
});

test('only the authenticated assigned visit resolves a reader, and losing it never disables Stop', async () => {
  const t = tablet();
  const request = await t.start();
  assert.match(request.body, /Telephone routing is off/);
  const display = /href="([^"]+)">Clean display/.exec(request.body)[1];
  assert.match((await t.page(display)).body, /Practice setup only/);
  const selector = t.assign();
  t.user.status = 'INACTIVE';
  assert.equal((await t.page('/request')).statusCode, 403);
  t.user.status = 'ACTIVE';
  assert.equal((await t.page('/check-request/' + 'b'.repeat(64))).statusCode, 409);
  assert.equal(t.calls.length, 0);
  const held = await t.page('/request');
  assert.match(held.body, /verification on hold/);
  assert.doesNotMatch(held.body, /private reader|Check inbox|Received by Sylvara|routing is off/);
  assert.equal(t.calls.length, 1);
  assert.equal(t.calls[0].length, 2);
  assert.deepEqual(t.calls[0][0], selector);
  assert.ok(Object.isFrozen(t.calls[0][0]) && t.calls[0][1].aborted);
  assert.doesNotMatch((await t.page(display)).body, /Harbor|private reader|Practice setup/);
  const count = t.calls.length;
  const manage = await t.page('/prepare');
  assert.match(manage.body, /Stop/);
  assert.equal((await t.page('/stop', { proof: manage.proof })).statusCode, 303);
  assert.equal((await t.page('/stop', { proof: manage.proof })).statusCode, 409);
  assert.match((await t.page('/operations')).body, /No active visit/);
  assert.doesNotMatch((await t.page(display)).body, /Harbor/);
  assert.equal(t.calls.length, count);
  assert.equal(t.rows.length, 3);
});

test('missing, inactive or mismatched managed readers never expose results or reserve an inbox check', async () => {
  const t = tablet();
  await t.start();
  const selector = t.assign();
  for (const candidate of [undefined, { enabled: false },
    { enabled: true, telnyx: { readback: { selector } } },
    { enabled: true, telnyx: { readback: { selector: { ...selector, revision: hash('other') }, grant: {} } } }]) {
    t.resolve = () => candidate;
    const result = await t.page('/operations');
    assert.match(result.body, /verification on hold/);
    assert.doesNotMatch(result.body, /Received by Sylvara|Check inbox|verified receipt/i);
  }
  assert.equal(t.rows.length, 2);
});
