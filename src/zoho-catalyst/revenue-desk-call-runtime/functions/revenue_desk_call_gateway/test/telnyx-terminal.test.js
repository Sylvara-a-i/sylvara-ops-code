'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { generateKeyPairSync, sign } = require('node:crypto');
const { canonicalJson, sha256 } = require('../lib/analytics-outbox');
const { createRuntimeService } = require('../lib/runtime-service');
const { queryClientReport } = require('../lib/reporting');
const { projectRawUsageEvidence } = require('../lib/raw-usage-evidence');
const { createCatalystStore } = require('../lib/catalyst-store');
const { runtimeFixture, authorizationRows, NOW } = require('./runtime-fixture');

const purpose = 'telnyx_free_test_development_v1';
const admission = generateKeyPairSync('ed25519');
const terminal = generateKeyPairSync('ed25519');
const id = value => sha256(String(value));

function signed(kind, facts, key) {
  return [{ facts, signature: sign(null, Buffer.from(purpose + '/' + kind + '\0' + canonicalJson(facts)),
    key.privateKey).toString('hex') }];
}

function setup({ historical = false } = {}) {
  const { config, store, clock } = runtimeFixture();
  const rows = name => store.rows.get(config.tables[name]);
  const [deployment] = rows('DEPLOYMENT_TABLE');
  function candidate(index = 1, changes = {}) {
    const { company = 'A', pin, admitted, ended } = changes;
    const selected = rows('DEPLOYMENT_TABLE').find(row => row.CLIENT_ID === 'client_' + company);
    const binding = {
      purpose, projectId: config.projectId, sourceRevision: config.sourceRevision,
      clientId: selected.CLIENT_ID, deploymentId: selected.DEPLOYMENT_ID,
      configurationVersionId: selected.ACTIVE_CONFIGURATION_VERSION_ID, journeyId: 'journey_' + company.toLowerCase(),
      activationEventKey: selected.ACTIVATION_EVENT_KEY, routeEvidenceRef: id('route-' + company),
      accountRef: id('account'), assistantRef: id('assistant'), authorizationRef: id('authority'),
      noticeRef: id('notice'), ...pin,
    };
    const admissionRef = id('admission' + index);
    const entry = {
      scope: id(canonicalJson(binding)), admissionRef, sessionRef: id('session' + index),
      decision: 'after_hours_admitted', preConsentMedia: 'isolated', consent: 'full_notice_single_fresh_affirmative',
      legRef: id('leg' + index), consentRef: id('consent' + index),
      consentedAt: NOW - 6000, admittedAt: NOW - 5000, handledCount: 0, ...admitted,
    };
    const connection = {
      admissionDigest: id(canonicalJson(entry)), sessionRef: entry.sessionRef, legRef: entry.legRef,
      conversationRef: id('conversation' + index), status: 'connected_ended', connectedAt: NOW - 4000,
      conversationEndedAt: NOW - 2000, disconnectedAt: NOW - 1000, aiDurationMs: 1901, ...ended,
    };
    return { binding, admissionRef, admissionKey: admission.publicKey, terminalKey: terminal.publicKey,
      readAdmission: async () => signed('admission', entry, admission),
      readTerminal: async () => signed('terminal', connection, terminal), ...changes.sources };
  }
  if (!historical) {
    const signers = [admission, terminal].map(key => sha256(key.publicKey.export({ format: 'der', type: 'spki' })));
    store.authorizationRows = rows('DEPLOYMENT_TABLE').flatMap((row, index) => {
      const company = index === 0 ? 'A' : 'B';
      const scope = id(canonicalJson(candidate(1, { company }).binding));
      const readback = 'readback_' + id(JSON.stringify([purpose, 'route', row.APPROVED_ROUTE_FINGERPRINT,
        scope, ...signers]));
      return authorizationRows(row, rows('CONFIGURATION_VERSION_TABLE')[index], company,
        config.authorizationEventSecret, readback);
    });
  }
  const host = { config, store, now: () => clock.value };
  const run = (i, changes) => createRuntimeService({ ...host, telnyxTerminal: candidate(i, changes) }).settle();
  return { host, run, candidate, rows, clock, deployment, calls: rows('CANONICAL_CALL_TABLE'),
    receipts: rows('EVENT_RECEIPT_TABLE') };
}

test('a connected Telnyx hangup consumes one call without inventing intake, duration or dispatch', async () => {
  const f = setup();
  const service = createRuntimeService({ ...f.host, telnyxTerminal: f.candidate() });
  assert.deepEqual(Object.keys(service), ['settle']);
  assert.equal(createRuntimeService(f.host).settle, undefined);
  assert.deepEqual(await service.settle(), { status: 'ConnectedIntakeHeld', duplicate: false });
  assert.deepEqual(await f.run(), { status: 'ConnectedIntakeHeld', duplicate: true });
  assert.equal(f.deployment.HANDLED_COUNT, 1);
  assert.equal(f.receipts.length, 4);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].PROCESSING_STATE, 'AwaitingAnalysis');
  const fact = JSON.parse(f.calls[0].CANONICAL_CALL_JSON);
  assert.equal(fact.provider, 'telnyx');
  assert.equal(fact.aiDurationMs, 1901);
  assert.equal(fact.connectedWindowMs, 2000);
  for (const key of ['durationMs', 'callbackNumber', 'value', 'callerName', 'transcript', 'sessionRef']) {
    assert.equal(Object.hasOwn(fact, key), false);
  }
  await f.run(2, { ended: { aiDurationMs: null } });
  assert.equal(JSON.parse(f.calls[1].CANONICAL_CALL_JSON).aiDurationMs, null);
  await assert.rejects(queryClientReport(f.host.store, f.host.config, 'client_A', 'deployment_A', NOW),
    { code: 'REPORT_OWNERSHIP_CONFLICT' });
  const usage = projectRawUsageEvidence({ rows: f.calls, complete: true, scope: {
    environment: 'development', clientId: fact.clientId, deploymentId: fact.deploymentId,
    configurationVersion: fact.configurationVersion, configurationVersionId: fact.configurationVersionId,
  } });
  assert.equal(usage.calls.length, 2);
  assert.ok(usage.calls.every(row => row.holds.includes('schema_unsupported') && row.durationMs === null));
  assert.equal(usage.billingAuthority, false);
  assert.equal(usage.billableMinutes, null);
  for (const table of ['NOTIFICATION_TABLE', 'ANALYTICS_OUTBOX_TABLE', 'OPERATION_TABLE']) {
    assert.equal(f.rows(table).length, 0);
  }
});

test('only two independent signed readbacks for one pinned Development admission are accepted', async () => {
  const f = setup();
  const make = options => createRuntimeService({ ...f.host, telnyxTerminal: f.candidate(), ...options });
  assert.throws(() => make({ config: { ...f.host.config, environment: 'production' } }));
  assert.throws(() => make({ mailAdapter: {} }));
  assert.throws(() => make({ telnyxTerminal: { ...f.candidate(), terminalKey: admission.publicKey } }));
  await assert.rejects(make().settle({ deploymentId: 'deployment_B' }));
  const altered = async () => {
    const response = await f.candidate().readTerminal();
    response[0].facts.aiDurationMs = 100;
    return response;
  };
  const other = generateKeyPairSync('ed25519');
  const resign = async () => signed('terminal', (await f.candidate().readTerminal())[0].facts, other);
  for (const changes of [
    { sources: { readTerminal: resign, terminalKey: other.publicKey } },
    { sources: { readTerminal: altered } }, { sources: { readAdmission: () => [] } },
    { sources: { readAdmission: () => f.candidate(2).readAdmission() } },
    { sources: { readTerminal: () => f.candidate(2).readTerminal() } },
    { pin: { clientId: 'client_B' } }, { pin: { purpose: 'synthetic_demo_qa' } },
    { pin: { journeyId: 'journey_b' } }, { pin: { sourceRevision: 'b'.repeat(40) } },
    { pin: { routeEvidenceRef: id('other') } }, { pin: { accountRef: id('other') } },
    { admitted: { consentRef: null } }, { admitted: { consentedAt: NOW } },
    { admitted: { decision: 'refused' } }, { admitted: { consent: 'early_digit' } },
    { admitted: { preConsentMedia: 'shared' } },
    { admitted: { admittedAt: Date.parse(f.deployment.EXPIRES_AT) } },
    { admitted: { handledCount: 25 } }, { ended: { status: 'not_connected' } },
    { ended: { sessionRef: id('other') } }, { ended: { legRef: id('other') } },
    { ended: { disconnectedAt: NOW + 1 } }, { ended: { aiDurationMs: 2001 } },
    { ended: { aiDurationMs: '1901' } }, { ended: { transcript: 'unexpected' } },
  ]) await assert.rejects(async () => f.run(1, changes), { code: 'TELNYX_EVIDENCE_HELD' });
  assert.equal(f.receipts.length + f.calls.length + f.deployment.HANDLED_COUNT, 0);
});

test('reused session, admission or earlier customer evidence cannot change a settled count', async () => {
  const f = setup();
  await f.run();
  const original = structuredClone(f.calls);
  await assert.rejects(f.run(1, { company: 'B' }));
  await assert.rejects(f.run(1, { ended: { aiDurationMs: 1700 } }));
  await assert.rejects(f.run(2, { admitted: { sessionRef: id('session1') } }));
  await assert.rejects(f.run(1, { admitted: { sessionRef: id('new-session') } }));
  assert.deepEqual(f.calls, original);
  assert.equal(f.receipts.length, 4);
  assert.deepEqual(f.rows('DEPLOYMENT_TABLE').map(row => row.HANDLED_COUNT), [1, 0]);
  await f.run(2, { company: 'B' });
  assert.deepEqual(f.rows('DEPLOYMENT_TABLE').map(row => row.HANDLED_COUNT), [1, 1]);
  f.calls[0].CANONICAL_CALL_JSON = JSON.stringify({ schemaVersion: 2 });
  await assert.rejects(f.run(3));
  assert.equal(f.deployment.HANDLED_COUNT, 1);
});

test('a lost count acknowledgment recovers from the same receipt without a second count or Retell retry', async () => {
  const f = setup();
  const mutate = f.host.store.mutate.bind(f.host.store);
  let lost = false;
  f.host.store.mutate = async (...args) => {
    const result = await mutate(...args);
    if (!lost && args[3] === 'COUNT_VERSION') {
      lost = true;
      throw new Error('lost response');
    }
    return result;
  };
  await assert.rejects(f.run(), /lost response/);
  assert.equal(f.deployment.HANDLED_COUNT, 1);
  assert.equal((await f.run()).status, 'Processing');
  f.clock.value += 31_000;
  const worker = createRuntimeService(f.host);
  assert.equal((await worker.retryDueEvents()).examined, 0);
  assert.equal((await f.run()).status, 'ConnectedIntakeHeld');
  assert.equal(f.calls[0].HANDLED_RECORDED, true);
  assert.equal(f.deployment.HANDLED_COUNT, 1);
  assert.equal(f.receipts.length, 4);
});

test('leg, consent and conversation ownership survive fresh sessions and simultaneous claimants', async () => {
  for (const shared of [
    { admitted: { legRef: id('leg1') } }, { admitted: { consentRef: id('consent1') } },
    { ended: { conversationRef: id('conversation1') } },
  ]) {
    const f = setup();
    const results = await Promise.allSettled([f.run(1), f.run(2, shared)]);
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
    assert.equal(f.deployment.HANDLED_COUNT, 1);
    assert.equal(f.calls.length, 1);
    await assert.rejects(f.run(3, { ...shared, company: 'B' }), { code: 'TELNYX_EVIDENCE_HELD' });
    assert.equal(f.rows('DEPLOYMENT_TABLE')[1].HANDLED_COUNT, 0);
  }
});

test('lost reservation replies require the exact owner and missing evidence cannot be recreated on replay', async () => {
  const f = setup();
  const insert = f.host.store.insertUnique.bind(f.host.store);
  f.host.store.insertUnique = async (...args) => {
    const result = await insert(...args);
    if (args[2].EVENT_TYPE?.endsWith('_owner')) throw new Error('lost confirmation');
    return result;
  };
  await f.run();
  assert.equal(f.deployment.HANDLED_COUNT, 1);
  f.receipts.splice(f.receipts.findIndex(row => row.RECEIPT_KIND === 'telnyx_consent'), 1);
  await assert.rejects(f.run(), { code: 'TELNYX_EVIDENCE_HELD' });
  assert.equal(f.receipts.length, 3);
  assert.equal(f.deployment.HANDLED_COUNT, 1);
});

test('a partial reservation holds the report before canonical insertion or counting', async () => {
  const f = setup();
  const insert = f.host.store.insertUnique.bind(f.host.store);
  f.host.store.insertUnique = async (...args) => {
    if (args[2].RECEIPT_KIND === 'telnyx_consent') throw new Error('no durable owner');
    return insert(...args);
  };
  await assert.rejects(f.run(), { code: 'TELNYX_EVIDENCE_HELD' });
  f.clock.value = Date.parse(f.deployment.EXPIRES_AT);
  await assert.rejects(createRuntimeService(f.host).reconcileDeployment('deployment_A'),
    { code: 'REPORT_RECONCILIATION_REQUIRED' });
  assert.equal(f.deployment.REPORT_RECONCILIATION_STATUS, 'AwaitingSettlement');
  assert.equal(f.calls.length + f.deployment.HANDLED_COUNT + f.rows('OPERATION_TABLE').length, 0);
});

test('a stop during readback preserves earlier admissions and rejects admissions at the cutoff', async () => {
  for (const offset of [-5000, -4000]) {
    const f = setup();
    const stoppedAt = new Date(NOW + offset).toISOString();
    const sources = { readTerminal: async () => {
      Object.assign(f.deployment, { TEST_STATUS: 'Stopped', STOP_REASON: 'operator_requested', STOPPED_AT: stoppedAt });
      return f.candidate().readTerminal();
    } };
    if (offset === -5000) {
      await assert.rejects(f.run(1, { sources }), { code: 'TELNYX_EVIDENCE_HELD' });
      assert.equal(f.receipts.length + f.calls.length + f.deployment.HANDLED_COUNT, 0);
    } else {
      await f.run(1, { sources });
      assert.equal(f.deployment.HANDLED_COUNT, 1);
    }
    assert.equal(f.deployment.STOP_REASON, 'operator_requested');
    assert.equal(f.deployment.STOPPED_AT, stoppedAt);
  }
});

test('closed report history and existing Retell ownership never acquire new calls', async () => {
  const old = setup({ historical: true });
  await assert.rejects(old.run(), { code: 'TELNYX_EVIDENCE_HELD' });
  assert.equal(old.receipts.length + old.calls.length + old.deployment.HANDLED_COUNT, 0);
  const f = setup();
  f.receipts.push({ DEPLOYMENT_ID: 'deployment_A', RECEIPT_KIND: 'inbound_resolution' });
  await assert.rejects(f.run(), { code: 'TELNYX_EVIDENCE_HELD' });
  f.receipts.pop();
  Object.assign(f.deployment, { TEST_STATUS: 'Completed', STOP_REASON: 'seven_day_limit_reached',
    STOPPED_AT: f.deployment.EXPIRES_AT, REPORT_RECONCILIATION_STATUS: 'Completed', REPORT_RECONCILIATION_VERSION: 1 });
  f.clock.value = Date.parse(f.deployment.EXPIRES_AT) + 1;
  await assert.rejects(f.run(), { code: 'TELNYX_EVIDENCE_HELD' });
  assert.equal(f.receipts.length + f.calls.length + f.deployment.HANDLED_COUNT, 0);
});

test('the same counter closes at 25 or expiry and holds incomplete intake during terminal settlement', async () => {
  for (const expired of [false, true]) {
    const f = setup();
    // Exercise the real adapter's column and ordering allowlists with no SDK I/O.
    const local = f.host.store.queryBounded.bind(f.host.store);
    const checked = createCatalystStore({ datastore() { assert.fail(); },
      zcql: () => ({ executeZCQLQuery: async () => [] }) }, f.host.config);
    f.host.store.queryBounded = async (...args) => {
      await checked.queryBounded(...args);
      return local(...args);
    };
    for (let i = 1; i <= 24; i += 1) await f.run(i);
    const end = Date.parse(f.deployment.EXPIRES_AT);
    f.clock.value = end + (expired ? 1 : -1);
    await Promise.all([f.run(25), f.run(25), f.run(26)]);
    assert.equal(f.deployment.HANDLED_COUNT, 26);
    assert.equal(f.deployment.STOP_REASON, expired ? 'seven_day_limit_reached' : 'call_limit_reached');
    assert.equal(f.deployment.STOPPED_AT, new Date(expired ? end : end - 1).toISOString());
    assert.equal(f.receipts.length, 104);
    assert.equal(f.calls.length, 26);
    assert.equal((await f.run(26)).duplicate, true);
    const owner = f.receipts.at(-1);
    const fingerprint = owner.PAYLOAD_FINGERPRINT;
    owner.PAYLOAD_FINGERPRINT = id('wrong owner');
    await assert.rejects(f.run(27), { code: 'TELNYX_EVIDENCE_HELD' });
    owner.PAYLOAD_FINGERPRINT = fingerprint;
    f.receipts.push({ DEPLOYMENT_ID: 'deployment_A', RECEIPT_KIND: 'provider_event' });
    await assert.rejects(f.run(27), { code: 'TELNYX_EVIDENCE_HELD' });
    f.receipts.pop();
    const worker = createRuntimeService(f.host);
    await assert.rejects(worker.reconcileDeployment(f.deployment.DEPLOYMENT_ID),
      { code: 'REPORT_RECONCILIATION_REQUIRED' });
    assert.equal(f.deployment.REPORT_RECONCILIATION_STATUS, 'AwaitingSettlement');
    assert.equal(f.rows('OPERATION_TABLE').length, 0);
  }
});
