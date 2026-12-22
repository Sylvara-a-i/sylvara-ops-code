'use strict';

const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { compileFunction } = require('node:vm');
const test = require('node:test');
const { createDirectOperator } = require('./direct-operator');
const { tablet } = require('./direct-operator-fixture');
const { hash } = require('./visit-journal');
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
      Buffer.from(file.endsWith('private-visit-display.js') ? state.display : state.control) };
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
      return createDirectOperator(host, source.transport, options);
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
