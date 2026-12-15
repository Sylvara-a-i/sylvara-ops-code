'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const entry = require('./development-job');
const { createProofJob } = entry;
const { finalNumber } = require('./demo-fixture');

const at = Date.UTC(2026, 0, 1);
const env = { X_ZOHO_CATALYST_ENVIRONMENT: 'Development' };
const binding = { projectId: '101', poolId: '202', expiresAt: new Date(at + 60_000).toISOString() };
const job = { getProjectDetails: () => ({ id: '101' }), getJobpoolDetails: () => ({ id: '202', type: 'Function' }),
  getAllJobParams: () => ({ mode: 'request_proof' }) };

// Observe only application calls. No SDK, provider principal or native
// readback is available to this harness.
function setup(overrides = {}, insert = async () => ({ ROWID: '301' })) {
  const rows = [], closes = [], tables = [], initializations = [];
  const context = {
    closeWithSuccess(...args) { closes.push(['success', ...args]); },
    closeWithFailure(...args) { closes.push(['failure', ...args]); },
  };
  const initialize = ctx => {
    initializations.push(ctx);
    return { datastore: () => ({ table(name) {
      tables.push(name);
      return { insertRow(row) { rows.push(row); return insert(row); } };
    } }) };
  };
  const run = createProofJob({ env, binding, initialize, nodeVersion: '24.22.1', now: () => at, ...overrides });
  return { rows, closes, tables, initializations, context, invoke: (request = job) => run(request, context) };
}

test('the unbound job is inert and never returns job details', async () => {
  const f = setup();
  await entry({}, f.context);
  assert.deepEqual(f.closes, [['failure']]);
});

test('the one synthetic request uses shared intake, a corrected callback and no upstream receipt', async () => {
  const f = setup();
  await f.invoke();
  assert.deepEqual(f.initializations, [f.context]);
  assert.deepEqual(f.tables, ['DemoVoiceEffectsV1']);
  assert.deepEqual(f.closes, [['success']]);
  assert.equal(f.rows.length, 1);
  const [row] = f.rows;
  assert.equal(row.KIND, 'request');
  for (const key of ['OPERATION_KEY', 'BINDING', 'CALL_KEY', 'LEG_KEY', 'RECEIPT_KEY', 'SEAL']) {
    assert.match(row[key], /^[a-f0-9]{64}$/);
  }
  assert.deepEqual(JSON.parse(row.CONTENT), {
    issue: 'Fictional slow drain', serviceAddress: '12 Example Lane 00010', callbackNumber: finalNumber,
    callerName: 'Alex Sample', customerType: 'new', service: 'Drains', urgency: 'routine', fit: 'in_area',
    summary: 'Corrected from [number removed]', action: 'internal_review', requestedAction: 'callback',
  });
  assert.ok(Buffer.byteLength(row.CONTENT) <= 8000);
  assert.ok(!JSON.stringify(row).includes('555-0107'));
});

test('the binding, runtime, job type, deadline and exact input fail closed before initialization', async () => {
  const cases = [
    ...['24.22.0', '24.12.1', '25.0.0', '24.22.1-rc.1', '24.022.1', '24.9.99'].map(nodeVersion => ({ nodeVersion })),
    { env: {} }, { env: { X_ZOHO_CATALYST_ENVIRONMENT: 'Production' } },
    { env: { ...env, X_ZOHO_CATALYST_REQ_RETRY: '0' } },
    { env: { ...env, ZC_SECURE: 'Override' } },
    { binding: null }, { binding: { ...binding, table: 'other' } }, { binding: { ...binding, projectId: 101 } },
    { binding: { ...binding, poolId: '0202' } }, { now: () => NaN },
    ...[new Date(at).toISOString(), new Date(at + 7200001).toISOString(), '2026-01-01T00:01:00+00:00',
      '2026-01-01T00:01:00', 'invalid'].map(expiresAt => ({ binding: { ...binding, expiresAt } })),
  ];
  for (const options of cases) {
    const f = setup(options);
    await f.invoke();
    assert.deepEqual(f.initializations, []);
    assert.deepEqual(f.closes, [['failure']]);
  }
  for (const input of [
    { getProjectDetails: () => ({ id: '201' }) }, { getJobPoolDetails: () => ({ id: '203', type: 'Function' }) },
    { getJobpoolDetails: () => ({ id: '202', type: 'AppSail' }) },
    ...[{}, null, { mode: 'send' }, { mode: 'request_proof', payload: {} }, { mode: 'request_proof', table: 'other' },
      Object.create({ mode: 'request_proof' })].map(params => ({ getAllJobParams: () => params })),
  ]) {
    const f = setup();
    await f.invoke({ ...job, ...input });
    assert.deepEqual(f.initializations, []);
    assert.deepEqual(f.closes, [['failure']]);
  }
});

test('warm replay does not insert, and cold contenders bind the same operation and independent owners', async () => {
  const a = setup();
  const b = setup({ nodeVersion: '24.23.0' });
  await Promise.all([a.invoke(), a.invoke(), b.invoke({ ...job, getJobPoolDetails: job.getJobpoolDetails })]);
  assert.equal(a.rows.length, 1);
  assert.deepEqual(a.closes.map(c => c[0]).sort(), ['failure', 'success']);
  assert.equal(b.rows.length, 1);
  for (const name of ['OPERATION_KEY', 'BINDING', 'CALL_KEY', 'LEG_KEY', 'RECEIPT_KEY', 'CONTENT']) {
    assert.equal(a.rows[0][name], b.rows[0][name]);
  }
  assert.notEqual(a.rows[0].OWNER, b.rows[0].OWNER);
  assert.notEqual(a.rows[0].SEAL, b.rows[0].SEAL);
});

test('an uncertain, malformed, late or missing acknowledgment never retries or exposes provider output', async () => {
  for (const insert of [async () => { throw new Error('private response'); }, async () => undefined,
    async () => ({ ROWID: '0' }), async () => ({ ROWID: 'invalid' })]) {
    const f = setup({}, insert);
    await f.invoke();
    await f.invoke();
    assert.deepEqual(f.closes, [['failure'], ['failure']]);
    assert.equal(f.rows.length, 1);
  }
  let clock = at;
  const late = setup({ now: () => clock }, async () => {
    clock = at + 60_000;
    return { ROWID: '301' };
  });
  await late.invoke();
  assert.deepEqual(late.closes, [['failure']]);
  const timeout = setup({ now: () => at + 59_990 }, () => new Promise(() => {}));
  await timeout.invoke();
  await timeout.invoke();
  assert.equal(timeout.rows.length, 1);
  assert.deepEqual(timeout.closes, [['failure'], ['failure']]);
});
