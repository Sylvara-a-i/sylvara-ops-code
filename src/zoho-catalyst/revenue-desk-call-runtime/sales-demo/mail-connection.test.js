'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { createMailConnectionJob } = require('./development-job/mail-connection');

const synthetic = () => 'Zoho-oauthtoken ' + randomBytes(24).toString('hex');
const response = () => ({ headers: { Authorization: synthetic() }, parameters: {} });

function fixture() {
  const binding = { projectId: '11', poolId: '22', connectionLinkName: 'Synthetic_Reader',
    opensAt: 1000, expiresAt: 7_201_000 };
  const state = { now: 1000, closes: [], reads: [], initialized: 0, ready: true, lookup: response };
  const project = { id: '11', environment: 'development' };
  const pool = { id: 22, type: 'Function' };
  const params = { mode: 'verify_mail_connection' };
  const meta = { source_type: 'API', target_type: 'Function', headers: {}, url: '',
    target_details: { target_name: 'demo_mail_connection', id: '33' },
    jobpool_id: '22', job_config: { number_of_retries: 0, retry_interval: 0 }, params };
  const details = { job_id: '77', retried_count: null, parent_job_id: '', job_meta_details: meta };
  const job = { getProjectDetails: () => project, getJobpoolDetails: () => pool,
    getJobDetails: () => details, getJobMetaDetails: () => meta, getAllJobParams: () => params };
  const context = { headers: { 'x-zc-projectid': '11', 'x-zc-environment': 'Development' },
    closeWithSuccess: (...args) => { state.closes.push(['pass', ...args]); },
    closeWithFailure: (...args) => { state.closes.push(['hold', ...args]); } };
  const app = { config: { projectId: '11', environment: 'Development' },
    credential: { strictScope: true, getCurrentUser: () => 'admin' },
    connections: () => ({ getConnectionCredentials(...args) {
      state.reads.push(args);
      assert.ok(Object.isFrozen(app.config));
      return state.lookup();
    } }) };
  const options = { binding, version: '24.22.1', now: () => state.now, ready: () => state.ready,
    env: { X_ZOHO_CATALYST_ENVIRONMENT: 'Development' },
    initialize(ctx, scope) {
      state.initialized++;
      assert.equal(ctx, context);
      assert.deepEqual(scope, { scope: 'admin' });
      return app;
    } };
  const run = () => createMailConnectionJob(options);
  return { state, options, binding, job, project, pool, params, app, context, meta, details,
    run, invoke: (handler = run()) => handler(job, context) };
}

test('one private SDK lookup closes with status only for both native pool accessor names', async () => {
  for (const variant of [false, true]) {
    const f = fixture();
    if (variant) {
      f.job.getJobPoolDetails = f.job.getJobpoolDetails;
      delete f.job.getJobpoolDetails;
      delete f.details.retried_count;
      delete f.details.parent_job_id;
      delete f.meta.job_config.retry_interval;
      f.context.catalystHeaders = f.context.headers;
      delete f.context.headers;
      f.state.lookup = async () => ({ headers: { authorization: synthetic() }, parameters: {} });
      f.state.now = f.binding.expiresAt - 1;
    }
    await f.invoke();
    assert.equal(f.state.initialized, 1);
    assert.deepEqual(f.state.reads, [['Synthetic_Reader']]);
    assert.deepEqual(f.state.closes, [['pass']]);
  }
});

test('direct Catalyst Job may identify itself as parent only on the original attempt', async () => {
  const f = fixture();
  Object.assign(f.details, { parent_job_id: f.details.job_id, retried_count: 0 });
  delete f.meta.job_config.retry_interval;
  await f.invoke();
  assert.deepEqual(f.state.reads, [['Synthetic_Reader']]);
  assert.deepEqual(f.state.closes, [['pass']]);
  for (const invalid of [
    { job_id: '0', parent_job_id: '0' }, { job_id: ' 77', parent_job_id: ' 77' },
    { job_id: ['77'] }, { job_id: '78' }, { parent_job_id: 77 }, { retried_count: 1 },
    { job_id: '', parent_job_id: '' }, { job_id: undefined, parent_job_id: undefined },
  ]) {
    const bad = fixture();
    Object.assign(bad.details, { parent_job_id: '77', retried_count: 0 }, invalid);
    await bad.invoke();
    assert.equal(bad.state.initialized, 0);
    assert.deepEqual(bad.state.closes, [['hold']]);
  }
});

test('a different original Job cannot replace the in-flight caller', async () => {
  const f = fixture();
  f.state.lookup = () => {
    f.details.job_id = '88';
    return response();
  };
  await f.invoke();
  assert.equal(f.state.reads.length, 1);
  assert.deepEqual(f.state.closes, [['hold']]);
});

test('no SDK initialization for invalid scope, time, runtime, link, Job or explicit host context', async () => {
  for (const alter of [
    f => { f.binding.opensAt = 0; },
    f => { f.binding.expiresAt++; },
    f => { f.binding.expiresAt = f.binding.opensAt; },
    f => { f.binding.expiresAt = '1500'; },
    f => { f.state.now--; },
    f => { f.state.now = f.binding.expiresAt; },
    f => { f.binding.projectId = 11; },
    f => { f.binding.poolId = '022'; },
    f => { f.binding.connectionLinkName = 'other/link'; },
    f => { f.binding.extra = true; },
    f => { f.options.version = '24.22.0'; },
    f => { f.state.ready = false; },
    f => { f.options.env.X_ZOHO_CATALYST_ENVIRONMENT = 'Production'; },
    f => { f.options.env.X_ZOHO_CATALYST_CONSOLE_URL = 'https://invalid.example'; },
    f => { f.options.env.X_ZOHO_CATALYST_IS_LOCAL = 'true'; },
    f => { f.options.env.ZC_LOG_LVL = 'FINE'; },
    f => { f.options.env.DEBUG = '*'; },
    f => { f.params.mode = 'verify_stopped_visit'; },
    f => { f.params.connectionLinkName = f.binding.connectionLinkName; },
    f => { Object.defineProperty(f.params, 'extra', { value: 'hidden' }); },
    f => { f.meta.params = { mode: 'other' }; },
    f => { f.meta.source_type = 'Cron'; },
    f => { f.meta.notify_url = 'https://invalid.example'; },
    f => { f.meta.url = 'https://invalid.example'; },
    f => { f.meta.headers = { extra: true }; },
    f => { f.meta.request_body = '{}'; },
    f => { f.meta.target_type = 'AppSail'; },
    f => { f.meta.target_details.target_name = 'demo_progress_check'; },
    f => { f.meta.target_name = 'demo_progress_check'; },
    f => { f.meta.target_id = '44'; },
    f => { f.meta.target_details.id = ''; },
    f => { f.meta.jobpool_id = '99'; },
    f => { f.meta.job_config.number_of_retries = 1; },
    f => { f.meta.job_config.retry_interval = 15; },
    f => { f.details.retried_count = 1; },
    f => { f.details.parent_job_id = '44'; },
    f => { f.project.id = '12'; },
    f => { f.project.environment = 'Production'; },
    f => { f.pool.id = '21'; },
    f => { f.pool.type = 'AppSail'; },
    f => { f.context.headers['x-zc-projectid'] = '12'; },
    f => { f.context.headers['x-zc-environment'] = 'Production'; },
    f => { delete f.context.headers['x-zc-environment']; },
    f => { f.context.headers['X-ZC-ProjectId'] = '11'; },
    f => { f.context.catalystHeaders = f.context.headers; }
  ]) {
    const f = fixture();
    alter(f);
    await f.invoke();
    assert.equal(f.state.initialized, 0, String(alter));
    assert.deepEqual(f.state.reads, []);
    assert.deepEqual(f.state.closes, [['hold']]);
  }
});

test('hold before lookup if the initialized app or remaining window fails review', async () => {
  for (const alter of [
    f => { f.app.config.environment = 'production'; },
    f => { f.app.config.projectId = '13'; },
    f => { f.app.credential.strictScope = false; },
    f => { f.app.credential.getCurrentUser = () => 'user'; },
    f => { f.options.initialize = () => { f.state.now += 4500; return f.app; }; }
  ]) {
    const f = fixture();
    alter(f);
    await f.invoke();
    assert.deepEqual(f.state.reads, []);
    assert.deepEqual(f.state.closes, [['hold']]);
  }
});

test('reject missing, ambiguous, malformed or additional credential fields without returning them', async () => {
  for (const result of [
    undefined, null, {}, { ...response(), extra: true }, { headers: { Authorization: synthetic() } },
    { ...response(), parameters: { extra: 'ignored' } }, { ...response(), parameters: [] },
    { ...response(), headers: { Authorization: synthetic(), authorization: synthetic() } },
    { ...response(), headers: { other: synthetic() } },
    { ...response(), headers: { get Authorization() { return synthetic(); } } },
    ...[undefined, [synthetic()], 'Bearer example', 'Zoho-oauthtoken short', synthetic() + '\n',
      synthetic() + ' extra', synthetic() + 'x'.repeat(4096)].map(Authorization => ({ headers: { Authorization }, parameters: {} }))
  ]) {
    const f = fixture();
    f.state.lookup = async () => result;
    await f.invoke();
    assert.deepEqual(f.state.reads, [['Synthetic_Reader']]);
    assert.deepEqual(f.state.closes, [['hold']]);
  }
});

test('ignore late, expired or conflicting results and suppress provider errors without retry', async () => {
  for (const alter of [
    f => { f.state.now = f.binding.expiresAt; },
    f => { f.state.now += 4500; },
    f => { f.state.now--; },
    f => { f.state.ready = false; },
    f => { f.pool.id = 99; },
    f => { f.meta.target_details.id = '44'; },
    f => { f.app.config = { ...f.app.config }; },
    f => { f.app.credential.strictScope = false; },
    () => { throw new Error(synthetic()); }
  ]) {
    const f = fixture();
    f.state.lookup = async () => { alter(f); return response(); };
    const run = f.run();
    await f.invoke(run);
    await f.invoke(run);
    assert.deepEqual(f.state.reads, [['Synthetic_Reader']]);
    assert.deepEqual(f.state.closes, [['hold'], ['hold']]);
  }
});

test('concurrent invocations share a worker latch and a timed-out SDK lookup cannot later pass', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  f.state.now = f.binding.expiresAt - 10;
  const pending = Promise.withResolvers();
  f.state.lookup = () => pending.promise;
  const run = f.run();
  const first = f.invoke(run);
  await f.invoke(run);
  assert.deepEqual(f.state.closes, [['hold']]);
  t.mock.timers.tick(10);
  await first;
  pending.resolve(response());
  await Promise.resolve();
  assert.deepEqual(f.state.reads, [['Synthetic_Reader']]);
  assert.deepEqual(f.state.closes, [['hold'], ['hold']]);
});
