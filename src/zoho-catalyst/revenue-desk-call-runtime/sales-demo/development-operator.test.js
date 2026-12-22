'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { Readable } = require('node:stream');
const { handle } = require('./development-operator');
const { createDevelopmentResolvedOperator } = require('./development-linked-operator');
const { requestRow } = require('./development-mail-proof');
const { keysFor, deliveryDigest } = require('./development-delivery-proof');

const origin = 'https://sample.development.catalystserverless.com';
const sample = { companyName: 'Harbor Plumbing', hours: 'Mon-Fri 8 AM-5 PM CT', preset: 'drain',
  services: 'Drains, Fixtures', serviceArea: '00010, 00011' };
function setup() {
  const user = { user_id: '10', role_details: { role_name: 'App User' }, email_id: 'owner@example.invalid',
    status: 'ACTIVE', is_confirmed: true };
  const job = { projectId: '101', poolId: '202', expiresAt: '2026-01-01T00:00:00Z' };
  const proof = { ...requestRow(job), ROWID: '303' };
  const binding = { origin, job, operatorDigest: createHash('sha256').update(user.email_id).digest('hex'),
    requestId: proof.ROWID, requestOwner: proof.OWNER };
  const rows = [];
  const state = { time: Date.parse('2026-03-10T00:00:00Z'), scopes: [], queries: [], writes: 0, rows, proof, binding, user,
    env: { X_ZOHO_CATALYST_ENVIRONMENT: 'Development' }, config: { projectId: '101', environment: 'Development' } };
  const initialize = (_, { scope }) => {
    state.scopes.push(scope);
    if (scope === 'user') return { config: state.config, userManagement: () => ({ getCurrentUser: () => state.user }) };
    return { config: state.config, zcql: () => ({ executeZCQLQuery(sql) {
      state.queries.push(sql);
      if (sql.startsWith('SELECT * FROM DemoVoiceEffectsV1 ')) {
        if (state.readFailure) throw Error('private query failure');
        return [...(state.effects ?? []), ...(state.proofs ?? [proof])].map(r => ({ DemoVoiceEffectsV1: r }));
      }
      if (sql.endsWith("EVENT_KIND = 'mail_self_check' LIMIT 3")) return state.diagnostic || [];
      const match = /WHERE (OPERATION_KEY|REVISION_KEY) = '([a-f0-9]{64})' LIMIT 2$/.exec(sql);
      if (match) {
        const results = rows.filter(r => r[match[1]] === match[2]).map(r => ({ DemoOperatorEventsV1: r }));
        return state.onLookup ? state.onLookup(match[2], results) : results;
      }
      assert.match(sql, /EVENT_KIND = 'visit' ORDER BY CREATEDTIME DESC LIMIT 1/);
      const visits = rows.filter(row => row.EVENT_KIND === 'visit');
      return visits.length ? [{ DemoOperatorEventsV1: visits.at(state.seed ?? -1) }] : [];
    } }) };
  };
  const insertVisit = (target, row) => {
    assert.ok(Object.isFrozen(target) && Object.isFrozen(target.app.config) && Object.isFrozen(row));
    assert.equal(target.app.config, state.config);
    assert.equal(target.projectId, job.projectId);
    state.writes++;
    if (rows.some(r => r.OPERATION_KEY === row.OPERATION_KEY)) return 'duplicate';
    rows.push({ ...row, ROWID: String(rows.length + 1) });
    state.afterInsert?.(rows.at(-1));
    if (state.lost) throw Error('lost');
    return state.outcome ?? 'success';
  };
  state.transport = { ready: () => true, initialize, insertVisit };
  state.visit = async (url, values, headers) => {
    const body = typeof values === 'string' ? values : new URLSearchParams(values).toString();
    const req = Object.assign(Readable.from([Buffer.from(body)]), { url, method: values ? 'POST' : 'GET',
      headers: { origin, 'content-type': 'application/x-www-form-urlencoded', cookie: state.cookie, ...headers } });
    const output = { headers: {}, setHeader(key, value) { this.headers[key] = value; },
      end(value = '') { this.body = value; this.token = /name="proof" value="([0-9a-f]+)"/.exec(value)?.[1]; } };
    if (state.handler) await state.handler(req, output);
    else await handle(req, output, { initialize, binding, env: state.env, now: () => state.time, insertVisit,
      readResult: state.readResult, reconcileOffice: state.reconcileOffice, leadVisit: state.leadVisit });
    if (output.headers['Set-Cookie']) state.cookie = output.headers['Set-Cookie'].split(';')[0];
    return output;
  };
  return state;
}

test('practice mount cannot become a direct operator through a supplied path or target', async () => {
  const s = setup();
  assert.equal((await s.visit('/server/demo_direct_operator/prepare')).statusCode, 404);
  for (const target of ['demo_direct_operator', 'other']) {
    s.binding.target = target;
    for (const path of ['/prepare', '/server/demo_direct_operator/request', '/server/demo_operator/sample']) {
      assert.equal((await s.visit(path)).statusCode, 404);
    }
  }
  assert.deepEqual(s.scopes, []);
  assert.deepEqual(s.queries, []);
});

test('private Development only, no administrator data access for invalid identities', async () => {
  for (const patch of [null, { is_confirmed: false }, { status: 'PENDING' }, { user_id: undefined },
    { email_id: 'other@example.invalid' }, { role_details: { role_name: 'App Administrator' } }]) {
    const s = setup();
    s.user = patch && { ...s.user, ...patch };
    for (const path of ['/proof', '/sample']) {
      const res = await s.visit(path);
      assert.equal(res.statusCode, 403);
      assert.doesNotMatch(res.body, /Sample|request/);
    }
    assert.deepEqual(s.scopes, ['user', 'user']);
    assert.deepEqual(s.queries, []);
  }
  for (const patch of [{ projectId: '102' }, { environment: 'Production' }]) {
    const s = setup();
    Object.assign(s.config, patch);
    assert.equal((await s.visit('/')).statusCode, 403);
    assert.deepEqual(s.scopes, ['user']);
  }
  const s = setup();
  delete s.env.X_ZOHO_CATALYST_ENVIRONMENT;
  assert.equal((await s.visit('/')).statusCode, 503);
  s.env.X_ZOHO_CATALYST_ENVIRONMENT = 'Development';
  s.env.ZC_SECURE = 'override';
  assert.equal((await s.visit('/')).statusCode, 503);
  assert.deepEqual(s.scopes, []);
});


test('sample is a signed-in user-only GET with no visit, claim, proof or administrator access', async () => {
  const s = setup();
  const first = await s.visit('/sample');
  assert.equal(first.statusCode, 200);
  assert.equal(first.headers['Cache-Control'], 'private, no-store');
  assert.equal(first.headers['Set-Cookie'], undefined);
  assert.deepEqual(s.scopes, ['user']);
  assert.deepEqual(s.queries, []);
  assert.match(first.body, /Sample Seven-Day Report/);
  const prepare = await s.visit('/prepare');
  assert.deepEqual(s.scopes, ['user', 'user', 'admin']);
  assert.match(prepare.headers['Set-Cookie'], /Secure; HttpOnly; SameSite=Strict/);
  assert.equal(s.writes, 0);
  assert.match(prepare.body, /href="\/server\/demo_operator\/sample"/);
  assert.equal((await s.visit('/start', { ...sample, proof: prepare.token })).statusCode, 303);
  s.scopes.length = s.queries.length = 0;
  s.readResult = () => assert.fail('sample must never resolve a real request');
  s.readFailure = true;
  const again = await s.visit('/server/demo_operator/sample');
  assert.equal(again.statusCode, 200);
  assert.equal(again.body, first.body);
  assert.equal(again.headers['Set-Cookie'], undefined);
  assert.equal((await s.visit('/sample', { proof: prepare.token })).statusCode, 404);
  assert.equal((await s.visit('/sample?visit=other')).statusCode, 404);
  assert.deepEqual(s.scopes, ['user']);
  assert.deepEqual(s.queries, []);
  assert.equal(s.writes, 1);
});

async function leadFixture() {
  const { createLeadVisit } = require('./lead-visit');
  const s = setup();
  await s.visit('/prepare');
  const hash = data => createHash('sha256').update(data).digest('hex');
  const operator = s.binding.operatorDigest;
  const target = { orgHash: hash('synthetic sandbox'), module: 'Leads', leadId: '1010101010' };
  const launch = { ...target, projectId: s.binding.job.projectId, operator,
    browser: hash(JSON.stringify([s.user.user_id, s.cookie.split('=')[1]])),
    launchKey: hash('private launch'), predecessor: hash('visit-v1:' + operator),
    issuedAt: s.time, expiresAt: s.time + 1200000, environment: 'Development', crmEnvironment: 'sandbox',
    synthetic: true, automationContained: true, schemaVerified: true,
    serviceChoices: ['Drain Cleaning', 'Fixtures & Faucets', 'Water Heaters'] };
  const fields = { Company: 'Sample North', Primary_Service_Area: '00010', Normal_Business_Hours: null,
    Services_Handled: ['Drain Cleaning'] };
  const row = { target, fields, environment: 'sandbox', eligible: true, unconverted: true,
    modifiedTime: '2026-03-09T00:00:00+00:00' };
  const view = { companyName: fields.Company, primaryServiceArea: fields.Primary_Service_Area, hours: '', services: 'Drain Cleaning' };
  const claims = new Map();
  const writes = [], opened = [];
  const service = {
    enabled: true, launch, keySecret: hash('private seal'), now: () => s.time,
    async authorize() { await s.onAuthorization?.(); return !s.revoked; },
    read(ref) { assert.deepEqual(ref, target); return row; },
    audit(ref) { assert.deepEqual(ref, target); return s.conflict ?? row; },
    receipt: key => claims.get(key) ?? null,
    reserve(item) {
      if (claims.has(item.key)) return 'duplicate';
      claims.set(item.key, item);
      s.onClaim?.();
      return 'inserted';
    },
    update(op) {
      writes.push(op);
      const { id, ...patch } = op.body.data[0];
      assert.equal(id, target.leadId);
      Object.assign(fields, patch);
      row.modifiedTime = '2026-03-09T00:01:00+00:00';
      if (s.lostUpdate) throw Error('private diagnostic');
      if (s.changed) fields.Services_Handled = ['Cooling'];
      return { status: 'updated', target, modifiedTime: row.modifiedTime };
    },
    accessPage: 'https://sample.development.catalystserverless.com/start/' + 'x'.repeat(32),
    issueOrResume(ref, at) {
      opened.push({ ref, at });
      if (s.lostIssue) throw Error('private diagnostic');
      return { target, status: 'resumed', accessUrl: s.wrongUrl ?? service.accessPage + '#journeyToken=' + 'z'.repeat(42) + 'w' };
    },
  };
  const restart = () => { s.leadVisit = createLeadVisit(service); };
  restart();
  const submit = async changes => {
    const review = await s.visit('/lead-review');
    assert.equal(review.statusCode, 200);
    const response = await s.visit('/lead-review', { ...view, ...changes, proof: review.token });
    if (response.statusCode !== 303) return response;
    assert.match(response.headers.Location, /^\/server\/demo_operator\/lead-prepare\/[a-f0-9]{64}$/);
    return s.visit(response.headers.Location);
  };
  const start = async () => {
    const ready = await submit();
    const started = await s.visit('/start', { ...sample, companyName: fields.Company, proof: ready.token });
    assert.equal(started.statusCode, 303);
    return s.visit('/request');
  };
  return { s, target, view, claims, writes, opened, service, restart, submit, start, row };
}

const nextProof = page => /action="[^"]*\/lead-continue">\s*<input type="hidden" name="proof" value="([a-f0-9]{64})"/.exec(page.body)?.[1];

async function resolvedFixture() {
  const { s, service, row } = await leadFixture();
  const { orgHash, leadId, module, ...launch } = service.launch;
  const { now, read, audit, keySecret, authorize } = service;
  const { env, binding } = s;
  const app = () => ({ config: Object.freeze(s.config), credential: { strictScope: true, getCurrentUser: () => 'admin' },
    zcql: () => ({ executeZCQLQuery: async () => [] }) });
  const lead = { enabled: true, env, binding, now, read, audit, keySecret, authorize,
    launch: { ...launch, saved: row }, claims: { enabled: true, env, projectId: launch.projectId,
      writer: app(), auditor: app(), keySecret: 'b'.repeat(64), timeoutMs: 1500 } };
  const calls = [];
  const host = { enabled: true, env, binding, now, async resolve(scope, signal, predecessor) {
    calls.push({ scope, signal, predecessor });
    return s.lookup ? s.lookup() : lead;
  } };
  s.handler = createDevelopmentResolvedOperator(host, s.transport);
  return { s, host, lead, calls };
}

function reviewLink(response) {
  return /href="(\/server\/demo_operator\/lead-review\/[a-f0-9]{64})">Review saved Lead<\/a>/.exec(response.body)?.[1];
}

test('a fresh landing establishes the session before an explicit same-browser Lead review', async () => {
  const { s, calls, lead } = await resolvedFixture();
  const landing = await s.visit('/prepare', null, { cookie: '' });
  assert.match(landing.headers['Set-Cookie'], /Secure; HttpOnly; SameSite=Strict/);
  assert.doesNotMatch(landing.body, /Sample North|1010101010/);
  const path = reviewLink(await s.visit('/prepare'));
  assert.ok(path);
  assert.equal(path, reviewLink(landing));
  assert.deepEqual(calls, []);
  assert.equal((await s.visit(path, { proof: 'x' })).statusCode, 404);
  assert.equal((await s.visit(path + '?id=1010101010')).statusCode, 404);
  for (const cookie of ['', '__Host-sylvara-visit=' + 'd'.repeat(64)]) {
    assert.equal((await s.visit(path, null, { cookie })).statusCode, 409);
  }
  assert.deepEqual(calls, []);
  // A previous browser's grant cannot be adopted by opening the landing page.
  assert.equal((await s.visit(path)).statusCode, 409);
  const browser = createHash('sha256').update(JSON.stringify([s.user.user_id, s.cookie.split('=')[1]])).digest('hex');
  lead.launch = { ...lead.launch, browser };
  const review = await s.visit(path);
  assert.equal(review.statusCode, 303);
  assert.match(review.headers.Location, /^\/server\/demo_operator\/lead-prepare\/[a-f0-9]{64}$/);
  const preview = await s.visit(review.headers.Location);
  assert.match(preview.body, /Sample North/);
  assert.equal(reviewLink(preview), undefined);
  s.revoked = true;
  assert.equal((await s.visit(path)).statusCode, 409);
  assert.equal(s.writes, 0);
});

test('review links stay off practice and expire with the visit predecessor, even after Stop', async () => {
  assert.equal(reviewLink(await setup().visit('/prepare')), undefined);
  const { s, lead, calls } = await resolvedFixture();
  const ready = await s.visit('/prepare');
  const link = reviewLink(ready);
  assert.ok(link);
  assert.equal((await s.visit('/start', { ...sample, proof: ready.token })).statusCode, 303);
  const manage = await s.visit('/prepare');
  assert.equal(reviewLink(manage), undefined);
  assert.equal((await s.visit(link)).statusCode, 409);
  assert.deepEqual(calls, []);
  await s.visit('/request');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].predecessor, lead.launch.predecessor);
  assert.notEqual(calls[0].scope.revision, calls[0].predecessor);
  assert.equal((await s.visit('/stop', { proof: manage.token })).statusCode, 303);
  assert.notEqual(reviewLink(await s.visit('/prepare')), link);
  assert.equal((await s.visit(link)).statusCode, 409);
  assert.equal(calls.length, 1);
});

test('the private resolver receives only a frozen authenticated scope and never caches the selected Lead', async () => {
  const { s, host, lead, calls } = await resolvedFixture();
  assert.equal(createDevelopmentResolvedOperator(), undefined);
  assert.throws(() => createDevelopmentResolvedOperator({ ...host, update() {} }, s.transport));
  assert.equal((await s.visit('/lead-review', null, { cookie: '' })).statusCode, 409);
  assert.equal((await s.visit('/lead-review', { proof: 'x' })).statusCode, 404);
  s.user.is_confirmed = false;
  assert.equal((await s.visit('/lead-review')).statusCode, 403);
  s.user.is_confirmed = true;
  assert.deepEqual(calls, []);
  const review = await s.visit('/lead-review');
  assert.equal(review.statusCode, 303);
  const { projectId, operator, browser, predecessor: revision } = lead.launch;
  assert.deepEqual(calls[0].scope, { projectId, operator, browser, revision, action: 'lead-review' });
  assert.ok(Object.isFrozen(calls[0].scope) && calls[0].signal.aborted);
  const ready = await s.visit(review.headers.Location);
  assert.equal(calls[1].scope.action, 'lead-prepare');
  assert.match(ready.body, /Sample North/);
  s.lookup = () => null;
  const start = await s.visit('/start', { ...sample, companyName: 'Sample North', proof: ready.token });
  assert.equal(start.statusCode, 409);
  assert.equal(calls[2].scope.action, 'start');
  assert.equal(s.writes, 0);
});

test('an uncertain or drifting Lead selection never returns a saved page', async () => {
  for (const change of [
    ({ lead }) => [lead, lead], ({ lead }) => ({ ...lead, update() {} }),
    ({ lead }) => ({ ...lead, now: () => lead.now() }), ({ lead }) => ({ ...lead, env: { ...lead.env } }),
    ({ lead }) => ({ ...lead, binding: { ...lead.binding, origin: 'https://other.example.invalid' } }),
    ({ lead }) => ({ ...lead, launch: { ...lead.launch, predecessor: 'a'.repeat(64) } }),
    ({ lead }) => ({ ...lead, launch: { ...lead.launch, browser: 'c'.repeat(64) } }),
    ({ s, lead }) => { s.time = lead.launch.expiresAt; return lead; },
    ({ s, lead }) => { s.user.user_id = '12'; return lead; },
    ({ host, lead }) => { host.resolve = () => lead; return lead; },
    ({ s, lead }) => { s.onAuthorization = () => { s.binding.origin += '/changed'; }; return lead; },
  ]) {
    const f = await resolvedFixture();
    f.s.lookup = () => change(f);
    const response = await f.s.visit('/lead-review');
    assert.equal(response.statusCode, 409);
    assert.ok(!response.headers.Location);
    assert.doesNotMatch(response.body, /Sample North|journeyToken/);
    assert.deepEqual(f.s.rows, []);
  }
});

test('timed-out resolution or a changed journal cannot arm a late Lead review', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const expired of [true, false]) {
    const { s, lead, calls } = await resolvedFixture();
    const entered = Promise.withResolvers();
    const pending = Promise.withResolvers();
    s.lookup = () => { entered.resolve(); return pending.promise; };
    const review = s.visit('/lead-review');
    await entered.promise;
    if (expired) t.mock.timers.tick(3500);
    else {
      const ready = await s.visit('/prepare');
      assert.equal((await s.visit('/start', { ...sample, proof: ready.token })).statusCode, 303);
      pending.resolve(lead);
    }
    const result = await review;
    assert.equal(result.statusCode, 409);
    assert.ok(calls[0].signal.aborted);
    assert.ok(!result.headers.Location);
    pending.resolve(lead);
    assert.equal(s.writes, expired ? 0 : 1);
  }
});

test('a slow optional Lead lookup is cancelled before it can change a completed Request', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { s, calls, lead } = await resolvedFixture();
  const entered = Promise.withResolvers();
  const pending = Promise.withResolvers();
  s.lookup = () => { entered.resolve(); return pending.promise; };
  const ready = await s.visit('/prepare');
  assert.equal((await s.visit('/start', { ...sample, proof: ready.token })).statusCode, 303);
  const rendering = s.visit('/request');
  await entered.promise;
  t.mock.timers.tick(3500);
  const request = await rendering;
  assert.equal(request.statusCode, 200);
  assert.doesNotMatch(request.body, /lead-continue/);
  assert.equal(calls[0].signal.aborted, true);
  pending.resolve(lead);
  const manage = await s.visit('/prepare');
  assert.equal((await s.visit('/stop', { proof: manage.token })).statusCode, 303);
  assert.equal(s.writes, 2);
  assert.equal(calls.length, 1);
});

test('resolver outage cannot disable practice, clean display or Stop, or expose Continue', async () => {
  const { s, calls } = await resolvedFixture();
  s.lookup = () => { throw new Error('private failure'); };
  const ready = await s.visit('/prepare');
  assert.equal((await s.visit('/start', { ...sample, proof: ready.token })).statusCode, 303);
  assert.deepEqual(calls, []);
  const request = await s.visit('/request');
  assert.equal(request.statusCode, 200);
  assert.doesNotMatch(request.body, /lead-continue|private failure|Sample North/);
  const display = /href="(\/server\/demo_operator\/display\/[a-f0-9]{64})"/.exec(request.body)[1];
  assert.equal((await s.visit(display)).statusCode, 200);
  const manage = await s.visit('/prepare');
  assert.equal((await s.visit('/stop', { proof: manage.token })).statusCode, 303);
  assert.deepEqual(calls.map(({ scope }) => scope.action), ['request']);
  assert.equal(s.writes, 2);
});

test('review saves only confirmed differences and continues Form 1 on the original Lead after restart', async () => {
  const { s, target, submit, service, restart, writes, opened, claims, row } = await leadFixture();
  const ready = await submit({ companyName: sample.companyName, hours: sample.hours, services: 'Drain Cleaning, Fixtures & Faucets' });
  assert.equal(ready.statusCode, 200);
  assert.match(ready.body, /value="Harbor Plumbing"/);
  assert.equal(ready.token.length, 142);
  assert.deepEqual(writes, [{ target, headers: { 'If-Unmodified-Since': '2026-03-09T00:00:00+00:00' },
    body: { data: [{ id: target.leadId, Company: sample.companyName, Normal_Business_Hours: sample.hours,
      Services_Handled: ['Drain Cleaning', 'Fixtures & Faucets'] }], trigger: [], skip_feature_execution: [{ name: 'cadences' }] } }]);
  assert.match(ready.body, /name="services" value="Drains, Fixtures"/);
  restart();
  assert.equal((await s.visit('/start', { ...sample, proof: ready.token })).statusCode, 303);
  restart();
  const request = await s.visit('/request');
  assert.equal(request.statusCode, 200);
  const proof = nextProof(request);
  assert.ok(proof);
  assert.equal(opened.length, 0);
  const view = await s.visit(await cleanLink(s));
  assert.doesNotMatch(view.body, /lead-continue|Free-Test Request/);
  assert.ok(!JSON.stringify([s.rows, ready.body, request.body, view.body, [...claims]]).includes(target.leadId));
  assert.equal((await s.visit('/lead-continue', { proof: ready.token })).statusCode, 409);
  const next = await s.visit('/lead-continue', { proof });
  assert.equal(next.statusCode, 200);
  const url = next.body.match(/href="([^"]+)"/)[1];
  assert.equal(url, service.accessPage + '#journeyToken=' + 'z'.repeat(42) + 'w');
  assert.equal(next.headers['Referrer-Policy'], 'no-referrer');
  assert.match(next.headers['Cache-Control'], /no-store/);
  assert.ok(!next.body.includes(target.leadId));
  const script = next.body.split('<script>')[1].split('</script>')[0];
  const digest = createHash('sha256').update(script).digest('base64');
  assert.ok(next.headers['Content-Security-Policy'].includes("script-src 'sha256-" + digest + "'"));
  const links = [];
  require('node:vm').runInNewContext(script, { document: { querySelector: tag => tag === 'a' && { href: url } },
    location: { replace: value => links.push(value) } }, { timeout: 1000 });
  assert.deepEqual(links, [url]);
  assert.deepEqual(opened, [{ ref: target, at: row.modifiedTime }]);
  assert.equal((await s.visit('/lead-continue', { proof })).statusCode, 409);
  assert.equal(nextProof(await s.visit('/request')), undefined);
  assert.equal(opened.length, 1);
  assert.equal(writes.length, 1);
  assert.equal(row.fields.Primary_Service_Area, '00010');
});

test('business details are unavailable without the same authenticated Lead launch and verified schema', async () => {
  const { createLeadVisit } = require('./lead-visit');
  const { s, service, row, writes } = await leadFixture();
  assert.equal(createLeadVisit({ enabled: false }), undefined);
  for (const delta of [{ environment: 'Production' }, { crmEnvironment: 'production' }, { module: 'Deals' },
    { synthetic: false }, { schemaVerified: false }, { automationContained: false }]) {
    assert.throws(() => createLeadVisit({ ...service, launch: { ...service.launch, ...delta } }));
  }
  assert.equal((await setup().visit('/lead-review')).statusCode, 404);
  assert.equal((await s.visit('/lead-review', undefined, { cookie: '' })).statusCode, 409);
  const good = await s.visit('/lead-review');
  assert.match(good.body, /type="checkbox" value="Drain Cleaning" checked/);
  assert.match(good.body, /type="checkbox" value="Fixtures &amp; Faucets">/);
  assert.equal((await s.visit('/lead-review', { proof: good.token, id: row.target.leadId })).statusCode, 400);
  row.unconverted = false;
  assert.equal((await s.visit('/lead-review')).statusCode, 409);
  row.unconverted = true;
  s.cookie = s.cookie.replace(/=.+/, '=' + 'd'.repeat(64));
  assert.equal((await s.visit('/lead-review')).statusCode, 409);
  assert.equal(writes.length, 0);
});

test('withdrawal during the initial history read hides all business details', async () => {
  const { s, service, restart, writes } = await leadFixture();
  service.receipt = () => { s.revoked = true; return null; };
  restart();
  const page = await s.visit('/lead-review');
  assert.equal(page.statusCode, 409);
  assert.doesNotMatch(page.body, /Sample North|00010|name="proof"/);
  assert.equal(writes.length, 0);
});

test('a changed, unsupported or revoked Lead cannot spend a correction or start a linked visit', async () => {
  for (const fault of ['version', 'fields', 'name', 'conflict', 'revoke', 'expiry']) {
    const { s, service, row, view, writes, opened } = await leadFixture();
    const { token: proof } = await s.visit('/lead-review');
    if (fault === 'version') row.modifiedTime = '2026-03-09T00:00:05+00:00';
    if (fault === 'fields') row.fields.Company = 'Different';
    if (fault === 'conflict') s.conflict = { ...row, target: { ...row.target, leadId: '2020202020' } };
    if (fault === 'revoke') s.onClaim = () => { s.revoked = true; };
    if (fault === 'expiry') s.onClaim = () => { s.time = service.launch.expiresAt; };
    const res = await s.visit('/lead-review', { ...view, proof, companyName: fault === 'name' ? 'Long (LLC' : 'Corrected Name' });
    assert.equal(res.statusCode, fault === 'name' ? 422 : 409);
    assert.deepEqual([writes.length, opened.length, s.rows.length], [0, 0, 0]);
  }
});

test('a concurrent Start or Stop during final approval prevents correction and Form 1 issuance', async () => {
  for (const issuing of [false, true]) {
    const { s, submit, start, writes, opened } = await leadFixture();
    const request = issuing ? await start() : undefined;
    const prior = await s.visit('/prepare');
    let authorization = 0;
    s.onClaim = () => {
      s.onAuthorization = async () => {
        if (++authorization !== 3) return;
        const result = issuing ? await s.visit('/stop', { proof: prior.token })
          : await s.visit('/start', { ...sample, proof: prior.token });
        assert.equal(result.statusCode, 303);
      };
    };
    const result = issuing ? await s.visit('/lead-continue', { proof: nextProof(request) })
      : await submit({ hours: 'Daily' });
    assert.equal(authorization, 3);
    assert.equal(result.statusCode, 409);
    assert.deepEqual([writes.length, opened.length], [0, 0]);
  }
});

test('empty and absent field values cannot substitute for an independently verified preimage', async () => {
  const { s, row, writes, submit } = await leadFixture();
  s.conflict = { ...row, fields: { ...row.fields, Normal_Business_Hours: '' } };
  assert.equal((await submit({ hours: 'Daily' })).statusCode, 409);
  assert.equal(writes.length, 0);
});

test('duplicate corrections, uncertain replies and unexpected related field changes never retry', async () => {
  for (const fault of ['lostUpdate', 'changed', 'ok']) {
    const { s, view, restart, writes } = await leadFixture();
    const { token: proof } = await s.visit('/lead-review');
    const save = () => s.visit('/lead-review', { ...view, proof, hours: sample.hours });
    s[fault] = true;
    const pair = await Promise.all([save(), save()]);
    assert.equal(pair.filter(r => r.statusCode === 303).length, fault === 'ok' ? 1 : 0);
    restart();
    assert.equal((await save()).statusCode, 409);
    const restored = await s.visit('/lead-review');
    assert.equal(restored.statusCode, fault === 'ok' ? 303 : 409);
    if (fault === 'ok') assert.equal(restored.headers.Location, pair.find(r => r.statusCode === 303).headers.Location);
    assert.equal(writes.length, 1);
    assert.doesNotMatch(JSON.stringify(pair), /private diagnostic/);
  }
});

test('reopening confirmed details after a lost browser reply neither repeats the update nor starts a second visit', async () => {
  for (const changed of [false, true]) {
    const { s, view, row, restart, writes, claims, opened } = await leadFixture();
    const edits = changed ? { ...view, companyName: 'North (Service), LLC', hours: '24/7', primaryServiceArea: '00010 00011' } : view;
    const proof = (await s.visit('/lead-review')).token;
    const saved = await s.visit('/lead-review', { ...edits, proof });
    const path = saved.headers.Location;
    assert.equal(saved.statusCode, 303);
    assert.equal(saved.body, '');
    assert.equal(row.fields.Company, edits.companyName);
    assert.equal(row.fields.Normal_Business_Hours, edits.hours || null);
    assert.equal(row.fields.Primary_Service_Area, edits.primaryServiceArea);
    restart();
    const back = await s.visit('/lead-review');
    assert.equal(back.headers.Location, path);
    assert.equal(claims.size, 2);
    assert.equal((await s.visit(path, { proof })).statusCode, 404);
    assert.equal((await s.visit(path, undefined, { cookie: '' })).statusCode, 409);
    assert.equal((await setup().visit(path)).statusCode, 404);
    const ready = await s.visit(path);
    assert.equal(ready.statusCode, 200);
    assert.ok(ready.body.includes('data-return-to="' + path + '"'));
    assert.ok(!path.includes(ready.token.slice(78)));
    assert.doesNotMatch(ready.body, /<nav|href="[^"]*\/prepare"/);
    const companyName = changed ? 'North Service LLC' : view.companyName;
    assert.ok(ready.body.includes('value="' + companyName + '" readonly'));
    if (changed) assert.match(ready.body, /24 hours a day, 7 days a week[\s\S]*00010, 00011/);
    const start = () => s.visit('/start', { ...sample, companyName, proof: ready.token });
    const results = await Promise.all([start(), start()]);
    assert.deepEqual(results.map(r => r.statusCode).sort(), [303, 409]);
    assert.equal((await s.visit(path)).statusCode, 409);
    assert.equal((await s.visit('/lead-review')).statusCode, 409);
    assert.deepEqual([writes.length, s.rows.length, opened.length], [Number(changed), 1, 0]);
  }
});

test('a missing or mismatched confirmation cannot restore a different setup or spend an old Start', async () => {
  for (const fault of ['review', 'confirmed', 'owner', 'content', 'expiry', 'window', 'revoked', 'drift', 'audit', 'launch', 'visit']) {
    const { s, row, claims, service, submit, restart, writes } = await leadFixture();
    const ready = await submit();
    const path = (await s.visit('/lead-review')).headers.Location;
    const [attempt, confirmed] = [...claims.values()];
    if (fault === 'review') claims.delete(attempt.key);
    if (fault === 'confirmed') claims.delete(confirmed.key);
    if (fault === 'owner') claims.set(attempt.key, { ...attempt, owner: confirmed.owner });
    if (fault === 'content') claims.set(confirmed.key, { ...confirmed, content: attempt.content });
    if (fault === 'expiry') s.time = service.launch.expiresAt;
    if (fault === 'window') service.launch.expiresAt++;
    if (fault === 'revoked') s.revoked = true;
    if (fault === 'drift') row.fields.Primary_Service_Area = '00011';
    if (fault === 'audit') s.conflict = { ...row, eligible: false };
    if (fault === 'visit') {
      s.outcome = 'unknown';
      s.afterInsert = () => { s.rows.length = 0; };
      assert.notEqual((await s.visit('/start', { ...sample, companyName: row.fields.Company, proof: ready.token })).statusCode, 303);
    }
    if (fault === 'launch') {
      service.launch.launchKey = 'c'.repeat(64);
      service.launch.leadId = row.target.leadId = '2020202020';
      row.fields.Company = 'Other Lead';
      restart();
      assert.equal((await submit({ companyName: row.fields.Company })).statusCode, 200);
    }
    restart();
    const restored = await s.visit(path);
    assert.equal(restored.statusCode, 409, fault);
    assert.doesNotMatch(restored.body, /Other Lead|Sample North|name="proof"/);
    assert.equal((await s.visit('/start', { ...sample, companyName: row.fields.Company, proof: ready.token })).statusCode, 409);
    assert.deepEqual([writes.length, s.rows.length], [0, 0]);
  }
});

test('demo-only service labels cannot replace actual CRM picklist values', async () => {
  const { submit, writes, claims } = await leadFixture();
  assert.equal((await submit({ services: 'Drains' })).statusCode, 409);
  assert.equal(writes.length, 0);
  assert.equal(claims.size, 0);
});

test('no-change saves skip CRM and demo details never select another Lead', async () => {
  const { s, submit, writes, view } = await leadFixture();
  const ready = await submit();
  assert.equal(ready.statusCode, 200);
  assert.equal((await s.visit('/start', { ...sample, proof: ready.token })).statusCode, 409);
  assert.equal((await s.visit('/start', { ...sample, proof: ready.token, companyName: view.companyName })).statusCode, 303);
  assert.equal(writes.length, 0);
});

test('an active demonstration cannot transfer the Form 1 action to a changed grant or incomplete history', async () => {
  for (const fault of ['window', 'choices', 'attempt', 'confirmation', 'owner']) {
    const { s, service, claims, start, opened, restart } = await leadFixture();
    const proof = nextProof(await start());
    assert.ok(proof);
    const [attempt, confirmation, visit] = [...claims.values()];
    if (fault === 'window') service.launch.expiresAt++;
    if (fault === 'choices') service.launch.serviceChoices.pop();
    if (fault === 'attempt') claims.delete(attempt.key);
    if (fault === 'confirmation') claims.delete(confirmation.key);
    if (fault === 'owner') claims.set(visit.key, { ...visit, owner: attempt.owner });
    restart();
    assert.equal(nextProof(await s.visit('/request')), undefined);
    assert.equal((await s.visit('/lead-continue', { proof })).statusCode, 409);
    assert.equal(opened.length, 0);
  }
});

test('continuation holds on a changed Lead, withdrawal, closed visit, misplaced URL or an uncertain issue', async () => {
  for (const fault of ['changed', 'closed', 'revoked', 'wrongUrl', 'lostIssue', 'expired']) {
    const { s, start, row, opened, writes, restart } = await leadFixture();
    const proof = nextProof(await start());
    assert.ok(proof);
    if (fault === 'changed') row.fields.Company = 'Moved';
    if (fault === 'closed') await s.visit('/stop', { proof: (await s.visit('/prepare')).token });
    if (fault === 'revoked') s.revoked = true;
    if (fault === 'wrongUrl') s.wrongUrl = 'https://example.invalid/';
    if (fault === 'lostIssue') s.lostIssue = true;
    if (fault === 'expired') s.time += 900000;
    for (let i = 0; i < 2; i++) {
      restart();
      const result = await s.visit('/lead-continue', { proof });
      assert.equal(result.statusCode >= 400, true);
      assert.ok(!result.headers.Location);
      assert.doesNotMatch(result.body, /journeyToken|diagnostic/);
    }
    assert.equal(writes.length, 0);
    assert.equal(opened.length, ['lostIssue', 'wrongUrl'].includes(fault) ? 1 : 0);
  }
});

test('durable Lead actions survive a lost insert and a fresh operator worker at every step', async () => {
  const { s, service, row, submit, writes, opened, target } = await leadFixture();
  const { createLeadVisit } = require('./lead-visit');
  const projectId = service.launch.projectId;
  const app = () => ({
    config: Object.freeze({ projectId, environment: 'Development' }),
    credential: { strictScope: true, getCurrentUser: () => 'admin' },
    zcql: () => ({ executeZCQLQuery(sql) {
      const match = /WHERE OPERATION_KEY = '([a-f0-9]{64})' OR REVISION_KEY = '([a-f0-9]{64})' LIMIT 2$/.exec(sql);
      assert.ok(match);
      return s.rows.filter(r => r.OPERATION_KEY === match[1] || r.REVISION_KEY === match[2])
        .map(r => ({ DemoOperatorEventsV1: structuredClone(r) }));
    } }),
  });
  const store = { enabled: true, env: s.env, projectId, keySecret: 'a'.repeat(64), timeoutMs: 1500 };
  const transport = { ready: () => true, async insert(_, item) {
    if (s.rows.some(r => r.OPERATION_KEY === item.OPERATION_KEY || r.REVISION_KEY === item.REVISION_KEY)) {
      return 'duplicate';
    }
    s.rows.push({ ...item, ROWID: String(s.rows.length + 1) });
    throw Error('lost response');
  } };
  const { reserve, receipt, ...settings } = service;
  const restart = change => {
    const claims = { ...store, writer: app(), auditor: app(), ...change };
    s.leadVisit = createLeadVisit({ ...settings, claims }, transport);
  };
  assert.throws(() => restart({ projectId: '102' }));
  assert.throws(() => restart({ keySecret: settings.keySecret }));
  assert.throws(() => restart({ enabled: false }));
  assert.throws(() => createLeadVisit({ ...service, claims: { ...store, writer: app(), auditor: app() } }, transport));
  restart();
  const ready = await submit({ hours: sample.hours });
  assert.equal(ready.statusCode, 200);
  restart();
  const restored = await s.visit('/lead-review');
  assert.equal(restored.statusCode, 303);
  assert.equal((await s.visit(restored.headers.Location)).token, ready.token);
  const start = { ...sample, proof: ready.token, companyName: row.fields.Company };
  assert.equal((await s.visit('/start', start)).statusCode, 303);
  restart();
  const proof = nextProof(await s.visit('/request'));
  assert.ok(proof);
  assert.equal((await s.visit('/lead-continue', { proof })).statusCode, 200);
  restart();
  assert.equal((await s.visit('/lead-continue', { proof })).statusCode, 409);
  assert.equal(nextProof(await s.visit('/request')), undefined);
  assert.deepEqual([writes.length, opened.length, s.writes], [1, 1, 1]);
  const claims = s.rows.filter(r => r.EVENT_KIND === 'lead_claim');
  assert.equal(claims.length, 4);
  for (const forbidden of [target.leadId, row.fields.Company, sample.hours, 'journeyToken', service.accessPage]) {
    assert.ok(!JSON.stringify(claims).includes(forbidden));
  }
});

test('replacing the reviewer seal after an uncertain CRM update cannot reopen the same launch', async () => {
  const { s, service, submit, restart, writes } = await leadFixture();
  s.lostUpdate = true;
  assert.equal((await submit({ hours: sample.hours })).statusCode, 409);
  service.keySecret = 'd'.repeat(64);
  restart();
  assert.equal((await s.visit('/lead-review')).statusCode, 409);
  assert.equal(writes.length, 1);
});

for (const fault of ['withdrawal', 'changed claim']) {
  test(`Form 1 ${fault} during issuance suppresses the URL and leaves the original action spent`, async () => {
    const { s, service, restart, start, opened, claims } = await leadFixture();
    const proof = nextProof(await start());
    const issue = service.issueOrResume;
    service.issueOrResume = async (...params) => {
      const result = await issue(...params);
      if (fault === 'withdrawal') s.revoked = true;
      else {
        const form = [...claims.values()].at(-1);
        claims.set(form.key, { ...form, content: 'f'.repeat(64) });
      }
      return result;
    };
    restart();
    const response = await s.visit('/lead-continue', { proof });
    assert.equal(response.statusCode, 409);
    assert.equal(response.headers.Location, undefined);
    assert.doesNotMatch(response.body, /journeyToken|href=/);
    s.revoked = false;
    restart();
    assert.equal((await s.visit('/lead-continue', { proof })).statusCode, 409);
    assert.equal(opened.length, 1);
  });
}

async function cleanLink(s) {
  const { body } = await s.visit('/request');
  const link = /href="(\/server\/demo_operator\/display\/[a-f0-9]{64})"/.exec(body);
  assert.ok(link);
  return link[1];
}

test('an authenticated revision clears only its predecessor, never a later visit or an unrelated display', async () => {
  const s = setup();
  const watch = page => /data-watch="([a-f0-9]{64})"/.exec(page.body)?.[1];
  const clear = page => /data-clear="([a-f0-9]{64})"/.exec(page.body)?.[1];
  const prepare = await s.visit('/prepare');
  assert.ok(watch(prepare));
  assert.equal(clear(prepare), undefined);
  await s.visit('/start', { ...sample, proof: prepare.token });
  const request = await s.visit('/request');
  const previous = await cleanLink(s);
  const display = await s.visit(previous);
  assert.equal(clear(request), watch(prepare));
  assert.ok(watch(request));
  assert.equal(watch(display), watch(request));
  assert.equal(clear(display), undefined);
  const ops = await s.visit('/operations');
  assert.equal(watch(ops), watch(request));
  assert.equal((await s.visit('/stop', { proof: watch(ops) })).statusCode, 409);
  assert.equal((await s.visit('/stop', { proof: ops.token })).statusCode, 303);
  // Lose the redirect and recover through a fresh authenticated read, without posting Stop again.
  for (const path of ['/operations', '/request']) {
    const recovered = await s.visit(path);
    assert.equal(recovered.statusCode, 200);
    assert.match(recovered.body, /No active visit/);
    assert.equal(clear(recovered), watch(display));
    assert.match(recovered.body, /<script\b/i);
    assert.equal(s.writes, 2);
  }
  assert.equal(clear(await s.visit(previous)), undefined);
  const stopped = await s.visit('/prepare');
  assert.equal(clear(stopped), watch(display));
  assert.notEqual(watch(stopped), watch(display));
  await s.visit('/start', { ...sample, proof: stopped.token });
  const next = await s.visit('/request');
  assert.equal(clear(next), watch(stopped));
  assert.notEqual(watch(next), clear(stopped));
  const stale = await s.visit(previous);
  assert.equal(watch(stale), undefined);
  assert.equal(clear(stale), undefined);
  for (const row of s.rows) {
    for (const page of [request, display, stopped, next]) {
      assert.ok(!page.body.includes(row.OPERATION_KEY) && !page.body.includes(row.REVISION_KEY));
    }
  }
  assert.equal(s.writes, 3);
});

test('Prepare timing belongs to the submitted tab and survives lost Start readback without entering the profile', async () => {
  const s = setup();
  const first = await s.visit('/prepare');
  s.time += 1200;
  const second = await s.visit('/prepare');
  const spliced = first.token.slice(0, 14) + second.token.slice(14);
  assert.equal((await s.visit('/start', { ...sample, proof: spliced })).statusCode, 409);
  s.time += 35678;
  s.lost = true;
  assert.equal((await s.visit('/start', { ...sample, proof: first.token })).statusCode, 303);
  const record = JSON.parse(s.rows[0].CONTENT);
  assert.equal(record.setupMs, 36878);
  assert.equal(record.visit.setupMs, undefined);
  s.time += 800;
  const ops = await s.visit('/operations');
  assert.match(ops.body, /Prepare to Start · server<\/dt><dd>36\.878 s/);
  for (const url of ['/request', '/prepare', '/sample', '/proof', await cleanLink(s)]) {
    assert.doesNotMatch((await s.visit(url)).body, /Prepare to Start|36\.878 s/);
  }
  assert.equal((await s.visit('/stop', { proof: ops.token })).statusCode, 303);
  assert.doesNotMatch((await s.visit('/operations')).body, /36\.878 s/);
  assert.equal(s.writes, 2);
});

test('native visit transitions survive restart, reject old controls and isolate two companies', async () => {
  const s = setup();
  const form = await s.visit('/server/demo_operator/prepare');
  assert.doesNotMatch(form.body, /Visit stopped|previous visit expired|Storage proof/);
  assert.match(form.headers['Set-Cookie'], /Secure; HttpOnly; SameSite=Strict/);
  assert.match(form.headers['Cache-Control'], /no-store/);
  assert.equal(form.headers['Referrer-Policy'], 'same-origin');
  const a = { ...sample, companyName: 'Seabird Plumbing', proof: form.token };
  const start = await s.visit('/server/demo_operator/start', a);
  assert.equal(start.statusCode, 303);
  assert.match(start.headers.Location, /^\/server\/demo_operator\/request\/[a-f0-9]{64}$/);
  assert.equal((await s.visit('/start', a)).statusCode, 409);
  const first = await cleanLink(s);
  assert.match((await s.visit(first)).body, /Seabird Plumbing/);
  const ops = await s.visit('/operations');
  assert.match(ops.body, /href="\/server\/demo_operator\/proof\/[a-f0-9]{64}">Storage proof<\/a>Historical test only/);
  assert.match(ops.body, /Seabird/);
  assert.equal((await s.visit('/stop', { proof: ops.token })).statusCode, 303);
  assert.match((await s.visit(first)).body, /No active visit/);
  const next = await s.visit('/prepare');
  assert.match(next.body, /Visit stopped\. No visit is active\./);
  assert.doesNotMatch(next.body, /previous visit expired|Storage proof/);
  assert.doesNotMatch(next.body, /Seabird/);
  assert.equal((await s.visit('/start', { ...sample, companyName: 'Beacon Garage', preset: 'garage',
    services: 'Garage doors, Springs', proof: next.token })).statusCode, 303);
  assert.equal((await s.visit('/stop', { proof: ops.token })).statusCode, 409);
  const second = await cleanLink(s);
  assert.notEqual(first, second);
  for (const stale of [first, '/display']) {
    const closed = await s.visit(stale);
    assert.match(closed.body, /No active visit/);
    assert.doesNotMatch(closed.body, /Seabird|Beacon Garage|<form|<nav|href=|data-lifetime/);
  }
  const display = await s.visit(second);
  assert.doesNotMatch(display.body, /Visit stopped|previous visit expired|Storage proof/);
  assert.match(display.body, /Beacon Garage/);
  assert.doesNotMatch(display.body, /Seabird|Fictional slow drain|<form/);
  s.time += 900000;
  assert.doesNotMatch((await s.visit(second)).body, /Seabird|Beacon Garage/);
  const expired = await s.visit('/prepare');
  assert.match(expired.body, /The previous visit expired\. No visit is active\./);
  assert.doesNotMatch(expired.body, /Visit stopped|Seabird|Beacon Garage/);
  assert.equal(s.writes, 3);
});

test('Clean display read failures return the tablet to the operator without controls or business details', async () => {
  const s = setup();
  await s.visit('/start', { ...sample, proof: (await s.visit('/prepare')).token });
  s.rows[0].CONTENT += ' ';
  for (const path of ['/display', '/server/demo_operator/display/' + 'a'.repeat(64)]) {
    const result = await s.visit(path);
    assert.equal(result.statusCode, 503);
    assert.match(result.body, /return the iPad to the operator/);
    assert.doesNotMatch(result.body, /Harbor|<form|<nav|<script|<a |href=|Operations|bookmark/);
    assert.equal(result.headers.Location, undefined);
  }
  assert.equal(s.writes, 1);
});

test('delayed Start and Stop redirects never show a replacement business', async () => {
  const s = setup();
  const first = await s.visit('/start', { ...sample, proof: (await s.visit('/prepare')).token });
  const start = first.headers.Location;
  assert.match((await s.visit(start)).body, /Harbor Plumbing/);
  const stop = (await s.visit('/stop', { proof: (await s.visit('/prepare')).token })).headers.Location;
  const closed = await s.visit(stop);
  assert.match(closed.body, /Visit stopped/);
  const second = await s.visit('/start', { ...sample, companyName: 'Beacon Plumbing', proof: closed.token });
  assert.match((await s.visit(second.headers.Location)).body, /Beacon Plumbing/);
  for (const path of [start, stop]) {
    const stale = await s.visit(path);
    assert.equal(stale.statusCode, 409);
    assert.match(stale.body, /Visit changed[\s\S]*Do not repeat[\s\S]*bookmark[\s\S]*Operations/);
    assert.match(stale.body, /name="viewport"/);
    assert.doesNotMatch(stale.body, /Harbor|Beacon|<form|<nav|href=/);
    assert.equal(stale.headers.Location, undefined);
  }
  assert.equal(s.writes, 3);
});

test('return paths are read-only and bound to the browser, operator, destination and active lifetime', async () => {
  const s = setup();
  const start = await s.visit('/start', { ...sample, proof: (await s.visit('/prepare')).token });
  const path = start.headers.Location;
  const tag = path.split('/').at(-1);
  assert.ok(!path.includes(s.rows[0].REVISION_KEY) && !path.includes(s.cookie.split('=')[1]));
  assert.equal((await s.visit('/stop', { proof: tag })).statusCode, 409);
  assert.equal((await s.visit(path, { proof: tag })).statusCode, 404);
  assert.equal((await s.visit(path + '?visit=latest')).statusCode, 404);
  assert.equal((await s.visit(path.replace('/request/', '/operations/'))).statusCode, 409);
  assert.doesNotMatch((await s.visit(path.replace('/request/', '/display/'))).body, /Harbor/);
  for (const cookie of ['', '__Host-sylvara-visit=' + 'b'.repeat(64), s.cookie + '; ' + s.cookie]) {
    assert.equal((await s.visit(path, null, { cookie })).statusCode, 409);
  }
  s.user.user_id = '20';
  assert.equal((await s.visit(path)).statusCode, 409);
  s.user.user_id = '10';
  assert.match((await s.visit(path.replace('/server/demo_operator', ''))).body, /Harbor/);
  s.time += 900000;
  assert.equal((await s.visit(path)).statusCode, 409);
  assert.equal(s.writes, 1);
});

test('a display reference grants no login or form access and cannot move between browsers or operators', async () => {
  const s = setup();
  await s.visit('/start', { ...sample, proof: (await s.visit('/')).token });
  const path = await cleanLink(s);
  const tag = path.split('/').at(-1);
  assert.ok(!path.includes(s.rows[0].REVISION_KEY) && !path.includes(s.cookie.split('=')[1]));
  assert.equal((await s.visit('/stop', { proof: tag })).statusCode, 409);
  assert.equal((await s.visit(path, { proof: tag })).statusCode, 404);
  assert.equal((await s.visit(path + '?show=latest')).statusCode, 404);
  const cookie = s.cookie;
  for (const header of ['', '__Host-sylvara-visit=' + 'a'.repeat(64), cookie + '; ' + cookie]) {
    const closed = await s.visit(path, null, { cookie: header });
    assert.match(closed.body, /No active visit/);
    assert.doesNotMatch(closed.body, /Harbor Plumbing/);
  }
  s.cookie = cookie;
  s.user.user_id = '20';
  assert.match((await s.visit(path)).body, /No active visit/);
  s.user = null;
  assert.equal((await s.visit(path)).statusCode, 403);
  assert.equal(s.writes, 1);
});

test('standalone visit preserves the words of a legal name and uses the same validated hours and coverage as Lead setup', async () => {
  const s = setup();
  const proof = (await s.visit('/prepare')).token;
  const started = await s.visit('/start', { ...sample, proof, companyName: 'Harbor (Plumbing), LLC',
    hours: '24/7', serviceArea: '00010 00011;00012' });
  assert.equal(started.statusCode, 303);
  const { visit } = JSON.parse(s.rows[0].CONTENT);
  assert.equal(visit.companyName, 'Harbor Plumbing LLC');
  assert.equal(visit.hours, '24 hours a day, 7 days a week');
  assert.deepEqual(visit.serviceArea, ['00010', '00011', '00012']);
  assert.match((await s.visit('/prepare')).body, /Harbor Plumbing LLC/);
});

test('malformed, foreign, stale and double-submitted forms cannot mutate setup', async () => {
  const s = setup();
  const good = { ...sample, proof: (await s.visit('/')).token };
  for (const patch of [{ recipient: 'elsewhere' }, { companyName: '<div>' }, { hours: 'x\n' },
    { companyName: 'Harbor Plumbing,, LLC' }, { companyName: 'Harbor Plumbing ' }, { hours: 'Daily 8-5 (CT)' },
    { hours: 'Mon/Wed' }, { hours: 'Daily ' },
    { serviceArea: '00010, 00010' }, { services: 'Unknown' }, { preset: 'dispatch' }]) {
    assert.equal((await s.visit('/start', { ...good, ...patch })).statusCode, 400);
  }
  assert.equal((await s.visit('/start', new URLSearchParams(good) + '&proof=again')).statusCode, 400);
  assert.equal((await s.visit('/start', 'x'.repeat(4097))).statusCode, 413);
  assert.equal((await s.visit('/start', good, { origin: 'https://other.invalid' })).statusCode, 403);
  assert.equal((await s.visit('/start', good, { cookie: '' })).statusCode, 409);
  assert.equal((await s.visit('/request?business=recent')).statusCode, 404);
  assert.equal(s.writes, 0);
  const both = await Promise.all([s.visit('/start', good), s.visit('/start', good)]);
  assert.equal(both.filter(r => r.statusCode === 303).length, 1);
  assert.equal(s.rows.length, 1);
});

test('Start requires the scenario service and accepts only services of that trade', async () => {
  for (const [preset, required, additional, foreign] of [
    ['drain', 'Drains', 'Fixtures', 'Cooling'],
    ['heater', 'Water heaters', 'Fixtures', 'Springs'],
    ['cooling', 'Cooling', 'Heating', 'Drains'],
    ['garage', 'Garage doors', 'Springs', 'Heating'],
  ]) {
    const s = setup();
    const visit = { ...sample, preset, proof: (await s.visit('/prepare')).token };
    for (const services of [additional, required + ', ' + foreign]) {
      assert.equal((await s.visit('/start', { ...visit, services })).statusCode, 400);
    }
    assert.equal(s.writes, 0);
    assert.equal((await s.visit('/start', { ...visit, services: additional + ', ' + required })).statusCode, 303);
    assert.equal(s.writes, 1);
  }
});

test('the real Prepare defaults and reordered services bind to the approved call without weakening the visit seal', async () => {
  const { company, NOW, keySecret } = require('./demo-fixture');
  const { linkFor } = require('./tablet-binding');
  const { preparePlan } = require('./evidence');
  const plan = preparePlan(company('a'), keySecret);
  for (const reversed of [false, true]) {
    const s = setup();
    s.time = NOW - 1;
    const { body, token } = await s.visit('/prepare');
    const fields = Object.fromEntries(Object.keys(sample).map(name =>
      [name, body.match(new RegExp('name="' + name + '"[^>]*?value="([^"]+)"'))[1]]));
    assert.deepEqual(fields, sample);
    if (reversed) {
      fields.services = 'Fixtures, Drains';
      fields.serviceArea = '00011, 00010';
    }
    assert.equal((await s.visit('/start', { ...fields, proof: token })).statusCode, 303);
    const { visit, operator } = JSON.parse(s.rows[0].CONTENT);
    const scope = { projectId: s.config.projectId, operator, revision: s.rows[0].REVISION_KEY, visit };
    const bind = changes => linkFor({ ...scope, visit: { ...visit, ...changes } }, plan, keySecret);
    const link = bind({});
    assert.equal(JSON.parse(link.CONTENT).visitKey, plan.route.visitKey);
    assert.notEqual(bind({ services: [...visit.services].reverse() }).CONTENT, link.CONTENT);
    for (const fault of [{ preset: 'garage' }, { services: ['Drains'] }, { services: ['Drains', 'Drains'] },
      { serviceArea: ['00010', '00010'] }, { serviceArea: ['00010', '00012'] }, { hours: 'Other' }]) {
      assert.throws(() => bind(fault));
    }
  }
});

function revise(row, change) {
  const content = JSON.parse(row.CONTENT);
  change(content);
  row.CONTENT = JSON.stringify(content);
  row.REVISION_KEY = createHash('sha256').update(JSON.stringify(['visit', row.OPERATION_KEY, row.CONTENT])).digest('hex');
}

// The signed display path and page controls can contain the same four
// digits as the callback. Ignore only their exact opaque values when
// looking for those digits. Check all other leaks against the raw page.
function assertNoRequest(html, otherLeaks) {
  assert.doesNotMatch(html, otherLeaks);
  const content = html
    .replace(/( href="\/server\/demo_operator\/(?:display|manage|request|operations|proof)\/)[a-f0-9]{64}"/g, '$1"')
    .replace(/( data-(?:manage|return-to)="\/server\/demo_operator\/manage\/)[a-f0-9]{64}"/g, '$1"')
    .replace(/( data-(?:watch|clear)="|<input type="hidden" name="proof" value=")[a-f0-9]{64}"/g, '$1"');
  assert.doesNotMatch(content, /0109/);
}

test('callback privacy checks distinguish opaque controls from leaked digits', () => {
  const ref = 'a'.repeat(60) + '0109';
  const control = '<a href="/server/demo_operator/display/' + ref + '">Clean display</a>';
  const other = /Slow drain|check-office/;
  assertNoRequest(control + '<body data-watch="' + ref + '" data-clear="' + ref + '">'
    + '<input type="hidden" name="proof" value="' + ref + '">', other);
  for (const page of ['manage', 'request', 'operations', 'proof']) {
    assertNoRequest('<a href="/server/demo_operator/' + page + '/' + ref + '">', other);
  }
  const manage = '/server/demo_operator/manage/' + ref;
  assertNoRequest('<body data-manage="' + manage + '" data-return-to="' + manage + '">', other);
  for (const leak of ['0109', '+12025550109', 'Slow drain', 'check-office',
    '<span title="' + ref + '">', '<span data-href="/server/demo_operator/display/' + ref + '">',
    '<a href="/server/demo_operator/display/0109">', '<a href="/server/demo_operator/unknown/' + ref + '">',
    '<body data-manage="/server/demo_operator/manage/0109">']) {
    assert.throws(() => assertNoRequest(control + leak, other), { code: 'ERR_ASSERTION' });
  }
  assert.throws(() => assertNoRequest(control, /href=/), { code: 'ERR_ASSERTION' });
});

async function officeVisit() {
  const { company, NOW, keySecret, finalNumber } = require('./demo-fixture');
  const { linkFor } = require('./tablet-binding');
  const { preparePlan } = require('./evidence');
  const s = setup();
  s.time = NOW - 1;
  await s.visit('/start', { ...sample, proof: (await s.visit('/prepare')).token });
  const { visit, operator } = JSON.parse(s.rows[0].CONTENT);
  s.scope = { projectId: s.config.projectId, operator, revision: s.rows[0].REVISION_KEY, visit };
  const plan = preparePlan(company('a'), keySecret);
  const link = linkFor(s.scope, plan, keySecret);
  s.rows.unshift({ ...link, ROWID: '10' });
  s.link = JSON.parse(link.CONTENT);
  s.time = NOW + 30000;
  s.waiting = { revision: s.scope.revision, linkedUntil: plan.route.expiresAt, request: null };
  s.result = { ...s.waiting, request: { issue: 'Slow drain', callbackNumber: finalNumber,
    callbackConfirmed: true, confirmedAt: NOW + 10000, action: 'internal_review', fit: 'in_area', urgency: 'routine' },
    delivery: { status: 'accepted', providerAcceptedAt: NOW + 15000, receivedAt: NOW + 20000 } };
  s.readResult = () => structuredClone(s.result);
  s.calls = [];
  s.reconcileOffice = (...args) => { s.calls.push(args); return true; };
  s.operations = async () => {
    const page = await s.visit('/operations');
    const proof = /action="\/server\/demo_operator\/check-office">\s*<input type="hidden" name="proof" value="([a-f0-9]{64})"/.exec(page.body);
    assert.ok(proof);
    return { page, proof: proof[1] };
  };
  return s;
}

function checkPath(page, label) {
  assert.equal(page.statusCode, 200);
  const match = /href="(\/server\/demo_operator\/check-request\/[a-f0-9]{64})">([^<]+)<\/a>/.exec(page.body);
  assert.ok(match);
  assert.equal(match[2], label);
  return match[1];
}

function requestControls(page, linked) {
  assert.equal(page.statusCode, 200);
  const path = /data-manage="(\/server\/demo_operator\/manage\/[a-f0-9]{64})"/.exec(page.body)?.[1];
  const proof = /action="\/server\/demo_operator\/stop"><input type="hidden" name="proof" value="([a-f0-9]{64})"/.exec(page.body)?.[1];
  assert.ok(path && proof && page.body.includes('href="' + path + '">Manage visit</a>'));
  assert.match(page.body, linked ? /Link expires / : /Visit ends /);
  return { path, proof };
}

test('Request can confirm Stop but its old tab cannot manage, view or stop a replacement visit', async () => {
  for (const linked of [false, true]) {
    const s = linked ? await officeVisit() : setup();
    if (!linked) await s.visit('/start', { ...sample, proof: (await s.visit('/prepare')).token });
    const { path, proof } = requestControls(await s.visit('/request'), linked);
    const clean = await cleanLink(s);
    assert.doesNotMatch((await s.visit(clean)).body, /data-manage|\/manage\/|Visit ends|Link expires|Stop visit|<form/);
    assert.equal((await s.visit(path)).token, proof);
    assert.equal((await s.visit(path, { proof })).statusCode, 404);
    assert.equal((await s.visit(path.replace('/manage/', '/prepare/'))).statusCode, 409);
    assert.equal((await s.visit(path, undefined, { cookie: '' })).statusCode, 409);
    assert.equal((await s.visit('/stop', { proof: path.split('/').at(-1) })).statusCode, 409);
    const stopped = await s.visit('/stop', { proof });
    assert.equal(stopped.statusCode, 303);
    const closed = await s.visit(stopped.headers.Location);
    assert.match(closed.body, /Visit stopped\. No visit is active\./);
    assert.equal((await s.visit(path)).statusCode, 409);
    const next = await s.visit('/start', { ...sample, companyName: 'Beacon Plumbing', proof: closed.token });
    assert.equal(next.statusCode, 303);
    for (const stale of [await s.visit(path), await s.visit('/stop', { proof })]) {
      assert.equal(stale.statusCode, 409);
      assert.doesNotMatch(stale.body, /Beacon|Harbor|<form/);
    }
    assert.doesNotMatch((await s.visit(clean)).body, /Beacon|Harbor|<form/);
    assert.match((await s.visit(next.headers.Location)).body, /Beacon Plumbing/);
    assert.equal(s.writes, 3);
  }
});

test('active navigation stays on the original visit even when a tab misses Stop and the next Start', async () => {
  for (const linked of [false, true]) {
    const s = linked ? await officeVisit() : setup();
    if (!linked) await s.visit('/start', { ...sample, proof: (await s.visit('/prepare')).token });
    const first = await s.visit('/request');
    const { path, proof } = requestControls(first, linked);
    const controls = page => Object.fromEntries([...page.body.matchAll(/<a [^>]*href="([^"]+)"[^>]*>([^<]+)<\/a>/g)]
      .map(([, href, label]) => [label, href]));
    const menu = controls(first);
    const setupPage = await s.visit(path);
    const ops = await s.visit(menu.Operations);
    const storage = await s.visit(controls(ops)['Storage proof']);
    assert.match(storage.body, /Fictional slow drain/);
    assert.doesNotMatch(storage.body, /Harbor|Confirmed callback|<form/);
    const original = [first, setupPage, ops, storage];
    for (const page of original) {
      const links = controls(page);
      assert.equal(links.Visit, path);
      assert.equal(links.Request, menu.Request);
      assert.equal(links.Operations, menu.Operations);
      assert.equal(links['Sample report'], '/server/demo_operator/sample');
      if (page === setupPage || page === ops) assert.equal(links['View request'], menu.Request);
      if (page !== storage) assert.ok(page.body.includes('data-return-to="' + path + '"'));
    }
    const routes = [menu.Visit, menu.Request, menu.Operations, controls(ops)['Storage proof']];
    for (const url of routes) {
      assert.equal((await s.visit(url)).statusCode, 200);
      assert.equal((await s.visit(url, undefined, { cookie: '' })).statusCode, 409);
    }
    assert.equal((await s.visit(menu.Request.replace('/request/', '/operations/'))).statusCode, 409);
    const stopped = await s.visit('/stop', { proof });
    const idle = await s.visit(stopped.headers.Location);
    assert.equal(controls(idle).Operations, '/server/demo_operator/operations');
    const next = await s.visit('/start', { ...sample, companyName: 'Beacon Plumbing', proof: idle.token });
    assert.equal(next.statusCode, 303);
    for (const url of routes) {
      const stale = await s.visit(url);
      assert.equal(stale.statusCode, 409);
      assert.doesNotMatch(stale.body, /Beacon|Harbor|<form|<nav|href=/);
    }
    const example = await s.visit(menu['Sample report']);
    assert.match(example.body, /Sample Seven-Day Report/);
    assert.doesNotMatch(example.body, /Beacon|Harbor|<nav|href=/);
    const current = controls(await s.visit('/prepare'));
    assert.equal(current.Request, next.headers.Location);
    assert.match((await s.visit(current.Request)).body, /Beacon Plumbing/);
    assert.match((await s.visit(current.Operations)).body, /Beacon Plumbing/);
    assert.equal(s.writes, 3);
    if (linked) assert.deepEqual(s.calls, []);
  }
});

test('a waiting Request can reach Prepare after its telephone deadline without opening any result', async () => {
  const s = await officeVisit();
  s.readResult = () => s.waiting;
  const { path, proof } = requestControls(await s.visit('/request'), true);
  let reads = 0;
  s.readResult = () => { reads++; };
  s.time = s.waiting.linkedUntil;
  const active = await s.visit(path);
  assert.equal(active.token, proof);
  assert.match(active.body, /Stop visit/);
  s.time = s.scope.visit.expiresAt;
  const expired = await s.visit(path);
  assert.match(expired.body, /The previous visit expired\. No visit is active\./);
  assert.doesNotMatch(expired.body, /Stop visit|Confirmed callback|data-manage|Check for request/);
  assert.ok(!expired.body.includes(s.result.request.callbackNumber));
  assert.equal((await s.visit('/stop', { proof })).statusCode, 409);
  assert.equal(reads, 0);
  assert.equal(s.writes, 1);
});

test('unassigned Request reopens its own revision as the private Job finishes, without dispatch or mailbox checks', async () => {
  const s = await officeVisit();
  const pending = s.rows.shift();
  const reads = [];
  s.readResult = (scope, link, signal, inbox) => {
    assert.deepEqual(scope, s.scope);
    assert.deepEqual(link, s.link);
    assert.equal(signal.aborted, false);
    reads.push(inbox);
    return structuredClone(reads.length === 1 ? s.waiting : s.result);
  };
  const before = s.writes;
  const start = await s.visit('/request');
  const path = /href="(\/server\/demo_operator\/request\/[a-f0-9]{64})">Check assignment<\/a>/.exec(start.body)?.[1];
  assert.ok(path);
  assert.ok(start.body.includes('data-return-to="' + path + '"'));
  assert.match((await s.visit(path)).body, /Check assignment/);
  assert.deepEqual(reads, []);
  assert.equal((await s.visit(path, {})).statusCode, 404);
  s.rows.unshift(pending);
  const waiting = await s.visit(path);
  assert.doesNotMatch(waiting.body, /Check assignment/);
  const request = await s.visit(checkPath(waiting, 'Check for request'));
  assert.match(request.body, /Slow drain/);
  assert.doesNotMatch(request.body, /Check assignment/);
  assert.deepEqual(reads, [false, false]);
  assert.equal(s.calls.length, 0);
  assert.equal(s.writes, before);
});

test('assignment check rejects a different browser, expiry, Stop and replacement before any result read', async () => {
  const s = setup();
  const { headers } = await s.visit('/start', { ...sample, proof: (await s.visit('/prepare')).token });
  const path = headers.Location;
  assert.doesNotMatch((await s.visit(path)).body, /Check assignment/);
  let reads = 0;
  s.readResult = () => { reads++; };
  assert.ok((await s.visit(path)).body.includes('href="' + path + '">Check assignment</a>'));
  const cookie = s.cookie;
  s.cookie = undefined;
  assert.equal((await s.visit(path)).statusCode, 409);
  s.cookie = cookie;
  const original = s.time;
  s.time += 900000;
  assert.equal((await s.visit(path)).statusCode, 409);
  s.time = original;
  assert.equal((await s.visit('/stop', { proof: (await s.visit('/prepare')).token })).statusCode, 303);
  assert.equal((await s.visit(path)).statusCode, 409);
  assert.equal((await s.visit('/start', { ...sample, companyName: 'Meadow Plumbing',
    proof: (await s.visit('/prepare')).token })).statusCode, 303);
  const stale = await s.visit(path);
  assert.equal(stale.statusCode, 409);
  assert.doesNotMatch(stale.body, /Harbor|Meadow|Check assignment/);
  assert.equal(reads, 0);
});

function receiptProof(page) {
  assert.equal(page.statusCode, 200);
  const proof = /method="post" action="\/server\/demo_operator\/check-inbox">\s*<input type="hidden" name="proof" value="([a-f0-9]{64})"/.exec(page.body)?.[1];
  assert.ok(proof);
  assert.doesNotMatch(page.body, /href="[^"]*check-inbox/);
  return proof;
}

test('a linked alias update reopens stored evidence only and never confirms independent delivery', async () => {
  const s = await officeVisit();
  const checks = [];
  s.readResult = (_scope, _link, _signal, checkInbox) => { checks.push(checkInbox); return s.result; };
  s.result.hangupAt = s.result.request.confirmedAt + 500;
  s.result.delivery = { status: 'accepted', providerAcceptedAt: s.time - 2000, aliasOnly: true };
  const first = await s.visit('/request');
  const path = checkPath(first, 'Check for update');
  const display = await cleanLink(s);
  assert.doesNotMatch(first.body, /Received by Sylvara|check-inbox|check-office/);
  assert.deepEqual(first.body.match(/<form[^>]*>/g), ['<form method="post" action="/server/demo_operator/stop">']);
  const proof = path.split('/').at(-1);
  const count = checks.length;
  for (const action of ['/check-inbox', '/check-office', '/stop']) {
    assert.equal((await s.visit(action, { proof })).statusCode, 409);
  }
  for (const url of [path + '?checkInbox=true', '/request?aliasOnly=true', '/check-inbox', '/check-update']) {
    assert.equal((await s.visit(url)).statusCode, 404);
  }
  assert.equal(checks.length, count);
  s.result.delivery.sylvaraObservedAt = s.time - 1000;
  for (const url of [path, display, '/operations']) {
    const page = await s.visit(url);
    assert.equal(page.statusCode, 200);
    assert.match(page.body, /Received by Sylvara<\/dt><dd>[^<]+ · Demo mailbox only/);
    assert.match(page.body, /Office inbox receipt<\/dt><dd>Unverified/);
    assert.doesNotMatch(page.body, /<dt>Inbox receipt|Awaiting receipt/);
    assert.match(page.body, /Office acknowledgment<\/dt><dd>Unconfirmed/);
    assert.doesNotMatch(page.body, /Verified ·|Acknowledged ·|Hang-up to inbox|check-inbox|check-office|check-request/);
    if (url === display) assert.doesNotMatch(page.body, /href=|<form|<button|<nav|data-return-to|Do not resend/);
    if (url === path) {
      const back = /data-return-to="([^"]+)"/.exec(page.body)[1];
      assert.equal(back, requestControls(page, true).path);
      const prior = checks.length;
      const manage = await s.visit(back);
      assert.match(manage.body, /Stop visit/);
      assert.doesNotMatch(manage.body, /Received by Sylvara|Slow drain/);
      assert.equal(checks.length, prior);
    }
  }
  for (const url of ['/prepare', '/proof', '/sample']) {
    assert.doesNotMatch((await s.visit(url)).body, /Received by Sylvara|Demo mailbox only|Check for update/);
  }
  assert.ok(checks.every(check => check === false));
  assert.deepEqual(s.calls, []);
  assert.equal(s.writes, 1);
  s.time = s.result.linkedUntil;
  assert.equal((await s.visit(path)).statusCode, 409);
  assert.doesNotMatch((await s.visit(display)).body, /Harbor|Received by Sylvara|Slow drain/);
});

test('contradictory or mistimed alias projections stay off the linked display', async () => {
  const s = await officeVisit();
  const display = await cleanLink(s);
  const at = s.result.request.confirmedAt;
  s.result.hangupAt = at + 500;
  const valid = { aliasOnly: true, status: 'pending', sylvaraObservedAt: s.time };
  for (const change of [{ aliasOnly: false }, { aliasOnly: undefined }, { aliasOnly: 'true' },
    { aliasWindowClosed: true }, { aliasWindowClosed: 'true', sylvaraObservedAt: undefined },
    { aliasWindowClosed: true, aliasOnly: undefined, sylvaraObservedAt: undefined },
    { aliasWindowClosed: true, sylvaraObservedAt: undefined },
    { receivedAt: s.time }, { acknowledgedAt: s.time }, { inboxRef: 'test' }, { officeRef: 'test' },
    { receiptCheckClosed: true }, { status: 'failed' }, { status: 'held' }, { status: 'sent' },
    { status: 'accepted' }, { status: 'accepted', providerAcceptedAt: at },
    { status: 'accepted', providerAcceptedAt: s.time + 1 }, { providerAcceptedAt: s.time },
    ...[0, at - 1, at + 499, s.time + 1, s.time - 0.5, String(s.time), null].map(sylvaraObservedAt => ({ sylvaraObservedAt }))]) {
    s.result.delivery = { ...valid, ...change };
    const page = await s.visit('/operations');
    assert.match(page.body, /verification on hold/);
    assert.doesNotMatch(page.body, /Received by Sylvara|check-office|Verified ·|Acknowledged ·/);
    assert.doesNotMatch((await s.visit(display)).body, /Harbor|Slow drain|Received by Sylvara/);
  }
  delete s.result.hangupAt;
  s.result.delivery = { ...valid, sylvaraObservedAt: at - 1 };
  assert.doesNotMatch((await s.visit(display)).body, /Received by Sylvara/);
  s.result.delivery.sylvaraObservedAt = at;
  assert.match((await s.visit(display)).body, /Received by Sylvara/);
  assert.deepEqual(s.calls, []);
});

test('only an unambiguous direct waiting record can indicate that a call arrived', async () => {
  const s = await officeVisit();
  const started = { ...s.waiting, callStarted: true };
  const original = structuredClone(s.rows);
  async function held(result, direct) {
    s.readResult = () => result;
    s.readResult.refreshOnly = direct;
    s.readResult.matchesOperator = subject => subject === '10';
    s.readResult.requireCurrent = () => {};
    const page = await s.visit('/request');
    assert.match(page.body, /Request verification on hold/);
    assert.doesNotMatch(page.body, /Call received|voice service|Slow drain|Check for request|Voice check passed/);
    assert.match(page.body, /Stop visit/);
  }
  await held(started, false);
  for (const result of [
    ...[undefined, null, false, 1, 'true'].map(callStarted => ({ ...s.waiting, callStarted })),
    { ...s.result, callStarted: true }, { ...started, delivery: s.result.delivery },
    { ...started, pendingHangupAt: s.time }, { ...started, hangupAt: s.time },
    { ...started, pendingEnd: 'end_reported' }, { ...started, pendingEnd: 'outcome_review' },
    { ...started, callDisposition: 'declined' }, { ...started, phonePrompt: 'ready' },
    { ...started, phonePrompt: 'wait' },
  ]) await held(result, true);
  s.readResult = () => s.waiting;
  assert.doesNotMatch((await s.visit('/request')).body, /Call received|voice service|redial/i);
  assert.deepEqual(s.rows, original);
  assert.deepEqual(s.calls, []);
});

test('a pending disconnect guides only the operator until the same visit has a verified request', async () => {
  const s = await officeVisit();
  const pendingHangupAt = s.time - 15000;
  let result = { ...s.waiting, pendingHangupAt };
  s.readResult = (scope, link, signal, inbox) => {
    assert.equal(inbox, false);
    return structuredClone(result);
  };
  const before = structuredClone(s.rows);
  const page = await s.visit('/request');
  const path = checkPath(page, 'Check for request');
  assert.match(page.body, /Call ended\. Check for a verified request/);
  assert.doesNotMatch(page.body, /Hang-up to this check|Slow drain|Check inbox/);
  const display = await cleanLink(s);
  const ops = await s.visit('/operations');
  assert.match(ops.body, /Hang-up to this check<\/dt><dd>15\.000 s/);
  assert.doesNotMatch(ops.body, /check-office|Check inbox|Hang-up to inbox/);
  s.time += 15000;
  assert.match((await s.visit(path)).body, /Call ended\. Check for a verified request/);
  s.time++;
  assert.match((await s.visit(path)).body, /over 30 seconds ago.*Do not redial or resend/);
  const clean = await s.visit(display);
  assert.match(clean.body, /No verified request/);
  assert.doesNotMatch(clean.body, /Call ended|Hang-up|redial|Check for request|30 seconds/);
  assert.deepEqual(s.rows, before);
  assert.deepEqual(s.calls, []);
  result = { ...s.result, hangupAt: pendingHangupAt };
  const complete = await s.visit(path);
  assert.match(complete.body, /Slow drain/);
  assert.doesNotMatch(complete.body, /Call ended|redial/);
});

test('a pending disconnect cannot precede the visit, be in the future or accompany a result', async () => {
  const s = await officeVisit();
  for (const result of [
    ...[s.time - 31000, s.time + 1, null, String(s.time)].map(pendingHangupAt => ({ ...s.waiting, pendingHangupAt })),
    { ...s.result, pendingHangupAt: s.time },
    { ...s.waiting, pendingHangupAt: s.time, delivery: s.result.delivery },
  ]) {
    s.readResult = () => result;
    const page = await s.visit('/request');
    assert.match(page.body, /Request verification on hold/);
    assert.doesNotMatch(page.body, /Call ended|Slow drain|Check for request/);
  }
});

test('only a separate receipt POST can request an inbox lookup within the same linked visit', async () => {
  const s = await officeVisit();
  let result = s.waiting;
  const reads = [];
  s.readResult = (scope, link, signal, checkInbox) => {
    assert.deepEqual(scope, s.scope);
    assert.deepEqual(link, s.link);
    assert.equal(signal.aborted, false);
    reads.push(checkInbox);
    return structuredClone(result);
  };
  const page = await s.visit('/request');
  const path = checkPath(page, 'Check for request');
  const tag = path.split('/').at(-1);
  for (const value of [s.cookie.split('=')[1], s.scope.revision, s.link.visitKey, s.link.seal]) {
    assert.ok(!page.body.includes(value));
  }
  assert.doesNotMatch(page.body, /routing is|Practice script/);
  result = structuredClone(s.result);
  let receipt;
  for (const status of ['pending', 'uncertain', 'accepted']) {
    result.delivery = { status };
    const captured = await s.visit(path);
    const action = receiptProof(captured);
    receipt ??= action;
    assert.equal(action, receipt);
    assert.notEqual(action, tag);
    assert.ok(captured.body.includes('data-return-to="' + path + '"'));
    assert.match(captured.body, /Slow drain[\s\S]*Inbox receipt<\/dt><dd>Unverified/);
    assert.doesNotMatch(captured.body, /Verified ·|Acknowledged ·|routing is/);
  }
  const display = await cleanLink(s);
  await s.visit(display);
  await s.visit('/operations');
  assert.ok(reads.every(value => value === false));
  const post = await s.visit('/check-inbox', { proof: receipt });
  assert.equal(post.statusCode, 303);
  assert.equal(post.headers.Location, path);
  assert.equal(post.body, '');
  assert.equal(reads.at(-1), true);
  const missing = await s.visit(post.headers.Location);
  assert.equal(receiptProof(missing), receipt);
  assert.match(missing.body, /Unverified/);
  s.time += 6000;
  assert.equal(receiptProof(await s.visit(post.headers.Location)), receipt);
  result = s.result;
  const received = await s.visit(path);
  assert.match(received.body, /Inbox receipt<\/dt><dd>Verified ·[\s\S]*Unconfirmed/);
  assert.doesNotMatch(received.body, /check-request|check-office|check-inbox/);
  assert.ok(received.body.includes('data-return-to="' + requestControls(received, true).path + '"'));
  assert.equal(reads.filter(Boolean).length, 1);
  const count = reads.length;
  for (const proof of [tag, receipt]) {
    assert.equal((await s.visit('/stop', { proof })).statusCode, 409);
    assert.equal((await s.visit('/check-office', { proof })).statusCode, 409);
  }
  assert.equal(reads.length, count);
  assert.equal(s.writes, 1);
  assert.deepEqual(s.calls, []);
});

test('office confirmation uses stored receipt evidence only', async () => {
  const s = await officeVisit();
  const checks = [];
  s.readResult = (_scope, _link, _signal, checkInbox) => { checks.push(checkInbox); return s.result; };
  const { proof } = await s.operations();
  assert.equal((await s.visit('/check-office', { proof })).statusCode, 303);
  assert.deepEqual(checks, [false, false]);
  assert.equal(s.calls.length, 1);
});

test('the stored GET and inbox POST cannot select another browser, operator, assignment or generic path', async () => {
  const s = await officeVisit();
  delete s.result.delivery.receivedAt;
  const page = await s.visit('/request');
  const proof = receiptProof(page);
  const path = /data-return-to="([^"]+)"/.exec(page.body)[1];
  const submit = headers => s.visit('/check-inbox', { proof }, headers);
  const display = await cleanLink(s);
  const stop = (await s.visit('/prepare')).token;
  const cookie = s.cookie;
  let reads = 0;
  s.readResult = () => { reads++; return s.result; };
  for (const invalid of ['/check-request', '/check-request/', '/check-request/latest', path + '?visit=latest',
    path + '/', path + '/next', path.slice(0, -1)]) {
    assert.equal((await s.visit(invalid)).statusCode, 404);
  }
  assert.equal((await s.visit(path, { proof: stop })).statusCode, 404);
  assert.equal((await s.visit('/check-inbox')).statusCode, 404);
  assert.equal((await s.visit('/check-request/' + proof)).statusCode, 409);
  for (const origin of [undefined, 'https://other.example.invalid']) {
    assert.equal((await submit({ origin })).statusCode, 403);
  }
  for (const extra of ['&proof=' + proof, '&checkInbox=1']) {
    assert.equal((await s.visit('/check-inbox', 'proof=' + proof + extra)).statusCode, 400);
  }
  assert.equal((await s.visit('/check-inbox', { proof: path.split('/').at(-1) })).statusCode, 409);
  for (const tag of [stop, display.split('/').at(-1), '0'.repeat(64)]) {
    assert.equal((await s.visit('/check-request/' + tag)).statusCode, 409);
    assert.equal((await s.visit('/check-inbox', { proof: tag })).statusCode, 409);
  }
  for (const header of ['', '__Host-sylvara-visit=' + 'a'.repeat(64), cookie + '; ' + cookie]) {
    assert.equal((await submit({ cookie: header })).statusCode, 409);
    const response = await s.visit(path, null, { cookie: header });
    assert.equal(response.statusCode, 409);
    assert.equal(response.headers['Set-Cookie'], undefined);
    assertNoRequest(response.body, /Harbor|Slow drain|href=/);
  }
  s.user.user_id = '20';
  assert.equal((await submit()).statusCode, 409);
  assert.equal((await s.visit(path)).statusCode, 409);
  s.user.user_id = '10';
  s.rows[0].CONTENT = JSON.stringify({ ...s.link, seal: '3'.repeat(64) });
  assert.equal((await submit()).statusCode, 409);
  assert.equal((await s.visit(path)).statusCode, 409);
  s.rows.shift();
  assert.equal((await submit()).statusCode, 409);
  assert.equal((await s.visit(path)).statusCode, 409);
  s.user = null;
  assert.equal((await submit()).statusCode, 403);
  assert.equal((await s.visit(path)).statusCode, 403);
  assert.equal(reads, 0);
  assert.equal(s.writes, 1);
});

test('plain tablet views recheck the assignment and visit even for a waiting result without a second receipt read', async () => {
  for (const view of ['/request', '/operations', 'display']) {
    for (const fault of ['none', 'lost', 'changed']) {
      const s = await officeVisit();
      const path = view === 'display' ? await cleanLink(s) : view;
      const operation = s.rows[0].OPERATION_KEY;
      const offset = s.queries.length;
      let reads = 0;
      s.readResult = (scope, link, signal) => {
        assert.deepEqual(scope, s.scope);
        assert.deepEqual(link, s.link);
        assert.equal(signal.aborted, false);
        reads++;
        if (fault === 'lost') s.rows.shift();
        if (fault === 'changed') s.rows[0].CONTENT = JSON.stringify({ ...link, seal: '4'.repeat(64) });
        return fault === 'changed' ? s.result : s.waiting;
      };
      const response = await s.visit(path);
      const queries = s.queries.slice(offset);
      assert.equal(queries.filter(sql => sql.includes(operation)).length, 2);
      assert.equal(reads, 1);
      assert.equal(s.writes, 1);
      assert.deepEqual(s.calls, []);
      if (fault === 'none') {
        assert.equal(queries.filter(sql => sql.includes("EVENT_KIND = 'visit'")).length, 2);
        assert.equal(response.statusCode, 200);
        assert.match(response.body, /Harbor Plumbing/);
        if (view === '/request') checkPath(response, 'Check for request');
      } else {
        assertNoRequest(response.body, /Slow drain|Verified ·|check-request|check-office/);
        if (view === 'display') assert.doesNotMatch(response.body, /Harbor Plumbing/);
        else assert.match(response.body, /verification on hold/);
      }
    }
  }
});

test('the final assignment read shares the original deadline and a late reply cannot reveal a result', async t => {
  const s = await officeVisit();
  const path = await cleanLink(s);
  const waiting = Promise.withResolvers();
  const release = Promise.withResolvers();
  let reads = 0;
  let signal;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  s.readResult = (_scope, _link, active) => {
    reads++;
    signal = active;
    t.mock.timers.tick(4000);
    return s.result;
  };
  s.onLookup = (key, rows) => {
    if (!reads || key !== s.rows[0].OPERATION_KEY) return rows;
    waiting.resolve(true);
    return release.promise.then(() => rows);
  };
  try {
    const pending = s.visit(path);
    assert.equal(await Promise.race([waiting.promise, pending]), true);
    t.mock.timers.tick(499);
    assert.equal(signal.aborted, false);
    t.mock.timers.tick(1);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(signal.aborted, true);
    release.resolve();
    const response = await pending;
    assert.match(response.body, /No active visit/);
    assertNoRequest(response.body, /Harbor|Slow drain|Verified ·/);
    assert.equal(reads, 1);
    assert.deepEqual(s.calls, []);
  } finally {
    release.resolve();
    t.mock.timers.reset();
  }
});

test('the earlier telephone deadline bounds waiting, receipt and office views without closing the setup', async () => {
  const s = await officeVisit();
  const display = await cleanLink(s);
  for (const result of [s.waiting, s.result]) {
    s.readResult = () => result;
    for (const path of ['/request', display, '/operations']) {
      const page = await s.visit(path);
      assert.match(page.body, /data-lifetime="90000"/);
      assert.match(page.body, /Harbor Plumbing/);
    }
  }
  const { proof } = await s.operations();
  s.time = s.result.linkedUntil;
  assert.equal((await s.visit('/check-office', { proof })).statusCode, 409);
  assert.deepEqual(s.calls, []);
  const setup = await s.visit('/prepare');
  assert.match(setup.body, /data-lifetime="779999"/);
  assert.equal((await s.visit('/stop', { proof: setup.token })).statusCode, 303);
});

test('a deadline crossed during final assignment or journal readback blocks caller details and actions', async () => {
  for (const endpoint of ['/request', 'display', '/operations', '/check-office']) {
    for (const during of ['assignment', 'journal']) {
      const s = await officeVisit();
      const path = endpoint === 'display' ? await cleanLink(s) : endpoint;
      const post = endpoint === '/check-office' ? { proof: (await s.operations()).proof } : undefined;
      const lastKey = during === 'assignment' ? s.rows[0].OPERATION_KEY : s.scope.revision;
      let selected = false;
      s.readResult = () => { selected = true; return s.result; };
      s.onLookup = (key, rows) => {
        if (selected && key === lastKey) s.time = s.result.linkedUntil;
        return rows;
      };
      const response = await s.visit(path, post);
      assert.equal(s.time, s.result.linkedUntil);
      assert.ok(s.time < s.scope.visit.expiresAt);
      assertNoRequest(response.body, /Slow drain|Verified ·|check-request|check-office/);
      if (endpoint === 'display') assert.doesNotMatch(response.body, /Harbor/);
      if (post) assert.equal(response.statusCode, 409);
      assert.deepEqual(s.calls, []);
      assert.equal(s.writes, 1);
    }
  }
});

test('an unbounded waiting or captured result cannot authorize display or a follow-up action', async () => {
  const s = await officeVisit();
  const display = await cleanLink(s);
  for (const result of [s.waiting, s.result]) {
    for (const linkedUntil of [undefined, String(s.time + 1), s.time, s.scope.visit.expiresAt + 1]) {
      s.readResult = () => ({ ...result, linkedUntil });
      assertNoRequest((await s.visit(display)).body, /Harbor|Slow drain/);
      assertNoRequest((await s.visit('/request')).body, /Slow drain|check-request/);
    }
  }
});

test('a result arriving after expiry or replacement cannot display either company or a stale action', async () => {
  for (const view of ['/request', '/operations', 'display']) {
    for (const fault of ['expired', 'replaced']) {
      const s = await officeVisit();
      const path = view === 'display' ? await cleanLink(s) : view;
      let reads = 0;
      s.readResult = async () => {
        reads++;
        if (fault === 'expired') s.time = s.scope.visit.expiresAt;
        else {
          assert.equal((await s.visit('/stop', { proof: (await s.visit('/prepare')).token })).statusCode, 303);
          assert.equal((await s.visit('/start', { ...sample, companyName: 'Beacon Plumbing',
            proof: (await s.visit('/prepare')).token })).statusCode, 303);
        }
        return s.result;
      };
      const response = await s.visit(path);
      assert.equal(response.statusCode, view === 'display' ? 200 : 409);
      assertNoRequest(response.body, /Harbor|Beacon|Slow drain|Verified ·|check-request|check-office/);
      assert.equal(reads, 1);
      assert.deepEqual(s.calls, []);
    }
  }
});

test('manual checks close on expiry, another device replacing the visit or a change during readback', async () => {
  for (const fault of ['expiry', 'replacement', 'during read', 'link lost', 'reader unavailable']) {
    const s = await officeVisit();
    s.readResult = () => s.waiting;
    const path = checkPath(await s.visit('/request'), 'Check for request');
    const replace = async () => {
      const original = s.cookie;
      s.cookie = undefined;
      await s.visit('/stop', { proof: (await s.visit('/prepare')).token });
      await s.visit('/start', { ...sample, companyName: 'Beacon Plumbing', proof: (await s.visit('/prepare')).token });
      s.cookie = original;
    };
    if (fault === 'replacement') await replace();
    if (fault === 'expiry') s.time += 900000;
    let reads = 0;
    s.readResult = async () => {
      reads++;
      if (fault === 'during read') await replace();
      if (fault === 'link lost') s.rows.shift();
      if (fault === 'reader unavailable') throw Error('private response');
      return s.result;
    };
    const response = await s.visit(path);
    assert.equal(response.statusCode, fault === 'reader unavailable' ? 503 : 409, fault);
    assertNoRequest(response.body, /Harbor|Beacon|Slow drain|href=|private response/);
    assert.equal(reads, ['replacement', 'expiry'].includes(fault) ? 0 : 1);
    if (['replacement', 'during read'].includes(fault)) {
      assert.match((await s.visit('/prepare')).body, /Beacon Plumbing/);
    }
    assert.deepEqual(s.calls, []);
  }
});

test('Operations separates telephone hang-up to inbox latency from acceptance and later page views', async () => {
  const s = await officeVisit();
  assert.doesNotMatch((await s.visit('/operations')).body, /Hang-up to inbox/);
  s.result.hangupAt = s.result.delivery.receivedAt - 5250;
  const verified = structuredClone(s.result);
  s.time += 30000;
  assert.match((await s.visit('/operations')).body, /Hang-up to inbox<\/dt><dd>5\.250 s/);
  for (const url of ['/request', '/proof', await cleanLink(s)]) {
    assert.doesNotMatch((await s.visit(url)).body, /Hang-up to inbox|5\.250 s/);
  }
  delete s.result.delivery.receivedAt;
  assert.doesNotMatch((await s.visit('/operations')).body, /Hang-up to inbox/);
  for (const at of [s.time + 1, verified.delivery.receivedAt + 1, verified.request.confirmedAt - 1]) {
    s.result = { ...verified, hangupAt: at };
    const result = await s.visit('/operations');
    assert.match(result.body, /verification on hold/);
    assert.doesNotMatch(result.body, /Hang-up to inbox|Verified ·|Check office acknowledgment/);
  }
});

test('only Operations can ask the independent office source about a confirmed receipt', async () => {
  const s = await officeVisit();
  const { page, proof } = await s.operations();
  assert.notEqual(page.token, proof);
  assert.match(page.body, /Check office acknowledgment/);
  for (const privateValue of [s.scope.revision, s.link.visitKey, s.link.seal, s.result.delivery.receivedAt]) {
    assert.ok(!page.body.includes(privateValue));
  }
  for (const path of ['/prepare', '/proof', '/sample', '/request', await cleanLink(s)]) {
    const { body } = await s.visit(path);
    assert.doesNotMatch(body, /check-office|Check office acknowledgment/);
    assert.ok(!body.includes(proof));
    if (path === '/request' || path.includes('/display/')) assert.match(body, /Confirmed callback<\/dt><dd>\+12025550109/);
  }
  assert.equal((await s.visit('/check-office')).statusCode, 404);
  assert.equal((await s.visit('/check-office', { proof: page.token })).statusCode, 409);
  assert.equal((await s.visit('/stop', { proof })).statusCode, 409);
  assert.equal((await s.visit('/check-office', { proof, receivedAt: s.time })).statusCode, 400);
  assert.equal((await s.visit('/check-office', { proof }, { origin: 'https://elsewhere.invalid' })).statusCode, 403);
  assert.equal((await s.visit('/check-office', { proof }, { cookie: '' })).statusCode, 409);
  assert.equal(s.calls.length, 0);
  const checked = await s.visit('/server/demo_operator/check-office', { proof });
  assert.equal(checked.statusCode, 303);
  assert.match(checked.headers.Location, /^\/server\/demo_operator\/operations\/[a-f0-9]{64}$/);
  const signal = s.calls[0][3];
  assert.ok(signal instanceof AbortSignal && signal.aborted);
  assert.deepEqual(s.calls, [[s.scope, s.link, s.result.delivery.receivedAt, signal]]);
  // The callback's return value is never itself an acknowledgment.
  assert.doesNotMatch((await s.visit(checked.headers.Location)).body, /Acknowledged ·/);
  s.result.delivery.acknowledgedAt = s.time;
  const fresh = await s.visit('/operations');
  assert.match(fresh.body, /Acknowledged ·/);
  assert.doesNotMatch(fresh.body, /check-office/);
  assert.equal((await s.visit('/check-office', { proof })).statusCode, 409);
  assert.equal(s.calls.length, 1);
  assert.equal(s.writes, 1);
});

test('an office redirect cannot follow a replacement visit or repeat the check', async () => {
  const s = await officeVisit();
  const { page, proof } = await s.operations();
  const checked = await s.visit('/check-office', { proof });
  assert.equal(checked.statusCode, 303);
  const stop = await s.visit('/stop', { proof: page.token });
  const next = await s.visit(stop.headers.Location);
  assert.equal((await s.visit('/start', { ...sample, companyName: 'Beacon Plumbing', proof: next.token })).statusCode, 303);
  const stale = await s.visit(checked.headers.Location);
  assert.equal(stale.statusCode, 409);
  assert.doesNotMatch(stale.body, /Beacon|Harbor|<nav|<form|Acknowledged/);
  assert.equal(s.calls.length, 1);
  assert.equal(s.writes, 3);
});

test('a rejected office form cannot start a linked inbox lookup', async () => {
  const s = await officeVisit();
  const { page, proof } = await s.operations();
  const cookie = s.cookie;
  let reads = 0;
  s.readResult = () => { reads++; return s.result; };
  const reject = async candidate => {
    assert.equal((await s.visit('/check-office', { proof: candidate })).statusCode, 409);
    assert.equal(reads, 0);
    assert.deepEqual(s.calls, []);
  };
  for (const i of [0, 31, 32, 63]) {
    await reject(proof.slice(0, i) + (proof[i] === 'a' ? 'b' : 'a') + proof.slice(i + 1));
  }
  for (const invalid of [page.token, proof.slice(1), proof + 'a', 'z'.repeat(64)]) await reject(invalid);
  s.cookie = '__Host-sylvara-visit=' + 'b'.repeat(64);
  await reject(proof);
  s.cookie = cookie;
  s.user.user_id = '44';
  await reject(proof);
  s.user.user_id = '10';
  s.rows[0].CONTENT = JSON.stringify({ ...s.link, seal: '3'.repeat(64) });
  await reject(proof);
  s.rows.shift();
  await reject(proof);
  assert.equal(s.writes, 1);
});

test('an old office form cannot spend the next linked company’s inbox budget', async () => {
  const { company, keySecret } = require('./demo-fixture');
  const { linkFor } = require('./tablet-binding');
  const { preparePlan } = require('./evidence');
  const s = await officeVisit();
  const { proof } = await s.operations();
  assert.equal((await s.visit('/stop', { proof: (await s.visit('/prepare')).token })).statusCode, 303);
  const next = company('b');
  next.route.opensAt = s.time;
  assert.equal((await s.visit('/start', { companyName: next.companyName, hours: next.hours, preset: 'heater',
    services: next.services.join(', '), serviceArea: next.serviceArea.join(', '),
    proof: (await s.visit('/prepare')).token })).statusCode, 303);
  const row = s.rows.at(-1);
  const scope = { ...s.scope, revision: row.REVISION_KEY, visit: JSON.parse(row.CONTENT).visit };
  const link = linkFor(scope, preparePlan(next, keySecret), keySecret);
  s.rows.unshift({ ...link, ROWID: '11' });
  let reads = 0;
  s.readResult = () => { reads++; return { revision: scope.revision, linkedUntil: next.route.expiresAt, request: null }; };
  const rejected = await s.visit('/check-office', { proof });
  assert.equal(rejected.statusCode, 409);
  assert.doesNotMatch(rejected.body, /Harbor|Pine|Slow drain/);
  assert.equal(reads, 0);
  assert.deepEqual(s.calls, []);
  assert.equal(s.writes, 3);
  checkPath(await s.visit('/request'), 'Check for request');
  assert.equal(reads, 1);
});

test('a missing, stale or changed binding never reaches the office source', async () => {
  for (const change of [
    s => { s.user.user_id = '44'; },
    s => { s.cookie = '__Host-sylvara-visit=' + 'b'.repeat(64); },
    s => { s.rows.shift(); },
    s => { s.rows[0].CONTENT = JSON.stringify({ ...s.link, seal: '3'.repeat(64) }); },
    s => { s.result.delivery.receivedAt++; },
    s => { s.result = null; },
    s => { s.time += 900000; },
    s => { s.readResult = () => { s.rows.shift(); return s.result; }; },
    s => { s.readResult = async () => {
      await s.visit('/stop', { proof: (await s.visit('/prepare')).token });
      return s.result;
    }; },
  ]) {
    const s = await officeVisit();
    const { proof } = await s.operations();
    change(s);
    assert.equal((await s.visit('/check-office', { proof })).statusCode, 409);
    assert.equal(s.calls.length, 0);
  }
});

test('receipt and callback must be independently verified before a check is offered or accepted', async () => {
  for (const change of [
    s => { delete s.reconcileOffice; },
    s => { delete s.readResult; },
    s => { delete s.result.delivery.receivedAt; },
    s => { s.result.delivery.receivedAt = s.time + 1; },
    s => { s.result.delivery.receivedAt = s.result.request.confirmedAt - 1; },
    s => { s.result.delivery.status = 'failed'; },
    s => { s.result.request.callbackConfirmed = false; },
    s => { s.result.revision = 'other'; },
  ]) {
    const s = await officeVisit();
    const { proof } = await s.operations();
    change(s);
    assert.doesNotMatch((await s.visit('/operations')).body, /check-office/);
    const result = await s.visit('/check-office', { proof });
    assert.ok([404, 409, 503].includes(result.statusCode));
    assert.equal(s.calls.length, 0);
  }
});

test('a verified inbox after a lost send reply permits a check, with no retry on an ambiguous office result', async () => {
  for (const outcome of [false, null, 'error']) {
    const s = await officeVisit();
    s.result.delivery = { status: 'uncertain', receivedAt: s.time };
    const { proof } = await s.operations();
    s.reconcileOffice = () => {
      s.calls.push(1);
      if (outcome === 'error') throw new Error('private response');
      return outcome;
    };
    const checked = await s.visit('/check-office', { proof });
    assert.equal(checked.statusCode, outcome === false ? 303 : 503);
    if (outcome === false) assert.match(checked.headers.Location, /^\/server\/demo_operator\/operations\/[a-f0-9]{64}$/);
    else assert.equal(checked.headers.Location, undefined);
    assert.doesNotMatch(checked.body, /private response|Acknowledged ·/);
    assert.equal(s.calls.length, 1);
    assert.equal(s.writes, 1);
  }
});

test('a historical mismatched scenario stays readable and stoppable', async () => {
  const s = setup();
  await s.visit('/start', { ...sample, proof: (await s.visit('/prepare')).token });
  revise(s.rows[0], data => { data.visit.preset = 'garage'; });
  const active = await s.visit('/prepare');
  assert.match(active.body, /Drains, Fixtures/);
  assert.equal((await s.visit('/stop', { proof: active.token })).statusCode, 303);
  assert.match((await s.visit('/prepare')).body, /Visit stopped/);
  assert.equal(s.writes, 2);
});

test('lost Start and Stop responses recover only from the exact saved revision without replay', async () => {
  const s = setup();
  s.lost = true;
  const visit = { ...sample, proof: (await s.visit('/')).token };
  const started = await s.visit('/start', visit);
  assert.equal(started.statusCode, 303);
  assert.match(started.headers.Location, /^\/server\/demo_operator\/request\/[a-f0-9]{64}$/);
  assert.match((await s.visit(started.headers.Location)).body, /Harbor Plumbing/);
  assert.equal((await s.visit('/start', visit)).statusCode, 409);
  const stop = { proof: (await s.visit('/prepare')).token };
  const stopped = await s.visit('/stop', stop);
  assert.equal(stopped.statusCode, 303);
  assert.match(stopped.headers.Location, /^\/server\/demo_operator\/prepare\/[a-f0-9]{64}$/);
  assert.match((await s.visit(stopped.headers.Location)).body, /Visit stopped/);
  assert.equal((await s.visit('/stop', stop)).statusCode, 409);
  assert.equal(s.writes, 2);
  s.rows[1].CONTENT += ' ';
  assert.equal((await s.visit('/operations')).statusCode, 503);
});

test('missing, damaged and competing readbacks cannot confirm an insert even with identical visit details', async () => {
  for (const lost of [false, true]) {
    for (const fault of ['missing', 'damaged', 'other winner']) {
      const s = setup();
      const visit = { ...sample, proof: (await s.visit('/prepare')).token };
      s.lost = lost;
      s.afterInsert = row => {
        if (fault === 'missing') s.rows.pop();
        if (fault === 'damaged') row.CONTENT += ' ';
        if (fault === 'other winner') revise(row, data => { data.id = 'other-tab'; });
      };
      const result = await s.visit('/start', visit);
      assert.equal(result.statusCode, 503);
      assert.equal(result.headers.Location, undefined);
      assert.match(result.body, /State unconfirmed[\s\S]*Do not repeat[\s\S]*bookmark[\s\S]*Operations/);
      assert.doesNotMatch(result.body, /Harbor|<form|<nav|<script|href=/);
      assert.equal(s.writes, 1);
    }
  }
});

test('an uncertain visit insert requires its exact successor and a conflict cannot claim a matching row', async () => {
  for (const outcome of ['unknown', 'duplicate', 'malformed']) {
    const s = setup();
    s.outcome = outcome;
    const result = await s.visit('/start', { ...sample, proof: (await s.visit('/prepare')).token });
    assert.equal(result.statusCode, outcome === 'unknown' ? 303 : 503);
    assert.equal(s.writes, 1);
    assert.equal(s.rows.length, 1);
    assert.match((await s.visit('/operations')).body, /Harbor Plumbing/);
  }
});

test('a Stop cannot certify closure without the exact intact predecessor and one successor', async () => {
  for (const fault of ['missing', 'changed', 'duplicate', 'competing stop']) {
    const s = setup();
    await s.visit('/start', { ...sample, proof: (await s.visit('/')).token });
    const proof = (await s.visit('/prepare')).token;
    s.afterInsert = () => {
      if (fault === 'missing') s.rows.shift();
      if (fault === 'changed') s.rows[0].CONTENT += ' ';
      if (fault === 'duplicate') s.rows.unshift({ ...s.rows[0], ROWID: '43' });
      if (fault === 'competing stop') s.rows.push({ ...s.rows[1], ROWID: '44' });
    };
    assert.equal((await s.visit('/stop', { proof })).statusCode, 503, fault);
    const fresh = await s.visit('/prepare');
    assert.equal(fresh.statusCode, 503, fault);
    assert.doesNotMatch(fresh.body, /Visit stopped|Harbor Plumbing/);
    assert.equal(s.writes, 2);
  }
});

test('decreasing row identifiers and tied timestamps cannot hide the next business or revive a stopped visit', async () => {
  const s = setup();
  await s.visit('/start', { ...sample, proof: (await s.visit('/')).token });
  await s.visit('/stop', { proof: (await s.visit('/operations')).token });
  s.rows[1].ROWID = '900';
  s.seed = 1;
  const b = { ...sample, preset: 'cooling', services: 'Cooling, Heating', companyName: 'Meadow Heating & Air',
    proof: (await s.visit('/prepare')).token };
  assert.equal((await s.visit('/start', b)).statusCode, 303);
  assert.ok(Number(s.rows[2].ROWID) < Number(s.rows[1].ROWID));
  const screen = await s.visit(await cleanLink(s));
  assert.match(screen.body, /Meadow Heating &amp; Air/);
  assert.doesNotMatch(screen.body, /Harbor Plumbing/);
  assert.equal((await s.visit('/stop', { proof: (await s.visit('/operations')).token })).statusCode, 303);
  assert.match((await s.visit('/operations')).body, /No active visit/);
  assert.equal(s.writes, 4);
});

test('separate proof requires the exact historical request and never claims receipt or acknowledgment', async () => {
  const s = setup();
  const proof = await s.visit('/server/demo_operator/proof');
  assert.equal(proof.statusCode, 200);
  assert.deepEqual(s.scopes, ['user', 'admin']);
  assert.deepEqual(s.queries, [
    'SELECT * FROM DemoVoiceEffectsV1 WHERE ' + [s.proof.OPERATION_KEY, ...Object.values(keysFor(s.proof))]
      .map(key => "OPERATION_KEY = '" + key + "'").join(' OR ') + ' LIMIT 6',
    "SELECT * FROM DemoOperatorEventsV1 WHERE EVENT_KIND = 'mail_self_check' LIMIT 3",
  ]);
  assert.match(proof.body, /No claim found/);
  assert.match(proof.body, /Fictional slow drain/);
  assert.match(proof.body, /Example callback<\/dt><dd>\+12025550109/);
  assert.match(proof.body, /Unconfirmed/);
  assert.doesNotMatch(proof.body, /Verified ·|Acknowledged ·|Confirmed callback|0107/);
  for (const page of ['sample', 'display', 'request', 'operations']) {
    assert.doesNotMatch((await s.visit('/' + page)).body, /Fictional slow drain/);
  }
  s.binding.requestOwner = 'other';
  assert.equal((await s.visit('/proof')).statusCode, 503);
  s.binding.requestOwner = s.proof.OWNER;
  s.proof.CONTENT += ' ';
  assert.equal((await s.visit('/proof')).statusCode, 503);
  assert.equal(s.writes, 0);
});

test('missing, ambiguous, misbound and unavailable proof reads hold without exposing or retrying a request', async () => {
  for (const change of [
    s => { s.proofs = []; },
    s => { s.proofs = [s.proof, s.proof]; },
    s => { s.readFailure = true; },
    s => { s.binding.requestId = '304'; },
    s => { s.binding.requestOwner = requestRow(s.binding.job).OWNER; },
    s => { s.proof.SEAL = 'a'.repeat(64); },
    s => { s.binding.job.poolId = '209'; },
  ]) {
    const s = setup();
    change(s);
    const res = await s.visit('/proof');
    assert.equal(res.statusCode, 503);
    assert.doesNotMatch(res.body, /Fictional slow drain|private query failure|mail_self_check/);
    assert.equal(s.queries.length, 1);
    assert.equal(s.writes, 0);
  }
});

test('a caller cannot select a historical proof or attach it to the current visit', async () => {
  const s = setup();
  for (const [path, body] of [['/proof?requestId=303'], ['/proof', { requestId: '303' }]]) {
    assert.equal((await s.visit(path, body)).statusCode, 404);
  }
  assert.deepEqual(s.queries, []);
  await s.visit('/start', { ...sample, proof: (await s.visit('/prepare')).token });
  assert.match((await s.visit('/proof')).body, /Fictional slow drain/);
  assert.doesNotMatch((await s.visit('/request')).body, /Fictional slow drain/);
  assert.equal(s.queries.filter(sql => sql.includes('DemoVoiceEffectsV1')).length, 1);
  assert.equal(s.writes, 1);
});

test('same-account diagnostic is scoped to its historical proof and cannot mark notification received', async () => {
  const s = setup();
  const hash = value => createHash('sha256').update(value).digest('hex');
  const operation = hash('development-owner-transport-v1:' + s.proof.OPERATION_KEY + ':' + s.binding.operatorDigest);
  const claim = hash('sample-claim');
  const shared = { test: 'synthetic_transport_only', correlation: claim.slice(0, 20) };
  s.diagnostic = [
    { OPERATION_KEY: operation, REVISION_KEY: claim, CONTENT: JSON.stringify({ action: 'reserved', ...shared }) },
    { OPERATION_KEY: claim, REVISION_KEY: hash('receipt:' + claim + ':' + s.time),
      CONTENT: JSON.stringify({ ...shared, action: 'one_inbox_copy_verified', receivedAt: s.time,
        accepted: true, distinctMailbox: false, humanAcknowledgment: false }) },
  ];
  const result = await s.visit('/proof');
  assert.match(result.body, /Separate mail check/);
  assert.doesNotMatch(result.body, /Verified ·|Acknowledged ·/);
  assert.doesNotMatch((await s.visit('/request')).body, /Separate mail check/);
  s.diagnostic[1].REVISION_KEY = hash('other');
  assert.equal((await s.visit('/proof')).statusCode, 503);
});

// Only the operator side is exercised here. The worker suite mints a pin
// from authenticated records and reads it through this same query adapter.
function proofWithMail() {
  const s = setup();
  s.effects = Object.entries(keysFor(s.proof)).map(([kind, key], i) => ({
    ...s.proof, OPERATION_KEY: key, KIND: kind, ROWID: String(304 + i),
    CONTENT: JSON.stringify([s.time - 4000 + i * 1000, 'private-' + kind]),
  }));
  s.pin = () => {
    s.binding.deliveryDigest = deliveryDigest(s.proof.OPERATION_KEY, s.proof.ROWID, s.proof.OWNER, s.effects);
  };
  return s;
}

test('storage proof reads only its reviewed receipt and never lends it to a current visit', async () => {
  const s = proofWithMail();
  const held = await s.visit('/proof');
  assert.match(held.body, /On hold/);
  assert.doesNotMatch(held.body, /Verified ·|Acknowledged ·|No claim found/);
  s.pin();
  s.effects.reverse();
  const receipt = await s.visit('/proof');
  assert.equal(receipt.statusCode, 200);
  for (const label of ['Accepted ·', 'Verified ·', 'Acknowledged ·', 'Human follow-up</dt><dd>Unverified']) {
    assert.ok(receipt.body.includes(label));
  }
  assert.doesNotMatch(receipt.body, /private-inbox|Confirmed callback|Check office acknowledgment/);
  assert.ok(!receipt.body.includes(s.binding.deliveryDigest));
  assert.equal(s.writes, 0);
  await s.visit('/start', { ...sample, proof: (await s.visit('/prepare')).token });
  for (const page of ['/request', '/operations', '/sample']) {
    assert.doesNotMatch((await s.visit(page)).body, /Verified ·|Acknowledged ·|Accepted ·/);
  }
  assert.equal(s.queries.filter(sql => sql.includes(' OR ')).length, 2);
  assert.equal(s.writes, 1);
});

test('a reviewed inbox after response loss does not establish send acceptance or human acknowledgment', async () => {
  const s = proofWithMail();
  s.effects = [s.effects[0], s.effects[2]];
  s.pin();
  const response = await s.visit('/proof');
  assert.match(response.body, /Uncertain/);
  assert.match(response.body, /Verified ·/);
  assert.doesNotMatch(response.body, /Accepted ·|Acknowledged ·/);
  assert.equal(s.writes, 0);
});

test('an incomplete, future, changed or unreadable receipt fails closed without sending or falling back', async () => {
  for (const change of [
    s => { s.readFailure = true; },
    s => { s.effects = []; },
    s => { s.effects.pop(); },
    s => { s.effects[1] = s.effects[0]; },
    s => { s.effects[1].CONTENT += ' '; },
    s => { s.effects[1].ROWID = '900'; },
    s => { s.effects[2].SEAL = '0'.repeat(64); },
    s => { s.binding.deliveryDigest = 'a'.repeat(64); },
    s => { s.time -= 2000; },
  ]) {
    const s = proofWithMail();
    s.pin();
    change(s);
    const result = await s.visit('/proof');
    assert.equal(result.statusCode, 503);
    assert.doesNotMatch(result.body, /Verified ·|Acknowledged ·|private|No claim found/);
    assert.equal(s.writes, 0);
  }
});
