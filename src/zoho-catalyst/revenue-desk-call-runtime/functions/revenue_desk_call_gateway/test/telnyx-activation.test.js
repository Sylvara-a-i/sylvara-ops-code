'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { generateKeyPairSync, sign } = require('node:crypto');
const { createRuntimeService, deploymentFromRow } = require('../lib/runtime-service');
const { createReviewedLineService, originalRouteReference } = require('../lib/contractor-line-review');
const { createCatalystStore } = require('../lib/catalyst-store');
const { predecessorReference } = require('../lib/telnyx-activation');
const { keyedDigest } = require('../lib/security');
const { canonicalJson, sha256, opaqueKeys, deploymentFact } = require('../lib/analytics-outbox');
const { routeFromRows, routeFingerprint, configurationSnapshotFingerprint, evaluateApprovalTransition, approvalIntentSignature,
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

// Isolated activation tests can start from an existing approval. The SQL
// lifecycle must always earn that approval from the retained original setup.
function fixture(timeout = '3000', scheduled = true, fromInactive = false, linePlan = null) {
  const { config, store, clock } = runtimeFixture({ environment: { PLATFORM_OPERATION_TIMEOUT_MS: timeout } });
  const { DEPLOYMENT_TABLE: deployments, CONFIGURATION_VERSION_TABLE: versions,
    EVENT_RECEIPT_TABLE: receipts } = config.tables;
  const rows = table => store.rows.get(table);
  const deployment = rows(deployments)[0];
  const originalRoute = linePlan ? originalRouteReference({ ...linePlan,
    clientRef: sha256(deployment.CLIENT_ID), numberRef: sha256(deployment.NUMBER_LOOKUP_HASH) }) : restore.originalRoute;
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
  if (fromInactive) {
    command.configurationVersionId = 'telnyx_cfg_v1_' + sha256(command.deploymentId);
    version.CONFIGURATION_VERSION_ID = command.configurationVersionId;
    const cfg = JSON.parse(version.CONFIGURATION_JSON);
    const keys = opaqueKeys(config, cfg.clientId, command.deploymentId);
    cfg.reportBaseline = { schemaVersion: 1, clientKey: keys.CLIENT_KEY, deploymentKey: keys.DEPLOYMENT_KEY,
      configurationVersionId: command.configurationVersionId, configurationVersion: cfg.configurationVersion,
      environment: 'development', coverageMode: cfg.coverageMode, capturedAt: '2026-08-20T11:40:00.000Z',
      sourceModifiedAt: '2026-08-20T11:30:00.000Z', sourcePeriod: {
        start: '2026-07-01T00:00:00.000Z', end: '2026-08-01T00:00:00.000Z' },
      evidenceClass: 'customer_supplied_estimate', provenanceStatus: 'locally_consistent_not_authenticated',
      comparisonStatus: 'context_only_not_before_after_proof', currency: null,
      values: { currentCallHandling: 'Voicemail', monthlyInboundCalls: null, monthlyInboundCallBand: 'Under 20',
        afterHoursCallBand: null, afterHoursCallShare: null, estimatedUnansweredCallRate: null,
        averageJobValueMinorUnits: null, averageJobValueBand: null, currentMonthlyAnsweringCostMinorUnits: null } };
    version.CONFIGURATION_JSON = JSON.stringify(cfg);
  }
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
  if (fromInactive) original.reportBaseline.configurationVersionId = version.CONFIGURATION_VERSION;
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
  const setupRef = predecessorReference(claim, inactive, version, deployment);
  deployment.BINDING_ID = 'telnyx_' + sha256(JSON.stringify([purpose, 'approval/1',
    sha256(canonicalJson(binding)), keyRef(admission.publicKey), keyRef(terminal.publicKey),
    setupRef]));
  const approvalKey = eventKey(control, 'approve', command.idempotencyKey);
  let receipt;
  if (scheduled) {
    const fingerprint = routeFingerprint(routeFromRows(deployment, version));
    const intent = { schema_version: 1, event_id: approvalKey,
      action: 'approve', deployment_id: command.deploymentId, configuration_version_id: command.configurationVersionId,
      route_fingerprint: fingerprint, evidence_revision: config.sourceRevision, evidence_observed_at: reviewedAt,
      requested_at: reviewedAt, operator_id_hash: operatorIdHash, expected_deployment_version: 0 };
    const approval = evaluateApprovalTransition({ intent, signature: approvalIntentSignature(intent, operatorVerificationSecret),
      operatorVerificationSecret, eventChainSecret: control.eventChainSecret, deployment, configurationVersion: version,
      evidence: { status: 'ready', deployment_id: command.deploymentId, configuration_version_id: command.configurationVersionId,
        route_fingerprint: fingerprint, source_revision: config.sourceRevision, deployment_version: 0,
        observed_at: reviewedAt, handled_count: 0 }, nowMs: Date.parse(reviewedAt) });
    receipt = { ...authorizationReceiptRow(approval.event, { ...control, controlBinding: controlBinding('approve', command) }),
      ROWID: '7' };
    rows(receipts).push(receipt);
    Object.assign(deployment, approval.deploymentPatch, { COUNT_VERSION: 1 });
  }
  const counters = { writes: [], calls: 0, intents: 0 };
  const reader = Object.freeze({ unique: store.unique.bind(store), async queryBounded(...args) {
    const rows = await store.queryBounded(...args);
    // Match the narrow owner projection from Catalyst's SQL adapter.
    return args[0] === deployments && ['ACTIVE_CONFIGURATION_VERSION_ID', 'APPROVED_CONFIGURATION_VERSION_ID'].includes(args[1])
      ? rows.map(({ ROWID }) => ({ ROWID })) : rows;
  } });
  const crmBindingRef = sha256(JSON.stringify([purpose, 'approval-crm/1', command.dealId, command.journeyId,
    command.deploymentId, original.configurationVersion, original.setupFormSubmissionId, original.setupFormVersion]));
  const crm = { setupRef, crmBindingRef, crmStage: 'Setup and QA', testStatus: 'Setup Pending', qa: 'passed',
    testStartAt: null, testEndAt: null, approvalStatus: 'Not Ready', approvedAt: null, approvedDeploymentRef: null,
    approvedConfigurationRef: null };
  if (fromInactive) Object.assign(crm, { crmStage: 'Setup and Authorization', testStatus: 'Not Started', qa: 'pending' });
  function recordInternalApproval(row) {
    assert.equal(row.STATUS, 'Completed');
    assert.equal(row.EVENT_KEY, approvalKey);
    const { eventHash, decidedAt } = JSON.parse(row.EVENT_DATA_JSON);
    Object.assign(crm, { testStatus: 'Scheduled', approvalStatus: 'Approved', approvedAt: decidedAt,
      approvedDeploymentRef: sha256(command.deploymentId), approvedConfigurationRef: sha256(original.configurationVersion),
      testPhoneRef: sha256(deployment.NUMBER_LOOKUP_HASH),
      approvalReceiptRef: sha256(JSON.stringify([purpose, 'approval-receipt/1', approvalKey, eventHash, row.PAYLOAD_FINGERPRINT])) });
  }
  if (scheduled) recordInternalApproval(receipt);
  const activation = { ...restore, originalRoute, reader, operatorIdHash, operatorVerificationSecret,
    readAuthorization: async ref => signed('activation_authority', { ...ref, observedAt: clock.value, action: 'activate',
      authorizationRef: binding.authorizationRef, approvalRef: sha256(approvalKey),
      approvalReceiptRef: null, testPhoneRef: null, ...crm }, operator),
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
  const pending = { ...activation, idempotencyKey: command.idempotencyKey,
    readAuthorization: async ref => signed('approval_authority', { ...ref, observedAt: clock.value, action: 'approve',
      authorizationRef: binding.authorizationRef, approvalRef: sha256(approvalKey), ...crm }, operator),
    readRoute: async ref => signed('approval_route', { ...ref, observedAt: clock.value, forwarding: 'inactive',
      readiness: 'ready', originalRoute, accountRef: binding.accountRef, assistantRef: binding.assistantRef, noticeRef: binding.noticeRef,
      numberRef: sha256(deployment.NUMBER_LOOKUP_HASH) }, observer),
    readIntent: async request => {
      counters.intents++;
      const candidate = { ...request, requested_at: new Date(clock.value).toISOString() };
      return { intent: candidate, signature: approvalIntentSignature(candidate, operatorVerificationSecret) };
    } };
  const insert = store.insertUnique.bind(store);
  store.insertUnique = async (...args) => { counters.writes.push('reserve'); return insert(...args); };
  store.conditionalUpdate = async (table, rowId, patch, expected) => {
    const row = rows(table).find(x => x.ROWID === rowId);
    assert.ok(row && Object.entries(expected).every(([field, value]) => row[field] === value));
    counters.writes.push(table === deployments ? patch.TEST_STATUS.toLowerCase() : 'complete');
    Object.assign(row, patch);
    return structuredClone(row);
  };
  const service = (options, writer = store) => createRuntimeService({ config, store: writer, now: () => clock.value,
    telnyxTerminal: { binding, admissionKey: admission.publicKey, terminalKey: terminal.publicKey, ...options } });
  return { binding, deployment, receipt, version, clock, counters, store, config, activation, claim, inactive, pending,
    crm, recordInternalApproval,
    approve: () => service({ approval: pending }).approve(),
    receipts: rows(receipts), start, service, activate: () => service({ activation }).activate() };
}

function reviewedFixture(method = 'manual', scheduled = true) {
  const plan = {
    method, returnAt: method === 'temporary' ? Date.parse('2026-08-20T13:00:00Z') : null,
    ownerRef: sha256('owner'), observerRef: keyRef(observer.publicKey), testerRef: sha256('tester'),
    applicationRef: sha256('confirmed application'), mainRef: sha256('main'), advertisingRefs: [sha256('advertising')],
    alternative: [sha256('backup branch'), sha256('direct pickup')],
    original: { timeZone: 'America/Chicago', ringSeconds: 24, scheduleRef: sha256('office hours'),
      exceptionsRef: sha256('holidays'), staffRef: sha256('staff'), closedRef: sha256('closed'),
      menuRef: sha256('menu'), voicemailRef: sha256('voicemail'), onCallRef: sha256('on call'),
      recordingRef: sha256('off'), fallbackRef: sha256('fallback') },
  };
  const f = fixture('3000', scheduled, false, plan);
  plan.clientRef = sha256(f.deployment.CLIENT_ID);
  plan.numberRef = sha256(f.deployment.NUMBER_LOOKUP_HASH);
  const { originalRoute } = f.activation;
  const testsApprovalRef = sha256('approved tests');
  const now = () => f.clock.value;
  let testedAt;
  const changes = {};
  const counts = { permission: 0, carrier: 0, tests: 0 };
  const review = { enabled: true, plan,
    readPermission: async request => {
      const row = { ...request, originalRoute, actorRef: plan.ownerRef, observedAt: now(), testsApprovalRef,
        validFrom: now() - now() % 86400000, validUntil: now() - now() % 86400000 + 86400000,
        ...(request.phase === 'restoration' ? {} : { confirmedApplication: true, ownerDevice: true,
          chargesApproved: true, capability: 'scheduledExternalAfterHoursOnly', immediateRestore: true, backupApproved: true }) };
      counts.permission++;
      changes.permission?.(row, counts.permission);
      return [row];
    },
    readTests: async request => {
      const names = request.phase === 'restoration' ? ['originalHandling', 'noLoop']
        : ['staffPickup', 'closedHours', 'noLoop', 'consent', 'callback', 'delivery', 'failure', 'backup'];
      const row = { ...request, originalRoute, actorRef: plan.testerRef, observedAt: now(), testsApprovalRef,
        revisionRef: sha256('observed ' + request.phase),
        independentLineRef: sha256('external test phone'), receipts: Object.fromEntries(names.map(name =>
          [name, { testedAt, receiptRef: sha256(name), passed: true }])) };
      counts.tests++;
      changes.tests?.(row);
      return [row];
    } };
  async function observe({ phase, ...ref }) {
    const active = phase === 'activation';
    testedAt = now();
    const proof = phase === 'restoration'
      ? signed('restoration', { ...ref, observedAt: now(), originalRoute, forwarding: 'inactive' }, observer)
      : await (active ? f.activation : f.pending).readRoute(ref);
    const observedAt = proof[0].facts.observedAt;
    const row = structuredClone({ ...ref, phase, originalRoute, actorRef: plan.observerRef, observedAt,
      applicationRef: plan.applicationRef, mainRef: plan.mainRef, advertisingRefs: plan.advertisingRefs,
      settings: active ? { ...plan.original, closedRef: plan.numberRef } : plan.original,
      alternative: plan.alternative, terminal: true, returnAt: active ? plan.returnAt : null,
      appliedAt: active ? f.start - 1000 : observedAt, revisionRef: sha256('observed ' + phase), proof });
    counts.carrier++;
    changes.carrier?.(row);
    return [row];
  }
  const compose = options => createReviewedLineService({ config: f.config, store: f.store, now,
    telnyxTerminal: { binding: f.binding, admissionKey: admission.publicKey, terminalKey: terminal.publicKey,
      ...options } }, review);
  const restoration = { ...restore, originalRoute, readRestoration: observe };
  return { f, plan, review, counts, changes,
    approve: () => compose({ approval: { ...f.pending, readRoute: observe } }).approve(),
    activate: () => compose({ activation: { ...f.activation, readRoute: observe } }).activate(),
    stop: () => compose({ ...restoration, readStop: async ref => signed('operator_stop',
      { ...ref, observedAt: now(), action: 'stop_admissions' }, operator) }),
    cutoff: () => compose({ cutoffHandling: restoration }).observeCutoffHandling() };
}

test('reviewed closed hours retain the exact original and allow only an independent, verified backup path', () => {
  const { plan, f } = reviewedFixture();
  const digest = f.activation.originalRoute;
  assert.equal(originalRouteReference(plan), digest);
  const reversed = object => Object.fromEntries(Object.entries(object).reverse());
  assert.equal(originalRouteReference({ ...reversed(plan), original: reversed(plan.original) }), digest);
  for (const field of Object.keys(plan.original)) {
    const original = { ...plan.original, [field]: field === 'ringSeconds' ? 30
      : field === 'timeZone' ? 'America/Denver' : sha256('changed') };
    assert.notEqual(originalRouteReference({ ...plan, original }), digest);
  }
  for (const patch of [
    { alternative: [] }, { alternative: [plan.mainRef] }, { alternative: [sha256('hop'), plan.advertisingRefs[0]] },
    { alternative: [plan.numberRef] }, { alternative: [sha256('hop'), sha256('hop')] },
    { numberRef: plan.original.closedRef }, { testerRef: plan.ownerRef }, { method: 'mobileAllHours' },
    { method: 'temporary' }, { original: { ...plan.original, timeZone: 'invalid' } },
    { original: { ...plan.original, forwardAlways: true } },
    { original: { ...plan.original, fallbackRef: plan.mainRef } },
  ]) assert.throws(() => originalRouteReference({ ...plan, ...patch }), /REVIEW_REQUIRED/);
});

test('a cloud approval observes inactive handling, then activation proves a single closed-hours change', async () => {
  const r = reviewedFixture('cloud', false);
  const approval = await r.approve();
  assert.equal(approval.status, 'ApprovalRecorded');
  assert.equal(r.counts.tests, 0);
  r.f.recordInternalApproval(r.f.receipts.find(row => row.EVENT_KEY === r.f.deployment.APPROVAL_EVENT_KEY));
  assert.equal((await r.activate()).status, 'ActivationRecorded');
  assert.ok(r.counts.tests >= 2);
});

test('disabled, misbound or stale private evidence cannot advance signed setup to active', async () => {
  for (const change of [
    r => { delete r.review.enabled; },
    r => { r.plan.original.menuRef = sha256('drift'); },
    r => { r.review.readTests = r.review.readPermission; },
    r => { r.changes.permission = row => { row.confirmedApplication = false; }; },
    r => { r.changes.permission = row => { row.ownerDevice = false; }; },
    r => { r.changes.permission = row => { row.capability = 'busyOrUnansweredAllHours'; }; },
    r => { r.changes.permission = row => { row.immediateRestore = false; }; },
    r => { r.changes.permission = row => { row.backupApproved = false; }; },
    r => { r.changes.permission = (row, count) => { if (count === 2) row.chargesApproved = false; }; },
    r => { r.changes.permission = row => { row.validUntil = row.observedAt; }; },
    r => { r.changes.carrier = row => { row.applicationRef = sha256('lookup only'); }; },
    r => { r.changes.carrier = row => { row.scope = sha256('different'); }; },
    r => { r.changes.carrier = row => { row.terminal = false; }; },
    r => { r.changes.carrier = row => { row.alternative.push(r.plan.mainRef); }; },
    r => { r.changes.carrier = row => { row.settings.staffRef = r.plan.numberRef; }; },
    r => { r.changes.carrier = row => { row.settings.exceptionsRef = sha256('changed'); }; },
    r => { r.changes.carrier = row => { row.settings.voicemailRef = null; }; },
    r => { r.changes.carrier = row => { row.proof[0].signature = 'a'.repeat(128); }; },
    r => { r.changes.tests = row => { row.independentLineRef = r.plan.advertisingRefs[0]; }; },
    r => { r.changes.tests = row => { row.actorRef = r.plan.ownerRef; }; },
    r => { r.changes.tests = row => { row.testsApprovalRef = sha256('other'); }; },
    r => { r.changes.tests = row => { row.revisionRef = sha256('earlier revision'); }; },
    r => { r.changes.tests = row => { row.observedAt--; }; },
    r => { r.changes.tests = row => { row.receipts.delivery.testedAt = r.f.start - 2000; }; },
    r => { r.changes.tests = row => { row.receipts.delivery.testedAt = row.observedAt; }; },
    r => { r.changes.tests = row => { row.receipts.consent.passed = false; }; },
    r => { r.changes.tests = row => { delete row.receipts.failure; }; },
    r => { r.changes.tests = row => { row.receipts.noLoop = row.receipts.backup; }; },
    r => { r.changes.tests = () => { r.review.enabled = false; }; },
    r => { r.changes.tests = () => { r.plan.original.staffRef = sha256('changed while reading'); }; },
    r => { r.changes.tests = () => { r.review.readPermission = assert.fail; }; },
  ]) {
    const r = reviewedFixture();
    change(r);
    await assert.rejects(r.activate(), { code: 'TELNYX_EVIDENCE_HELD' }, String(change));
    assert.deepEqual(r.f.counters.writes, []);
  }
});

test('temporary flows require the approved return to default, a current window and an immediate restore path', async () => {
  const r = reviewedFixture('temporary');
  r.changes.carrier = row => { row.returnAt = null; };
  await assert.rejects(r.activate());
  delete r.changes.carrier;
  assert.equal((await r.activate()).status, 'ActivationRecorded');
  const expired = reviewedFixture('temporary');
  expired.f.clock.value = expired.plan.returnAt;
  await assert.rejects(expired.activate());
  assert.equal(expired.counts.carrier, 0);
});

test('manual Stop closes admissions despite missing permission, then checks actual restoration without granting release', async () => {
  const r = reviewedFixture();
  assert.equal((await r.activate()).status, 'ActivationRecorded');
  const reads = structuredClone(r.counts);
  delete r.review.enabled;
  const pending = { status: 'Restoration pending', alertOperator: true, keepAlternative: true, numberReleaseAllowed: false };
  assert.deepEqual(await r.stop().holdAdmissions(), { status: 'AdmissionsHeld' });
  assert.deepEqual(await r.stop().observeRestoration(), pending);
  assert.deepEqual(r.counts, reads);
  r.review.enabled = true;
  for (const mutate of [
    row => { row.settings.closedRef = r.plan.numberRef; },
    row => { row.settings.ringSeconds++; },
    row => { row.stopRef = sha256('different stop'); },
    row => { row.proof[0].signature = 'a'.repeat(128); },
    () => { throw new Error('manual carrier unavailable'); },
  ]) {
    r.changes.carrier = mutate;
    assert.deepEqual(await r.stop().observeRestoration(), pending);
  }
  delete r.changes.carrier;
  r.changes.tests = row => { row.receipts.originalHandling.passed = false; };
  assert.deepEqual(await r.stop().observeRestoration(), pending);
  delete r.changes.tests;
  assert.deepEqual(await r.stop().observeRestoration(), { status: 'OriginalHandlingObserved', numberReleaseAllowed: false });
  assert.deepEqual(await r.stop().holdAdmissions(), { status: 'AdmissionsHeld' });
});

test('automatic cutoff requires independent original-line evidence even after connection permission expires', async () => {
  const r = reviewedFixture('cloud');
  const result = await r.activate();
  r.f.clock.value = Date.parse(result.expiresAt);
  assert.equal((await r.f.service({ automaticCutoff: { ...restore, originalRoute: r.f.activation.originalRoute } })
    .checkAutomaticCutoff()).status, 'AutomaticCutoffRestorationRequired');
  r.changes.carrier = row => { row.settings.fallbackRef = sha256('unapproved'); };
  assert.equal((await r.cutoff()).status, 'Restoration pending');
  delete r.changes.carrier;
  assert.deepEqual(await r.cutoff(), { status: 'OriginalHandlingObserved', numberReleaseAllowed: false });
});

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

function storedFixture(t, fromInactive = false) {
  const f = fixture('3000', false, fromInactive);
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
  if (!fromInactive) {
    insert(DEPLOYMENT_TABLE, f.deployment);
    insert(CONFIGURATION_VERSION_TABLE, f.version);
  }
  insert(CONFIGURATION_VERSION_TABLE, f.inactive);
  insert(EVENT_RECEIPT_TABLE, f.claim);
  const effects = [];
  const client = writable => createCatalystStore({
    datastore: () => ({ table(name) {
      assert.ok(writable);
      assert.ok(name === EVENT_RECEIPT_TABLE || name === CANONICAL_CALL_TABLE
        || (fromInactive && [CONFIGURATION_VERSION_TABLE, DEPLOYMENT_TABLE].includes(name)));
      return { async insertRow(data) {
        effects.push([CONFIGURATION_VERSION_TABLE, DEPLOYMENT_TABLE].includes(name) ? name : data.STATUS);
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
  const reader = Object.freeze({ unique, queryBounded });
  const writer = { unique: primary, insertUnique, conditionalUpdate };
  const approve = () => f.service({ approval: { ...f.pending, reader } }, writer).approve();
  const run = () => f.service({ activation: { ...f.activation, reader } }, writer).activate();
  return { f, client, approve, run, db, unique, effects, reader, writer, insert };
}

function stagingFixture(t) {
  const fixture = storedFixture(t, true);
  const { f, reader, writer } = fixture;
  const { binding, claim, inactive, pending, deployment, clock } = f;
  const review = { status: 'inactive_configuration_revalidated', configurationFingerprint: configurationSnapshotFingerprint(inactive),
    claimRowId: claim.ROWID, configurationRowId: inactive.ROWID, approved: false, active: false, providerVerified: false,
    deploymentAuthorized: false, manualTransitionPending: true };
  const numberRef = sha256(deployment.NUMBER_LOOKUP_HASH);
  const authority = { action: 'stage', authorizationRef: binding.authorizationRef, setupRef: f.crm.setupRef,
    approvalRef: sha256(eventKey({ eventChainSecret: f.config.authorizationEventSecret }, 'approve', pending.idempotencyKey)),
    reviewRef: sha256(canonicalJson(review)), reviewedAt: f.start - 1000, authorizedAt: f.start, expiresAt: f.start + 120000,
    manualTransition: 'pending', authorizationStatus: 'active', numberRef };
  const route = { forwarding: 'inactive', readiness: 'ready', originalRoute, accountRef: binding.accountRef,
    assistantRef: binding.assistantRef, noticeRef: binding.noticeRef, numberRef, monitoring: 'acknowledged' };
  const staging = { ...restore, reader, idempotencyKey: pending.idempotencyKey,
    numberLookupHash: deployment.NUMBER_LOOKUP_HASH,
    readAuthorization: async ref => signed('staging_authority', {
      ...ref, observedAt: clock.value, ...authority, crmStage: f.crm.crmStage }, operator),
    readRoute: async ref => signed('staging_route', { ...ref, observedAt: clock.value, ...route }, observer) };
  const stage = (...args) => f.service({ staging }, { unique: writer.unique, insertUnique: writer.insertUnique }).stage(...args);
  return { ...fixture, stage, staging, authority, route };
}

test('Catalyst query allowlists, physical receipt uniqueness and conditional writes work with separate reads', async t => {
  const { f, client, approve, run, db, unique, effects, stage } = stagingFixture(t);
  const { DEPLOYMENT_TABLE, EVENT_RECEIPT_TABLE, CONFIGURATION_VERSION_TABLE } = f.config.tables;
  const original = () => Promise.all([unique(EVENT_RECEIPT_TABLE, 'EVENT_KEY', f.claim.EVENT_KEY),
    unique(CONFIGURATION_VERSION_TABLE, 'CONFIGURATION_VERSION_ID', f.inactive.CONFIGURATION_VERSION_ID)]);
  const retained = await original();
  assert.equal(await unique(DEPLOYMENT_TABLE, 'DEPLOYMENT_ID', f.binding.deploymentId), null);
  assert.equal(await unique(CONFIGURATION_VERSION_TABLE, 'CONFIGURATION_VERSION_ID', f.binding.configurationVersionId), null);
  await assert.rejects(approve());
  await assert.rejects(run(), { code: 'TELNYX_EVIDENCE_HELD' });
  assert.deepEqual(effects, []);
  assert.deepEqual(await stage(), { status: 'ReadyForApproval' });
  assert.deepEqual(await stage(), { status: 'AlreadyReadyForApproval' });
  assert.deepEqual(await original(), retained);
  const staged = await unique(DEPLOYMENT_TABLE, 'DEPLOYMENT_ID', f.binding.deploymentId);
  const successor = await unique(CONFIGURATION_VERSION_TABLE, 'CONFIGURATION_VERSION_ID', f.binding.configurationVersionId);
  assert.equal(staged.TEST_STATUS, 'Ready for Approval');
  assert.equal(staged.GO_LIVE_APPROVAL_STATUS, 'Pending Internal Approval');
  assert.equal(staged.COUNT_VERSION, 0);
  assert.equal(staged.CALL_LIMIT, 25);
  for (const field of ['ACTUAL_START_AT', 'APPROVAL_EVENT_KEY', 'ACTIVATION_EVENT_KEY', 'EXPIRES_AT']) {
    assert.equal(Object.hasOwn(staged, field), false);
  }
  assert.equal(successor.CONFIGURATION_VERSION, f.inactive.CONFIGURATION_VERSION);
  assert.equal(successor.SOURCE_REVISION, f.config.sourceRevision);
  assert.equal(Object.hasOwn(successor, 'ACTIVATED_AT'), false);
  assert.deepEqual(JSON.parse(successor.CONFIGURATION_JSON).reportBaseline,
    { ...JSON.parse(f.inactive.CONFIGURATION_JSON).reportBaseline, configurationVersionId: successor.CONFIGURATION_VERSION_ID });
  // Separate manual CRM transitions, first to Test Authorized, then Setup and QA.
  await assert.rejects(approve());
  Object.assign(f.crm, { crmStage: 'Test Authorized', testStatus: 'Setup Pending' });
  await assert.rejects(approve());
  assert.deepEqual(effects, [CONFIGURATION_VERSION_TABLE, DEPLOYMENT_TABLE]);
  Object.assign(f.crm, { crmStage: 'Setup and QA', qa: 'passed' });
  await assert.rejects(stage());
  assert.deepEqual(await approve(), { status: 'ApprovalRecorded', approvedAt: new Date(f.start).toISOString() });
  assert.equal((await approve()).status, 'ApprovalAlreadyRecorded');
  const approved = await unique(DEPLOYMENT_TABLE, 'DEPLOYMENT_ID', f.binding.deploymentId);
  assert.equal(approved.TEST_STATUS, 'Scheduled');
  assert.equal(approved.GO_LIVE_APPROVAL_STATUS, 'Approved');
  for (const field of ['ACTIVATION_EVENT_KEY', 'ACTUAL_START_AT', 'APPROVED_START_AT', 'EXPIRES_AT']) {
    assert.equal(Object.hasOwn(approved, field), false);
  }
  const writes = ['Prepared', DEPLOYMENT_TABLE, EVENT_RECEIPT_TABLE];
  const beforeStart = [CONFIGURATION_VERSION_TABLE, DEPLOYMENT_TABLE, ...writes];
  assert.deepEqual(effects, beforeStart);
  await assert.rejects(run(), { code: 'TELNYX_EVIDENCE_HELD' });
  assert.deepEqual(effects, beforeStart);
  assert.equal(f.counters.calls, 0);
  assert.equal(f.counters.intents, 1);
  f.recordInternalApproval(await unique(EVENT_RECEIPT_TABLE, 'EVENT_KEY', approved.APPROVAL_EVENT_KEY));
  f.clock.value += 60000;
  const activated = await run();
  assert.equal(activated.status, 'ActivationRecorded');
  assert.equal(activated.actualStartAt, new Date(f.start + 60000).toISOString());
  assert.equal((await run()).status, 'ActivationAlreadyRecorded');
  await assert.rejects(approve(), { code: 'TELNYX_EVIDENCE_HELD' });
  assert.deepEqual(effects, [...beforeStart, ...writes]);
  const live = await unique(DEPLOYMENT_TABLE, 'DEPLOYMENT_ID', f.binding.deploymentId);
  const fact = deploymentFact(f.config, deploymentFromRow(live, successor, f.config), live);
  assert.equal(fact.CONFIGURATION_VERSION, successor.CONFIGURATION_VERSION_ID);
  assert.deepEqual(await original(), retained);
  assert.equal((await unique(EVENT_RECEIPT_TABLE, 'EVENT_KEY', f.binding.activationEventKey)).STATUS, 'Completed');
  const readStop = async ref => signed('operator_stop', { ...ref, observedAt: f.clock.value,
    action: 'stop_admissions' }, operator);
  const readRestoration = async ref => signed('restoration', { ...ref, observedAt: f.clock.value,
    originalRoute, forwarding: 'inactive' }, observer);
  const stop = f.service({ ...restore, readStop, readRestoration }, client(true));
  assert.equal((await stop.holdAdmissions()).status, 'AdmissionsHeld');
  assert.equal((await stop.holdAdmissions()).status, 'AdmissionsHeld');
  assert.equal((await stop.observeRestoration()).status, 'OriginalHandlingObserved');
  assert.deepEqual(effects, [...beforeStart, ...writes, 'Completed']);
  assert.deepEqual(await unique(CONFIGURATION_VERSION_TABLE, 'CONFIGURATION_VERSION_ID', f.binding.configurationVersionId), successor);
  db.prepare("UPDATE " + EVENT_RECEIPT_TABLE + " SET CALL_KEY = ? WHERE RECEIPT_KIND = ?")
    .run('unrelated', 'telnyx_operator_stop');
  await assert.rejects(stop.observeRestoration(), { code: 'TELNYX_EVIDENCE_HELD' });
});

test('staging rejects an unset internal agent revision before any read or write', t => {
  const { f, staging, writer, effects } = stagingFixture(t);
  const compose = sharedAgentVersion => createRuntimeService({
    config: Object.freeze({ ...f.config, sharedAgentVersion }), store: writer, now: () => f.clock.value,
    telnyxTerminal: { binding: f.binding, admissionKey: admission.publicKey, terminalKey: terminal.publicKey, staging },
  });
  for (const revision of [0, '1', 1.5, 100001]) {
    assert.throws(() => compose(revision), { code: 'TELNYX_EVIDENCE_HELD' });
  }
  assert.equal(typeof compose(1).stage, 'function');
  assert.deepEqual(effects, []);
});

test('staging requires the original signed review, separate staging intent and monitored inactive line', async t => {
  const { f, stage, staging, authority, route, effects } = stagingFixture(t);
  assert.throws(() => f.service({ staging, approval: f.pending }));
  assert.throws(() => f.service({ staging: { ...staging, idempotencyKey: '00000000-0000-4000-8000-000000000004' } }));
  assert.throws(() => f.service({ staging: { ...staging, reader: f.store } }));
  assert.throws(() => f.service({ staging: { ...staging, readRoute: staging.readAuthorization } }));
  assert.throws(() => f.service({ staging: { ...staging, observerKey: staging.operatorKey } }));
  assert.throws(() => f.service({ staging: { ...staging, originalRoute: sha256('changed') } }));
  await assert.rejects(stage({}));
  const other = sha256('other');
  for (const [target, changes] of [
    [authority, { action: 'approve', approvalRef: other, setupRef: other, reviewRef: other, authorizationRef: other,
      manualTransition: 'complete', authorizationStatus: 'revoked', reviewedAt: f.start - 999999,
      authorizedAt: f.start + 1, expiresAt: f.start, numberRef: other, challenge: other }],
    [route, { numberRef: other, originalRoute: other, assistantRef: other, accountRef: other, noticeRef: other,
      readiness: 'pending', monitoring: 'unmonitored', forwarding: 'AfterHoursOnly' }],
  ]) {
    for (const [field, value] of Object.entries(changes)) {
      const old = target[field];
      target[field] = value;
      await assert.rejects(stage(), { code: 'TELNYX_EVIDENCE_HELD' }, field);
      if (old === undefined) delete target[field];
      else target[field] = old;
    }
  }
  const read = staging.readAuthorization;
  staging.readAuthorization = async ref => signed('staging_authority', (await read(ref))[0].facts, observer);
  await assert.rejects(stage());
  assert.deepEqual(effects, []);
});

test('a withdrawn decision during independent readback or insufficient write time keeps both tables unchanged', async t => {
  const { stage, f, staging, authority, reader, effects } = stagingFixture(t);
  authority.expiresAt = f.start + 2 * f.config.platformTimeoutMs;
  await assert.rejects(stage());
  authority.expiresAt = f.start + 120000;
  staging.reader = Object.freeze({ unique: reader.unique, async queryBounded(...args) {
    const result = await reader.queryBounded(...args);
    if (args[0] === f.config.tables.CANONICAL_CALL_TABLE) authority.authorizationStatus = 'revoked';
    return result;
  } });
  await assert.rejects(stage());
  assert.equal(authority.authorizationStatus, 'revoked');
  assert.deepEqual(effects, []);
});

test('staging rejects a conflicting number owner, another provider or a replaced original setup', async t => {
  const { f, stage, db, effects, insert } = stagingFixture(t);
  const { DEPLOYMENT_TABLE, CONFIGURATION_VERSION_TABLE } = f.config.tables;
  const prior = f.inactive;
  const legacy = f.binding.deploymentId.replace('telnyx_dev_v1_', 'cfgdeploy_');
  const substitute = { ...prior, CONFIGURATION_VERSION_ID: 'prior_version', ROWID: '17', DEPLOYMENT_ID: legacy };
  insert(CONFIGURATION_VERSION_TABLE, substitute);
  await assert.rejects(stage());
  db.prepare('UPDATE ' + CONFIGURATION_VERSION_TABLE + ' SET DEPLOYMENT_ID = ? WHERE ROWID = 17').run('unrelated');
  insert(DEPLOYMENT_TABLE, { ...f.deployment, DEPLOYMENT_KEY: 'other_key', DEPLOYMENT_ID: 'unrelated',
    ACTIVE_CONFIGURATION_VERSION_ID: 'prior_version' });
  await assert.rejects(stage());
  db.prepare('UPDATE ' + DEPLOYMENT_TABLE + ' SET NUMBER_LOOKUP_HASH = ?').run('num_' + sha256('other number'));
  db.prepare('UPDATE ' + CONFIGURATION_VERSION_TABLE + ' SET ROWID = 15 WHERE ROWID = 5').run();
  await assert.rejects(stage());
  db.prepare('UPDATE ' + CONFIGURATION_VERSION_TABLE + ' SET ROWID = 5 WHERE ROWID = 15').run();
  assert.deepEqual(effects, []);
  assert.equal((await stage()).status, 'ReadyForApproval');
});

function foreignReference({ f, insert }, column, original) {
  insert(f.config.tables.DEPLOYMENT_TABLE, { ...f.deployment, ROWID: '41', DEPLOYMENT_ID: 'other_deployment',
    DEPLOYMENT_KEY: 'other_key', NUMBER_LOOKUP_HASH: 'num_' + sha256('other number'),
    ACTIVE_CONFIGURATION_VERSION_ID: 'other_version', APPROVED_CONFIGURATION_VERSION_ID: null,
    [column]: original ? f.inactive.CONFIGURATION_VERSION_ID : f.binding.configurationVersionId });
}

test('foreign active or approved references block staging before each write and during confirmation', async t => {
  for (const column of ['ACTIVE_CONFIGURATION_VERSION_ID', 'APPROVED_CONFIGURATION_VERSION_ID']) {
    for (const original of [true, false]) {
      for (const when of ['before', 'between', 'after', 'replay']) {
        const context = stagingFixture(t);
        const { f, stage, effects, writer } = context;
        const { DEPLOYMENT_TABLE, CONFIGURATION_VERSION_TABLE } = f.config.tables;
        const foreign = () => foreignReference(context, column, original);
        if (when === 'before' || when === 'replay') {
          if (when === 'replay') assert.equal((await stage()).status, 'ReadyForApproval');
          foreign();
        } else {
          const save = writer.insertUnique;
          writer.insertUnique = async (...args) => {
            const result = await save(...args);
            if (args[0] === (when === 'between' ? CONFIGURATION_VERSION_TABLE : DEPLOYMENT_TABLE)) foreign();
            return result;
          };
        }
        await assert.rejects(stage(), { code: 'TELNYX_EVIDENCE_HELD' }, [column, original, when].join('/'));
        assert.deepEqual(effects, [CONFIGURATION_VERSION_TABLE, DEPLOYMENT_TABLE].slice(0,
          when === 'before' ? 0 : when === 'between' ? 1 : 2));
      }
    }
  }
});

// Each trial starts with only the original inactive review, then earns the
// preceding decisions. CRM stores whole seconds even for a fractional approval.
async function transitionFixture(t, phase) {
  const context = stagingFixture(t);
  const { f, approve, stage, run, effects, unique } = context;
  assert.equal((await stage()).status, 'ReadyForApproval');
  Object.assign(f.crm, { crmStage: 'Setup and QA', testStatus: 'Setup Pending', qa: 'passed' });
  f.clock.value += 723;
  if (phase === 'activation') {
    assert.equal((await approve()).status, 'ApprovalRecorded');
    const { DEPLOYMENT_TABLE, EVENT_RECEIPT_TABLE } = f.config.tables;
    const row = await unique(DEPLOYMENT_TABLE, 'DEPLOYMENT_ID', f.binding.deploymentId);
    f.recordInternalApproval(await unique(EVENT_RECEIPT_TABLE, 'EVENT_KEY', row.APPROVAL_EVENT_KEY));
    assert.equal(row.GO_LIVE_APPROVED_AT, new Date(f.clock.value).toISOString());
    f.crm.approvedAt = new Date(f.start).toISOString();
    f.clock.value += 60000;
  }
  const prior = effects.length;
  return { ...context, record: phase === 'activation' ? run : approve, writes: () => effects.slice(prior) };
}

test('an unrelated deployment cannot claim either version before approval, activation or their read-only replay', async t => {
  for (const phase of ['approval', 'activation']) {
    for (const original of [true, false]) {
      for (const column of ['ACTIVE_CONFIGURATION_VERSION_ID', 'APPROVED_CONFIGURATION_VERSION_ID']) {
        const context = await transitionFixture(t, phase);
        const { record, writes, db, f } = context;
        const { DEPLOYMENT_TABLE } = f.config.tables;
        foreignReference(context, column, original);
        await assert.rejects(record(), { code: 'TELNYX_EVIDENCE_HELD' });
        assert.deepEqual(writes(), []);
        // Release the synthetic conflict and confirm normal ownership, then
        // introduce it again after completion to exercise replay.
        const update = db.prepare('UPDATE ' + DEPLOYMENT_TABLE + ' SET ' + column + ' = ? WHERE ROWID = 41');
        update.run('unrelated_version');
        assert.equal((await record()).status, phase === 'activation' ? 'ActivationRecorded' : 'ApprovalRecorded');
        update.run(original ? f.inactive.CONFIGURATION_VERSION_ID : f.binding.configurationVersionId);
        await assert.rejects(record(), { code: 'TELNYX_EVIDENCE_HELD' });
        assert.equal(writes().length, 3);
      }
    }
  }
});

test('approval and activation stop at every write boundary on conflicting pointers or a replaced successor', async t => {
  for (const phase of ['approval', 'activation']) {
    for (const boundary of [1, 2, 3]) {
      for (const conflict of ['foreign', 'replaced']) {
        const context = await transitionFixture(t, phase);
        const { record, writes, writer, db, f } = context;
        const { CONFIGURATION_VERSION_TABLE, DEPLOYMENT_TABLE, EVENT_RECEIPT_TABLE } = f.config.tables;
        for (const method of ['insertUnique', 'conditionalUpdate']) {
          const save = writer[method];
          writer[method] = async (...args) => {
            const row = await save(...args);
            if (writes().length === boundary) {
              if (conflict === 'foreign') foreignReference(context, 'APPROVED_CONFIGURATION_VERSION_ID', false);
              else db.prepare('UPDATE ' + CONFIGURATION_VERSION_TABLE + ' SET ROWID = 39 WHERE CONFIGURATION_VERSION_ID = ?')
                .run(f.binding.configurationVersionId);
            }
            return row;
          };
        }
        await assert.rejects(record(), { code: 'TELNYX_EVIDENCE_HELD' }, [phase, boundary, conflict].join('/'));
        assert.deepEqual(writes(), ['Prepared', DEPLOYMENT_TABLE, EVENT_RECEIPT_TABLE].slice(0, boundary));
      }
    }
  }
});

test('deployment reference checks reveal only row IDs and require the single intended active owner', async t => {
  const { stage, f, reader, staging, unique, effects } = stagingFixture(t);
  const { DEPLOYMENT_TABLE, CONFIGURATION_VERSION_TABLE } = f.config.tables;
  const id = f.binding.configurationVersionId;
  const column = 'ACTIVE_CONFIGURATION_VERSION_ID';
  const lookup = [DEPLOYMENT_TABLE, column, id, 'UPDATED_AT', 2];
  assert.equal((await stage()).status, 'ReadyForApproval');
  const { ROWID } = await unique(DEPLOYMENT_TABLE, 'DEPLOYMENT_ID', f.binding.deploymentId);
  assert.deepEqual(await reader.queryBounded(...lookup), [{ ROWID }]);
  await assert.rejects(unique(DEPLOYMENT_TABLE, column, id), { code: 'INVALID_DATASTORE_QUERY' });
  let reads = 0;
  const unexpected = { datastore() {}, zcql: () => ({ async executeZCQLQuery() {
    reads++;
    return [{ [DEPLOYMENT_TABLE]: { ROWID, CLIENT_ID: 'unrequested' } }];
  } }) };
  for (const changed of [{ environment: 'production' }, { mailMode: 'enabled' }]) {
    await assert.rejects(createCatalystStore(unexpected, { ...f.config, ...changed }).queryBounded(...lookup),
      { code: 'INVALID_DATASTORE_QUERY' });
  }
  assert.equal(reads, 0);
  await assert.rejects(createCatalystStore(unexpected, f.config).queryBounded(...lookup),
    { code: 'CATALYST_RESPONSE_INVALID' });
  assert.equal(reads, 1);
  for (const args of [[...lookup, { DEPLOYMENT_ID: f.binding.deploymentId }], [CONFIGURATION_VERSION_TABLE, ...lookup.slice(1)],
    [DEPLOYMENT_TABLE, column, id, 'UPDATED_AT', 1], [DEPLOYMENT_TABLE, column, id, 'UPDATED_AT', 3],
    [DEPLOYMENT_TABLE, column, id, 'CREATED_AT', 2], [DEPLOYMENT_TABLE, column, '', 'UPDATED_AT', 2]]) {
    await assert.rejects(reader.queryBounded(...args), { code: 'INVALID_DATASTORE_QUERY' });
  }
  for (const missing of [[], [{}], [{ ROWID: '99' }], [{ ROWID }, { ROWID }]]) {
    staging.reader = Object.freeze({ unique, async queryBounded(...args) {
      if (args[1] === column && args[2] === id) return missing;
      return reader.queryBounded(...args);
    } });
    await assert.rejects(stage());
  }
  assert.deepEqual(effects, [CONFIGURATION_VERSION_TABLE, DEPLOYMENT_TABLE]);
});

test('a concurrent staging contender never advances on the winner’s version or reissues the deployment', async t => {
  const { stage, effects, f, db } = stagingFixture(t);
  const { DEPLOYMENT_TABLE, CONFIGURATION_VERSION_TABLE, EVENT_RECEIPT_TABLE } = f.config.tables;
  const results = await Promise.allSettled([stage(), stage()]);
  assert.equal(results.filter(result => result.value?.status === 'ReadyForApproval').length, 1);
  assert.equal(effects.filter(name => name === DEPLOYMENT_TABLE).length, 1);
  for (const [table, count] of [[DEPLOYMENT_TABLE, 1], [CONFIGURATION_VERSION_TABLE, 2], [EVENT_RECEIPT_TABLE, 1]]) {
    assert.equal(db.prepare('SELECT COUNT(*) AS total FROM ' + table).get().total, count);
  }
  const attempts = effects.slice();
  assert.equal((await stage()).status, 'AlreadyReadyForApproval');
  assert.deepEqual(effects, attempts);
});

test('ambiguous or rejected version insertion, expiry or withdrawal holds the attempt without a deployment', async t => {
  for (const failure of ['uncertain', 'rejected', 'expired', 'withdrawn', 'advanced', 'reader drift']) {
    const { stage, f, writer, effects, authority, db, approve } = stagingFixture(t);
    const { CONFIGURATION_VERSION_TABLE } = f.config.tables;
    const insert = writer.insertUnique;
    writer.insertUnique = async (...args) => {
      const result = await insert(...args);
      if (failure === 'uncertain') throw new Error('response lost');
      if (failure === 'rejected') return { ...result, inserted: false };
      if (failure === 'expired') f.clock.value = authority.expiresAt;
      if (failure === 'withdrawn') authority.authorizationStatus = 'revoked';
      if (failure === 'advanced') f.crm.crmStage = 'Test Authorized';
      if (failure === 'reader drift') {
        db.prepare('UPDATE ' + CONFIGURATION_VERSION_TABLE + ' SET ROWID = 27 WHERE CONFIGURATION_VERSION_ID = ?')
          .run(f.binding.configurationVersionId);
      }
      return result;
    };
    await assert.rejects(stage(), { code: 'TELNYX_EVIDENCE_HELD' }, failure);
    // A new composition and valid observations cannot resume a partial pair.
    f.clock.value = f.start;
    f.crm.crmStage = 'Setup and Authorization';
    authority.authorizationStatus = 'active';
    writer.insertUnique = insert;
    await assert.rejects(stage());
    await assert.rejects(approve());
    assert.deepEqual(effects, [CONFIGURATION_VERSION_TABLE]);
  }
});

test('a lost deployment acknowledgment permits only readback of the identical pair before a CRM transition', async t => {
  const { stage, writer, f, db, effects } = stagingFixture(t);
  const { CONFIGURATION_VERSION_TABLE, DEPLOYMENT_TABLE } = f.config.tables;
  const insert = writer.insertUnique;
  writer.insertUnique = async (...args) => {
    const result = await insert(...args);
    if (args[0] === DEPLOYMENT_TABLE) throw new Error('acknowledgment lost');
    return result;
  };
  await assert.rejects(stage(), { code: 'TELNYX_EVIDENCE_HELD' });
  assert.equal((await stage()).status, 'AlreadyReadyForApproval');
  db.prepare('UPDATE ' + DEPLOYMENT_TABLE + ' SET APPROVED_START_AT = ?').run(new Date(f.start).toISOString());
  await assert.rejects(stage());
  assert.deepEqual(effects, [CONFIGURATION_VERSION_TABLE, DEPLOYMENT_TABLE]);
});

test('approval is a separate argument-free operation bound to the original Journey, version and reserved UUID', async () => {
  const isolated = fixture('3000', false);
  const service = isolated.service({ approval: isolated.pending });
  assert.deepEqual(Object.keys(service), ['approve']);
  await assert.rejects(service.approve({}), { code: 'TELNYX_EVIDENCE_HELD' });
  assert.throws(() => isolated.service({ approval: isolated.pending, activation: isolated.activation }));
  assert.throws(() => isolated.service({ approval: { ...isolated.pending, changeRoute: async () => {} } }));
  assert.deepEqual(isolated.counters.writes, []);
  for (const change of [
    f => { f.pending.idempotencyKey = '00000000-0000-4000-8000-000000000003'; },
    f => { f.pending.operatorKey = terminal.publicKey; },
    f => { f.pending.observerKey = operator.publicKey; },
    f => { f.pending.reader = f.store; },
    f => { f.binding.journeyId = 'journey_b'; },
    f => { f.deployment.DEPLOYMENT_KEY += 'x'; },
    f => { f.deployment.BINDING_ID = 'telnyx_' + sha256('another setup'); },
    f => { f.claim.PAYLOAD_FINGERPRINT = sha256('other signature'); },
    f => { f.claim.EVENT_KEY = 'cfgstage_' + sha256('another journey'); },
    f => { f.inactive.ROWID = '91'; }, f => { f.inactive.STATUS = 'Active'; },
    f => { f.version.CREATED_AT = new Date(f.start + 1).toISOString(); },
    f => { f.version.CONFIGURATION_JSON = f.version.CONFIGURATION_JSON.replace('synthetic_form2_A', 'another'); },
    f => { f.deployment.COUNT_VERSION++; },
    f => { f.deployment.APPROVED_START_AT = new Date(f.start).toISOString(); },
    f => { f.deployment.GO_LIVE_APPROVAL_STATUS = 'Revoked'; },
    f => { f.receipts.push({ ...f.claim, ROWID: '9', EVENT_KEY: f.binding.activationEventKey }); },
    f => { f.store.rows.get(f.config.tables.CANONICAL_CALL_TABLE).push({ DEPLOYMENT_ID: f.binding.deploymentId }); },
    f => { f.store.unique = async () => null; },
  ]) {
    const f = fixture('3000', false);
    change(f);
    await assert.rejects(async () => f.approve());
    assert.equal(f.counters.intents, 0);
    assert.deepEqual(f.counters.writes, []);
  }
});

function replaceObservation(read, kind, key, change) {
  return async ref => {
    const [{ facts }] = await read(ref);
    return signed(kind, { ...facts, ...change }, key);
  };
}

test('approval rejects valid signatures on inconsistent CRM, readiness, authorization or active forwarding', async () => {
  for (const [name, kind, signer, cases] of [
    ['readAuthorization', 'approval_authority', operator, [
      { action: 'activate' }, { observedAt: 0 }, { setupRef: sha256('other setup') },
      { authorizationRef: sha256('revoked') }, { approvalRef: sha256('another approval') },
      { crmBindingRef: sha256('another Deal') }, { crmStage: 'Test Authorized' }, { testStatus: 'Scheduled' },
      { qa: 'pending' }, { approvalStatus: 'Approved' }, { approvedAt: 1 }, { approvedDeploymentRef: 'other' },
      { approvedConfigurationRef: 'other' }, { testStartAt: 1 }, { testEndAt: 1 },
    ]],
    ['readRoute', 'approval_route', observer, [
      { readiness: 'pending' }, { forwarding: 'AfterHoursOnly' }, { accountRef: sha256('other account') },
      { noticeRef: sha256('other notice') }, { originalRoute: sha256('other line') },
      { numberRef: sha256('another number') }, { assistantRef: sha256('another agent') },
      { readbackRef: sha256('another version') }, { challenge: sha256('old') },
    ]],
  ]) {
    for (const change of cases) {
      const f = fixture('3000', false);
      f.pending[name] = replaceObservation(f.pending[name], kind, signer, change);
      await assert.rejects(f.approve(), { code: 'TELNYX_EVIDENCE_HELD' });
      assert.equal(f.counters.intents, 0);
      assert.deepEqual(f.counters.writes, []);
    }
  }
});

test('wrong signer, substituted operator intent or stale response cannot reserve an approval', async () => {
  for (const change of [
    f => { f.pending.readRoute = replaceObservation(f.pending.readRoute, 'approval_route', operator, {}); },
    f => { f.pending.readAuthorization = f.activation.readAuthorization; },
    f => { f.pending.readIntent = f.activation.readIntent; },
    f => { const sign = f.pending.readIntent; f.pending.readIntent = body => sign({ ...body, expected_deployment_version: 1 }); },
    f => { const sign = f.pending.readIntent; f.pending.readIntent = body => {
      f.clock.value += f.config.maxSignatureAgeMs + 1; return sign(body);
    }; },
  ]) {
    const f = fixture('3000', false);
    change(f);
    await assert.rejects(f.approve(), { code: 'TELNYX_EVIDENCE_HELD' });
    assert.deepEqual(f.counters.writes, []);
  }
});

test('concurrent approval has one winner and can only confirm its original completed receipt', async () => {
  const f = fixture('3000', false);
  const results = await Promise.allSettled([f.approve(), f.approve()]);
  assert.equal(results.filter(r => r.value?.status === 'ApprovalRecorded').length, 1);
  assert.equal(results.filter(r => r.reason?.code === 'TELNYX_EVIDENCE_HELD').length, 1);
  assert.equal(f.counters.writes.filter(stage => stage === 'scheduled').length, 1);
  assert.equal(f.counters.writes.filter(stage => stage === 'complete').length, 1);
  assert.equal(f.receipts.length, 2);
  const counters = structuredClone(f.counters);
  assert.equal((await f.approve()).status, 'ApprovalAlreadyRecorded');
  f.receipts[1].EVENT_DATA_JSON += ' ';
  await assert.rejects(f.approve(), { code: 'TELNYX_EVIDENCE_HELD' });
  await assert.rejects(f.activate(), { code: 'TELNYX_EVIDENCE_HELD' });
  assert.deepEqual(f.counters, counters);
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

test('CRM returns the approval second while the completed receipt keeps the exact decision time', async t => {
  const { f, approve, run, unique, effects } = storedFixture(t);
  const { DEPLOYMENT_TABLE, EVENT_RECEIPT_TABLE } = f.config.tables;
  f.clock.value += 987;
  const { approvedAt } = await approve();
  assert.equal(approvedAt, new Date(f.start + 987).toISOString());
  const scheduled = await unique(DEPLOYMENT_TABLE, 'DEPLOYMENT_ID', f.binding.deploymentId);
  f.recordInternalApproval(await unique(EVENT_RECEIPT_TABLE, 'EVENT_KEY', scheduled.APPROVAL_EVENT_KEY));
  f.clock.value += 60000;
  const prior = [...effects];
  for (const offset of [-1000, 1, 1000]) {
    f.crm.approvedAt = new Date(f.start + offset).toISOString();
    await assert.rejects(run(), { code: 'TELNYX_EVIDENCE_HELD' });
  }
  assert.deepEqual(effects, prior);
  assert.equal(f.counters.calls, 0);
  f.crm.approvedAt = new Date(f.start).toISOString();
  const { actualStartAt } = await run();
  assert.equal(actualStartAt, new Date(f.start + 60987).toISOString());
  assert.equal((await unique(DEPLOYMENT_TABLE, 'DEPLOYMENT_ID', f.binding.deploymentId)).GO_LIVE_APPROVED_AT, approvedAt);
});

test('activation requires fresh CRM evidence of the same completed approval and business version', async () => {
  for (const change of [
    { crmBindingRef: sha256('another Journey') }, { setupRef: sha256('another setup') },
    { crmStage: 'Test Live' }, { testStatus: 'Setup Pending' }, { qa: 'pending' },
    { approvalStatus: 'Pending Internal Approval' }, { approvedAt: '2026-08-20T12:01:01.000Z' },
    { approvedDeploymentRef: sha256('another deployment') }, { approvedConfigurationRef: sha256('another label') },
    { approvalReceiptRef: sha256('another receipt') }, { testPhoneRef: sha256('another line') },
    { testStartAt: 1 }, { testEndAt: 1 }, { observedAt: 0 },
  ]) {
    const f = fixture();
    Object.assign(f.crm, change);
    await assert.rejects(f.activate(), { code: 'TELNYX_EVIDENCE_HELD' });
    assert.deepEqual(f.counters, { writes: [], calls: 0, intents: 0 });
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
  const { f, client, approve, run, unique } = storedFixture(t);
  assert.equal((await approve()).status, 'ApprovalRecorded');
  const scheduled = await unique(f.config.tables.DEPLOYMENT_TABLE, 'DEPLOYMENT_ID', f.binding.deploymentId);
  f.recordInternalApproval(await unique(f.config.tables.EVENT_RECEIPT_TABLE, 'EVENT_KEY', scheduled.APPROVAL_EVENT_KEY));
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
  for (const [action, next, replay] of [['approve', 'scheduled', 'ApprovalAlreadyRecorded'],
    ['activate', 'live', 'ActivationAlreadyRecorded']]) {
    for (const stage of ['reserve', next, 'complete']) {
      const f = fixture('3000', action === 'activate');
      for (const name of ['insertUnique', 'conditionalUpdate']) {
        const write = f.store[name];
        f.store[name] = async (...args) => {
          const answer = await write(...args);
          if (f.counters.writes.at(-1) === stage) throw Error('lost acknowledgement');
          return answer;
        };
      }
      await assert.rejects(f[action](), { code: 'TELNYX_EVIDENCE_HELD' });
      const writes = [...f.counters.writes];
      assert.equal(writes.at(-1), stage);
      if (stage === 'complete') {
        assert.equal((await f[action]()).status, replay);
        f.binding.assistantRef = sha256('another assistant');
        await assert.rejects(f[action]());
      } else {
        await assert.rejects(f[action]());
        if (action === 'approve') await assert.rejects(f.activate());
        await assert.rejects(f.service({ automaticCutoff: restore }).checkAutomaticCutoff());
        assert.equal(f.receipts.at(-1).STATUS, 'Prepared');
      }
      assert.deepEqual(f.counters.writes, writes);
      assert.equal(f.counters.intents, 1);
    }
  }
});

test('a changed approval prestate or withdrawal at either write boundary leaves a held receipt', async () => {
  for (const stage of ['reserve', 'scheduled']) {
    for (const change of [
      f => { f.deployment.COUNT_VERSION++; },
      f => { f.deployment.APPROVED_START_AT = new Date(f.start).toISOString(); },
      f => { f.claim.ROWID = '11'; }, f => { f.inactive.CONFIGURATION_JSON = f.version.CONFIGURATION_JSON; },
      f => { f.receipts[1].EVENT_DATA_JSON += ' '; },
      f => { f.receipts.push({ DEPLOYMENT_ID: f.binding.deploymentId, RECEIPT_KIND: 'telnyx_operator_stop' }); },
      f => { f.binding.authorizationRef = sha256('withdrawn'); },
      f => { f.binding.noticeRef = sha256('another notice'); },
      f => { f.crmChanged = true; },
      f => { f.forwarding = true; },
    ]) {
      const f = fixture('3000', false);
      const { readAuthorization, readRoute } = f.pending;
      f.pending.readAuthorization = ref => f.crmChanged
        ? replaceObservation(readAuthorization, 'approval_authority', operator, { approvalStatus: 'Pending Internal Approval' })(ref)
        : readAuthorization(ref);
      f.pending.readRoute = ref => f.forwarding
        ? replaceObservation(readRoute, 'approval_route', observer, { forwarding: 'AfterHoursOnly' })(ref)
        : readRoute(ref);
      const name = stage === 'reserve' ? 'insertUnique' : 'conditionalUpdate';
      const write = f.store[name];
      f.store[name] = async (...args) => {
        const result = await write(...args);
        if (f.counters.writes.at(-1) === stage) change(f);
        return result;
      };
      await assert.rejects(f.approve(), { code: 'TELNYX_EVIDENCE_HELD' });
      await assert.rejects(f.activate(), { code: 'TELNYX_EVIDENCE_HELD' });
      assert.equal(f.counters.writes.at(-1), stage);
      assert.equal(f.receipts[1].STATUS, 'Prepared');
    }
  }
});

test('withdrawal or deployment drift between reservation and completion withholds authority', async () => {
  for (const stage of ['reserve', 'live']) {
    for (const change of [
      f => { f.deployment.COUNT_VERSION++; }, f => { f.version.STATUS = 'Inactive'; },
      f => { f.claim.ROWID = '22'; }, f => { f.inactive.SOURCE_REVISION = 'e'.repeat(40); },
      f => { f.receipt.EVENT_DATA_JSON += ' '; }, f => { f.clock.value += 400000; },
      f => { f.crm.approvedConfigurationRef = sha256(f.version.CONFIGURATION_VERSION_ID); },
      f => { f.crm.approvalReceiptRef = null; }, f => { f.crm.testStartAt = 1; },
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
