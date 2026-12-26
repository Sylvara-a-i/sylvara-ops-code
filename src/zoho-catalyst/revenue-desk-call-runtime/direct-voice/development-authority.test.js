'use strict';

const assert = require('node:assert/strict');
const { createSecretKey, randomBytes } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { compileFunction } = require('node:vm');
const test = require('node:test');
const { createCatalystEffects, TABLE } = require('../sales-demo/catalyst-effects');
const { hash } = require('../sales-demo/visit-journal');
const { terminalFixture } = require('../sales-demo/terminal-fixture');
const { operatorClient, post, relay } = require('./authority-fixture');
const { fixture, pendingAssignment, sharedJournal, disputed, finalNumber, NOW } = require('./test-fixture');
const { signingMaterial } = require('./wire-fixture');
const { split } = require('./split-fixture');
const { hangup, reject } = require('./twilio');

const signal = () => AbortSignal.timeout(4000);
const unavailable = { message: 'Development call authority unavailable.' };

// Keep the actual Link, carrier, authority and operator protocol. Substitute
// only private host state, the SDK boundary, the clock and telephone I/O.
function load(path, imports, env, now) {
  const module = {};
  const relative = createRequire(require.resolve(path));
  const factory = compileFunction(readFileSync(require.resolve(path), 'utf8'),
    ['module', 'require', 'process', 'Date']);
  factory(module, name => Object.hasOwn(imports, name) ? imports[name] : relative(name),
    { env, versions: { node: '24.24.0' } }, { now });
  return module.exports;
}

function setup(shared = { writers: new Map(), material: signingMaterial(), rows: [] }, previous, ingress) {
  const { material, rows, writers } = shared;
  const pending = pendingAssignment(fixture(previous ? 'b' : 'a', shared.db,
    { material, prepared: false, ingress, mode: shared.mode, conversation: shared.conversation,
      parentBudgetSeconds: shared.parentBudgetSeconds,
      applyParentLimit: shared.applyParentLimit, ...(previous && { laterVisit: 40000, previous }) }));
  const { f, state, offline, options } = pending;
  const { db } = f;
  rows.push(f.start);
  shared.db = db;
  shared.current = f;
  writers.set(options.writer, offline);
  options.reader.zcql = sharedJournal(rows);
  state.afterWrite = () => rows.push({ ...state.assigned, ROWID: String(rows.length + 1) });
  const mounted = {};
  const live = split(f, mounted);
  const { release, link, webhookSecret, timeoutMs } = live.settings;
  if (ingress) link.url = ingress + '/server/demo_direct_control/call';
  const now = () => shared.current.state.at;
  const { selector, writer, selected, source, keySecret, reader, readApproval } = options;
  const { carrier, policy, suspendVisit, readConfirmation } = f.options;
  const env = { X_ZOHO_CATALYST_ENVIRONMENT: 'Development', SYLVARA_DEMO_AUTHORITY: 'enabled' };
  const sdk = { developmentSdkReady: () => !state.sdkUnavailable,
    insertDirectVisitOnce: (target, ...args) => writers.get(target.app).insertAssignment(target, ...args) };
  const assignment = load('./assignment', { '../sales-demo/catalyst-insert': sdk }, env, now);
  const owner = load('./visit-owner', { './assignment': assignment }, env, now);
  const index = load('./index', { './visit-owner': owner, './twilio-transport': {
    createTwilioTransport(options) {
      const { accountSid, parentLimitSeconds } = options;
      assert.equal(accountSid, carrier.accountSid);
      const { readCall, endCall } = f.voiceOptions();
      if (!carrier.applyParentLimit) {
        assert.equal(Object.hasOwn(options, 'parentLimitSeconds'), false);
        return { readCall, endCall };
      }
      assert.equal(parentLimitSeconds, carrier.parentBudgetSeconds);
      return require('./twilio-transport').createTwilioTransport({ ...options, async fetchImpl(url, init) {
        const sid = url.match(/\/Calls\/(CA[a-f0-9]{32})\.json$/i)[1];
        const resource = readCall(sid);
        if (init.method === 'POST') {
          assert.equal(resource.direction, 'inbound');
          assert.equal(resource.status, 'in-progress');
          assert.equal(init.body, 'TimeLimit=' + carrier.parentBudgetSeconds);
          state.limitUpdates = (state.limitUpdates ?? 0) + 1;
          state.onLimitUpdate?.();
          if (state.loseLimit) throw new Error('lost response');
        } else assert.equal(init.method, 'GET');
        const reply = Response.json(resource);
        Object.defineProperty(reply, 'url', { value: url });
        return reply;
      } });
    },
  } }, env, now);
  const authority = load('./development-authority', { './index': index,
    './settlement-reader': {
      readReservedJob: options => require('./settlement-reader').readReservedJob(options, state.schedulerFetch),
    },
    '../sales-demo/catalyst-insert': sdk,
    '../sales-demo/catalyst-effects': {
      TABLE, createCatalystEffects(settings, insert, checkHost) {
        assert.equal(insert, undefined);
        return createCatalystEffects(settings, async (target, row, beforeWrite) => {
          state.beforeEffect?.();
          assert.equal(beforeWrite(), true);
          return db.insert(db.options.writer, row);
        }, checkHost);
      },
    },
  }, env, now);
  writer.authenticateRequest = assert.fail;
  const effectWriter = { ...db.options.writer.app, authenticateRequest: assert.fail,
    datastore: assert.fail, credential: { ...writer.credential } };
  const effectAuditor = { ...db.options.auditor, credential: { ...reader.credential } };
  const operatorLink = { url: 'https://authority.example.invalid/operator', credential: randomBytes(32).toString('hex') };
  if (ingress) operatorLink.url = ingress + '/server/demo_direct_link/visit';
  const target = Object.freeze({ ...operatorLink, release, selector: Object.freeze({ ...selector }) });
  const job = terminalFixture(source.route.opensAt, selector.projectId);
  job.scheduler.target_details.target_name = 'demo_direct_settle';
  const settlementJob = Object.freeze({ ...job.binding, expiresAt: source.route.expiresAt });
  state.schedulerReads = 0;
  async function readSettlement(selection, signal) {
    assert.deepEqual(selection, { ...selector, visitKey: pending.value.visitKey });
    signal.throwIfAborted();
    state.schedulerReads++;
    const observation = { release, observedAt: now(), record: structuredClone(job.record) };
    return state.schedulerResult ? state.schedulerResult(observation) : [observation];
  }
  async function arm(admitBefore = now() + 10000) {
    const { journal, permit } = pending;
    const attempt = carrier.parentBudgetSeconds
      ? { owner: journal.seal('settlement', release, job.record.job_id, admitBefore), admitBefore }
      : journal.seal('settlement', release, job.record.job_id);
    assert.ok(await journal.claim('settlement', permit, attempt, signal()));
  }
  const key = () => ({ keySid: 'SK' + randomBytes(16).toString('hex'), secret: randomBytes(24).toString('hex') });
  const initial = { selector, release, source, selected, keySecret, carrier, policy, timeoutMs, link, operatorLink,
    keys: { reader: key(), controller: key() }, assignmentWriter: writer, effectWriter, effectAuditor, reader,
    ...(f.delivery.mode === 'qualification' && { mode: 'qualification' }),
    webhookSecret, readApproval, readConfirmation, suspendVisit, settlementJob, readSettlement };
  const config = { enabled: true, projectId: selector.projectId, previousRelease: null };
  const open = (patch = {}, changes = {}, external = signal()) =>
    authority.openDevelopmentAuthority({ ...config, initial: Object.freeze({ ...initial, ...patch }), ...changes }, external);
  function connect(host, operator = target) {
    const { carrier, control } = host.endpoints;
    mounted.line = { handle: relay(carrier), controlHandle: relay(control) };
    const client = operatorClient(host.endpoints.operator, Object.freeze({ ...target, ...operator }), now, timeoutMs);
    return { link: () => client.assign(target.selector, signal()), stop: () => client.stop(target.selector, signal()),
      inspect: () => client.inspect(target.selector, signal()) };
  }
  function next() {
    const close = { ROWID: String(rows.length + 1), EVENT_KIND: 'visit', OPERATION_KEY: f.start.REVISION_KEY,
      CONTENT: JSON.stringify({ operator: f.scope.operator, at: state.at + 5, visit: null }) };
    close.REVISION_KEY = hash(JSON.stringify(['visit', close.OPERATION_KEY, close.CONTENT]));
    rows.push(close);
    return setup(shared, close.REVISION_KEY, ingress);
  }
  function privateRelease(previousRelease) {
    const { assignmentWriter, effectWriter, ...server } = initial;
    return Object.freeze({ previousRelease, initial: Object.freeze(server) });
  }
  function cold(pathMode, previousRelease = null, predecessor) {
    const { assignmentWriter, effectWriter, ...server } = initial;
    const sourceRevision = 'b'.repeat(40);
    const clients = new Set();
    function endpoint(target) {
      const settings = Object.freeze({ origin: ingress, sourceRevision, pathMode, previousRelease,
        initial: Object.freeze(shared.archive && target === 'demo_direct_control'
          ? { ...server, archive: shared.archive } : server),
        ...(predecessor && target === 'demo_direct_link' && { predecessor }) });
      const binding = { origin: ingress, projectId: selector.projectId, target, sourceRevision };
      const host = { resolveAuthority: () => settings };
      const bind = load('../sales-demo/development-direct-authority-entry', {
        '../direct-voice/development-authority': authority,
        './development-private-source': { loadPrivateSource(name) {
          assert.equal(name, target);
          return { binding, host };
        } },
        'zcatalyst-sdk-node': { initialize(request, scope) {
          assert.deepEqual(scope, { scope: 'admin' });
          assert.deepEqual(Object.keys(request.headers).sort(), ['x-zc-environment', 'x-zc-projectid']);
          const app = clients.size % 2 === 0 ? assignmentWriter : effectWriter;
          const copy = { ...app, config: { projectId: binding.projectId, projectKey: 'fixture', environment: 'development' },
            credential: { ...app.credential } };
          clients.add(copy);
          // Fresh invocation clients write to the same simulated table.
          if (app === assignmentWriter) writers.set(copy, {
            insertAssignment(target, row, guard) {
              assert.equal(target.app, copy);
              return offline.insertAssignment({ ...target, app: assignmentWriter }, row, guard);
            },
          });
          return copy;
        } },
      }, env, now)(target);
      return (req, res) => {
        if (pathMode === 'mounted') req.url = req.url.slice(('/server/' + target).length);
        req.headers = { host: new URL(ingress).host, 'x-zc-environment': 'development', 'x-zc-projectid': binding.projectId };
        req.headersDistinct = Object.fromEntries(Object.entries(req.headers).map(([key, value]) => [key, [value]]));
        req.rawHeaders[req.rawHeaders.indexOf('Host') + 1] = req.headers.host;
        req.rawHeaders.push('X-ZC-Environment', 'development', 'X-ZC-Projectid', binding.projectId);
        return bind(req, res);
      };
    }
    const endpoints = { carrier: endpoint('demo_direct_carrier'), control: endpoint('demo_direct_control'),
      operator: endpoint('demo_direct_link') };
    return { endpoints, clients };
  }
  return { pending, initial, live, state, db, env, open, connect, next, arm, job, cold, privateRelease };
}

test('the private authority is dark by default and refuses runtime, scope and release mismatches before a write', async () => {
  const { open, env, state, db, initial } = setup();
  assert.equal(await open({}, { enabled: false }), undefined);
  for (const flag of [undefined, 'ENABLED', 'true']) {
    env.SYLVARA_DEMO_AUTHORITY = flag;
    assert.equal(await open(), undefined);
  }
  env.SYLVARA_DEMO_AUTHORITY = 'enabled';
  for (const [name, value] of Object.entries({ X_ZOHO_CATALYST_ENVIRONMENT: 'Production',
    ZC_LOG_LVL: 'DEBUG', X_ZOHO_CATALYST_IS_LOCAL: 'true', DEBUG: 'true' })) {
    const original = env[name];
    env[name] = value;
    await assert.rejects(open(), unavailable);
    env[name] = original;
  }
  state.sdkUnavailable = true;
  await assert.rejects(open(), unavailable);
  state.sdkUnavailable = false;
  await assert.rejects(open({}, {}, AbortSignal.abort()), unavailable);
  for (const params of [{ projectId: '102' }, { previousRelease: initial.release }, { previousRelease: undefined },
    { previousRelease: '9'.repeat(64) }, { initial }, { extra: true }]) await assert.rejects(open({}, params), unavailable);
  for (const patch of [{ release: '1'.repeat(64) }, { timeoutMs: 5001 }, { submit: assert.fail },
    { readConfirmation: initial.readApproval }, { effectWriter: initial.assignmentWriter },
    { readSettlement: undefined }, { readSettlement: initial.readApproval },
    { settlementJob: { ...initial.settlementJob } },
    { settlementJob: Object.freeze({ ...initial.settlementJob, projectId: '102' }) },
    { settlementJob: Object.freeze({ ...initial.settlementJob, opensAt: initial.settlementJob.opensAt - 1 }) },
    { effectWriter: { ...initial.effectWriter, credential: initial.assignmentWriter.credential } },
    { assignmentWriter: { ...initial.assignmentWriter, config: Object.freeze({ projectId: '102', environment: 'Development' }) } },
    { effectAuditor: { ...initial.effectAuditor, credential: initial.reader.credential } },
    { reader: { ...initial.reader, credential: initial.assignmentWriter.credential } },
    { keys: { ...initial.keys, extra: true } }, { operatorLink: { ...initial.operatorLink, credential: initial.link.credential } },
    { operatorLink: { ...initial.operatorLink, url: initial.link.url + '/nested' } }]) {
    await assert.rejects(open(patch), unavailable);
  }
  assert.equal(db.rows.size, 0);
  assert.equal(state.assigned, null);
});

test('a cold host only reads the exact saved channels, even after closure when the original Stop still matters', async () => {
  const { open, initial, state, connect, pending, db } = setup();
  const host = await open();
  assert.deepEqual(Object.keys(host).sort(), ['advance', 'endpoints']);
  assert.equal(db.rows.size, 0);
  assert.equal(await connect(host).link(), 'prepared');
  const count = db.rows.size;
  assert.equal(await connect(await open()).link(), 'verified');
  assert.equal(pending.inserts.length, 1);
  assert.equal(db.rows.size, count);
  for (const name of ['link', 'operatorLink']) {
    for (const change of [{ url: 'https://authority.example.invalid/other' },
      { credential: randomBytes(32).toString('hex') }]) {
      await assert.rejects(open({ [name]: { ...initial[name], ...change } }), unavailable);
    }
  }
  await assert.rejects(open({}, { previousRelease: '3'.repeat(64) }), unavailable);
  assert.equal(await host.advance(initial.release, Object.freeze(initial), signal()), 'held');
  state.active = false;
  state.approval = false;
  const cold = connect(await open());
  assert.equal(await cold.link(), 'held');
  assert.equal(await cold.stop(), 'restoration_pending');
  assert.equal(await pending.journal.read('revoked', pending.permit), true);
  assert.equal(state.messages.length, 0);
});

test('a cold Link checks the unassigned Start once before the channel claim', async () => {
  const { cold, connect, initial, db, pending } = setup(undefined, undefined, 'https://authority.example.invalid');
  const original = initial.reader.zcql;
  let unassigned = 0;
  initial.reader.zcql = () => ({
    executeZCQLQuery(sql) {
      if (!db.state.attempts.length && sql.startsWith('SELECT REVISION_KEY, CREATEDTIME')) unassigned++;
      return original().executeZCQLQuery(sql);
    },
  });
  assert.equal(await connect(cold('mounted')).link(), 'prepared');
  assert.equal(unassigned, 1);
  const writes = db.state.attempts.length;
  assert.equal(await connect(cold('public')).link(), 'verified');
  assert.equal(pending.inserts.length, 1);
  assert.equal(db.state.attempts.length, writes);
});

test('cold Link overlaps authorized Start and Link lookups and batches the pre-write owner veto', async () => {
  const { cold, connect, initial, db, pending, state } = setup(undefined, undefined, 'https://authority.example.invalid');
  const read = initial.reader.zcql;
  const concurrent = [0, 0], peak = [0, 0];
  initial.reader.zcql = () => ({ async executeZCQLQuery(sql) {
    const phase = db.state.attempts.length;
    if (phase >= 2) return read().executeZCQLQuery(sql);
    // Yield once to count concurrent reads without depending on wall-clock timing.
    peak[phase] = Math.max(peak[phase], ++concurrent[phase]);
    try {
      await new Promise(resolve => setImmediate(resolve));
      return await read().executeZCQLQuery(sql);
    } finally { concurrent[phase]--; }
  } });
  const audit = initial.effectAuditor.zcql;
  const beforeWrite = [];
  initial.effectAuditor.zcql = () => ({ executeZCQLQuery(sql) {
    if (db.state.attempts.length === 2 && !state.assigned) {
      beforeWrite.push(sql.match(/OPERATION_KEY = /g).length);
    }
    return audit().executeZCQLQuery(sql);
  } });
  assert.equal(await connect(cold('mounted')).link(), 'prepared');
  assert.deepEqual({ peak, beforeWrite }, { peak: [3, 3], beforeWrite: [1, 3] });
  assert.equal(pending.inserts.length, 1);
  assert.equal(db.state.attempts.length, 3);
});

test('a reservation appearing during the first Start check prevents a channel claim', async () => {
  const { cold, connect, initial, db, pending } = setup(undefined, undefined, 'https://authority.example.invalid');
  const read = initial.reader.zcql;
  let reserved = false;
  initial.reader.zcql = () => ({ async executeZCQLQuery(sql) {
    const rows = await read().executeZCQLQuery(sql);
    if (!reserved && sql.startsWith('SELECT ROWID FROM DemoDirectVisitsV1')) {
      reserved = await pending.journal.claim('prepare_owner', pending.permit, pending.value, signal());
    }
    return rows;
  } });
  assert.equal(await connect(cold('mounted')).link(), 'held');
  assert.equal(reserved, true);
  assert.ok(await pending.journal.read('line_initial', initial.release) === null);
  assert.equal(db.state.attempts.length, 1);
  assert.equal(pending.inserts.length, 0);
});

test('a linked cold mount reads the channel once and never reuses a previous observation', async () => {
  const { open, connect, db } = setup();
  assert.equal(await connect(await open()).link(), 'prepared');
  const reads = db.state.reads;
  await open();
  assert.equal(db.state.reads - reads, 1);
  db.state.unavailable = true;
  await assert.rejects(open(), unavailable);
});

test('a different cold operator channel cannot inspect Start or claim the first Link', async () => {
  const { cold, connect, initial, pending, db } = setup(undefined, undefined, 'https://authority.example.invalid');
  assert.equal(await connect(cold('public')).link(), 'prepared');
  const writes = db.state.attempts.length;
  initial.operatorLink.credential = randomBytes(32).toString('hex');
  let lookups = 0;
  const read = initial.reader.zcql;
  initial.reader.zcql = () => { lookups++; return read(); };
  const rival = connect(cold('mounted'), initial.operatorLink);
  assert.equal(await rival.link(), 'held');
  assert.equal(await rival.inspect(), 'job_unconfirmed');
  assert.equal(await rival.stop(), 'stop_unconfirmed');
  assert.equal(lookups, 0);
  assert.equal(pending.inserts.length, 1);
  assert.equal(db.state.attempts.length, writes);
});

test('the restricted scheduler reader checks the private reservation before any lookup', async () => {
  const { initial, job, state, connect, open, live, pending, arm, cold } =
    setup(undefined, undefined, 'https://authority.example.invalid');
  let credentialReads = 0;
  const ingress = Object.freeze({ organizationId: '91', async getAccessToken() {
    credentialReads++;
    return randomBytes(32).toString('hex');
  }, async resolveExecution(selection, external) {
    assert.deepEqual(selection, { ...initial.selector, visitKey: pending.value.visitKey });
    external.throwIfAborted();
    return state.executions;
  } });
  await assert.rejects(open({ settlementAccess: ingress }), unavailable);
  delete initial.readSettlement;
  await assert.rejects(open({ settlementAccess: { ...ingress } }), unavailable);
  await assert.rejects(open({ settlementAccess: Object.freeze({ ...ingress, resolveExecution: initial.readApproval }) }), unavailable);
  initial.settlementAccess = ingress;
  const proof = { organizationId: '91', projectId: initial.selector.projectId, release: initial.release,
    jobId: job.record.job_id, expiresAt: initial.settlementJob.expiresAt };
  state.schedulerFetch = async (url, options) => {
    state.schedulerReads++;
    assert.equal(options.method, 'GET');
    const response = new Response(JSON.stringify({ status: 'success', data: job.record }), {
      headers: { 'Content-Type': 'application/json;charset=UTF-8' },
    });
    return { url, status: 200, redirected: false, headers: response.headers, body: response.body };
  };
  const client = connect(cold('public'));
  assert.equal(await client.link(), 'prepared');
  assert.equal(await client.inspect(), 'job_unconfirmed');
  await arm();
  for (const missing of [[], [proof, proof], [{ ...proof, jobId: '78' }],
    [{ ...proof, release: 'b'.repeat(64) }], [{ ...proof, organizationId: '92' }],
    [{ ...proof, projectId: '333' }], [{ ...proof, expiresAt: state.at }],
    [{ ...proof, extra: true }]]) {
    state.executions = missing;
    assert.equal(await client.inspect(), 'job_unconfirmed');
  }
  assert.equal(state.schedulerReads, 0);
  assert.equal(credentialReads, 0);
  state.executions = [proof];
  assert.equal(await connect(cold('mounted')).inspect(), 'job_observed');
  assert.equal(state.schedulerReads, 1);
  job.record.job_meta_details.job_config.number_of_retries = 1;
  assert.equal(await live.carrier('inbound'), reject);
  assert.equal(state.schedulerReads, 2);
  assert.equal(await pending.journal.read('visit', pending.permit), null);
  job.record.job_meta_details.job_config.number_of_retries = 0;
  assert.match(await live.carrier('inbound'), /<Play>/);
  assert.equal(state.schedulerReads, 3);
  state.executions = [];
  assert.equal(await client.stop(), 'restoration_pending');
  assert.equal(state.schedulerReads, 3);
  assert.equal(credentialReads, 3);
  assert.equal(state.requests.length + state.messages.length, 0);
});

test('checking the linked processor reads only the reserved running Job and never assigns or starts it', async () => {
  const { connect, cold, state, db, arm, pending, job } = setup(undefined, undefined, 'https://authority.example.invalid');
  const first = connect(cold('mounted'));
  assert.equal(await first.inspect(), 'job_unconfirmed');
  assert.equal(db.rows.size + pending.inserts.length, 0);
  assert.equal(await first.link(), 'prepared');
  assert.equal(await first.inspect(), 'job_unconfirmed');
  assert.equal(state.schedulerReads, 0);
  await arm();
  const before = [...db.rows];
  assert.equal(await connect(cold('public')).inspect(), 'job_observed');
  assert.equal(state.schedulerReads, 1);
  job.record.job_status = 'CANCELLED';
  assert.equal(await first.inspect(), 'job_unconfirmed');
  assert.equal(state.schedulerReads, 2);
  assert.deepEqual([...db.rows], before);
  assert.equal(pending.inserts.length, 1);
  assert.equal(state.requests.length + state.messages.length + state.end.length, 0);
  assert.equal(await first.stop(), 'restoration_pending');
  assert.equal(await first.inspect(), 'job_unconfirmed');
  assert.equal(state.schedulerReads, 2);
});

test('the service check withholds a running Job when the link cannot fit the earliest Dial', async () => {
  const { open, connect, state, initial, arm, db } = setup();
  const client = connect(await open());
  assert.equal(await client.link(), 'prepared');
  await arm();
  // Notice and keypad take 5 s each, setup reserves 18 s plus the 4 s
  // response window. The carrier requires at least one whole second.
  state.at = initial.source.route.expiresAt - 33000;
  const before = [...db.rows];
  assert.equal(await client.inspect(), 'job_observed');
  state.at++;
  assert.equal(await client.inspect(), 'job_unconfirmed');
  assert.deepEqual([...db.rows], before);
  assert.equal(await client.stop(), 'restoration_pending');
});

test('a late inbound call cannot spend the visit on a greeting that cannot lead to Dial', async () => {
  const { open, connect, live, state, initial, arm, pending } = setup();
  const client = connect(await open());
  assert.equal(await client.link(), 'prepared');
  await arm();
  state.at = initial.source.route.expiresAt - 32999;
  assert.equal(await live.carrier('inbound'), reject);
  assert.equal(await pending.journal.read('visit', pending.permit), null);
  assert.equal(state.schedulerReads, 0);
  assert.equal(await client.stop(), 'restoration_pending');
});

test('a late affirmative choice records no admission and a decline still reaches the alternative', async () => {
  for (const digit of ['1', '0']) {
    const { open, connect, live, state, initial, arm, pending } = setup();
    const client = connect(await open());
    assert.equal(await client.link(), 'prepared');
    await arm();
    assert.match(await live.carrier('inbound'), /<Play>/);
    state.at = initial.source.route.expiresAt - 28000;
    assert.match(await live.carrier('notice'), /<Gather /);
    state.at += 5001;
    const response = await live.carrier('choice', { Digits: digit });
    if (digit === '1') assert.equal(response, hangup);
    else assert.match(response, /<Play>/);
    const { callKey } = await pending.journal.read('visit', pending.permit);
    assert.equal(pending.f.count('admission'), 0);
    assert.equal(await pending.journal.read('dial', callKey), null);
    assert.equal(state.requests.length, 0);
    assert.equal(await client.stop(), 'restoration_pending');
  }
});

test('the exact minimum remaining link time keeps the original bounded Dial', async () => {
  const { open, connect, live, state, initial, arm, pending } = setup();
  const client = connect(await open());
  assert.equal(await client.link(), 'prepared');
  await arm();
  state.at = initial.source.route.expiresAt - 33000;
  assert.match(await live.carrier('inbound'), /<Play>/);
  state.at += 5000;
  assert.match(await live.carrier('notice'), /<Gather /);
  state.at += 5000;
  const xml = await live.carrier('choice', { Digits: '1' });
  assert.match(xml, /<Dial .*timeLimit="1"/);
  assert.equal(pending.f.count('admission'), 1);
  assert.equal(await client.stop(), 'restoration_pending');
});

test('time spent confirming the Job can close admission at each step', async () => {
  for (const step of ['inspection', 'inbound', 'choice']) {
    const { open, connect, live, state, initial, arm, pending } = setup();
    const client = connect(await open());
    assert.equal(await client.link(), 'prepared');
    await arm();
    state.at = initial.source.route.expiresAt - 33000;
    if (step === 'choice') {
      assert.match(await live.carrier('inbound'), /<Play>/);
      state.at += 5000;
      assert.match(await live.carrier('notice'), /<Gather /);
      state.at += 5000;
    }
    const before = state.schedulerReads;
    state.schedulerResult = observation => {
      state.at++;
      return [observation];
    };
    if (step === 'inspection') assert.equal(await client.inspect(), 'job_unconfirmed');
    else if (step === 'inbound') assert.equal(await live.carrier('inbound'), reject);
    else assert.equal(await live.carrier('choice', { Digits: '1' }), hangup);
    assert.equal(state.schedulerReads, before + 1);
    assert.equal(pending.f.count('admission'), 0);
    if (step !== 'choice') assert.equal(await pending.journal.read('visit', pending.permit), null);
    assert.equal(await client.stop(), 'restoration_pending');
  }
});

test('a call or Stop during a processor check supersedes the scheduler response', async () => {
  for (const stop of [false, true]) {
    const { connect, open, state, arm, live } = setup();
    const first = connect(await open());
    assert.equal(await first.link(), 'prepared');
    await arm();
    const cold = connect(await open());
    const started = Promise.withResolvers();
    const finish = Promise.withResolvers();
    state.schedulerResult = async row => {
      delete state.schedulerResult;
      started.resolve('reading');
      await finish.promise;
      return [row];
    };
    const pending = first.inspect();
    try {
      assert.equal(await Promise.race([started.promise, pending]), 'reading');
      if (stop) assert.equal(await cold.stop(), 'restoration_pending');
      else assert.match(await live.carrier('inbound'), /<Play>/);
    } finally { finish.resolve(); }
    assert.equal(await pending, 'job_unconfirmed');
    assert.equal(await cold.inspect(), 'job_unconfirmed');
    assert.equal(state.schedulerReads, stop ? 1 : 2);
    assert.equal(state.requests.length + state.messages.length, 0);
  }
});

test('Link alone cannot admit a call when the dedicated Job has no reservation', async () => {
  const { open, connect, live, state, pending } = setup();
  const client = connect(await open());
  assert.equal(await client.link(), 'prepared');
  assert.equal(await live.carrier('inbound'), reject);
  assert.equal(state.schedulerReads, 0);
  assert.equal(await pending.journal.read('visit', pending.permit), null);
  assert.equal(state.requests.length + state.messages.length, 0);
  assert.equal(await client.stop(), 'restoration_pending');
});

test('an old reservation cannot substitute for one fresh, matching running settlement Job', async () => {
  const { open, connect, live, state, pending, arm } = setup();
  const client = connect(await open());
  assert.equal(await client.link(), 'prepared');
  await arm();
  const failures = [
    () => [], row => [row, row], () => { throw new Error('Unavailable'); },
    row => [{ ...row, observedAt: state.at - 1 }], row => [{ ...row, observedAt: state.at + 1 }],
    row => [{ ...row, release: '0'.repeat(64) }],
    row => [{ ...row, record: { ...row.record, job_status: 'CANCELLED' } }],
    row => [{ ...row, record: { ...row.record, job_id: '78', parent_job_id: '78' } }],
    row => [{ ...row, record: { ...row.record, retried_count: 1 } }],
    row => { row.record.job_meta_details.target_details.target_name = 'demo_terminal_check'; return [row]; },
    row => { row.record.job_meta_details.job_config.number_of_retries = 1; return [row]; },
    row => { row.record.job_meta_details.jobpool_details.project_details.environment = 'Production'; return [row]; },
  ];
  for (const result of failures) {
    state.schedulerResult = result;
    assert.equal(await live.carrier('inbound'), reject);
    assert.equal(await pending.journal.read('visit', pending.permit), null);
  }
  assert.equal(state.schedulerReads, failures.length);
  assert.equal(state.requests.length + state.messages.length, 0);
  assert.equal(await client.stop(), 'restoration_pending');
});

test('lost Job evidence blocks Dial but never prevents the keypad alternative or Stop', async () => {
  for (const digit of ['1', '0']) {
    const { open, connect, live, state, job, arm } = setup();
    const client = connect(await open());
    assert.equal(await client.link(), 'prepared');
    await arm();
    assert.match(await live.carrier('inbound'), /<Play>/);
    state.at += 5000;
    assert.match(await live.carrier('notice'), /<Gather /);
    state.at += 5000;
    job.record.job_status = 'FAILED';
    const reply = await live.carrier('choice', { Digits: digit });
    if (digit === '1') assert.equal(reply, hangup);
    else assert.match(reply, /<Play>/);
    assert.equal(state.schedulerReads, digit === '1' ? 2 : 1);
    assert.equal(state.requests.length, 0);
    assert.equal(await client.stop(), 'restoration_pending');
  }
});

test('a cancelled Job blocks Live acceptance or media release after a valid Dial', async () => {
  for (const phase of ['accept', 'screen']) {
    const { open, connect, live, state, job, arm } = setup();
    const client = connect(await open());
    assert.equal(await client.link(), 'prepared');
    await arm();
    await live.dial();
    if (phase === 'accept') {
      job.record.job_status = 'CANCELLED';
      await live.incoming(live.render());
      assert.equal(state.requests.length, 0);
    } else {
      assert.equal((await live.incoming(live.render())).status, 204);
      state.at += 1000;
      assert.equal(await live.f.send('session.started', { session: state.snapshot }), 'ready');
      await live.carrier('leg', { SequenceNumber: '1' });
      const headers = JSON.parse(live.f.incoming().rawBody).data.sip_headers;
      const sip = headers.find(h => h.name === 'Call-ID').value;
      job.record.job_status = 'CANCELLED';
      assert.equal(await live.carrier('screen', { SipCallId: sip }), hangup);
    }
    assert.equal(state.messages.length, 0);
    assert.equal(await client.stop(), 'restoration_pending');
  }
});

test('the three mounted listeners serve the same signed release and a cold Stop contains it', async () => {
  const { open, connect, live, state, pending, arm } = setup();
  const host = await open();
  const { link } = connect(host);
  const { f, dial, screen, incoming, render } = live;
  assert.equal(await (await post(host.endpoints.carrier, f.twilio('inbound'))).text(), reject);
  assert.equal(await link(), 'prepared');
  await arm();
  assert.equal(state.schedulerReads, 0);
  await dial();
  assert.equal((await incoming(render())).status, 204);
  await screen();
  assert.equal(state.schedulerReads, 4);
  assert.equal(state.requests.length, 1);
  const after = connect(await open());
  assert.equal(await after.stop(), 'restoration_pending');
  assert.equal(await pending.journal.read('revoked', pending.permit), true);
  assert.equal(state.end.length, 1);
  assert.equal(state.schedulerReads, 4);
  assert.equal(state.messages.length, 0);
});

for (const field of ['link', 'operatorLink']) {
  for (const action of ['stop', 'take carrier traffic', 'admit']) {
    test('a pre-Link replica with a different ' + field + ' cannot ' + action + ' for the selected visit', async () => {
      const { open, connect, initial, state, pending, live, arm } = setup();
      const changed = { ...initial, [field]: { ...initial[field], credential: randomBytes(32).toString('hex') } };
      const [a, b] = await Promise.all([open(), open(changed)]);
      const owner = connect(a);
      const loser = connect(b, changed.operatorLink);
      assert.equal(await owner.link(), 'prepared');
      await arm();
      assert.equal(await loser.link(), 'held');
      if (action === 'stop') assert.equal(await loser.stop(), 'stop_unconfirmed');
      if (action === 'take carrier traffic') {
        assert.equal(await (await post(b.endpoints.carrier, live.f.twilio('inbound'))).text(), reject);
      }
      if (action === 'admit') {
        connect(a);
        await live.dial();
        connect(b, changed.operatorLink);
        await live.incoming(live.render({ link: changed.link }));
        assert.equal(state.requests.length, 0);
      }
      assert.equal(state.suspended, undefined);
      assert.equal(await pending.journal.read('revoked', pending.permit), null);
      assert.equal(pending.inserts.length, 1);
      assert.equal(await owner.stop(), 'restoration_pending');
    });
  }
}

test('simultaneous channel claims and a lost write reply leave one Link and only its winner can resume', async () => {
  const { open, connect, initial, pending, db } = setup();
  const rival = { ...initial, operatorLink: { ...initial.operatorLink, credential: randomBytes(32).toString('hex') } };
  const selections = [initial, rival];
  const hosts = await Promise.all(selections.map(value => open(value)));
  const clients = hosts.map((host, index) => connect(host, selections[index].operatorLink));
  db.state.lose = true;
  const outcomes = await Promise.all(clients.map(client => client.link()));
  assert.deepEqual(outcomes.slice().sort(), ['held', 'prepared']);
  const winner = outcomes.indexOf('prepared');
  const loser = 1 - winner;
  assert.equal(await clients[loser].stop(), 'stop_unconfirmed');
  assert.equal(await pending.journal.read('revoked', pending.permit), null);
  await assert.rejects(open(selections[loser]), unavailable);
  const cold = connect(await open(selections[winner]), selections[winner].operatorLink);
  const writes = db.state.attempts.length;
  assert.equal(await cold.link(), 'verified');
  assert.equal(db.state.attempts.length, writes);
  assert.equal(pending.inserts.length, 1);
  assert.equal(await cold.stop(), 'restoration_pending');
});

test('credential loss during an SDK login vetoes both an effect and a subsequent Link write', async () => {
  for (const role of ['reader', 'effectAuditor', 'assignmentWriter', 'effectWriter']) {
    for (const stage of ['beforeEffect', 'beforeWrite']) {
      const { open, connect, initial, state, db, pending } = setup();
      const client = connect(await open());
      state[stage] = () => { initial[role].credential = { ...initial[role].credential }; };
      assert.equal(await client.link(), 'held', role + ' ' + stage);
      assert.equal(pending.inserts.length, 0);
      assert.equal(db.rows.size, stage === 'beforeEffect' ? 0 : 2);
      assert.equal(state.assigned, null);
    }
  }
});

async function completeVisit(ingress, shared) {
  const first = setup(shared, undefined, ingress);
  const { pending, live, state } = first;
  const host = ingress ? first.cold('mounted') : await first.open();
  const original = first.connect(host);
  assert.equal(await original.link(), 'prepared');
  await first.arm();
  await live.dial();
  assert.equal((await live.incoming(live.render())).status, 204);
  await live.screen();
  state.at += 3000;
  const { f } = live;
  assert.equal(await f.tool(1, false, { callback_number: disputed, callback_confirmed: false }), 'received');
  state.at += 7000;
  assert.equal(await f.tool(2, true), 'received');
  state.at += 10000;
  state.completed = { status: 'completed', end_time: new Date(state.at).toUTCString(), duration: '32' };
  state.child = { ...state.completed, duration: '20' };
  assert.equal(await f.close(), 'closed');
  await live.carrier('closed', { CallStatus: 'completed', CallDuration: '32' });
  await live.carrier('leg', { CallStatus: 'completed', SequenceNumber: '2', CallDuration: '20' });
  assert.equal(await live.authority().settle(), 'stored');
  if (shared?.mode === 'qualification') assert.equal(state.messages.length, 0);
  else {
    assert.equal(await f.dispatch(), 'accepted');
    assert.equal(await f.dispatch(), 'replay');
    await f.receive();
    const { request, delivery } = await f.read();
    assert.equal(request.callbackNumber, finalNumber);
    assert.equal(delivery.sylvaraObservedAt, state.at);
    assert.equal(state.messages.length, 1);
  }
  assert.equal(pending.inserts.length, 1);
  assert.equal(await original.stop(), 'restoration_pending');
  return { first, host, original, f };
}

test('one corrected request survives cold readback and the approved successor uses the original listeners', async () => {
  const { first, host, original, f } = await completeVisit();
  const { initial } = first;
  const second = first.next();
  const successor = Object.freeze(second.initial);
  await assert.rejects(second.open(), unavailable);
  await assert.rejects(second.open({}, { previousRelease: initial.release }), unavailable);
  assert.equal(await host.advance(successor.release, successor, signal()), 'held');
  assert.equal(await host.advance(initial.release, successor, signal()), 'selected');
  const claimed = await second.open({}, { previousRelease: initial.release });
  assert.equal(await second.connect(claimed).link(), 'held');
  assert.equal(second.pending.inserts.length, 0);
  assert.equal(await second.connect(host).link(), 'prepared');
  assert.equal(await original.stop(), 'stop_unconfirmed');
  const cold = await second.open({}, { previousRelease: initial.release });
  assert.equal(await second.connect(cold).link(), 'verified');
  assert.equal(await second.connect(cold).stop(), 'restoration_pending');
  assert.equal(second.pending.inserts.length, 1);
  assert.equal(second.state.messages.length, 0);
  assert.equal(f.count('request'), 1);
  assert.equal(f.count('notification'), 1);
});

test('a cold successor Link needs the original private pair through final predecessor checks', async () => {
  const { first, f } = await completeVisit('https://authority.example.invalid');
  const prior = first.privateRelease(null);
  const release = first.initial.release;
  const second = first.next();
  const { pending, state, live, connect, cold } = second;
  const client = (predecessor, operator) => connect(cold('mounted', release, predecessor), operator);
  assert.equal(await client().link(), 'held');
  assert.equal(await client(second.privateRelease(null)).link(), 'held');
  assert.equal(await client(Object.freeze({ ...prior, previousRelease: '7'.repeat(64) })).link(), 'held');
  assert.equal(await client(prior, { release }).link(), 'held');
  assert.equal(await client(prior, { credential: first.initial.operatorLink.credential }).link(), 'held');
  assert.equal(await client(prior, { selector: Object.freeze({ ...first.initial.selector }) }).link(), 'held');
  const reserved = () => pending.journal.read('line_successor', release);
  assert.equal(await reserved(), null);
  // Interrupt after the channel claim and before the second approval
  // check. A cold single-release process must not complete this Link.
  state.beforeEffect = () => { state.approval = false; };
  assert.equal(await client(prior).link(), 'held');
  assert.ok(await reserved());
  assert.equal(pending.inserts.length, 0);
  delete state.beforeEffect;
  state.approval = true;
  assert.equal(await client().link(), 'held');
  // A second verified pair can observe a claim. It cannot turn an
  // interrupted first insert into permission to dispatch a second one.
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  state.beforeWrite = () => { started.resolve('writing'); return resume.promise; };
  const winner = client(prior).link();
  try {
    assert.equal(await Promise.race([started.promise, winner]), 'writing');
    assert.equal(await client(prior).link(), 'held');
  } finally { resume.resolve(); }
  assert.equal(await winner, 'prepared');
  assert.equal(await client().link(), 'verified');
  assert.equal(pending.inserts.length, 1);
  await second.arm();
  assert.equal(await client(prior).inspect(), 'job_observed');
  assert.equal(await client().inspect(), 'job_observed');
  assert.equal(pending.inserts.length, 1);
  await live.dial();
  assert.equal((await live.incoming(live.render())).status, 204);
  await live.screen();
  // Stop belongs to B. Loss of A's reader after the transition cannot
  // remove this independent control or permit another notification.
  prior.initial.reader.credential.strictScope = false;
  assert.equal(await client(prior).stop(), 'restoration_pending');
  assert.equal(await pending.journal.read('revoked', pending.permit), true);
  assert.equal(state.messages.length, 0);
  assert.equal(f.count('request'), 1);
  assert.equal(f.count('notification'), 1);
});

test('an unconfirmed cold listener cannot claim an independent suspension without evidence of its channel', async () => {
  const { cold, connect, initial, state } = setup(undefined, undefined, 'https://authority.example.invalid');
  assert.equal(await connect(cold('public')).link(), 'prepared');
  initial.effectAuditor.credential.strictScope = false;
  assert.equal(await connect(cold('public')).stop(), 'stop_unconfirmed');
  assert.ok(!state.suspended);
});

test('a broken private reader prevents new work but preserves independent suspension and readback', async () => {
  const { open, connect, initial, state, db } = setup();
  const client = connect(await open());
  assert.equal(await client.link(), 'prepared');
  initial.effectAuditor.credential.strictScope = false;
  const count = db.rows.size;
  assert.equal(await client.link(), 'held');
  assert.equal(await client.stop(), 'restoration_pending');
  assert.equal(state.suspended, true);
  assert.equal(db.rows.size, count);
  assert.equal(state.end.length + state.messages.length, 0);
});

for (const mode of ['public', 'mounted']) {
  test('three cold Advanced I/O handlers share only their original decision for ' + mode + ' paths', async () => {
    const { live, connect, cold, state, pending, arm } = setup(undefined, undefined, 'https://authority.example.invalid');
    const first = cold(mode);
    const client = connect(first);
    assert.equal(await client.link(), 'prepared');
    assert.equal(first.clients.size, 2);
    await arm();
    const restarted = cold(mode);
    const after = connect(restarted);
    assert.equal(await after.link(), 'verified');
    await live.dial();
    assert.equal((await live.incoming(live.render())).status, 204);
    await live.screen();
    assert.equal(state.requests.length, 1);
    assert.equal(state.schedulerReads, 4);
    assert.equal(await after.stop(), 'restoration_pending');
    assert.equal(await pending.journal.read('revoked', pending.permit), true);
    assert.ok(restarted.clients.size >= 16);
    assert.equal(pending.inserts.length, 1);
    assert.equal(state.end.length, 1);
    assert.equal(state.messages.length, 0);
  });
}

test('a running Job without time for the approved parent and its settlement cannot release a greeting', async () => {
  for (const failure of ['legacy', 'changed', 'expired', 'slow-read', 'extra']) {
    const shared = { writers: new Map(), material: signingMaterial(), rows: [], mode: 'qualification',
      parentBudgetSeconds: 60 };
    const { pending, initial, open, connect, live, state, job } = setup(shared);
    const client = connect(await open());
    assert.equal(await client.link(), 'prepared');
    const { journal, permit } = pending;
    const fields = ['settlement', initial.release, job.record.job_id];
    const admitBefore = state.at + 1000;
    const owner = journal.seal(...fields, admitBefore);
    const attempt = failure === 'legacy' ? journal.seal(...fields) : { owner, admitBefore };
    if (failure === 'changed') attempt.admitBefore++;
    if (failure === 'extra') attempt.other = true;
    assert.ok(await journal.claim('settlement', permit, attempt, signal()));
    if (failure === 'expired') state.at = admitBefore;
    if (failure === 'slow-read') state.schedulerResult = value => {
      state.at = admitBefore;
      return [value];
    };
    assert.equal(await client.inspect(), 'job_unconfirmed', failure);
    assert.equal(await live.carrier('inbound'), reject, failure);
    assert.equal(await journal.read('visit', permit), null);
    assert.equal(live.f.count('admission'), 0);
    assert.equal(await client.stop(), 'restoration_pending');
  }
});

test('the last safe pickup instant does not renew when the carrier or tablet reads the same Job', async () => {
  for (const delay of [false, true]) {
    const shared = { writers: new Map(), material: signingMaterial(), rows: [], mode: 'qualification',
      parentBudgetSeconds: 60 };
    const { arm, cold, connect, live, state, pending } = setup(shared, undefined, 'https://authority.example.invalid');
    const client = connect(cold('public'));
    assert.equal(await client.link(), 'prepared');
    await arm(state.at + 1000);
    state.at += 999;
    assert.equal(await client.inspect(), 'job_observed');
    if (delay) state.schedulerResult = value => {
      state.at++;
      return [value];
    };
    const result = await live.carrier('inbound');
    if (delay) {
      assert.equal(result, reject);
      assert.equal(await pending.journal.read('visit', pending.permit), null);
    } else {
      assert.match(result, /<Play>/);
      // This deadline governs pickup. The admitted parent keeps its own clock.
      state.at += 5000;
      assert.match(await live.carrier('notice'), /<Gather /);
      state.at += 5000;
      assert.match(await live.carrier('choice', { Digits: '1' }), /<Dial /);
      assert.equal(live.f.count('admission'), 1);
    }
  }
});

test('a cold qualification issues exactly one signed-release parent limit before the screened call', async () => {
  const shared = { writers: new Map(), material: signingMaterial(), rows: [], mode: 'qualification',
    parentBudgetSeconds: 60, applyParentLimit: true };
  const { f } = await completeVisit('https://authority.example.invalid', shared);
  assert.equal(f.state.limitUpdates, 1);
  assert.equal(f.count('notification'), 0);
  assert.equal(f.count('request'), 1);
});

test('a lost settlement worker during the duration command blocks admission and replay', async () => {
  const shared = { writers: new Map(), material: signingMaterial(), rows: [], mode: 'qualification',
    parentBudgetSeconds: 60, applyParentLimit: true };
  const { cold, connect, live, arm, state } = setup(shared, undefined, 'https://authority.example.invalid');
  assert.equal(await connect(cold('public')).link(), 'prepared');
  await arm();
  assert.match(await live.carrier('inbound'), /<Play>/);
  state.at += 5000;
  assert.match(await live.carrier('notice'), /<Gather /);
  state.at += 5000;
  state.onLimitUpdate = () => { state.schedulerResult = () => []; };
  assert.equal(await live.carrier('choice', { Digits: '1' }), hangup);
  delete state.schedulerResult;
  assert.equal(await live.carrier('choice', { Digits: '1' }), hangup);
  assert.equal(state.limitUpdates, 1);
  assert.equal(live.f.count('admission'), 0);
  assert.equal(live.f.count('request'), 0);
});

test('a cold restart cannot reissue an uncertain parent limit or downgrade the approved command', async () => {
  const shared = { writers: new Map(), material: signingMaterial(), rows: [], mode: 'qualification',
    parentBudgetSeconds: 60, applyParentLimit: true };
  const { open, cold, initial, connect, live, arm, state } = setup(shared, undefined, 'https://authority.example.invalid');
  const { applyParentLimit, ...unlimited } = initial.carrier;
  assert.equal(applyParentLimit, true);
  await assert.rejects(open({ carrier: unlimited }), unavailable);
  assert.equal(await connect(cold('public')).link(), 'prepared');
  await arm();
  assert.match(await live.carrier('inbound'), /<Play>/);
  state.at += 5000;
  assert.match(await live.carrier('notice'), /<Gather /);
  state.at += 5000;
  state.loseLimit = true;
  assert.equal(await live.carrier('choice', { Digits: '1' }), hangup);
  assert.equal(await connect(cold('public')).link(), 'verified');
  state.loseLimit = false;
  assert.equal(await live.carrier('choice', { Digits: '1' }), hangup);
  assert.equal(state.limitUpdates, 1);
  assert.equal(live.f.count('admission'), 0);
  assert.equal(live.f.count('request'), 0);
});

test('cold qualification keeps the encrypted archive on the private control role only', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { directNoticeVersion } = require('../scripts/review-direct-media');
  const conversation = { purpose: 'fictional_qa', deleteAt: NOW + 86400000, archiveRef: 'a'.repeat(64),
    reviewerRef: 'b'.repeat(64), noticeVersion: directNoticeVersion({
      noticeSha256: 'c'.repeat(64), alternativeSha256: 'd'.repeat(64),
    }) };
  const records = [];
  const archive = Object.freeze({ archiveRef: conversation.archiveRef, key: createSecretKey(randomBytes(32)),
    insertOnce(row) { records.push(structuredClone(row)); return 'inserted'; },
    inspect(key) { return records.filter(row => row.reviewKey === key); } });
  const shared = { writers: new Map(), material: signingMaterial(), rows: [], mode: 'qualification',
    conversation, archive };
  const { cold, connect, state, live, arm } = setup(shared, undefined, 'https://authority.example.invalid');
  Object.assign(state.grant, { conversation, transcriptionApproved: true, deletionVerified: true });
  const client = connect(cold('public'));
  assert.equal(await client.link(), 'prepared');
  await arm();
  await live.dial();
  const worker = live.render();
  t.after(() => worker.shutdown());
  await live.incoming(worker);
  await live.screen();
  t.mock.timers.tick(1000);
  await new Promise(resolve => setImmediate(resolve));
  await live.f.send('session.input_transcript.delta', { delta: 'The sink is leaking.', start_ms: 1000, end_ms: 1300 });
  await live.f.send('session.output_transcript.delta', { delta: 'Is the water off?', start_ms: 1400, end_ms: 1900 });
  state.at = NOW + 32000;
  assert.equal(await live.f.close(), 'closed');
  assert.equal(records.length, 1);
  assert.equal(records[0].deleteAt, conversation.deleteAt);
  assert.equal(state.messages.length, 0);
  assert.equal(await client.stop(), 'restoration_pending');
});

test('a private qualification pins one signing key for all seven carrier callbacks across cold starts', async () => {
  const ingress = 'https://authority.example.invalid';
  const id = () => 'webhooks_sharedkey_' + randomBytes(13).toString('hex');
  const webhookKey = { id: id(), secret: randomBytes(32).toString('base64') };
  const material = { ...signingMaterial(), webhookKey };
  const shared = { writers: new Map(), rows: [], mode: 'qualification', material };
  const { open, initial, cold, live, connect, arm, state } = setup(shared, undefined, ingress);
  const { carrier, keys } = initial;
  for (const other of [undefined, { ...webhookKey, id: id() }, { ...webhookKey, id: 'bad' },
    { ...webhookKey, secret: ' '.repeat(32) }, { ...webhookKey, secret: keys.controller.secret },
    { ...webhookKey, extra: true }]) {
    await assert.rejects(open({ carrier: { ...carrier, webhookKey: other } }), unavailable);
  }
  await assert.rejects(open({ carrier: { ...carrier, authToken: material.twilio } }), unavailable);
  assert.throws(() => fixture('a', undefined, { material, mode: 'alias' }));
  assert.equal(state.assigned, null);

  const header = 'x-twilio-webhooks-signature-settings';
  const { endpoints, clients } = cold('mounted');
  const legacy = setup(undefined, undefined, ingress);
  const request = live.f.twilio('inbound', { Other: 'one + two & three' });
  const value = request.headers.get(header);
  async function rejected(listener, packet) {
    const reply = await post(listener, packet);
    assert.equal(reply.status, 200);
    assert.equal(await reply.text(), '<Response><Reject/></Response>');
  }
  for (const other of [null, value.replace(webhookKey.id, id()), value.replace('SHA256', 'SHA1'),
    value + ',extra=unexpected', value + ', ' + value]) {
    const headers = new Headers(request.headers);
    if (other === null) headers.delete(header);
    else headers.set(header, other);
    await rejected(endpoints.carrier, { ...request, headers });
  }
  const altered = Buffer.concat([request.rawBody, Buffer.from('&Additional=changed')]);
  await rejected(endpoints.carrier, { ...request, rawBody: altered });
  const original = legacy.live.f.twilio('inbound');
  await rejected(endpoints.carrier, original);
  assert.equal(clients.size, 0);
  const old = legacy.cold('public');
  original.headers.set(header, value);
  await rejected(old.endpoints.carrier, original);
  assert.equal(old.clients.size, 0);

  request.headers.set(header, value.replace(',', ', '));
  assert.equal(await (await post(endpoints.carrier, request)).text(), reject);
  assert.equal(clients.size, 2);
  const client = connect(cold('public'));
  assert.equal(await client.link(), 'prepared');
  await arm();
  await live.dial();
  assert.equal((await live.incoming(live.render())).status, 204);
  await live.screen();
  state.at = NOW + 32000;
  await live.finishCarrier();
  assert.equal(state.messages.length, 0);
});

test('phone-only admission pins the purpose through a cold restart and a running Job check', async () => {
  const shared = { writers: new Map(), material: signingMaterial(), rows: [], mode: 'qualification' };
  const { open, cold, initial, connect, live, arm, state, pending } =
    setup(shared, undefined, 'https://authority.example.invalid');
  const { mode, ...wrong } = initial;
  assert.equal(mode, 'qualification');
  await assert.rejects(open({}, { initial: Object.freeze(wrong) }), unavailable);
  await assert.rejects(open({ mode: 'alias' }), unavailable);
  const first = connect(cold('public'));
  assert.equal(await first.link(), 'prepared');
  assert.equal(await live.carrier('inbound'), reject);
  await arm();
  const original = connect(cold('public'));
  assert.equal(await original.link(), 'verified');
  await live.dial();
  assert.equal((await live.incoming(live.render())).status, 204);
  await live.screen();
  assert.equal(state.schedulerReads, 4);
  assert.equal(await original.stop(), 'restoration_pending');
  assert.equal(await pending.journal.read('revoked', pending.permit), true);
  assert.equal(state.messages.length, 0);
});

test('an approved delivery visit can follow a closed qualification only with a fresh Link and Job', async () => {
  const shared = { writers: new Map(), material: signingMaterial(), rows: [], mode: 'qualification' };
  const { first, f } = await completeVisit('https://authority.example.invalid', shared);
  shared.mode = 'alias';
  const second = first.next();
  const { release } = first.initial;
  assert.notEqual(second.initial.release, release);
  const prior = first.privateRelease(null);
  const { mode, ...wrong } = prior.initial;
  assert.equal(mode, 'qualification');
  assert.equal(await second.connect(second.cold('public', release,
    Object.freeze({ ...prior, initial: Object.freeze(wrong) }))).link(), 'held');
  assert.equal(await second.connect(second.cold('public', release, prior)).link(), 'prepared');
  const client = second.connect(second.cold('public', release));
  assert.equal(await client.link(), 'verified');
  assert.equal(await second.live.carrier('inbound'), reject);
  await second.arm();
  await second.live.dial();
  assert.equal((await second.live.incoming(second.live.render())).status, 204);
  await second.live.screen();
  assert.equal(await client.stop(), 'restoration_pending');
  assert.equal(f.count('request'), 1);
  assert.equal(f.count('notification'), 0);
});

test('a cold authorization read and delayed POST body cannot make an early digit timely', async () => {
  const { live, connect, cold, state, arm } = setup(undefined, undefined, 'https://authority.example.invalid');
  const host = cold('mounted');
  const client = connect(host);
  assert.equal(await client.link(), 'prepared');
  await arm();
  assert.match(await live.carrier('inbound'), /<Play>/);
  state.at += 5000;
  assert.match(await live.carrier('notice'), /<Gather /);
  const { keypadWindowMs } = live.f.options.source.route;
  state.at += keypadWindowMs - 1;
  const result = await post(host.endpoints.carrier, live.f.twilio('choice', { Digits: '1' }), () => { state.at += 2; });
  assert.equal(await result.text(), hangup);
  assert.equal(state.schedulerReads, 1);
  assert.equal(live.f.count('admission'), 0);
  assert.equal(await client.stop(), 'restoration_pending');
});
