'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const https = require('node:https');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable, Writable } = require('node:stream');
const { openLaunchStore } = require('./helpers/launch-store.cjs');
const { keyedDigest } = require('../functions/revenue_desk_call_gateway/lib/security');
const { createLaunchQaTaskRuntime } = require('../launch-qa-crm-task');

const keySecret = 'synthetic-launch-task-enrollment-test-only';
const binding = { environment: 'development', profile: 'launch_v1', companyId: 'fixture',
  agentId: 'fixture-agent', configurationVersion: 'fixture-v0' };
binding.destinationId = 'qa_' + keyedDigest(keySecret, 'launch-qa-crm-task-destination/1',
  [binding.environment, binding.profile, binding.companyId, binding.agentId, binding.configurationVersion,
    '100', '200', '300']);
const input = { logicalRequestId: 'case-one', binding, action: 'capture_and_handoff',
  intake: { issue: 'Synthetic issue', serviceAddress: '1 Example Lane', callbackNumber: '+12025550107' } };
const created = { code: 'SUCCESS', status: 'success', details: { id: '400', Created_By: { id: '300' } } };

function setup(t, status = 201, data = [created]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'launch-task-'));
  const db = openLaunchStore(path.join(dir, 'claims.sqlite'));
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const calls = [];
  t.mock.method(https, 'request', (options, callback) => new Writable({
    write(bytes, _, done) {
      calls.push({ options, body: JSON.parse(bytes.toString()) });
      const res = Readable.from([Buffer.from(JSON.stringify({ data }))]);
      res.statusCode = status;
      res.headers = { 'content-type': 'application/json' };
      callback(res);
      done();
    },
  }));
  const config = { projectId: '100', sandboxOrgId: '200', ownerId: '300',
    jobIdentity: { environment: 'Development', dataCenter: 'US', projectId: '100' },
    credential: { scope: 'ZohoCRM.modules.tasks.CREATE', accessToken: 'synthetic-secret-value',
      orgId: '200', userId: '300', environment: 'Sandbox', apiDomain: 'https://sandbox.zohoapis.com' },
    binding, keySecret, store: db.store, resolveEligibility: async r => ({ status: 'eligible_normal_intake',
      ruleVersion: 'fixture', operationKey: r.operationKey, binding: r.binding,
      payloadDigest: r.payloadDigest, confirmedCallbackNumber: r.intake.callbackNumber }) };
  return { db, calls, config };
}

test('one sandbox task, replay, and a separately correlated office acknowledgment', async t => {
  const { config, db, calls } = setup(t);
  const runtime = createLaunchQaTaskRuntime(config);
  const sent = await runtime.process(input);
  assert.equal(sent.handoffStatus, 'sent');
  assert.equal((await runtime.process(input)).handoffStatus, 'sent');
  const receipt = JSON.parse(db.rows()[0].ACCEPTANCE_JSON);
  assert.equal(receipt.receiptRef, 'task_400');
  const acknowledged = createLaunchQaTaskRuntime({ ...config,
    readOfficeAcknowledgment: async () => ({ ...receipt, status: 'office_acknowledged' }) });
  assert.equal((await acknowledged.process(input)).handoffStatus, 'acknowledged');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.hostname, 'sandbox.zohoapis.com');
  assert.equal(calls[0].options.path, '/crm/v8/Tasks');
  assert.equal(calls[0].options.method, 'POST');
  assert.deepEqual(calls[0].body, { trigger: [], data: [{ Owner: { id: '300' },
    Subject: 'Launch internal QA handoff ' + sent.operationKey, Status: 'Not Started',
    Description: 'Issue: Synthetic issue\nService address: 1 Example Lane\nConfirmed callback: +12025550107',
    Send_Notification_Email: false }] });
});

test('invalid enrollment, caller destination and an unavailable office make zero requests', async t => {
  const { config, calls } = setup(t);
  for (const change of [{ ownerId: '301' }, { projectId: '101' }, { sandboxOrgId: '201' },
    { sandboxOrgId: '201', credential: { ...config.credential, orgId: '201' } },
    ...[{ apiDomain: 'https://www.zohoapis.com' }, { scope: 'ZohoCRM.modules.ALL' },
      { environment: 'Production' }, { userId: '301' }].map(c => ({ credential: { ...config.credential, ...c } }))]) {
    assert.throws(() => createLaunchQaTaskRuntime({ ...config, ...change }));
  }
  const runtime = createLaunchQaTaskRuntime(config);
  assert.equal((await runtime.process({ ...input, ownerId: '301' })).outcome, 'input_hold');
  const held = createLaunchQaTaskRuntime({ ...config, resolveEligibility: async r => ({
    ...await config.resolveEligibility(r), status: 'urgent_destination_unavailable' }) });
  assert.equal((await held.process(input)).outcome, 'urgent_unresolved');
  assert.equal(calls.length, 0);
});

for (const [label, httpStatus, rows] of [
  ['redirect', 307, [created]], ['wrong actor', 201, [{ ...created, details: { id: '401' } }]],
  ['multiple rows', 201, [created, created]], ['provider error', 201, [{ ...created, status: 'error' }]],
]) {
  test('holds without another create after ' + label, async t => {
    const { config, calls } = setup(t, httpStatus, rows);
    for (let i = 0; i < 2; i++) {
      assert.equal((await createLaunchQaTaskRuntime(config).process(input)).outcome, 'handoff_uncertain');
    }
    assert.equal(calls.length, 1);
  });
}

test('Development job runs a single fixture twice only in its enrolled window and pool', async t => {
  const { createTaskJob } = require('./launch-qa-job/task-job');
  const { config, calls, db } = setup(t);
  const now = Date.now();
  const runKey = 'a'.repeat(64);
  const target = { projectId: '100', poolId: '600', sandboxOrgId: '200', ownerId: '300',
    connectionName: 'fixture', runKey, until: new Date(now + 300_000).toISOString() };
  target.destinationId = 'qa_' + keyedDigest(runKey, 'launch-qa-crm-task-destination/1', [
    'development', 'launch_v1', 'internal-qa', 'synthetic-task-job', 'task-test-v1', '100', '200', '300',
  ]);
  const job = { getAllJobParams: () => ({mode: 'synthetic_task_replay'}),
    getProjectDetails: () => ({id: '100'}), getJobpoolDetails: () => ({type:'Function', id:'600'}) };
  let reads = 0;
  const app = { ...db.app, connections: () => ({ async getConnectionCredentials(name) {
    reads++;
    assert.equal(name, 'fixture');
    return { headers: { Authorization: 'Zoho-oauthtoken ' + config.credential.accessToken }, parameters: {} };
  } }) };
  const results = [];
  const ctx = { closeWithFailure: () => results.push(false), closeWithSuccess: () => results.push(true) };
  async function execute(enrollment, j = job) {
    await createTaskJob({ X_ZOHO_CATALYST_ENVIRONMENT: 'Development',
      LAUNCH_QA_TASK_ENROLLMENT: JSON.stringify(enrollment) }, () => app, () => now)(j, ctx);
  }
  await execute(undefined);
  await execute({ ...target, until: new Date(now - 1).toISOString() });
  await execute({ ...target, poolId: '601' });
  await execute(target, { ...job, getAllJobParams: () => ({ ...job.getAllJobParams(), ownerId: '301' }) });
  assert.deepEqual(results, [false, false, false, false]);
  assert.equal(reads, 0);
  await execute(target);
  assert.equal(results.at(-1), true);
  assert.equal(calls.length, 1);
  assert.equal(db.rows().length, 1);
});
