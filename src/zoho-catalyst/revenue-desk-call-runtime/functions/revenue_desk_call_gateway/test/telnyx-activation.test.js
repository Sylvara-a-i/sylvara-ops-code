'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { generateKeyPairSync, sign } = require('node:crypto');
const { createRuntimeService, deploymentFromRow } = require('../lib/runtime-service');
const { createReviewedLineService, originalRouteReference } = require('../lib/contractor-line-review');
const { reviewedLineReader } = require('../lib/contractor-line-attempt');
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

// Reproduce an already pinned plan independently of today's eligibility checks.
function retainedLineDigest(plan) {
  return sha256('contractor-after-hours/1\0' + canonicalJson({ ...plan, original: canonicalJson(plan.original) }));
}

// Isolated activation tests can start from an existing approval. The SQL
// lifecycle must always earn that approval from the retained original setup.
function fixture(timeout = '3000', scheduled = true, fromInactive = false, { prepareClaim, linePlan } = {}) {
  const { config, store, clock } = runtimeFixture({ environment: { PLATFORM_OPERATION_TIMEOUT_MS: timeout } });
  const { DEPLOYMENT_TABLE: deployments, CONFIGURATION_VERSION_TABLE: versions,
    EVENT_RECEIPT_TABLE: receipts } = config.tables;
  const rows = table => store.rows.get(table);
  const deployment = rows(deployments)[0];
  const originalRoute = linePlan ? retainedLineDigest({ ...linePlan,
    clientRef: sha256(deployment.CLIENT_ID), numberRef: sha256(deployment.NUMBER_LOOKUP_HASH) }) : restore.originalRoute;
  const version = rows(versions)[0];
  store.authorizationRows = [];
  const operatorIdHash = 'operator_' + 'e'.repeat(64);
  const operatorVerificationSecret = 'synthetic-controller-only-'.repeat(2);
  const control = { ...config, operatorIdHash, eventChainSecret: config.authorizationEventSecret };
  const start = Date.parse('2026-08-20T12:02:00.000Z');
  const reviewedAt = new Date(start - 60_000).toISOString();
  clock.value = start;
  if (fromInactive) {
    // The native conversion reader requires full CRM identities. The Deal
    // stores the Form 2 reference, never the successor's physical row ID.
    const cfg = JSON.parse(version.CONFIGURATION_JSON);
    cfg.crmDealId = '1900000010';
    version.CONFIGURATION_VERSION = cfg.configurationVersion = 'form2cfgv1:1:' + 'b'.repeat(40);
    version.CONFIGURATION_JSON = JSON.stringify(cfg);
  }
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
  prepareClaim?.({ config, command, claim, clock });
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

function reviewedFixture(method = 'manual', scheduled = true, original = {}) {
  const plan = {
    method, returnAt: method === 'temporary' ? Date.parse('2026-08-20T13:00:00Z') : null,
    ownerRef: sha256('owner'), observerRef: keyRef(observer.publicKey), testerRef: sha256('tester'),
    applicationRef: sha256('confirmed application'), mainRef: sha256('main'), advertisingRefs: [sha256('advertising')],
    alternative: [sha256('backup branch'), sha256('direct pickup')],
    original: { timeZone: 'America/Chicago', ringSeconds: 24, scheduleRef: sha256('office hours'),
      exceptionsRef: sha256('holidays'), staffRef: sha256('staff'), closedRef: sha256('closed'),
      menuRef: sha256('menu'), voicemailRef: sha256('voicemail'), onCallRef: sha256('on call'),
      recordingRef: sha256('off'), fallbackRef: sha256('fallback'), ...original },
  };
  const f = fixture('3000', scheduled, false, { linePlan: plan });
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
  const activationService = () => compose({ activation: { ...f.activation, readRoute: observe } });
  return { f, plan, review, counts, changes, activationService,
    approve: () => compose({ approval: { ...f.pending, readRoute: observe } }).approve(),
    activate: () => activationService().activate(),
    stop: () => compose({ ...restoration, readStop: async ref => signed('operator_stop',
      { ...ref, observedAt: now(), action: 'stop_admissions' }, operator) }),
    cutoff: () => compose({ cutoffHandling: restoration }).observeCutoffHandling() };
}

// A signed observation can be current when read but expire while the
// gateway independently verifies the durable deployment and its receipts.
function duringLineSnapshot(r, observation, change) {
  const unique = r.f.store.unique.bind(r.f.store);
  let changed = false;
  r.f.store.unique = async (...args) => {
    const row = await unique(...args);
    if (!changed && r.counts.carrier === observation) {
      changed = true;
      change();
    }
    return row;
  };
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

test('original destinations cannot point back to a published line or the assigned number', () => {
  const { plan } = reviewedFixture();
  for (const name of ['staffRef', 'closedRef', 'onCallRef', 'fallbackRef']) {
    for (const endpoint of [plan.mainRef, ...plan.advertisingRefs, plan.numberRef]) {
      const original = { ...plan.original, [name]: endpoint };
      assert.throws(() => originalRouteReference({ ...plan, original }), /REVIEW_REQUIRED/);
    }
  }
  const original = { ...plan.original, menuRef: plan.mainRef, recordingRef: plan.numberRef };
  const valid = { ...plan, original };
  assert.equal(originalRouteReference(valid), retainedLineDigest(valid));
});

test('a previously approved loop leaves emergency Stop available and restoration unconfirmed', async () => {
  const r = reviewedFixture('manual', true, { closedRef: sha256('main') });
  await assert.rejects(r.activate(), { code: 'TELNYX_EVIDENCE_HELD' });
  assert.deepEqual(r.f.counters.writes, []);
  // Simulate a pilot already activated under the retained approval.
  assert.equal((await r.f.activate()).status, 'ActivationRecorded');
  assert.equal((await r.stop().holdAdmissions()).status, 'AdmissionsHeld');
  r.f.clock.value++;
  assert.deepEqual(await r.stop().observeRestoration(), { status: 'Restoration pending',
    alertOperator: true, keepAlternative: true, numberReleaseAllowed: false });
  assert.equal((await r.stop().holdAdmissions()).status, 'AdmissionsHeld');
});

test('a call from an original handling destination cannot prove independent activation', async () => {
  for (const name of ['staffRef', 'closedRef', 'onCallRef', 'fallbackRef']) {
    const r = reviewedFixture();
    r.changes.tests = row => { row.independentLineRef = r.plan.original[name]; };
    await assert.rejects(r.activate(), { code: 'TELNYX_EVIDENCE_HELD' });
    assert.deepEqual(r.f.counters.writes, []);
  }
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

test('reviewed activation checks the temporary return time before each write', async () => {
  for (const observation of [2, 3, 4]) {
    const r = reviewedFixture('temporary');
    r.f.clock.value = r.plan.returnAt - 200 * observation - 1;
    duringLineSnapshot(r, observation, () => { r.f.clock.value = r.plan.returnAt; });
    await assert.rejects(r.activate(), { code: 'TELNYX_EVIDENCE_HELD' });
    assert.equal(r.f.clock.value, r.plan.returnAt);
    assert.deepEqual(r.f.counters.writes, ['reserve', 'live'].slice(0, observation - 2));
  }
});

test('reviewed activation cannot complete after permission expiry, withdrawal or retained route drift', async () => {
  for (const change of [
    r => { r.f.clock.value++; },
    r => { r.review.enabled = false; },
    r => { r.plan.original.exceptionsRef = sha256('changed'); },
  ]) {
    const r = reviewedFixture();
    r.changes.permission = row => { row.validUntil = r.f.start + 801; };
    duringLineSnapshot(r, 4, () => change(r));
    await assert.rejects(r.activate(), { code: 'TELNYX_EVIDENCE_HELD' });
    assert.deepEqual(r.f.counters.writes, ['reserve', 'live']);
  }
});

test('reviewed activation pins the first applied revision and time separately for every invocation', async () => {
  for (const field of ['revisionRef', 'appliedAt']) {
    const r = reviewedFixture();
    const service = r.activationService();
    const replaced = row => { if (r.counts.carrier > 1) row.revisionRef = sha256('reapplied'); };
    if (field === 'revisionRef') r.changes.carrier = r.changes.tests = replaced;
    else r.changes.carrier = row => { if (r.counts.carrier > 1) row.appliedAt = r.f.start + 1; };
    await assert.rejects(service.activate(), { code: 'TELNYX_EVIDENCE_HELD' });
    assert.deepEqual(r.f.counters.writes, []);
    const result = await service.activate();
    assert.equal(result.status, 'ActivationRecorded');
    assert.ok(Date.parse(result.actualStartAt) > r.f.start);
  }
});

test('reviewed activation checks final readback and preserves historical replay after completion', async () => {
  const r = reviewedFixture();
  const service = r.activationService();
  const update = r.f.store.conditionalUpdate.bind(r.f.store);
  r.f.store.conditionalUpdate = async (...args) => {
    const row = await update(...args);
    if (r.f.counters.writes.includes('complete')) r.review.enabled = false;
    return row;
  };
  await assert.rejects(service.activate(), { code: 'TELNYX_EVIDENCE_HELD' });
  const reads = r.counts.carrier;
  assert.equal((await service.activate()).status, 'ActivationAlreadyRecorded');
  assert.equal(r.counts.carrier, reads);
  assert.deepEqual(r.f.counters.writes, ['reserve', 'live', 'complete']);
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
  r.f.clock.value++;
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
  r.f.clock.value++;
  r.changes.carrier = row => { row.settings.fallbackRef = sha256('unapproved'); };
  assert.equal((await r.cutoff()).status, 'Restoration pending');
  delete r.changes.carrier;
  assert.deepEqual(await r.cutoff(), { status: 'OriginalHandlingObserved', numberReleaseAllowed: false });
});

for (const manual of [true, false]) {
  test('reviewed restoration rechecks the same line after ' + (manual ? 'Stop' : 'cutoff'), async () => {
    for (const drift of ['forwarding', 'revision', 'application time', 'withdrawal', 'counter version']) {
      const r = reviewedFixture();
      const result = await r.activate();
      const stop = r.stop();
      if (manual) await stop.holdAdmissions();
      else {
        r.f.clock.value = Date.parse(result.expiresAt);
        await r.f.service({ automaticCutoff: { ...restore, originalRoute: r.f.activation.originalRoute } })
          .checkAutomaticCutoff();
      }
      const observe = () => manual ? stop.observeRestoration() : r.cutoff();
      const appliedAt = ++r.f.clock.value;
      const writes = [...r.f.counters.writes];
      const challenges = new Set();
      let changed = false;
      duringLineSnapshot(r, r.counts.carrier + 1, () => { changed = true; r.f.clock.value++; });
      const revision = row => {
        if (changed && drift === 'revision') row.revisionRef = sha256('reapplied route');
      };
      r.changes.tests = revision;
      r.changes.carrier = row => {
        challenges.add(row.challenge);
        revision(row);
        if (changed && drift === 'counter version') r.f.deployment.COUNT_VERSION++;
        if (!changed || drift !== 'application time') row.appliedAt = appliedAt;
        if (changed && drift === 'forwarding') {
          row.settings.closedRef = r.plan.numberRef;
          row.proof = signed('restoration', { ...row.proof[0].facts, forwarding: 'AfterHoursOnly' }, observer);
        }
      };
      r.changes.permission = row => {
        if (changed && drift === 'withdrawal') row.validUntil = r.f.clock.value;
      };
      assert.deepEqual(await observe(), { status: 'Restoration pending', alertOperator: true,
        keepAlternative: true, numberReleaseAllowed: false }, drift);
      assert.equal(changed, true);
      if (manual) assert.equal((await stop.holdAdmissions()).status, 'AdmissionsHeld');
      changed = false;
      challenges.clear();
      const { permission, tests } = r.counts;
      assert.deepEqual(await observe(), { status: 'OriginalHandlingObserved', numberReleaseAllowed: false });
      assert.equal(challenges.size, 2);
      assert.equal(r.counts.permission - permission, 4);
      assert.equal(r.counts.tests - tests, 2);
      assert.deepEqual(r.f.counters.writes, writes);
    }
  });

  test('reviewed restoration holds on expiry during the final snapshot after ' + (manual ? 'Stop' : 'cutoff'), async () => {
    const r = reviewedFixture();
    const result = await r.activate();
    const stop = r.stop();
    if (manual) await stop.holdAdmissions();
    else {
      r.f.clock.value = Date.parse(result.expiresAt);
      await r.f.service({ automaticCutoff: { ...restore, originalRoute: r.f.activation.originalRoute } })
        .checkAutomaticCutoff();
    }
    r.f.clock.value++;
    const deadline = r.f.clock.value + 1;
    r.changes.permission = row => { row.validUntil = deadline; };
    duringLineSnapshot(r, r.counts.carrier + 2, () => { r.f.clock.value = deadline; });
    const observe = () => manual ? stop.observeRestoration() : r.cutoff();
    assert.deepEqual(await observe(), { status: 'Restoration pending', alertOperator: true,
      keepAlternative: true, numberReleaseAllowed: false });
    assert.equal(r.f.clock.value, deadline);
    if (manual) assert.equal((await stop.holdAdmissions()).status, 'AdmissionsHeld');
    delete r.changes.permission;
    assert.deepEqual(await observe(), { status: 'OriginalHandlingObserved', numberReleaseAllowed: false });
  });

  test('a fresh observation cannot reuse tests from before or at ' + (manual ? 'Stop' : 'cutoff'), async () => {
    const r = reviewedFixture();
    const result = await r.activate();
    if (manual) await r.stop().holdAdmissions();
    else {
      r.f.clock.value = Date.parse(result.expiresAt);
      await r.f.service({ automaticCutoff: { ...restore, originalRoute: r.f.activation.originalRoute } })
        .checkAutomaticCutoff();
    }
    const boundary = r.f.clock.value;
    r.f.clock.value += 1000;
    // The line can already have reverted before the gateway learns of Stop.
    // Only the independent tests need to be later than that Stop.
    r.changes.carrier = row => { row.appliedAt = boundary - 2000; };
    const observe = () => manual ? r.stop().observeRestoration() : r.cutoff();
    for (const name of ['staffRef', 'closedRef', 'onCallRef', 'fallbackRef']) {
      r.changes.tests = row => { row.independentLineRef = r.plan.original[name]; };
      assert.deepEqual(await observe(), { status: 'Restoration pending', alertOperator: true,
        keepAlternative: true, numberReleaseAllowed: false });
    }
    for (const name of ['originalHandling', 'noLoop']) {
      for (const testedAt of [boundary - 1, boundary]) {
        r.changes.tests = row => { row.receipts[name].testedAt = testedAt; };
        assert.deepEqual(await observe(), { status: 'Restoration pending', alertOperator: true,
          keepAlternative: true, numberReleaseAllowed: false });
      }
    }
    r.changes.tests = row => {
      for (const receipt of Object.values(row.receipts)) receipt.testedAt = boundary + 1;
    };
    assert.deepEqual(await observe(), { status: 'OriginalHandlingObserved', numberReleaseAllowed: false });
  });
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

function storedFixture(t, fromInactive = false, prepareClaim) {
  const f = fixture('3000', false, fromInactive, { prepareClaim });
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

function stagingFixture(t, prepareClaim) {
  const fixture = storedFixture(t, true, prepareClaim);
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

// The prior ticket signs the original Form 1 receipt and six-field native
// relationship. Its write window has already closed by recipient preparation.
function archivedOrigin({ config, command, claim, clock }) {
  const { claimMessage } = require('../../../../revenue-leak-test-setup-form/tools/private-telnyx-claim');
  const { telnyxClaimIdentity } = require('../../../../revenue-leak-test-setup-form/tools/private-telnyx-inactive');
  const { fingerprintSnapshot } = require('../../../../revenue-leak-test-setup-form/functions/revenue_leak_test_setup_form/lib/snapshot');
  const { deterministicIdempotencyKey } = require('../../revenue_desk_route_control/lib/journey-core-service');
  const { assistedForm1Digest } = require('../../../../revenue-leak-test-setup-form/tools/private-voice-evidence');
  const { createTelnyxReportOriginReader } = require('../../../../revenue-leak-test-setup-form/tools/private-telnyx-report-origin');
  const { observedConversion } = require('../../../../revenue-desk-analytics/functions/analytics_sync/test/helpers/report-recipient-fixture');
  const now = () => clock.value;
  const { dealId, journeyId } = command;
  const native = { originalLeadId: '1900000040', journeyId, dealId, accountId: '1900000020', contactId: '1900000030',
    convertedAt: '2026-01-01T00:00:00.000Z' };
  const conversion = observedConversion(native, now);
  const stamp = n => new Date(Date.parse(native.convertedAt) + n * 60000).toISOString();
  const organizationHash = sha256('organization');
  const row = { ROWID: '71', CRM_LEAD_ID: native.originalLeadId, INTAKE_SUBMISSION_ID: journeyId,
    CRM_ORGANIZATION_HASH: organizationHash, CRM_MODULE: 'Leads', EXPECTED_STAGE: 'form1',
    FORM_IDENTITY_HASH: sha256('form1'), SOURCE_ENVIRONMENT: 'development', SOURCE_REVISION: 'a'.repeat(40),
    CONFIGURATION_REVISION: 'a'.repeat(40), STATUS: 'consumed', LAST_OUTCOME: 'submitted',
    CREATED_AT: stamp(-6), ISSUED_AT: stamp(-6), EXPIRES_AT: stamp(4), LAST_PREFILLED_AT: stamp(-5),
    PREFILL_HANDLE_CONSUMED_AT: stamp(-5), SUBMISSION_STARTED_AT: stamp(-3), CONSUMED_AT: stamp(-2),
    UPDATED_AT: stamp(-2), REVOKED_AT: null, SUBMISSION_FINGERPRINT: sha256('submitted'),
    SUBMISSION_CLAIM_ID: '10000000-0000-4000-8000-000000000002', CRM_RECORD_VERSION: stamp(-4),
    PREFILL_COUNT: 1, MAX_PREFILLS: 1, SESSION_VERSION: 5 };
  const configurationVersionId = claim.CONFIGURATION_VERSION_ID;
  const setup = { environment: 'development', sourceRevision: claim.SOURCE_REVISION, crmOrganizationSha256: organizationHash,
    eventChainSecret: config.authorizationEventSecret, form2WorkflowHmacMaterial: 'synthetic-form2-reader-'.repeat(2),
    form1DestinationSha256: row.FORM_IDENTITY_HASH, platformTimeoutMs: config.platformTimeoutMs, tables: config.tables };
  const original = { dealId, journeyId, configurationVersionId,
    idempotencyKey: deterministicIdempotencyKey('approve', dealId, journeyId, configurationVersionId) };
  const ids = telnyxClaimIdentity(setup, original);
  assert.equal(ids.claimKey, claim.EVENT_KEY);
  const pinned = { ...original, leadId: native.originalLeadId, accountId: native.accountId, contactId: native.contactId,
    convertedAt: native.convertedAt, organizationHash, projectHash: sha256(config.projectId), environment: 'development',
    sourceRevision: ids.evidenceRevision, form1ReceiptDigest: assistedForm1Digest(row, setup.form2WorkflowHmacMaterial),
    reader: { principalHash: sha256('reader') }, writer: { principalHash: sha256('writer') },
    reviewerPrincipalHash: sha256('reviewer'), auditorPrincipalHash: sha256('auditor'), verifierKeyHash: sha256('verifier') };
  const owner = generateKeyPairSync('ed25519');
  const storage = { readerHash: sha256('claim-reader'), writerHash: sha256('claim-writer'),
    inventoryHash: sha256('claim-inventory'), keyHash: keyRef(owner.publicKey) };
  const action = 'telnyx-inactive-claim-v1';
  const scope = fingerprintSnapshot({ action, table: config.tables.EVENT_RECEIPT_TABLE, storage, ids, pinned,
    sourceRevision: setup.sourceRevision }, setup.eventChainSecret);
  const issuedAt = Date.parse(claim.RECEIVED_AT);
  const ticket = { action, scope, ...JSON.parse(claim.EVENT_DATA_JSON), issuedAt, expiresAt: issuedAt + 30000 };
  const signature = sign(null, claimMessage(ticket), owner.privateKey);
  claim.PAYLOAD_FINGERPRINT = sha256(signature);
  const archive = { ticket, signature: signature.toString('hex'), rowId: claim.ROWID };
  const otherTicket = { ...ticket, attempt: '00000000-0000-4000-8000-000000000003' };
  const otherArchive = { ticket: otherTicket, rowId: claim.ROWID,
    signature: sign(null, claimMessage(otherTicket), owner.privateKey).toString('hex') };
  const forbidden = () => assert.fail('No historical writer, new grant or inventory query');
  const host = { checkRuntime: () => 15000, app: { config: Object.freeze({ projectId: config.projectId, environment: 'Development' }),
    credential: { strictScope: true, getCurrentUser: () => 'user', getCurrentUserType: () => 'user' },
    datastore: forbidden, zcql: forbidden } };
  const access = { storage, ownerKey: owner.publicKey, readAccess: forbidden };
  const options = { config: setup, command: original, pinned, now, conversionReader: conversion.reader,
    queryAssistedForm1: async () => [structuredClone(row)] };
  const create = (retained = archive) => createTelnyxReportOriginReader(options, host, access, retained);
  return { native, conversion, row, create, options, archive, otherArchive, originReader: create() };
}

async function reportRecipient(t) {
  const { createTelnyxReportSetupReader } = require('../../revenue_desk_route_control/lib/report-setup-reader');
  const { qualifyReportRecipient } = require('../../../../revenue-desk-analytics/functions/analytics_sync/lib/report-recipient-preflight');
  const { requestEvidence } = require('../../../../revenue-desk-analytics/functions/analytics_sync/test/helpers/report-recipient-fixture');
  let origin;
  const fixture = stagingFixture(t, data => { origin = archivedOrigin(data); });
  const { f, reader, client, unique, stage, approve } = fixture;
  const { binding, crm, pending, clock, config, inactive } = f;
  const now = () => clock.value;
  const expiresAt = now() + 8 * 86400000;
  const actor = { kind: 'internal_controller', identity: pending.operatorIdHash };
  const dealId = JSON.parse(inactive.CONFIGURATION_JSON).crmDealId;
  const { native, conversion, row: lineage, originReader } = origin;
  const records = { deal: { id: dealId, Account_Name: { id: native.accountId }, Contact_Name: { id: native.contactId },
    Intake_Submission_ID: binding.journeyId, Deployment_Record_ID: binding.deploymentId,
    Configuration_Version: inactive.CONFIGURATION_VERSION, Test_Status: 'Scheduled' },
    contact: { id: native.contactId, Account_Name: { id: native.accountId }, Email: 'owner@example.invalid', Email_Opt_Out: false } };
  const request = requestEvidence(native, records.contact.Email);
  const originalConsentDigest = qualifyReportRecipient({ request, contact: records.contact, native, now: now() }).consentEvidenceDigest;
  const authority = { authorizationStatus: 'active', authorizationRef: binding.authorizationRef,
    originalConsentDigest,
    expiresAt: now() + 60000, latestStartAt: now() + 3600000, reportWindowMs: 7200000, recipientExpiresAt: expiresAt,
    approvalRef: sha256(eventKey({ eventChainSecret: config.authorizationEventSecret }, 'approve', pending.idempotencyKey)) };
  const route = { originalRoute, forwarding: 'inactive', readiness: 'ready', accountRef: binding.accountRef,
    assistantRef: binding.assistantRef, noticeRef: binding.noticeRef, numberRef: sha256(f.deployment.NUMBER_LOOKUP_HASH) };
  const recipient = { ...restore, operatorIdHash: actor.identity, reader,
    readAuthorization: async ref => signed('recipient_authority', { ...ref, observedAt: now(), action: 'read_recipient_setup',
      approvalReceiptRef: null, testPhoneRef: null, ...crm, ...authority }, operator),
    readRoute: async ref => signed('recipient_route', { ...ref, observedAt: now(), ...route }, observer) };
  const access = { config: Object.freeze({ ...config, operatorIdHash: actor.identity }), now, expiresAt,
    store: Object.freeze({ unique: client(false).unique }), crm: {
      async getReportRecords(id) { assert.equal(id, dealId); return structuredClone(records); },
      async getReportRequestEvidence(id) { assert.equal(id, native.originalLeadId); return structuredClone(request); },
    },
    originReader, qualifyRecipient: qualifyReportRecipient,
    telnyxTerminal: { binding, admissionKey: admission.publicKey, terminalKey: terminal.publicKey, recipient } };
  const build = (changes = {}) => createTelnyxReportSetupReader({ ...access, ...changes });
  const read = (changes = {}) => build()({ dealId, actor, ...changes });
  const schedule = async () => {
    await stage();
    Object.assign(crm, { crmStage: 'Setup and QA', testStatus: 'Setup Pending', qa: 'passed' });
    await approve();
    const scheduled = await unique(config.tables.DEPLOYMENT_TABLE, 'DEPLOYMENT_ID', binding.deploymentId);
    return unique(config.tables.EVENT_RECEIPT_TABLE, 'EVENT_KEY', scheduled.APPROVAL_EVENT_KEY);
  };
  return { ...fixture, actor, access, authority, request, records, conversion, lineage, origin, build, recipient,
    read, schedule, dealId, native, expiresAt, route };
}

test('report recipient uses the exact Telnyx approval and current native consent without activating the route', async t => {
  const { f, actor, read, schedule, dealId, native, records, expiresAt, effects, run, db, origin, authority } = await reportRecipient(t);
  await assert.rejects(read());
  const receipt = await schedule();
  const before = [...effects];
  await assert.rejects(read());
  f.recordInternalApproval(receipt);
  const selected = await read();
  assert.deepEqual(selected.identity, { clientId: f.binding.clientId, deploymentId: f.binding.deploymentId, dealId,
    accountId: native.accountId, contactId: native.contactId, configurationVersion: f.inactive.CONFIGURATION_VERSION,
    configurationVersionId: f.binding.configurationVersionId, originalLeadId: native.originalLeadId,
    intakeSubmissionId: native.journeyId, approvalReceiptRef: f.crm.approvalReceiptRef, claimRef: origin.originReader.claimRef,
    latestStartAt: authority.latestStartAt, reportWindowMs: authority.reportWindowMs, recipientExpiresAt: expiresAt,
    originalConsentDigest: authority.originalConsentDigest });
  assert.equal(selected.authorizedActor, actor.identity);
  assert.equal(selected.configurationSourceDigest, sha256(f.version.CONFIGURATION_JSON));
  assert.equal(selected.recipientEmail, records.contact.Email);
  assert.notEqual(selected.recipientEmail, JSON.parse(f.version.CONFIGURATION_JSON).notificationRecipient.email);
  assert.equal(selected.crmEmailOptOut, false);
  assert.equal(selected.suppression.status, 'provider_enforcement_pending');
  assert.equal(selected.suppression.expiresAt, expiresAt);
  assert.deepEqual(await read(), selected);
  assert.deepEqual(effects, before);
  assert.equal(f.counters.intents, 1);
  assert.equal(f.counters.calls, 0);
  assert.equal(db.prepare('SELECT TEST_STATUS FROM ' + f.config.tables.DEPLOYMENT_TABLE).get().TEST_STATUS, 'Scheduled');
  f.clock.value += 60000;
  await run();
  const started = [...effects];
  await assert.rejects(read());
  assert.deepEqual(effects, started);
});

test('the existing recipient writer can match a private selection only under the same approval', async t => {
  const { createReportRecipientWriter } = require('../../../../revenue-desk-analytics/functions/analytics_sync/lib/report-recipient-writer');
  const { f, actor, read, build, schedule, dealId, expiresAt, effects } = await reportRecipient(t);
  f.recordInternalApproval(await schedule());
  const before = [...effects];
  const proof = await read();
  const { identity, suppression, recipientEmail: address, nativeRelationshipEvidenceSha256: native,
    configurationSourceDigest: configuration } = proof;
  const authorityDigest = sha256('recipient authority');
  const systemActor = { kind: 'terminal_worker', identity: 'operator_' + sha256('worker') };
  const verificationDigest = sha256(canonicalJson({ identity, address, native, configuration,
    suppression: suppression.evidenceDigest, actor, selectedAt: f.start, systemActor, authorityDigest }));
  const state = { kind: 'report_delivery_attestation_v1', phase: 'approved', identity, authorityDigest,
    configurationSourceDigest: configuration, nativeRelationshipEvidenceSha256: native, actors: [actor, systemActor],
    selectedAt: f.start, verifiedAt: f.start, expiresAt, recipient: { contactId: identity.contactId, explicitlySelected: true, verified: true,
      eligible: true, suppressed: null, suppressionStatus: suppression.status, consentEvidenceDigest: suppression.consentEvidenceDigest,
      preflightEvidenceDigest: suppression.evidenceDigest, verificationDigest, nativeRelationshipEvidenceSha256: native,
      address, verifiedAt: f.start, expiresAt } };
  const verify = createReportRecipientWriter({ readSetup: build(), authorityDigest, systemActor, expiresAt,
    now: () => f.clock.value, store: {
      async get(key) {
        assert.equal(key, sha256('report-delivery-attestation-v1\0' + dealId + '\0' + identity.deploymentId));
        return { key, state: structuredClone(state) };
      },
      insert: () => assert.fail('No attestation insert in a readback'),
    } });
  const command = { profile: 'report_delivery_v1', action: 'attest_recipient', dealId, recipientEmail: address, confirmed: true };
  assert.deepEqual(await verify(command, { actor }), { status: 'recipient_attested', replayed: true });
  await assert.rejects(verify({ ...command, recipientEmail: 'other@example.invalid' }, { actor }));
  for (const field of ['consentEvidenceDigest', 'preflightEvidenceDigest']) {
    const current = state.recipient[field];
    state.recipient[field] = sha256('earlier evidence');
    await assert.rejects(verify(command, { actor }), { code: 'REPORT_RECIPIENT_ATTESTATION_HELD' });
    state.recipient[field] = current;
  }
  state.recipient.expiresAt--;
  await assert.rejects(verify(command, { actor }));
  state.recipient.expiresAt++;
  state.identity.approvalReceiptRef = sha256('superseded');
  await assert.rejects(verify(command, { actor }));
  assert.deepEqual(effects, before);
});

// Exercise the actual connection witness before hangup. A settled counter
// cannot establish which cutoff closed this signed activation first.
async function connectPilot(f, writer, index) {
  const at = f.clock.value;
  const admissionRef = sha256('admission' + index);
  const entry = { scope: sha256(canonicalJson(f.binding)), admissionRef, sessionRef: sha256('session' + index),
    legRef: sha256('leg' + index), consentRef: sha256('consent' + index), decision: 'after_hours_admitted',
    preConsentMedia: 'isolated', consent: 'full_notice_single_fresh_affirmative',
    consentedAt: at - 100, admittedAt: at, handledCount: 0 };
  const base = { admissionRef, admissionRestoration: restore, readAdmission: () => signed('admission', entry, admission) };
  const { admissionSeal } = await f.service({ ...base, readTerminal: assert.fail }, writer).admit();
  f.clock.value += 1000;
  const readConnection = ref => signed('connection', { ...ref, admissionDigest: sha256(canonicalJson(entry)),
    admissionSeal, sessionRef: entry.sessionRef, legRef: entry.legRef, conversationRef: sha256('conversation' + index),
    status: 'connected', connectedAt: f.clock.value, observedAt: f.clock.value }, terminal);
  return f.service({ ...base, readConnection }, writer).recordConnection();
}

for (const [count, reason] of [[1, 'seven_day_limit_reached'], [25, 'call_limit_reached']]) {
  test('fenced report origin verifies the signed cutoff for ' + reason, async t => {
    const { createReportAttemptBudget, REPORT_ATTEMPT_MAXIMUMS } =
      require('../../../../revenue-desk-analytics/functions/analytics_sync/lib/report-attempt-budget');
    const { f, schedule, read, dealId, actor, access, reader, run, client, effects } = await reportRecipient(t);
    f.binding.connectionFenceRequired = true;
    f.recordInternalApproval(await schedule());
    const selection = await read();
    const activation = await run();
    const writer = client(true);
    let cutoff;
    for (let i = 0; i < count; ++i) cutoff = await connectPilot(f, writer, i);
    if (count < 25) {
      f.clock.value = Date.parse(activation.expiresAt);
      cutoff = await f.service({ automaticCutoff: restore }, writer).checkAutomaticCutoff();
    }
    assert.equal(cutoff.stopReason, reason);
    assert.equal(cutoff.settledCalls, 0);
    const before = [...effects];
    let queries = 0, beforeConnections, fault;
    const watch = (read, primary = false) => async (...args) => {
      const index = queries++;
      const result = await read(...args);
      if (args[5]?.RECEIPT_KIND === 'telnyx_connection') {
        beforeConnections ??= index;
        if (fault === 'lag' || fault === 'missing') return result.slice(1);
      }
      if (result?.RECEIPT_KIND === 'telnyx_connection' && (fault === 'missing' || (fault === 'disputed' && primary))) {
        return null;
      }
      return result;
    };
    const { binding, admissionKey, terminalKey } = access.telnyxTerminal;
    const { readScheduledOrigin } = createRuntimeService({ config: access.config, now: access.now,
      store: Object.freeze({ unique: watch(access.store.unique, true) }), telnyxTerminal: { binding, admissionKey, terminalKey,
        reportOrigin: { ...restore, operatorIdHash: actor.identity,
          reader: Object.freeze({ unique: watch(reader.unique), queryBounded: watch(reader.queryBounded) }) } } });
    async function inspect(limit = REPORT_ATTEMPT_MAXIMUMS.source_read) {
      queries = 0;
      const budget = createReportAttemptBudget({ timeoutMs: 10000, now: access.now,
        limits: { ...REPORT_ATTEMPT_MAXIMUMS, source_read: limit } });
      try { return await readScheduledOrigin({ dealId, deploymentId: binding.deploymentId }, { budget }); }
      finally { budget.close(); assert.equal(budget.snapshot().source_read, queries); }
    }
    const origin = await inspect();
    assert.equal(origin.approvalReceiptRef, selection.identity.approvalReceiptRef);
    assert.equal(origin.actualStartAt, Date.parse(activation.actualStartAt));
    await assert.rejects(inspect(beforeConnections), { code: 'TELNYX_EVIDENCE_HELD' });
    assert.equal(queries, beforeConnections);
    fault = 'lag';
    assert.deepEqual(await inspect(), origin);
    fault = 'missing';
    await assert.rejects(inspect(), { code: 'TELNYX_EVIDENCE_HELD' });
    if (count === 25) {
      fault = 'disputed';
      await assert.rejects(inspect(), { code: 'TELNYX_EVIDENCE_HELD' });
    }
    assert.deepEqual(effects, before);
  });
}

test('one signed SQL selection survives activation and cutoff as read-only origin evidence', async t => {
  const { createReportDeliveryAttestationReader } = require('../../../../revenue-desk-analytics/functions/analytics_sync/lib/report-delivery-attestation');
  const { createReportDeliveryReaders } = require('../../../../revenue-desk-analytics/tools/create-report-delivery-readers');
  const { createReportRecipientWriter } = require('../../../../revenue-desk-analytics/functions/analytics_sync/lib/report-recipient-writer');
  const { createReportSuccessorStore } = require('../../../../revenue-desk-analytics/functions/analytics_sync/lib/report-successor-store');
  const schema = require('../../../../revenue-desk-analytics/config/report-run-schema.json');
  const { f, db, actor, build, schedule, dealId, expiresAt, effects, recipient, records, access, authority,
    reader, run, client } = await reportRecipient(t);
  f.recordInternalApproval(await schedule());
  const before = [...effects];
  const columns = [...schema.existing_required_columns, ...schema.existing_optional_columns];
  db.exec('CREATE TABLE ReportRuns (ROWID INTEGER PRIMARY KEY, RD_REPORT_VERSION, ' +
    columns.map(c => c.api_name + (c.unique ? ' UNIQUE' : '') + (c.mandatory ? ' NOT NULL' : '')).join(',') + ')');
  const calls = { independent: 0, primary: 0, signed: 0, route: 0, inserts: 0 };
  const count = (field, read) => (...args) => { calls[field]++; return read(...args); };
  recipient.reader = Object.freeze({ unique: count('independent', recipient.reader.unique),
    queryBounded: count('independent', recipient.reader.queryBounded) });
  access.store = Object.freeze({ unique: count('primary', access.store.unique) });
  recipient.readAuthorization = count('signed', recipient.readAuthorization);
  recipient.readRoute = count('route', recipient.readRoute);
  const store = createReportSuccessorStore({ app: {}, environment: 'development', transport: {
    query: async sql => db.prepare(sql.replace(":*'", ":%'")).all(),
    insert: async row => {
      calls.inserts++;
      db.prepare('INSERT INTO ReportRuns (' + Object.keys(row).join(',') + ') VALUES (' +
        Object.keys(row).map(() => '?').join(',') + ')').run(...Object.values(row).map(v => typeof v === 'boolean' ? String(v) : v));
    },
  } });
  const writer = cap => createReportRecipientWriter({ store, readSetup: build(), expiresAt: cap,
    now: () => f.clock.value, authorityDigest: sha256('recipient authority'),
    systemActor: { kind: 'terminal_worker', identity: 'operator_' + sha256('worker') } });
  const command = { profile: 'report_delivery_v1', action: 'attest_recipient', dealId,
    recipientEmail: records.contact.Email, confirmed: true };
  await assert.rejects(writer(expiresAt - 1)(command, { actor }));
  assert.equal(calls.inserts, 0);
  for (const name of Object.keys(calls)) calls[name] = 0;
  assert.deepEqual(await writer(expiresAt)(command, { actor }), { status: 'recipient_attested', replayed: false });
  assert.deepEqual(calls, { independent: 66, primary: 24, signed: 4, route: 4, inserts: 1 });
  const row = db.prepare('SELECT * FROM ReportRuns').get();
  const { state } = JSON.parse(row.ReportPayloadJson);
  assert.equal(state.expiresAt, expiresAt);
  assert.equal(state.recipient.expiresAt, expiresAt);
  assert.equal(state.identity.latestStartAt, authority.latestStartAt);
  assert.equal(state.identity.reportWindowMs, authority.reportWindowMs);
  assert.equal(row.DeliveryStatus, 'NotSent');
  assert.deepEqual(await writer(expiresAt)(command, { actor }), { status: 'recipient_attested', replayed: true });
  await assert.rejects(writer(expiresAt - 1)(command, { actor }));
  assert.equal(calls.inserts, 1);
  assert.deepEqual(effects, before);

  const { binding, admissionKey, terminalKey } = access.telnyxTerminal;
  const service = (changes = {}) => createRuntimeService({ config: access.config, store: access.store, now: access.now,
    telnyxTerminal: { binding, admissionKey, terminalKey,
      reportOrigin: { ...restore, reader, operatorIdHash: actor.identity, ...changes } } });
  assert.throws(() => service({ readRoute: recipient.readRoute }));
  assert.throws(() => service({ reader: access.store }));
  assert.throws(() => service({ operatorIdHash: 'operator_' + sha256('other') }));
  const target = { dealId, deploymentId: binding.deploymentId };
  const { readScheduledOrigin } = service();
  await assert.rejects(readScheduledOrigin(target));
  f.clock.value += 60000;
  const start = await run();
  await assert.rejects(readScheduledOrigin(target));
  f.clock.value = Date.parse(start.expiresAt);
  const cutoff = await f.service({ automaticCutoff: restore }, client(true)).checkAutomaticCutoff();
  assert.equal(cutoff.status, 'AutomaticCutoffRestorationRequired');
  const closed = [...effects];
  const origin = await readScheduledOrigin(target);
  assert.equal(origin.approvalReceiptRef, state.identity.approvalReceiptRef);
  assert.equal(origin.claimRef, state.identity.claimRef);
  assert.equal(origin.actualStartAt, Date.parse(start.actualStartAt));
  const verify = createReportDeliveryAttestationReader({ store, authorityDigest: state.authorityDigest,
    readScheduledOrigin, now: access.now });
  assert.deepEqual(await verify.read(dealId, target), state);
  await assert.rejects(readScheduledOrigin({ ...target, dealId: '190000000019' }));
  await assert.rejects(readScheduledOrigin({ ...target, claimRef: state.identity.claimRef }));
  await assert.rejects(readScheduledOrigin(target, { signal: AbortSignal.abort() }));
  // A complete signed history never makes the held reporting cohort sendable.
  let historyChecks = 0;
  const delivery = createReportDeliveryReaders({ runtimeStore: client(false), runtimeConfig: access.config,
    crm: access.crm, reportRunStore: store, authorityDigest: state.authorityDigest, now: access.now,
    async readScheduledOrigin(...args) {
      const result = await readScheduledOrigin(...args);
      historyChecks++;
      return result;
    }, readNativeConversion: assert.fail, readIntakeLineage: assert.fail });
  assert.equal(await delivery.authorize({ dealId, actor, action: 'view' }), false);
  assert.equal(historyChecks, 1);
  const table = access.config.tables.EVENT_RECEIPT_TABLE;
  for (const key of [origin.approvalEventKey, origin.activationEventKey, f.claim.EVENT_KEY]) {
    db.exec('SAVEPOINT drift');
    db.prepare('UPDATE ' + table + ' SET PAYLOAD_FINGERPRINT = ? WHERE EVENT_KEY = ?').run(sha256('changed'), key);
    await assert.rejects(verify.read(dealId, target));
    db.exec('ROLLBACK TO drift; RELEASE drift');
  }
  assert.deepEqual(await verify.read(dealId, target), state);
  assert.deepEqual(effects, closed);
  assert.equal(calls.inserts, 1);
});

test('recipient holds a saved selection when the last start passes during independent readback', async t => {
  const { createReportRecipientWriter } = require('../../../../revenue-desk-analytics/functions/analytics_sync/lib/report-recipient-writer');
  const { f, actor, schedule, build, dealId, expiresAt, records, authority } = await reportRecipient(t);
  f.recordInternalApproval(await schedule());
  authority.latestStartAt = f.clock.value + 1000;
  const command = { profile: 'report_delivery_v1', action: 'attest_recipient', dealId,
    recipientEmail: records.contact.Email, confirmed: true };
  const rows = [];
  const write = createReportRecipientWriter({ readSetup: build(), expiresAt, now: () => f.clock.value,
    authorityDigest: sha256('recipient authority'), systemActor: { kind: 'terminal_worker', identity: 'operator_' + sha256('worker') },
    store: {
      get: async () => rows[0] || null,
      async insert(key, state) {
        rows.push({ key, state: structuredClone(state) });
        f.clock.value = authority.latestStartAt + 1;
        return rows[0];
      },
    } });
  await assert.rejects(write(command, { actor }), { code: 'REPORT_RECIPIENT_ATTESTATION_HELD' });
  assert.equal(rows.length, 1);
  await assert.rejects(write(command, { actor }));
  assert.equal(rows.length, 1);
});

test('recipient writer never inserts if the signed selection changes while the immutable key is read', async t => {
  const { createReportRecipientWriter } = require('../../../../revenue-desk-analytics/functions/analytics_sync/lib/report-recipient-writer');
  const { f, actor, schedule, build, dealId, expiresAt, records, request, route, lineage, authority } = await reportRecipient(t);
  f.recordInternalApproval(await schedule());
  const command = { profile: 'report_delivery_v1', action: 'attest_recipient', dealId,
    recipientEmail: records.contact.Email, confirmed: true };
  let inserts = 0;
  for (const [target, field, value] of [[actor, 'identity', 'operator_' + sha256('other')],
    [records.contact, 'Email', 'another@example.invalid'], [request, 'Free_Test_Contact_Consent', false],
    [route, 'forwarding', 'AfterHoursOnly'], [lineage, 'ROWID', '73'],
    [authority, 'latestStartAt', authority.latestStartAt + 1000],
    [authority, 'reportWindowMs', authority.reportWindowMs + 1000]]) {
    const original = target[field];
    const write = createReportRecipientWriter({ readSetup: build(), expiresAt, now: () => f.clock.value,
      authorityDigest: sha256('recipient authority'), systemActor: { kind: 'terminal_worker', identity: 'operator_' + sha256('worker') },
      store: { async get() { target[field] = value; return null; }, async insert() { inserts++; } } });
    await assert.rejects(write(command, { actor }));
    assert.equal(target[field], value);
    target[field] = original;
  }
  assert.equal(inserts, 0);
});

test('recipient refuses stable CRM replacements and requires the archived signed assisted receipt', async t => {
  const { f, read, schedule, origin, effects, request, records, conversion, lineage, build, actor, dealId } = await reportRecipient(t);
  f.recordInternalApproval(await schedule());
  const before = [...effects];
  const current = conversion.response.data[0];
  const original = structuredClone([request, records, current, lineage]);
  for (const change of [
    () => { lineage.ROWID = '72'; },
    () => { lineage.SUBMISSION_CLAIM_ID = '10000000-0000-4000-8000-000000000003'; },
    () => { lineage.CRM_LEAD_ID = request.id = current.id = '1900000050'; },
    () => { records.deal.Account_Name.id = records.contact.Account_Name.id =
      current.Converted_Account.id = request.Converted_Account.id = '1900000050'; },
    () => { records.deal.Contact_Name.id = records.contact.id =
      current.Converted_Contact.id = request.Converted_Contact.id = '1900000050'; },
    () => { current.Modified_Time = current.Converted_Date_Time = request.Converted_Date_Time = '2026-01-01T01:00:00.000Z'; },
    () => { request.Submission_Channel = 'Website'; },
    () => { request.Email = records.contact.Email = 'replacement@example.invalid'; },
    () => { request.Free_Test_Contact_Consent_At = '2024-12-31T23:59:58.000Z'; },
  ]) {
    change();
    await assert.rejects(read(), { code: 'REPORT_SETUP_SELECTION_HELD' });
    [request, records, current, lineage].forEach((item, i) => Object.assign(item, structuredClone(original[i])));
  }
  // A different archived physical row, a replaced signed scope, or even
  // a correctly formed new ticket cannot stand in for the SQL predecessor.
  origin.archive.rowId = '91';
  const substituted = build({ originReader: origin.create() });
  await assert.rejects(substituted({ actor, dealId }), { code: 'REPORT_SETUP_SELECTION_HELD' });
  origin.archive.rowId = f.claim.ROWID;
  const replacement = build({ originReader: origin.create(origin.otherArchive) });
  await assert.rejects(replacement({ actor, dealId }), { code: 'REPORT_SETUP_SELECTION_HELD' });
  for (const name of ['leadId', 'contactId', 'accountId', 'convertedAt', 'form1ReceiptDigest']) {
    const old = origin.options.pinned[name];
    origin.options.pinned[name] = name === 'convertedAt' ? '2026-01-01T02:00:00.000Z'
      : name === 'form1ReceiptDigest' ? sha256('changed receipt') : '1900000050';
    assert.throws(origin.create, /Original report relationship unavailable/);
    origin.options.pinned[name] = old;
  }
  assert.equal((await read()).identity.claimRef, origin.originReader.claimRef);
  assert.deepEqual(effects, before);
});

test('recipient read ticket expires independently of the immutable selection covering the full test', async t => {
  const { CONTRACT } = require('../lib/contracts');
  const { f, schedule, read, authority, effects, expiresAt, access } = await reportRecipient(t);
  f.recordInternalApproval(await schedule());
  const before = [...effects];
  const end = authority.latestStartAt + CONTRACT.test_duration_days * 86400000 + authority.reportWindowMs;
  authority.expiresAt = f.start + 5000;
  assert.equal((await read()).suppression.expiresAt, expiresAt);
  for (const value of [undefined, authority.expiresAt, end - 1, end, expiresAt + 1]) {
    authority.recipientExpiresAt = value;
    await assert.rejects(read(), { code: 'REPORT_SETUP_SELECTION_HELD' });
  }
  authority.recipientExpiresAt = expiresAt;
  for (const [field, value] of [['latestStartAt', undefined], ['latestStartAt', f.start - 1],
    ['reportWindowMs', undefined], ['reportWindowMs', 0], ['reportWindowMs', Number.MAX_SAFE_INTEGER]]) {
    const prior = authority[field];
    authority[field] = value;
    await assert.rejects(read());
    authority[field] = prior;
  }
  authority.expiresAt = f.start + f.config.maxSignatureAgeMs + 1;
  await assert.rejects(read());
  authority.expiresAt = f.start + 5000;
  const prior = access.crm.getReportRecords;
  access.crm.getReportRecords = id => { f.clock.value = authority.expiresAt; return prior(id); };
  await assert.rejects(read(), { code: 'REPORT_SETUP_SELECTION_HELD' });
  assert.deepEqual(effects, before);
});

test('recipient cancels the first SQL batch and never starts a later reader after abort or expiry', async t => {
  const { f, access, recipient, schedule, read, effects, authority } = await reportRecipient(t);
  f.recordInternalApproval(await schedule());
  const before = [...effects];
  let authorizations = 0, routes = 0, queries = 0;
  const { readAuthorization, readRoute, reader } = recipient;
  recipient.readAuthorization = (...args) => { authorizations++; return readAuthorization(...args); };
  recipient.readRoute = (...args) => { routes++; return readRoute(...args); };
  const count = () => { queries++; };
  for (const abort of [true, false]) {
    const controller = new AbortController();
    queries = 0;
    const observe = fn => (...args) => {
      count();
      if (abort) controller.abort();
      else f.clock.value += 15000;
      return fn(...args);
    };
    recipient.reader = Object.freeze({ unique: observe(reader.unique), queryBounded: observe(reader.queryBounded) });
    await assert.rejects(read({ signal: controller.signal }), { code: 'REPORT_SETUP_SELECTION_HELD' });
    assert.deepEqual([queries, authorizations, routes], [1, 0, 0]);
    f.clock.value = f.start;
  }
  recipient.reader = reader;
  const controller = new AbortController();
  let forwarded;
  recipient.readAuthorization = (request, signal) => {
    forwarded = signal;
    controller.abort();
    return readAuthorization(request, signal);
  };
  await assert.rejects(read({ signal: controller.signal }));
  assert.equal(forwarded.aborted, true);
  assert.equal(routes, 0);
  let crm = 0;
  access.crm.getReportRecords = () => { crm++; };
  recipient.readAuthorization = readAuthorization;
  authority.expiresAt = f.start + 1000;
  recipient.readRoute = (...args) => {
    ++routes;
    queries = 0;
    f.clock.value = authority.expiresAt;
    return readRoute(...args);
  };
  recipient.reader = Object.freeze({ unique: (...args) => { count(); return reader.unique(...args); },
    queryBounded: (...args) => { count(); return reader.queryBounded(...args); } });
  await assert.rejects(read());
  assert.deepEqual([routes, queries, crm], [1, 0, 0]);
  assert.deepEqual(effects, before);
});

test('recipient expiry reaches the private origin reader and cancels the real CRM client before its nested Contact lookup', async t => {
  const { CRM_API_BASE_URL, createCrmControlClient } = require('../../revenue_desk_route_control/lib/crm-client');
  const { f, access, read, schedule, records, authority, origin, effects } = await reportRecipient(t);
  f.recordInternalApproval(await schedule());
  const before = [...effects];
  authority.expiresAt = f.start + 350;
  let originSignal, crmSignal, atDeadline = false;
  const reads = [];
  const client = createCrmControlClient({ crmApiBaseUrl: CRM_API_BASE_URL, crmOrganizationId: '606', platformTimeoutMs: 3000 }, {
    readAuthorization: async () => 'Zoho-oauthtoken ' + sha256('synthetic reader'),
    writeAuthorization: () => assert.fail('No CRM writer'),
    async fetchImpl(url, { signal }) {
      const path = new URL(url).pathname;
      reads.push(path);
      if (path.endsWith('/org')) return Response.json({ org: [{ type: 'sandbox', zgid: '606' }] });
      // The response arrives after the signed read authority is gone. Its
      // Contact lookup must be cancelled even though the client timer is longer.
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 1500);
        signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
      });
      atDeadline = signal.aborted && originSignal?.aborted && crmSignal?.aborted;
      return Response.json({ data: [records.deal] });
    },
  });
  access.crm.getReportRecords = (id, options) => {
    crmSignal = options.signal;
    return client.getReportRecords(id, options);
  };
  access.originReader = Object.freeze({ claimRef: origin.originReader.claimRef, read(guard) {
    originSignal = guard.signal;
    return origin.originReader.read(guard);
  } });
  await assert.rejects(read(), { code: 'REPORT_SETUP_SELECTION_HELD' });
  assert.equal(atDeadline, true);
  assert.equal(originSignal, crmSignal);
  assert.deepEqual(reads, ['/crm/v8/org', '/crm/v8/Deals/' + records.deal.id]);
  assert.deepEqual(effects, before);
});

test('a scheduled route adapter cannot bypass the CRM check or replace the original selection', async t => {
  const { createScheduledReportSetupReader } = require('../../revenue_desk_route_control/lib/report-setup-reader');
  const { f, schedule, access, actor, records, read } = await reportRecipient(t);
  f.recordInternalApproval(await schedule());
  const { store, telnyxTerminal, ...shared } = access;
  const { readRecipientSetup } = createRuntimeService({ config: shared.config, store, telnyxTerminal, now: shared.now });
  const original = await read();
  const select = adapter => createScheduledReportSetupReader({ ...shared, readRecipientSetup: adapter })({
    dealId: records.deal.id, actor,
  });
  await assert.rejects(select(() => original), { code: 'REPORT_SETUP_SELECTION_HELD' });
  await assert.rejects(select(async options => {
    const proof = await readRecipientSetup(options);
    proof.recipientEmail = 'substituted@example.invalid';
    return proof;
  }), { code: 'REPORT_SETUP_SELECTION_HELD' });
  assert.deepEqual(await select(readRecipientSetup), original);
});

test('recipient has no activation adapter, legacy claim, sender, public fallback or caller-selected address', async t => {
  const { f, access, build, read, recipient, actor, writer, effects } = await reportRecipient(t);
  const compose = changes => build({ telnyxTerminal: { ...access.telnyxTerminal, recipient: { ...recipient, ...changes } } });
  for (const change of [{ readIntent: f.pending.readIntent }, { operatorVerificationSecret: f.pending.operatorVerificationSecret },
    { idempotencyKey: f.pending.idempotencyKey }, { observerKey: recipient.operatorKey },
    { readAuthorization: recipient.readRoute }, { reader: access.store }]) assert.throws(() => compose(change));
  for (const change of [{ core: {} }, { staging: {} }, { store: Object.freeze(writer) }, { sender: {} },
    { sourceReader: { findAssistedLineage: () => null } }, { telnyxTerminal: { ...access.telnyxTerminal,
      activation: f.activation } }]) assert.throws(() => build(change));
  const service = createRuntimeService({ config: access.config, store: access.store,
    telnyxTerminal: access.telnyxTerminal, now: access.now });
  assert.deepEqual(Object.keys(service), ['readRecipientSetup']);
  await assert.rejects(service.readRecipientSetup({}));
  for (const changes of [{ actor: { ...actor, kind: 'terminal_worker' } }, { actor: { ...actor, identity: 'operator_' + sha256('other') } },
    { recipientEmail: 'other@example.invalid' }, { signal: AbortSignal.abort() }]) await assert.rejects(read(changes));
  assert.deepEqual(effects, []);
});

test('recipient holds revoked or stale setup, wrong CRM ownership and missing assisted request consent', async t => {
  const { f, schedule, read, effects, request, records, conversion, authority, route, lineage, recipient } = await reportRecipient(t);
  f.recordInternalApproval(await schedule());
  const before = [...effects];
  await assert.rejects(read({ dealId: '1900000050' }));
  const other = sha256('other');
  for (const [target, changes] of [
    [authority, { authorizationStatus: 'revoked', expiresAt: f.start, authorizationRef: other, approvalRef: other,
      originalConsentDigest: other }],
    [f.crm, { approvalReceiptRef: other, setupRef: other, crmBindingRef: other, approvedConfigurationRef: other,
      crmStage: 'Test Live', qa: 'pending', testPhoneRef: other }],
    [route, { forwarding: 'AfterHoursOnly', readiness: 'pending', originalRoute: other, assistantRef: other }],
    [recipient, { readAuthorization: f.activation.readAuthorization, readRoute: f.pending.readRoute }],
    [lineage, { CRM_LEAD_ID: '1900000050', INTAKE_SUBMISSION_ID: 'another', SUBMISSION_FINGERPRINT: other }],
    [records.deal, { Intake_Submission_ID: 'another', Deployment_Record_ID: 'other', Configuration_Version: f.binding.configurationVersionId,
      Test_Status: 'Live', Contact_Name: { id: '1900000050' } }],
    [records.contact, { Email: 'other@example.invalid', Email_Opt_Out: true, Unsubscribed_Mode: 'Other' }],
    [conversion.response.data[0], { Converted_Deal: { id: '1900000050' }, Converted__s: false }],
    [request, { Email: 'other@example.invalid', Email_Opt_Out: null, Unsubscribed_Time: '2026-01-01T00:00:00Z',
      Free_Test_Contact_Consent: false, Free_Test_Contact_Consent_Version: 'other' }],
  ]) {
    for (const [key, value] of Object.entries(changes)) {
      const original = target[key];
      target[key] = value;
      await assert.rejects(read(), { code: 'REPORT_SETUP_SELECTION_HELD' }, key);
      if (original === undefined) delete target[key];
      else target[key] = original;
    }
  }
  assert.equal((await read()).identity.approvalReceiptRef, f.crm.approvalReceiptRef);
  assert.deepEqual(effects, before);
});

test('recipient rechecks approval, expiry, assisted lineage and route across CRM reads', async t => {
  const { f, read, schedule, request, access, effects, authority, route, lineage, db, expiresAt, actor } = await reportRecipient(t);
  f.recordInternalApproval(await schedule());
  const before = [...effects];
  const original = structuredClone([authority, route, lineage, request, actor]);
  for (const change of [
    () => { authority.authorizationStatus = 'revoked'; },
    () => { authority.latestStartAt++; },
    () => { authority.reportWindowMs++; },
    () => { route.forwarding = 'AfterHoursOnly'; },
    () => { f.clock.value = expiresAt; },
    () => { f.clock.value += 15000; },
    () => { actor.identity = 'operator_' + sha256('different'); },
    controller => controller.abort(),
    () => { lineage.CRM_LEAD_ID = '1900000050'; },
    () => { request.Email_Opt_Out = true; },
    () => { db.prepare('UPDATE ' + f.config.tables.EVENT_RECEIPT_TABLE +
      " SET STATUS = 'Prepared' WHERE EVENT_TYPE = 'approve'").run(); },
  ]) {
    const abort = new AbortController();
    let count = 0;
    access.crm.getReportRequestEvidence = async () => {
      const copy = structuredClone(request);
      if (++count === 1) change(abort);
      return copy;
    };
    await assert.rejects(read({ signal: abort.signal }), { code: 'REPORT_SETUP_SELECTION_HELD' });
    assert.ok(count > 0);
    [authority, route, lineage, request, actor].forEach((target, i) => Object.assign(target, original[i]));
    f.clock.value = f.start;
  }
  assert.deepEqual(effects, before);
});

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

// Keep the existing signed route and model only the independent phone
// review's pinned revision and deadline around the staging inventory.
function reviewedStagingFixture(t) {
  const fixture = stagingFixture(t);
  const { staging, f } = fixture;
  const { readRoute } = staging;
  const line = { revision: 1, deadline: f.start + 1000, reads: 0 };
  staging.readRoute = reviewedLineReader(async (ref, signal, stoppedAt, attempt) => {
    const proof = await readRoute(ref, signal);
    line.reads++;
    attempt.revision ??= line.revision;
    assert.equal(line.revision, attempt.revision);
    attempt.assertCurrent = () => assert.ok(f.clock.value < line.deadline);
    attempt.assertCurrent();
    return proof;
  });
  return { ...fixture, line };
}

test('reviewed staging cannot adopt a replacement revision during independent inventory', async t => {
  const { staging, reader, stage, effects, f, line } = reviewedStagingFixture(t);
  staging.reader = Object.freeze({ unique: reader.unique, async queryBounded(...args) {
    const rows = await reader.queryBounded(...args);
    if (args[0] === f.config.tables.CANONICAL_CALL_TABLE) line.revision = 2;
    return rows;
  } });
  await assert.rejects(stage(), { code: 'TELNYX_EVIDENCE_HELD' });
  assert.equal(line.reads, 2);
  assert.deepEqual(effects, []);
  assert.equal((await stage()).status, 'ReadyForApproval');
});

test('reviewed staging holds both writes and readiness if the parallel authority outlasts line permission', async t => {
  for (const [observation, replay] of [[2, false], [3, false], [4, false], [2, true]]) {
    const { staging, stage, effects, f, line } = reviewedStagingFixture(t);
    if (replay) assert.equal((await stage()).status, 'ReadyForApproval');
    line.reads = 0;
    const { readAuthorization } = staging;
    let authorityReads = 0;
    staging.readAuthorization = async (...args) => {
      const proof = await readAuthorization(...args);
      if (++authorityReads === observation) {
        // Finish this peer after the signed line read, still within the
        // separate staging authorization and gateway freshness deadlines.
        await new Promise(resolve => setImmediate(resolve));
        f.clock.value = line.deadline;
      }
      return proof;
    };
    await assert.rejects(stage(), { code: 'TELNYX_EVIDENCE_HELD' });
    assert.equal(line.reads, observation);
    assert.equal(f.clock.value, line.deadline);
    const tables = [f.config.tables.CONFIGURATION_VERSION_TABLE, f.config.tables.DEPLOYMENT_TABLE];
    assert.deepEqual(effects, replay ? tables : tables.slice(0, observation - 2));
  }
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
