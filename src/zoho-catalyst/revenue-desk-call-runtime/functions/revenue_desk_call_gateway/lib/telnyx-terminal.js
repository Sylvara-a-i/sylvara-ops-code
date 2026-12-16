'use strict';

// Private Development composition. These are two independently signed internal
// readbacks, never Telnyx webhook bodies or caller-selected tenant metadata.
const { KeyObject, verify } = require('node:crypto');
const { canonicalJson, sha256 } = require('./analytics-outbox');
const { keyedDigest, publicCorrelationId } = require('./security');
const { invariant } = require('./errors');
const { assertExecutionTimingSupported, isPlainObject } = require('./validation');

const PURPOSE = 'telnyx_free_test_development_v1';
const ADMISSION = ['scope', 'admissionRef', 'sessionRef', 'legRef', 'consentRef', 'decision',
  'consent', 'preConsentMedia', 'consentedAt', 'admittedAt', 'handledCount'];
const TERMINAL = ['admissionDigest', 'sessionRef', 'legRef', 'conversationRef', 'status',
  'connectedAt', 'conversationEndedAt', 'disconnectedAt', 'aiDurationMs'];
const RECEIPT_FIELDS = ['EVENT_KEY', 'RECEIPT_KIND', 'EVENT_TYPE', 'CALL_KEY', 'CORRELATION_ID',
  'DEPLOYMENT_ID', 'PAYLOAD_FINGERPRINT', 'EVENT_DATA_JSON', 'SOURCE_REVISION', 'SOURCE_ENVIRONMENT'];

function requireEvidence(ok) {
  invariant(ok, 'TELNYX_EVIDENCE_HELD', 'Terminal evidence is unavailable or inconsistent.', { httpStatus: 409 });
}

function exact(value, names) {
  requireEvidence(isPlainObject(value) && Object.keys(value).length === names.length
    && names.every(name => Object.hasOwn(value, name)));
}

function digest(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

function stored(text) {
  try { return JSON.parse(text); } catch { requireEvidence(false); }
}

async function signedRead(reader, key, kind, fields, reference, timeoutMs) {
  const controller = new AbortController();
  let timer;
  let rows;
  try {
    rows = await Promise.race([
      new Promise((_, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(); }, timeoutMs);
      }),
      reader(Object.freeze(reference), controller.signal),
    ]);
  } catch {
    requireEvidence(false);
  } finally { clearTimeout(timer); }
  requireEvidence(Array.isArray(rows) && rows.length === 1);
  const record = structuredClone(rows[0]);
  exact(record, ['facts', 'signature']);
  const { facts, signature } = record;
  exact(facts, fields);
  requireEvidence(Object.values(facts).every(value => value === null
    || Number.isSafeInteger(value) || (typeof value === 'string' && value.length <= 64))
    && typeof signature === 'string' && /^[a-f0-9]{128}$/.test(signature)
    && verify(null, Buffer.from(PURPOSE + '/' + kind + '\0' + canonicalJson(facts)),
      key, Buffer.from(signature, 'hex')));
  return facts;
}

function createTerminalReader(input, runtime) {
  const { config, store, now, readDeployment, claimExistingReceipt, mutateClaimedReceipt,
    insertOwnedCall, countHandledCall, nextMutationTimestamp } = runtime;
  const { EVENT_RECEIPT_TABLE: receipts, CANONICAL_CALL_TABLE: calls } = config.tables;
  const { admissionKey, terminalKey, readAdmission, readTerminal, admissionRef } = input;
  const pin = Object.freeze({ ...input.binding });
  exact(pin, ['purpose', 'projectId', 'sourceRevision', 'clientId', 'deploymentId', 'configurationVersionId',
    'journeyId', 'activationEventKey', 'routeEvidenceRef', 'accountRef', 'assistantRef',
    'authorizationRef', 'noticeRef']);
  requireEvidence(config.environment === 'development' && config.mailMode === 'dry_run'
    && Object.values(pin).every(value => typeof value === 'string' && value.length > 0 && value.length <= 128)
    && pin.purpose === PURPOSE && pin.projectId === config.projectId && pin.sourceRevision === config.sourceRevision
    && typeof pin.deploymentId === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/.test(pin.deploymentId)
    && [pin.routeEvidenceRef, pin.accountRef, pin.assistantRef, pin.authorizationRef, pin.noticeRef,
      admissionRef].every(digest)
    && [readAdmission, readTerminal].every(reader => typeof reader === 'function') && readAdmission !== readTerminal
    && [admissionKey, terminalKey].every(key => key instanceof KeyObject && key.type === 'public'
      && key.asymmetricKeyType === 'ed25519') && !admissionKey.equals(terminalKey));
  const scope = sha256(canonicalJson(pin));
  // The activation signer must have explicitly bound this Telnyx scope and
  // its two verifier identities. An empty historical deployment cannot opt in
  // by presenting a valid Retell activation with a matching phone number.
  const signerRefs = [admissionKey, terminalKey].map(key =>
    sha256(key.export({ format: 'der', type: 'spki' })));

  async function approvedDeployment(admission) {
    const { deployment: d, activation } = await readDeployment(pin.deploymentId);
    assertExecutionTimingSupported(d.configuration);
    requireEvidence(d.engagementType === 'free_test' && d.capabilityProfile === 'call_gap_monitor_v1'
      && d.reportReconciliationStatus !== 'Completed'
      && d.approvalEvidenceValidated && d.activationEvidenceValidated && d.clientId === pin.clientId
      && d.configurationVersionId === pin.configurationVersionId && d.activationEventKey === pin.activationEventKey
      && activation.controlBinding.journeyId === pin.journeyId
      && activation.routeReadbackFingerprint === 'readback_' + sha256(JSON.stringify([
        PURPOSE, 'route', d.approvedRouteFingerprint, scope, ...signerRefs,
      ]))
      && admission.consentedAt >= Date.parse(d.actualStartAt) && admission.admittedAt < Date.parse(d.expiresAt)
      && admission.handledCount >= 0 && admission.handledCount < d.callLimit && admission.handledCount <= d.handledCount
      && (d.testStatus === 'Live' ? !d.stoppedAt && !d.stopReason && !d.rollbackClaimActive
        : ['Completed', 'Stopped'].includes(d.testStatus) && admission.admittedAt < Date.parse(d.stoppedAt)));
    return d;
  }

  // Never adopt an existing demo or Retell cohort, even with a matching
  // telephone line. The whole bounded Development partition must agree.
  async function isolated(d) {
    const rows = await store.queryBounded(calls, 'DEPLOYMENT_ID', d.deploymentId, 'UPDATED_AT', 100);
    const group = (kind, limit) => store.queryBounded(receipts, 'DEPLOYMENT_ID', d.deploymentId,
      'RECEIVED_AT', limit, { RECEIPT_KIND: kind });
    // Four rows per call already exceed a single 100-row page on overshoot.
    // Never filter one truncated page in memory to infer absence or ownership.
    const [events, legacy, inbound, ...owners] = await Promise.all([
      group('telnyx_terminal', 100), group('provider_event', 1), group('inbound_resolution', 1),
      group('telnyx_leg', 100), group('telnyx_consent', 100), group('telnyx_conversation', 100),
    ]);
    requireEvidence(rows.length < 100 && events.length < 100 && !legacy.length && !inbound.length
      && events.every(row => stored(row.EVENT_DATA_JSON)?.scope === scope)
      && owners.every(groupRows => groupRows.length < 100 && groupRows.every(owner =>
        owner.STATUS === 'Completed' && stored(owner.EVENT_DATA_JSON)?.scope === scope))
      && rows.every(row => {
        const fact = stored(row.CANONICAL_CALL_JSON);
        if (fact?.schemaVersion !== 3 || fact.provider !== 'telnyx' || fact.scope !== scope
          || fact.callKey !== row.CALL_KEY) return false;
        const linked = proof => proof.CALL_KEY === row.CALL_KEY
          && proof.PAYLOAD_FINGERPRINT === fact.evidenceDigest && proof.CORRELATION_ID === row.CORRELATION_ID;
        return events.filter(linked).length === 1 && owners.every(groupRows => groupRows.filter(linked).length === 1);
      }) && d.countedCallKeys.every(key => rows.some(row => row.CALL_KEY === key)));
  }

  async function settle(...args) {
    requireEvidence(args.length === 0);
    const admission = await signedRead(readAdmission, admissionKey, 'admission', ADMISSION,
      { scope, admissionRef }, config.platformTimeoutMs);
    requireEvidence(admission.scope === scope && admission.admissionRef === admissionRef
      && admission.decision === 'after_hours_admitted' && admission.preConsentMedia === 'isolated'
      && admission.consent === 'full_notice_single_fresh_affirmative'
      && [admission.sessionRef, admission.legRef, admission.consentRef].every(digest)
      && [admission.consentedAt, admission.admittedAt, admission.handledCount].every(Number.isSafeInteger)
      && admission.consentedAt <= admission.admittedAt);
    const admissionDigest = sha256(canonicalJson(admission));
    const terminal = await signedRead(readTerminal, terminalKey, 'terminal', TERMINAL,
      { scope, admissionRef, admissionDigest }, config.platformTimeoutMs);
    const { connectedAt, conversationEndedAt, disconnectedAt, aiDurationMs } = terminal;
    const window = Math.min(conversationEndedAt, disconnectedAt) - connectedAt;
    requireEvidence(terminal.admissionDigest === admissionDigest && terminal.status === 'connected_ended'
      && terminal.sessionRef === admission.sessionRef && terminal.legRef === admission.legRef
      && digest(terminal.conversationRef) && [connectedAt, conversationEndedAt, disconnectedAt].every(Number.isSafeInteger)
      && connectedAt >= admission.admittedAt && window > 0 && Math.max(conversationEndedAt, disconnectedAt) <= now()
      && (aiDurationMs === null || (Number.isSafeInteger(aiDurationMs) && aiDurationMs > 0 && aiDurationMs <= window)));

    const deployment = await approvedDeployment(admission);
    await isolated(deployment);
    // Session and admission each have a distinct unique index. Reserve the
    // other physical identities independently of both, across deployments.
    const seal = (domain, ...values) => keyedDigest(config.eventSecret, PURPOSE + '/' + domain, values);
    const callKey = 'call_' + seal('session', pin.accountRef, admission.sessionRef);
    const eventKey = 'tel_' + seal('admission', pin.accountRef, admissionRef);
    const correlationId = publicCorrelationId(config.eventSecret, [PURPOSE, callKey]);
    const evidence = canonicalJson({ scope, admissionDigest, terminalDigest: sha256(canonicalJson(terminal)) });
    const at = new Date(now()).toISOString();
    const receipt = {
      EVENT_KEY: eventKey, RECEIPT_KIND: 'telnyx_terminal', EVENT_TYPE: 'connected_ended', CALL_KEY: callKey,
      CORRELATION_ID: correlationId, DEPLOYMENT_ID: deployment.deploymentId, EVENT_DATA_JSON: evidence,
      PAYLOAD_FINGERPRINT: seal('evidence', evidence), SOURCE_ENVIRONMENT: config.environment,
      SOURCE_REVISION: config.sourceRevision, STATUS: 'Pending', RECEIPT_VERSION: 1, ATTEMPT_COUNT: 0,
      RECEIVED_AT: at, PROCESSED_AT: null, NEXT_ATTEMPT_AT: null, LAST_ERROR_CODE: null,
      JOB_REFERENCE: null, ENQUEUED_AT: null, LEASE_TOKEN: null, LEASE_EXPIRES_AT: null,
    };
    const owners = [['leg', admission.legRef], ['consent', admission.consentRef],
      ['conversation', terminal.conversationRef]].map(([kind, ref]) => ({
      ...receipt, EVENT_KEY: 'tel_' + seal(kind, pin.accountRef, ref),
      RECEIPT_KIND: 'telnyx_' + kind, EVENT_TYPE: kind + '_owner',
      STATUS: 'Completed', PROCESSED_AT: at, ATTEMPT_COUNT: 1,
    }));
    const matches = (row, expected = receipt) => RECEIPT_FIELDS.every(column => row?.[column] === expected[column]);
    const find = key => store.unique(receipts, 'EVENT_KEY', key);
    async function verifyOwners(allowMissing = false) {
      const rows = await Promise.all(owners.map(owner => find(owner.EVENT_KEY)));
      rows.forEach((row, i) => requireEvidence((allowMissing && row === null)
        || (matches(row, owners[i]) && row.STATUS === 'Completed' && Number(row.RECEIPT_VERSION) === 1)));
      return owners.filter((_, i) => rows[i] === null);
    }
    // Keep AI time independent of the carrier window. Never pass these facts
    // through the Retell duration, analysis, notification or billing contracts.
    const canonical = {
      schemaVersion: 3, provider: 'telnyx', scope, callKey, correlationId,
      clientId: deployment.clientId, deploymentId: deployment.deploymentId,
      configurationVersionId: deployment.configurationVersionId, configurationVersion: deployment.configurationVersion,
      engagementType: deployment.engagementType, capabilityProfile: deployment.capabilityProfile,
      bindingId: deployment.bindingId, bindingVersion: deployment.bindingVersion,
      numberLookupHash: deployment.numberLookupHash, coverageMode: deployment.coverageMode,
      evidenceDigest: receipt.PAYLOAD_FINGERPRINT, admissionDigest,
      startedAt: new Date(connectedAt).toISOString(), endedAt: new Date(disconnectedAt).toISOString(),
      connectedWindowMs: window, aiDurationMs, callStatus: 'ended', outcome: 'unresolved',
    };
    function checkCall(row) {
      requireEvidence(row?.CALL_KEY === callKey && row.CORRELATION_ID === correlationId
        && row.DEPLOYMENT_ID === pin.deploymentId && row.CLIENT_ID === pin.clientId
        && row.CONFIGURATION_VERSION_ID === pin.configurationVersionId
        && row.CONFIGURATION_VERSION === deployment.configurationVersion
        && row.BINDING_ID === deployment.bindingId && Number(row.BINDING_VERSION) === deployment.bindingVersion
        && row.ENGAGEMENT_TYPE === deployment.engagementType && row.CAPABILITY_PROFILE === deployment.capabilityProfile
        && row.SOURCE_REVISION === config.sourceRevision && row.SOURCE_ENVIRONMENT === 'development'
        && row.CANONICAL_CALL_JSON === JSON.stringify(canonical) && row.STARTED_AT === canonical.startedAt
        && row.ENDED_AT === canonical.endedAt && row.OUTCOME === 'unresolved' && row.NOTIFICATION_STATE === null
        && row.PROCESSING_STATE === 'AwaitingAnalysis' && typeof row.HANDLED_RECORDED === 'boolean');
    }
    const existing = await store.unique(calls, 'CALL_KEY', callKey);
    if (existing) checkCall(existing);
    const prior = await find(eventKey);
    requireEvidence(!prior || matches(prior));
    const missing = await verifyOwners(!existing && prior?.STATUS !== 'Completed');
    if (!prior) await store.insertUnique(receipts, 'EVENT_KEY', receipt, RECEIPT_FIELDS);
    const saved = await find(eventKey);
    requireEvidence(matches(saved));
    const claim = await claimExistingReceipt(eventKey, saved);
    if (claim.terminal) {
      if (claim.terminal.status !== 'Completed') return claim.terminal;
    } else {
      requireEvidence(matches(claim.row));
      for (const owner of missing) {
        try {
          await store.insertUnique(receipts, 'EVENT_KEY', owner, RECEIPT_FIELDS);
        } catch {
          // A lost response can only be resolved by reading this exact owner.
          requireEvidence(matches(await find(owner.EVENT_KEY), owner));
        }
      }
      await verifyOwners();
      // A scan, operator stop or a competing claim may have advanced the test
      // during reservations. Unfinished terminals must hold report settlement.
      await approvedDeployment(admission);
      checkCall(await insertOwnedCall(canonical, { deployment, correlationId }, 'AwaitingAnalysis', at));
      checkCall(await store.unique(calls, 'CALL_KEY', callKey));
      await verifyOwners();
      const leased = await find(eventKey);
      requireEvidence(matches(leased) && leased.STATUS === 'Processing' && typeof claim.workerToken === 'string'
        && claim.workerToken.length > 0 && claim.workerToken === leased.LEASE_TOKEN
        && Date.parse(leased.LEASE_EXPIRES_AT) > now());
      await countHandledCall(callKey, deployment, admission.admittedAt);
      await store.mutate(calls, 'CALL_KEY', callKey, 'CALL_VERSION', row => {
        checkCall(row);
        return row.HANDLED_RECORDED ? null : { HANDLED_RECORDED: true,
          UPDATED_AT: nextMutationTimestamp(row.UPDATED_AT, new Date(now()).toISOString()) };
      });
      await mutateClaimedReceipt(eventKey, claim.workerToken, row => {
        requireEvidence(matches(row));
        return { STATUS: 'Completed', PROCESSED_AT: new Date(now()).toISOString(), LEASE_EXPIRES_AT: null };
      });
    }
    const actual = await store.unique(calls, 'CALL_KEY', callKey);
    checkCall(actual);
    await verifyOwners();
    const current = await find(eventKey);
    requireEvidence(matches(current) && current.STATUS === 'Completed' && actual.HANDLED_RECORDED
      && (await approvedDeployment(admission)).countedCallKeys.includes(callKey));
    return Object.freeze({ status: 'ConnectedIntakeHeld', duplicate: Boolean(claim.terminal) });
  }
  return Object.freeze({ settle });
}

module.exports = { createTerminalReader };
