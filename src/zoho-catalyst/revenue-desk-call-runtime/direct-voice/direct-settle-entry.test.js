'use strict';

const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { Readable } = require('node:stream');
const test = require('node:test');
const { compileFunction } = require('node:vm');
const { createCatalystEffects, TABLE } = require('../sales-demo/catalyst-effects');
const { createDirectSettlementIdentity } = require('../sales-demo/development-job/terminal-identity');
const { catalystSender, mailTarget } = require('../sales-demo/demo-fixture');
const { terminalFixture } = require('../sales-demo/terminal-fixture');
const { directVisit } = require('./visit');
const { createJournal } = require('./journal');
const { prepareSettlement } = require('./terminal-job');
const { fixture, finalNumber, disputed, NOW } = require('./test-fixture');
const { split } = require('./split-fixture');
const { hostKeys } = require('./wire-fixture');

// Keep the real handler, Job checks, independent queries, two Call reads
// and multipart sender. Substitute provider I/O locally to each instance.
function load(path, imports, runtime, now) {
  const file = require.resolve(path);
  const local = createRequire(file);
  const mod = {};
  compileFunction(readFileSync(file, 'utf8'), ['module', 'require', 'process', 'Date'])(
    mod, name => Object.hasOwn(imports, name) ? imports[name] : local(name), runtime, { now });
  return mod.exports;
}

function mount(f = fixture(), probe = false, prepare = prepareSettlement) {
  const { db, state } = f;
  const { release, accountSid, plan } = directVisit(f.options);
  const { visitKey, opensAt, expiresAt } = plan.route;
  const { enabled, mode, mailFrom, qaMailbox, now, ...assignment } = f.delivery;
  const id = terminalFixture(opensAt, assignment.selector.projectId);
  const { job, env, ready, context } = id.options;
  env[probe ? 'SYLVARA_DIRECT_PROBE' : 'SYLVARA_DIRECT_SETTLE'] = 'enabled';
  const runtime = { env, versions: { node: '24.24.0' } };
  for (const row of [id.meta, id.scheduler]) row.target_details.target_name = 'demo_direct_settle';
  context.closeWithFailure = () => 'held';
  context.closeWithSuccess = () => 'accepted';
  const binding = { projectId: id.binding.projectId, origin: 'https://demo.development.catalystserverless.com',
    sourceRevision: 'a'.repeat(40) };
  const mail = probe ? undefined : Object.freeze({ ...mailTarget, mailFrom, qaMailbox, visitKey, opensAt, expiresAt,
    dataCenter: 'US', environment: 'Development', connectionLinkName: 'synthetic_link',
    scope: 'ZohoCatalyst.email.CREATE', retries: 0, senderVerified: true, domainVerified: true, builtIn: true });
  const effectAuditor = { ...db.options.auditor, credential: { ...assignment.reader.credential } };
  const input = { ...assignment, release, accountSid, effectAuditor, ...(probe ? {} : { mail }),
    callReader: Object.freeze(hostKeys().reader),
    origin: binding.origin, sourceRevision: binding.sourceRevision, job: Object.freeze({ ...id.binding, expiresAt }) };
  const counts = { resolved: 0, clients: 0, reads: 0, grants: 0, posts: 0 };
  const source = { loadPrivateSource(target) {
    assert.equal(target, probe ? 'demo_direct_probe' : 'demo_direct_settle');
    return { binding, host: { [probe ? 'resolveProbe' : 'resolveSettlement'](...args) {
      assert.equal(args.length, 0);
      counts.resolved++;
      return Object.freeze({ ...input });
    } } };
  } };
  const scheduler = id.app;
  scheduler.config.projectKey = 'synthetic';
  const admin = { config: { ...scheduler.config }, authenticateRequest: assert.fail };
  const writer = { ...admin, credential: { ...scheduler.credential }, datastore: assert.fail };
  const sender = probe ? undefined : { ...admin, credential: { ...scheduler.credential }, connections: () => ({
    async getConnectionCredentials(name) {
      counts.grants++;
      assert.equal(name, mail.connectionLinkName);
      await state.duringLookup?.();
      return { headers: { Authorization: 'Zoho-oauthtoken ' + randomBytes(16).toString('hex') }, parameters: {} };
    },
  }) };
  const sdk = { initialize(host, options) {
    assert.equal(host.headers, context.headers);
    assert.deepEqual(options, { scope: 'admin' });
    return [scheduler, writer, sender][counts.clients++];
  } };
  const store = { TABLE, createCatalystEffects(options, insert, current) {
    assert.equal(insert, undefined);
    assert.equal(options.writer.app, writer);
    return createCatalystEffects(options, async (target, row, beforeWrite) => {
      await state.duringInsert?.(row.KIND);
      assert.equal(beforeWrite(), true);
      return db.insert(db.options.writer, row);
    }, current);
  } };
  const worker = load('../sales-demo/development-job/direct-settle-worker', {
    'zcatalyst-sdk-node': sdk, '../development-private-source': source, '../catalyst-effects': store,
    './terminal-identity': { createDirectSettlementIdentity: options =>
      createDirectSettlementIdentity({ ...options, env, ready, now, version: runtime.versions.node }) },
    '../../direct-voice/visit-context': probe ? require('./visit-context') : mailContext(state, counts, runtime, ready, now),
    '../../direct-voice/terminal-job': { prepareSettlement(options, reader, notification) {
      return prepare(options, reader, notification, (url, init) => {
        counts.reads++;
        assert.equal(init.method, 'GET');
        const call = f.voiceOptions().readCall(url.slice(-39, -5));
        return Object.defineProperty(Response.json(call), 'url', { value: url });
      });
    } },
  }, runtime, now);
  const entry = load(probe ? '../sales-demo/development-job/direct-probe-entry'
    : '../sales-demo/development-job/direct-settle-entry', { './direct-settle-worker': worker }, runtime, now);
  return { f, runtime, input, counts, writer, sender, id, invoke: () => entry(job, context) };
}

// The qualification archive omits the Mail transport entirely.
function mailContext(state, counts, runtime, ready, now) {
  const http = { request(url, init, receive) {
    const req = new EventEmitter();
    req.end = body => {
      counts.posts++;
      const fake = catalystSender({}, data => {
        state.sent = data;
        if (state.lost) return req.emit('error', new Error('Synthetic lost reply'));
        const bytes = Buffer.from(JSON.stringify({ status: 'success', data }));
        receive(Object.assign(Readable.from([bytes]), { statusCode: 200,
          headersDistinct: { 'content-type': ['application/json'] } }));
      });
      fake.fetch(String(url), { ...init, body }).catch(error => req.emit('error', error));
    };
    return req;
  } };
  const transport = load('../sales-demo/development-mail-transport',
    { 'node:https': http, './catalyst-insert': { developmentSdkReady: ready } }, runtime, now);
  const roles = load('../sales-demo/direct-mail-roles', { './development-mail-transport': transport }, runtime, now);
  const direct = load('../sales-demo/direct-delivery', { './direct-mail-roles': roles }, runtime, now);
  return load('./visit-context', { '../sales-demo/direct-delivery': direct }, runtime, now);
}

async function completed(f = fixture()) {
  await f.corrected();
  await f.close();
  await f.hangup();
  return f;
}

test('the dedicated handler spends one Job and sends only the independently confirmed callback', async () => {
  const { f, counts, id, invoke } = mount(await completed());
  assert.equal(await invoke(), 'accepted');
  assert.equal(id.state.reads.length, 5);
  assert.deepEqual(counts, { resolved: 1, clients: 3, reads: 2, grants: 1, posts: 1 });
  assert.ok(f.state.sent.content.includes(finalNumber) && !f.state.sent.content.includes(disputed));
  assert.equal(await invoke(), 'held');
  assert.equal(counts.resolved, 1);
  assert.equal(f.count('request'), 1);
  assert.equal(f.count('submission'), 1);
  assert.equal(f.count('alias_arrival'), 0);
});

test('the running Job compares the saved request with its original proof before notification', async () => {
  for (const change of ['approval', 'correction', 'request', 'none']) {
    const { f, counts, id, input, invoke } = mount(await completed());
    let lookups = 0;
    const approval = input.readApproval;
    input.readApproval = (...args) => {
      if (id.state.reads.length === 4 && !f.count('notification')) lookups++;
      return approval(...args);
    };
    id.state.read = () => {
      if (id.state.reads.length === 4) {
        assert.equal(f.count('request'), 1);
        if (change === 'approval') f.state.suspended = true;
        if (change === 'correction') f.state.confirmed = { callbackNumber: disputed };
        if (change === 'request') {
          const [key] = [...f.db.rows].find(([, row]) => row.KIND === 'request');
          f.db.rows.delete(key);
        }
      }
      return structuredClone(id.record);
    };
    const unchanged = change === 'none';
    assert.equal(await invoke(), unchanged ? 'accepted' : 'held');
    assert.equal(f.count('notification'), Number(unchanged));
    assert.equal(counts.grants, Number(unchanged));
    assert.equal(counts.posts, Number(unchanged));
    // Verify on entry and again after loading delivery state. The
    // separate post-claim checks start once the notification exists.
    if (unchanged) assert.equal(lookups, 2);
  }
});

test('only the missing signed child completion may use the remaining phone check after parent closure', async () => {
  for (const outcome of ['late', 'missing', 'stop', 'unbridged', 'original']) {
    const f = fixture('a', undefined, { mode: 'qualification',
      ...(outcome !== 'original' && { parentBudgetSeconds: 60 }) });
    await f.corrected();
    await f.close();
    const { state } = f;
    const Timestamp = new Date(state.at).toUTCString();
    await f.post('closed', { CallStatus: 'completed', CallDuration: '32' });
    if (outcome !== 'unbridged') await f.post('exit', { DialCallStatus: 'completed',
      DialCallSid: 'CA' + '2'.repeat(32), DialSipCallId: 'leg@example.invalid', DialBridged: 'true' });
    const start = state.at;
    let sleeps = 0;
    async function pause(ms) {
      state.at += ms;
      if (++sleeps !== 5 || outcome === 'missing') return;
      if (outcome === 'stop') state.active = false;
      await f.post('leg', { CallStatus: 'completed', SequenceNumber: '2', Timestamp, CallDuration: '20' });
    }
    const intake = load('./intake', { 'node:timers/promises': { setTimeout: pause } }, process, Date.now);
    const { context } = load('./visit-context', { './intake': intake }, process, Date.now);
    const rt = context(f.voiceOptions(), directVisit(f.options));
    const ready = await rt.within(rt.intake.awaitClosure, null);
    assert.equal(!!ready, outcome === 'late', outcome);
    assert.equal(sleeps, { late: 5, missing: 14, stop: 5, unbridged: 4, original: 4 }[outcome]);
    assert.ok(state.at - start <= 7750);
    assert.equal(f.count('request') + f.count('notification'), 0);
  }
});

test('a phone Job reserves closure time without reopening a completed call for admission', async () => {
  for (const remaining of [60000, 240000]) {
    const f = await completed(fixture('a', undefined, { mode: 'qualification', parentBudgetSeconds: 60 }));
    const { invoke, id, input } = mount(f, true);
    id.state.remaining = remaining;
    const { release, selector, keySecret, source } = input;
    const journal = createJournal({ effects: f.db.open(), release, keySecret });
    const permit = journal.seal('permit', selector.projectId, selector.operator, selector.revision);
    assert.equal(await invoke(), 'accepted');
    const { owner, admitBefore } = await journal.read('settlement', permit);
    assert.equal(owner, journal.seal('settlement', release, id.record.job_id, admitBefore));
    // Four bounded reads, a poll, the closure wait and two scheduler reads.
    const latest = Math.min(f.state.at + remaining, source.route.expiresAt) - 60000 - 37000;
    assert.ok(Number.isSafeInteger(admitBefore) && admitBefore <= latest);
    assert.equal(await mount(f, true).invoke(), 'held');
    assert.equal(f.count('request'), 1);
    assert.equal(f.count('notification'), 0);
  }
});

test('phone qualification stores the corrected request once without a Mail client or notification', async () => {
  const f = await completed(fixture('a', undefined, { mode: 'qualification' }));
  const { counts, id, input, invoke, sender } = mount(f, true);
  assert.equal(Object.hasOwn(input, 'mail'), false);
  assert.equal(Object.hasOwn(input, 'mode'), false);
  assert.equal(sender, undefined);
  assert.equal(await invoke(), 'accepted');
  assert.equal(id.state.reads.length, 4);
  assert.deepEqual(counts, { resolved: 1, clients: 2, reads: 2, grants: 0, posts: 0 });
  assert.equal(await invoke(), 'held');
  assert.equal(counts.resolved, 1);
  const cold = mount(f, true);
  assert.equal(await cold.invoke(), 'held');
  assert.equal(cold.counts.reads + cold.counts.grants + cold.counts.posts, 0);
  assert.equal(f.count('request'), 1);
  const saved = [...f.db.rows.values()].find(row => row.KIND === 'request');
  const request = JSON.parse(saved.CONTENT);
  assert.equal(request.callbackNumber, finalNumber);
  assert.equal(request.callbackConfirmed, true);
  assert.ok(!saved.CONTENT.includes(disputed));
  for (const kind of ['notification', 'submission', 'alias_arrival', 'inbox']) assert.equal(f.count(kind), 0);
  assert.equal(f.state.messages.length, 0);
});

async function finishHandset(t, s) {
  const { f } = s;
  const worker = s.render();
  t.after(() => worker.shutdown());
  assert.equal((await s.incoming(worker)).status, 204);
  await s.screen();
  f.state.at = NOW + 15000;
  assert.equal(await f.tool(1, false, { callback_number: disputed, callback_confirmed: false }), 'received');
  f.state.at = NOW + 19000;
  assert.equal(await f.tool(2, false, { callback_confirmed: false }), 'received');
  f.state.at = NOW + 21000;
  assert.equal(await f.send('transport.dtmf.received', { event: '2' }), 'acknowledged');
  f.state.at = NOW + 22000;
  assert.equal(await f.tool(3, true), 'received');
  f.state.at = NOW + 32000;
  assert.equal(await f.close(), 'closed');
  await s.finishCarrier();
}

test('the phone-only Job can confirm the corrected request without manufacturing chargeable minutes', async t => {
  const f = fixture('a', undefined, { mode: 'qualification', handset: true, timing: 'hold' });
  const s = split(f);
  await s.dial();
  await finishHandset(t, s);
  const { counts, invoke, sender } = mount(f, true);
  assert.equal(sender, undefined);
  assert.equal(await invoke(), 'accepted');
  assert.equal(await invoke(), 'held');
  assert.equal(await mount(f, true).invoke(), 'held');
  assert.deepEqual(counts, { resolved: 1, clients: 2, reads: 2, grants: 0, posts: 0 });
  assert.equal(f.count('request'), 1);
  const saved = [...f.db.rows.values()].find(row => row.KIND === 'request');
  assert.equal(JSON.parse(saved.CONTENT).callbackNumber, finalNumber);
  for (const kind of ['notification', 'submission', 'alias_arrival', 'inbox']) assert.equal(f.count(kind), 0);
  assert.equal(f.state.messages.length, 0);
});

test('a visit claimed during an empty lookup keeps its original Job across the pickup cutoff', async t => {
  const f = fixture('a', undefined, { mode: 'qualification', handset: true, timing: 'hold',
    parentBudgetSeconds: 60, backendTerms: { backendServiceTier: 'default', backendMaxOutputTokens: 32 } });
  const mounted = {};
  const s = split(f, mounted);
  const actual = require('./visit-context');
  let first = true, waits = 0, runtime;
  const job = load('./terminal-job', {
    './visit-context': { ...actual, context(...args) {
      runtime = actual.context(...args);
      const { carrier, journal, guard } = runtime;
      return { ...runtime, carrier: { async original(optional) {
        const row = await carrier.original(optional);
        if (first) {
          first = false;
          assert.equal(row, null);
          const { admitBefore } = await journal.read('settlement', guard.permit);
          assert.ok(f.state.at < admitBefore && admitBefore <= NOW + 2000);
          // A second process admits the caller before the old empty result arrives.
          assert.match(await s.carrier('inbound'), /<Play>/);
          f.state.at = NOW + 2000;
        }
        return row;
      } } };
    } },
    'node:timers/promises': { async setTimeout(ms) {
      // Finish the admitted call before the next worker observation.
      assert.equal(++waits, 1);
      f.state.at += ms;
      assert.match(await s.carrier('notice'), /<Gather /);
      f.state.at += 5000;
      const xml = await s.carrier('choice', { Digits: '1' });
      f.state.hint = xml.match(/X-Sylvara-Link=([a-f0-9]{64})/)[1];
      await s.carrier('leg', { CallStatus: 'initiated' });
      f.state.at += 1000;
      await finishHandset(t, s);
    } },
  }, process, Date.now);
  const probe = mount(f, true, job.prepareSettlement);
  probe.id.state.remaining = 99000;
  mounted.line = s.authority({ async readRunningSettlement(signal, reserved) {
    signal.throwIfAborted();
    assert.ok(reserved(probe.id.record.job_id));
    return probe.id.record.job_id;
  } });
  const result = await probe.invoke();
  assert.equal(first, false);
  assert.equal(waits, 1);
  assert.equal(result, 'accepted');
  const { journal, guard } = runtime;
  const { callKey } = await journal.read('visit', guard.permit);
  assert.equal((await journal.read('terminal', callKey)).backendCost.status, 'held');
  assert.equal(f.count('request'), 1);
  const saved = [...f.db.rows.values()].find(row => row.KIND === 'request');
  assert.equal(JSON.parse(saved.CONTENT).callbackNumber, finalNumber);
  assert.equal(f.count('notification'), 0);
  assert.deepEqual(probe.counts, { resolved: 1, clients: 2, reads: 2, grants: 0, posts: 0 });
  assert.equal(await mount(f, true).invoke(), 'held');
});

test('qualification cannot confirm success when the independent no-send read is unavailable', async () => {
  const f = await completed(fixture('a', undefined, { mode: 'qualification' }));
  const visit = mount(f, true);
  f.db.state.outcomesUnavailable = true;
  assert.equal(await visit.invoke(), 'held');
  assert.equal(f.count('request'), 1);
  f.db.state.outcomesUnavailable = false;
  assert.equal(await mount(f, true).invoke(), 'held');
  assert.equal(f.count('notification'), 0);
});

test('qualification rejects delivery releases, Mail settings and conflicting or inactive enables', async () => {
  const f = await completed(fixture('a', undefined, { mode: 'qualification' }));
  for (const change of [
    m => { delete m.runtime.env.SYLVARA_DIRECT_PROBE; },
    m => { m.runtime.env.SYLVARA_DIRECT_PROBE = 'true'; },
    m => { m.runtime.env.SYLVARA_DIRECT_SETTLE = 'enabled'; },
    m => { m.runtime.env.X_ZOHO_CATALYST_ENVIRONMENT = 'Production'; },
    m => { m.input.release = directVisit({ ...f.options, mode: 'alias' }).release; },
    m => { m.input.mail = Object.freeze({ ...mailTarget }); },
    m => { m.input.mode = 'qualification'; },
  ]) {
    const m = mount(f, true);
    change(m);
    const initial = f.db.rows.size;
    assert.equal(await m.invoke(), 'held');
    assert.equal(m.counts.clients + m.counts.reads + m.counts.grants + m.counts.posts, 0);
    assert.equal(f.db.rows.size, initial);
  }
});

test('disabled, local, stale or legacy Job settings cannot select a direct visit', async () => {
  for (const change of [
    m => { delete m.runtime.env.SYLVARA_DIRECT_SETTLE; },
    m => { m.runtime.env.SYLVARA_DIRECT_PROBE = 'enabled'; },
    m => { m.input.release = directVisit({ ...m.f.options, mode: 'qualification' }).release; },
    m => { m.runtime.env.X_ZOHO_CATALYST_ENVIRONMENT = 'Production'; },
    m => { m.runtime.versions.node = '24.19.0'; },
    m => { m.runtime.env.X_ZOHO_CATALYST_IS_LOCAL = 'true'; },
    m => { m.id.scheduler.target_details.target_name = 'demo_terminal_check'; },
    m => { m.input.release = 'f'.repeat(64); },
    m => { m.input.sourceRevision = 'b'.repeat(40); },
    m => { m.input.controller = {}; },
    m => { m.input.effectAuditor.credential = m.input.reader.credential; },
    m => { m.input.mail = Object.freeze({ ...m.input.mail, visitKey: 'b'.repeat(64) }); },
    m => { m.input.job = Object.freeze({ ...m.input.job, expiresAt: m.input.job.expiresAt - 1 }); },
  ]) {
    const m = mount();
    const initial = m.f.db.rows.size;
    change(m);
    assert.equal(await m.invoke(), 'held');
    assert.equal(m.f.db.rows.size, initial);
    assert.equal(m.counts.reads + m.counts.grants + m.counts.posts, 0);
  }
});

test('SDK scope changes at the last write or Mail check close the handler before the effect', async () => {
  for (const stage of ['writer', 'reader', 'sender', 'switch', 'scheduler']) {
    const { f, counts, input, writer, sender, runtime, id, invoke } = mount(await completed());
    if (stage === 'writer') f.state.duringInsert = kind => {
      if (kind === 'request') writer.datastore = () => {};
    };
    f.state.duringLookup = () => {
      if (stage === 'reader') input.effectAuditor.credential = input.reader.credential;
      if (stage === 'sender') sender.credential.getCurrentUserType = () => 'user';
      if (stage === 'switch') delete runtime.env.SYLVARA_DIRECT_SETTLE;
      if (stage === 'scheduler') id.record.job_status = 'CANCELLED';
    };
    assert.equal(await invoke(), 'held', stage);
    assert.equal(f.count('request'), stage === 'writer' ? 0 : 1, stage);
    assert.equal(counts.grants, stage === 'writer' ? 0 : 1, stage);
    assert.equal(counts.posts + f.count('submission'), 0, stage);
  }
});

test('an ambiguous Mail response leaves one spent claim after a cold restart', async () => {
  const { f, counts, invoke } = mount(await completed());
  f.state.lost = true;
  assert.equal(await invoke(), 'held');
  assert.equal(counts.posts, 1);
  const cold = mount(f);
  assert.equal(await cold.invoke(), 'held');
  assert.equal(cold.counts.reads + cold.counts.posts, 0);
  assert.equal(f.count('notification'), 1);
  assert.equal(f.count('alias_arrival'), 0);
});
