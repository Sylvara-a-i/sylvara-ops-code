'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { createReaderJob } = require('./development-job/reader');
const { requestRow } = require('./development-mail-proof');
const { developmentSnapshot, keysFor } = require('./development-delivery-proof');

function fixture() {
  const at = Date.UTC(2026, 0, 12);
  const job = { projectId: '11', poolId: '22', expiresAt: new Date(at - 1000).toISOString() };
  const row = { ...requestRow(job), ROWID: '55' };
  const binding = { projectId: job.projectId, poolId: job.poolId, functionId: '33', jobName: 'synthetic_reader_01',
    opensAt: at, expiresAt: at + 60000, job, requestId: row.ROWID, requestOwner: row.OWNER };
  const project = { id: '11', environment: 'development' };
  const pool = { id: 22, type: 'Function' };
  const params = { mode: 'verify_reader' };
  const meta = { source_type: 'API', target_type: 'Function', params, jobpool_id: '22',
    job_config: { number_of_retries: 0 }, target_details: { id: '33', target_name: 'demo_progress_check' } };
  const details = { job_id: '77', parent_job_id: '77', retried_count: null, job_meta_details: meta };
  const invocation = { getAllJobParams: () => params, getProjectDetails: () => project, getJobpoolDetails: () => pool,
    getJobMetaDetails: () => meta, getJobDetails: () => details };
  const scheduler = { ...structuredClone(meta), id: '99', job_name: binding.jobName, headers: {},
    jobpool_details: { ...pool, project_details: project }, source_details: { source_name: 'API' } };
  const record = { job_id: '77', parent_job_id: '77', retried_count: 0, job_status: 'RUNNING', job_meta_details: scheduler };
  const state = { at, ready: true, initialized: 0, jobs: [], queries: [], closes: [], rows: [{ DemoVoiceEffectsV1: row }] };
  const context = { headers: { 'x-zc-projectid': job.projectId, 'x-zc-environment': 'Development' },
    closeWithSuccess: (...args) => state.closes.push(['pass', ...args]),
    closeWithFailure: (...args) => state.closes.push(['hold', ...args]) };
  const app = { config: { projectId: '11', environment: 'Development' },
    credential: { strictScope: true, getCurrentUser: () => 'admin' },
    jobScheduling: () => ({ job: () => ({ getJob(id) {
      state.jobs.push(id);
      assert.ok(Object.isFrozen(app.config));
      state.onJob?.();
      return record;
    } }) }),
    zcql: () => ({ executeZCQLQuery(query) {
      state.queries.push(query);
      const rows = structuredClone(state.rows);
      state.onRead?.();
      return rows;
    } }) };
  const options = { binding, env: { X_ZOHO_CATALYST_ENVIRONMENT: 'Development' }, report: () => {},
    version: '24.22.1', ready: () => state.ready, now: () => state.at,
    initialize(input, scope) {
      state.initialized++;
      const source = Object.hasOwn(context, 'headers') ? 'headers' : 'catalystHeaders';
      assert.deepEqual(Reflect.ownKeys(input), [source]);
      assert.equal(input[source], context[source]);
      assert.ok(Object.isFrozen(input) && Object.isFrozen(input[source]));
      assert.deepEqual(scope, { scope: 'admin' });
      return app;
    } };
  const run = () => createReaderJob(options)(invocation, context);
  return { state, binding, row, params, project, pool, app, details, meta, record, scheduler, options, invocation, context, run };
}

test('reader Job opens and closes two real isolated schemas for one unclaimed request and never retries', async t => {
  const f = fixture();
  const views = [];
  const close = DatabaseSync.prototype.close;
  t.mock.method(DatabaseSync.prototype, 'close', function () { views.push(this); return close.call(this); });
  const verify = createReaderJob(f.options);
  await verify(f.invocation, f.context);
  await verify(f.invocation, f.context);
  assert.deepEqual(f.state.closes, [['pass'], ['hold']]);
  assert.deepEqual(f.state.jobs, ['77']);
  const { query } = developmentSnapshot(f.binding);
  assert.match(query, /^SELECT \* FROM DemoVoiceEffectsV1 WHERE .* LIMIT 6$/);
  assert.deepEqual(f.state.queries, [query, query]);
  assert.equal(new Set(views).size, 2);
  assert.ok(views.every(view => !view.isOpen));
});

test('reader accepts both pinned SDK host forms and treats the metadata ID separately from execution', async () => {
  for (const alternate of [false, true]) {
    const f = fixture();
    if (alternate) {
      f.context.catalystHeaders = f.context.headers;
      delete f.context.headers;
      f.invocation.getJobPoolDetails = f.invocation.getJobpoolDetails;
      delete f.invocation.getJobpoolDetails;
      delete f.scheduler.source_details;
    }
    f.meta.id = f.scheduler.id;
    Object.defineProperty(f.meta, 'headers', { get() { throw new Error('Unexpected transport read'); } });
    await f.run();
    assert.equal(f.state.initialized, 1);
    assert.deepEqual(f.state.jobs, ['77']);
    assert.deepEqual(f.state.closes, [['pass']]);
    assert.equal(f.state.queries.length, 2);
  }
});

test('reader rejects missing or conflicting host context and the other private Job before SDK access', async () => {
  for (const change of [
    f => { delete f.context.headers; }, f => { f.context.catalystHeaders = f.context.headers; },
    f => { f.context.headers['x-zc-projectid'] = '12'; }, f => { delete f.context.headers['x-zc-environment']; },
    f => { f.context.headers['x-zc-environment'] = 'Production'; }, f => { f.options.env = {}; },
    f => { f.meta.target_details.target_name = 'demo_mail_connection'; },
    f => { f.params.mode = 'verify_mail_connection'; },
    f => { f.meta.id = '99'; f.details.job_meta_details = { ...f.meta, id: '98' }; },
  ]) {
    const f = fixture();
    change(f);
    await f.run();
    assert.deepEqual(f.state.closes, [['hold']], String(change));
    assert.equal(f.state.initialized, 0);
    assert.deepEqual(f.state.jobs, []);
    assert.deepEqual(f.state.queries, []);
  }
});

test('reader Job never queries an unapproved project, package, mode or invocation', async () => {
  for (const change of [
    f => { f.options.version = '24.22.0'; }, f => { f.state.ready = false; },
    f => { f.binding.extra = true; }, f => { f.binding.job.projectId = '13'; },
    f => { f.binding.job.poolId = '24'; }, f => { f.binding.job.expiresAt = new Date(f.state.at).toISOString(); },
    f => { f.binding.requestOwner = 'invalid'; }, f => { f.binding.requestId = ''; },
    f => { f.state.at--; }, f => { f.state.at = f.binding.expiresAt; },
    f => { f.project.environment = 'Production'; }, f => { f.pool.id++; },
    f => { f.pool.project_details = { id: '13' }; },
    f => { f.app.config.environment = 'production'; }, f => { f.app.credential.strictScope = false; },
    f => { f.params.mode = 'request_proof'; }, f => { f.params.binding = {}; },
    f => { f.details.parent_job_id = '88'; }, f => { f.details.retried_count = 1; },
    f => { f.meta.job_id = '88'; }, f => { f.meta.retried_count = 1; },
    f => { f.meta.job_config.number_of_retries = 1; }, f => { f.meta.target_details.id = '34'; },
  ]) {
    const f = fixture();
    change(f);
    await f.run();
    assert.deepEqual(f.state.closes, [['hold']], String(change));
    assert.deepEqual(f.state.jobs, []);
    assert.deepEqual(f.state.queries, []);
  }
});

test('a single scheduler read must establish the running original Function Job before the first SELECT', async () => {
  for (const change of [
    f => { f.record.job_id = '78'; }, f => { f.record.retried_count = 1; },
    f => { f.record.job_status = 'COMPLETED'; }, f => { f.scheduler.target_details.target_name = 'other'; },
    f => { f.scheduler.target_details.id = '34'; }, f => { f.scheduler.job_name = 'other'; },
    f => { f.scheduler.job_id = '88'; }, f => { f.scheduler.parent_job_id = '88'; },
    f => { f.scheduler.retried_count = 1; }, f => { f.scheduler.job_config.extra = 1; },
    f => { f.scheduler.source_type = 'Cron'; }, f => { f.scheduler.job_config.number_of_retries = 1; },
    f => { f.scheduler.headers.extra = true; }, f => { f.scheduler.notify_url = 'unexpected'; },
    f => { f.scheduler.params.extra = 'other'; }, f => { delete f.scheduler.jobpool_details; },
    f => { delete f.scheduler.source_type; }, f => { delete f.scheduler.id; }, f => { f.meta.id = '98'; },
    f => { f.state.onJob = () => { f.context.headers = { ...f.context.headers }; }; },
    f => { f.state.onJob = () => { f.app.config = { ...f.app.config }; }; },
    f => { f.state.onJob = () => { f.state.at += 4500; }; },
  ]) {
    const f = fixture();
    change(f);
    await f.run();
    assert.deepEqual(f.state.closes, [['hold']], String(change));
    assert.deepEqual(f.state.jobs, ['77']);
    assert.deepEqual(f.state.queries, []);
  }
});

test('missing, ambiguous, altered or claimed evidence holds on the cold or repeat read', async () => {
  for (const repeat of [false, true]) {
    for (const change of [
      f => { f.state.rows.length = 0; }, f => { f.state.rows.push(...f.state.rows); },
      f => { f.row.ROWID = '56'; }, f => { f.row.CONTENT += ' '; }, f => { f.row.OWNER = 'changed'; },
      f => { f.state.rows.push({ DemoVoiceEffectsV1: { ROWID: '56', KIND: 'notification',
        OPERATION_KEY: keysFor(f.row).notification } }); },
    ]) {
      const f = fixture();
      if (repeat) f.state.onRead = () => change(f);
      else change(f);
      await f.run();
      assert.deepEqual(f.state.closes, [['hold']], String(change));
      assert.equal(f.state.queries.length, repeat ? 2 : 1);
    }
  }
});

test('both views share one deadline with the scheduler lookup and recheck the host before success', async () => {
  for (const stage of [1, 2]) {
    for (const change of [f => { f.state.at += 500; }, f => { f.state.at--; },
      f => { f.state.ready = false; }, f => { f.params.mode = 'other'; }, f => { f.meta.id = '98'; },
      f => { f.context.headers = { ...f.context.headers }; }]) {
      const f = fixture();
      f.state.onJob = () => { f.state.at += 4000; };
      f.state.onRead = () => { if (f.state.queries.length === stage) change(f); };
      await f.run();
      assert.deepEqual(f.state.closes, [['hold']], String(change));
      assert.equal(f.state.queries.length, stage);
    }
  }
});

test('reader emits only the local failure stage and still closes if logging fails', async () => {
  const f = fixture();
  const observed = [];
  f.options.report = (...args) => { observed.push(args); throw new Error('logging unavailable'); };
  f.state.onRead = () => { throw new Error('private data store exception'); };
  await f.run();
  assert.deepEqual(observed, [['READER_CHECK_HELD/first']]);
  assert.deepEqual(f.state.closes, [['hold']]);
  assert.equal(f.state.queries.length, 1);
});

test('a late scheduler or SELECT response cannot resume the Job or start another read', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const stage of ['scheduler', 'first', 'repeat']) {
    const f = fixture();
    const { promise, resolve } = Promise.withResolvers();
    if (stage === 'scheduler') {
      f.app.jobScheduling = () => ({ job: () => ({ getJob: () => promise }) });
    } else {
      f.state.onJob = () => { f.state.at += 4400; };
      const zcql = f.app.zcql();
      f.app.zcql = () => ({ executeZCQLQuery(query) {
        const rows = zcql.executeZCQLQuery(query);
        return stage === 'first' || f.state.queries.length === 2 ? promise : rows;
      } });
    }
    const result = f.run();
    await new Promise(done => setImmediate(done));
    t.mock.timers.tick(stage === 'scheduler' ? 4500 : 100);
    await result;
    resolve(stage === 'scheduler' ? f.record : f.state.rows);
    await new Promise(done => setImmediate(done));
    assert.deepEqual(f.state.closes, [['hold']]);
    assert.equal(f.state.queries.length, { scheduler: 0, first: 1, repeat: 2 }[stage]);
  }
});
