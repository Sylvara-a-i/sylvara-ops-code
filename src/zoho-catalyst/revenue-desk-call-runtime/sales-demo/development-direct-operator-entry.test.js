'use strict';

const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { Readable } = require('node:stream');
const { readFileSync } = require('node:fs');
const { compileFunction } = require('node:vm');
const test = require('node:test');
const { createDirectOperator } = require('./direct-operator');
const { tablet } = require('./direct-operator-fixture');
const { DIRECT_EVENTS, hash } = require('./visit-journal');
const { createDirectLeadClaims, createLeadClaims } = require('./lead-claims');
const { pairDirectTablet, resolveSavedLead, savedLeadDecision, directDecisions, directSelectionReference } = require('./lead-selection');
const { createVisitControl } = require('../direct-voice');
const { createOperatorClient } = require('../direct-voice/operator-link');
const { split } = require('../direct-voice/split-fixture');
const { fixture, unassignedVisit, disputed, finalNumber } = require('../direct-voice/test-fixture');

const base = '/server/demo_direct_operator';
const load = compileFunction(readFileSync(require.resolve('./development-direct-operator-entry'), 'utf8'),
  ['module', 'require', '__dirname', 'process', 'Date']);

// Only the private files, clock, SDK and HTTP transport are synthetic.
// Reload the entry on every request, preserving just the cookie and rows.
function mount(source, receive, grant) {
  const { job, ...binding } = source.host.binding;
  const { enabled, mode, now, mailFrom, qaMailbox, ...visit } = source.f.delivery;
  const settings = mode === 'qualification' ? { ...visit, mode } : { ...visit, mailFrom, qaMailbox };
  const auditor = { ...source.f.db.options.auditor, credential: { ...settings.reader.credential } };
  const config = { operator: { ...binding, ...job, target: 'demo_direct_operator' },
    displaySha256: hash('display'), controlSha256: hash('control') };
  const env = { ...source.host.env, SYLVARA_DIRECT_OPERATOR: 'enabled' };
  const versions = { node: '24.24.0' };
  const state = { display: 'display', control: 'control', config, env, versions, auditor, settings, actions: [], lookups: [] };
  const dependencies = { offline: true, async fetchImpl(url, options) {
    assert.equal(url, grant.url);
    const { action, payload } = JSON.parse(options.body);
    state.actions.push({ action, payload });
    const response = await receive(new Request(url, options));
    return Object.defineProperty(response, 'url', { value: url });
  } };
  function resolve(name) {
    if (name === 'node:fs') return { readFileSync: file =>
      Buffer.from(file.endsWith('private-lead-host.js') ? state.leadBytes :
        file.endsWith('private-visit-display.js') ? state.display : state.control) };
    if (name === './private-lead-host.js') return Object.freeze({ resolveSelection(scope, signal) {
      signal.throwIfAborted();
      if (scope.action === 'pair') {
        const { auditor, claimKey, timeoutMs } = state.selection;
        return Object.freeze({ enabled: true, auditor, claimKey, timeoutMs });
      }
      state.selections.push(scope);
      return state.selection;
    } });
    if (name === './lead-selection') return {
      pairDirectTablet, resolveSavedLead: input => resolveSavedLead(input, source.transport.ready),
    };
    if (name === 'zcatalyst-sdk-node') return { initialize: () => state.client() };
    if (name === './direct-operator-binding.json') return config;
    if (name === './private-visit-display.js') return Object.freeze({
      resolveDisplay(selector, signal) {
        signal.throwIfAborted();
        state.lookups.push(selector);
        return Object.freeze({ ...settings, effectAuditor: auditor });
      },
    });
    if (name === './private-visit-control.js') return Object.freeze({
      resolveControl(selector, signal) {
        signal.throwIfAborted();
        return Object.freeze({ selector, ...grant });
      },
    });
    if (name === './direct-operator') return { createDirectOperator(host, unused, options) {
      const transport = host.savedLead
        ? { ...source.transport, insertClaim: source.transport.insertVisit } : source.transport;
      return createDirectOperator(host, transport, options);
    } };
    if (name === '../direct-voice/operator-link') return {
      createOperatorClient: options => createOperatorClient(options, dependencies),
    };
    return require(name);
  }
  state.open = (url, proof) => {
    const entry = {};
    load(entry, resolve, __dirname, { env, versions }, { now });
    return source.open(url, proof, entry.exports);
  };
  return state;
}

function host(started, overrides, mode = 'alias') {
  const target = unassignedVisit(mode, started);
  const { f, options: assignment, offline } = target;
  const group = split(f);
  const voice = group.authority(overrides);
  const source = tablet(mode, null, false, { ...target, voice });
  const link = { url: 'https://authority.example.invalid/visit',
    credential: randomBytes(32).toString('hex'), timeoutMs: 3000 };
  const options = { enabled: true, assignment, voice, link };
  const deps = { offline: true, async insertAssignment(...args) {
    const result = await offline.insertAssignment(...args);
    source.rows.push(f.state.assigned);
    return result;
  } };
  const receive = createVisitControl(options, deps);
  const grant = { url: link.url, credential: link.credential, release: group.settings.release };
  return Object.assign(mount(source, receive, grant), { f, grant, group, source, options, deps, target, inserts: target.inserts });
}

for (const mode of ['alias', 'qualification']) test(mode + ' service check is private, explicit and visit-bound', async () => {
  let reads = 0;
  const app = host(undefined, { readRunningSettlement: async () => { reads++; return '77'; } }, mode);
  const { open, actions, f, grant, target, inserts } = app;
  const phoneOnly = /Phone-only visit\. No notification will be sent\./;
  const delivery = /Delivery test\. Check the notification status after hangup\./;
  const privateCue = /Phone-only visit|Delivery test|No notification will be sent|Check the notification status/;
  function checkPurpose(html) {
    assert.match(html, mode === 'qualification' ? phoneOnly : delivery);
    assert.doesNotMatch(html, mode === 'qualification' ? delivery : phoneOnly);
  }
  const endpoint = base + '/check-service';
  const setup = await open(base + '/request');
  assert.doesNotMatch(setup.html, /Check request service/);
  assert.doesNotMatch(setup.html, privateCue);
  const link = await open(base + '/assign-call', setup.assign);
  const waiting = await open(link.headers.Location);
  const inspect = /action="[^"]+\/check-service"[^>]*>[\s\S]*?name="proof" value="([a-f0-9]{64})"/.exec(waiting.html)?.[1];
  assert.ok(inspect);
  assert.match(waiting.html, /Check request service/);
  checkPurpose(waiting.html);
  assert.equal((await open(endpoint)).statusCode, 404);
  for (const wrong of [waiting.stop, setup.assign, waiting.refresh.split('/').at(-1)]) {
    assert.equal((await open(endpoint, wrong)).statusCode, 409);
  }
  assert.equal((await open(base + '/stop', inspect)).statusCode, 409);
  const clean = await open(waiting.display);
  assert.doesNotMatch(clean.html, /request service|do not redial|check-service/i);
  assert.doesNotMatch(clean.html, privateCue);
  assert.equal(actions.length, 1);
  const held = await open(endpoint, inspect);
  assert.match(held.html, /Request service unconfirmed/);
  checkPurpose(held.html);
  assert.ok(held.stop && held.refresh);
  assert.equal(reads, 0);
  const { journal, permit } = target;
  const attempt = journal.seal('settlement', grant.release, '77');
  assert.ok(await journal.claim('settlement', permit, attempt, AbortSignal.timeout(2000)));
  const before = [...f.db.rows];
  const checked = await open(endpoint, inspect);
  assert.match(checked.html, /Request service was running for this visit/);
  checkPurpose(checked.html);
  assert.match(checked.html, /time remaining/);
  assert.match(checked.html, /do not redial/i);
  assert.doesNotMatch(checked.html, /ready to call|ready for a call|routing verified|Received by Sylvara/i);
  assert.deepEqual([...f.db.rows], before);
  assert.equal(reads, 1);
  assert.deepEqual(actions.map(row => row.action), ['assignVisit', 'inspectVisit', 'inspectVisit']);
  const refreshed = await open(waiting.refresh);
  assert.doesNotMatch(refreshed.html, /was running/);
  checkPurpose(refreshed.html);
  await f.post('inbound');
  const arrived = await open(endpoint, inspect);
  assert.match(arrived.html, /Call received\. Do not redial/);
  assert.doesNotMatch(arrived.html, privateCue);
  assert.doesNotMatch(arrived.html, /check-service|was running/);
  assert.equal(actions.length, 3);
  assert.equal(inserts.length, 1);
  assert.equal(f.state.requests.length + f.state.messages.length, 0);
  assert.ok(arrived.stop);
  assert.equal((await open(base + '/stop', arrived.stop)).statusCode, 303);
  assert.equal((await open(endpoint, inspect)).statusCode, 409);
  assert.equal(reads, 1);
});

test('a late service result cannot survive Stop or a failed independent operator check', async () => {
  for (const closed of [false, true]) {
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    const { open, f, target, grant, actions } = host(undefined, { async readRunningSettlement() {
      started.resolve('reading');
      await release.promise;
      return '77';
    } });
    const link = await open(base + '/assign-call', (await open(base + '/request')).assign);
    const waiting = await open(link.headers.Location);
    const inspect = /action="[^"]+\/check-service"[^>]*>[\s\S]*?name="proof" value="([a-f0-9]{64})"/.exec(waiting.html)?.[1];
    const { journal, permit } = target;
    assert.ok(await journal.claim('settlement', permit, journal.seal('settlement', grant.release, '77'),
      AbortSignal.timeout(2000)));
    const pending = open(base + '/check-service', inspect);
    try {
      assert.equal(await Promise.race([started.promise, pending]), 'reading');
      if (closed) assert.equal((await open(base + '/stop', waiting.stop)).statusCode, 303);
      else f.state.approval = false;
    } finally { release.resolve(); }
    const result = await pending;
    assert.doesNotMatch(result.html, /was running|check-service|Confirmed callback|Phone-only visit|Delivery test/);
    if (closed) {
      assert.equal(result.statusCode, 409);
      assert.doesNotMatch(result.html, /Harbor Plumbing/);
    } else {
      assert.match(result.html, /on hold/);
      assert.ok(result.stop);
    }
    assert.equal(actions.filter(row => row.action === 'inspectVisit').length, 1);
    assert.equal(f.state.requests.length + f.state.messages.length, 0);
  }
});

test('a phone-only operator shows one corrected request without any Mail approval or receipt', async () => {
  const source = tablet('qualification');
  const { f } = source;
  const { open, settings } = mount(source);
  const waiting = await open(base + '/request');
  assert.match(waiting.html, /Check for request/);
  const voice = await f.corrected();
  await f.close();
  await f.hangup();
  assert.equal(await voice.settle(), 'stored');
  assert.throws(() => f.sender());
  for (const url of [waiting.refresh, waiting.display]) {
    const view = await open(url);
    assert.match(view.html, /Slow drain/);
    assert.match(view.html, /New customer/);
    assert.match(view.html, /Confirmed callback number<\/dt><dd>\+1/);
    assert.doesNotMatch(view.html, /Phone-only visit|Delivery test/);
    assert.ok(view.html.includes(finalNumber) && !view.html.includes(disputed));
    assert.match(view.html, /Mail submission[\s\S]*Not sent/);
    assert.doesNotMatch(view.html, /Received by Sylvara|Awaiting receipt|Check for update|Check inbox|check-office/);
  }
  // Changing the display role cannot grant this old request a mailbox.
  settings.qaMailbox = f.delivery.qaMailbox;
  settings.mailFrom = f.delivery.mailFrom;
  assert.doesNotMatch((await open(waiting.display)).html, /Slow drain/);
  delete settings.mode;
  assert.doesNotMatch((await open(waiting.display)).html, /Slow drain/);
  assert.deepEqual([f.count('request'), f.count('notification'), f.state.messages.length], [1, 0, 0]);
});

test('entry needs explicit Development, the patched runtime and distinct pins before reading the operator', async () => {
  const source = tablet();
  const { open, env, versions, config, lookups, actions } = mount(source);
  for (const [section, key, value] of [
    [env, 'SYLVARA_DIRECT_OPERATOR', undefined], [env, 'X_ZOHO_CATALYST_ENVIRONMENT', 'Production'],
    [versions, 'node', '24.22.0'], [config, 'controlSha256', config.displaySha256],
    [config.operator, 'target', 'demo_operator'],
  ]) {
    const original = section[key];
    section[key] = value;
    const denied = await open(base);
    assert.equal(denied.statusCode, 503);
    assert.equal(denied.headers['Cache-Control'], 'no-store');
    section[key] = original;
  }
  assert.deepEqual(source.scopes, []);
  source.user.user_id = '100';
  assert.equal((await open(base + '/prepare')).statusCode, 403);
  source.user.user_id = '99';
  assert.equal((await open(base + '/sample')).statusCode, 200);
  assert.deepEqual(source.scopes, ['user', 'user']);
  assert.deepEqual([actions, lookups], [[], []]);
});

test('practice and direct visits on one project keep independent heads, links, Stop and recovery', async () => {
  const practice = tablet();
  const direct = tablet();
  const app = mount(direct);
  // The operator and first predecessor key intentionally match. Simulate a
  // single Catalyst project with separate unique constraints on each table.
  const tables = { DemoOperatorEventsV1: practice, DemoDirectVisitsV1: direct };
  const queries = [];
  let unavailable = false;
  for (const [table, source] of Object.entries(tables)) {
    source.rows.length = 0;
    const initialize = source.transport.initialize;
    source.transport.initialize = (req, options) => {
      const client = initialize(req, options);
      if (options.scope === 'user') return client;
      const read = client.zcql;
      client.zcql = () => ({ executeZCQLQuery(sql) {
        const actual = / FROM (\w+) WHERE /.exec(sql)?.[1];
        queries.push([table, actual]);
        assert.equal(actual, table);
        if (unavailable && actual === 'DemoDirectVisitsV1') throw new Error('Direct journal unavailable');
        return read().executeZCQLQuery(sql).map(row => ({ [actual]: row }));
      } });
      return client;
    };
  }
  const { handle } = require('./development-operator');
  const legacy = (url, proof) => practice.open(url, proof, (req, res) =>
    handle(req, res, { ...practice.transport, binding: practice.host.binding,
      env: practice.host.env, now: practice.host.now }));
  const start = async (open, companyName) => {
    const page = await open('/prepare');
    const started = await open('/start', { proof: page.proof, companyName, hours: 'Mon-Fri 8 AM-5 PM CT',
      preset: 'drain', services: 'Drains', serviceArea: '00010' });
    assert.equal(started.statusCode, 303);
    return open(started.headers.Location);
  };
  const prior = await start(legacy, 'First Plumbing');
  const active = await start(app.open, 'Second Plumbing');
  assert.equal(practice.rows[0].OPERATION_KEY, direct.rows[0].OPERATION_KEY);
  assert.notEqual(practice.rows[0].REVISION_KEY, direct.rows[0].REVISION_KEY);
  assert.match(active.html, /Second Plumbing/);
  assert.doesNotMatch(active.html, /First Plumbing/);
  assert.equal((await legacy('/stop', active.stop)).statusCode, 409);
  unavailable = true;
  const held = await app.open('/request');
  assert.equal(held.statusCode, 503);
  assert.doesNotMatch(held.html, /First Plumbing|Second Plumbing/);
  assert.match((await legacy('/request')).html, /First Plumbing/);
  unavailable = false;
  assert.equal((await legacy('/stop', prior.stop)).statusCode, 303);
  assert.deepEqual([practice.rows.length, direct.rows.length], [2, 1]);
  const request = await app.open('/request');
  assert.match(request.html, /Second Plumbing/);
  assert.ok(request.assign && !prior.assign);
  assert.ok(queries.length > 10 && queries.every(([expected, actual]) => expected === actual));
});

test('a separate command service is mandatory and an unverified release cannot assign', async () => {
  const { options, deps, group, open, grant, inserts, actions } = host();
  assert.equal(createVisitControl(), undefined);
  for (const field of ['url', 'credential']) {
    const link = { ...options.link, [field]: group.settings.link[field] };
    assert.throws(() => createVisitControl({ ...options, link }, deps));
  }
  for (const voice of [{ ...options.voice }, group.f.voice(), split(fixture('b')).authority()]) {
    assert.throws(() => createVisitControl({ ...options, voice }, deps));
  }
  const page = await open(base + '/request');
  grant.release = hash('unverified release');
  assert.equal((await open(base + '/assign-call', page.assign)).statusCode, 409);
  assert.equal(actions.length, 1);
  assert.equal(inserts.length, 0);
});

test('a cold signed Start reaches one split call, corrected display, verified arrival and independent Stop', async () => {
  const first = tablet();
  first.rows.length = 0;
  first.state.at -= 18005;
  const initial = mount(first);
  const prepare = await initial.open(base);
  first.state.at += 18000;
  const start = await initial.open(base + '/start', { proof: prepare.proof, companyName: 'Harbor Plumbing',
    hours: 'Mon-Fri 8 AM-5 PM CT', preset: 'drain', services: 'Drains', serviceArea: '00010' });
  assert.equal(start.statusCode, 303);
  assert.equal(first.rows.length, 1);
  assert.deepEqual([initial.lookups, initial.actions], [[], []]);

  const app = host(structuredClone(first.rows[0]));
  const { f, group, open, actions, lookups, inserts, options, auditor } = app;
  const page = await open(base + '/request');
  assert.ok(page.assign);
  const link = await open(base + '/assign-call', page.assign);
  assert.equal(link.statusCode, 303);
  assert.equal((await open(base + '/assign-call', page.assign)).statusCode, 409);
  assert.equal(inserts.length, 1);
  const waiting = await open(link.headers.Location);
  assert.match(waiting.html, /Check for request/);
  assert.doesNotMatch(waiting.html, /Received by Sylvara/);
  await group.dial();
  const live = group.render();
  await group.incoming(live);
  await group.screen();
  f.state.at += 3000;
  assert.equal(await f.tool(1, false, { callback_number: disputed, callback_confirmed: false }), 'received');
  f.state.at += 7000;
  assert.equal(await f.tool(2, true, { customer_type: 'existing' }), 'received');
  f.state.at += 10000;
  await f.hangup();
  await f.close();
  assert.equal(await options.voice.settle(), 'stored');
  assert.equal(await f.dispatch(), 'accepted');
  const request = await open(waiting.refresh);
  assert.match(request.html, /Slow drain/);
  assert.match(request.html, /Existing customer/);
  assert.doesNotMatch(request.html, /New customer|Phone-only visit|Delivery test/);
  assert.doesNotMatch(request.html, /Received by Sylvara/);
  assert.match(request.html, /Demo mailbox<\/dt><dd>Awaiting receipt as of/);
  assert.match(request.html, /Office inbox receipt<\/dt><dd>Unverified/);
  f.state.at += 11000;
  assert.equal(await f.receive(), f.state.at);
  const refreshed = await open(waiting.refresh);
  assert.match(refreshed.html, /Received by Sylvara[\s\S]*Office inbox receipt<\/dt><dd>Unverified/);
  assert.doesNotMatch(refreshed.html, /Awaiting receipt|Check for update|<dt>Inbox receipt/);
  const display = await open(waiting.display);
  assert.match(display.html, /Received by Sylvara/);
  assert.match(display.html, /Existing customer/);
  assert.doesNotMatch(display.html, /New customer|Phone-only visit|Delivery test/);
  assert.ok(display.html.includes(finalNumber) && !display.html.includes(disputed));
  assert.doesNotMatch(display.html, /<form|assign-call|@example\.invalid|synthetic-workflow/);
  assert.ok(lookups.length && lookups.every(item => item.revision === first.rows[0].REVISION_KEY));
  const sample = await open(base + '/sample');
  assert.match(sample.html, /Sample Seven-Day Report/);
  assert.ok(!sample.html.includes(finalNumber));

  const credential = auditor.credential;
  f.db.state.onRead = () => { auditor.credential = { ...credential }; };
  assert.doesNotMatch((await open(waiting.display)).html, /Received by Sylvara|Slow drain/);
  delete f.db.state.onRead;
  auditor.credential = f.delivery.reader.credential;
  assert.doesNotMatch((await open(waiting.display)).html, /Received by Sylvara|Slow drain/);
  auditor.credential = credential;
  app.display = 'unverified adapter';
  const failed = await open(base + '/request');
  assert.ok(failed.stop);
  assert.match(failed.html, /Request verification on hold/);
  assert.ok(!failed.html.includes(finalNumber));
  assert.doesNotMatch(failed.html, /Received by Sylvara|Slow drain/);
  const stopped = await open(base + '/stop', failed.stop);
  assert.equal(stopped.statusCode, 303);
  assert.match((await open(stopped.headers.Location)).html, /Restoration pending/);
  assert.doesNotMatch((await open(waiting.display)).html, /Harbor Plumbing|Slow drain/);
  assert.deepEqual(actions, ['assignVisit', 'stopVisit'].map(action => ({ action, payload: f.delivery.selector })));
  assert.deepEqual([f.count('request'), f.count('notification'), f.state.messages.length], [1, 1, 1]);
});

const plumbingStart = { companyName: 'Harbor Plumbing LLC', hours: 'Mon-Fri 8 AM-5 PM CT',
  preset: 'drain', services: 'Drains, Fixtures', serviceArea: '00010, 00011' };

// Keep the actual mounted operator, private cookie and separate journal.
// Only the CRM snapshots, project SDK and already reviewed host are synthetic.
async function selectedLead(paired = true) {
  const source = tablet();
  const t = mount(source);
  const { config, env, open } = t;
  const { projectId, operatorDigest: operator } = config.operator;
  const { rows, user, transport } = source;
  rows.length = 0;
  const selectionKey = hash('selection');
  const claimKey = hash('claims');
  t.reads = [];
  t.selections = [];
  t.tables = new Set();
  t.rows = rows;
  t.source = source;
  t.clock = source.host.now;
  t.leadBytes = 'private selection';
  env.SYLVARA_DIRECT_SAVED_LEAD = 'enabled';
  config.savedLead = { hostSha256: hash(t.leadBytes), receiptKeySha256: hash(source.f.delivery.keySecret),
    selectionKeySha256: hash(selectionKey) };
  const landing = await open(base + '/prepare');
  assert.equal(landing.statusCode, 200);
  t.reviewPath = /href="([^"]+)">Review saved Lead/.exec(landing.html)[1];
  const key = /^__Host-sylvara-direct-visit=([a-f0-9]{64});/.exec(landing.headers['Set-Cookie'])[1];
  const at = source.host.now();
  const fields = { Company: 'Harbor Plumbing, LLC', Normal_Business_Hours: plumbingStart.hours,
    Services_Handled: ['Drain Cleaning', 'Sewer Service', 'Fixtures & Faucets'], Primary_Service_Area: '00010; 00011' };
  const saved = { target: { orgHash: hash('711223344'), module: 'Leads', leadId: '1010101010' },
    modifiedTime: '2025-03-09T00:00:00+00:00', fields, environment: 'sandbox', eligible: true, unconverted: true };
  const predecessor = hash('visit-v1:' + operator);
  const browser = hash(JSON.stringify(['direct-tablet-browser/1', projectId, operator, predecessor, user.user_id, key]));
  const launch = { projectId, operator, browser, predecessor, launchKey: hash('selected'), environment: 'Development',
    crmEnvironment: 'sandbox', synthetic: true, automationContained: true, schemaVerified: true,
    issuedAt: at, expiresAt: at + 900000, serviceChoices: fields.Services_Handled.slice(), saved };
  const review = { launch, owner: '00000000-0000-4000-8000-000000000023' };
  t.client = () => ({
    config: Object.freeze({ projectId, environment: 'Development' }),
    credential: { strictScope: true, getCurrentUser: () => 'admin' },
    zcql: () => ({ executeZCQLQuery(sql) {
      t.onLookup?.(sql);
      const journal = /FROM (\w+)/.exec(sql)[1];
      t.tables.add(journal);
      if (sql.includes("EVENT_KIND = 'visit' ORDER BY")) {
        return rows.filter(row => row.EVENT_KIND === 'visit').slice(-1).map(row => ({ [journal]: { ...row } }));
      }
      const filters = [...sql.matchAll(/(OPERATION_KEY|REVISION_KEY) (?:= ('[a-f0-9]{64}')|IN \(([^)]+)\))/g)];
      return rows.filter(row => filters.some(([, name, one, list]) =>
        (one ?? list).split(',').includes("'" + row[name] + "'")))
        .map(row => ({ [journal]: { ...row } }));
    } }),
  });
  const auditor = t.client();
  t.selection = Object.freeze({ enabled: true, review, auditor, claimKey, selectionKey,
    keySecret: hash('business'), timeoutMs: 1000, authorize: () => !t.revoked,
    read(target) { t.reads.push(target); return saved; },
    audit(target) { t.reads.push(target); return t.fresh ?? saved; } });
  const claims = { enabled: true, env, projectId, auditor, writer: t.client(), keySecret: claimKey, timeoutMs: 1000 };
  const insert = (ref, row) => transport.insertVisit(ref, row);
  t.decide = (action, store = createDirectLeadClaims) => store(claims, { ready: transport.ready, insert })
    .reserve(store === createLeadClaims ? savedLeadDecision(review, selectionKey, action)
      : directDecisions(review, selectionKey)[action === 'select' ? 'selected' : 'veto']);
  const pair = /name="pair" value="([a-f0-9]{64})"/.exec(landing.html)[1];
  t.connect = (proof = pair) => open(base + '/pair', { pair: proof });
  if (paired) {
    const receipt = await t.connect();
    assert.equal(receipt.statusCode, 200);
    assert.match(receipt.html, /Paired for this visit/);
    assert.ok(!receipt.html.includes(key) && !receipt.html.includes(browser));
  }
  t.prepare = async () => {
    const reviewed = await open(t.reviewPath);
    assert.equal(reviewed.statusCode, 303, reviewed.html);
    assert.match(reviewed.headers.Location, /^\/server\/demo_direct_operator\/lead-prepare\/[a-f0-9]{64}$/);
    const prepared = await open(reviewed.headers.Location);
    assert.equal(prepared.statusCode, 200, prepared.html);
    assert.match(prepared.html, /value="Harbor Plumbing LLC" readonly/);
    for (const detail of [plumbingStart.services, plumbingStart.serviceArea, plumbingStart.hours, 'Sewer Service']) {
      assert.ok(prepared.html.includes(detail));
    }
    return prepared;
  };
  return t;
}

test('the direct mount reopens the same approved company and starts a single personalized visit', async () => {
  const t = await selectedLead();
  assert.deepEqual([t.selections, t.reads], [[], []]);
  assert.equal(await t.decide('select'), 'inserted');
  const prepared = await t.prepare();
  const start = { ...plumbingStart, proof: prepared.proof };
  const started = await t.open(base + '/start', start);
  assert.equal(started.statusCode, 303);
  assert.equal((await t.open(base + '/start', start)).statusCode, 409);
  const visits = t.rows.filter(row => row.EVENT_KIND === 'visit');
  assert.equal(visits.length, 1);
  assert.equal(JSON.parse(visits[0].CONTENT).source, 'selected');
  assert.equal(JSON.parse(visits[0].CONTENT).visit.companyName, start.companyName);
  assert.equal(t.rows.filter(row => row.EVENT_KIND === 'lead_claim').length, 3);
  assert.deepEqual([...t.tables], [DIRECT_EVENTS]);
  assert.deepEqual(t.selections.map(item => item.action), ['lead-review', 'lead-prepare', 'start']);
  const { target } = t.selection.review.launch.saved;
  assert.ok(t.reads.length >= 8 && t.reads.every(value => value.leadId === target.leadId));
  const count = t.reads.length;
  t.leadBytes = 'offline';
  const request = await t.open(started.headers.Location);
  assert.equal(request.statusCode, 200);
  const clean = await t.open(request.display);
  const manage = await t.open(base + '/prepare');
  assert.equal((await t.open(base + '/stop', manage.stop ?? manage.proof)).statusCode, 303);
  assert.equal(t.reads.length, count);
  assert.equal(t.selections.length, 3);
  assert.match(request.html, /data-trial-plan/);
  assert.match(request.html, /Plan the free test/);
  assert.doesNotMatch(request.html, /action="[^"]*lead-continue"/);
  assert.doesNotMatch(clean.html, /Sewer Service|lead-review|lead-continue|Review saved Lead|Plan the free test/);
  assert.doesNotMatch(manage.html, /Plan the free test/);
  for (const value of [target.leadId, target.orgHash, t.selection.review.launch.browser]) {
    assert.ok(!JSON.stringify([t.reviewPath, prepared, started, request, clean, t.rows.slice(1)]).includes(value));
  }
  assert.ok(!t.rows[0].CONTENT.includes(target.leadId) && !t.rows[0].CONTENT.includes(target.orgHash));
  assert.deepEqual(t.actions, []);
});

test('a genuine personalized Start checks plumbing fit before any further Lead lookup', async () => {
  const t = await selectedLead();
  await t.decide('select');
  const { proof } = await t.prepare();
  for (const changes of [{ preset: 'garage', services: 'Garage doors' }, { hours: 'Dispatch in 5 minutes' },
    { preset: 'heater' }, { services: 'Drains, Heating' }, { services: 'Drains, Drains' }]) {
    const rejected = await t.open(base + '/start', { ...plumbingStart, ...changes, proof });
    assert.equal(rejected.statusCode, 400);
    assert.doesNotMatch(rejected.html, /Harbor Plumbing|Dispatch in 5 minutes|<form|<input|<script/);
  }
  assert.deepEqual(t.selections.map(item => item.action), ['lead-review', 'lead-prepare']);
  assert.equal(t.rows.length, 2);
});

test('a stale or withdrawn saved Lead and a changed company cannot enter the direct journal', async () => {
  for (const fault of ['stale', 'withdrawn', 'company', 'truncated']) {
    const t = await selectedLead();
    await t.decide('select');
    const { proof } = await t.prepare();
    const values = { ...plumbingStart, proof };
    if (fault === 'stale') t.fresh = { ...t.selection.review.launch.saved, unconverted: false };
    if (fault === 'withdrawn') await t.decide('withdraw');
    if (fault === 'company') values.companyName = 'Meadow Plumbing';
    if (fault === 'truncated') values.proof = proof.slice(0, 78);
    assert.equal((await t.open(base + '/start', values)).statusCode, 409, fault);
    assert.ok(t.rows.every(row => row.EVENT_KIND === 'lead_claim'));
  }
});

test('a practice selection, a disabled host and drifted role pins never supply a direct prefill', async () => {
  const t = await selectedLead();
  assert.equal(await t.decide('select', createLeadClaims), 'inserted');
  assert.equal((await t.open(t.reviewPath)).statusCode, 409);
  // Even a copied practice claim cannot occupy the direct decision slot.
  assert.equal(await t.decide('select'), 'inserted');
  const pins = t.config.savedLead;
  for (const [object, key, value, status] of [
    [t.env, 'SYLVARA_DIRECT_SAVED_LEAD', undefined, 409],
    [t, 'leadBytes', 'changed', 409],
    [pins, 'selectionKeySha256', hash('changed'), 409],
    [pins, 'receiptKeySha256', hash(t.selection.claimKey), 409],
    [pins, 'form1HostSha256', hash('issuer'), 503],
    [pins, 'selectionKeySha256', t.config.controlSha256, 503],
  ]) {
    const original = object[key];
    object[key] = value;
    assert.equal((await t.open(t.reviewPath)).statusCode, status, key);
    if (original === undefined) delete object[key];
    else object[key] = original;
  }
  assert.deepEqual(t.reads, []);
});

// Run the CRM request and tablet over the same direct journal. No real
// connection, environment, browser session or CRM record is available here.
function button(t) {
  const loadSelection = compileFunction(readFileSync(require.resolve('./development-direct-selection-entry'), 'utf8'),
    ['module', 'require', 'process', 'Date', 'performance']);
  const { origin, projectId } = t.config.operator;
  const identity = { user_id: '208', status: 'ACTIVE', is_confirmed: true, role_details: { role_name: 'App User' } };
  const { review, read, audit, authorize, auditor, claimKey, selectionKey } = t.selection;
  const { operator, saved } = review.launch;
  const organizationId = '711223344', userId = '55555';
  const body = { crmModule: 'Leads', recordId: saved.target.leadId, organizationId, userId };
  const binding = { origin, projectId, sourceRevision: 'a'.repeat(40) };
  const source = Object.freeze({ origin, sourceRevision: binding.sourceRevision, operator, auditor, read, audit,
    authorize, claimKey, selectionKey, timeoutMs: 1000, orgHash: hash(organizationId),
    connectionSubjectDigest: hash(JSON.stringify(['crm-demo-connection/1', projectId, identity.user_id])),
    crmUserDigest: hash(JSON.stringify([organizationId, userId])),
    readReview(query, signal) {
      signal.throwIfAborted();
      t.pairReads++;
      if (t.pair) return t.pair(query, t.pairReads);
      return [review];
    } });
  const initialize = (request, { scope }) => ({
    config: { projectId, environment: 'Development', projectKey: 'synthetic' },
    credential: { strictScope: true, getCurrentUser: () => scope, getCurrentUserType: () => scope },
    userManagement: () => ({ getCurrentUser: () => identity }), authenticateRequest() {}, datastore() {},
  });
  t.pairReads = t.reservations = 0;
  const env = { ...t.env, SYLVARA_DIRECT_SELECT: 'enabled' };
  const entry = {};
  loadSelection(entry, name => {
    if (name === 'zcatalyst-sdk-node') return { initialize };
    if (name === './catalyst-insert') return { developmentSdkReady: () => true };
    if (name === './development-private-source') return { loadPrivateSource(role) {
      assert.equal(role, 'demo_direct_select');
      return { binding, host: { resolveLeadAction: () => source } };
    } };
    if (name === './lead-claims') return { createDirectLeadClaims: (settings, transport) =>
      createDirectLeadClaims(settings, { ...transport, insert(_, row) {
        t.reservations++;
        if (t.rows.some(old => old.OPERATION_KEY === row.OPERATION_KEY || old.REVISION_KEY === row.REVISION_KEY)) {
          return 'duplicate';
        }
        t.rows.push({ ROWID: String(t.rows.length + 1), ...row });
        if (t.onReserve) t.onReserve();
        return 'success';
      } }) };
    return require(name);
  }, { env, versions: t.versions }, { now: t.clock }, { now: () => t.elapsed ?? 0 });
  async function send({ data = JSON.stringify(body), url = '/server/demo_direct_select', extra = {} } = {}) {
    const headers = { host: new URL(origin).host, 'x-zc-projectid': projectId,
      'x-zc-environment': 'Development', 'content-type': 'application/json', ...extra };
    const req = Object.assign(Readable.from([Buffer.from(data)]), { url, method: 'POST', headers,
      headersDistinct: Object.fromEntries(Object.entries(headers).map(([key, value]) => [key, [value]])) });
    const res = { headers: {}, setHeader(key, value) { this.headers[key] = value; }, end(value) { this.body = value; } };
    await entry.exports(req, res);
    assert.equal(res.headers['Cache-Control'], 'no-store');
    assert.equal(res.headers['Content-Type'], 'text/plain; charset=utf-8');
    assert.equal(res.body, res.statusCode === 200 ? 'selected' : 'unconfirmed');
    return res.statusCode;
  }
  return { send, body, identity, env, review };
}

test('only the original authenticated tablet can pair and receive a selection on its idle revision', async () => {
  const t = await selectedLead(false);
  const { send } = button(t);
  assert.equal(await send(), 409);
  assert.equal((await t.connect(hash('wrong'))).statusCode, 409);
  assert.equal((await t.open(base + '/pair')).statusCode, 404);
  assert.equal(t.rows.length, 0);
  assert.equal((await t.connect()).statusCode, 200);
  assert.equal((await t.connect()).statusCode, 200);
  assert.equal(t.rows.length, 1);
  assert.deepEqual(t.reads, []);
  const other = await selectedLead(false);
  other.rows.push({ ...t.rows[0] });
  assert.equal((await other.connect()).statusCode, 409);
  assert.equal(await button(other).send(), 409);
  assert.equal(other.rows.length, 1);
  assert.equal(await send(), 200);
  other.rows.push({ ...t.rows[1] });
  assert.equal((await other.open(other.reviewPath)).statusCode, 409);
  assert.equal(other.reads.length, 0);
});

function replacement(t, id) {
  const original = t.selection.review;
  const expired = [...(original.expired ?? []), directSelectionReference(original)];
  const issuedAt = original.launch.expiresAt;
  t.source.state.at = issuedAt;
  const launch = structuredClone(original.launch);
  Object.assign(launch, { issuedAt, expiresAt: issuedAt + 900000, launchKey: hash('new selection ' + id) });
  launch.saved.target.leadId = String(2020202000 + id);
  launch.saved.fields.Company = 'Pine Service ' + id;
  const review = { owner: '00000000-0000-4000-8000-' + String(id).padStart(12, '0'), launch, expired };
  t.selection = Object.freeze({ ...t.selection, review, read: () => launch.saved, audit: () => launch.saved });
  return review;
}

test('a fresh approval can replace expired unused selections without starting a fictional visit', async () => {
  const t = await selectedLead();
  const original = button(t);
  assert.equal(await original.send(), 200);
  const { proof } = await t.prepare();
  const firstRows = structuredClone(t.rows);
  for (const id of [1, 2]) {
    const { expired } = replacement(t, id);
    assert.ok(!JSON.stringify(expired).includes('Plumbing'));
    const action = button(t);
    assert.equal(await action.send(), 200);
    assert.equal(await action.send(), 200);
    assert.equal(t.reservations, 1);
    assert.deepEqual(t.rows.slice(0, 2), firstRows);
  }
  assert.equal(await original.send(), 409);
  assert.equal((await t.open(base + '/start', { ...plumbingStart, proof })).statusCode, 409);
  assert.ok(t.rows.every(row => row.EVENT_KIND === 'lead_claim'));
  assert.doesNotMatch(JSON.stringify(t.rows), /Plumbing|Pine Service/);
  const review = await t.open(t.reviewPath);
  assert.equal(review.statusCode, 303);
  const prepared = await t.open(review.headers.Location);
  assert.match(prepared.html, /value="Pine Service 2" readonly/);
  assert.doesNotMatch(prepared.html, /Harbor Plumbing|Pine Service 1/);
  const started = await t.open(base + '/start', { ...plumbingStart, proof: prepared.proof, companyName: 'Pine Service 2' });
  assert.equal(started.statusCode, 303);
  assert.equal(t.rows.filter(row => row.EVENT_KIND === 'visit').length, 1);
  assert.deepEqual(t.actions, []);
});

test('an expired selection never excuses a missing, competing, vetoed or spent decision', async () => {
  for (const fault of ['missing', 'changed', 'overlap', 'reused launch', 'reused owner', 'veto', 'spent', 'competing']) {
    const t = await selectedLead();
    const action = button(t);
    assert.equal(await action.send(), 200);
    if (fault === 'veto') await t.decide('withdraw');
    if (fault === 'spent') {
      const { proof } = await t.prepare();
      const insert = t.source.transport.insertVisit;
      t.source.transport.insertVisit = (target, row) => {
        if (row.EVENT_KIND === 'visit') throw Error('no acknowledgment');
        return insert(target, row);
      };
      assert.equal((await t.open(base + '/start', { ...plumbingStart, proof })).statusCode, 503);
      assert.equal(t.rows.length, 3);
    }
    const next = replacement(t, 1);
    if (fault === 'missing') t.rows.pop();
    if (fault === 'changed') next.expired[0] = { ...next.expired[0], digest: hash('other') };
    if (fault === 'overlap') next.launch.issuedAt--;
    if (fault === 'reused launch') next.launch.launchKey = next.expired[0].launchKey;
    if (fault === 'reused owner') next.owner = next.expired[0].owner;
    if (fault === 'competing') {
      assert.equal(await button(t).send(), 200);
      next.launch.launchKey = hash('competing');
    }
    const rows = structuredClone(t.rows);
    assert.equal(await button(t).send(), 409, fault);
    assert.equal(t.reservations, 0, fault);
    assert.deepEqual(t.rows, rows);
  }
});

test('a direct Start rechecks the saved selection before both the claim and journal write', async () => {
  for (const phase of ['claim', 'visit']) for (const change of ['expired', 'disabled']) {
    const t = await selectedLead();
    assert.equal(await button(t).send(), 200);
    const { proof } = await t.prepare();
    let changed = false;
    function invalidate() {
      changed = true;
      if (change === 'expired') t.source.state.at = t.selection.review.launch.expiresAt;
      else delete t.env.SYLVARA_DIRECT_SAVED_LEAD;
    }
    if (phase === 'claim') {
      t.onLookup = sql => {
        if (sql.includes('WHERE OPERATION_KEY = ') && sql.includes(' OR REVISION_KEY = ')) invalidate();
      };
    } else {
      const insert = t.source.transport.insertVisit;
      t.source.transport.insertVisit = (target, row, beforeWrite) => {
        if (row.EVENT_KIND === 'visit') {
          invalidate();
          beforeWrite();
        }
        return insert(target, row);
      };
    }
    const result = await t.open(base + '/start', { ...plumbingStart, proof });
    assert.equal(changed, true);
    assert.equal(t.rows.filter(row => row.EVENT_KIND === 'visit').length, 0);
    assert.equal(t.rows.length, phase === 'visit' ? 3 : 2);
    assert.ok([409, 503].includes(result.statusCode));
  }
});

test('the independent journal cannot reuse one row identity for both pairing and selection', async () => {
  const t = await selectedLead();
  const { send } = button(t);
  assert.equal(await send(), 200);
  t.rows[1].ROWID = t.rows[0].ROWID;
  assert.equal(await send(), 409);
  assert.equal((await t.open(t.reviewPath)).statusCode, 409);
  assert.equal(t.reservations, 1);
});

test('the CRM action checks its full time budget even if a timer callback is late', async () => {
  for (const phase of ['review', 'reservation']) {
    const t = await selectedLead();
    const { send, review } = button(t);
    const expire = () => { t.elapsed = 12000; };
    if (phase === 'review') t.pair = () => { expire(); return [review]; };
    else t.onReserve = expire;
    assert.equal(await send(), 409);
    assert.equal(t.reservations, phase === 'review' ? 0 : 1);
  }
});

test('Run demo selects the reviewed record once, then only the prepaired tablet can start', async () => {
  const t = await selectedLead();
  const { send } = button(t);
  t.onReserve = () => { throw new Error('lost acknowledgment'); };
  assert.equal(await send(), 200);
  assert.equal(await send({ url: '/' }), 200);
  assert.equal(t.reservations, 1);
  assert.equal(t.rows.length, 2);
  assert.equal(t.rows[0].EVENT_KIND, 'lead_claim');
  const prepared = await t.prepare();
  const start = await t.open(base + '/start', { ...plumbingStart, proof: prepared.proof });
  assert.equal(start.statusCode, 303);
  assert.equal(await send(), 409);
  assert.equal(t.reservations, 1);
  assert.equal(t.rows.filter(row => row.EVENT_KIND === 'visit').length, 1);
  assert.deepEqual([...t.tables], [DIRECT_EVENTS]);
  assert.deepEqual(t.actions, []);
});

test('CRM action denies an ambiguous pairing, changed Lead, withdrawal or selection lost during readback', async () => {
  for (const issue of ['two tablets', 'mixed', 'changed', 'veto', 'another start', 'switch tablet', 'withdrawn']) {
    const t = await selectedLead();
    const { send, review } = button(t);
    if (issue === 'two tablets') t.pair = () => [review, review];
    if (issue === 'mixed') t.pair = () => {
      const other = structuredClone(review);
      other.launch.saved.target.leadId = '2020202020';
      return [other];
    };
    if (issue === 'changed') t.fresh = { ...review.launch.saved, eligible: false };
    if (issue === 'veto') await t.decide('withdraw');
    if (issue === 'another start') {
      const page = await t.open(base + '/prepare');
      assert.equal((await t.open(base + '/start', { ...plumbingStart, companyName: 'Other Plumbing',
        proof: page.proof })).statusCode, 303);
    }
    if (issue === 'switch tablet') t.pair = (_, count) => {
      const other = structuredClone(review);
      if (count > 1) other.launch.browser = hash('other');
      return [other];
    };
    if (issue === 'withdrawn') t.onReserve = () => { t.revoked = true; };
    assert.equal(await send(), 409, issue);
    assert.equal(t.reservations, issue === 'withdrawn' ? 1 : 0, issue);
    const denied = await t.open(t.reviewPath);
    assert.equal(denied.statusCode, 409, issue);
    assert.doesNotMatch(denied.html, /Harbor Plumbing|Other Plumbing/);
  }
});

test('a CRM browser, arbitrary URL, wrong account or malformed detail request cannot select a company', async () => {
  const t = await selectedLead();
  const { body, env, identity, send } = button(t);
  for (const request of [
    { extra: { cookie: 'browser' } }, { extra: { origin: 'https://crm.example.invalid' } },
    { extra: { 'x-zc-environment': 'Production' } }, { extra: { 'content-length': '12' } },
    { extra: { 'content-type': 'text/plain' } }, { url: '/server/demo_direct_select?visit=latest' },
    { data: JSON.stringify({ ...body, userId: '789' }) }, { data: JSON.stringify({ ...body, organizationId: '89' }) },
    { data: JSON.stringify({ ...body, recordId: 1010101010 }) }, { data: JSON.stringify({ ...body, crmModule: 'Deals' }) },
    { data: JSON.stringify({ ...body, browser: hash('tab') }) }, { data: ' '.repeat(600) + JSON.stringify(body) },
    { data: '{"userId":"55555",' + JSON.stringify(body).slice(1) },
  ]) assert.equal(await send(request), 409);
  identity.user_id = '207';
  assert.equal(await send(), 409);
  identity.user_id = '208';
  env.SYLVARA_DIRECT_SELECT = undefined;
  assert.equal(await send(), 409);
  assert.deepEqual([t.reservations, t.pairReads, t.reads.length, t.rows.length], [0, 0, 0, 1]);
});
