'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { createMailConnectionJob } = require('./development-job/mail-connection');

const synthetic = () => 'Zoho-oauthtoken ' + randomBytes(24).toString('hex');
const response = () => ({ headers: { Authorization: synthetic() }, parameters: {} });

function fixture() {
  const binding = { projectId: '11', poolId: '22', functionId: '33', jobName: 'synthetic_mail_01',
    connectionLinkName: 'Synthetic_Reader',
    opensAt: 1000, expiresAt: 7_201_000 };
  const state = { now: 1000, closes: [], jobs: [], reads: [], reports: [], initialized: 0, ready: true,
    lookup: response };
  const project = { id: '11', environment: 'development' };
  const pool = { id: 22, type: 'Function' };
  const params = { mode: 'verify_mail_connection' };
  const meta = { source_type: 'API', target_type: 'Function', headers: {}, url: '',
    target_details: { target_name: 'demo_mail_connection', id: '33' },
    jobpool_id: '22', job_config: { number_of_retries: 0, retry_interval: 0 }, params };
  const details = { job_id: '77', retried_count: null, parent_job_id: '', job_meta_details: meta };
  const record = { job_id: '77', retried_count: 0, parent_job_id: '77', job_status: 'RUNNING',
    job_meta_details: structuredClone({ ...meta, id: '99', job_name: binding.jobName,
      source_details: { source_name: 'API' }, jobpool_details: { ...pool, project_details: project } }) };
  state.readJob = () => record;
  const job = { getProjectDetails: () => project, getJobpoolDetails: () => pool,
    getJobDetails: () => details, getJobMetaDetails: () => meta, getAllJobParams: () => params };
  const context = { headers: { 'x-zc-projectid': '11', 'x-zc-environment': 'Development' },
    closeWithSuccess: (...args) => { state.closes.push(['pass', ...args]); },
    closeWithFailure: (...args) => { state.closes.push(['hold', ...args]); } };
  const app = { config: { projectId: '11', environment: 'Development' },
    credential: { strictScope: true, getCurrentUser: () => 'admin' },
    jobScheduling: () => ({ job: () => ({ getJob(...args) {
      state.jobs.push(args);
      assert.ok(Object.isFrozen(app.config));
      return state.readJob();
    } }) }),
    connections: () => ({ getConnectionCredentials(...args) {
      assert.deepEqual(state.jobs, [['77']]);
      state.reads.push(args);
      assert.ok(Object.isFrozen(app.config));
      return state.lookup();
    } }) };
  const options = { binding, version: '24.22.1', now: () => state.now, ready: () => state.ready,
    report: (...args) => state.reports.push(args),
    env: { X_ZOHO_CATALYST_ENVIRONMENT: 'Development' },
    initialize(ctx, scope) {
      state.initialized++;
      assert.equal(ctx, context);
      assert.deepEqual(scope, { scope: 'admin' });
      return app;
    } };
  const run = () => createMailConnectionJob(options);
  return { state, options, binding, job, project, pool, params, app, context, meta, details, record,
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
    assert.deepEqual(f.state.jobs, [['77']]);
    assert.deepEqual(f.state.reads, [['Synthetic_Reader']]);
    assert.deepEqual(f.state.closes, [['pass']]);
    assert.deepEqual(f.state.reports, []);
  }
});

test('only exact running status from REST or the SDK enum qualifies both Job surfaces', async () => {
  for (const status of ['Running', 'RUNNING', 'running', 'RUNNING ', 'Running\n', ['RUNNING'], null]) {
    for (const surface of ['details', 'record']) {
      const f = fixture();
      f[surface].job_status = status;
      const accepted = status === 'Running' || status === 'RUNNING';
      await f.invoke();
      assert.deepEqual(f.state.closes, [[accepted ? 'pass' : 'hold']]);
      assert.equal(f.state.reads.length, accepted ? 1 : 0);
    }
  }
});

test('optional execution fields on each metadata surface cannot contradict the original Job', async () => {
  for (const surface of ['invocation', 'nested', 'scheduler']) {
    for (const conflict of [null, { job_id: '99' }, { parent_job_id: '99' }, { retried_count: 1 },
      { project_id: '88' }, { job_status: 'FAILURE' }]) {
      const f = fixture();
      f.details.job_meta_details = structuredClone(f.meta);
      const meta = { invocation: f.meta, nested: f.details.job_meta_details,
        scheduler: f.record.job_meta_details }[surface];
      Object.assign(meta, { id: '99', job_id: '77', parent_job_id: '77', project_id: '11',
        job_status: 'Running', retried_count: 0 }, conflict);
      await f.invoke();
      assert.deepEqual(f.state.closes, [[conflict ? 'hold' : 'pass']]);
      assert.equal(f.state.reads.length, conflict ? 0 : 1);
    }
  }
});

test('CLI-style invocation still requires the original scheduler record and matching host headers', async () => {
  for (const injected of [false, true]) {
    const f = fixture();
    Object.assign(f.details, { parent_job_id: f.details.job_id, retried_count: 0 });
    // CLI 1.26.0 assembles headers, params and jobpool_details for invocation.
    // Do not presume this is the exact shape of a hosted Job.
    f.context.headers['x-zc-admin-cred-token'] = synthetic();
    const partial = { params: f.params, jobpool_details: { ...f.pool, project_details: f.project } };
    if (injected) partial.headers = { ...f.context.headers };
    f.details.job_meta_details = partial;
    f.job.getJobMetaDetails = () => partial;
    await f.invoke();
    assert.deepEqual(f.state.jobs, [['77']]);
    assert.deepEqual(f.state.reads, [['Synthetic_Reader']]);
    assert.deepEqual(f.state.closes, [['pass']]);
    assert.deepEqual(f.state.reports, []);
  }
});

test('a single case variant can only mirror an exact SDK context field on each invocation surface', async () => {
  for (const surface of ['meta', 'nested']) {
    const f = fixture();
    f.context.headers['x-zc-user-type'] = 'admin';
    f.details.job_meta_details = structuredClone(f.meta);
    const headers = { 'X-ZC-ProjectId': '11', 'X-ZC-Environment': 'Development', 'x-Zc-User-Type': 'admin' };
    const meta = surface === 'meta' ? f.meta : f.details.job_meta_details;
    meta.headers = Object.freeze({ ...headers });
    const before = structuredClone(f.context.headers);
    await f.invoke();
    assert.deepEqual(f.state.closes, [['pass']]);
    assert.deepEqual(f.state.jobs, [['77']]);
    assert.equal(f.state.reads.length, 1);
    assert.deepEqual(f.context.headers, before);
    assert.deepEqual(meta.headers, headers);
    assert.deepEqual(f.state.reports, []);
  }
});

test('case matching cannot cover duplicate identities, non-ASCII lookalikes or changed values', async () => {
  for (const [label, fields] of [
    ['header_duplicate', { 'x-ZC-Environment': 'Development' }],
    ['header_duplicate', { 'x-zc-environment': 'Production' }],
    ['header_unknown', { 'x-zc-project-\u212aey': 'synthetic' }],
    ['header_mismatch', { 'X-ZC-Environment': 'Production' }],
    ['header_mismatch', { 'X-ZC-ProjectId': '12' }],
    ['header_type', { 'X-ZC-ProjectId': 11 }],
  ]) {
    const f = fixture();
    f.context.headers['x-zc-project-key'] = 'synthetic';
    f.meta.headers = { 'X-ZC-ProjectId': '11', 'X-ZC-Environment': 'Development', ...fields };
    await f.invoke();
    assert.deepEqual(f.state.reports, [['MAIL_CHECK_HELD/initial_' + label]]);
    assert.deepEqual(f.state.closes, [['hold']]);
    assert.equal(f.state.initialized, 0);
    assert.equal(f.state.reads.length, 0);
  }
});

test('reject unverified, ambiguous or foreign invocation headers without reading the scheduler', async () => {
  for (const [label, change] of [
    ['header_mismatch', f => { f.meta.headers['x-zc-admin-cred-token'] = synthetic(); }],
    ['header_case', f => { f.context.headers['X-ZC-ADMIN-CRED-TOKEN'] = synthetic(); }],
    ['header_duplicate', f => { f.meta.headers['X-ZC-ENVIRONMENT'] = 'Development'; }],
    ['header_type', f => { f.meta.headers['x-zc-projectid'] = 11; }],
    ['header_type', f => { f.meta.headers['x-zc-user-type'] = f.context.headers['x-zc-user-type'] = ''; }],
    ['header_type', f => {
      f.meta.headers['x-zc-user-type'] = 'admin';
      Object.defineProperty(f.context.headers, 'x-zc-user-type', { get() { throw Error(); } });
    }],
    ['header_missing', f => { f.meta.headers['x-zc-admin-cred-type'] = 'token'; }],
    ['header_unknown', f => { f.meta.headers.custom = f.context.headers.custom = 'value'; }],
    ['header_unknown', f => { f.meta.headers[Symbol(synthetic())] = true; }],
    ['header_binding', f => { delete f.meta.headers['x-zc-projectid']; }],
    ['metadata_headers', f => { Object.defineProperty(f.meta.headers, 'unsafe', { get() { throw Error(); } }); }],
    ['metadata_headers', f => { f.meta.headers = null; }]
  ]) {
    const f = fixture();
    f.context.headers['x-zc-admin-cred-token'] = synthetic();
    f.meta.headers = { ...f.context.headers };
    change(f);
    await f.invoke();
    assert.equal(f.state.initialized, 0);
    assert.deepEqual(f.state.jobs, []);
    assert.deepEqual(f.state.reads, []);
    assert.deepEqual(f.state.closes, [['hold']]);
    assert.deepEqual(f.state.reports, [['MAIL_CHECK_HELD/initial_' + label]]);
  }
});

test('outer header accessors cannot execute on either invocation surface or on scheduler readback', async () => {
  for (const source of ['meta', 'nested', 'record']) {
    const f = fixture();
    f.details.job_meta_details = structuredClone(f.meta);
    const meta = { meta: f.meta, nested: f.details.job_meta_details, record: f.record.job_meta_details }[source];
    let touches = 0;
    Object.defineProperty(meta, 'headers', { get() { touches++; return {}; } });
    await f.invoke();
    assert.equal(touches, 0);
    assert.equal(f.state.jobs.length, source === 'record' ? 1 : 0);
    assert.deepEqual(f.state.reads, []);
    assert.deepEqual(f.state.closes, [['hold']]);
    const prefix = source === 'record' ? 'scheduler' : 'initial';
    assert.deepEqual(f.state.reports, [['MAIL_CHECK_HELD/' + prefix + '_metadata_headers']]);
  }
});

test('late header changes report only the last verified checkpoint and never repeat reads', async () => {
  for (const checkpoint of ['initialized', 'scheduled', 'resolved']) {
    const f = fixture();
    const change = () => { f.meta.headers[synthetic()] = synthetic(); };
    if (checkpoint === 'initialized') f.options.initialize = () => { change(); return f.app; };
    if (checkpoint === 'scheduled') f.state.readJob = () => { change(); return f.record; };
    if (checkpoint === 'resolved') f.state.lookup = () => { change(); return response(); };
    await f.invoke();
    assert.deepEqual(f.state.closes, [['hold']]);
    assert.equal(f.state.jobs.length, checkpoint === 'initialized' ? 0 : 1);
    assert.equal(f.state.reads.length, checkpoint === 'resolved' ? 1 : 0);
    assert.deepEqual(f.state.reports, [['MAIL_CHECK_HELD/' + checkpoint + '_header_unknown']]);
  }
});

test('complete-looking runtime metadata never substitutes for current independent scheduler proof', async () => {
  for (const alter of [
    f => { f.state.readJob = () => undefined; },
    f => { f.record.job_id = '88'; },
    f => { f.record.job_name = 'other'; },
    f => { f.record.jobpool_id = '44'; },
    f => { f.record.parent_job_id = ''; },
    f => { f.record.retried_count = null; },
    f => { f.record.retried_count = 1; },
    f => { f.record.job_status = 'SUCCESS'; },
    f => { f.record.job_status = 'PENDING'; },
    f => { f.meta.id = '88'; },
    f => { f.details.job_meta_details = { id: '88' }; },
    f => { f.state.readJob = () => { f.details.job_id = '88'; return f.record; }; },
    f => { f.state.readJob = () => { f.meta.jobpool_id = '99'; return f.record; }; },
    f => { f.state.readJob = () => { f.app.credential.strictScope = false; return f.record; }; },
    f => { f.state.readJob = () => { f.state.now += 4500; return f.record; }; }
  ]) {
    const f = fixture();
    alter(f);
    await f.invoke();
    assert.deepEqual(f.state.jobs, [['77']]);
    assert.deepEqual(f.state.reads, []);
    assert.deepEqual(f.state.closes, [['hold']], String(alter));
  }
});

test('require the exact scheduler purpose, source, pool, project and private Function before lookup', async () => {
  for (const alter of [
    m => { delete m.id; },
    m => { m.job_name = 'other'; },
    m => { delete m.job_name; },
    m => { m.source_type = 'Cron'; },
    m => { m.source_details.source_name = 'Cron'; },
    m => { m.target_type = 'AppSail'; },
    m => { m.target_details.id = '44'; },
    m => { m.target_details.target_name = 'other'; },
    m => { m.target_id = '44'; },
    m => { delete m.target_details; },
    m => { m.jobpool_id = '44'; },
    m => { m.jobpool_details.id = '44'; },
    m => { m.jobpool_details.type = 'AppSail'; },
    m => { m.jobpool_details.project_details.id = '44'; },
    m => { m.jobpool_details.project_details.environment = 'Production'; },
    m => { delete m.jobpool_details.project_details; },
    m => { delete m.job_config; },
    m => { m.job_config.number_of_retries = 1; },
    m => { m.job_config.retry_interval = 10; },
    m => { m.url = 'https://invalid.example'; },
    m => { m.notify_url = 'https://invalid.example'; },
    m => { m.request_method = 'POST'; },
    m => { m.request_body = '{}'; },
    m => { delete m.headers; },
    (m, f) => { m.headers = { ...f.context.headers }; },
    m => { m.params.mode = 'other'; },
    m => { m.params.job_id = '77'; },
    m => { delete m.params; }
  ]) {
    const f = fixture();
    alter(f.record.job_meta_details, f);
    await f.invoke();
    assert.deepEqual(f.state.jobs, [['77']]);
    assert.deepEqual(f.state.reads, []);
    assert.deepEqual(f.state.closes, [['hold']], String(alter));
  }
});

test('timeout on scheduler read cannot trigger a delayed connection lookup', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  const pending = Promise.withResolvers();
  f.state.readJob = () => pending.promise;
  const invoked = f.invoke();
  t.mock.timers.tick(4500);
  await invoked;
  pending.resolve(f.record);
  await Promise.resolve();
  assert.deepEqual(f.state.jobs, [['77']]);
  assert.deepEqual(f.state.reads, []);
  assert.deepEqual(f.state.closes, [['hold']]);
  assert.deepEqual(f.state.reports, [['MAIL_CHECK_HELD/scheduler_timeout']]);
});

test('Application Logs receive a single constant on failure even for hostile SDK errors', async t => {
  const reports = [];
  const log = t.mock.method(console, 'log', (...args) => { reports.push(args); });
  for (const [stage, change] of [
    ['job_identity', f => { f.details.parent_job_id = '88'; }],
    ['metadata_target', f => { f.meta.target_details.target_name = synthetic(); }],
    ['metadata_policy', f => { f.meta.job_config.number_of_retries = 1; }],
    ['initialize', f => { f.options.initialize = () => { throw new Error(synthetic()); }; }],
    ['scheduler', f => { f.state.readJob = async () => { throw new Error(synthetic()); }; }],
    ['scheduler_identity', f => { f.record.parent_job_id = '88'; }],
    ['scheduler_metadata_headers', f => { f.record.job_meta_details.headers = { arbitrary: synthetic() }; }],
    ['lookup', f => { f.state.lookup = async () => { throw { get message() { throw new Error('unsafe'); } }; }; }],
    ['response', f => { f.state.lookup = () => ({ ...response(), extra: synthetic() }); }],
    ['window', f => { f.state.lookup = () => { f.state.now += 4500; return response(); }; }]
  ]) {
    const f = fixture();
    delete f.options.report;
    change(f);
    await f.invoke();
    assert.deepEqual(reports.splice(0), [['MAIL_CHECK_HELD/' + stage]]);
    assert.deepEqual(f.state.closes, [['hold']]);
  }
  log.mock.restore();
  const f = fixture();
  f.options.report = () => { throw new Error('unavailable'); };
  f.state.ready = false;
  await f.invoke();
  assert.deepEqual(f.state.closes, [['hold']]);
  assert.deepEqual(f.state.reads, []);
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
    f => { f.binding.functionId = 33; },
    f => { f.binding.jobName = 'extra/path'; },
    f => { f.binding.jobName = 'x'.repeat(21); },
    f => { f.binding.jobName = 'x\n'; },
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
    f => { f.meta.target_details.id = '44'; },
    f => { f.meta.job_name = 'other'; },
    f => { f.details.job_status = 'FAILURE'; },
    f => { f.details.job_name = 'other'; },
    f => { f.details.jobpool_id = '44'; },
    f => { f.details.target_id = '44'; },
    f => { f.details.job_meta_details = { id: '98', notify_url: 'https://invalid.example' }; },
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
  await Promise.resolve();
  assert.deepEqual(f.state.closes, [['hold']]);
  t.mock.timers.tick(10);
  await first;
  pending.resolve(response());
  await Promise.resolve();
  assert.deepEqual(f.state.reads, [['Synthetic_Reader']]);
  assert.deepEqual(f.state.closes, [['hold'], ['hold']]);
  assert.deepEqual(f.state.reports, [['MAIL_CHECK_HELD/attempt'], ['MAIL_CHECK_HELD/timeout']]);
});
