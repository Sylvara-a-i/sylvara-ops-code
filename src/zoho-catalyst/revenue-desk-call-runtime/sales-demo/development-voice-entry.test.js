'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { Readable } = require('node:stream');
const { compileFunction } = require('node:vm');
const { catalystCallback } = require('./telnyx-callbacks');

const origin = 'https://demo.development.catalystserverless.com';
const projectId = '101';
const sourceRevision = 'a'.repeat(40);
const at = Date.parse('2026-05-10T12:00:00Z');
const callback = 'demo_voice';
const jobs = { demo_terminal_check: 'terminal', demo_call_watch: 'monitor' };

function boundApps({ writer, mail, telnyx }) {
  return [writer.app, mail.app, telnyx.commands.app, telnyx.readback.grant.app];
}

function fixture(target) {
  const binding = { target, projectId, origin, sourceRevision, hostSha256: 'b'.repeat(64) };
  const time = { opensAt: at, expiresAt: at + 120000 };
  const selector = { projectId, operator: 'c'.repeat(64), visitKey: 'd'.repeat(64), revision: 'e'.repeat(64) };
  const role = { strictScope: true, getCurrentUser: () => 'user', getCurrentUserType: () => 'user' };
  const config = Object.freeze({ projectId, environment: 'Development' });
  const settings = {
    enabled: true, origin, selector, timeoutMs: 5000, keySecret: 'synthetic', eventSecret: 'fixture',
    plans: [{ route: { noticeDurationMs: 4000 } }], readConfirmation() {}, writer: { projectId },
    auditor: { config }, permit: { publicKey: {}, rowId: '8', auditor: { config, credential: role },
      review: { sourceRevision, decisionDigest: 'f'.repeat(64) } },
    mail: { approval: { projectId, visitKey: selector.visitKey, ...time } },
    telnyx: { watchdog: { maxCallMs: 30000, maxStepMs: 3500 }, tablet: { auditor: { config } },
      assistantId: 'assistant', assistantVersionId: 'version', model: 'demo', connectionId: 'inbound',
      noticeMediaName: 'notice', noticeVersion: '1', templateRevision: '1', toolSecret: 'tool',
      publicKey: {}, readConsent() {}, callIndex: {},
      readback: { accountRef: 'demo', selector, readApproval() {}, readAccess() {},
        grant: { connectionId: 'inventory', expiresAt: time.expiresAt, grantDigest: '7'.repeat(64) } },
      commands: { environment: 'Development', accountRef: 'demo', connectionId: 'commands',
        retries: 0, expiresAt: time.expiresAt, grantDigest: '8'.repeat(64) } },
    terminal: { projectId, poolId: '22', functionId: '33', jobName: 'settle', ...time },
    monitor: { projectId, poolId: '22', functionId: '44', jobName: 'watch', ...time },
  };
  const env = { X_ZOHO_CATALYST_ENVIRONMENT: 'Development' };
  const state = { settings, binding, env, at, remaining: 120000, targets: [], resolved: [], factories: [],
    sdk: [], delivered: [], closures: [], ready: true };
  const now = () => state.at;
  const sdk = { initialize(...args) {
    assert.equal(this, sdk);
    state.sdk.push(args);
    if (state.initializationError) throw new Error('synthetic private diagnostic');
    const app = { config: { projectId, environment: 'Development', projectKey: 'synthetic' },
      credential: { strictScope: true, getCurrentUser: () => 'admin', getCurrentUserType: () => 'admin' } };
    return state.open ? state.open(app, args) : app;
  } };
  const host = { resolveVoice(...args) {
    state.resolved.push(args);
    if (state.unavailable) throw new Error('synthetic private diagnostic');
    for (const value of [settings.selector, settings.permit?.review, settings.permit, settings.terminal, settings.monitor,
      settings.writer, settings.mail, settings.telnyx, settings.telnyx.commands,
      settings.telnyx.readback, settings.telnyx.readback.grant]) {
      Object.freeze(value);
    }
    return Object.freeze({ ...settings });
  } };
  const loader = { loadPrivateSource(...args) {
    state.targets.push(args);
    return { binding: Object.freeze(binding), host: Object.freeze(host) };
  } };
  const factory = {
    createDevelopmentVoiceHost(...args) {
      state.factories.push(args);
      const { initialize, timeoutMs } = args[0];
      // Use the deployed adapter's actual path, header and raw-body checks.
      const runtime = { inspect() {}, tablet: { readResult() {} },
        receive(packet) { state.delivered.push(['event', packet.body]); return state.outcome ?? 'waiting'; },
        tool(packet) { state.delivered.push(['tool', packet.body]); return 'waiting'; } };
      const invoke = catalystCallback({ origin, projectId, env, initialize, timeoutMs, runtime,
        replyStatus(tool) { return state.finish ? state.finish(tool) : 200; } });
      return { callback(req, res, started) {
        state.started = started;
        return invoke(req, res);
      } };
    },
  };
  const jobFactory = (name, ...args) => {
    assert.equal(name, roleName);
    state.factories.push(args);
    return (job, context) => {
      if (args[1].confirmVisit) {
        if (state.schedulerMismatch) return context.closeWithFailure();
        try { args[1].confirmVisit(); } catch { return context.closeWithFailure(); }
      }
      state.delivered.push([job, context]);
      return context.closeWithSuccess();
    };
  };
  function load(file, imports) {
    const entry = {};
    const factory = compileFunction(readFileSync(require.resolve(file), 'utf8'),
      ['module', 'require', 'process', 'Date']);
    factory(entry, name => Object.hasOwn(imports, name) ? imports[name] : require(name), { env }, { now });
    return entry.exports;
  }
  const shared = load('./development-voice-settings', {
    './catalyst-insert': { developmentSdkReady: () => state.ready }, './development-private-source': loader,
    'zcatalyst-sdk-node': sdk,
  });
  const roleName = jobs[target];
  state.entry = target === callback ? load('./development-voice-entry', {
    './development-voice-host': factory, './development-voice-settings': shared,
  }) : load('./development-job/' + roleName + '-entry', {
    '../development-voice-settings': shared,
    './terminal': { createTerminalJob: (...args) => state.real ? require('./development-job/terminal').createTerminalJob(...args)
      : jobFactory('terminal', ...args) },
    './monitor': { createMonitorJob: (...args) => state.real ? require('./development-job/monitor').createMonitorJob(...args)
      : jobFactory('monitor', ...args) },
  });
  state.request = async (url = '/admit', body = Buffer.from('{"raw":true}')) => {
    const headers = { host: new URL(origin).host, 'x-zc-projectid': projectId, 'x-zc-environment': 'Development',
      'content-type': 'application/json', 'telnyx-signature-ed25519': 'synthetic', 'telnyx-timestamp': '1',
      'content-length': String(body.length), ...(url.endsWith('final-intake') ? { authorization: 'synthetic' } : {}) };
    const req = Object.assign(Readable.from([body], { objectMode: false }), { method: 'POST', url, headers,
      complete: true, rawTrailers: [], headersDistinct: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, [v]])) });
    const res = { setHeader() {}, end(value) { this.body = value; } };
    state.changeRequest?.(req);
    await state.entry(req, res);
    assert.deepEqual(JSON.parse(res.body), { accepted: res.statusCode === 200 });
    return res.statusCode;
  };
  state.context = {
    getRemainingExecutionTimeMs: () => state.remaining,
    closeWithSuccess() { state.closures.push('success'); },
    closeWithFailure() { state.closures.push('failure'); },
  };
  state.now = now;
  return state;
}

test('callback resolves each invocation without request input and delegates only the two original signed paths', async () => {
  const f = fixture(callback);
  const payload = Buffer.from(' { "demo": 1 } ');
  assert.equal(await f.request('/server/demo_voice/admit', payload), 200);
  assert.equal(await f.request('/final-intake', payload), 200);
  for (const path of ['/inspect', '/settle', '/admit?visit=other']) assert.equal(await f.request(path), 409);
  assert.deepEqual(f.delivered, [['event', payload], ['tool', payload]]);
  assert.equal(f.sdk.length, 8);
  for (const [host, scope] of f.sdk) {
    assert.deepEqual(scope, { scope: 'admin' });
    assert.deepEqual(Object.keys(host.headers).sort(), ['x-zc-environment', 'x-zc-projectid']);
    assert.ok(Object.isFrozen(host) && Object.isFrozen(host.headers));
  }
  assert.deepEqual(f.targets, Array(5).fill([callback]));
  assert.deepEqual(f.resolved, Array(5).fill([]));
  assert.equal(Object.keys(f.entry).length, 0);
  for (const args of f.factories) {
    assert.equal(args.length, 1);
    assert.equal(args[0].env, f.env);
    assert.equal(args[0].now, f.now);
    assert.ok(Object.isFrozen(args[0]));
  }
  assert.notEqual(f.factories[0][0], f.factories[1][0]);
  const clients = f.factories.flatMap(([settings]) => boundApps(settings));
  assert.equal(new Set(clients).size, 8);
  assert.equal(new Set(clients.map(client => client.credential)).size, 8);
  assert.ok(clients.every(client => Object.isFrozen(client.config)));
  assert.equal(f.settings.writer.app, undefined);
  assert.equal(f.settings.telnyx.readback.grant.app, undefined);
});

test('the HTTP reply checks the clock after the final async dispatch', async () => {
  const f = fixture(callback);
  const seen = [];
  f.finish = tool => {
    seen.push([tool, f.delivered.length]);
    return tool ? 409 : 503;
  };
  assert.equal(await f.request('/admit'), 503);
  assert.equal(await f.request('/final-intake'), 409);
  assert.deepEqual(seen, [[false, 1], [true, 2]]);
  f.finish = () => { throw new Error('reply unavailable'); };
  assert.equal(await f.request('/admit'), 409);
  f.finish = () => Promise.resolve(200);
  assert.equal(await f.request('/admit'), 409);
});

test('a pickup retry rechecks approval while an independent Answer read race remains retryable', async () => {
  const f = fixture(callback);
  f.outcome = 'retry_pickup';
  f.finish = () => 200;
  assert.equal(await f.request('/admit'), 503);
  f.finish = () => 503;
  assert.equal(await f.request('/admit'), 503);
  f.finish = () => 409;
  assert.equal(await f.request('/admit'), 409);
  f.outcome = 'retry_delivery';
  assert.equal(await f.request('/admit'), 503);
});

test('pickup deadline starts at the private callback entry before binding the SDK clients', async t => {
  const f = fixture(callback);
  let tick = 10;
  t.mock.method(performance, 'now', () => tick);
  f.open = app => { tick += 25; return app; };
  for (const path of ['/admit', '/final-intake']) {
    const start = tick;
    assert.equal(await f.request(path), 200);
    assert.equal(f.started, start);
    assert.ok(tick > start);
  }
});

test('a callback cannot change the project, shadow SDK fields or substitute a reader during binding', async () => {
  for (const change of [
    req => { req.headersDistinct['x-zc-projectid'].push(projectId); },
    req => { req.headers['x-zc-environment'] = req.headersDistinct['x-zc-environment'][0] = 'Production'; },
    req => { req.headers.adminType = 'token'; },
    req => { req.headersDistinct['x-zc-project-key'] = ['one', 'two']; },
    req => { req.headers.host = req.headersDistinct.host[0] = 'wrong.invalid'; },
  ]) {
    const f = fixture(callback);
    f.changeRequest = change;
    assert.equal(await f.request(), 409);
    assert.equal(f.sdk.length, 0);
  }
  for (const edit of [
    app => { app.config.environment = 'Production'; },
    app => { app.config.projectId = '102'; },
    app => { app.credential.getCurrentUserType = () => 'user'; },
    app => { app.credential.strictScope = false; },
    (app, f) => { app.credential = f.settings.permit.auditor.credential; },
    (app, f) => { f.shared ??= app.credential; app.credential = f.shared; },
  ]) {
    const f = fixture(callback);
    f.open = app => { edit(app, f); return app; };
    assert.equal(await f.request(), 409);
    assert.equal(f.delivered.length + f.factories.length, 0);
  }
  const f = fixture(callback);
  f.changeRequest = req => req.once('end', () => {
    req.headers['x-zc-projectid'] = req.headersDistinct['x-zc-projectid'][0] = '102';
  });
  assert.equal(await f.request(), 409);
  assert.equal(f.delivered.length, 0);
});

test('late callback still reaches containment and a failed SDK initialization never reaches event processing', async () => {
  const f = fixture(callback);
  f.at += 121000;
  assert.equal(await f.request(), 200);
  f.initializationError = true;
  assert.equal(await f.request(), 409);
  assert.equal(f.delivered.length, 1);
});

test('a longer permit does not extend the actual 599 waits or spend the 15 second settlement reserve', async () => {
  for (const maxCallMs of [284499, 284500]) {
    const f = fixture(callback);
    const { terminal, monitor, mail, telnyx } = f.settings;
    for (const job of [terminal, monitor, mail.approval]) job.expiresAt = at + 900000;
    telnyx.watchdog.maxCallMs = maxCallMs;
    assert.equal(await f.request(), maxCallMs === 284499 ? 200 : 409);
  }
});

test('callback and both Jobs withhold on source drift, missing roles, impossible coverage or injected runtime controls', async () => {
  for (const target of [callback, ...Object.keys(jobs)]) {
    for (const mutate of [
      f => { f.unavailable = true; }, f => { f.ready = false; }, f => { f.env.DEBUG = 'yes'; },
      f => { f.binding.target = target === callback ? 'demo_call_watch' : callback; },
      f => { f.binding.origin += '.invalid'; }, f => { f.binding.projectId = '102'; },
      f => { f.binding.sourceRevision = 'b'.repeat(40); }, f => { f.settings.enabled = false; },
      f => { f.settings.selector.operator = 'bad'; }, f => { delete f.settings.terminal; },
      f => { delete f.settings.monitor; }, f => { delete f.settings.permit; },
      f => { f.settings.monitor.functionId = f.settings.terminal.functionId; },
      f => { f.settings.monitor.jobName = f.settings.terminal.jobName; },
      f => { f.settings.terminal.projectId = '102'; }, f => { f.settings.monitor.opensAt++; },
      f => { f.settings.terminal.expiresAt--; }, f => { f.settings.mail.approval.visitKey = '1'.repeat(64); },
      f => { f.settings.telnyx.watchdog.maxCallMs = 105000; },
      f => { f.settings.telnyx.watchdog.maxStepMs = 30000; },
      f => { f.settings.telnyx.watchdog.maxCallMs = 4000; },
      f => { f.settings.auditor = f.settings.telnyx.tablet.auditor; },
      f => { f.settings.writer.app = {}; }, f => { f.settings.mail.app = {}; },
      f => { f.settings.telnyx.commands.app = {}; },
      f => { f.settings.permit.auditor.credential.strictScope = false; },
      f => { f.settings.permit.auditor.config = Object.freeze({ projectId, environment: 'Production' }); },
      f => { f.settings.auditor.credential = f.settings.permit.auditor.credential; },
      f => { f.settings.telnyx.readback.grant.app = {}; },
      ...['env', 'now', 'initialize', 'readPermit', 'ready', 'insert'].map(name => f => { f.settings[name] = () => {}; }),
    ]) {
      const f = fixture(target);
      mutate(f);
      if (target === callback) assert.equal(await f.request(), 409, String(mutate));
      else {
        await f.entry(invocation('201'), f.context);
        assert.deepEqual(f.closures, ['failure'], String(mutate));
      }
      assert.equal(f.factories.length + f.sdk.length + f.delivered.length, 0, String(mutate));
    }
  }
});

function invocation(job_id, job_name) {
  return { getJobDetails: () => ({ job_id, job_name }) };
}

for (const [target, role] of Object.entries(jobs)) {
  test(target + ' binds one role, passes only the real initialize adapter and consumes a warm invocation', async () => {
    const f = fixture(target);
    const job = invocation('201', f.settings[role].jobName);
    await Promise.all([f.entry(job, f.context), f.entry(job, f.context)]);
    assert.deepEqual(f.closures, ['success', 'failure']);
    assert.deepEqual(f.targets, [[target]]);
    assert.deepEqual(f.resolved, [[]]);
    assert.deepEqual(f.delivered, [[job, f.context]]);
    const [[settings, injected]] = f.factories;
    assert.equal(settings.env, f.env);
    assert.equal(settings.now, f.now);
    assert.throws(() => injected.bindInvocation());
    const host = Object.freeze({ catalystHeaders: Object.freeze({ 'x-zc-projectid': projectId,
      'x-zc-environment': 'Development' }) });
    const scheduler = injected.initialize(host, { scope: 'admin' });
    const clients = boundApps(injected.bindInvocation());
    assert.equal(new Set([scheduler, ...clients]).size, 5);
    assert.equal(f.sdk.length, 5);
    assert.ok(f.sdk.every(([source, scope]) => source === host && scope.scope === 'admin'));
    assert.throws(() => injected.initialize(host, { scope: 'admin' }));
  });

  test(target + ' accepts a new visit on a warm worker without letting delayed earlier Jobs consume it', async () => {
    const f = fixture(target);
    const oldName = f.settings[role].jobName;
    const first = invocation('201', oldName);
    await f.entry(first, f.context);
    const next = fixture(target).settings;
    next.selector.revision = '2'.repeat(64);
    next.mail.approval.visitKey = next.selector.visitKey = '3'.repeat(64);
    f.at = f.settings.terminal.expiresAt;
    for (const window of [next.terminal, next.monitor, next.mail.approval]) {
      window.opensAt = f.at;
      window.expiresAt = f.at + 120000;
    }
    next[role].jobName = oldName + 'B';
    Object.assign(f.settings, next);
    await f.entry(invocation('201', oldName), f.context);
    assert.equal(f.resolved.length, 1);
    await f.entry(invocation('202', oldName), f.context);
    await f.entry({ ...invocation('203'), getJobMetaDetails: () => ({ job_name: oldName }) }, f.context);
    const second = invocation('204', next[role].jobName);
    await f.entry(second, f.context);
    await f.entry(invocation('205', next[role].jobName), f.context);
    assert.deepEqual(f.closures, ['success', 'failure', 'failure', 'failure', 'success', 'failure']);
    assert.deepEqual(f.delivered, [[first, f.context], [second, f.context]]);
    assert.deepEqual(f.factories.map(([settings]) => settings.selector.revision), ['e'.repeat(64), '2'.repeat(64)]);
    assert.ok(f.resolved.every(args => args.length === 0));
  });

  test(target + ' an unnamed delayed Job cannot spend a different visit before scheduler verification', async () => {
    const f = fixture(target);
    f.schedulerMismatch = true;
    await f.entry(invocation('201'), f.context);
    f.schedulerMismatch = false;
    const second = invocation('202');
    await f.entry(second, f.context);
    await f.entry(invocation('203', f.settings[role].jobName), f.context);
    assert.deepEqual(f.closures, ['failure', 'success', 'failure']);
    assert.deepEqual(f.delivered, [[second, f.context]]);
  });

  test(target + ' spends the scheduler identity even if private settings are unavailable', async () => {
    const f = fixture(target);
    f.unavailable = true;
    await f.entry(invocation('201'), f.context);
    f.unavailable = false;
    await f.entry(invocation('201'), f.context);
    assert.equal(f.resolved.length, 1);
    await f.entry(invocation('202'), f.context);
    assert.deepEqual(f.closures, ['failure', 'failure', 'success']);
  });

  test(target + ' rejects inadequate time and never reopens a failed attempt', async () => {
    for (const patch of [{ at: at - 1 }, { at: at + 75000 }, { remaining: 45000 }]) {
      const f = Object.assign(fixture(target), patch);
      const name = f.settings[role].jobName;
      await f.entry(invocation('201', name), f.context);
      f.at = at;
      f.remaining = 120000;
      await f.entry(invocation('201'), f.context);
      await f.entry(invocation('202', name), f.context);
      assert.deepEqual(f.closures, ['failure', 'failure', 'failure']);
      assert.equal(f.factories.length + f.sdk.length, 0);
      f.settings.selector = { ...f.settings.selector, visitKey: 'a'.repeat(64), revision: 'b'.repeat(64) };
      f.settings.mail.approval.visitKey = f.settings.selector.visitKey;
      await f.entry(invocation('203'), f.context);
      assert.equal(f.closures.at(-1), 'success');
    }
  });

  test(target + ' rejects extra caller parameters before SDK initialization', async () => {
    const f = fixture(target);
    f.real = true;
    let reads = 0;
    await f.entry({ ...invocation('201'), getAllJobParams() {
      reads++;
      return { mode: target === 'demo_call_watch' ? 'watch_visit' : 'settle_visit', other: 'unsupported' };
    } }, f.context);
    assert.deepEqual(f.closures, ['failure']);
    assert.equal(f.sdk.length, 0);
    // The older release verifier rejects the runtime before parameter processing.
    const [major, minor, patch] = process.versions.node.split('.').map(Number);
    assert.equal(reads, major === 24 && (minor > 22 || (minor === 22 && patch >= 1)) ? 1 : 0);
  });
}
