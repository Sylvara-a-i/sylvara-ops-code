'use strict';

// Private Development composition. These are two independently signed internal
// readbacks, never Telnyx webhook bodies or caller-selected tenant metadata.
const { KeyObject, randomUUID, verify } = require('node:crypto');
const { canonicalJson, sha256 } = require('./analytics-outbox');
const { keyedDigest, publicCorrelationId } = require('./security');
const { invariant } = require('./errors');
const { assertExecutionTimingSupported, assertNotificationHandoffReady, isPlainObject } = require('./validation');

const PURPOSE = 'telnyx_free_test_development_v1';
const ADMISSION = ['scope', 'admissionRef', 'sessionRef', 'legRef', 'consentRef', 'decision',
  'consent', 'preConsentMedia', 'consentedAt', 'admittedAt', 'handledCount'];
const TERMINAL = ['admissionDigest', 'admissionSeal', 'sessionRef', 'legRef', 'conversationRef', 'status',
  'connectedAt', 'conversationEndedAt', 'disconnectedAt', 'aiDurationMs'];
const RECEIPT_FIELDS = ['EVENT_KEY', 'RECEIPT_KIND', 'EVENT_TYPE', 'CALL_KEY', 'CORRELATION_ID',
  'DEPLOYMENT_ID', 'PAYLOAD_FINGERPRINT', 'EVENT_DATA_JSON', 'SOURCE_REVISION', 'SOURCE_ENVIRONMENT'];

function requireEvidence(ok) {
  invariant(ok, 'TELNYX_EVIDENCE_HELD', 'Telnyx evidence is unavailable or inconsistent.', { httpStatus: 409 });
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
  const { config, store, now, activeAt, readDeployment, claimExistingReceipt, mutateClaimedReceipt,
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
    && runtime.isTelnyxDeployment(pin.deploymentId) && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/.test(pin.deploymentId)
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

  const seal = (domain, ...values) => keyedDigest(config.eventSecret, PURPOSE + '/' + domain, values);
  const keyFor = (kind, ref) => 'tel_' + seal(kind, pin.accountRef, ref);
  const find = key => store.unique(receipts, 'EVENT_KEY', key);
  const matches = (row, expected) => RECEIPT_FIELDS.every(column => row?.[column] === expected[column]);
  const ownerKinds = ['session', 'leg', 'consent'];

  function receipt(binding, kind, key, data, at) {
    const terminal = kind === 'terminal';
    const evidence = canonicalJson(data);
    return {
      EVENT_KEY: key, RECEIPT_KIND: 'telnyx_' + kind,
      EVENT_TYPE: terminal ? 'connected_ended' : kind === 'admission' ? 'admitted' : kind + '_owner',
      CALL_KEY: binding.callKey, CORRELATION_ID: binding.correlationId, DEPLOYMENT_ID: pin.deploymentId,
      EVENT_DATA_JSON: evidence, PAYLOAD_FINGERPRINT: seal('evidence', evidence),
      SOURCE_ENVIRONMENT: config.environment, SOURCE_REVISION: config.sourceRevision,
      STATUS: terminal ? 'Pending' : 'Completed', RECEIPT_VERSION: 1, ATTEMPT_COUNT: terminal ? 0 : 1,
      RECEIVED_AT: at, PROCESSED_AT: terminal ? null : at, NEXT_ATTEMPT_AT: null, LAST_ERROR_CODE: null,
      JOB_REFERENCE: null, ENQUEUED_AT: null, LEASE_TOKEN: null, LEASE_EXPIRES_AT: null,
    };
  }

  function immutable(row, expected) {
    requireEvidence(matches(row, expected) && row.STATUS === 'Completed' && Number(row.RECEIPT_VERSION) === 1
      && Number(row.ATTEMPT_COUNT) === 1 && /^[1-9][0-9]*$/.test(String(row.ROWID))
      && row.PROCESSED_AT === row.RECEIVED_AT && Number.isFinite(Date.parse(row.PROCESSED_AT)));
    return row;
  }

  async function reserve(expected) {
    try {
      await store.insertUnique(receipts, 'EVENT_KEY', expected, RECEIPT_FIELDS);
    } catch {
      // A lost reply and an ownership conflict both require independent readback.
    }
    return immutable(await find(expected.EVENT_KEY), expected);
  }

  async function readEntry() {
    const admission = await signedRead(readAdmission, admissionKey, 'admission', ADMISSION,
      { scope, admissionRef }, config.platformTimeoutMs);
    requireEvidence(admission.scope === scope && admission.admissionRef === admissionRef
      && admission.decision === 'after_hours_admitted' && admission.preConsentMedia === 'isolated'
      && admission.consent === 'full_notice_single_fresh_affirmative'
      && [admission.sessionRef, admission.legRef, admission.consentRef].every(digest)
      && [admission.consentedAt, admission.admittedAt, admission.handledCount].every(Number.isSafeInteger)
      && admission.consentedAt <= admission.admittedAt && admission.admittedAt <= now());
    const callKey = 'call_' + seal('session', pin.accountRef, admission.sessionRef);
    return { admission, admissionDigest: sha256(canonicalJson(admission)), callKey,
      correlationId: publicCorrelationId(config.eventSecret, [PURPOSE, callKey]),
      ownerKeys: ownerKinds.map(kind => keyFor(kind, admission[kind + 'Ref'])),
      proofKey: keyFor('admission-proof', admissionRef) };
  }

  async function live(entry) {
    const d = await approvedDeployment(entry.admission);
    const at = now();
    activeAt(d, at);
    assertNotificationHandoffReady(d.configuration, { now: at });
    requireEvidence(d.handledCount === entry.admission.handledCount && at >= entry.admission.admittedAt
      && at - entry.admission.admittedAt <= config.maxSignatureAgeMs);
    return d;
  }

  // Bind the durable creation time and every unique row into the admission.
  // Neither a partial reservation nor an older terminal-only cohort proves it.
  function proofData(entry, owners, committedAt) {
    const nonce = stored(owners[0]?.EVENT_DATA_JSON)?.nonce;
    const observedAt = owners[0]?.RECEIVED_AT;
    requireEvidence(digest(nonce) && Date.parse(observedAt) >= entry.admission.admittedAt
      && Date.parse(observedAt) <= Date.parse(committedAt) && Date.parse(committedAt) <= now());
    const data = { scope, admissionDigest: entry.admissionDigest, observedAt, nonce };
    const identities = ownerKinds.map((kind, i) => {
      const row = immutable(owners[i], receipt(entry, kind, entry.ownerKeys[i], data, observedAt));
      requireEvidence(row.RECEIVED_AT === observedAt);
      return row.ROWID;
    });
    return { ...data, committedAt, owners: seal('owners', ...identities) };
  }

  async function original(entry, deployment) {
    const [proof, ...owners] = await Promise.all([entry.proofKey, ...entry.ownerKeys].map(find));
    const at = proof?.PROCESSED_AT;
    const data = proofData(entry, owners, at);
    immutable(proof, receipt(entry, 'admission', entry.proofKey, data, at));
    const committedAt = Date.parse(at);
    requireEvidence(committedAt < Date.parse(deployment.expiresAt)
      && (!deployment.stoppedAt || committedAt < Date.parse(deployment.stoppedAt)));
    return { committedAt, admissionSeal: seal('committed', proof.ROWID, proof.PAYLOAD_FINGERPRINT) };
  }

  // Never adopt an existing demo or Retell cohort, even with a matching
  // telephone line. The whole bounded Development partition must agree.
  async function isolated(d, admitting = false) {
    const rows = await store.queryBounded(calls, 'DEPLOYMENT_ID', d.deploymentId, 'UPDATED_AT', 100);
    const group = (kind, limit) => store.queryBounded(receipts, 'DEPLOYMENT_ID', d.deploymentId,
      'RECEIVED_AT', limit, { RECEIPT_KIND: kind });
    // One page of receipts can truncate even before the 25th connected call.
    const [legacy, inbound, events, conversations, proofs, ...owners] = await Promise.all([
      group('provider_event', 1), group('inbound_resolution', 1), group('telnyx_terminal', 100),
      group('telnyx_conversation', 100), group('telnyx_admission', 100),
      ...ownerKinds.map(kind => group('telnyx_' + kind, 100)),
    ]);
    requireEvidence(rows.length < 100 && !legacy.length && !inbound.length
      && [events, conversations, proofs, ...owners].every(groupRows => groupRows.length < 100
        && groupRows.every(row => row.SOURCE_ENVIRONMENT === config.environment
          && row.SOURCE_REVISION === config.sourceRevision && stored(row.EVENT_DATA_JSON)?.scope === scope
          && row.PAYLOAD_FINGERPRINT === seal('evidence', row.EVENT_DATA_JSON)
          && (groupRows === events || row.STATUS === 'Completed')))
      && rows.every(row => {
        const fact = stored(row.CANONICAL_CALL_JSON);
        if (fact?.schemaVersion !== 3 || fact.provider !== 'telnyx' || fact.scope !== scope
          || fact.callKey !== row.CALL_KEY || row.SOURCE_REVISION !== config.sourceRevision
          || row.SOURCE_ENVIRONMENT !== config.environment || row.CLIENT_ID !== pin.clientId
          || row.CONFIGURATION_VERSION_ID !== pin.configurationVersionId
          || (admitting && row.HANDLED_RECORDED !== true)
          || (row.HANDLED_RECORDED && !d.countedCallKeys.includes(row.CALL_KEY))) return false;
        const linked = proof => proof.CALL_KEY === row.CALL_KEY && proof.CORRELATION_ID === row.CORRELATION_ID
          && stored(proof.EVENT_DATA_JSON).admissionDigest === fact.admissionDigest;
        return [proofs, ...owners].every(groupRows => groupRows.filter(linked).length === 1)
          && [events, conversations].every(groupRows => groupRows.filter(proof =>
            linked(proof) && proof.PAYLOAD_FINGERPRINT === fact.evidenceDigest).length === 1);
      }) && d.countedCallKeys.every(key => rows.some(row => row.CALL_KEY === key)));
  }

  async function admit(...args) {
    requireEvidence(args.length === 0);
    const entry = await readEntry();
    const d = await live(entry);
    await isolated(d, true);
    const existing = await Promise.all([entry.proofKey, ...entry.ownerKeys].map(find));
    const duplicate = existing.some(Boolean);
    if (!duplicate) {
      // Publish a session marker first. A crash here keeps even a zero-call
      // report open. Another process must never fill in partial reservations.
      const observedAt = new Date(now()).toISOString();
      const data = { scope, admissionDigest: entry.admissionDigest, observedAt, nonce: sha256(randomUUID()) };
      for (const [i, kind] of ownerKinds.entries()) {
        await reserve(receipt(entry, kind, entry.ownerKeys[i], data, observedAt));
      }
      const owners = await Promise.all(entry.ownerKeys.map(find));
      requireEvidence((await readEntry()).admissionDigest === entry.admissionDigest);
      await isolated(await live(entry), true);
      await live(entry);
      const committedAt = new Date(now()).toISOString();
      const proof = proofData(entry, owners, committedAt);
      requireEvidence(proof.nonce === data.nonce);
      await reserve(receipt(entry, 'admission', entry.proofKey, proof, committedAt));
    }
    const { admissionSeal } = await original(entry, d);
    requireEvidence((await readEntry()).admissionDigest === entry.admissionDigest);
    await live(entry);
    return Object.freeze({ status: 'AdmissionRecorded', duplicate, admissionSeal });
  }

  async function settle(...args) {
    requireEvidence(args.length === 0);
    const entry = await readEntry();
    const { admission, admissionDigest, callKey, correlationId } = entry;
    const deployment = await approvedDeployment(admission);
    const { committedAt, admissionSeal } = await original(entry, deployment);
    // The independent connection record must already carry the admission
    // seal. Never supply it as a lookup parameter to the terminal signer.
    const terminal = await signedRead(readTerminal, terminalKey, 'terminal', TERMINAL,
      { scope, admissionRef, admissionDigest }, config.platformTimeoutMs);
    const { connectedAt, conversationEndedAt, disconnectedAt, aiDurationMs } = terminal;
    const window = Math.min(conversationEndedAt, disconnectedAt) - connectedAt;
    requireEvidence(terminal.admissionDigest === admissionDigest && terminal.admissionSeal === admissionSeal
      && terminal.status === 'connected_ended'
      && terminal.sessionRef === admission.sessionRef && terminal.legRef === admission.legRef
      && digest(terminal.conversationRef) && [connectedAt, conversationEndedAt, disconnectedAt].every(Number.isSafeInteger)
      && connectedAt >= committedAt && window > 0 && Math.max(conversationEndedAt, disconnectedAt) <= now()
      && (aiDurationMs === null || (Number.isSafeInteger(aiDurationMs) && aiDurationMs > 0 && aiDurationMs <= window)));

    async function verifyAdmission() {
      requireEvidence((await readEntry()).admissionDigest === admissionDigest);
      const current = await approvedDeployment(admission);
      requireEvidence((await original(entry, current)).admissionSeal === admissionSeal);
      return current;
    }
    await isolated(await verifyAdmission());
    const eventKey = keyFor('admission', admissionRef);
    const evidence = { scope, admissionDigest, admissionSeal, terminalDigest: sha256(canonicalJson(terminal)) };
    const at = new Date(now()).toISOString();
    const event = receipt(entry, 'terminal', eventKey, evidence, at);
    const conversation = receipt(entry, 'conversation', keyFor('conversation', terminal.conversationRef), evidence, at);
    async function verifyConversation() {
      immutable(await find(conversation.EVENT_KEY), conversation);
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
      evidenceDigest: event.PAYLOAD_FINGERPRINT, admissionDigest,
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
    const owner = await find(conversation.EVENT_KEY);
    requireEvidence(!prior || matches(prior, event));
    if (owner || existing || prior?.STATUS === 'Completed') immutable(owner, conversation);
    if (!prior) await store.insertUnique(receipts, 'EVENT_KEY', event, RECEIPT_FIELDS);
    const saved = await find(eventKey);
    requireEvidence(matches(saved, event));
    const claim = await claimExistingReceipt(eventKey, saved);
    if (claim.terminal) {
      if (claim.terminal.status !== 'Completed') return claim.terminal;
    } else {
      requireEvidence(matches(claim.row, event));
      if (!owner) await reserve(conversation);
      await verifyConversation();
      await verifyAdmission();
      checkCall(await insertOwnedCall(canonical, { deployment, correlationId }, 'AwaitingAnalysis', at));
      checkCall(await store.unique(calls, 'CALL_KEY', callKey));
      const currentDeployment = await verifyAdmission();
      await isolated(currentDeployment);
      await verifyConversation();
      const leased = await find(eventKey);
      requireEvidence(matches(leased, event) && leased.STATUS === 'Processing' && typeof claim.workerToken === 'string'
        && claim.workerToken.length > 0 && claim.workerToken === leased.LEASE_TOKEN
        && Date.parse(leased.LEASE_EXPIRES_AT) > now());
      await countHandledCall(callKey, currentDeployment, committedAt);
      await store.mutate(calls, 'CALL_KEY', callKey, 'CALL_VERSION', row => {
        checkCall(row);
        return row.HANDLED_RECORDED ? null : { HANDLED_RECORDED: true,
          UPDATED_AT: nextMutationTimestamp(row.UPDATED_AT, new Date(now()).toISOString()) };
      });
      await mutateClaimedReceipt(eventKey, claim.workerToken, row => {
        requireEvidence(matches(row, event));
        return { STATUS: 'Completed', PROCESSED_AT: new Date(now()).toISOString(), LEASE_EXPIRES_AT: null };
      });
    }
    const actual = await store.unique(calls, 'CALL_KEY', callKey);
    checkCall(actual);
    await verifyConversation();
    const current = await find(eventKey);
    requireEvidence(matches(current, event) && current.STATUS === 'Completed' && actual.HANDLED_RECORDED
      && (await verifyAdmission()).countedCallKeys.includes(callKey));
    return Object.freeze({ status: 'ConnectedIntakeHeld', duplicate: Boolean(claim.terminal) });
  }
  return Object.freeze({ admit, settle });
}

module.exports = { createTerminalReader };
