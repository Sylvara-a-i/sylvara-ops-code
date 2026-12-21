'use strict';

// Private Development recorder. Only a Scheduled deployment with an
// independently signed approval can enter this transition. No route adapter,
// assignment command, CRM writer or calendar action is available here.
const { isDeepStrictEqual: same } = require('node:util');
const { sha256 } = require('./analytics-outbox');
const { evaluateActivationTransition, authorizationReceiptRow, configurationSnapshotFingerprint } = require('./approval-control');
const { verifyAuthorizationReceiptIntegrity } = require('./authorization-receipt');
const { APPROVED_TABLES } = require('./config');
const { invariant } = require('./errors');
const { keyedDigest } = require('./security');
const { controlBinding, eventKey, validateCompletedApprovalReceipt, deploymentCasPredicates,
  verifyDeploymentPoststate } = require('./route-control-service');
const { deploymentFromRow, loadDeployment } = require('./runtime-service');
const { assertExecutionTimingSupported, assertNotificationHandoffReady } = require('./validation');

function check(ok) {
  invariant(ok, 'TELNYX_EVIDENCE_HELD', 'Activation needs independent reconciliation.', { httpStatus: 409 });
}

function identified(row) {
  return typeof row?.ROWID === 'string' && /^[1-9][0-9]{0,29}$/.test(row.ROWID);
}

function exactReceipt(row, expected) {
  check(identified(row) && Object.entries(expected).every(([key, value]) =>
    typeof value === 'number' ? value === row[key] || String(value) === row[key] : (row[key] ?? null) === value));
}

// The independent approver pins the exact, previously reviewed Form 2
// claim and inactive snapshot. Neither the claim nor its signature digest
// grants authority to promote the configuration or connect a line.
function predecessorReference(claim, inactive, successor, deployment) {
  check(identified(claim) && identified(inactive) && inactive.ROWID !== successor.ROWID
    && /^[a-f0-9]{64}$/.test(claim.PAYLOAD_FINGERPRINT)
    && claim.DEPLOYMENT_ID === deployment.DEPLOYMENT_ID && inactive.DEPLOYMENT_ID === deployment.DEPLOYMENT_ID
    && claim.CONFIGURATION_VERSION_ID === inactive.CONFIGURATION_VERSION_ID
    && inactive.CONFIGURATION_VERSION_ID !== successor.CONFIGURATION_VERSION_ID
    && inactive.CONFIGURATION_VERSION_ID === inactive.CONFIGURATION_VERSION
    && inactive.CONFIGURATION_VERSION === successor.CONFIGURATION_VERSION
    && claim.SOURCE_REVISION === inactive.SOURCE_REVISION && claim.SOURCE_ENVIRONMENT === 'development'
    && inactive.ENVIRONMENT === 'development' && inactive.NUMBER_OWNERSHIP === 'unassigned'
    && inactive.STATUS === 'Inactive' && inactive.APPROVAL_STATUS === 'Not Ready'
    && inactive.DEPLOYMENT_STATUS === 'Not Started' && inactive.GO_LIVE_APPROVAL_STATUS === 'Not Ready'
    && inactive.ACTIVATED_AT == null && inactive.CREATED_AT === claim.RECEIVED_AT
    && new Date(claim.RECEIVED_AT).toISOString() === claim.RECEIVED_AT);
  const { proposal, attempt } = JSON.parse(claim.EVENT_DATA_JSON);
  check(/^[a-f0-9]{64}$/.test(proposal) && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(attempt)
    && claim.EVENT_DATA_JSON === JSON.stringify({ proposal, attempt }));
  exactReceipt(claim, { RECEIPT_KIND: 'telnyx_inactive_claim', EVENT_TYPE: 'claim_inactive',
    STATUS: 'Claimed', RECEIPT_VERSION: 0, ATTEMPT_COUNT: 1, CALL_KEY: null, CORRELATION_ID: null,
    ROUTE_FINGERPRINT: null, ROUTE_READBACK_FINGERPRINT: null, RELATED_EVENT_KEY: null,
    PROCESSED_AT: null, JOB_REFERENCE: null, LEASE_TOKEN: null, LEASE_EXPIRES_AT: null,
    ENQUEUED_AT: null, NEXT_ATTEMPT_AT: null, LAST_ERROR_CODE: null });
  const original = JSON.parse(inactive.CONFIGURATION_JSON);
  const current = JSON.parse(successor.CONFIGURATION_JSON);
  check(original.approved === false && original.notificationRecipient.approved === false
    && original.configurationVersion === inactive.CONFIGURATION_VERSION);
  // The approved successor changes approval flags and, if present, the
  // report's physical version reference. All signed business data stays put.
  current.approved = false;
  current.notificationRecipient.approved = false;
  if (current.reportBaseline) {
    check(current.reportBaseline.configurationVersionId === successor.CONFIGURATION_VERSION_ID);
    current.reportBaseline.configurationVersionId = inactive.CONFIGURATION_VERSION_ID;
  }
  check(same(original, current));
  return sha256(JSON.stringify([deployment.DEPLOYMENT_KEY, claim.ROWID, claim.EVENT_KEY, claim.PAYLOAD_FINGERPRINT,
    claim.EVENT_DATA_JSON, claim.RECEIVED_AT, claim.SOURCE_REVISION, claim.CONFIGURATION_VERSION_ID,
    inactive.ROWID, configurationSnapshotFingerprint(inactive)]));
}

function createActivationRecorder(options, {
  config, store, now, pin, approvalBinding, observe, routeReadback, stopKey, boundedRead,
}) {
  const { reader, operatorIdHash, operatorVerificationSecret, operatorKey, observerKey, originalRoute,
    readAuthorization, readRoute, readIntent } = options;
  const { DEPLOYMENT_TABLE: deployments, EVENT_RECEIPT_TABLE: receipts, CONFIGURATION_VERSION_TABLE: versions } = config.tables;
  const { deploymentId, configurationVersionId, activationEventKey, journeyId } = pin;
  const control = Object.freeze({ environment: config.environment, sourceRevision: config.sourceRevision,
    eventChainSecret: config.authorizationEventSecret, operatorIdHash });
  const readers = [readAuthorization, readRoute, readIntent];
  check(config.environment === 'development' && config.deploymentMode === 'active' && config.mailMode === 'dry_run'
    && Number.isSafeInteger(config.platformTimeoutMs) && config.platformTimeoutMs >= 250 && config.platformTimeoutMs <= 5000
    && Object.isFrozen(config) && Object.isFrozen(config.tables) && same(config.tables, APPROVED_TABLES)
    && /^[a-f0-9]{40}$/.test(config.sourceRevision) && /^telnyx_dev_v1_[a-f0-9]{64}$/.test(deploymentId)
    && /^operator_[a-f0-9]{64}$/.test(operatorIdHash) && typeof operatorVerificationSecret === 'string'
    && operatorVerificationSecret.length >= 32 && !Object.values(config).includes(operatorVerificationSecret)
    && Number.isSafeInteger(config.maxSignatureAgeMs) && config.maxSignatureAgeMs > 0 && config.maxSignatureAgeMs <= 300000
    && readers.every(fn => typeof fn === 'function') && new Set(readers).size === readers.length
    && reader !== store && Object.isFrozen(reader) && typeof reader.unique === 'function'
    && typeof reader.queryBounded === 'function' && reader.unique !== store.unique
    && reader.queryBounded !== store.queryBounded && !reader.insertUnique && !reader.conditionalUpdate && !reader.mutate
    && typeof store.unique === 'function' && typeof store.insertUnique === 'function'
    && typeof store.conditionalUpdate === 'function');

  const read = (client, method) => (...args) => boundedRead(
    async () => structuredClone(await client[method](...args)), config.platformTimeoutMs);
  const source = { unique: read(reader, 'unique'), queryBounded: read(reader, 'queryBounded') };
  const primary = read(store, 'unique');
  const byKey = key => source.unique(receipts, 'EVENT_KEY', key);

  // Recheck both the global key and the deployment inventory. A different
  // command, a pending rollback or a previous Stop cannot be erased by replay.
  async function snapshot() {
    const [row, version, history, activation, stop, calls,
      primaryRow, primaryVersion, primaryActivation, versionsForLine] = await Promise.all([
      source.unique(deployments, 'DEPLOYMENT_ID', deploymentId),
      source.unique(versions, 'CONFIGURATION_VERSION_ID', configurationVersionId),
      // Only the original immutable claim, approval and activation belong
      // here. A fourth event or a prior call disqualifies this transition.
      source.queryBounded(receipts, 'DEPLOYMENT_ID', deploymentId, 'RECEIVED_AT', 4),
      byKey(activationEventKey), byKey(stopKey),
      source.queryBounded(config.tables.CANONICAL_CALL_TABLE, 'DEPLOYMENT_ID', deploymentId, 'UPDATED_AT', 1),
      primary(deployments, 'DEPLOYMENT_ID', deploymentId),
      primary(versions, 'CONFIGURATION_VERSION_ID', configurationVersionId),
      primary(receipts, 'EVENT_KEY', activationEventKey),
      source.queryBounded(versions, 'DEPLOYMENT_ID', deploymentId, 'CREATED_AT', 3),
    ]);
    check(identified(row) && identified(version) && row.DEPLOYMENT_ID === deploymentId
      && row.ACTIVE_CONFIGURATION_VERSION_ID === configurationVersionId
      && row.CLIENT_ID === pin.clientId && row.COVERAGE_MODE === 'AfterHoursOnly'
      && ['Scheduled', 'Live'].includes(row.TEST_STATUS) && !row.STOPPED_AT && !row.STOP_REASON
      && stop === null && same(calls, []) && same(primaryRow, row) && same(primaryVersion, version)
      && same(primaryActivation, activation) && Array.isArray(history)
      && Array.isArray(versionsForLine) && versionsForLine.length === 2 && versionsForLine.some(r => same(r, version)));
    const d = deploymentFromRow(row, version, config);
    const claim = history.find(r => r.RECEIPT_KIND === 'telnyx_inactive_claim');
    // Match the shared Journey ownership domains from configuration staging.
    // Only the visible deployment prefix changes for the Telnyx cohort.
    const owner = [config.environment, d.crmDealId, journeyId];
    check(deploymentId === 'telnyx_dev_v1_' + sha256(JSON.stringify(owner))
      && row.DEPLOYMENT_KEY === 'cfgdeployment_' + keyedDigest(control.eventChainSecret,
        'revenue-desk-configuration-deployment-v1', owner)
      && claim?.EVENT_KEY === 'cfgstage_' + keyedDigest(control.eventChainSecret, 'free-test-configuration-staging-v1', owner));
    const inactive = versionsForLine.find(r => r.CONFIGURATION_VERSION_ID !== configurationVersionId);
    const predecessorRef = predecessorReference(claim, inactive, version, row);
    check(row.BINDING_ID === approvalBinding(predecessorRef)
      && Date.parse(claim.RECEIVED_AT) <= Date.parse(d.goLiveApprovedAt));
    check(d.capabilityProfile === 'call_gap_monitor_v1' && d.engagementType === 'free_test'
      && d.handledCount === 0 && d.reportReconciliationVersion === 0 && d.approvalEventKey);
    assertExecutionTimingSupported(d.configuration);
    assertNotificationHandoffReady(d.configuration, { now: now() });
    const [approval, primaryApproval, numberOwner,
      archivedClaim, primaryClaim, archivedVersion, primaryInactive] = await Promise.all([
      byKey(d.approvalEventKey),
      primary(receipts, 'EVENT_KEY', d.approvalEventKey),
      source.unique(deployments, 'NUMBER_LOOKUP_HASH', d.numberLookupHash), byKey(claim.EVENT_KEY),
      primary(receipts, 'EVENT_KEY', claim.EVENT_KEY),
      source.unique(versions, 'CONFIGURATION_VERSION_ID', inactive.CONFIGURATION_VERSION_ID),
      primary(versions, 'CONFIGURATION_VERSION_ID', inactive.CONFIGURATION_VERSION_ID),
    ]);
    check(same(row, numberOwner) && approval && same(primaryApproval, approval)
      && same(archivedClaim, claim) && same(primaryClaim, claim)
      && same(archivedVersion, inactive) && same(primaryInactive, inactive)
      && history.length === (activation === null ? 2 : 3) && history.some(r => same(r, approval))
      && (activation === null || history.some(r => same(r, activation))));
    const identity = { deploymentId, configurationVersionId, journeyId, dealId: d.crmDealId };
    const { event, data } = validateCompletedApprovalReceipt(approval, { command: identity, config: control,
      deployment: row, configurationRow: version, expectedRouteFingerprint: d.approvedRouteFingerprint });
    exactReceipt(approval, authorizationReceiptRow(event, { ...control, controlBinding: data.controlBinding }));
    // One approval has exactly one activation slot. Use the original UUID
    // with the separate activate domain, never a request-selected retry key.
    const command = { ...identity, idempotencyKey: data.controlBinding.idempotencyKey };
    check(eventKey(control, 'approve', command.idempotencyKey) === d.approvalEventKey
      && eventKey(control, 'activate', command.idempotencyKey) === activationEventKey
      && data.capacityRemainingAtDecision === d.callLimit && data.previousEventHash === 'genesis'
      && d.countVersion === data.expectedDeploymentVersion + (d.testStatus === 'Live' ? 2 : 1)
      && row.UPDATED_AT === (d.actualStartAt ?? d.goLiveApprovedAt)
      && Date.parse(d.goLiveApprovedAt) <= now());
    return { row, version, approval, activation, event, command, claim, inactive };
  }

  async function record() {
    const started = now();
    const before = await snapshot();
    const { row, version, event, command } = before;
    const fingerprint = routeReadback(row.APPROVED_ROUTE_FINGERPRINT);
    const reference = { readbackRef: sha256(fingerprint) };
    let last = started;
    function fresh() {
      const at = now();
      check(Number.isSafeInteger(at) && at >= last && at - started <= config.maxSignatureAgeMs);
      last = at;
    }

    async function confirm(current, status) {
      const d = await loadDeployment(source, current.row, config);
      const { data, event: activated } = verifyAuthorizationReceiptIntegrity(current.activation, control.eventChainSecret);
      const binding = controlBinding('activate', command);
      exactReceipt(current.activation, authorizationReceiptRow(activated, { ...control, controlBinding: binding }));
      check(d.testStatus === 'Live' && d.activationEvidenceValidated && d.approvalEvidenceValidated
        && !d.rollbackClaimActive && d.activationEventKey === activationEventKey
        && same(data.controlBinding, binding) && data.operatorIdHash === operatorIdHash
        && data.routeReadbackFingerprint === fingerprint && data.routeObservedAt === d.actualStartAt
        && data.expectedDeploymentVersion + 1 === d.countVersion
        && same(current, await snapshot()));
      fresh();
      check(Date.parse(d.actualStartAt) <= last && last < Date.parse(d.expiresAt));
      return Object.freeze({ status, actualStartAt: d.actualStartAt, expiresAt: d.expiresAt });
    }

    // Replays can only confirm the original result. Never resume an
    // interrupted Prepared owner or repeat its conditional updates.
    if (row.TEST_STATUS === 'Live') return confirm(before, 'ActivationAlreadyRecorded');
    check(before.activation === null);
    async function observeRoute() {
      const route = await observe(readRoute, observerKey, 'activation_route',
        ['originalRoute', 'forwarding', 'accountRef', 'assistantRef', 'noticeRef', 'numberRef'], reference);
      check(route.originalRoute === originalRoute && route.forwarding === 'AfterHoursOnly'
        && route.accountRef === pin.accountRef && route.assistantRef === pin.assistantRef
        && route.noticeRef === pin.noticeRef && route.numberRef === sha256(row.NUMBER_LOOKUP_HASH));
      return route.observedAt;
    }
    async function currentAuthority() {
      const facts = await observe(readAuthorization, operatorKey, 'activation_authority',
        ['action', 'authorizationRef', 'approvalRef'], reference);
      check(facts.action === 'activate' && facts.authorizationRef === pin.authorizationRef
        && facts.approvalRef === sha256(row.APPROVAL_EVENT_KEY));
    }
    await currentAuthority();
    const observedAt = await observeRoute();
    fresh();
    check(observedAt >= started && observedAt >= Date.parse(row.GO_LIVE_APPROVED_AT)
      && (!row.APPROVED_START_AT || observedAt >= Date.parse(row.APPROVED_START_AT)));
    const at = new Date(observedAt).toISOString();
    const request = Object.freeze({ schema_version: 1, action: 'activate', event_id: activationEventKey,
      deployment_id: deploymentId, configuration_version_id: configurationVersionId,
      approval_event_key: row.APPROVAL_EVENT_KEY, operator_id_hash: operatorIdHash, evidence_revision: config.sourceRevision,
      route_fingerprint: row.APPROVED_ROUTE_FINGERPRINT, route_readback_fingerprint: fingerprint,
      evidence_observed_at: at, route_observed_at: at, expected_deployment_version: Number(row.COUNT_VERSION) });
    const { intent, signature } = structuredClone(await boundedRead(signal => readIntent(request, signal), config.platformTimeoutMs));
    fresh();
    check(same(intent, { ...request, requested_at: intent.requested_at })
      && Date.parse(intent.requested_at) >= observedAt && Date.parse(intent.requested_at) <= last);
    // Anchor the full 168-hour clock and the immutable event to the first
    // authoritative observation, not a later processing or retry time.
    const decision = evaluateActivationTransition({ intent, signature, operatorVerificationSecret,
      eventChainSecret: control.eventChainSecret, deployment: row, configurationVersion: version, existingEvents: [event],
      evidence: { status: 'route_active', deployment_id: deploymentId, configuration_version_id: configurationVersionId,
        approval_event_key: row.APPROVAL_EVENT_KEY, route_fingerprint: row.APPROVED_ROUTE_FINGERPRINT,
        route_readback_fingerprint: fingerprint, source_revision: config.sourceRevision,
        deployment_version: Number(row.COUNT_VERSION), observed_at: at }, nowMs: observedAt });
    const completed = authorizationReceiptRow(decision.event, { ...control, controlBinding: controlBinding('activate', command) });
    const prepared = { ...completed, STATUS: 'Prepared', PROCESSED_AT: null };
    const patch = { ...decision.deploymentPatch, COUNT_VERSION: Number(row.COUNT_VERSION) + 1 };

    async function recheck(expected) {
      await currentAuthority();
      check(await observeRoute() >= observedAt && same(expected, await snapshot()));
      fresh();
    }
    await recheck(before);
    // Catalyst can omit null columns. exactReceipt checks their absence or
    // null value and every immutable field again before either transition.
    const claim = await store.insertUnique(receipts, 'EVENT_KEY', prepared,
      Object.keys(prepared).filter(name => prepared[name] !== null));
    check(claim.inserted === true);
    exactReceipt(claim.row, prepared);
    const pending = { ...before, activation: claim.row };
    await recheck(pending);
    const after = await store.conditionalUpdate(deployments, row.ROWID, patch, deploymentCasPredicates(row));
    // Catalyst can omit null timing and stop fields. Normalize only those
    // expected values so a populated field still signals a conflicting write.
    verifyDeploymentPoststate({ APPROVED_START_AT: null, STOP_REASON: null, STOPPED_AT: null, ...row }, after, patch);
    await recheck({ ...pending, row: after });
    await store.conditionalUpdate(receipts, claim.row.ROWID, { STATUS: 'Completed', PROCESSED_AT: at },
      { EVENT_KEY: activationEventKey, STATUS: 'Prepared', RECEIPT_VERSION: 1,
        PAYLOAD_FINGERPRINT: prepared.PAYLOAD_FINGERPRINT });
    const final = await snapshot();
    check(same(final.row, after) && same(final.approval, before.approval) && same(final.version, version)
      && same(final.claim, before.claim) && same(final.inactive, before.inactive) && final.activation?.ROWID === claim.row.ROWID);
    exactReceipt(final.activation, completed);
    return confirm(final, 'ActivationRecorded');
  }

  return Object.freeze({ async activate(...args) {
    check(!args.length);
    try { return await record(); }
    catch { check(false); }
  } });
}

module.exports = { createActivationRecorder, predecessorReference };
