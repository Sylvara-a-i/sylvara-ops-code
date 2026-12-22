'use strict';

const assert = require('node:assert/strict');
const { createTerminalIdentity } = require('./development-job/terminal-identity');

function terminalFixture(start = Date.UTC(2026, 0, 12), projectId = '11') {
  const state = { at: start, remaining: 60000, ready: true, reads: [], initialized: 0 };
  const binding = Object.freeze({ projectId, poolId: '22', functionId: '33', jobName: 'one_visit_01',
    opensAt: start, expiresAt: start + 900000 });
  const project = { id: projectId, environment: 'development' };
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
  const context = { headers: { 'x-zc-projectid': projectId, 'x-zc-environment': 'Development' },
    getRemainingExecutionTimeMs() { assert.equal(this, context); return state.remaining; } };
  const app = { config: { projectId, environment: 'Development' },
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

module.exports = { terminalFixture };
