'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { generateKeyPairSync, sign } = require('node:crypto');
const { createRuntimeService } = require('../lib/runtime-service');
const { createCatalystStore } = require('../lib/catalyst-store');
const { predecessorReference } = require('../lib/telnyx-activation');
const { keyedDigest } = require('../lib/security');
const { canonicalJson, sha256 } = require('../lib/analytics-outbox');
const { routeFromRows, routeFingerprint, evaluateApprovalTransition, approvalIntentSignature,
  authorizationReceiptRow, activationIntentSignature } = require('../lib/approval-control');
const { controlBinding, eventKey } = require('../lib/route-control-service');
const { runtimeFixture } = require('./runtime-fixture');

const purpose = 'telnyx_free_test_development_v1';
const keys = Array.from({ length: 4 }, () => generateKeyPairSync('ed25519'));
const [admission, terminal, operator, observer] = keys;
const keyRef = key => sha256(key.export({ format: 'der', type: 'spki' }));
const originalRoute = sha256('original line');
const restore = { operatorKey: operator.publicKey, observerKey: observer.publicKey, originalRoute };
function signed(kind, facts, key) {
  return [{ facts, signature: sign(null, Buffer.from(purpose + '/' + kind + '\0' + canonicalJson(facts)),
    key.privateKey).toString('hex') }];
}

// Start with a scheduled, approved successor. Never seed an activation or
// use the historical Retell controller to provision the reserved cohort.
function fixture(timeout = '3000') {
  const { config, store, clock } = runtimeFixture({ environment: { PLATFORM_OPERATION_TIMEOUT_MS: timeout } });
  const { DEPLOYMENT_TABLE: deployments, CONFIGURATION_VERSION_TABLE: versions,
    EVENT_RECEIPT_TABLE: receipts } = config.tables;
  const rows = table => store.rows.get(table);
  const deployment = rows(deployments)[0];
  const version = rows(versions)[0];
  store.authorizationRows = [];
  const operatorIdHash = 'operator_' + 'e'.repeat(64);
  const operatorVerificationSecret = 'synthetic-controller-only-'.repeat(2);
  const control = { ...config, operatorIdHash, eventChainSecret: config.authorizationEventSecret };
  const start = Date.parse('2026-08-20T12:02:00.000Z');
  const reviewedAt = new Date(start - 60_000).toISOString();
  clock.value = start;
  const command = {
    journeyId: 'journey_a',
    configurationVersionId: version.CONFIGURATION_VERSION_ID, dealId: JSON.parse(version.CONFIGURATION_JSON).crmDealId,
    idempotencyKey: '00000000-0000-4000-8000-000000000001',
  };
  const identity = [config.environment, command.dealId, command.journeyId];
  command.deploymentId = 'telnyx_dev_v1_' + sha256(JSON.stringify(identity));
  deployment.DEPLOYMENT_KEY = 'cfgdeployment_' + keyedDigest(control.eventChainSecret,
    'revenue-desk-configuration-deployment-v1', identity);
  Object.assign(deployment, {
    DEPLOYMENT_ID: command.deploymentId, TEST_STATUS: 'Ready for Approval', GO_LIVE_APPROVAL_STATUS: 'Pending Internal Approval',
    APPROVED_CONFIGURATION_VERSION_ID: null, APPROVAL_EVENT_KEY: null, APPROVED_ROUTE_FINGERPRINT: null,
    GO_LIVE_APPROVED_AT: null, ACTIVATION_EVENT_KEY: null, APPROVED_START_AT: null, ACTUAL_START_AT: null, EXPIRES_AT: null,
  });
  version.DEPLOYMENT_ID = command.deploymentId;
  version.CONFIGURATION_JSON = JSON.stringify({ ...JSON.parse(version.CONFIGURATION_JSON), deploymentId: command.deploymentId });
  const original = JSON.parse(version.CONFIGURATION_JSON);
  original.approved = false;
  original.notificationRecipient.approved = false;
  const inactive = { ...version, ROWID: '5', CONFIGURATION_VERSION_ID: version.CONFIGURATION_VERSION,
    CONFIGURATION_JSON: JSON.stringify(original), SOURCE_REVISION: 'b'.repeat(40),
    STATUS: 'Inactive', APPROVAL_STATUS: 'Not Ready', DEPLOYMENT_STATUS: 'Not Started', GO_LIVE_APPROVAL_STATUS: 'Not Ready',
    NUMBER_OWNERSHIP: 'unassigned', CREATED_AT: new Date(start - 180000).toISOString(), ACTIVATED_AT: null };
  const claim = { ROWID: '6', RECEIPT_KIND: 'telnyx_inactive_claim', EVENT_TYPE: 'claim_inactive',
    EVENT_KEY: 'cfgstage_' + keyedDigest(control.eventChainSecret, 'free-test-configuration-staging-v1', identity),
    EVENT_DATA_JSON: JSON.stringify({ proposal: sha256('inactive proposal'), attempt: '00000000-0000-4000-8000-000000000002' }),
    PAYLOAD_FINGERPRINT: sha256('reviewed synthetic claim signature'), STATUS: 'Claimed', RECEIPT_VERSION: 0,
    ATTEMPT_COUNT: 1, DEPLOYMENT_ID: command.deploymentId, CONFIGURATION_VERSION_ID: inactive.CONFIGURATION_VERSION_ID,
    SOURCE_REVISION: inactive.SOURCE_REVISION, SOURCE_ENVIRONMENT: config.environment, RECEIVED_AT: inactive.CREATED_AT };
  rows(versions).push(inactive);
  rows(receipts).push(claim);
  const binding = { purpose, projectId: config.projectId, sourceRevision: config.sourceRevision,
    clientId: deployment.CLIENT_ID, deploymentId: command.deploymentId, configurationVersionId: command.configurationVersionId,
    journeyId: command.journeyId, activationEventKey: eventKey(control, 'activate', command.idempotencyKey),
    routeEvidenceRef: sha256(JSON.stringify([purpose, 'after-hours-stop/1', originalRoute,
      keyRef(operator.publicKey), keyRef(observer.publicKey)])),
    accountRef: sha256('test account'), authorizationRef: sha256('test consent'), assistantRef: sha256('test agent'),
    noticeRef: sha256('notice'), requestKindRequired: true };
  deployment.BINDING_ID = 'telnyx_' + sha256(JSON.stringify([purpose, 'approval/1',
    sha256(canonicalJson(binding)), keyRef(admission.publicKey), keyRef(terminal.publicKey),
    predecessorReference(claim, inactive, version, deployment)]));
  const fingerprint = routeFingerprint(routeFromRows(deployment, version));
  const intent = { schema_version: 1, event_id: eventKey(control, 'approve', command.idempotencyKey),
    action: 'approve', deployment_id: command.deploymentId, configuration_version_id: command.configurationVersionId,
    route_fingerprint: fingerprint, evidence_revision: config.sourceRevision, evidence_observed_at: reviewedAt,
    requested_at: reviewedAt, operator_id_hash: operatorIdHash, expected_deployment_version: 0 };
  const approval = evaluateApprovalTransition({ intent, signature: approvalIntentSignature(intent, operatorVerificationSecret),
    operatorVerificationSecret, eventChainSecret: control.eventChainSecret, deployment, configurationVersion: version,
    evidence: { status: 'ready', deployment_id: command.deploymentId, configuration_version_id: command.configurationVersionId,
      route_fingerprint: fingerprint, source_revision: config.sourceRevision, deployment_version: 0,
      observed_at: reviewedAt, handled_count: 0 }, nowMs: Date.parse(reviewedAt) });
  const receipt = { ...authorizationReceiptRow(approval.event, { ...control, controlBinding: controlBinding('approve', command) }),
    ROWID: '7' };
  rows(receipts).push(receipt);
  Object.assign(deployment, approval.deploymentPatch, { COUNT_VERSION: 1 });
  const counters = { writes: [], calls: 0, intents: 0 };
  const reader = Object.freeze({ unique: store.unique.bind(store), queryBounded: store.queryBounded.bind(store) });
  const activation = { ...restore, reader, operatorIdHash, operatorVerificationSecret,
    readAuthorization: async ref => signed('activation_authority', { ...ref, observedAt: clock.value, action: 'activate',
      authorizationRef: binding.authorizationRef, approvalRef: sha256(receipt.EVENT_KEY) }, operator),
    readRoute: async ref => {
      counters.calls++;
      const observedAt = clock.value;
      clock.value += 200;
      return signed('activation_route', { ...ref, observedAt, forwarding: 'AfterHoursOnly', originalRoute,
        accountRef: binding.accountRef, assistantRef: binding.assistantRef, noticeRef: binding.noticeRef,
        numberRef: sha256(deployment.NUMBER_LOOKUP_HASH) }, observer);
    },
    readIntent: async request => {
      counters.intents++;
      const candidate = { ...request, requested_at: new Date(clock.value).toISOString() };
      return { intent: candidate, signature: activationIntentSignature(candidate, operatorVerificationSecret) };
    } };
  const insert = store.insertUnique.bind(store);
  store.insertUnique = async (...args) => { counters.writes.push('reserve'); return insert(...args); };
  store.conditionalUpdate = async (table, rowId, patch, expected) => {
    const row = rows(table).find(x => x.ROWID === rowId);
    assert.ok(row && Object.entries(expected).every(([field, value]) => row[field] === value));
    counters.writes.push(table === deployments ? 'live' : 'complete');
    Object.assign(row, patch);
    return structuredClone(row);
  };
  const service = (options, writer = store) => createRuntimeService({ config, store: writer, now: () => clock.value,
    telnyxTerminal: { binding, admissionKey: admission.publicKey, terminalKey: terminal.publicKey, ...options } });
  return { binding, deployment, receipt, version, clock, counters, store, config, activation, claim, inactive,
    receipts: rows(receipts), start, service, activate: () => service({ activation }).activate() };
}

test('one signed activation anchors the existing cutoff and restoration to the observed line time', async () => {
  const f = fixture();
  delete f.deployment.STOP_REASON;
  delete f.deployment.STOPPED_AT;
  const predecessor = structuredClone([f.claim, f.inactive]);
  assert.notEqual(f.inactive.SOURCE_REVISION, f.version.SOURCE_REVISION);
  assert.notEqual(f.inactive.CONFIGURATION_VERSION_ID, f.version.CONFIGURATION_VERSION_ID);
  const result = await f.activate();
  const end = f.start + 168 * 3600000;
  assert.deepEqual(result, { status: 'ActivationRecorded', actualStartAt: new Date(f.start).toISOString(),
    expiresAt: new Date(end).toISOString() });
  assert.ok(f.clock.value > f.start);
  assert.deepEqual(f.counters.writes, ['reserve', 'live', 'complete']);
  assert.equal(f.deployment.COUNT_VERSION, 2);
  assert.equal(f.receipts.length, 3);
  assert.equal(f.receipts[2].RELATED_EVENT_KEY, f.receipt.EVENT_KEY);
  assert.deepEqual(await f.activate(), { ...result, status: 'ActivationAlreadyRecorded' });
  assert.equal(f.counters.intents, 1);
  assert.deepEqual(f.counters.writes, ['reserve', 'live', 'complete']);
  const check = () => f.service({ automaticCutoff: restore }).checkAutomaticCutoff();
  f.clock.value = end - 1;
  assert.equal((await check()).status, 'AutomaticCutoffNotDue');
  f.clock.value++;
  assert.equal((await check()).status, 'AutomaticCutoffRestorationRequired');
  const readRestoration = async ref => signed('restoration', { ...ref, observedAt: f.clock.value,
    originalRoute, forwarding: 'inactive' }, observer);
  assert.deepEqual(await f.service({ cutoffHandling: { ...restore, readRestoration } }).observeCutoffHandling(),
    { status: 'OriginalHandlingObserved' });
  await assert.rejects(f.activate());
  assert.deepEqual([f.claim, f.inactive], predecessor);
});

function storedFixture(t) {
  const f = fixture();
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const { DEPLOYMENT_TABLE, CONFIGURATION_VERSION_TABLE, EVENT_RECEIPT_TABLE, CANONICAL_CALL_TABLE } = f.config.tables;
  const { tables } = require('../../../config/datastore-schema.json');
  for (const name of [DEPLOYMENT_TABLE, CONFIGURATION_VERSION_TABLE, EVENT_RECEIPT_TABLE, CANONICAL_CALL_TABLE]) {
    const { columns } = tables.find(table => table.api_name === name);
    db.exec('CREATE TABLE ' + name + ' (ROWID INTEGER PRIMARY KEY, CREATEDTIME, MODIFIEDTIME, CREATORID, ' +
      columns.map(c => c.api_name + (c.mandatory ? ' NOT NULL' : '') + (c.unique ? ' UNIQUE' : '')).join(', ') + ')');
  }
  function insert(name, data) {
    db.prepare('INSERT INTO ' + name + ' (' + Object.keys(data).join(', ') + ') VALUES (' +
      Object.keys(data).map(() => '?').join(', ') + ')').run(...Object.values(data)
      .map(value => typeof value === 'boolean' ? Number(value) : value));
  }
  insert(DEPLOYMENT_TABLE, f.deployment);
  insert(CONFIGURATION_VERSION_TABLE, f.version);
  insert(CONFIGURATION_VERSION_TABLE, f.inactive);
  insert(EVENT_RECEIPT_TABLE, f.claim);
  insert(EVENT_RECEIPT_TABLE, f.receipt);
  const effects = [];
  const client = writable => createCatalystStore({
    datastore: () => ({ table(name) {
      assert.ok(writable);
      assert.ok(name === EVENT_RECEIPT_TABLE || name === CANONICAL_CALL_TABLE);
      return { async insertRow(data) {
        effects.push(data.STATUS);
        insert(name, { ...data, CREATEDTIME: '2026-08-20 12:02:01', CREATORID: '1' });
      } };
    } }),
    zcql: () => ({ async executeZCQLQuery(sql) {
      if (sql.startsWith('UPDATE ')) {
        assert.ok(writable);
        effects.push(sql.split(' ')[1]);
        assert.equal(db.prepare(sql).run().changes, 1);
        return [];
      }
      const [, table] = /^SELECT .+? FROM (\w+) WHERE /.exec(sql);
      return db.prepare(sql).all().map(row => {
        const value = { ...row, ROWID: String(row.ROWID) };
        if (table === EVENT_RECEIPT_TABLE) {
          value.RECEIPT_VERSION = String(value.RECEIPT_VERSION);
          value.ATTEMPT_COUNT = String(value.ATTEMPT_COUNT);
        }
        if (table === CANONICAL_CALL_TABLE && value.HANDLED_RECORDED != null) {
          assert.ok([0, 1].includes(value.HANDLED_RECORDED));
          value.HANDLED_RECORDED = Boolean(value.HANDLED_RECORDED);
        }
        // Catalyst can omit empty optional columns on every record type.
        for (const name of Object.keys(value)) if (value[name] === null) delete value[name];
        return { [table]: value };
      });
    } }),
  }, f.config);
  const { unique, queryBounded } = client(false);
  const { unique: primary, insertUnique, conditionalUpdate } = client(true);
  const activation = { ...f.activation, reader: Object.freeze({ unique, queryBounded }) };
  const run = () => f.service({ activation }, { unique: primary, insertUnique, conditionalUpdate }).activate();
  return { f, client, run, db, unique, effects };
}

test('Catalyst query allowlists, physical receipt uniqueness and conditional writes work with separate reads', async t => {
  const { f, client, run, db, unique, effects } = storedFixture(t);
  const { DEPLOYMENT_TABLE, EVENT_RECEIPT_TABLE } = f.config.tables;
  assert.equal((await run()).status, 'ActivationRecorded');
  assert.equal((await run()).status, 'ActivationAlreadyRecorded');
  assert.deepEqual(effects, ['Prepared', DEPLOYMENT_TABLE, EVENT_RECEIPT_TABLE]);
  assert.equal((await unique(EVENT_RECEIPT_TABLE, 'EVENT_KEY', f.binding.activationEventKey)).STATUS, 'Completed');
  const readStop = async ref => signed('operator_stop', { ...ref, observedAt: f.clock.value,
    action: 'stop_admissions' }, operator);
  const readRestoration = async ref => signed('restoration', { ...ref, observedAt: f.clock.value,
    originalRoute, forwarding: 'inactive' }, observer);
  const stop = f.service({ ...restore, readStop, readRestoration }, client(true));
  assert.equal((await stop.holdAdmissions()).status, 'AdmissionsHeld');
  assert.equal((await stop.holdAdmissions()).status, 'AdmissionsHeld');
  assert.equal((await stop.observeRestoration()).status, 'OriginalHandlingObserved');
  assert.deepEqual(effects, ['Prepared', DEPLOYMENT_TABLE, EVENT_RECEIPT_TABLE, 'Completed']);
  db.prepare("UPDATE " + EVENT_RECEIPT_TABLE + " SET CALL_KEY = ? WHERE RECEIPT_KIND = ?")
    .run('unrelated', 'telnyx_operator_stop');
  await assert.rejects(stop.observeRestoration(), { code: 'TELNYX_EVIDENCE_HELD' });
});

test('an omitted deployment field becoming populated during activation still holds completion', async () => {
  for (const field of ['APPROVED_START_AT', 'STOP_REASON', 'STOPPED_AT']) {
    const f = fixture();
    delete f.deployment[field];
    const write = f.store.conditionalUpdate;
    f.store.conditionalUpdate = async (...args) => {
      const after = await write(...args);
      if (f.counters.writes.at(-1) === 'live') {
        after[field] = field === 'STOP_REASON' ? 'operator_stop' : new Date(f.start).toISOString();
        f.deployment[field] = after[field];
      }
      return after;
    };
    await assert.rejects(f.activate(), { code: 'TELNYX_EVIDENCE_HELD' });
    assert.deepEqual(f.counters.writes, ['reserve', 'live']);
    assert.equal(f.receipts[2].STATUS, 'Prepared');
  }
});

test('an activation intent is valid through the existing 30-second skew boundary only', async () => {
  for (const delay of [30000, 30001]) {
    const f = fixture();
    const read = f.activation.readIntent;
    f.activation.readIntent = request => { f.clock.value = f.start + delay; return read(request); };
    if (delay === 30000) assert.equal((await f.activate()).actualStartAt, new Date(f.start).toISOString());
    else {
      await assert.rejects(f.activate());
      assert.deepEqual(f.counters.writes, []);
    }
  }
});

test('a stalled independent query never reaches the signer or dispatches a write', async () => {
  const f = fixture('250');
  f.activation.reader = Object.freeze({ ...f.activation.reader, queryBounded: () => new Promise(() => {}) });
  await assert.rejects(f.activate(), { code: 'TELNYX_EVIDENCE_HELD' });
  assert.equal(f.counters.intents, 0);
  assert.deepEqual(f.counters.writes, []);
});

test('recovery must validate the entire receipt and finish before expiration', async () => {
  for (const field of ['JOB_REFERENCE', 'LEASE_TOKEN', 'LAST_ERROR_CODE', 'clock']) {
    const f = fixture();
    const { expiresAt } = await f.activate();
    if (field === 'clock') {
      const reader = f.activation.reader;
      let reads = 0;
      f.clock.value = Date.parse(expiresAt) - 1;
      f.activation.reader = Object.freeze({ ...reader, unique: (...args) => {
        if (args[1] === 'NUMBER_LOOKUP_HASH' && ++reads === 2) f.clock.value++;
        return reader.unique(...args);
      } });
    } else f.receipts[2][field] = 'unrelated';
    await assert.rejects(f.activate());
    assert.deepEqual(f.counters.writes, ['reserve', 'live', 'complete']);
  }
});

test('a missing, duplicate, replaced or altered signed predecessor cannot be activated or replayed', async () => {
  for (const change of [
    f => { f.receipts.shift(); }, f => { f.receipts.push({ ...f.claim, ROWID: '11' }); },
    f => { f.claim.ROWID = '12'; }, f => { f.inactive.ROWID = '13'; },
    f => { f.claim.PAYLOAD_FINGERPRINT = sha256('other signature'); },
    f => { f.claim.SOURCE_REVISION = f.inactive.SOURCE_REVISION = 'd'.repeat(40); },
    f => { f.inactive.STATUS = 'Active'; }, f => { f.claim.EVENT_DATA_JSON += ' '; },
    f => { f.inactive.CONFIGURATION_JSON = f.version.CONFIGURATION_JSON; },
    f => { f.store.rows.get(f.config.tables.CONFIGURATION_VERSION_TABLE).push({ ...f.inactive, ROWID: '9' }); },
  ]) {
    for (const replay of [false, true]) {
      const f = fixture();
      if (replay) await f.activate();
      const before = structuredClone(f.counters);
      change(f);
      await assert.rejects(f.activate(), { code: 'TELNYX_EVIDENCE_HELD' });
      assert.deepEqual(f.counters, before);
    }
  }
});

test('reject another tenant, incomplete approval or conflicting activation before writes', async () => {
  for (const change of [
    f => { f.binding.journeyId = 'journey_b'; }, f => { f.binding.clientId = 'client_B'; },
    f => { f.binding.activationEventKey = 'activation_' + 'a'.repeat(64); },
    f => { f.activation.originalRoute = sha256('other route'); },
    f => { f.activation.originalRoute = sha256('other route');
      f.binding.routeEvidenceRef = sha256(JSON.stringify([purpose, 'after-hours-stop/1', f.activation.originalRoute,
        keyRef(operator.publicKey), keyRef(observer.publicKey)])); },
    f => { f.binding.accountRef = sha256('other account'); }, f => { f.binding.assistantRef = sha256('other assistant'); },
    f => { f.binding.authorizationRef = sha256('other authority'); },
    f => { f.store.unique = async () => null; },
    f => { delete f.deployment.ROWID; }, f => { delete f.version.ROWID; },
    f => { f.deployment.UPDATED_AT = new Date(f.start + 1).toISOString(); },
    f => { f.store.rows.get(f.config.tables.CANONICAL_CALL_TABLE).push({ DEPLOYMENT_ID: f.binding.deploymentId }); },
    f => { Object.defineProperty(f.binding, 'requestKindRequired', { value: true, enumerable: false }); },
    f => { f.version.STATUS = 'Inactive'; }, f => { f.receipt.STATUS = 'Prepared'; },
    f => { f.receipt.EVENT_DATA_JSON += ' '; }, f => { f.receipts.push({ ...f.receipt, EVENT_KEY: 'another' }); },
    f => { f.activation.reader = f.store; }, f => { delete f.binding.requestKindRequired; },
    f => { f.activation.observerKey = operator.publicKey; },
  ]) {
    const f = fixture();
    change(f);
    await assert.rejects(async () => f.activate());
    assert.deepEqual(f.counters.writes, []);
    assert.equal(f.counters.intents, 0);
  }
});

test('wrong route, authority, challenge, freshness or intent are held before reserving', async () => {
  for (const change of [
    f => { f.activation.readAuthorization = async () => []; },
    f => { f.deployment.APPROVED_START_AT = new Date(f.start + 120000).toISOString(); },
    f => { f.activation.readRoute = async () => { throw Error('private detail'); }; },
    f => { const read = f.activation.readRoute; f.activation.readRoute = ref => read({ ...ref, challenge: sha256('old') }); },
    f => { const read = f.activation.readIntent; f.activation.readIntent = async body => {
      const result = await read(body); return { ...result, signature: 'v1=' + '0'.repeat(64) };
    }; },
    f => { const read = f.activation.readIntent; f.activation.readIntent = async body => {
      f.clock.value += 400000; return read(body);
    }; },
    f => { const read = f.activation.readIntent; f.activation.readIntent = body => read({ ...body, deployment_id: 'other' }); },
  ]) {
    const f = fixture();
    change(f);
    await assert.rejects(f.activate(), { code: 'TELNYX_EVIDENCE_HELD' });
    assert.deepEqual(f.counters.writes, []);
  }
});

test('activation, late terminal replay and the 25th connected call use one deployment', async t => {
  const { f, client, run, unique } = storedFixture(t);
  assert.equal((await run()).status, 'ActivationRecorded');
  const writer = client(true);
  const scope = sha256(canonicalJson(f.binding));
  // A dropped call before the first connection must consume no allowance.
  for (let index = -1; index <= 25; index++) {
    const at = f.clock.value;
    const admissionRef = sha256('admission' + index);
    const entry = { scope, admissionRef, sessionRef: sha256('session' + index), legRef: sha256('leg' + index),
      consentRef: sha256('consent' + index), decision: 'after_hours_admitted', preConsentMedia: 'isolated',
      consent: 'full_notice_single_fresh_affirmative', consentedAt: at - 100, admittedAt: at, handledCount: Math.max(index, 0) };
    let admissionSeal;
    const timing = index < 0
      ? { status: 'disconnected_before_connection', conversationRef: null, connectedAt: null,
        conversationEndedAt: null, aiDurationMs: null }
      : { status: 'connected_ended', conversationRef: sha256('conversation' + index),
        connectedAt: at + 1000, conversationEndedAt: at + 3000, aiDurationMs: 1900 };
    const sources = { admissionRef, readAdmission: async () => signed('admission', entry, admission),
      readTerminal: async () => signed('terminal', { admissionSeal, sessionRef: entry.sessionRef, legRef: entry.legRef,
        admissionDigest: sha256(canonicalJson(entry)), disconnectedAt: at + 4000, ...timing }, terminal) };
    const service = f.service({ ...sources, admissionRestoration: restore }, writer);
    if (index === 25) {
      await assert.rejects(service.admit());
      break;
    }
    ({ admissionSeal } = await service.admit());
    f.clock.value += 5000;
    const result = await f.service(sources, writer).settle();
    if (index < 0) assert.equal(result.status, 'DisconnectedBeforeConnection');
    if (index === 24) assert.equal((await f.service(sources, writer).settle()).duplicate, true);
  }
  const line = await unique(f.config.tables.DEPLOYMENT_TABLE, 'DEPLOYMENT_ID', f.binding.deploymentId);
  assert.equal(Number(line.HANDLED_COUNT), 25);
  assert.equal(Number(line.COUNT_VERSION), 27);
  assert.equal(line.STOP_REASON, 'call_limit_reached');
  assert.equal((await f.service({ automaticCutoff: restore }, writer).checkAutomaticCutoff()).status,
    'AutomaticCutoffRestorationRequired');
});

test('only one concurrent recorder can apply an activation', async () => {
  const f = fixture();
  const outcomes = await Promise.allSettled([f.activate(), f.activate()]);
  assert.equal(outcomes.filter(r => r.value?.status === 'ActivationRecorded').length, 1);
  assert.equal(f.counters.writes.filter(x => x === 'live').length, 1);
  assert.equal(f.counters.writes.filter(x => x === 'complete').length, 1);
  assert.equal(f.receipts.length, 3);
});

test('uncertain writes are never repeated and only completed readback can be recovered', async () => {
  for (const stage of ['reserve', 'live', 'complete']) {
    const f = fixture();
    for (const name of ['insertUnique', 'conditionalUpdate']) {
      const write = f.store[name];
      f.store[name] = async (...args) => {
        const answer = await write(...args);
        if (f.counters.writes.at(-1) === stage) throw Error('lost acknowledgement');
        return answer;
      };
    }
    await assert.rejects(f.activate(), { code: 'TELNYX_EVIDENCE_HELD' });
    const writes = [...f.counters.writes];
    if (stage === 'complete') {
      assert.equal((await f.activate()).status, 'ActivationAlreadyRecorded');
      f.binding.assistantRef = sha256('another assistant');
      await assert.rejects(f.activate());
    } else {
      await assert.rejects(f.activate());
      await assert.rejects(f.service({ automaticCutoff: restore }).checkAutomaticCutoff());
      assert.equal(f.receipts[2].STATUS, 'Prepared');
    }
    assert.deepEqual(f.counters.writes, writes);
    assert.equal(f.counters.intents, 1);
  }
});

test('withdrawal or deployment drift between reservation and completion withholds authority', async () => {
  for (const stage of ['reserve', 'live']) {
    for (const change of [
      f => { f.deployment.COUNT_VERSION++; }, f => { f.version.STATUS = 'Inactive'; },
      f => { f.claim.ROWID = '22'; }, f => { f.inactive.SOURCE_REVISION = 'e'.repeat(40); },
      f => { f.receipt.EVENT_DATA_JSON += ' '; }, f => { f.clock.value += 400000; },
      f => { f.receipts.push({ DEPLOYMENT_ID: f.binding.deploymentId, RECEIPT_KIND: 'telnyx_operator_stop' }); },
      f => { f.receipts.push({ DEPLOYMENT_ID: f.binding.deploymentId, RECEIPT_KIND: 'control_claim' }); },
      f => { f.binding.authorizationRef = sha256('withdrawn'); },
      f => { f.binding.noticeRef = sha256('changed'); },
    ]) {
      const f = fixture();
      const name = stage === 'reserve' ? 'insertUnique' : 'conditionalUpdate';
      const write = f.store[name];
      f.store[name] = async (...args) => {
        const result = await write(...args);
        if (f.counters.writes.at(-1) === stage) change(f);
        return result;
      };
      await assert.rejects(f.activate(), { code: 'TELNYX_EVIDENCE_HELD' });
      assert.equal(f.counters.writes.at(-1), stage);
      assert.equal(f.receipts[2].STATUS, 'Prepared');
    }
  }
});
