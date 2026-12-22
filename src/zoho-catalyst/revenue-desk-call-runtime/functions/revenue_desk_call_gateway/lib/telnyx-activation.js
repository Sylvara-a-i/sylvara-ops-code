'use strict';

// Private Development recorder. Approval records readiness with forwarding
// off. Only a separately composed activation can start the test clock.
// Neither operation can change a provider route or write to CRM.
const { isDeepStrictEqual: same } = require('node:util');
const { sha256 } = require('./analytics-outbox');
const { beginLineAttempt } = require('./contractor-line-attempt');
const { evaluateApprovalTransition, evaluateActivationTransition, authorizationReceiptRow,
  configurationSnapshotFingerprint, routeFromRows, routeFingerprint } = require('./approval-control');
const { verifyAuthorizationReceiptIntegrity } = require('./authorization-receipt');
const { APPROVED_TABLES } = require('./config');
const { CONTRACT } = require('./contracts');
const { invariant } = require('./errors');
const { keyedDigest } = require('./security');
const { controlBinding, eventKey, validateCommand, validateCompletedApprovalReceipt, deploymentCasPredicates,
  verifyDeploymentPoststate } = require('./route-control-service');
const { deploymentFromRow, loadDeployment } = require('./runtime-service');
const { assertExecutionTimingSupported, assertNotificationHandoffReady } = require('./validation');

function check(ok) {
  invariant(ok, 'TELNYX_EVIDENCE_HELD', 'Route control needs independent reconciliation.', { httpStatus: 409 });
}

function identified(row) {
  return typeof row?.ROWID === 'string' && /^[1-9][0-9]{0,29}$/.test(row.ROWID);
}

function exactReceipt(row, expected) {
  check(identified(row) && Object.entries(expected).every(([key, value]) =>
    typeof value === 'number' ? value === row[key] || String(value) === row[key] : (row[key] ?? null) === value));
}

function originalClaimRef(claim) {
  const { proposal, attempt } = JSON.parse(claim.EVENT_DATA_JSON);
  return sha256(JSON.stringify([claim.ROWID, claim.PAYLOAD_FINGERPRINT, claim.RECEIVED_AT, proposal, attempt]));
}

function approvalReceiptRef(purpose, row, event) {
  return sha256(JSON.stringify([purpose, 'approval-receipt/1', row.EVENT_KEY, event.EVENT_HASH, row.PAYLOAD_FINGERPRINT]));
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

// Ownership is a continuing condition. A separate number and deployment key
// must never make either version usable by a second deployment. The original
// stays unreferenced. Only the intended row can point to the successor, once
// for staging and again through its approval field after approval succeeds.
async function verifyVersionOwners(query, originalId, successorId, row, historical = false) {
  const approved = row?.TEST_STATUS === 'Scheduled' || row?.TEST_STATUS === 'Live'
    || (historical && row?.TEST_STATUS === 'Completed');
  check(originalId !== successorId && (row === null || (identified(row)
    && (approved || row.TEST_STATUS === 'Ready for Approval')
    && row.ACTIVE_CONFIGURATION_VERSION_ID === successorId
    && (row.APPROVED_CONFIGURATION_VERSION_ID ?? null) === (approved ? successorId : null))));
  const owner = row === null ? [] : [{ ROWID: row.ROWID }];
  const references = [
    ['ACTIVE_CONFIGURATION_VERSION_ID', originalId, []],
    ['APPROVED_CONFIGURATION_VERSION_ID', originalId, []],
    ['ACTIVE_CONFIGURATION_VERSION_ID', successorId, owner],
    ['APPROVED_CONFIGURATION_VERSION_ID', successorId, approved ? owner : []],
  ];
  await Promise.all(references.map(async ([column, id, expected]) => {
    const rows = await query(APPROVED_TABLES.DEPLOYMENT_TABLE, column, id, 'UPDATED_AT', 2);
    check(same(rows, expected));
  }));
}

function createActivationRecorder(options, {
  phase, config, store, now, pin, approvalBinding, observe, routeReadback, stopKey, boundedRead, verifyReportClosure,
}) {
  const { reader, operatorIdHash, operatorVerificationSecret, operatorKey, observerKey, originalRoute,
    readAuthorization, readRoute, readIntent, idempotencyKey } = options;
  const approving = phase === 'approval';
  const recipient = phase === 'recipient';
  const historical = phase === 'reportOrigin';
  const action = recipient ? 'read_recipient_setup' : approving ? 'approve' : 'activate';
  check(approving ? typeof idempotencyKey === 'string' : recipient || historical || phase === 'activation');
  const { DEPLOYMENT_TABLE: deployments, EVENT_RECEIPT_TABLE: receipts, CONFIGURATION_VERSION_TABLE: versions } = config.tables;
  const { deploymentId, configurationVersionId, activationEventKey, journeyId } = pin;
  const control = Object.freeze({ environment: config.environment, sourceRevision: config.sourceRevision,
    eventChainSecret: config.authorizationEventSecret, operatorIdHash });
  const readers = historical ? [] : [readAuthorization, readRoute];
  if (recipient || historical) {
    // Neither recipient reader can sign an intent, reserve an event or advance the clock.
    check(Object.isFrozen(store) && config.operatorIdHash === operatorIdHash
      && configurationVersionId === 'telnyx_cfg_v1_' + sha256(deploymentId)
      && readIntent === undefined && operatorVerificationSecret === undefined && idempotencyKey === undefined);
  } else {
    check(typeof operatorVerificationSecret === 'string' && operatorVerificationSecret.length >= 32
      && !Object.values(config).includes(operatorVerificationSecret)
      && typeof store.insertUnique === 'function' && typeof store.conditionalUpdate === 'function');
    readers.push(readIntent);
  }
  check(config.environment === 'development' && config.deploymentMode === 'active' && config.mailMode === 'dry_run'
    && Number.isSafeInteger(config.platformTimeoutMs) && config.platformTimeoutMs >= 250 && config.platformTimeoutMs <= 5000
    && Object.isFrozen(config) && Object.isFrozen(config.tables) && same(config.tables, APPROVED_TABLES)
    && /^[a-f0-9]{40}$/.test(config.sourceRevision) && /^telnyx_dev_v1_[a-f0-9]{64}$/.test(deploymentId)
    && /^operator_[a-f0-9]{64}$/.test(operatorIdHash)
    && Number.isSafeInteger(config.maxSignatureAgeMs) && config.maxSignatureAgeMs > 0 && config.maxSignatureAgeMs <= 300000
    && readers.every(fn => typeof fn === 'function') && new Set(readers).size === readers.length
    && reader !== store && Object.isFrozen(reader) && typeof reader.unique === 'function'
    && typeof reader.queryBounded === 'function' && reader.unique !== store.unique
    && reader.queryBounded !== store.queryBounded && !reader.insertUnique && !reader.conditionalUpdate && !reader.mutate
    && typeof store.unique === 'function');
  if (historical) return Object.freeze({ readScheduledOrigin });

  // The Scheduled snapshot legitimately forbids calls and activation. After
  // closure verify the same immutable predecessor and signed chain without
  // replaying that transition or accepting any references from ReportRuns.
  async function readScheduledOrigin(target, { signal, budget } = {}) {
    check(Object.keys(target ?? {}).sort().join(',') === 'dealId,deploymentId'
      && target.deploymentId === deploymentId && typeof target.dealId === 'string'
      && /^[1-9][0-9]{9,29}$/.test(target.dealId) && (signal === undefined || signal instanceof AbortSignal));
    const { dealId } = target;
    const owner = [config.environment, dealId, journeyId];
    check(deploymentId === 'telnyx_dev_v1_' + sha256(JSON.stringify(owner)));
    const claimKey = 'cfgstage_' + keyedDigest(control.eventChainSecret, 'free-test-configuration-staging-v1', owner);
    return boundedRead(async deadline => {
      const active = () => {
        check(!deadline.aborted && !signal?.aborted);
        budget?.assertActive();
      };
      async function read(client, method, ...args) {
        active();
        budget?.consume('source_read');
        const result = structuredClone(await client[method](...args));
        active();
        return result;
      }
      const query = (...args) => read(reader, 'queryBounded', ...args);
      // loadDeployment authenticates the exact rows returned here, including
      // the activation's link to its approval. Do not re-fetch by a new key.
      const rows = new Map();
      async function unique(table, column, key) {
        const args = [table, column, key];
        const [row, primary] = await Promise.all([read(reader, 'unique', ...args), read(store, 'unique', ...args)]);
        check(same(row, primary));
        rows.set(key, row);
        return row;
      }
      const deployment = () => unique(deployments, 'DEPLOYMENT_ID', deploymentId);
      const [row, claim, claims, history, versionsForLine] = await Promise.all([
        deployment(), unique(receipts, 'EVENT_KEY', claimKey),
        query(receipts, 'DEPLOYMENT_ID', deploymentId, 'RECEIVED_AT', 2, { RECEIPT_KIND: 'telnyx_inactive_claim' }),
        query(receipts, 'DEPLOYMENT_ID', deploymentId, 'RECEIVED_AT', 3, { RECEIPT_KIND: 'authorization_event' }),
        query(versions, 'DEPLOYMENT_ID', deploymentId, 'CREATED_AT', 3),
      ]);
      check(identified(row) && row.TEST_STATUS === 'Completed' && row.DEPLOYMENT_ID === deploymentId
        && row.ACTIVE_CONFIGURATION_VERSION_ID === configurationVersionId && row.ACTIVATION_EVENT_KEY === activationEventKey
        && row.DEPLOYMENT_KEY === 'cfgdeployment_' + keyedDigest(control.eventChainSecret,
          'revenue-desk-configuration-deployment-v1', owner)
        && claim?.EVENT_KEY === claimKey && same(claims, [claim]));
      const [d, inactive] = await Promise.all([
        loadDeployment({ unique, queryBounded: query }, row, config),
        unique(versions, 'CONFIGURATION_VERSION_ID', claim.CONFIGURATION_VERSION_ID),
      ]);
      const version = rows.get(configurationVersionId);
      const approval = rows.get(d.approvalEventKey);
      const activation = rows.get(activationEventKey);
      check(identified(version) && same(versionsForLine, [inactive, version]) && same(history, [approval, activation])
        && d.crmDealId === dealId && d.clientId === pin.clientId && d.capabilityProfile === 'call_gap_monitor_v1'
        && d.engagementType === 'free_test' && d.coverageMode === 'AfterHoursOnly' && d.approvalStatus === d.configuredGoLiveApprovalStatus
        && d.approvalEvidenceValidated && d.activationEvidenceValidated && !d.rollbackClaimActive
        && d.bindingId === approvalBinding(predecessorReference(claim, inactive, version, row))
        && Date.parse(claim.RECEIVED_AT) <= Date.parse(version.CREATED_AT)
        && Date.parse(version.CREATED_AT) <= Date.parse(d.goLiveApprovedAt));
      const { event, command } = approvedCommand({ row, version, approval }, d,
        { dealId, deploymentId, configurationVersionId, journeyId });
      const data = activationEvidence(activation, command, routeReadback(d.approvedRouteFingerprint), d.actualStartAt);
      const minimumCountVersion = data.expectedDeploymentVersion + 1 + d.handledCount;
      check(data.expectedDeploymentVersion === event.EXPECTED_DEPLOYMENT_VERSION + 1 && minimumCountVersion <= d.countVersion);
      await verifyReportClosure({ ...d, minimumCountVersion }, { unique, queryBounded: query });
      await verifyVersionOwners(query, inactive.CONFIGURATION_VERSION_ID, configurationVersionId, row, true);
      check(same(row, await deployment()) && await unique(receipts, 'EVENT_KEY', stopKey) === null);
      active();
      return Object.freeze({ dealId, deploymentId, clientId: d.clientId, intakeSubmissionId: journeyId,
        configurationVersionId, configurationVersion: d.configurationVersion, configurationSourceDigest: sha256(version.CONFIGURATION_JSON),
        operatorIdHash, deploymentRowId: row.ROWID, approvalEventKey: d.approvalEventKey, activationEventKey,
        approvedAt: Date.parse(d.goLiveApprovedAt), actualStartAt: Date.parse(d.actualStartAt),
        approvalReceiptRef: approvalReceiptRef(pin.purpose, approval, event), claimRef: originalClaimRef(claim) });
    }, 10000);
  }

  // Recheck both the global key and the deployment inventory. A different
  // command, a pending rollback or a previous Stop cannot be erased by replay.
  async function loadSnapshot(source, primary) {
    const byKey = key => source.unique(receipts, 'EVENT_KEY', key);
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
      && (approving ? ['Ready for Approval', 'Scheduled'] : ['Scheduled', 'Live']).includes(row.TEST_STATUS)
      && !row.STOPPED_AT && !row.STOP_REASON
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
      && d.capabilityProfile === 'call_gap_monitor_v1' && d.engagementType === 'free_test'
      && d.handledCount === 0 && d.reportReconciliationVersion === 0);
    const identity = { deploymentId, configurationVersionId, journeyId, dealId: d.crmDealId };
    const command = approving ? validateCommand(action, { ...identity, idempotencyKey }) : null;
    const approvalKey = approving ? eventKey(control, 'approve', idempotencyKey) : d.approvalEventKey;
    if (approving) {
      check(eventKey(control, 'activate', idempotencyKey) === activationEventKey
        && activation === null && d.activationEventKey === null && d.approvedStartAt === null
        && new Date(version.CREATED_AT).toISOString() === version.CREATED_AT
        && new Date(row.UPDATED_AT).toISOString() === row.UPDATED_AT
        && Date.parse(claim.RECEIVED_AT) <= Date.parse(version.CREATED_AT)
        && Date.parse(version.CREATED_AT) <= Date.parse(row.UPDATED_AT) && Date.parse(row.UPDATED_AT) <= now());
    }
    if (d.testStatus === 'Ready for Approval') {
      check(d.approvalStatus === 'Pending Internal Approval' && d.approvalEventKey === null && d.countVersion === 0);
    } else {
      check(approvalKey && d.approvalEventKey === approvalKey
        && Date.parse(claim.RECEIVED_AT) <= Date.parse(d.goLiveApprovedAt));
    }
    assertExecutionTimingSupported(d.configuration);
    assertNotificationHandoffReady(d.configuration, { now: now() });
    const [approval, primaryApproval, numberOwner,
      archivedClaim, primaryClaim, archivedVersion, primaryInactive] = await Promise.all([
      byKey(approvalKey),
      primary(receipts, 'EVENT_KEY', approvalKey),
      source.unique(deployments, 'NUMBER_LOOKUP_HASH', d.numberLookupHash), byKey(claim.EVENT_KEY),
      primary(receipts, 'EVENT_KEY', claim.EVENT_KEY),
      source.unique(versions, 'CONFIGURATION_VERSION_ID', inactive.CONFIGURATION_VERSION_ID),
      primary(versions, 'CONFIGURATION_VERSION_ID', inactive.CONFIGURATION_VERSION_ID),
      verifyVersionOwners(source.queryBounded, inactive.CONFIGURATION_VERSION_ID, configurationVersionId, row),
    ]);
    check(same(row, numberOwner) && same(primaryApproval, approval)
      && same(archivedClaim, claim) && same(primaryClaim, claim)
      && same(archivedVersion, inactive) && same(primaryInactive, inactive)
      && history.length === 1 + Number(approval !== null) + Number(activation !== null)
      && (approval === null || history.some(r => same(r, approval)))
      && (activation === null || history.some(r => same(r, activation))));
    // CRM stores the business version label, not the successor's physical
    // row ID. The independent reader derives this reference from CRM.
    const crmBindingRef = sha256(JSON.stringify([pin.purpose, 'approval-crm/1', d.crmDealId, journeyId,
      deploymentId, d.configurationVersion, d.configuration.setupFormSubmissionId, d.configuration.setupFormVersion]));
    const state = { row, version, approval, activation, claim, inactive, predecessorRef, crmBindingRef };
    if (approving) return { ...state, command };
    return { ...state, ...approvedCommand(state, d, identity) };
  }

  function approvedCommand({ row, version, approval }, d, identity) {
    const { event, data } = validateCompletedApprovalReceipt(approval, { command: identity, config: control,
      deployment: row, configurationRow: version, expectedRouteFingerprint: d.approvedRouteFingerprint });
    exactReceipt(approval, authorizationReceiptRow(event, { ...control, controlBinding: data.controlBinding }));
    // One approval has exactly one activation slot. Use the original UUID
    // with the separate activate domain, never a request-selected retry key.
    const command = { ...identity, idempotencyKey: data.controlBinding.idempotencyKey };
    check(eventKey(control, 'approve', command.idempotencyKey) === d.approvalEventKey
      && eventKey(control, 'activate', command.idempotencyKey) === activationEventKey
      && data.capacityRemainingAtDecision === d.callLimit && data.previousEventHash === 'genesis'
      && (historical || (d.countVersion === data.expectedDeploymentVersion + (d.testStatus === 'Live' ? 2 : 1)
        && row.UPDATED_AT === (d.actualStartAt ?? d.goLiveApprovedAt)))
      && Date.parse(d.goLiveApprovedAt) <= now());
    return { event, command };
  }

  function activationEvidence(activation, command, fingerprint, actualStartAt) {
    const { data, event } = verifyAuthorizationReceiptIntegrity(activation, control.eventChainSecret);
    const binding = controlBinding('activate', command);
    exactReceipt(activation, authorizationReceiptRow(event, { ...control, controlBinding: binding }));
    check(same(data.controlBinding, binding) && data.operatorIdHash === operatorIdHash
      && data.routeReadbackFingerprint === fingerprint && data.routeObservedAt === actualStartAt);
    return data;
  }

  async function record({ signal, assertActive, readSelection } = {}) {
    // The recipient controller owns a single deadline across both SQL
    // snapshots, signed observations and CRM. Check inside each dispatch:
    // cancellation can happen during a concurrent batch, not just between reads.
    let readUntil = Infinity;
    const active = () => {
      if (!recipient) return;
      check(!signal.aborted);
      assertActive();
      check(now() < readUntil);
    };
    const read = (client, method) => (...args) => boundedRead(async () => {
      active();
      const value = structuredClone(await client[method](...args));
      active();
      return value;
    }, config.platformTimeoutMs);
    const signed = read => !recipient ? read : (request, timeout) => {
      active();
      return read(request, AbortSignal.any([signal, timeout]));
    };
    const source = { unique: read(reader, 'unique'), queryBounded: read(reader, 'queryBounded') };
    const primary = read(store, 'unique');
    const snapshot = () => loadSnapshot(source, primary);
    active();
    const started = now();
    const before = await snapshot();
    const { row, version, event, command } = before;
    const approvalKey = eventKey(control, 'approve', command.idempotencyKey);
    const targetKey = approving ? approvalKey : activationEventKey;
    const approvedRoute = approving ? routeFingerprint(routeFromRows(row, version)) : row.APPROVED_ROUTE_FINGERPRINT;
    const fingerprint = routeReadback(approvedRoute);
    const reference = { readbackRef: sha256(fingerprint) };
    let last = started;
    let line;
    function fresh() {
      const at = now();
      check(Number.isSafeInteger(at) && at >= last && at - started <= config.maxSignatureAgeMs);
      last = at;
    }

    async function confirm(current, status) {
      const d = await loadDeployment(source, current.row, config);
      if (approving || recipient) {
        const verified = approvedCommand(current, d, command);
        check(d.testStatus === 'Scheduled' && d.approvalEvidenceValidated && !d.activationEvidenceValidated
          && !d.rollbackClaimActive && d.approvalEventKey === approvalKey && d.actualStartAt === null
          && same(verified.command, command));
        // The private recipient operation makes its closing snapshot after
        // the CRM and assisted-origin reads, not before those reads begin.
        if (!recipient) check(same(current, await snapshot()));
        fresh();
        line?.assertCurrent?.();
        return Object.freeze({ status, approvedAt: d.goLiveApprovedAt });
      }
      const data = activationEvidence(current.activation, command, fingerprint, d.actualStartAt);
      check(d.testStatus === 'Live' && d.activationEvidenceValidated && d.approvalEvidenceValidated
        && !d.rollbackClaimActive && d.activationEventKey === activationEventKey
        && data.expectedDeploymentVersion + 1 === d.countVersion
        && same(current, await snapshot()));
      fresh();
      check(Date.parse(d.actualStartAt) <= last && last < Date.parse(d.expiresAt));
      line?.assertCurrent?.();
      return Object.freeze({ status, actualStartAt: d.actualStartAt, expiresAt: d.expiresAt });
    }

    // Replays can only confirm the original result. Never resume an
    // interrupted Prepared owner or repeat its conditional updates.
    if (recipient) check(row.TEST_STATUS === 'Scheduled' && before.activation === null
      && !row.ACTIVATION_EVENT_KEY && !row.APPROVED_START_AT && !row.ACTUAL_START_AT && !row.EXPIRES_AT);
    if (approving && row.TEST_STATUS === 'Scheduled') return confirm(before, 'ApprovalAlreadyRecorded');
    if (row.TEST_STATUS === 'Live') return confirm(before, 'ActivationAlreadyRecorded');
    if (!recipient) check(before[phase] === null);
    line = beginLineAttempt(readRoute);
    async function observeRoute() {
      const route = await observe(signed(line.read), observerKey, phase + '_route',
        ['originalRoute', 'forwarding', 'accountRef', 'assistantRef', 'noticeRef', 'numberRef',
          ...(approving || recipient ? ['readiness'] : [])], reference);
      check(route.originalRoute === originalRoute && (approving || recipient
        ? route.forwarding === 'inactive' && route.readiness === 'ready' : route.forwarding === 'AfterHoursOnly')
        && route.accountRef === pin.accountRef && route.assistantRef === pin.assistantRef
        && route.noticeRef === pin.noticeRef && route.numberRef === sha256(row.NUMBER_LOOKUP_HASH));
      return route.observedAt;
    }
    let initialApprovalStatus;
    async function currentAuthority() {
      const facts = await observe(signed(readAuthorization), operatorKey, phase + '_authority',
        ['action', 'authorizationRef', 'approvalRef', 'setupRef', 'crmBindingRef', 'crmStage', 'testStatus',
          'qa', 'testStartAt', 'testEndAt', 'approvalStatus', 'approvedAt', 'approvedDeploymentRef',
          'approvedConfigurationRef', ...(approving ? [] : ['approvalReceiptRef', 'testPhoneRef']),
          ...(recipient ? ['authorizationStatus', 'expiresAt', 'latestStartAt', 'reportWindowMs',
            'recipientExpiresAt', 'originalConsentDigest'] : [])], reference);
      check(facts.action === action && facts.authorizationRef === pin.authorizationRef
        && facts.approvalRef === sha256(approvalKey) && facts.setupRef === before.predecessorRef
        && facts.crmBindingRef === before.crmBindingRef && facts.crmStage === 'Setup and QA'
        && facts.qa === 'passed' && facts.testStartAt === null && facts.testEndAt === null);
      if (recipient) {
        // The signer supplies both the latest permitted start and the time
        // allowed to deliver the report. Neither is inferred from read time.
        const { latestStartAt, reportWindowMs, recipientExpiresAt } = facts;
        const reportBy = latestStartAt + CONTRACT.test_duration_days * 86_400_000 + reportWindowMs;
        check(facts.authorizationStatus === 'active' && Number.isSafeInteger(facts.expiresAt)
          && typeof facts.originalConsentDigest === 'string' && /^[a-f0-9]{64}$/.test(facts.originalConsentDigest)
          && facts.expiresAt - facts.observedAt <= config.maxSignatureAgeMs
          && [latestStartAt, reportWindowMs, reportBy, recipientExpiresAt].every(Number.isSafeInteger)
          && latestStartAt >= now() && reportWindowMs > 0 && recipientExpiresAt > reportBy);
        if (readUntil === Infinity) {
          readUntil = facts.expiresAt;
          const remaining = readUntil - now();
          check(remaining > 0);
          signal = AbortSignal.any([signal, AbortSignal.timeout(remaining)]);
        }
        check(readUntil === facts.expiresAt);
        active();
      }
      if (approving) {
        initialApprovalStatus ??= facts.approvalStatus;
        check(facts.testStatus === 'Setup Pending'
          && ['Not Ready', 'Pending Internal Approval'].includes(facts.approvalStatus)
          && facts.approvalStatus === initialApprovalStatus && facts.approvedAt === null
          && facts.approvedDeploymentRef === null && facts.approvedConfigurationRef === null);
      } else {
        // A Scheduled Catalyst row does not prove CRM's manual Record
        // Internal Approval. Require its consumed receipt and Deal readback.
        // CRM stores whole seconds. Compare its UTC projection exactly,
        // while the receipt below still binds the full decision timestamp.
        const crmSecond = new Date(row.GO_LIVE_APPROVED_AT);
        crmSecond.setUTCMilliseconds(0);
        check(facts.testStatus === 'Scheduled' && facts.approvalStatus === 'Approved'
          && facts.approvedAt === crmSecond.toISOString()
          && facts.approvedDeploymentRef === sha256(deploymentId)
          && facts.approvedConfigurationRef === sha256(version.CONFIGURATION_VERSION)
          && facts.testPhoneRef === sha256(row.NUMBER_LOOKUP_HASH)
          && facts.approvalReceiptRef === approvalReceiptRef(pin.purpose, before.approval, event));
      }
      return facts;
    }
    const authority = await currentAuthority();
    const observedAt = await observeRoute();
    fresh();
    check(observedAt >= started && observedAt >= Date.parse(approving ? row.UPDATED_AT : row.GO_LIVE_APPROVED_AT)
      && (!row.APPROVED_START_AT || observedAt >= Date.parse(row.APPROVED_START_AT)));
    if (recipient) {
      await confirm(before);
      active();
      // This exact original signature binds the assisted receipt and
      // conversion scope. A later consistent CRM relationship is insufficient.
      const claimRef = originalClaimRef(before.claim);
      const approval = Object.freeze({ clientId: pin.clientId, dealId: command.dealId, journeyId, deploymentId,
        configurationVersionId, configurationVersion: version.CONFIGURATION_VERSION,
        configurationSourceDigest: sha256(version.CONFIGURATION_JSON),
        approvalReceiptRef: authority.approvalReceiptRef, expiresAt: authority.expiresAt,
        latestStartAt: authority.latestStartAt, reportWindowMs: authority.reportWindowMs,
        recipientExpiresAt: authority.recipientExpiresAt, originalConsentDigest: authority.originalConsentDigest, claimRef });
      const selection = await readSelection(approval, signal);
      active();
      // Both signed observations check the exact same sequence of approvals,
      // setup, route and number. Only the fresh challenge and time may differ.
      const finalAuthority = await currentAuthority();
      check(same(finalAuthority, { ...authority, challenge: finalAuthority.challenge, observedAt: finalAuthority.observedAt })
        && finalAuthority.observedAt >= authority.observedAt && await observeRoute() >= observedAt
        && same(before, await snapshot()));
      active();
      fresh();
      check(last <= authority.latestStartAt);
      return selection;
    }
    const at = new Date(observedAt).toISOString();
    const request = Object.freeze({ schema_version: 1, action, event_id: targetKey,
      deployment_id: deploymentId, configuration_version_id: configurationVersionId,
      operator_id_hash: operatorIdHash, evidence_revision: config.sourceRevision, route_fingerprint: approvedRoute,
      evidence_observed_at: at, expected_deployment_version: Number(row.COUNT_VERSION),
      ...(!approving ? { approval_event_key: approvalKey, route_readback_fingerprint: fingerprint, route_observed_at: at } : {}) });
    const { intent, signature } = structuredClone(await boundedRead(signal => readIntent(request, signal), config.platformTimeoutMs));
    fresh();
    check(same(intent, { ...request, requested_at: intent.requested_at })
      && Date.parse(intent.requested_at) >= observedAt && Date.parse(intent.requested_at) <= last);
    const transition = { intent, signature, operatorVerificationSecret,
      eventChainSecret: control.eventChainSecret, deployment: row, configurationVersion: version };
    const evidence = { deployment_id: deploymentId, configuration_version_id: configurationVersionId,
      route_fingerprint: approvedRoute, source_revision: config.sourceRevision,
      deployment_version: Number(row.COUNT_VERSION), observed_at: at };
    // Approval leaves both clocks empty. Only activation anchors the full
    // 168-hour clock to the first authoritative observation of forwarding.
    const decision = approving
      ? evaluateApprovalTransition({ ...transition, nowMs: last, evidence: { ...evidence, status: 'ready', handled_count: 0 } })
      : evaluateActivationTransition({ ...transition, nowMs: observedAt, existingEvents: [event],
        evidence: { ...evidence, status: 'route_active', approval_event_key: approvalKey,
          route_readback_fingerprint: fingerprint } });
    const completed = authorizationReceiptRow(decision.event, { ...control, controlBinding: controlBinding(action, command) });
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
    // Recheck the owner and temporary-route windows after the awaited
    // snapshot, immediately before dispatching each write.
    line.assertCurrent?.();
    const claim = await store.insertUnique(receipts, 'EVENT_KEY', prepared,
      Object.keys(prepared).filter(name => prepared[name] !== null));
    check(claim.inserted === true);
    exactReceipt(claim.row, prepared);
    const pending = { ...before, [phase]: claim.row };
    await recheck(pending);
    line.assertCurrent?.();
    const after = await store.conditionalUpdate(deployments, row.ROWID, patch, deploymentCasPredicates(row));
    // Catalyst can omit null timing and stop fields. Normalize only those
    // expected values so a populated field still signals a conflicting write.
    verifyDeploymentPoststate({ APPROVED_START_AT: null, ACTIVATION_EVENT_KEY: null, ACTUAL_START_AT: null,
      EXPIRES_AT: null, STOP_REASON: null, STOPPED_AT: null, ...row }, after, patch);
    await recheck({ ...pending, row: after });
    line.assertCurrent?.();
    await store.conditionalUpdate(receipts, claim.row.ROWID, { STATUS: 'Completed', PROCESSED_AT: completed.PROCESSED_AT },
      { EVENT_KEY: targetKey, STATUS: 'Prepared', RECEIPT_VERSION: 1,
        PAYLOAD_FINGERPRINT: prepared.PAYLOAD_FINGERPRINT });
    const final = await snapshot();
    check(same(final, { ...pending, row: after, [phase]: final[phase] }) && final[phase]?.ROWID === claim.row.ROWID);
    exactReceipt(final[phase], completed);
    return confirm(final, approving ? 'ApprovalRecorded' : 'ActivationRecorded');
  }

  return Object.freeze({ async [recipient ? 'readRecipientSetup' : action](...args) {
    check(recipient ? args.length === 1 && args[0]?.signal instanceof AbortSignal
      && typeof args[0].assertActive === 'function' && typeof args[0].readSelection === 'function'
      && Object.keys(args[0]).sort().join(',') === 'assertActive,readSelection,signal'
      : !args.length);
    try { return await record(args[0]); }
    catch { check(false); }
  } });
}

module.exports = { createActivationRecorder, predecessorReference, verifyVersionOwners };
