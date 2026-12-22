'use strict';

// Private Development staging. The original claim owns the Journey and
// remains immutable. A distinct, deterministic version owns the one attempt
// to create a deployment, even across source revisions and signing changes.
const { isDeepStrictEqual: same } = require('node:util');
const { canonicalJson, sha256, opaqueKeys } = require('./analytics-outbox');
const { beginLineAttempt } = require('./contractor-line-attempt');
const { configurationSnapshotFingerprint, routeFromRows, routeFingerprint } = require('./approval-control');
const { APPROVED_TABLES } = require('./config');
const { invariant } = require('./errors');
const { validateReportBaseline } = require('./report-baseline');
const { eventKey, validateCommand } = require('./route-control-service');
const { deploymentFromRow } = require('./runtime-service');
const { keyedDigest } = require('./security');
const { predecessorReference, verifyVersionOwners } = require('./telnyx-activation');
const { assertExecutionTimingSupported, assertNotificationHandoffReady } = require('./validation');

function check(ok) {
  invariant(ok, 'TELNYX_EVIDENCE_HELD', 'Staging needs independent reconciliation.', { httpStatus: 409 });
}

function stored(row, fields) {
  // Catalyst can omit nulls and encode BigInt columns as decimal strings.
  check(typeof row?.ROWID === 'string' && /^[1-9][0-9]{0,29}$/.test(row.ROWID)
    && Object.entries(fields).every(([key, value]) => typeof value === 'number'
      ? value === row[key] || String(value) === row[key] : (row[key] ?? null) === value));
}

function project(config, pin, claim, inactive, numberLookupHash, approvalBinding) {
  const { deploymentId, configurationVersionId, clientId, journeyId } = pin;
  const candidate = JSON.parse(inactive.CONFIGURATION_JSON);
  const owner = [config.environment, candidate.crmDealId, journeyId];
  const deploymentKey = 'cfgdeployment_' + keyedDigest(config.authorizationEventSecret,
    'revenue-desk-configuration-deployment-v1', owner);
  check(deploymentId === 'telnyx_dev_v1_' + sha256(JSON.stringify(owner))
    && claim.EVENT_KEY === 'cfgstage_' + keyedDigest(config.authorizationEventSecret,
      'free-test-configuration-staging-v1', owner)
    && inactive.SOURCE_ENVIRONMENT === config.environment && inactive.CAPABILITY_PROFILE === 'call_gap_monitor_v1'
    && inactive.ENGAGEMENT_TYPE === 'free_test' && inactive.BILLING_MODE === 'none'
    && candidate.authorizedRepresentativeConfirmed === true && candidate.testScopeAccepted === true);
  if (candidate.reportBaseline !== undefined) {
    const keys = opaqueKeys(config, clientId, deploymentId);
    validateReportBaseline(candidate.reportBaseline, { clientKey: keys.CLIENT_KEY, deploymentKey: keys.DEPLOYMENT_KEY,
      configurationVersionId: inactive.CONFIGURATION_VERSION_ID });
    candidate.reportBaseline.configurationVersionId = configurationVersionId;
  }
  candidate.approved = true;
  candidate.notificationRecipient.approved = true;
  // These immutable capability flags describe what a separately activated
  // configuration may run. The deployment below has no go-live approval.
  const version = {
    CONFIGURATION_VERSION_ID: configurationVersionId, CONFIGURATION_VERSION: inactive.CONFIGURATION_VERSION,
    DEPLOYMENT_ID: deploymentId, CONFIGURATION_JSON: JSON.stringify(candidate), ENGAGEMENT_TYPE: inactive.ENGAGEMENT_TYPE,
    CAPABILITY_PROFILE: inactive.CAPABILITY_PROFILE, PLAN_TIER: inactive.PLAN_TIER, LIMIT_POLICY: inactive.LIMIT_POLICY,
    BILLING_MODE: inactive.BILLING_MODE, NUMBER_OWNERSHIP: 'dedicated_deployment', DEPLOYMENT_STATUS: 'Live',
    GO_LIVE_APPROVAL_STATUS: 'Approved', STATUS: 'Active', APPROVAL_STATUS: 'Approved', ACTIVATED_AT: null,
    SOURCE_REVISION: config.sourceRevision, SOURCE_ENVIRONMENT: config.environment, ENVIRONMENT: config.environment,
  };
  const deployment = {
    CLIENT_ID: clientId, DEPLOYMENT_KEY: deploymentKey, DEPLOYMENT_ID: deploymentId, BINDING_VERSION: 1,
    ACTIVE_CONFIGURATION_VERSION_ID: configurationVersionId, NUMBER_LOOKUP_HASH: numberLookupHash,
    MONITOR_AGENT_ID: config.sharedAgentId, MONITOR_AGENT_VERSION: config.sharedAgentVersion,
    TEST_STATUS: 'Ready for Approval', GO_LIVE_APPROVAL_STATUS: 'Pending Internal Approval',
    APPROVED_CONFIGURATION_VERSION_ID: null, APPROVAL_EVENT_KEY: null, APPROVED_ROUTE_FINGERPRINT: null,
    GO_LIVE_APPROVED_AT: null, ACTIVATION_EVENT_KEY: null, APPROVED_START_AT: null, ACTUAL_START_AT: null,
    EXPIRES_AT: null, STOP_REASON: null, STOPPED_AT: null, REPORT_RECONCILIATION_STATUS: 'NotRequired',
    REPORT_RECONCILIATION_VERSION: 0, COVERAGE_MODE: 'AfterHoursOnly', CALL_LIMIT: 25, HANDLED_COUNT: 0,
    COUNT_VERSION: 0, COUNTED_CALL_KEYS_JSON: '[]', SOURCE_REVISION: config.sourceRevision, SOURCE_ENVIRONMENT: config.environment,
  };
  const setupRef = predecessorReference(claim, inactive, version, deployment);
  deployment.BINDING_ID = approvalBinding(setupRef);
  const d = deploymentFromRow(deployment, version, config);
  const createdAt = Date.parse(inactive.CREATED_AT);
  check(Date.parse(d.configuration.authorityConfirmedAt) <= createdAt
    && (!candidate.reportBaseline || Date.parse(candidate.reportBaseline.capturedAt) <= createdAt));
  assertExecutionTimingSupported(d.configuration);
  assertNotificationHandoffReady(d.configuration, { now: createdAt });
  // This is the exact prior review output. It cannot itself authorize a
  // write. The reviewer permits no deployment or second version, so never
  // run it again to recover a subsequent write.
  const reviewRef = sha256(canonicalJson({ status: 'inactive_configuration_revalidated',
    claimRowId: claim.ROWID, configurationRowId: inactive.ROWID, configurationFingerprint: configurationSnapshotFingerprint(inactive),
    approved: false, active: false, providerVerified: false, deploymentAuthorized: false, manualTransitionPending: true }));
  return { version, deployment, reviewRef, setupRef, dealId: d.crmDealId };
}

function createStagingRecorder(options, {
  config, store, now, pin, approvalBinding, observe, routeReadback, stopKey, boundedRead,
}) {
  const { operatorKey, observerKey, originalRoute, reader, readAuthorization, readRoute, idempotencyKey, numberLookupHash } = options;
  const { deploymentId, configurationVersionId, journeyId, activationEventKey } = pin;
  const { EVENT_RECEIPT_TABLE: events, CONFIGURATION_VERSION_TABLE: versions,
    DEPLOYMENT_TABLE: deployments, CANONICAL_CALL_TABLE: calls } = config.tables;
  const control = { eventChainSecret: config.authorizationEventSecret };
  const approvalKey = eventKey(control, 'approve', idempotencyKey);
  check(config.environment === 'development' && config.deploymentMode === 'active' && config.mailMode === 'dry_run'
    && Object.isFrozen(config) && Object.isFrozen(config.tables) && same(config.tables, APPROVED_TABLES)
    // Legacy settings allow zero. Signed route approvals require a positive internal revision.
    && Number.isSafeInteger(config.sharedAgentVersion) && config.sharedAgentVersion >= 1 && config.sharedAgentVersion <= 100000
    && Number.isSafeInteger(config.platformTimeoutMs) && config.platformTimeoutMs >= 250 && config.platformTimeoutMs <= 5000
    && Number.isSafeInteger(config.maxSignatureAgeMs) && config.maxSignatureAgeMs > 0 && config.maxSignatureAgeMs <= 300000
    && typeof idempotencyKey === 'string' && activationEventKey === eventKey(control, 'activate', idempotencyKey)
    && typeof numberLookupHash === 'string' && /^num_[a-f0-9]{64}$/.test(numberLookupHash)
    && /^telnyx_dev_v1_[a-f0-9]{64}$/.test(deploymentId) && configurationVersionId === 'telnyx_cfg_v1_' + sha256(deploymentId)
    && typeof readRoute === 'function' && typeof readAuthorization === 'function' && readRoute !== readAuthorization
    && reader !== store && Object.isFrozen(reader) && typeof reader.unique === 'function' && reader.unique !== store.unique
    && typeof reader.queryBounded === 'function' && reader.queryBounded !== store.queryBounded
    && typeof store.unique === 'function' && typeof store.insertUnique === 'function');
  const read = (client, method) => (...args) => boundedRead(async () =>
    structuredClone(await client[method](...args)), config.platformTimeoutMs);
  const query = read(reader, 'queryBounded');
  const byKey = read(reader, 'unique');
  const primary = read(store, 'unique');
  const legacy = deploymentId.replace(/^telnyx_dev_v1_/, 'cfgdeploy_');

  // Deployment IDs and receipt configuration IDs are not unique columns.
  // Stop at the first conflict instead of loading a historical call journal.
  async function unique(table, key, value) {
    if (key !== 'DEPLOYMENT_ID' && !(table === events && key === 'CONFIGURATION_VERSION_ID')) {
      return byKey(table, key, value);
    }
    const order = table === events ? 'RECEIVED_AT' : table === deployments ? 'UPDATED_AT' : 'CREATED_AT';
    const rows = await query(table, key, value, order, 2);
    check(Array.isArray(rows) && rows.length <= 1);
    return rows.length ? rows[0] : null;
  }

  async function record() {
    const start = now();
    const line = beginLineAttempt(readRoute);
    const claim = await unique(events, 'DEPLOYMENT_ID', deploymentId);
    check(claim?.RECEIPT_KIND === 'telnyx_inactive_claim' && typeof claim.CONFIGURATION_VERSION_ID === 'string'
      && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/.test(claim.CONFIGURATION_VERSION_ID));
    const originalId = claim.CONFIGURATION_VERSION_ID;
    const [inactive, existing, ready] = await Promise.all([
      unique(versions, 'CONFIGURATION_VERSION_ID', originalId),
      unique(versions, 'CONFIGURATION_VERSION_ID', configurationVersionId), unique(deployments, 'DEPLOYMENT_ID', deploymentId),
    ]);
    check((existing === null) === (ready === null));
    const { version, deployment, reviewRef, setupRef, dealId } = project(config, pin, claim, inactive, numberLookupHash, approvalBinding);
    validateCommand('approve', { dealId, journeyId, deploymentId, configurationVersionId, idempotencyKey });
    const reference = { readbackRef: sha256(routeReadback(routeFingerprint(routeFromRows(deployment, version)))) };
    const numberRef = sha256(numberLookupHash);
    let decision;
    let last = start;

    function fresh() {
      const at = now();
      check(Number.isSafeInteger(at) && at >= last && at - start <= config.maxSignatureAgeMs && at < decision.expiresAt);
      last = at;
    }

    async function confirm() {
      const [authority, route] = await Promise.all([
        observe(readAuthorization, operatorKey, 'staging_authority', ['action', 'authorizationRef', 'setupRef',
          'approvalRef', 'reviewRef', 'reviewedAt', 'authorizedAt', 'expiresAt', 'manualTransition', 'authorizationStatus',
          'numberRef', 'crmStage'], reference),
        observe(line.read, observerKey, 'staging_route', ['originalRoute', 'readiness', 'accountRef', 'assistantRef',
          'noticeRef', 'numberRef', 'forwarding', 'monitoring'], reference),
      ]);
      const { reviewedAt, authorizedAt, expiresAt } = authority;
      check(authority.action === 'stage' && authority.authorizationRef === pin.authorizationRef
        && authority.approvalRef === sha256(approvalKey) && authority.reviewRef === reviewRef && authority.setupRef === setupRef
        && authority.numberRef === numberRef && authority.crmStage === 'Setup and Authorization'
        && authority.manualTransition === 'pending' && authority.authorizationStatus === 'active'
        && [reviewedAt, authorizedAt, expiresAt].every(Number.isSafeInteger)
        && Date.parse(claim.RECEIVED_AT) <= reviewedAt && reviewedAt <= authorizedAt && authorizedAt <= start
        && expiresAt > start && expiresAt - reviewedAt <= config.maxSignatureAgeMs
        && route.originalRoute === originalRoute && route.readiness === 'ready' && route.forwarding === 'inactive'
        && route.accountRef === pin.accountRef && route.assistantRef === pin.assistantRef && route.noticeRef === pin.noticeRef
        && route.numberRef === numberRef && route.monitoring === 'acknowledged');
      decision ??= { reviewedAt, authorizedAt, expiresAt };
      check(same(decision, { reviewedAt, authorizedAt, expiresAt }));
      fresh();
      // The parallel authority may finish after the phone review expires.
      line.assertCurrent?.();
    }

    async function verify(currentVersion, currentDeployment) {
      if (currentVersion !== null) {
        stored(currentVersion, version);
        check(currentVersion.ROWID !== inactive.ROWID);
      }
      if (currentDeployment !== null) stored(currentDeployment, deployment);
      // Check all original and new owners by key and by deployment. A
      // concurrent operator, a prior provider or a partial attempt vetoes
      // continuation, even if it claimed the same number for this Journey.
      const expected = [[events, 'EVENT_KEY', claim.EVENT_KEY, claim],
        [versions, 'CONFIGURATION_VERSION_ID', originalId, inactive],
        [versions, 'CONFIGURATION_VERSION_ID', configurationVersionId, currentVersion],
        [deployments, 'DEPLOYMENT_KEY', deployment.DEPLOYMENT_KEY, currentDeployment]];
      const independent = [[events, 'DEPLOYMENT_ID', deploymentId, claim], [events, 'DEPLOYMENT_ID', legacy, null],
        [events, 'CONFIGURATION_VERSION_ID', originalId, claim], [events, 'CONFIGURATION_VERSION_ID', configurationVersionId, null],
        ...[approvalKey, activationEventKey, stopKey].map(key => [events, 'EVENT_KEY', key, null]),
        [deployments, 'DEPLOYMENT_ID', legacy, null], [deployments, 'DEPLOYMENT_ID', deploymentId, currentDeployment],
        [deployments, 'NUMBER_LOOKUP_HASH', numberLookupHash, currentDeployment], [versions, 'DEPLOYMENT_ID', legacy, null]];
      const [all, activeCalls, legacyCalls] = await Promise.all([
        query(versions, 'DEPLOYMENT_ID', deploymentId, 'CREATED_AT', 3),
        ...[deploymentId, legacy].map(id => query(calls, 'DEPLOYMENT_ID', id, 'UPDATED_AT', 1)),
        verifyVersionOwners(query, originalId, configurationVersionId, currentDeployment),
        ...expected.map(async ([table, key, value, row]) => check(same(await primary(table, key, value), row))),
        ...[...expected, ...independent].map(async ([table, key, value, row]) => check(same(await unique(table, key, value), row))),
      ]);
      check(same(activeCalls, []) && same(legacyCalls, []) && Array.isArray(all)
        && all.length === (currentVersion ? 2 : 1) && all.some(row => same(row, inactive))
        && (!currentVersion || all.some(row => same(row, currentVersion))));
      // An operator can withdraw the decision while the independent
      // inventory is loading. Require another fresh signed observation.
      await confirm();
    }

    async function insert(table, key, row) {
      fresh();
      // The store bounds the insert and its immediate readback separately.
      check(decision.expiresAt - last > 2 * config.platformTimeoutMs);
      // The SDK may omit null columns. The explicit check below still
      // rejects any populated approval, start, expiration or stop field.
      const fields = Object.keys(row).filter(key => row[key] !== null);
      line.assertCurrent?.();
      const result = await store.insertUnique(table, key, structuredClone(row), fields);
      // A readback after a rejected or uncertain insert can match perfectly.
      // Only the acknowledged creator may advance to the next write.
      check(result?.inserted === true);
      stored(result.row, row);
      return structuredClone(result.row);
    }

    await confirm();
    version.CREATED_AT = new Date(decision.authorizedAt).toISOString();
    deployment.UPDATED_AT = version.CREATED_AT;
    await verify(existing, ready);
    if (ready) {
      line.assertCurrent?.();
      return Object.freeze({ status: 'AlreadyReadyForApproval' });
    }
    const successor = await insert(versions, 'CONFIGURATION_VERSION_ID', version);
    await verify(successor, null);
    const row = await insert(deployments, 'DEPLOYMENT_KEY', deployment);
    await verify(successor, row);
    line.assertCurrent?.();
    return Object.freeze({ status: 'ReadyForApproval' });
  }

  return Object.freeze({ async stage(...args) {
    check(!args.length);
    try { return await record(); }
    catch { check(false); }
  } });
}

module.exports = { createStagingRecorder };
