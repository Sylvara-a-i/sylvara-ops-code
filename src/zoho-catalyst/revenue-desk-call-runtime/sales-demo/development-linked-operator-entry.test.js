'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { Readable } = require('node:stream');
const { compileFunction } = require('node:vm');
const { hash, EVENTS } = require('./visit-journal');
const { createDevelopmentLinkedOperator } = require('./development-linked-operator');
const { createLeadClaims } = require('./lead-claims');
const { createSavedLeadSelection, savedLeadDecision } = require('./lead-selection');

function tablet() {
  const user = { user_id: '10', role_details: { role_name: 'App User' }, email_id: 'owner@example.invalid',
    is_confirmed: true, status: 'ACTIVE' };
  const projectId = '101';
  const operator = hash(user.email_id);
  const origin = 'https://sample.development.catalystserverless.com';
  const config = Object.freeze({ projectId, environment: 'Development' });
  const rows = [];
  const calls = [];
  const state = { user, rows, calls, selections: [], at: Date.parse('2026-05-10T12:00:00Z') };
  const source = { enabled: true, env: { X_ZOHO_CATALYST_ENVIRONMENT: 'Development' },
    binding: { origin, operatorDigest: operator, job: { projectId } },
    now: () => state.at,
    resolveReader(...args) {
      calls.push(args);
      if (state.resolve) return state.resolve(...args);
      throw new Error('private reader failure');
    } };
  const app = () => ({ config, credential: { strictScope: true, getCurrentUser: () => 'admin' },
    zcql: () => ({ executeZCQLQuery(sql) {
      const filters = [...sql.matchAll(/(OPERATION_KEY|REVISION_KEY) (?:= ('[a-f0-9]{64}')|IN \(([^)]+)\))/g)];
      const selected = filters.length ? rows.filter(row => filters.some(([, name, key, list]) =>
        (key ?? list).split(',').includes("'" + row[name] + "'"))) : rows.filter(r => r.EVENT_KIND === 'visit').slice(-1);
      return selected.map(row => ({ [EVENTS]: { ...row } }));
    } }) });
  const transport = {
    ready: () => true,
    initialize(req, { scope }) {
      if (scope === 'user') return { config, userManagement: () => ({ getCurrentUser: () => user }) };
      return app();
    },
    insertVisit(target, row) {
      if (rows.some(r => r.OPERATION_KEY === row.OPERATION_KEY || r.REVISION_KEY === row.REVISION_KEY)) return 'duplicate';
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
  state.assemble = (saved = false) => {
    const load = compileFunction(readFileSync(require.resolve('./development-linked-operator-entry'), 'utf8'),
      ['module', 'require', '__dirname', 'process', 'Date']);
    const entry = {};
    state.logins = 0;
    const options = { operator: source.binding, hostSha256: hash('fixture') };
    if (saved) options.savedLead = { hostSha256: hash('lead-host'), receiptKeySha256: hash(hash('key')),
      eventKeySha256: hash(hash('event')) };
    load(entry, name => {
      if (name === './linked-operator-binding.json') return options;
      if (name === 'node:fs') return { readFileSync: path => Buffer.from(path.endsWith('private-lead-host.js')
        ? state.hostBytes ?? 'lead-host' : 'fixture') };
      if (name === './private-display-host.js') return Object.freeze({ resolveReader: source.resolveReader });
      if (name === './private-lead-host.js') return Object.freeze({ resolveSelection(...args) {
        state.selections.push(args);
        return state.selection;
      } });
      if (name === './lead-selection') return {
        createSavedLeadSelection: settings => createSavedLeadSelection(settings, transport.ready) };
      if (name === './development-linked-operator') return {
        createDevelopmentLinkedOperator: reader => createDevelopmentLinkedOperator(reader, saved
          ? { ...transport, insertClaim: transport.insertVisit } : transport) };
      if (name === 'zcatalyst-sdk-node') return { initialize() {
        state.logins++;
        return app();
      } };
      return require(name);
    }, __dirname, { env: source.env }, { now: source.now });
    state.entry = entry.exports;
  };
  state.select = async () => {
    state.assemble(true);
    const page = await state.page('/prepare');
    state.reviewPath = /href="([^"]+)">Review saved Lead/.exec(page.body)[1];
    const fields = { Company: 'Harbor Plumbing, LLC', Normal_Business_Hours: '24/7',
      Primary_Service_Area: '00010; 00011', Services_Handled: ['Drain Cleaning', 'Fixtures & Faucets'] };
    const saved = { target: { orgHash: hash('org'), module: 'Leads', leadId: '1111111111' }, environment: 'sandbox',
      eligible: true, unconverted: true, modifiedTime: '2026-05-10T11:59:00+00:00', fields };
    const launch = { projectId, operator, browser: hash(JSON.stringify([user.user_id, cookie.split('=')[1]])),
      predecessor: hash('visit-v1:' + operator), launchKey: hash('launch'), issuedAt: state.at, expiresAt: state.at + 900000,
      environment: 'Development', crmEnvironment: 'sandbox', synthetic: true, automationContained: true,
      schemaVerified: true, serviceChoices: fields.Services_Handled, saved };
    const review = { launch, owner: '00000000-0000-4000-8000-000000000001' };
    const auditor = app();
    const claimKey = hash('claims');
    const selectionKey = hash('selection');
    state.reads = [];
    state.selection = Object.freeze({ enabled: true, review, auditor, keySecret: hash('lead'), claimKey, selectionKey,
      timeoutMs: 1000, authorize: () => !state.revoked,
      read(target) { state.reads.push(target); return saved; },
      audit(target) { state.reads.push(target); return state.fresh ?? saved; } });
    const claims = createLeadClaims({ enabled: true, env: source.env, projectId, auditor, writer: app(),
      keySecret: claimKey, timeoutMs: 1000 }, { ready: transport.ready, insert: transport.insertVisit });
    state.decision = action => claims.reserve(savedLeadDecision(review, selectionKey, action));
    assert.equal(await state.decision('select'), 'inserted');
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

const start = { companyName: 'Harbor Plumbing LLC', preset: 'drain', services: 'Drains, Fixtures',
  hours: '24 hours a day, 7 days a week', serviceArea: '00010, 00011' };

async function prefilled(t) {
  const opened = await t.page(t.reviewPath);
  assert.equal(opened.statusCode, 303, opened.body);
  const prepare = await t.page(opened.headers.Location);
  assert.equal(prepare.statusCode, 200, prepare.body);
  assert.match(prepare.body, /value="Harbor Plumbing LLC" readonly/);
  for (const text of [start.hours, start.services, start.serviceArea]) assert.ok(prepare.body.includes(text));
  return prepare;
}

test('a lazy reader cannot enable a raw Lead resolver without the distinct reviewed key pins', () => {
  const source = { enabled: true, env: {}, binding: { job: { projectId: '101' } }, now: Date.now,
    resolve() {}, resolveReader() {} };
  const pins = { hostSha256: hash('lead-host'), receiptKeySha256: hash(hash('key')), eventKeySha256: hash(hash('event')) };
  assert.throws(() => createDevelopmentLinkedOperator(source));
  for (const savedLead of [pins, Object.freeze({ ...pins, receiptKeySha256: pins.eventKeySha256 }),
    Object.freeze({ ...pins, hostSha256: '' }), Object.freeze({ ...pins, issue: true })]) {
    assert.throws(() => createDevelopmentLinkedOperator({ ...source, savedLead }));
  }
  assert.equal(typeof createDevelopmentLinkedOperator({ ...source, savedLead: Object.freeze(pins) }), 'function');
});

test('the optional entry rechecks the saved selection on cold requests and scopes display independently', async () => {
  const t = tablet();
  t.assemble();
  assert.doesNotMatch((await t.page('/prepare')).body, /Review saved Lead/);
  assert.equal((await t.page('/lead-review')).statusCode, 404);
  await t.select();
  assert.equal(t.selections.length, 0);
  t.user.status = 'INACTIVE';
  assert.equal((await t.page(t.reviewPath)).statusCode, 403);
  t.user.status = 'ACTIVE';
  assert.equal(t.selections.length, 0);
  const prepared = await prefilled(t);
  const { launch } = t.selection.review;
  assert.deepEqual(t.reads, Array(4).fill(launch.saved.target));
  const begun = await t.page('/start', { ...start, proof: prepared.proof });
  assert.equal(begun.statusCode, 303, begun.body);
  assert.deepEqual(t.rows.map(row => row.EVENT_KIND), ['lead_claim', 'lead_claim', 'visit']);
  assert.equal((await t.page('/start', { ...start, proof: prepared.proof })).statusCode, 409);
  assert.equal(t.calls.length, 0);
  assert.deepEqual(t.selections.map(([scope]) => scope.action), ['lead-review', 'lead-prepare', 'start']);
  for (const args of t.selections) {
    const [scope, signal, predecessor] = args;
    assert.equal(args.length, 3);
    assert.ok(Object.isFrozen(scope) && signal.aborted);
    assert.equal(predecessor, launch.predecessor);
    assert.deepEqual(scope, { projectId: launch.projectId, operator: launch.operator,
      browser: launch.browser, revision: predecessor, action: scope.action });
  }
  t.hostBytes = 'host no longer available';
  const unassigned = await t.page(begun.headers.Location);
  assert.match(unassigned.body, /Harbor Plumbing LLC/);
  assert.doesNotMatch(unassigned.body, /lead-continue|journeyToken/);
  const selector = t.assign();
  // This selection cannot vouch for a telephone result. The unverified
  // assignment must reach exactly the lazy reader, then hold independently.
  const held = await t.page(begun.headers.Location);
  assert.match(held.body, /verification on hold/);
  assert.deepEqual(t.calls.map(([key]) => key), [selector]);
  assert.equal((await t.page('/lead-continue', { proof: hash('issue') })).statusCode, 409);
  const manage = await t.page('/prepare');
  assert.equal((await t.page('/stop', { proof: manage.proof })).statusCode, 303);
  assert.equal(t.rows.length, 5);
  assert.equal(t.selections.length, 3);
  for (const value of [launch.launchKey, launch.saved.target.leadId, launch.saved.target.orgHash, launch.browser]) {
    assert.ok(!JSON.stringify([t.reviewPath, prepared, begun, held, t.rows]).includes(value));
  }
});

test('no CRM read before exact approval, distinct keys, verified host, scope and synthetic selection', async () => {
  const t = tablet();
  await t.select();
  const original = t.selection;
  t.hostBytes = 'changed';
  assert.equal((await t.page(t.reviewPath)).statusCode, 409);
  assert.equal(t.selections.length, 0);
  t.hostBytes = 'lead-host';
  const launch = original.review.launch;
  const review = patch => ({ review: { ...original.review, launch: { ...launch, ...patch } } });
  for (const patch of [{ enabled: false }, { keySecret: hash('key') }, { claimKey: hash('event') },
    { selectionKey: hash('key') }, { selectionKey: original.keySecret }, { authorize: () => false },
    { issueOrResume() {} }, { audit: original.read }, { keySecret: original.claimKey },
    review({ browser: hash('other') }), review({ crmEnvironment: 'production' }),
    review({ form1: { approvalId: hash('grant'), destinationDigest: hash('path') } }),
    review({ synthetic: false }), review({ predecessor: hash('stale') })]) {
    t.selection = Object.freeze({ ...original, ...patch });
    const response = await t.page(t.reviewPath);
    assert.equal(response.statusCode, 409);
    assert.doesNotMatch(response.body, /Harbor|Lead details/);
  }
  t.selection = original;
  t.at = launch.expiresAt;
  assert.equal((await t.page(t.reviewPath)).statusCode, 409);
  assert.equal(t.reads.length, 0);
  assert.equal(t.rows.length, 1);
  assert.equal(t.calls.length, 0);
});

test('withdrawal or changed CRM data after prefill cannot start a visit', async () => {
  for (const changed of ['withdraw', 'changed']) {
    const t = tablet();
    await t.select();
    const { proof } = await prefilled(t);
    if (changed === 'withdraw') assert.equal(await t.decision('withdraw'), 'inserted');
    else t.fresh = { ...t.selection.review.launch.saved, modifiedTime: '2026-05-10T12:00:00+00:00' };
    const before = t.rows.length;
    assert.equal((await t.page('/start', { ...start, proof })).statusCode, 409);
    assert.equal(t.rows.length, before);
    assert.equal(t.calls.length, 0);
  }
});

test('a saved-enabled deployment pins both display keys without consulting a Lead on a practice visit', async () => {
  const t = tablet();
  t.assemble(true);
  await t.start();
  const selector = t.assign();
  const config = Object.freeze({ projectId: selector.projectId, environment: 'Development' });
  const auditor = () => ({ config, zcql() { throw Error('unexpected storage read'); } });
  const grant = Object.freeze({ connectionId: 'test', expiresAt: 1, grantDigest: hash('grant') });
  for (const [key, event, expected] of [['lead', 'event', 0], ['key', 'claims', 0], ['key', 'event', 1]]) {
    t.resolve = () => Object.freeze({ enabled: true, timeoutMs: 1000, keySecret: hash(key),
      eventSecret: hash(event), plans: [{}], readConfirmation() {}, mail: { aliasOnly: true },
      effectAuditor: auditor(), telnyx: Object.freeze({ tablet: { auditor: auditor() },
        readback: Object.freeze({ grant, selector }) }) });
    const before = t.logins;
    // Only matching pins can reach managed login. The deliberately incomplete
    // account evidence still cannot produce a telephone result.
    assert.match((await t.page('/request')).body, /verification on hold/);
    assert.equal(t.logins - before, expected);
  }
  assert.equal(t.selections.length, 0);
  assert.equal(t.rows.length, 2);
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
