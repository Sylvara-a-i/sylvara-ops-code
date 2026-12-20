'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { existsSync } = require('node:fs');
const { Writable } = require('node:stream');
const { createRequire } = require('node:module');
const { resolve } = require('node:path');
const { createTerminalIdentity } = require('./development-job/terminal-identity');

test('an unnamed invocation binds the visit once and only after scheduler identity matches', async () => {
  let spent = 0;
  const stale = fixture();
  stale.options.confirmVisit = () => { spent++; };
  stale.scheduler.job_name = 'previous_visit';
  await assert.rejects(stale.create().running());
  assert.equal(spent, 0);
  const current = fixture();
  current.options.confirmVisit = stale.options.confirmVisit;
  const worker = current.create();
  assert.equal(spent, 0);
  await worker.running();
  await worker.running();
  assert.equal(spent, 1);
});

function fixture() {
  const start = Date.UTC(2026, 0, 12);
  const state = { at: start, remaining: 60000, ready: true, reads: [], initialized: 0 };
  const binding = Object.freeze({ projectId: '11', poolId: '22', functionId: '33', jobName: 'one_visit_01',
    opensAt: start, expiresAt: start + 900000 });
  const project = { id: '11', environment: 'development' };
  const pool = { id: 22, type: 'Function' };
  const params = { mode: 'settle_visit' };
  const meta = { params, source_type: 'API', target_type: 'Function', jobpool_id: '22',
    job_config: { number_of_retries: 0 }, target_details: { id: '33', target_name: 'demo_terminal_check' } };
  const details = { job_id: '77', parent_job_id: '77', retried_count: null, job_meta_details: meta };
  const job = { getAllJobParams: () => params, getProjectDetails: () => project, getJobpoolDetails: () => pool,
    getJobMetaDetails: () => meta, getJobDetails: () => details };
  const scheduler = { ...structuredClone(meta), id: '99', job_name: binding.jobName, headers: {},
    jobpool_details: { ...pool, project_details: project }, source_details: { source_name: 'API' } };
  const record = { job_id: '77', parent_job_id: '77', retried_count: 0, job_status: 'RUNNING', job_meta_details: scheduler };
  const context = { headers: { 'x-zc-projectid': '11', 'x-zc-environment': 'Development' },
    getRemainingExecutionTimeMs() { assert.equal(this, context); return state.remaining; } };
  const app = { config: { projectId: '11', environment: 'Development' },
    credential: { strictScope: true, getCurrentUser: () => 'admin', getCurrentUserType: () => 'admin' },
    jobScheduling: () => ({ job: () => ({ getJob(id) {
      state.reads.push(id);
      assert.ok(Object.isFrozen(app.config));
      return state.read ? state.read() : structuredClone(record);
    } }) }) };
  const options = { job, context, binding, env: { X_ZOHO_CATALYST_ENVIRONMENT: 'Development' },
    now: () => state.at, version: '24.22.1', ready: () => state.ready,
    initialize(input, scope) {
      state.initialized++;
      assert.ok(Object.isFrozen(input) && Object.isFrozen(input.headers));
      assert.equal(input.headers, context.headers);
      assert.deepEqual(scope, { scope: 'admin' });
      return app;
    } };
  return { state, binding, context, details, meta, record, scheduler, app, options,
    create: () => createTerminalIdentity(options) };
}

test('settlement verifies only its own executing Job with a fresh read and a shrinking budget', async () => {
  const f = fixture();
  const identity = f.create();
  assert.ok(Object.isFrozen(identity));
  assert.deepEqual(Object.keys(identity).sort(), ['id', 'running', 'verify']);
  assert.equal(identity.id, '77');
  assert.equal(f.state.initialized, 1);
  assert.deepEqual(f.state.reads, []);
  const initial = identity.verify();
  assert.ok(initial > 0 && initial <= f.state.remaining);
  f.state.remaining = 20000;
  const first = await identity.running();
  assert.ok(first > 0 && first <= 20000);
  f.state.remaining = 60000;
  f.record.job_status = 'Running';
  assert.ok(await identity.running() <= first);
  assert.deepEqual(f.state.reads, ['77', '77']);
  f.state.at = f.binding.expiresAt - 5000;
  assert.ok(identity.verify() <= 5000);
  f.state.at--;
  assert.throws(identity.verify);
  f.state.at++;
  await assert.rejects(identity.running());
  assert.equal(f.state.reads.length, 2);
});

test('a terminal Job rejects a supplied execution ID, other diagnostic targets, unsafe windows and runtime drift', () => {
  for (const change of [
    f => { f.options.jobId = '77'; },
    f => { f.options.binding = Object.freeze({ ...f.binding, jobId: '77' }); },
    f => { f.options.binding = { ...f.binding }; },
    f => { f.options.binding = Object.freeze({ ...f.binding, expiresAt: f.binding.expiresAt + 1 }); },
    f => { f.state.at--; },
    f => { f.state.at = f.binding.expiresAt; },
    f => { f.state.remaining = 0; },
    f => { f.state.remaining = 900001; },
    f => { f.options.version = '24.22.0'; },
    f => { f.state.ready = false; },
    f => { f.meta.params.mode = 'verify_reader'; },
    f => { f.meta.params.visit = 'untrusted'; },
    f => { f.meta.target_details.target_name = 'demo_mail_connection'; },
    f => { f.meta.target_details.target_name = 'demo_progress_check'; },
    f => { f.context.headers['x-zc-environment'] = 'Production'; },
    f => { f.app.credential.strictScope = false; },
    f => { f.app.credential.getCurrentUserType = () => 'user'; },
  ]) {
    const f = fixture();
    change(f);
    assert.throws(f.create);
    assert.deepEqual(f.state.reads, []);
  }
});

test('a missing or changed scheduler record permanently closes the guard without another lookup', async () => {
  for (const change of [
    f => { f.record.job_id = '78'; },
    f => { f.record.parent_job_id = '76'; },
    f => { f.record.job_status = 'PENDING'; },
    f => { f.record.retried_count = 1; },
    f => { f.scheduler.job_config.number_of_retries = 1; },
    f => { f.scheduler.params.mode = 'verify_mail_connection'; },
    f => { f.scheduler.target_details.id = '34'; },
    f => { f.scheduler.jobpool_id = '23'; },
    f => { f.scheduler.notify_url = 'https://fixture.invalid/'; },
    f => { delete f.scheduler.headers; },
    f => { f.scheduler.id = '100'; },
    f => { f.state.read = () => { throw new Error('unavailable'); }; },
    f => { f.state.read = () => { f.state.ready = false; return f.record; }; },
    f => { f.state.read = () => { f.details.job_id = '78'; return f.record; }; },
    f => { f.state.read = () => { f.state.remaining = 0; return f.record; }; },
    f => { f.state.read = () => { f.state.at = f.binding.expiresAt; return f.record; }; },
  ]) {
    const f = fixture();
    const identity = f.create();
    await identity.running();
    change(f);
    await assert.rejects(identity.running(), /Development settlement Job unconfirmed/);
    assert.throws(identity.verify);
    await assert.rejects(identity.running());
    assert.deepEqual(f.state.reads, ['77', '77']);
  }
});

test('timeout and a blocked event loop both withhold late running proof even with a fixed wall clock', async () => {
  for (const stall of [false, true]) {
    const f = fixture();
    const identity = f.create();
    f.state.remaining = 70;
    f.state.read = () => {
      if (stall) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 110);
        return f.record;
      }
      return new Promise(resolve => setTimeout(resolve, 110, f.record));
    };
    await assert.rejects(identity.running());
    assert.throws(identity.verify);
    assert.deepEqual(f.state.reads, ['77']);
  }
});

test('concurrent checks cannot combine responses or revive a failed guard', async () => {
  const f = fixture();
  const identity = f.create();
  const gate = Promise.withResolvers();
  f.state.read = () => gate.promise;
  const pending = identity.running();
  await assert.rejects(identity.running());
  gate.resolve(f.record);
  await assert.rejects(pending);
  assert.throws(identity.verify);
  assert.deepEqual(f.state.reads, ['77']);
});

const sdkTest = existsSync(resolve(__dirname, '../functions/revenue_desk_call_gateway/node_modules/zcatalyst-sdk-node/package.json'))
  ? test : name => test.skip(name + ' (gateway SDK is not installed)');
sdkTest('SDK 3.4.0 reads only the executing ID and does not retry after a socket error', async t => {
  const sdk = createRequire(require.resolve('../functions/revenue_desk_call_gateway/package.json'));
  assert.equal(sdk('zcatalyst-sdk-node/package.json').version, '3.4.0');
  const Job = sdk('zcatalyst-sdk-node/lib/job-scheduling/job').default;
  const { AuthorizedHttpClient } = sdk('zcatalyst-sdk-node/lib/utils/api-request');
  const f = fixture();
  const calls = [];
  f.app.credential.switchUser = scope => assert.equal(scope, 'admin');
  f.app.authenticateRequest = request => { request.origin = 'https://fixture.invalid'; };
  const requester = new AuthorizedHttpClient(f.app);
  const client = new Job(requester);
  f.app.jobScheduling = () => ({ job: () => client });
  t.mock.method(require('node:http'), 'request', () => assert.fail('unexpected HTTP'));
  t.mock.method(require('node:https'), 'request', (options, callback) => {
    calls.push([options.method, options.path]);
    return new Writable({
      write() { assert.fail('a scheduler read must have no body'); },
      final(done) {
        if (calls.length > 1) return done(Object.assign(new Error('lost reply'), { code: 'ECONNRESET' }));
        done();
        const response = Object.assign(new EventEmitter(), { statusCode: 200, headers: {} });
        callback(response);
        response.emit('data', Buffer.from(JSON.stringify({ status: 'success', data: f.record })));
        response.emit('end');
      },
    });
  });
  const identity = f.create();
  assert.ok(await identity.running() > 0);
  await assert.rejects(identity.running());
  await assert.rejects(identity.running());
  assert.deepEqual(calls, Array.from({ length: 2 }, () => ['GET', '/baas/v1/project/11/job_scheduling/job/77']));
  assert.equal(client.requester, requester);
});
