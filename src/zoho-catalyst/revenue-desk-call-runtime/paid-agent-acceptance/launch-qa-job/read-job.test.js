'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createReadJob } = require('./read-job');
const at = Date.UTC(2026, 0, 1);
const env = { X_ZOHO_CATALYST_ENVIRONMENT: 'Development', LAUNCH_QA_PROJECT_ID: '101',
  LAUNCH_QA_POOL_ID: '202', LAUNCH_QA_READ_UNTIL: new Date(at + 60_000).toISOString() };
const job = { getProjectDetails: () => ({ id: '101' }), getJobpoolDetails: () => ({ type: 'Function', id: '202' }),
  getAllJobParams: () => ({ mode: 'read_empty_table' }) };

async function observe(environment, request, read = async () => []) {
  const calls = [];
  const context = { closeWithFailure() { calls.push('failed'); }, closeWithSuccess() { calls.push('passed'); } };
  const handler = createReadJob(environment, ctx => {
    assert.equal(ctx, context);
    calls.push('initialized');
    return { zcql: () => ({ executeZCQLQuery(sql) { calls.push(sql); return read(); } }) };
  }, () => at);
  await handler(request, context);
  return calls;
}

test('fresh installation, expired window and mismatched bindings stop before SDK initialization', async () => {
  for (const delta of [{ LAUNCH_QA_READ_UNTIL: undefined }, { LAUNCH_QA_READ_UNTIL: new Date(at).toISOString() },
    { LAUNCH_QA_READ_UNTIL: new Date(at + 3600_000).toISOString() }, { X_ZOHO_CATALYST_ENVIRONMENT: 'Production' },
    { LAUNCH_QA_PROJECT_ID: '102' }, { LAUNCH_QA_POOL_ID: '203' }]) {
    assert.deepEqual(await observe({ ...env, ...delta }, job), ['failed']);
  }
  assert.deepEqual(await observe(env, { ...job, getAllJobParams: () => ({ mode: 'read_empty_table', table: 'other' }) }),
    ['failed']);
});

test('one fixed query and a confirmed empty result are required for success', async () => {
  const prefix = ['initialized', 'SELECT ROWID FROM LaunchQaHandoffs LIMIT 1'];
  assert.deepEqual(await observe(env, job), [...prefix, 'passed']);
  for (const read of [async () => [{ ROWID: 'synthetic' }], async () => null, async () => { throw Error('private'); }]) {
    assert.deepEqual(await observe(env, job, read), [...prefix, 'failed']);
  }
});
