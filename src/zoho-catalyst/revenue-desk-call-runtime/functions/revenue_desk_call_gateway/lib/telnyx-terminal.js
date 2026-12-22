'use strict';

// Private Development composition. These are two independently signed internal
// readbacks, never Telnyx webhook bodies or caller-selected tenant metadata.
const { KeyObject, randomUUID, verify } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { canonicalJson, sha256, callFact, deploymentFact, finalTestResultFact, opaqueKeys,
  normalizeFactTimestamps, createOutboxRow, readOutboxOwnership } = require('./analytics-outbox');
const { buildCrmReportSummary, buildCrmReportOperation, crmReportSourceSet, reportSummaryIdentity,
  REPORT_SUMMARY_ACTION } = require('./crm-report-outbox');
const { STOP_REASON_TO_CRM, ROLLBACK_CONTROL_REASON_TO_CRM } = require('./contracts');
const { verifiedIntake, verifiedDisposition, projection } = require('./telnyx-intake');
const { officeDraft } = require('./telnyx-office');
const { keyedDigest, publicCorrelationId } = require('./security');
const { invariant, RevenueDeskError } = require('./errors');
const { assertStoppedReportEvidence } = require('./route-control-service');
const { APPROVED_TABLES } = require('./config');
const { TELNYX_REPORT_GROUPS } = require('./catalyst-store');
const { createPilotConnections } = require('./pilot-connections');
const { beginLineAttempt } = require('./contractor-line-attempt');
const { assertExecutionTimingSupported, assertNotificationHandoffReady, isPlainObject } = require('./validation');

const PURPOSE = 'telnyx_free_test_development_v1';
const DISCONNECTED = 'disconnected_before_connection';
const JOURNAL_LIMIT = 100; // A full page cannot prove completeness.
// Keep the exact verified cohort out of receipts and out of serializable
// results. Only a successful, in-process final read can provide this proof.
const privateCohorts = new WeakMap();
const preparedChecks = new WeakMap();

// A review result cannot be serialized into a send instruction. Only this
// process can release its private content, after one last independent check.
const officeDrafts = new WeakMap();

function takeOfficeContext(result) {
  const context = officeDrafts.get(result);
  requireEvidence(context);
  officeDrafts.delete(result);
  return context;
}

async function takeOfficeDraft(result) {
  const { verifyDraft, message } = takeOfficeContext(result);
  await verifyDraft();
  return message;
}

// Only the original private terminal reader can create this capability.
// A copied draft or a fabricated context cannot use the transport.
const officeSends = new WeakSet();

function consumeOfficeSend(context) {
  requireEvidence(officeSends.delete(context));
}

async function dispatchOfficeDraft(result, settings) {
  const context = takeOfficeContext(result);
  officeSends.add(context);
  return require('./telnyx-office-mail').dispatch(context, settings);
}

// A final insert can wait on SDK login. Recheck the exact original sources
// under that transport's deadline without granting any reviewer a writer.
async function recheckPreparedFinal(result) {
  const check = preparedChecks.get(result);
  requireEvidence(check);
  preparedChecks.delete(result);
  await check();
}

function takeTelnyxDraftCohort(result) {
  const cohort = privateCohorts.get(result);
  requireEvidence(cohort);
  privateCohorts.delete(result);
  return cohort;
}

const ADMISSION = ['scope', 'admissionRef', 'sessionRef', 'legRef', 'consentRef', 'decision',
  'consent', 'preConsentMedia', 'consentedAt', 'admittedAt', 'handledCount'];
const TERMINAL = ['admissionDigest', 'admissionSeal', 'sessionRef', 'legRef', 'conversationRef', 'status',
  'connectedAt', 'conversationEndedAt', 'disconnectedAt', 'aiDurationMs'];
const INVENTORY = ['scope', 'challenge', 'stoppedAt', 'stopReason', 'status', 'observedAt', 'count', 'entriesDigest'];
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

function noRequest(intake) {
  return stored(intake.EVENT_DATA_JSON)?.noRequest === true;
}

function analysisStatus(intake) {
  return noRequest(intake) ? 'DispositionVerifiedReportHeld' : 'IntakeVerifiedReportHeld';
}

function timestamp(value) {
  const ms = Date.parse(value);
  requireEvidence(Number.isFinite(ms) && new Date(ms).toISOString() === value);
  return ms;
}

function flatFacts(facts, fields) {
  exact(facts, fields);
  requireEvidence(Object.values(facts).every(value => value === null
    || Number.isSafeInteger(value) || (typeof value === 'string' && value.length <= 64)));
}

async function boundedRead(operation, timeoutMs) {
  const controller = new AbortController();
  let timer;
  try {
    return await Promise.race([
      new Promise((_, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(); }, timeoutMs);
      }),
      operation(controller.signal),
    ]);
  } catch {
    requireEvidence(false);
  } finally { clearTimeout(timer); }
}

async function signedRead(reader, key, kind, fields, reference, timeoutMs, entryFields = null) {
  const record = await boundedRead(async signal => {
    const rows = await reader(Object.freeze(reference), signal);
    requireEvidence(Array.isArray(rows) && rows.length === 1);
    if (entryFields) requireEvidence(Array.isArray(rows[0]?.entries) && rows[0].entries.length < JOURNAL_LIMIT);
    return structuredClone(rows[0]);
  }, timeoutMs);
  exact(record, entryFields ? ['facts', 'signature', 'entries'] : ['facts', 'signature']);
  const { facts, signature, entries } = record;
  flatFacts(facts, fields);
  requireEvidence(typeof signature === 'string' && /^[a-f0-9]{128}$/.test(signature)
    && verify(null, Buffer.from(PURPOSE + '/' + kind + '\0' + canonicalJson(facts)),
      key, Buffer.from(signature, 'hex')));
  if (!entryFields) return facts;
  // Each journal signs its entire ordered inventory, including a true empty
  // result. A list from the caller or a truncated read is never the inventory.
  requireEvidence(Array.isArray(entries) && entries.length < JOURNAL_LIMIT && facts.count === entries.length);
  for (const entry of entries) flatFacts(entry, entryFields);
  requireEvidence(facts.entriesDigest === sha256(JSON.stringify(entries.map(entry => sha256(canonicalJson(entry))))));
  return { facts, entries };
}

function createTerminalReader(input, runtime) {
  const { config, store, now, activeAt, readDeployment, claimExistingReceipt, mutateClaimedReceipt,
    insertOwnedCall, countHandledCall, nextMutationTimestamp } = runtime;
  const { EVENT_RECEIPT_TABLE: receipts, CANONICAL_CALL_TABLE: calls } = config.tables;
  const { admissionKey, terminalKey, readAdmission, readTerminal, readConnection, admissionRef } = input;
  const { readAdmissionInventory, readTerminalInventory, readCompleteScope, readSettledSources } = input;
  const phase = ['staging', 'approval', 'recipient', 'activation', 'reportOrigin'].find(name => Object.hasOwn(input, name));
  if (phase) {
    admissionFields(input, ['binding', 'admissionKey', 'terminalKey', phase]);
    const fields = {
      staging: ['numberLookupHash', 'idempotencyKey'],
      approval: ['operatorIdHash', 'operatorVerificationSecret', 'readIntent', 'idempotencyKey'],
      recipient: ['operatorIdHash'],
      reportOrigin: ['operatorIdHash'],
      activation: ['operatorIdHash', 'operatorVerificationSecret', 'readIntent'],
    };
    admissionFields(input[phase], ['operatorKey', 'observerKey', 'originalRoute', 'reader',
      ...(phase === 'reportOrigin' ? [] : ['readAuthorization', 'readRoute']), ...fields[phase]]);
    admissionFields(input[phase].reader, ['unique', 'queryBounded']);
    if (phase === 'recipient' || phase === 'reportOrigin') admissionFields(store, ['unique']);
  }
  const stopOnly = Object.hasOwn(input, 'operatorKey');
  if (stopOnly) exact(input, ['binding', 'admissionKey', 'terminalKey', 'operatorKey',
    'observerKey', 'originalRoute', 'readStop', 'readRestoration']);
  const cutoffOnly = Object.hasOwn(input, 'automaticCutoff');
  const includeManualRestoration = Object.hasOwn(input, 'includeManualRestoration');
  if (includeManualRestoration) {
    requireEvidence(Object.getOwnPropertyDescriptor(input, 'includeManualRestoration').value === true);
  }
  if (cutoffOnly) {
    admissionFields(input, ['binding', 'admissionKey', 'terminalKey', 'automaticCutoff',
      ...(includeManualRestoration ? ['includeManualRestoration'] : [])]);
    admissionFields(input.automaticCutoff, ['operatorKey', 'observerKey', 'originalRoute']);
  }
  const handlingOnly = Object.hasOwn(input, 'cutoffHandling');
  if (handlingOnly) {
    admissionFields(input, ['binding', 'admissionKey', 'terminalKey', 'cutoffHandling']);
    admissionFields(input.cutoffHandling, ['operatorKey', 'observerKey', 'originalRoute', 'readRestoration']);
  }
  const compareSources = Object.hasOwn(input, 'readCompleteScope');
  const verifySettlement = Object.hasOwn(input, 'readSettledSources');
  if (verifySettlement) requireEvidence(compareSources && typeof readSettledSources === 'function'
    && ![readAdmissionInventory, readTerminalInventory, readCompleteScope].includes(readSettledSources));
  const prepareFinal = Object.hasOwn(input, 'prepareForSettlementDigest');
  const expectedSettlement = input.prepareForSettlementDigest;
  if (prepareFinal) requireEvidence(verifySettlement && digest(expectedSettlement));
  const reconcileFinal = Object.hasOwn(input, 'reconcileForFinalSourceDigest');
  const inspectImport = Object.hasOwn(input, 'inspectForFinalSourceDigest');
  const withFinal = inspectImport || reconcileFinal;
  const expectedFinal = inspectImport ? input.inspectForFinalSourceDigest : input.reconcileForFinalSourceDigest;
  const { readCrmProjection } = input;
  if (reconcileFinal) requireEvidence(verifySettlement && !prepareFinal && digest(expectedFinal)
    && typeof readCrmProjection === 'function'
    && ![readAdmissionInventory, readTerminalInventory, readCompleteScope, readSettledSources].includes(readCrmProjection));
  const prepareSources = Object.hasOwn(input, 'prepareForInventoryDigest');
  const expectedInventory = input.prepareForInventoryDigest;
  if (prepareSources) requireEvidence(!compareSources && digest(expectedInventory));
  const inventoryOnly = compareSources || prepareSources
    || readAdmissionInventory !== undefined || readTerminalInventory !== undefined;
  const automaticOnly = Object.hasOwn(input, 'automaticRestoration');
  const manual = Object.hasOwn(input, 'manualRestoration');
  if (manual) requireEvidence(inventoryOnly && !automaticOnly);
  const restoration = automaticOnly ? input.automaticRestoration : input.manualRestoration;
  const enqueue = Object.hasOwn(input, 'enqueueForInventoryDigest');
  const { enqueueForInventoryDigest, authorize, reserveBatch } = input;
  if (enqueue) requireEvidence((automaticOnly || manual) && !compareSources && !prepareSources
    && digest(enqueueForInventoryDigest)
    && typeof authorize === 'function' && typeof store.verifyTelnyxOutbox === 'function'
    && (!Object.hasOwn(input, 'reserveBatch') || (typeof reserveBatch === 'function' && reserveBatch !== authorize))
    && config.tables.ANALYTICS_OUTBOX_TABLE === APPROVED_TABLES.ANALYTICS_OUTBOX_TABLE
    && Object.isFrozen(config) && Object.isFrozen(config.tables));
  if (inspectImport) requireEvidence((automaticOnly || manual) && verifySettlement && !prepareFinal
    && !reconcileFinal && digest(expectedFinal));
  if (automaticOnly) requireEvidence(inventoryOnly && (!compareSources || withFinal) && !prepareSources);
  if (automaticOnly || manual) exact(restoration, ['operatorKey', 'observerKey', 'originalRoute', 'readRestoration']);
  const intakeOnly = ['readIntake', 'readConfirmation', 'postalSnapshot'].some(name => Object.hasOwn(input, name));
  const dispositionOnly = ['readDisposition', 'readDispositionConfirmation'].some(name => Object.hasOwn(input, name));
  const office = Object.hasOwn(input, 'readOfficeRequest');
  const delivery = Object.hasOwn(input, 'officeReceipt');
  if (delivery) {
    admissionFields(input, ['binding', 'admissionKey', 'terminalKey', 'admissionRef',
      'readAdmission', 'readTerminal', 'officeReceipt']);
    requireEvidence(input.binding?.requestKindRequired === true);
  }
  const readOfficeRequest = input.readOfficeRequest;
  if (office) requireEvidence(intakeOnly && !dispositionOnly && typeof readOfficeRequest === 'function'
    && typeof store.hasTelnyxAdmissionBlocker === 'function'
    && input.binding?.requestKindRequired === true);
  let intakeReaders;
  if (intakeOnly || dispositionOnly) {
    const [source, reviewer] = dispositionOnly
      ? ['readDisposition', 'readDispositionConfirmation'] : ['readIntake', 'readConfirmation'];
    exact(input, ['binding', 'admissionKey', 'terminalKey', 'admissionRef', 'readAdmission', 'readTerminal', source, reviewer,
      ...(!dispositionOnly && Object.hasOwn(input, 'postalSnapshot') ? ['postalSnapshot'] : []),
      ...(office ? ['readOfficeRequest'] : [])]);
    intakeReaders = Object.freeze({ admissionKey, terminalKey, [source]: input[source], [reviewer]: input[reviewer],
      postalSnapshot: input.postalSnapshot });
    const readers = [readAdmission, readTerminal, intakeReaders[source], intakeReaders[reviewer]];
    requireEvidence(!inventoryOnly && readers.every(reader => typeof reader === 'function') && new Set(readers).size === 4);
    if (office) requireEvidence(!readers.includes(readOfficeRequest));
  }
  if (inventoryOnly) exact(input, ['binding', 'admissionKey', 'terminalKey',
    'readAdmissionInventory', 'readTerminalInventory', ...(compareSources ? ['readCompleteScope'] : []),
    ...(automaticOnly ? ['automaticRestoration'] : []),
    ...(manual ? ['manualRestoration'] : []),
    ...(enqueue ? ['enqueueForInventoryDigest', 'authorize'] : []),
    ...(enqueue && Object.hasOwn(input, 'reserveBatch') ? ['reserveBatch'] : []),
    ...(verifySettlement ? ['readSettledSources'] : []),
    ...(prepareFinal ? ['prepareForSettlementDigest'] : []),
    ...(inspectImport ? ['inspectForFinalSourceDigest'] : []),
    ...(reconcileFinal ? ['reconcileForFinalSourceDigest', 'readCrmProjection'] : []),
    ...(prepareSources ? ['prepareForInventoryDigest'] : [])]);
  if (compareSources) requireEvidence(typeof readCompleteScope === 'function'
    && readCompleteScope !== readAdmissionInventory && readCompleteScope !== readTerminalInventory);
  const pin = Object.freeze({ ...input.binding });
  // The admission and activation already bind the entire scope. A reader
  // cannot switch a cohort to or from signed request kinds after activation.
  const requestKindRequired = Object.hasOwn(pin, 'requestKindRequired');
  // The route fingerprint covers this flag. Neither a new reader nor an
  // old terminal-only activation can change the counting rule mid-pilot.
  const fenced = Object.hasOwn(pin, 'connectionFenceRequired');
  const connectionOnly = Object.hasOwn(input, 'readConnection');
  if (fenced) requireEvidence(pin.connectionFenceRequired === true && requestKindRequired);
  if (connectionOnly) requireEvidence(fenced && typeof readConnection === 'function'
    && readConnection !== readAdmission);
  if (phase) requireEvidence(requestKindRequired);
  if (requestKindRequired) requireEvidence(pin.requestKindRequired === true);
  const stringPins = ['purpose', 'projectId', 'sourceRevision', 'clientId', 'deploymentId', 'configurationVersionId',
    'journeyId', 'activationEventKey', 'routeEvidenceRef', 'accountRef', 'assistantRef',
    'authorizationRef', 'noticeRef'];
  exact(pin, [...stringPins, ...(requestKindRequired ? ['requestKindRequired'] : []),
    ...(fenced ? ['connectionFenceRequired'] : [])]);
  requireEvidence(config.environment === 'development' && config.mailMode === 'dry_run'
    && stringPins.every(key => typeof pin[key] === 'string' && pin[key].length > 0 && pin[key].length <= 128)
    && pin.purpose === PURPOSE && pin.projectId === config.projectId && pin.sourceRevision === config.sourceRevision
    && runtime.isTelnyxDeployment(pin.deploymentId) && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/.test(pin.deploymentId)
    && [pin.routeEvidenceRef, pin.accountRef, pin.assistantRef, pin.authorizationRef, pin.noticeRef].every(digest)
    && (phase || stopOnly || cutoffOnly || handlingOnly || (inventoryOnly
      ? [readAdmissionInventory, readTerminalInventory].every(reader => typeof reader === 'function')
        && readAdmissionInventory !== readTerminalInventory
      : digest(admissionRef) && typeof readAdmission === 'function'
        && (connectionOnly || (typeof readTerminal === 'function' && readAdmission !== readTerminal))))
    && [admissionKey, terminalKey].every(key => key instanceof KeyObject && key.type === 'public'
      && key.asymmetricKeyType === 'ed25519') && !admissionKey.equals(terminalKey));
  const scope = sha256(canonicalJson(pin));
  // The activation signer must have explicitly bound this Telnyx scope and
  // its two verifier identities. An empty historical deployment cannot opt in
  // by presenting a valid Retell activation with a matching phone number.
  const signerRefs = [admissionKey, terminalKey].map(key =>
    sha256(key.export({ format: 'der', type: 'spki' })));
  const routeReadback = fingerprint => 'readback_' + sha256(JSON.stringify([
    PURPOSE, 'route', fingerprint, scope, ...signerRefs,
  ]));
  const restoredAt = automaticOnly || manual ? restorationReader(restoration) : null;
  if (includeManualRestoration && !cutoffOnly) verifyAdmissionPins();

  async function approvedDeployment(admission) {
    const { deployment: d, activation } = await readDeployment(pin.deploymentId);
    assertExecutionTimingSupported(d.configuration);
    requireEvidence(d.engagementType === 'free_test' && d.capabilityProfile === 'call_gap_monitor_v1'
      && d.reportReconciliationStatus !== 'Completed'
      && (d.testStatus === 'Stopped' || d.approvalStatus === d.configuredGoLiveApprovalStatus)
      && d.approvalEvidenceValidated && d.activationEvidenceValidated && d.clientId === pin.clientId
      && d.configurationVersionId === pin.configurationVersionId && d.activationEventKey === pin.activationEventKey
      && activation.controlBinding.journeyId === pin.journeyId
      && activation.routeReadbackFingerprint === routeReadback(d.approvedRouteFingerprint));
    // Activation advances the signed prestate by one. Every distinct count
    // advances it again. Recovery and a separate stop can advance it further.
    const minimumCountVersion = activation.expectedDeploymentVersion + 1 + d.handledCount;
    requireEvidence(d.countVersion >= minimumCountVersion);
    if (cutoffOnly || handlingOnly || stopOnly) return Object.freeze({ ...d, minimumCountVersion, activation });
    if (inventoryOnly) return Object.freeze({ ...d, minimumCountVersion, ...(requestKindRequired ? { activation } : {}) });
    verifyWindow(d, admission);
    return includeManualRestoration || office || delivery || fenced
      ? Object.freeze({ ...d, minimumCountVersion, activation }) : d;
  }

  function verifyWindow(d, admission) {
    requireEvidence(admission.consentedAt >= Date.parse(d.actualStartAt) && admission.admittedAt < Date.parse(d.expiresAt)
      && admission.handledCount >= 0 && admission.handledCount < d.callLimit && admission.handledCount <= d.handledCount
      && (d.testStatus === 'Live' ? !d.stoppedAt && !d.stopReason && !d.rollbackClaimActive
        : ['Completed', 'Stopped'].includes(d.testStatus) && admission.admittedAt < Date.parse(d.stoppedAt)));
  }

  const seal = (domain, ...values) => keyedDigest(config.eventSecret, PURPOSE + '/' + domain, values);
  const keyFor = (kind, ref) => 'tel_' + seal(kind, pin.accountRef, ref);
  // Secret rotation must not move the one admission cutoff. A mismatched
  // authenticator still holds the receipt for independent reconciliation.
  const stopKey = 'tel_' + sha256(JSON.stringify([PURPOSE, 'operator-stop', pin.projectId, pin.deploymentId]));
  const find = key => store.unique(receipts, 'EVENT_KEY', key);
  // A deployment-wide Stop has no call or correlation ID. A missing value
  // is equivalent only to an explicitly null expectation, never a bound ID.
  const matches = (row, expected) => RECEIPT_FIELDS.every(column => row?.[column] === expected[column]
    || (expected[column] === null && row?.[column] === undefined));
  const ownerKinds = ['session', 'leg', 'consent'];
  function connectionLedger(source) {
    return createPilotConnections({ scope, store: source, table: receipts, kind: 'telnyx_connection',
      admissionKind: 'telnyx_admission', limit: JOURNAL_LIMIT, now, keyFor, seal, receipt, immutable,
      find: key => source.unique(receipts, 'EVENT_KEY', key) });
  }
  const connections = fenced && connectionLedger(store);

  function receipt(binding, kind, key, data, at) {
    const terminal = kind === 'terminal';
    const pending = terminal && data.status !== DISCONNECTED;
    const intakeType = data.noRequest === true ? 'disposition_verified' : 'intake_verified';
    const evidence = canonicalJson(data);
    return {
      EVENT_KEY: key, RECEIPT_KIND: 'telnyx_' + kind,
      EVENT_TYPE: terminal ? (pending ? 'connected_ended' : DISCONNECTED) : kind === 'admission' ? 'admitted'
        : kind === 'intake' ? intakeType : kind + '_owner',
      CALL_KEY: binding.callKey, CORRELATION_ID: binding.correlationId, DEPLOYMENT_ID: pin.deploymentId,
      EVENT_DATA_JSON: evidence, PAYLOAD_FINGERPRINT: seal('evidence', evidence),
      SOURCE_ENVIRONMENT: config.environment, SOURCE_REVISION: config.sourceRevision,
      STATUS: pending ? 'Pending' : 'Completed', RECEIPT_VERSION: 1, ATTEMPT_COUNT: pending ? 0 : 1,
      RECEIVED_AT: at, PROCESSED_AT: pending ? null : at, NEXT_ATTEMPT_AT: null, LAST_ERROR_CODE: null,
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

  // This receipt closes admission only. It is never a completed rollback,
  // a provider instruction, a customer report authorization or a CRM change.
  const holdRow = facts => receipt({ callKey: null, correlationId: null }, 'operator_stop',
    stopKey, facts, new Date(facts.recordedAt).toISOString());

  async function readHold() {
    const [row, all] = await Promise.all([find(stopKey), store.queryBounded(receipts,
      'DEPLOYMENT_ID', pin.deploymentId, 'RECEIVED_AT', 2, { RECEIPT_KIND: 'telnyx_operator_stop' })]);
    requireEvidence(isDeepStrictEqual(all, row === null ? [] : [row]));
    if (row !== null) stopped(row);
    return row;
  }

  function stopped(row) {
    const facts = stored(row?.EVENT_DATA_JSON);
    exact(facts, ['scope', 'challenge', 'action', 'observedAt', 'recordedAt']);
    requireEvidence(facts.scope === scope && facts.action === 'stop_admissions' && digest(facts.challenge)
      && Number.isSafeInteger(facts.observedAt) && Number.isSafeInteger(facts.recordedAt)
      && facts.observedAt <= facts.recordedAt && facts.recordedAt <= now()
      && row.RECEIVED_AT === new Date(facts.recordedAt).toISOString());
    immutable(row, holdRow(facts));
  }

  async function observe(reader, key, kind, fields, extra = {}) {
    const start = now();
    const reference = { scope, challenge: sha256(randomUUID()), ...extra };
    const facts = await signedRead(reader, key, kind, [...Object.keys(reference), 'observedAt', ...fields],
      reference, config.platformTimeoutMs);
    const end = now();
    requireEvidence(Object.entries(reference).every(([name, value]) => value === facts[name])
      && Number.isSafeInteger(facts.observedAt) && start <= facts.observedAt && facts.observedAt <= end
      && end - start <= config.maxSignatureAgeMs);
    return facts;
  }

  function verifyRestorationBinding({ operatorKey, observerKey, originalRoute }) {
    const keys = [operatorKey, observerKey];
    requireEvidence(keys.every(key => key instanceof KeyObject && key.type === 'public'
      && key.asymmetricKeyType === 'ed25519') && digest(originalRoute));
    const refs = keys.map(key => sha256(key.export({ format: 'der', type: 'spki' })));
    // The activation already covers routeEvidenceRef. Only a new approval
    // can pin a previous route and both independent verifier identities.
    requireEvidence(new Set([...signerRefs, ...refs]).size === 4
      && pin.routeEvidenceRef === sha256(JSON.stringify([PURPOSE, 'after-hours-stop/1', originalRoute, ...refs])));
  }

  function restorationReader({ operatorKey, observerKey, originalRoute, readRestoration }) {
    verifyRestorationBinding({ operatorKey, observerKey, originalRoute });
    requireEvidence(typeof readRestoration === 'function'
      && ![readAdmissionInventory, readTerminalInventory, readCompleteScope, readSettledSources,
        readCrmProjection, authorize, reserveBatch].includes(readRestoration));
    return async (stopRef, earliest, stoppedAt, verifySnapshot) => {
      // Keep the signed challenge unchanged. The reviewed adapter also needs
      // the durable Stop instant, independent of when the operator checks it.
      const { read: readLine, assertCurrent } = beginLineAttempt(readRestoration);
      const read = (ref, signal) => readLine(ref, signal, stoppedAt);
      async function confirm(since) {
        const facts = await observe(read, observerKey, 'restoration', ['originalRoute', 'forwarding'], { stopRef });
        requireEvidence(facts.originalRoute === originalRoute && facts.forwarding === 'inactive'
          && facts.observedAt >= since);
        if (verifySnapshot) await verifySnapshot(facts.observedAt);
        assertCurrent?.();
        return facts.observedAt;
      }
      const observedAt = await confirm(earliest);
      // Forwarding can change while the gateway checks the durable Stop or
      // cutoff. Recheck the reviewed line under the same attempt and a fresh
      // challenge. The inventory reader has its own observation budget.
      return assertCurrent && verifySnapshot ? confirm(observedAt) : observedAt;
    };
  }

  function stopReader() {
    const { operatorKey, readStop } = input;
    requireEvidence(typeof readStop === 'function' && readStop !== input.readRestoration);
    const restoredAt = restorationReader(input);

    async function holdAdmissions(...args) {
      requireEvidence(!args.length);
      const d = await approvedDeployment();
      requireEvidence(d.coverageMode === 'AfterHoursOnly');
      if (await readHold() === null) {
        activeAt(d, now());
        const facts = await observe(readStop, operatorKey, 'operator_stop', ['action']);
        requireEvidence(facts.action === 'stop_admissions');
        const current = await approvedDeployment();
        const recordedAt = now();
        activeAt(current, recordedAt);
        requireEvidence(recordedAt >= facts.observedAt && recordedAt - facts.observedAt <= config.maxSignatureAgeMs);
        // Concurrent signed stops carry different challenges. Report only
        // the verified held state, never ownership or permission to act.
        const candidate = holdRow({ ...facts, recordedAt });
        let reply;
        try {
          reply = await store.insertUnique(receipts, 'EVENT_KEY', candidate,
            RECEIPT_FIELDS.filter(field => candidate[field] !== null));
        }
        catch { /* Verify the winner after a conflict or lost reply. Never retry. */ }
        const winner = await readHold();
        requireEvidence(winner !== null && (!reply || isDeepStrictEqual(reply.row, winner)));
        if (reply?.inserted) immutable(winner, candidate);
      }
      return Object.freeze({ status: 'AdmissionsHeld' });
    }

    async function heldSnapshot() {
      const d = await approvedDeployment();
      requireEvidence(d.coverageMode === 'AfterHoursOnly' && /^[1-9][0-9]*$/.test(String(d.row.ROWID)));
      const { row, activation } = structuredClone({ row: d.row, activation: d.activation });
      const owner = await readHold();
      requireEvidence(owner !== null);
      return { row, activation, owner: structuredClone(owner) };
    }

    async function observeRestoration(...args) {
      requireEvidence(!args.length);
      const started = now();
      const before = await heldSnapshot();
      const { row, activation, owner } = before;
      const stopRef = seal('operator-handling/1', scope, pin.activationEventKey, row.ROWID,
        sha256(canonicalJson(activation)), owner.ROWID, owner.PAYLOAD_FINGERPRINT);
      const at = now();
      requireEvidence(at >= started && at - started <= config.maxSignatureAgeMs);
      const heldAt = timestamp(owner.RECEIVED_AT);
      await restoredAt(stopRef, Math.max(at, heldAt), heldAt, async observedAt => {
        // A late settlement invalidates this observation alone. The Stop remains permanent.
        const after = await heldSnapshot();
        const finished = now();
        requireEvidence(isDeepStrictEqual(before, after) && finished >= observedAt
          && finished - started <= config.maxSignatureAgeMs);
      });
      return Object.freeze({ status: 'OriginalHandlingObserved' });
    }
    return Object.freeze({ holdAdmissions, observeRestoration });
  }

  async function readEntry() {
    const admission = await signedRead(readAdmission, admissionKey, 'admission', ADMISSION,
      { scope, admissionRef }, config.platformTimeoutMs);
    requireEvidence(admission.admissionRef === admissionRef);
    return entryFrom(admission);
  }

  function entryFrom(admission) {
    requireEvidence(admission.scope === scope && digest(admission.admissionRef)
      && admission.decision === 'after_hours_admitted' && admission.preConsentMedia === 'isolated'
      && admission.consent === 'full_notice_single_fresh_affirmative'
      && [admission.sessionRef, admission.legRef, admission.consentRef].every(digest)
      && [admission.consentedAt, admission.admittedAt, admission.handledCount].every(Number.isSafeInteger)
      && admission.consentedAt <= admission.admittedAt && admission.admittedAt <= now());
    const callKey = 'call_' + seal('session', pin.accountRef, admission.sessionRef);
    return { admission, admissionDigest: sha256(canonicalJson(admission)), callKey,
      correlationId: publicCorrelationId(config.eventSecret, [PURPOSE, callKey]),
      ownerKeys: ownerKinds.map(kind => keyFor(kind, admission[kind + 'Ref'])),
      proofKey: keyFor('admission-proof', admission.admissionRef) };
  }

  async function beforeConnection(entry, d, proofs) {
    const ledger = await connections.read(d, proofs);
    requireEvidence(ledger.reachedAt === null && !ledger.rows.some(row => row.CALL_KEY === entry.callKey));
    return ledger;
  }

  async function live(entry) {
    const d = await approvedDeployment(entry.admission);
    assertLive(entry, d);
    return d;
  }

  function assertLive(entry, d) {
    const at = now();
    activeAt(d, at);
    assertNotificationHandoffReady(d.configuration, { now: at });
    requireEvidence(d.handledCount === entry.admission.handledCount && at >= entry.admission.admittedAt
      && at - entry.admission.admittedAt <= config.maxSignatureAgeMs);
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
    return verifyOriginal(entry, deployment, proof, owners);
  }

  function verifyOriginal(entry, deployment, proof, owners) {
    const at = proof?.PROCESSED_AT;
    const data = proofData(entry, owners, at);
    immutable(proof, receipt(entry, 'admission', entry.proofKey, data, at));
    const committedAt = Date.parse(at);
    // A seal and a count cutoff in the same millisecond do not establish
    // which committed first. Keep that admission held for reconciliation.
    requireEvidence(committedAt < Date.parse(deployment.expiresAt)
      && (!deployment.stoppedAt || committedAt < Date.parse(deployment.stoppedAt)));
    return { committedAt, admissionSeal: seal('committed', proof.ROWID, proof.PAYLOAD_FINGERPRINT) };
  }

  // Never adopt an existing demo or Retell cohort, even with a matching
  // telephone line. The whole bounded Development partition must agree.
  async function isolated(d, admitting = false, grouped = null) {
    const rows = await store.queryBounded(calls, 'DEPLOYMENT_ID', d.deploymentId, 'UPDATED_AT', JOURNAL_LIMIT);
    const group = (kind, limit = JOURNAL_LIMIT) => grouped ? grouped[kind]
      : store.queryBounded(receipts, 'DEPLOYMENT_ID', d.deploymentId, 'RECEIVED_AT', limit, { RECEIPT_KIND: kind });
    // One page of receipts can truncate even before the 25th connected call.
    // A hold can overlap a legitimate sealed admission. Check the hold at
    // admission and report boundaries. Let exact signed terminals settle
    // without using client timestamps to order concurrent writes.
    const [hold, legacy, inbound, events, conversations, proofs, intakes, requests, ...owners] = await Promise.all([
      readHold(),
      group('provider_event', 1), group('inbound_resolution', 1), group('telnyx_terminal'),
      group('telnyx_conversation'), group('telnyx_admission'),
      group('telnyx_intake'), group('telnyx_request'),
      ...ownerKinds.map(kind => group('telnyx_' + kind)),
    ]);
    const requestDigests = intakes.filter(item => !noRequest(item))
      .map(item => stored(item.EVENT_DATA_JSON)?.requestDigest);
    requireEvidence((!admitting || (manual ? hold !== null : hold === null))
      && rows.length < JOURNAL_LIMIT && !legacy.length && !inbound.length
      && [events, conversations, proofs, intakes, requests, ...owners].every(groupRows => groupRows.length < JOURNAL_LIMIT
        && groupRows.every(row => row.SOURCE_ENVIRONMENT === config.environment
          && row.SOURCE_REVISION === config.sourceRevision && stored(row.EVENT_DATA_JSON)?.scope === scope
          && row.PAYLOAD_FINGERPRINT === seal('evidence', row.EVENT_DATA_JSON)
          && (groupRows === events || row.STATUS === 'Completed')))
      && new Set(intakes.map(row => row.CALL_KEY)).size === intakes.length
      && requestDigests.every(digest) && new Set(requestDigests).size === requestDigests.length
      && intakes.every(item => rows.some(row => row.CALL_KEY === item.CALL_KEY && row.HANDLED_RECORDED === true)
        && !(noRequest(item) && requests.some(owner => owner.CALL_KEY === item.CALL_KEY)))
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
    return { rows, events, conversations, proofs, intakes, requests, owners, hold };
  }

  function admissionFields(value, names) {
    exact(value, names);
    requireEvidence(Reflect.ownKeys(value).length === names.length
      && names.every(name => Object.hasOwn(Object.getOwnPropertyDescriptor(value, name), 'value')));
  }

  function verifyAdmissionPins() {
    admissionFields(input, ['binding', 'admissionKey', 'terminalKey', 'admissionRef',
      'readAdmission', connectionOnly ? 'readConnection' : 'readTerminal', 'admissionRestoration',
      ...(includeManualRestoration ? ['includeManualRestoration'] : [])]);
    admissionFields(input.admissionRestoration, ['operatorKey', 'observerKey', 'originalRoute']);
    verifyRestorationBinding(input.admissionRestoration);
  }

  async function admit(...args) {
    requireEvidence(args.length === 0 && typeof store.hasTelnyxAdmissionBlocker === 'function');
    // Check the public pins before any reservation or replay without giving
    // this worker the stop or restoration readers. Prior calls can still settle.
    verifyAdmissionPins();
    const entry = await readEntry();
    const d = await live(entry);
    const snapshot = await isolated(d, true);
    if (fenced) await beforeConnection(entry, d, snapshot.proofs);
    const terminalEventKey = keyFor('admission', entry.admission.admissionRef);
    requireEvidence(!await find(terminalEventKey));
    const existing = await Promise.all([entry.proofKey, ...entry.ownerKeys].map(find));
    const duplicate = existing.some(Boolean);
    if (!duplicate) {
      // A partial reservation still occupies journal space, even if no
      // single owner group contains all admissions. This read is not a lock.
      const groups = [snapshot.proofs, ...snapshot.owners, snapshot.events,
        snapshot.conversations, snapshot.intakes, snapshot.requests];
      const reserved = new Set(groups.flat().map(row => stored(row.EVENT_DATA_JSON).admissionDigest));
      requireEvidence(groups.every(group => group.length + 1 < JOURNAL_LIMIT)
        && reserved.size + 1 < JOURNAL_LIMIT && !reserved.has(entry.admissionDigest));
      // Publish a session marker first. A crash here keeps even a zero-call
      // report open. Another process must never fill in partial reservations.
      const observedAt = new Date(now()).toISOString();
      const data = { scope, admissionDigest: entry.admissionDigest, observedAt, nonce: sha256(randomUUID()) };
      for (const [i, kind] of ownerKinds.entries()) {
        await reserve(receipt(entry, kind, entry.ownerKeys[i], data, observedAt));
      }
      const owners = await Promise.all(entry.ownerKeys.map(find));
      requireEvidence((await readEntry()).admissionDigest === entry.admissionDigest);
      const pending = await live(entry);
      const inventory = await isolated(pending, true);
      if (fenced) await beforeConnection(entry, pending, inventory.proofs);
      await live(entry);
      const committedAt = new Date(now()).toISOString();
      const proof = proofData(entry, owners, committedAt);
      requireEvidence(proof.nonce === data.nonce);
      await reserve(receipt(entry, 'admission', entry.proofKey, proof, committedAt));
    }
    const { admissionSeal } = await original(entry, d);
    requireEvidence((await readEntry()).admissionDigest === entry.admissionDigest);
    const current = await live(entry);
    // The 25th count closes the deployment without a stop receipt. Bracket
    // the combined stop/hangup decision with the exact same deployment
    // (including COUNT_VERSION). The carrier must still gate connection.
    const before = structuredClone(current.row);
    requireEvidence(await store.hasTelnyxAdmissionBlocker(stopKey, terminalEventKey) === false);
    // The connection receipt can become durable before the cutoff CAS.
    // Neither a restart nor a lost acknowledgment may reopen that gap.
    if (fenced) {
      const { rows } = await beforeConnection(entry, current);
      requireEvidence(await store.hasTelnyxAdmissionBlocker(stopKey, terminalEventKey,
        { deploymentId: pin.deploymentId, rows }) === false);
    }
    const after = await store.unique(config.tables.DEPLOYMENT_TABLE, 'DEPLOYMENT_ID', pin.deploymentId);
    requireEvidence(isDeepStrictEqual(before, after));
    assertLive(entry, current);
    return Object.freeze({ status: 'AdmissionRecorded', duplicate, admissionSeal });
  }

  // Separate from admit and settle. The independent connection witness
  // must already know the admission seal. No caller-supplied timestamps,
  // authorization to start media or guessed hangup are accepted here.
  async function recordConnection(...args) {
    requireEvidence(!args.length);
    const entry = await readEntry();
    const before = await approvedDeployment(entry.admission);
    const proof = await original(entry, before);
    const facts = await observe(readConnection, terminalKey, 'connection',
      ['admissionDigest', 'admissionSeal', 'sessionRef', 'legRef', 'conversationRef', 'status', 'connectedAt'],
      { admissionRef });
    requireEvidence(facts.status === 'connected' && facts.admissionDigest === entry.admissionDigest
      && facts.admissionSeal === proof.admissionSeal && facts.sessionRef === entry.admission.sessionRef
      && facts.legRef === entry.admission.legRef && digest(facts.conversationRef)
      && Number.isSafeInteger(facts.connectedAt) && facts.connectedAt >= proof.committedAt
      && facts.connectedAt <= facts.observedAt && facts.connectedAt < timestamp(before.expiresAt));
    const current = await approvedDeployment(entry.admission);
    const known = await connections.read(current);
    const hold = await readHold();
    requireEvidence(current.coverageMode === 'AfterHoursOnly' && isDeepStrictEqual(before.activation, current.activation)
      && before.row.ROWID === current.row.ROWID && (await original(entry, current)).admissionSeal === proof.admissionSeal
      && (!hold || facts.connectedAt < timestamp(hold.RECEIVED_AT))
      && (known.reachedAt === null || facts.connectedAt <= known.reachedAt)
      && (!current.stoppedAt || facts.connectedAt <= timestamp(current.stoppedAt)));
    const started = now();
    requireEvidence(started >= facts.observedAt && started - facts.observedAt <= config.maxSignatureAgeMs);
    await connections.record(entry, proof, facts, known.rows);
    if (hold || current.testStatus === 'Stopped') return Object.freeze({ status: 'AdmissionsHeld' });
    const result = await automaticCutoffResult(started, current, entry.admission, entry.callKey);
    requireEvidence(!result.stoppedAt || facts.connectedAt <= timestamp(result.stoppedAt));
    return result.status === 'AutomaticCutoffNotDue' ? Object.freeze({ status: 'ConnectionRecorded' }) : result;
  }

  // Live settlement and the independent report pass must reconstruct the
  // exact same canonical record, including an unknown AI duration.
  function terminalFacts(entry, deployment, { committedAt, admissionSeal }, terminal) {
    const { admission, admissionDigest, callKey, correlationId } = entry;
    const { connectedAt, conversationEndedAt, disconnectedAt, aiDurationMs } = terminal;
    requireEvidence(terminal.admissionDigest === admissionDigest && terminal.admissionSeal === admissionSeal
      && terminal.sessionRef === admission.sessionRef && terminal.legRef === admission.legRef
      && Number.isSafeInteger(disconnectedAt) && disconnectedAt >= committedAt && disconnectedAt <= now());
    const eventKey = keyFor('admission', admission.admissionRef);
    const evidence = { scope, admissionDigest, admissionSeal, terminalDigest: sha256(canonicalJson(terminal)) };
    // Only an affirmative terminal attestation can close an unconnected
    // admission. Missing timing or an absent conversation is never enough.
    if (terminal.status === DISCONNECTED) {
      requireEvidence(terminal.conversationRef === null && connectedAt === null
        && conversationEndedAt === null && aiDurationMs === null);
      return { eventKey, disconnectedReceipt: observedAt => receipt(entry, 'terminal', eventKey,
        { ...evidence, status: DISCONNECTED, observedAt }, observedAt) };
    }
    const window = Math.min(conversationEndedAt, disconnectedAt) - connectedAt;
    requireEvidence(digest(terminal.conversationRef)
      && terminal.status === 'connected_ended'
      && [connectedAt, conversationEndedAt].every(Number.isSafeInteger)
      && connectedAt >= committedAt && window > 0 && conversationEndedAt <= now()
      && (aiDurationMs === null || (Number.isSafeInteger(aiDurationMs) && aiDurationMs > 0 && aiDurationMs <= window)));

    const at = new Date(now()).toISOString();
    const event = receipt(entry, 'terminal', eventKey, evidence, at);
    const conversation = receipt(entry, 'conversation', keyFor('conversation', terminal.conversationRef), evidence, at);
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
    function checkCall(row, intake = null) {
      const expected = intake ? { ...canonical, ...projection(stored(intake.EVENT_DATA_JSON)),
        intakeEvidenceDigest: intake.PAYLOAD_FINGERPRINT } : canonical;
      requireEvidence(row?.CALL_KEY === callKey && row.CORRELATION_ID === correlationId
        && row.DEPLOYMENT_ID === pin.deploymentId && row.CLIENT_ID === pin.clientId
        && row.CONFIGURATION_VERSION_ID === pin.configurationVersionId
        && row.CONFIGURATION_VERSION === deployment.configurationVersion
        && row.BINDING_ID === deployment.bindingId && Number(row.BINDING_VERSION) === deployment.bindingVersion
        && row.ENGAGEMENT_TYPE === deployment.engagementType && row.CAPABILITY_PROFILE === deployment.capabilityProfile
        && row.SOURCE_REVISION === config.sourceRevision && row.SOURCE_ENVIRONMENT === 'development'
        && row.CANONICAL_CALL_JSON === JSON.stringify(expected) && row.STARTED_AT === canonical.startedAt
        && row.ENDED_AT === canonical.endedAt && row.OUTCOME === expected.outcome && row.NOTIFICATION_STATE == null
        && row.PROCESSING_STATE === (intake ? 'Analyzed' : 'AwaitingAnalysis') && typeof row.HANDLED_RECORDED === 'boolean');
    }
    return { event, conversation, canonical, checkCall };
  }

  function verifyDisconnected(pair, terminal, row, observedBy) {
    const received = timestamp(row?.RECEIVED_AT);
    immutable(row, pair.disconnectedReceipt(row.RECEIVED_AT));
    const workerFields = ['LEASE_TOKEN', 'LEASE_EXPIRES_AT', 'LAST_ERROR_CODE',
      'NEXT_ATTEMPT_AT', 'JOB_REFERENCE', 'ENQUEUED_AT'];
    requireEvidence(received >= terminal.disconnectedAt && received <= observedBy
      && workerFields.every(field => row[field] == null));
  }

  function noConnectedWork(snapshot, callKey) {
    requireEvidence([snapshot.rows, snapshot.conversations, snapshot.requests, snapshot.intakes]
      .every(group => !group.some(row => row.CALL_KEY === callKey)));
  }

  // The original counted version establishes the cutoff window even when
  // intake arrives days later. Never infer the count time from version 3.
  function countedWindow(entry, terminal, pair, settled, row, intake, observedBy, requestOwner) {
    const received = timestamp(settled?.RECEIVED_AT);
    const processed = timestamp(settled?.PROCESSED_AT);
    requireEvidence(matches(settled, pair.event) && settled.STATUS === 'Completed'
      && Number(settled.RECEIPT_VERSION) >= 3 && Number(settled.ATTEMPT_COUNT) >= 1
      && settled.LEASE_EXPIRES_AT == null && settled.LAST_ERROR_CODE == null
      && received >= Math.max(terminal.conversationEndedAt, terminal.disconnectedAt)
      && processed >= received && processed <= observedBy && row?.HANDLED_RECORDED === true);
    let countedAt = row.UPDATED_AT;
    if (intake) {
      const data = stored(intake.EVENT_DATA_JSON);
      countedAt = data?.countedAt;
      const expected = intakeData(entry, pair, settled, row, countedAt, data, intake.RECEIVED_AT, requestOwner);
      immutable(intake, receipt(entry, 'intake', keyFor('intake', entry.admission.admissionRef),
        expected, intake.RECEIVED_AT));
      requireEvidence(timestamp(intake.RECEIVED_AT) >= processed && timestamp(intake.RECEIVED_AT) <= observedBy
        && row.UPDATED_AT === nextMutationTimestamp(countedAt, intake.RECEIVED_AT));
    }
    pair.checkCall(row, intake);
    const updated = timestamp(countedAt);
    const version = intake ? 3 : 2;
    requireEvidence((row.CALL_VERSION === version || row.CALL_VERSION === String(version))
      && received < updated && updated <= processed + 1);
    return { priorCount: entry.admission.handledCount, received, countedBy: Math.min(processed, updated) };
  }

  function requestClaim(entry, facts, at) {
    return receipt(entry, 'request', keyFor('intake-request', facts.requestDigest),
      { scope, admissionDigest: entry.admissionDigest, requestDigest: facts.requestDigest,
        intakeDigest: facts.intakeDigest, reservedAt: at }, at);
  }

  function intakeData(entry, pair, settled, row, countedAt, facts, recordedAt, requestOwner) {
    requireEvidence(digest(facts?.intakeDigest)
      && /^[1-9]\d*$/.test(String(row.ROWID)) && /^[1-9]\d*$/.test(String(settled.ROWID)));
    const data = { scope, admissionDigest: entry.admissionDigest, countedAt, recordedAt,
      countedOwner: seal('counted-call', entry.callKey, row.ROWID, settled.ROWID,
        pair.event.PAYLOAD_FINGERPRINT, settled.RECEIVED_AT, settled.PROCESSED_AT),
      intakeDigest: facts.intakeDigest, ...projection(facts) };
    // Both variants compete for the same immutable intake key. A no-request
    // disposition has no request identity and cannot coexist with a claim.
    if (facts.noRequest === true) {
      requireEvidence(!requestOwner && !Object.hasOwn(facts, 'requestDigest'));
      return data;
    }
    requireEvidence(digest(facts.requestDigest) && Object.hasOwn(facts, 'requestKind') === requestKindRequired);
    immutable(requestOwner, requestClaim(entry, facts, requestOwner?.RECEIVED_AT));
    requireEvidence(timestamp(requestOwner.RECEIVED_AT) >= timestamp(settled.PROCESSED_AT)
      && timestamp(requestOwner.RECEIVED_AT) <= timestamp(recordedAt));
    return { ...data, requestDigest: facts.requestDigest,
      requestOwner: seal('request-owner', requestOwner.ROWID, requestOwner.PAYLOAD_FINGERPRINT) };
  }

  async function originalRequest(intake) {
    if (!intake || noRequest(intake)) return null;
    const request = stored(intake.EVENT_DATA_JSON)?.requestDigest;
    requireEvidence(digest(request));
    return find(keyFor('intake-request', request));
  }

  async function recordIntake(...args) {
    requireEvidence(args.length === 0);
    const entry = await readEntry();
    const { admission, admissionDigest, callKey } = entry;
    const deployment = await approvedDeployment(admission);
    const area = deployment.configuration.serviceAreaResolution;
    requireEvidence(!area || timestamp(area.confirmation?.confirmedAt) <= admission.admittedAt);
    const proof = await original(entry, deployment);
    const terminal = await signedRead(readTerminal, terminalKey, 'terminal', TERMINAL,
      { scope, admissionRef, admissionDigest }, config.platformTimeoutMs);
    const pair = terminalFacts(entry, deployment, proof, terminal);
    requireEvidence(terminal.status === 'connected_ended');
    const key = keyFor('intake', admissionRef);
    const readCall = () => store.unique(calls, 'CALL_KEY', callKey);
    const [initial, settled, conversation, prior] = await Promise.all([
      readCall(), find(pair.event.EVENT_KEY), find(pair.conversation.EVENT_KEY), find(key),
    ]);
    const alreadyAnalyzed = Number(initial?.CALL_VERSION) === 3;
    immutable(conversation, pair.conversation);
    requireEvidence(deployment.countedCallKeys.includes(callKey));
    const priorRequest = await originalRequest(prior);
    countedWindow(entry, terminal, pair, settled, initial, alreadyAnalyzed ? prior : null, now(), priorRequest);
    const connection = fenced && await connections.settled(entry, proof, terminal, settled);
    if (delivery) {
      requireEvidence(alreadyAnalyzed && prior && priorRequest && !noRequest(prior));
      return reconcileOffice(entry, deployment, terminal, initial, settled, conversation, prior, priorRequest);
    }
    const countedAt = alreadyAnalyzed ? stored(prior.EVENT_DATA_JSON).countedAt : initial.UPDATED_AT;
    const started = now();
    const readFacts = dispositionOnly ? verifiedDisposition : verifiedIntake;
    const readCurrent = () => readFacts({
      input: intakeReaders, reference: { scope, admissionDigest, challenge: sha256(randomUUID()) },
      terminal, terminalDigest: sha256(canonicalJson(terminal)), configuration: deployment.configuration,
      requestKindRequired, signedRead, seal, started, now, maxAge: config.maxSignatureAgeMs,
      timeout: config.platformTimeoutMs, includeRequest: office,
    });
    const result = await readCurrent();
    const facts = office ? result.facts : result;
    // A losing, independently signed final answer must survive a restart.
    // Keep the winner intact for settlement, but quarantine the report. Only
    // compare authenticated evidence after both fresh readers have agreed.
    async function rejectContradiction(row) {
      if (!row || row.CALL_KEY !== callKey) return;
      const data = stored(row.EVENT_DATA_JSON);
      requireEvidence(data.scope === scope && data.admissionDigest === admissionDigest
        && row.PAYLOAD_FINGERPRINT === seal('evidence', row.EVENT_DATA_JSON) && digest(data.intakeDigest));
      if (data.intakeDigest === facts.intakeDigest) return;
      const dispute = keyFor('intake-dispute', admissionRef);
      if (!(await find(dispute))) {
        const recordedAt = new Date(now()).toISOString();
        await reserve(receipt(entry, 'dispute', dispute, { scope, admissionDigest, recordedAt,
          original: data.intakeDigest, conflicting: facts.intakeDigest }, recordedAt));
      }
      requireEvidence(false);
    }
    async function recheck() {
      const current = await approvedDeployment(admission);
      const { intakes, requests } = await isolated(current);
      for (const row of [...intakes, ...requests]) {
        if (row.CALL_KEY === callKey) await rejectContradiction(row);
      }
      requireEvidence(current.countedCallKeys.includes(callKey)
        && requests.every(item => item.CALL_KEY !== callKey
          || (!dispositionOnly && stored(item.EVENT_DATA_JSON).requestDigest === facts.requestDigest))
        && intakes.every(item => item.CALL_KEY === callKey ? noRequest(item) === dispositionOnly
          : dispositionOnly || stored(item.EVENT_DATA_JSON).requestDigest !== facts.requestDigest)
        && (await original(entry, current)).admissionSeal === proof.admissionSeal
        && (await readEntry()).admissionDigest === admissionDigest
        && isDeepStrictEqual(await find(pair.event.EVENT_KEY), settled)
        && isDeepStrictEqual(await find(pair.conversation.EVENT_KEY), conversation)
        && (!fenced || isDeepStrictEqual(await connections.settled(entry, proof, terminal, settled), connection)));
      const ended = now();
      requireEvidence(ended >= started && ended - started <= config.maxSignatureAgeMs);
    }
    if (office) {
      // An operator review may consume only the exact existing owners. Missing
      // or half-written intake must be reconciled by the original writer.
      requireEvidence(alreadyAnalyzed && prior && priorRequest && !noRequest(prior)
        && facts.officeFollowUpRequired === true);
      const expected = intakeData(entry, pair, settled, initial, countedAt, facts, prior.RECEIVED_AT, priorRequest);
      immutable(prior, receipt(entry, 'intake', key, expected, prior.RECEIVED_AT));
      const activation = activationOwner(deployment);
      const blocked = () => store.hasTelnyxAdmissionBlocker(stopKey, keyFor('intake-dispute', admissionRef),
        ...(fenced ? [{ deploymentId: pin.deploymentId, callKey, rows: [connection] }] : []));
      async function current() {
        await recheck();
        const d = await approvedDeployment(admission);
        requireEvidence(d.testStatus !== 'Stopped' && !d.rollbackClaimActive && activationOwner(d) === activation
          && isDeepStrictEqual(d.configuration, deployment.configuration));
        assertNotificationHandoffReady(d.configuration, { now: now() });
        const [call, intake, request, legacy] = await Promise.all([
          readCall(), find(key), originalRequest(prior),
          store.queryBounded(config.tables.NOTIFICATION_TABLE, 'DEPLOYMENT_ID', pin.deploymentId, 'UPDATED_AT', 1),
        ]);
        requireEvidence(isDeepStrictEqual(call, initial) && isDeepStrictEqual(intake, prior)
          && isDeepStrictEqual(request, priorRequest) && !legacy.length && await readHold() === null);
        // Check both vetoes in one final query. A correction may have arrived
        // while the original Stop record was being independently inspected.
        requireEvidence(await blocked() === false);
        const end = now();
        requireEvidence(end >= started && end - started <= config.maxSignatureAgeMs);
      }
      async function draft() {
        const { request } = result;
        const lookup = Object.freeze({ scope, admissionDigest, requestRef: request.requestRef,
          callbackRef: request.callbackRef, challenge: sha256(randomUUID()) });
        return boundedRead(async signal => {
          const rows = await readOfficeRequest(lookup, signal);
          requireEvidence(Array.isArray(rows) && rows.length === 1);
          const row = structuredClone(rows[0]);
          exact(row, ['challenge', 'details']);
          requireEvidence(row.challenge === lookup.challenge);
          return officeDraft({ configuration: deployment.configuration, request, facts, details: row.details,
            startedAt: initial.STARTED_AT, now: now(), seal });
        }, config.platformTimeoutMs);
      }
      await current();
      const prepared = await draft();
      const ownerKey = keyFor('office', admissionRef);
      const owner = at => receipt(entry, 'office', ownerKey, {
        scope, admissionDigest, activation, requestOwner: expected.requestOwner,
        intakeOwner: seal('intake-owner', prior.ROWID, prior.PAYLOAD_FINGERPRINT),
        contentDigest: prepared.fingerprint, status: 'pending_review', recordedAt: at,
      }, at);
      // A lost acknowledgment can recover only the original stored draft.
      // The unique insert never grants a right to dispatch a message.
      await current();
      let winner = await find(ownerKey);
      if (!winner) {
        try { await store.insertUnique(receipts, 'EVENT_KEY', owner(new Date(now()).toISOString()), RECEIPT_FIELDS); }
        catch { /* A competing insert or uncertain acknowledgment requires independent readback. */ }
        winner = await find(ownerKey);
      }
      requireEvidence(winner && timestamp(winner.RECEIVED_AT) >= timestamp(prior.RECEIVED_AT)
        && timestamp(winner.RECEIVED_AT) <= now());
      immutable(winner, owner(winner.RECEIVED_AT));
      async function verifyDraft() {
        // A pending draft may have been kept by the private operator. Check
        // age and both vetoes before fetching any protected details again.
        requireEvidence(now() >= started && now() - started <= config.maxSignatureAgeMs
          && await blocked() === false);
        const approved = await approvedDeployment(admission);
        requireEvidence(approved.testStatus !== 'Stopped' && !approved.rollbackClaimActive
          && activationOwner(approved) === activation && isDeepStrictEqual(approved.configuration, deployment.configuration));
        const latest = await signedRead(readTerminal, terminalKey, 'terminal', TERMINAL,
          { scope, admissionRef, admissionDigest }, config.platformTimeoutMs);
        requireEvidence(isDeepStrictEqual(latest, terminal) && isDeepStrictEqual(await readCurrent(), result)
          && isDeepStrictEqual(await draft(), prepared)
          && isDeepStrictEqual(await find(ownerKey), winner));
        await current();
      }
      await verifyDraft();
      const pending = Object.freeze({ status: 'OfficeReviewPending', urgency: facts.urgency,
        callbackRequested: facts.callbackRequested });
      // The private sender and the reviewer compete for the same local
      // capability. Cross-worker exclusion uses the durable send claim.
      const message = Object.freeze({ recipient: prepared.recipient, content: prepared.content });
      const draftId = seal('office-owner/1', winner.ROWID, winner.PAYLOAD_FINGERPRINT);
      const keys = Object.freeze({ claim: keyFor('office_claim', admissionRef),
        accepted: keyFor('office_accepted', admissionRef) });
      const record = (kind, data, at) => {
        requireEvidence(Object.hasOwn(keys, kind));
        return receipt(entry, 'office_' + kind, keys[kind], { scope, admissionDigest, draft: draftId,
          ...data, recordedAt: at }, at);
      };
      officeDrafts.set(pending, Object.freeze({
        message, draft: draftId, keys, now, verifyDraft, projectId: pin.projectId,
        async requireClear() {
          requireEvidence(await blocked() === false
            && now() >= started && now() - started <= config.maxSignatureAgeMs);
        },
        draftRow: String(winner.ROWID), draftFingerprint: winner.PAYLOAD_FINGERPRINT,
        sourceRevision: pin.sourceRevision, sender: config.mailFrom, timeoutMs: config.mailTimeoutMs,
        async authorization(read, key, reference) {
          requireEvidence(key instanceof KeyObject && key.type === 'public' && key.asymmetricKeyType === 'ed25519'
            && !key.equals(admissionKey) && !key.equals(terminalKey)
            && ![readAdmission, readTerminal, readOfficeRequest, intakeReaders.readIntake,
              intakeReaders.readConfirmation].includes(read));
          const challenge = sha256(randomUUID());
          const expected = { ...reference, challenge };
          const facts = await signedRead(read, key, 'office_approval', Object.keys(expected),
            { draft: draftId, challenge }, config.platformTimeoutMs);
          requireEvidence(isDeepStrictEqual(facts, expected));
        },
        async read(kind, auditor) {
          requireEvidence(auditor !== store && Object.hasOwn(keys, kind) && auditor.unique !== store.unique);
          const [own, independent] = await Promise.all([find(keys[kind]),
            boundedRead(() => auditor.unique(receipts, 'EVENT_KEY', keys[kind]), config.platformTimeoutMs)]);
          requireEvidence(isDeepStrictEqual(own, independent));
          return structuredClone(own);
        },
        reserve: (kind, data, at) => reserve(record(kind, data, at)),
        verify(kind, row, data) {
          requireEvidence(timestamp(row.RECEIVED_AT) >= timestamp(winner.RECEIVED_AT)
            && timestamp(row.RECEIVED_AT) <= now());
          immutable(row, record(kind, data, row.RECEIVED_AT));
        },
      }));
      return pending;
    }
    await recheck();
    // The request and admission are two different uniqueness boundaries.
    // Two calls can race for one request, so an inventory scan is not a lock.
    // Never recreate an owner underneath an already published intake.
    let requestOwner = priorRequest;
    if (!dispositionOnly) {
      if (!prior) {
        const requestKey = keyFor('intake-request', facts.requestDigest);
        requestOwner = await find(requestKey);
        if (!requestOwner) {
          const claim = requestClaim(entry, facts, new Date(now()).toISOString());
          try { await store.insertUnique(receipts, 'EVENT_KEY', claim, RECEIPT_FIELDS); }
          catch { /* Verify a lost reply or an earlier claim by the stored time and exact signed facts. */ }
          requestOwner = await find(requestKey);
        }
      }
      requireEvidence(requestOwner && now() - started <= config.maxSignatureAgeMs);
      await rejectContradiction(requestOwner);
      immutable(requestOwner, requestClaim(entry, facts, requestOwner.RECEIVED_AT));
      // A signer returning two different final request identities for the
      // same call is not redelivery. Keep the owners for private review.
      if (!prior) await recheck();
      // A fresh read must match the original signed request digest. It cannot
      // add a newly available field to a previously sealed projection.
      if (!requestKindRequired && prior && !Object.hasOwn(stored(prior.EVENT_DATA_JSON), 'callbackRequested')) {
        delete facts.callbackRequested;
      }
    }
    const expected = at => receipt(entry, 'intake', key,
      intakeData(entry, pair, settled, initial, countedAt, facts, at, requestOwner), at);
    // Only the unique receipt selects a projection. A second worker may
    // recover that exact winner, never substitute its own time or payload.
    let acknowledgment;
    if (!prior) {
      const candidate = expected(new Date(now()).toISOString());
      try { acknowledgment = await store.insertUnique(receipts, 'EVENT_KEY', candidate, RECEIPT_FIELDS); }
      catch { /* Reconcile the original key below. Do not resubmit. */ }
    }
    const winner = await find(key);
    await rejectContradiction(winner);
    requireEvidence(winner && isDeepStrictEqual(await originalRequest(winner), requestOwner));
    immutable(winner, expected(winner?.RECEIVED_AT));
    // Two workers can observe the same unprocessed call. Only the confirmed
    // unique insert can claim a new receipt. A lost reply is recovery only.
    if (acknowledgment) requireEvidence(isDeepStrictEqual(acknowledgment.row, winner));
    const at = timestamp(winner.RECEIVED_AT);
    requireEvidence(at >= timestamp(settled.PROCESSED_AT) && at <= now());
    await recheck();
    if (!alreadyAnalyzed) {
      const canonical = { ...pair.canonical, ...projection(facts), intakeEvidenceDigest: winner.PAYLOAD_FINGERPRINT };
      try {
        await store.mutate(calls, 'CALL_KEY', callKey, 'CALL_VERSION', row => {
          requireEvidence(isDeepStrictEqual(row, initial) && now() - started <= config.maxSignatureAgeMs);
          return { CANONICAL_CALL_JSON: JSON.stringify(canonical), OUTCOME: facts.outcome, PROCESSING_STATE: 'Analyzed',
            UPDATED_AT: nextMutationTimestamp(countedAt, winner.RECEIVED_AT) };
        }, 1);
      } catch { /* A lost reply or concurrent promotion requires exact readback. */ }
    }
    await recheck();
    const observed = await readCall();
    requireEvidence(observed?.ROWID === initial.ROWID && isDeepStrictEqual(await find(key), winner));
    countedWindow(entry, terminal, pair, settled, observed, winner, now(), await originalRequest(winner));
    return Object.freeze({ status: analysisStatus(winner), duplicate: acknowledgment?.inserted !== true });
  }

  async function settle(...args) {
    requireEvidence(args.length === 0);
    const entry = await readEntry();
    const { admission, admissionDigest, callKey, correlationId } = entry;
    const deployment = await approvedDeployment(admission);
    const proof = await original(entry, deployment);
    const { committedAt, admissionSeal } = proof;
    // The independent connection record must already carry the admission
    // seal. Never supply it as a lookup parameter to the terminal signer.
    const terminal = await signedRead(readTerminal, terminalKey, 'terminal', TERMINAL,
      { scope, admissionRef, admissionDigest }, config.platformTimeoutMs);
    const pair = terminalFacts(entry, deployment, proof, terminal);
    async function verifyAdmission() {
      requireEvidence((await readEntry()).admissionDigest === admissionDigest);
      const current = await approvedDeployment(admission);
      requireEvidence((await original(entry, current)).admissionSeal === admissionSeal);
      return current;
    }
    const snapshot = await isolated(await verifyAdmission());
    const existing = await store.unique(calls, 'CALL_KEY', callKey);
    if (fenced) {
      const first = await connections.read(deployment, snapshot.proofs);
      // A terminal can close a never-connected admission. It cannot
      // backfill a positive connection or substitute a different one.
      if (terminal.status === DISCONNECTED) {
        requireEvidence(!existing);
        noConnectedWork(snapshot, callKey);
        await connections.record(entry, proof, terminal);
      } else {
        connections.matches(first.rows.find(row => row.CALL_KEY === callKey), entry, proof, terminal);
        requireEvidence((first.reachedAt === null || (deployment.testStatus !== 'Live' && terminal.connectedAt <= first.reachedAt))
          && (!deployment.stoppedAt || terminal.connectedAt <= timestamp(deployment.stoppedAt))
          && (!snapshot.hold || terminal.connectedAt < timestamp(snapshot.hold.RECEIVED_AT)));
      }
    }
    if (terminal.status === DISCONNECTED) {
      // Connected and disconnected outcomes contend for the SAME unique
      // admission key. A conflicting outcome can never claim a conversation.
      requireEvidence(!existing);
      noConnectedWork(snapshot, callKey);
      const prior = await find(pair.eventKey);
      let acknowledgment;
      if (!prior) {
        const candidate = pair.disconnectedReceipt(new Date(now()).toISOString());
        try { acknowledgment = await store.insertUnique(receipts, 'EVENT_KEY', candidate, RECEIPT_FIELDS); }
        catch { /* Reconcile the winning disposition. Never retry an ambiguous insert. */ }
      }
      const winner = await find(pair.eventKey);
      verifyDisconnected(pair, terminal, winner, now());
      if (acknowledgment) requireEvidence(isDeepStrictEqual(acknowledgment.row, winner));
      if (prior) requireEvidence(isDeepStrictEqual(prior, winner));
      const current = await isolated(await verifyAdmission());
      noConnectedWork(current, callKey);
      requireEvidence(isDeepStrictEqual(current.events.filter(row => row.CALL_KEY === callKey), [winner]));
      return Object.freeze({ status: 'DisconnectedBeforeConnection', duplicate: acknowledgment?.inserted !== true });
    }
    const { event, conversation, canonical, checkCall } = pair;
    const eventKey = event.EVENT_KEY;
    async function verifyConversation() {
      immutable(await find(conversation.EVENT_KEY), conversation);
    }
    async function settledResult(row, receipt, duplicate) {
      // A late intake may promote the call immediately after terminal
      // completion. Verify the observed revision against its own evidence.
      const intake = Number(row?.CALL_VERSION) === 3 ? await find(keyFor('intake', admissionRef)) : null;
      countedWindow(entry, terminal, pair, receipt, row, intake, now(), await originalRequest(intake));
      const started = now();
      const current = await verifyAdmission();
      requireEvidence(current.countedCallKeys.includes(callKey));
      const result = { status: intake ? analysisStatus(intake) : 'ConnectedIntakeHeld', duplicate };
      if (includeManualRestoration && current.testStatus === 'Completed') {
        requireEvidence(current.row.ROWID === deployment.row.ROWID
          && isDeepStrictEqual(current.activation, deployment.activation));
        result.manualRestoration = (await automaticCutoffResult(started, current, admission)).manualRestoration;
      }
      return Object.freeze(result);
    }
    const prior = await find(eventKey);
    const owner = await find(conversation.EVENT_KEY);
    if (Number(existing?.CALL_VERSION) === 3) {
      immutable(owner, conversation);
      return settledResult(existing, prior, true);
    }
    if (existing) checkCall(existing);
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
      // A peer can insert the receipt after our read but before our claim.
      // The first call version cannot predate the actual winning receipt.
      const observed = now();
      requireEvidence(timestamp(saved.RECEIVED_AT) <= observed);
      checkCall(await insertOwnedCall(canonical, { deployment, correlationId }, 'AwaitingAnalysis',
        new Date(observed).toISOString()));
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
    await verifyConversation();
    return settledResult(actual, await find(eventKey), Boolean(claim.terminal));
  }

  // Close a quiet test without running the shared retry scanner. A connected
  // call already closes the counter at 25. Never infer that cutoff's time,
  // wait for the last hangup or treat a local stop as restored forwarding.
  async function checkAutomaticCutoff(...args) {
    requireEvidence(!args.length);
    const started = now();
    return automaticCutoffResult(started, await approvedDeployment());
  }

  async function automaticCutoffResult(started, before, admission, observedCall) {
    requireEvidence(/^[1-9][0-9]*$/.test(String(before.row.ROWID))
      && before.coverageMode === 'AfterHoursOnly' && !before.rollbackClaimActive
      && ['Live', 'Completed'].includes(before.testStatus));
    const live = before.testStatus === 'Live';
    const first = fenced ? await connections.read(before) : null;
    if (observedCall) requireEvidence(first.rows.some(row => row.CALL_KEY === observedCall));
    const reachedAt = first?.reachedAt ?? null;
    // A stale worker can commit expiry after reading 24. Two inserts can
    // also commit in reverse observation order. Only the explicit cutoff
    // worker may shorten a closed window with independent proof of both times.
    const repair = cutoffOnly && !live && reachedAt !== null && reachedAt < timestamp(before.stoppedAt);
    if (live) requireEvidence(!before.stoppedAt && !before.stopReason && before.handledCount < before.callLimit);
    else if (repair) {
      requireClosedState(before, first);
      if (before.stopReason === 'call_limit_reached') {
        requireEvidence(before.countVersion > before.minimumCountVersion && first.connected > before.callLimit
          && await connections.witnessed(first, before.stoppedAt));
      }
      requireEvidence(await connections.witnessed(first, new Date(reachedAt).toISOString()));
      const { DEPLOYMENT_KEY } = opaqueKeys(config, before.clientId, before.deploymentId);
      requireEvidence(config.tables.ANALYTICS_OUTBOX_TABLE === APPROVED_TABLES.ANALYTICS_OUTBOX_TABLE
        && (await store.queryBounded(config.tables.ANALYTICS_OUTBOX_TABLE, 'DEPLOYMENT_KEY',
          DEPLOYMENT_KEY, 'UPDATED_AT', 1)).length === 0
        && isDeepStrictEqual(await connections.read(before, undefined, reachedAt), first));
    } else requireAutomaticClosure(before, first);
    requireEvidence(await readHold() === null);
    const due = repair || (live && (reachedAt !== null || now() >= timestamp(before.expiresAt)));
    if (due) {
      let attempted = false;
      try {
        await store.mutate(config.tables.DEPLOYMENT_TABLE, 'DEPLOYMENT_ID', pin.deploymentId, 'COUNT_VERSION', row => {
          // A competing terminal or scanner may already have closed this
          // activation. Never apply a stale expiry to a replacement row.
          if (!isDeepStrictEqual(row, before.row)) return null;
          const at = now();
          requireEvidence(at >= started && at - started <= config.maxSignatureAgeMs);
          // Do not reset the report queue, reopen admission, or change the
          // settled counter. COUNT_VERSION fences any competing settlement.
          const patch = repair ? { STOP_REASON: 'call_limit_reached', STOPPED_AT: new Date(reachedAt).toISOString(),
            UPDATED_AT: nextMutationTimestamp(row.UPDATED_AT, new Date(at).toISOString()) }
            : runtime.expiryPatch(row, before, reachedAt);
          requireEvidence(patch?.STOP_REASON === (reachedAt !== null && reachedAt < timestamp(before.expiresAt)
            ? 'call_limit_reached' : 'seven_day_limit_reached'));
          attempted = true;
          return patch;
        }, 1);
      } catch (error) {
        if (!attempted) throw error;
        // An ambiguous write can only converge by reading the actual winner.
      }
    }
    const after = await approvedDeployment(admission);
    const final = fenced ? await connections.read(after, undefined, repair ? reachedAt : Infinity) : null;
    if (fenced) requireEvidence(first.rows.every(row => final.rows.some(next => isDeepStrictEqual(row, next))));
    requireEvidence(after.row.ROWID === before.row.ROWID && after.coverageMode === 'AfterHoursOnly'
      && isDeepStrictEqual(after.activation, before.activation)
      && !after.rollbackClaimActive && after.countVersion - before.countVersion >= after.handledCount - before.handledCount
      && before.countedCallKeys.every((key, i) => key === after.countedCallKeys[i])
      && await readHold() === null);
    const at = now();
    requireEvidence(at >= started && at - started <= config.maxSignatureAgeMs);
    if (live && !due && after.testStatus === 'Live') {
      if (fenced) requireEvidence(final.reachedAt === null);
      activeAt(after, at);
      const { expiresAt } = after;
      if (!includeManualRestoration) return Object.freeze({ status: 'AutomaticCutoffNotDue', expiresAt });
      // The Catalyst console accepts whole seconds. Never schedule a quiet
      // line's only check early. Admission still closes at the exact instant.
      const utc = new Date(Math.ceil(timestamp(expiresAt) / 1000) * 1000).toISOString();
      const suffix = sha256(JSON.stringify([PURPOSE, 'cutoff-schedule/1', scope])).slice(0, 16);
      const operatorSchedule = Object.freeze({
        status: 'ScheduleUnverified', type: 'OneTime', timeZone: 'UTC',
        date: utc.slice(0, 10), time: utc.slice(11, 19),
        cronName: 'rdc' + suffix, jobName: 'rdj' + suffix, mode: 'automatic_cutoff', retries: 0,
      });
      return Object.freeze({ status: 'AutomaticCutoffNotDue', expiresAt, operatorSchedule });
    }
    requireAutomaticClosure(after, final);
    if (repair) requireEvidence(isDeepStrictEqual(first, final) && after.countVersion === before.countVersion + 1
      && before.handledCount === after.handledCount && before.reportReconciliationVersion === after.reportReconciliationVersion
      && before.reportReconciliationStatus === after.reportReconciliationStatus);
    requireEvidence(live || repair ? after.countVersion > before.countVersion
      : after.stoppedAt === before.stoppedAt && after.stopReason === before.stopReason);
    // The cutoff row is the work item. Re-read it after a lost reply without
    // dispatching anything. Late counts and key rotation cannot create a
    // second request for this activation or prove restoration.
    const manualRestoration = includeManualRestoration && Object.freeze({
      status: 'ManualRestorationRequired', action: 'restore_original_handling',
      instruction: 'Check the original line now. Restore its approved handling if needed, then verify test forwarding is off.',
      requestId: sha256(JSON.stringify([PURPOSE, 'manual-restoration/1', scope])),
      activationRef: scope, stoppedAt: after.stoppedAt, stopReason: after.stopReason,
    });
    const connectedCalls = final?.connected ?? after.handledCount;
    return Object.freeze({ status: 'AutomaticCutoffRestorationRequired',
      ...(manualRestoration ? { manualRestoration } : {}),
      stoppedAt: after.stoppedAt, stopReason: after.stopReason,
      ...(fenced ? { settledCalls: after.handledCount } : {}),
      ...(final?.lateStart ? { connectionReviewRequired: true }
        : { connectedCalls, inFlightOvershoot: Math.max(0, connectedCalls - after.callLimit) }) });
  }

  // The historical role has no primary scan or write capability. Use the
  // budgeted independent pages and dual-store lookups from the signed chain.
  async function verifyReportClosure(d, source) {
    if (!fenced) return requireAutomaticClosure(d);
    const audit = connectionLedger(source);
    const admissions = await source.queryBounded(receipts, 'DEPLOYMENT_ID', d.deploymentId, 'RECEIVED_AT',
      JOURNAL_LIMIT, { RECEIPT_KIND: 'telnyx_admission' });
    requireEvidence(Array.isArray(admissions));
    const ledger = await audit.read(d, admissions, timestamp(d.stoppedAt));
    // An unobserved admission might have changed the first cutoff. Never
    // infer a disconnect from a missing receipt or a later handled count.
    requireEvidence(ledger.rows.length === admissions.length);
    requireAutomaticClosure(d, ledger);
    if (d.stopReason === 'call_limit_reached') requireEvidence(await audit.witnessed(ledger, d.stoppedAt));
  }

  function requireAutomaticClosure(d, ledger) {
    requireClosedState(d, ledger);
    if (fenced) {
      // A connection cutoff has its own mutation. A terminal can record
      // a quiet-line expiry and append its handled key in a single CAS.
      requireEvidence((d.stopReason !== 'call_limit_reached' || d.countVersion > d.minimumCountVersion)
        && timestamp(d.stoppedAt) === Math.min(ledger.reachedAt ?? Infinity, timestamp(d.expiresAt)));
    }
  }

  function requireClosedState(d, ledger) {
    const cutoff = timestamp(d.stoppedAt);
    requireEvidence(d.testStatus === 'Completed' && !d.rollbackClaimActive
      && cutoff >= timestamp(d.actualStartAt) && cutoff <= now() && timestamp(d.row.UPDATED_AT) >= cutoff
      // With no count mutation the expiry itself must advance the fence.
      && (d.handledCount > 0 || d.countVersion > d.minimumCountVersion)
      && ((d.stopReason === 'seven_day_limit_reached' && d.stoppedAt === d.expiresAt)
        || (d.stopReason === 'call_limit_reached' && (fenced ? ledger.connected : d.handledCount) >= d.callLimit
          && cutoff < timestamp(d.expiresAt))));
  }

  // Check the originating line immediately, even while a previously admitted
  // call is still open. This proof cannot satisfy a settled inventory review.
  function cutoffHandlingReader() {
    const observeRoute = restorationReader(input.cutoffHandling);
    async function closedSnapshot() {
      const d = await approvedDeployment();
      const ledger = fenced ? await connections.read(d) : null;
      requireAutomaticClosure(d, ledger);
      requireEvidence(d.coverageMode === 'AfterHoursOnly' && /^[1-9][0-9]*$/.test(String(d.row.ROWID))
        && await readHold() === null);
      return structuredClone({ row: d.row, activation: d.activation, ledger });
    }
    async function observeCutoffHandling(...args) {
      requireEvidence(!args.length);
      const started = now();
      const before = await closedSnapshot();
      const { ROWID, STOP_REASON, STOPPED_AT } = before.row;
      const stopRef = seal('automatic-handling/1', scope, pin.activationEventKey, ROWID, STOP_REASON, STOPPED_AT);
      const stoppedAt = timestamp(STOPPED_AT);
      await observeRoute(stopRef, Math.max(started, stoppedAt), stoppedAt, async observedAt => {
        const after = await closedSnapshot();
        const finished = now();
        requireEvidence(isDeepStrictEqual(before, after) && finished >= observedAt
          && finished - started <= config.maxSignatureAgeMs);
      });
      return Object.freeze({ status: 'OriginalHandlingObserved' });
    }
    return Object.freeze({ observeCutoffHandling });
  }

  async function closedDeployment() {
    const d = await approvedDeployment();
    if (d.testStatus === 'Stopped') {
      const cutoff = Date.parse(d.stoppedAt);
      requireEvidence(cutoff >= Date.parse(d.actualStartAt) && cutoff <= now());
      // A stop-admission owner is never a rollback. Require the independently
      // persisted revocation chain and completed claim on every inventory pass.
      const proven = await assertStoppedReportEvidence(store, d, config);
      // Historical inventory can still be inspected. It cannot become an
      // operator-stop report by omitting both the hold and its observer.
      if (d.stopReason === 'operator_requested' && (compareSources || prepareSources)) requireEvidence(manual);
      requireEvidence(!automaticOnly && (!manual || (d.stopReason === 'operator_requested'
        && cutoff < Date.parse(d.expiresAt))));
      return proven;
    }
    requireEvidence(!manual);
    // A fenced report proves the cutoff against each complete inventory
    // below. A separate scan could describe a different set of admissions.
    if (fenced) requireEvidence(d.testStatus === 'Completed' && !d.rollbackClaimActive);
    else requireAutomaticClosure(d);
    return d;
  }

  // Only a restored final report can use this selector. Each snapshot
  // reads all three groups anew. Keep the exact stop-key and deployment
  // reads independent, and never fall back after a full or ambiguous page.
  async function reportGroups(d, admissionCount) {
    if (!reconcileFinal || !restoredAt || !store.queryTelnyxReportGroup
      || admissionCount * 3 >= JOURNAL_LIMIT) return null;
    const groups = Object.create(null);
    await Promise.all(['owners', 'calls', manual ? 'manual' : 'automatic'].map(async name => {
      const kinds = TELNYX_REPORT_GROUPS[name];
      const rows = await store.queryTelnyxReportGroup(d.deploymentId, name);
      requireEvidence(Array.isArray(rows) && rows.length < JOURNAL_LIMIT && rows.every(row =>
        row.DEPLOYMENT_ID === d.deploymentId && kinds.includes(row.RECEIPT_KIND)));
      for (const kind of kinds) groups[kind] = rows.filter(row => row.RECEIPT_KIND === kind);
    }));
    return groups;
  }

  function activationOwner(d) {
    requireEvidence(/^[1-9][0-9]*$/.test(String(d.row.ROWID)));
    return seal('office-activation/1', d.row.ROWID, pin.activationEventKey, canonicalJson(d.activation));
  }

  // Reconcile a previous send even after the test stops. This reader has
  // no issuance, intake mutation or mail submission capability. A current
  // dispute or completed report still prevents a new observation.
  async function reconcileOffice(entry, deployment, terminal, call, event, conversation, intake, request) {
    const { officeReader } = require('./telnyx-office-receipt');
    const { auditor, active, observe, acknowledge } = officeReader(input.officeReceipt, {
      fields: admissionFields, pin, now, seal, signedRead, boundedRead, timeout: config.platformTimeoutMs,
      sender: config.mailFrom, signers: [admissionKey, terminalKey], readers: [readAdmission, readTerminal],
    });
    const { admissionDigest } = entry;
    const unique = auditor.unique;
    requireEvidence(auditor !== store && unique !== store.unique);
    const load = async kind => {
      const key = keyFor(kind, admissionRef);
      const [local, independent] = await Promise.all([find(key),
        boundedRead(() => unique.call(auditor, receipts, 'EVENT_KEY', key), config.platformTimeoutMs)]);
      requireEvidence(isDeepStrictEqual(local, independent) && unique === auditor.unique);
      return structuredClone(local);
    };
    const audit = () => Promise.all(['office', 'office_claim', 'office_accepted', 'office_inbox', 'office_ack'].map(load));
    const journal = await audit();
    const [owner, claim, accepted] = journal;
    requireEvidence(owner && claim);
    const history = () => officeHistory(deployment, entry, intake, journal.filter(Boolean));
    history();

    // A signed correction can land during the slower independent reads.
    // Check it last. Stop alone never invalidates an earlier delivery.
    async function requireCurrent() {
      const fresh = await approvedDeployment(entry.admission);
      requireEvidence(activationOwner(fresh) === activationOwner(deployment)
        && isDeepStrictEqual(fresh.configuration, deployment.configuration)
        && fresh.countedCallKeys.includes(entry.callKey)
        && await find(keyFor('intake-dispute', admissionRef)) === null);
      active();
    }

    async function current() {
      active();
      const observed = await Promise.all([
        readEntry(), signedRead(readTerminal, terminalKey, 'terminal', TERMINAL,
          { scope, admissionRef, admissionDigest }, config.platformTimeoutMs),
        store.unique(calls, 'CALL_KEY', entry.callKey), find(event.EVENT_KEY), find(conversation.EVENT_KEY),
        find(intake.EVENT_KEY), find(request.EVENT_KEY), audit(),
      ]);
      requireEvidence(isDeepStrictEqual([entry, terminal, call, event, conversation, intake, request, journal], observed));
      await requireCurrent();
    }

    async function retain(index, kind, data) {
      const at = journal[index]?.RECEIVED_AT ?? new Date(active()).toISOString();
      const expected = receipt(entry, kind, keyFor(kind, admissionRef),
        { scope, admissionDigest, ...data, recordedAt: at }, at);
      if (!journal[index]) {
        await current();
        journal[index] = structuredClone(await reserve(expected));
      }
      immutable(journal[index], expected);
      history();
      await current();
    }

    await requireCurrent();
    const message = await observe(claim, deployment.configuration, stored(owner.EVENT_DATA_JSON).contentDigest);
    await retain(3, 'office_inbox', { claim: officeClaimId(claim), ...message });
    if (acknowledge) {
      const arrival = officeArrivalId(journal[3]);
      const action = await acknowledge(arrival);
      requireEvidence(action.acknowledgedAt >= message.receivedAt);
      await retain(4, 'office_ack', { arrival, ...action });
    }
    return Object.freeze({ status: 'OfficeReceiptVerified', providerAccepted: Boolean(accepted),
      receivedAt: message.receivedAt, acknowledgedAt: journal[4] ? stored(journal[4].EVENT_DATA_JSON).acknowledgedAt : null });
  }

  const officeClaimId = row => seal('office-claim/1', row.ROWID, row.PAYLOAD_FINGERPRINT);
  const officeArrivalId = row => seal('office-arrival/1', row.ROWID, row.PAYLOAD_FINGERPRINT);

  // Inspect the office journal independently of the legacy notification
  // table. A submission is never evidence of receipt or human follow-up.
  function officeHistory(d, entry, intake, list) {
    const kind = name => list.find(row => row.RECEIPT_KIND === 'telnyx_' + name);
    const owner = kind('office');
    const claim = kind('office_claim');
    const accepted = kind('office_accepted');
    const inbox = kind('office_inbox');
    const acknowledgment = kind('office_ack');
    requireEvidence(owner && intake && !noRequest(intake) && (!(accepted || inbox) || claim)
      && (!acknowledgment || inbox)
      && list.length === [owner, claim, accepted, inbox, acknowledgment].filter(Boolean).length);
    const original = stored(intake.EVENT_DATA_JSON);
    const { admissionDigest, admission: { admissionRef: ref } } = entry;
    const identity = [];
    function check(row, name, data, after) {
      const at = row.RECEIVED_AT;
      requireEvidence(timestamp(at) >= timestamp(after) && timestamp(at) <= now());
      immutable(row, receipt(entry, name, keyFor(name, ref),
        { scope, admissionDigest, ...data, recordedAt: at }, at));
      identity.push(String(row.ROWID), row.PAYLOAD_FINGERPRINT);
    }
    const { contentDigest } = stored(owner.EVENT_DATA_JSON);
    requireEvidence(digest(contentDigest) && original.officeFollowUpRequired === true);
    check(owner, 'office', { activation: activationOwner(d), requestOwner: original.requestOwner,
      intakeOwner: seal('intake-owner', intake.ROWID, intake.PAYLOAD_FINGERPRINT),
      contentDigest, status: 'pending_review' }, intake.RECEIVED_AT);
    if (claim) {
      const { attempt, permit } = stored(claim.EVENT_DATA_JSON);
      requireEvidence(digest(attempt) && digest(permit));
      const data = { draft: seal('office-owner/1', owner.ROWID, owner.PAYLOAD_FINGERPRINT), attempt, permit };
      check(claim, 'office_claim', data, owner.RECEIVED_AT);
      if (accepted) check(accepted, 'office_accepted', { ...data, claimRow: String(claim.ROWID) }, claim.RECEIVED_AT);
    }
    if (inbox) {
      const { receivedAt, message } = stored(inbox.EVENT_DATA_JSON);
      requireEvidence(digest(message) && Number.isSafeInteger(receivedAt)
        && receivedAt >= timestamp(claim.RECEIVED_AT) && receivedAt <= timestamp(inbox.RECEIVED_AT));
      check(inbox, 'office_inbox', { claim: officeClaimId(claim), receivedAt, message }, claim.RECEIVED_AT);
      if (acknowledgment) {
        const { acknowledgedAt, action } = stored(acknowledgment.EVENT_DATA_JSON);
        requireEvidence(digest(action) && Number.isSafeInteger(acknowledgedAt)
          && acknowledgedAt >= receivedAt && acknowledgedAt <= timestamp(acknowledgment.RECEIVED_AT));
        check(acknowledgment, 'office_ack', { arrival: officeArrivalId(inbox), acknowledgedAt, action }, inbox.RECEIVED_AT);
      }
    }
    return { digest: seal('office-history/1', ...identity), accepted: Boolean(accepted), received: Boolean(inbox),
      acknowledged: Boolean(acknowledgment), uncertain: Boolean(claim && !accepted && !inbox), pending: !claim };
  }

  async function inventoryRows(d, admissionCount) {
    const grouped = await reportGroups(d, admissionCount);
    const snapshot = await isolated(d, true, grouped);
    if (manual) {
      const claims = grouped ? grouped.control_claim : await store.queryBounded(receipts, 'DEPLOYMENT_ID', d.deploymentId,
        'RECEIVED_AT', 2, { RECEIPT_KIND: 'control_claim' });
      const [claim] = claims;
      const heldAt = timestamp(snapshot.hold.RECEIVED_AT);
      requireEvidence(claims.length === 1 && claim.STATUS === 'Completed' && heldAt >= timestamp(d.actualStartAt)
        && timestamp(claim.RECEIVED_AT) >= heldAt && timestamp(claim.RECEIVED_AT) <= timestamp(d.stoppedAt)
        && timestamp(claim.PROCESSED_AT) >= timestamp(d.stoppedAt) && timestamp(claim.PROCESSED_AT) <= now());
      snapshot.claim = claim;
    }
    // A later replay of the original result cannot resolve a signed dispute.
    // Check on both inventory passes without blocking terminal redelivery.
    const disputes = grouped ? grouped.telnyx_dispute : await store.queryBounded(receipts, 'DEPLOYMENT_ID', d.deploymentId,
      'RECEIVED_AT', 1, { RECEIPT_KIND: 'telnyx_dispute' });
    requireEvidence(!disputes.length);
    const { rows, events, conversations, proofs, intakes, requests, owners } = snapshot;
    // Older read-only reporting views expose the per-kind selector only.
    // Choose up front. Never fall back after an incomplete grouped read.
    async function officeGroup(name) {
      const kinds = TELNYX_REPORT_GROUPS[name];
      let page;
      // The first inventory may have no preliminary admission page.
      // Size both reads from their own verified proof rows so they use
      // the same ordering even when 25 calls have 125 office records.
      if (store.queryTelnyxReportGroup && proofs.length * kinds.length < JOURNAL_LIMIT) {
        page = await store.queryTelnyxReportGroup(d.deploymentId, name);
        requireEvidence(Array.isArray(page) && page.length < JOURNAL_LIMIT);
      } else {
        const sets = await Promise.all(kinds.map(kind =>
          store.queryBounded(receipts, 'DEPLOYMENT_ID', d.deploymentId, 'RECEIVED_AT', JOURNAL_LIMIT,
            { RECEIPT_KIND: kind })));
        requireEvidence(sets.every((set, i) => Array.isArray(set) && set.length < JOURNAL_LIMIT
          && set.every(row => row.RECEIPT_KIND === kinds[i])));
        page = sets.flat();
      }
      requireEvidence(page.every(row => kinds.includes(row.RECEIPT_KIND) && row.DEPLOYMENT_ID === pin.deploymentId
        && (row.RECEIPT_KIND === 'telnyx_connection' ? proofs : intakes).some(item => item.CALL_KEY === row.CALL_KEY)));
      return page;
    }
    const combined = fenced && grouped !== null && proofs.length * TELNYX_REPORT_GROUPS.pilotDelivery.length < JOURNAL_LIMIT;
    const page = requestKindRequired
      ? (await Promise.all(['office', combined ? 'pilotDelivery' : 'delivery'].map(officeGroup))).flat() : [];
    const office = combined ? page.filter(row => row.RECEIPT_KIND !== 'telnyx_connection') : page;
    snapshot.office = office;
    const receiptRows = [events, conversations, proofs, ...owners, intakes, requests, office].flat();
    if (fenced) {
      const reportRows = combined ? page.filter(row => row.RECEIPT_KIND === 'telnyx_connection') : undefined;
      const ledger = await connections.read(d, proofs, timestamp(d.stoppedAt), reportRows);
      requireEvidence(ledger.rows.length === proofs.length && ledger.connected === d.handledCount);
      snapshot.connections = ledger;
      receiptRows.push(...ledger.rows);
    }
    if (manual) receiptRows.push(snapshot.hold, snapshot.claim);
    // Every admission has a terminal owner. Only connected admissions have
    // a conversation, canonical call and a slot in the handled counter.
    requireEvidence(rows.length === d.handledCount && conversations.length === d.handledCount
      && proofs.length >= d.handledCount && [events, ...owners].every(group => group.length === proofs.length)
      && [...rows, ...receiptRows].every(row => /^[1-9][0-9]*$/.test(String(row.ROWID)))
      && intakes.filter(item => !noRequest(item)).length === requests.length
      && new Set(receiptRows.map(row => String(row.ROWID))).size === receiptRows.length
      && new Set(rows.map(row => String(row.ROWID))).size === d.handledCount
      && !(await store.queryBounded(config.tables.NOTIFICATION_TABLE, 'DEPLOYMENT_ID',
        pin.deploymentId, 'UPDATED_AT', 1)).length);
    return snapshot;
  }

  async function recheckClosedInventory(d, deploymentRow, before, started, observedAt) {
    const after = await inventoryRows(d, before.proofs.length);
    const fresh = await closedDeployment();
    if (fenced && fresh.testStatus === 'Completed') requireAutomaticClosure(fresh, after.connections);
    // A manual stop begun before expiry can commit during either final
    // inventory pass without changing the deployment or the call journals.
    // Check its separate owner last, including after Analytics and CRM reads.
    requireEvidence(isDeepStrictEqual(await readHold(), before.hold));
    const finished = now();
    requireEvidence(isDeepStrictEqual(before, after) && isDeepStrictEqual(deploymentRow, fresh.row)
      && finished >= observedAt && finished - started <= config.maxSignatureAgeMs);
    return { fresh, finished };
  }

  function verifyCountOrder(d, windows) {
    const cutoff = Date.parse(d.stoppedAt);
    const deploymentUpdated = timestamp(d.row.UPDATED_AT);
    requireEvidence(deploymentUpdated >= cutoff);
    let earliest = Date.parse(d.actualStartAt);
    // A count is committed between receipt and completion. Overlapping
    // workers can finish in either order, so compare feasible count times
    // in the counter's append order rather than sorting by hangup.
    for (const [index, key] of d.countedCallKeys.entries()) {
      const window = windows.get(key);
      requireEvidence(window && window.priorCount <= index && deploymentUpdated >= window.received);
      earliest = Math.max(earliest, window.received);
      if (index + 1 === d.callLimit) {
        // A count stop is part of this exact mutation. A different stop
        // can win only if the 25th count did not already occur before it.
        // A fenced pilot closes from independently verified connections.
        // The 25th terminal may arrive much later and in a different order.
        if (!fenced && d.stopReason === 'call_limit_reached') requireEvidence(earliest <= cutoff);
        earliest = Math.max(earliest, cutoff);
      }
      requireEvidence(earliest <= window.countedBy);
    }
    // A late count may record expiry in its own mutation. If the last
    // append had already finished, only a separate stop could close the test.
    const last = windows.get(d.countedCallKeys.at(-1));
    if (d.testStatus === 'Stopped' || !last || last.countedBy < cutoff) {
      requireEvidence(d.countVersion > d.minimumCountVersion);
    }
  }

  async function comparePartition(partition, type, expected, started) {
    const requested = now();
    const remainingMs = started + config.maxSignatureAgeMs - requested;
    requireEvidence(requested >= started && remainingMs > 0);
    const observed = await boundedRead(async signal => {
      const response = await readCompleteScope(partition, type, { signal });
      exact(response, ['scope', 'recordType', 'rows', 'complete', 'bindingVerified', 'observedAt']);
      requireEvidence(Array.isArray(response.rows) && response.rows.length === expected.length);
      return structuredClone(response);
    }, Math.min(config.platformTimeoutMs, remainingMs));
    const at = Date.parse(observed.observedAt);
    requireEvidence(observed.recordType === type && observed.complete === true && observed.bindingVerified === true
      && isDeepStrictEqual(observed.scope, partition) && at >= requested && at <= now()
      && new Date(at).toISOString() === observed.observedAt);
    const remaining = new Map(expected.map(fact => [fact.RECORD_KEY, fact]));
    const hashes = [];
    for (const row of observed.rows) {
      const fact = remaining.get(row?.RECORD_KEY);
      requireEvidence(fact && remaining.delete(row.RECORD_KEY)
        && isDeepStrictEqual(row, { ...fact, PAYLOAD_HASH: sha256(canonicalJson(fact)) }));
      hashes.push(row.PAYLOAD_HASH);
    }
    requireEvidence(remaining.size === 0);
    return hashes.sort();
  }

  async function settledHistory(partition, expected, started) {
    const requested = now();
    const remainingMs = started + config.maxSignatureAgeMs - requested;
    requireEvidence(requested >= started && remainingMs > 0);
    const observed = await boundedRead(async signal => {
      const response = await readSettledSources(partition, { signal });
      exact(response, ['scope', 'observedAt', 'historyDigest', 'latest',
        ...(withFinal ? ['fullHistoryDigest', 'final', 'baseSettledAt'] : [])]);
      requireEvidence(Array.isArray(response.latest) && response.latest.length === expected.length);
      return structuredClone(response);
    }, Math.min(config.platformTimeoutMs, remainingMs));
    requireEvidence(Number.isSafeInteger(observed.observedAt) && observed.observedAt >= requested
      && observed.observedAt <= now() && digest(observed.historyDigest)
      && isDeepStrictEqual(observed.scope, partition) && isDeepStrictEqual(observed.latest, expected));
    if (withFinal) requireEvidence(digest(observed.fullHistoryDigest)
      && observed.fullHistoryDigest !== observed.historyDigest
      && Number.isSafeInteger(observed.baseSettledAt) && observed.baseSettledAt <= started
      && Array.isArray(observed.final) && observed.final.length === 2 && observed.final.every(digest));
    return { historyDigest: observed.historyDigest, fullHistoryDigest: observed.fullHistoryDigest,
      final: observed.final, baseSettledAt: observed.baseSettledAt };
  }

  async function crmReadback(summary, started, readyAt) {
    const identity = reportSummaryIdentity(config, summary);
    const operation = structuredClone(await store.unique(config.tables.OPERATION_TABLE, 'OPERATION_KEY', identity.operationKey));
    requireEvidence(operation?.OPERATION_KEY === identity.operationKey
      && operation.OPERATION_FINGERPRINT === identity.operationFingerprint
      && operation.ACTION === REPORT_SUMMARY_ACTION && operation.CRM_DEAL_ID === summary.dealId
      && operation.OPERATION_PAYLOAD_JSON === JSON.stringify(summary)
      && operation.SOURCE_ENVIRONMENT === config.environment && operation.SOURCE_REVISION === config.sourceRevision
      && operation.STATUS === 'completed' && operation.LAST_OUTCOME === 'report_summary_readback_confirmed'
      && /^[1-9][0-9]*$/.test(String(operation.ROWID))
      && /^[1-9][0-9]*$/.test(String(operation.OPERATION_VERSION))
      // Even a no-change projection must have been created, claimed and
      // confirmed after all of the reviewed source records were available.
      && Number.isSafeInteger(Number(operation.OPERATION_VERSION)) && Number(operation.OPERATION_VERSION) >= 3
      && timestamp(operation.CREATED_AT) >= readyAt
      && timestamp(operation.UPDATED_AT) >= timestamp(operation.CREATED_AT) && timestamp(operation.UPDATED_AT) <= started);
    const requested = now();
    const remainingMs = started + config.maxSignatureAgeMs - requested;
    requireEvidence(requested >= started && remainingMs > 0);
    const observed = await boundedRead(async signal => structuredClone(await readCrmProjection(summary, { signal })),
      Math.min(config.platformTimeoutMs, remainingMs));
    exact(observed, ['observedAt', 'operationKey', 'summaryDigest', 'projectionDigest']);
    requireEvidence(Number.isSafeInteger(observed.observedAt) && observed.observedAt >= requested
      && observed.observedAt <= now() && observed.operationKey === identity.operationKey
      && observed.summaryDigest === sha256(canonicalJson(summary)) && digest(observed.projectionDigest));
    return seal('crm-readback', sha256(canonicalJson(operation)), observed.projectionDigest);
  }

  function requireCompleteIntake(deployment, facts, sourceVersions, callbackRequests) {
    // A confirmed but unresolved inquiry is reportable. A counted terminal
    // still waiting for intake is not. The renderer also requires connections
    // to begin inside the test period, even for an earlier valid admission.
    requireEvidence(callbackRequests !== null && sourceVersions.every(([, version]) => version === 3)
      && facts.every(call => call.HANDLED_RECORDED && typeof call.OFFICE_FOLLOW_UP_REQUIRED === 'boolean'
        && call.STARTED_AT >= deployment.ACTUAL_START_AT && call.STARTED_AT <= deployment.STOPPED_AT));
  }

  function finalSources(d, deployment, facts, sourceVersions, settled, started) {
    const testEndReason = STOP_REASON_TO_CRM.get(d.stopReason) || ROLLBACK_CONTROL_REASON_TO_CRM.get(d.stopReason);
    requireEvidence((withFinal || settled.settlementDigest === expectedSettlement) && testEndReason);
    requireCompleteIntake(deployment, facts, sourceVersions, settled.callbackRequests);
    const count = predicate => facts.filter(predicate).length;
    const report = {
      schemaVersion: 2, clientId: d.clientId, deploymentId: d.deploymentId,
      configurationVersionId: d.configurationVersionId, configurationVersion: d.configurationVersion,
      engagementType: d.engagementType, capabilityProfile: d.capabilityProfile,
      testStart: deployment.ACTUAL_START_AT, testEnd: deployment.STOPPED_AT, testEndReason,
      sourceVersions, sourceModifiedAt: facts.reduce((latest, call) =>
        call.SOURCE_MODIFIED_AT > latest ? call.SOURCE_MODIFIED_AT : latest, deployment.SOURCE_MODIFIED_AT),
      handledCallCount: d.handledCount, callLimit: d.callLimit, callsCaptured: facts.length,
      inFlightOvershoot: settled.inFlightOvershoot,
      qualifiedOpportunities: count(call => ['potential_job', 'urgent_potential_job'].includes(call.OUTCOME)),
      existingCustomerCalls: count(call => call.OUTCOME === 'existing_customer'),
      outOfAreaOrWrongFitCalls: count(call => ['out_of_area', 'unsupported_service'].includes(call.OUTCOME)),
      urgentRequests: count(call => call.URGENCY_CLASS === 'urgent'),
      officeFollowUpCalls: count(call => call.OFFICE_FOLLOW_UP_REQUIRED),
      // Neither carrier time nor AI time satisfies the existing duration
      // contract. Only zero verified connections prove zero bookable calls.
      bookableOpportunities: facts.length ? null : 0, actualAverageCallDurationSeconds: null,
      durationEvidenceComplete: false, durationWithheldCalls: facts.length, legacySchemaCallsWithheld: 0,
      structuredAnalysisComplete: false, workflowFailureEvidenceComplete: false, observedWorkflowFailures: null,
      expectedMonthlyConnectedMinutesMin: null, expectedMonthlyConnectedMinutesMax: null, recommendedPaidCoverage: null,
      dataConfidenceNotes: [
        facts.some(call => ['caller_abandoned', 'spam'].includes(call.OUTCOME))
          ? 'Counts reflect the verified connections and signed call outcomes. Office follow-up does not prove a callback.'
          : 'Counts reflect the verified connected calls and their signed intake. Office follow-up does not prove a callback.',
        'Duration, expanded analysis, workflow failures, paid coverage and monthly minutes remain unverified.',
        'The total includes ' + settled.inFlightOvershoot + ' calls above the limit admitted before cutoff.',
      ],
    };
    const finalResultCandidate = createOutboxRow('final_test_result', finalTestResultFact(config, d, d.row, report),
      new Date(started).toISOString());
    // Only the private post-import inspection builds an operation template.
    // Neither the pre-import preview nor the draft reader receives one.
    const operation = inspectImport && buildCrmReportOperation(config, d, report, new Date(started).toISOString());
    const crmSummaryCandidate = inspectImport ? operation.summary : buildCrmReportSummary(config, d, report);
    const finalSourceDigest = seal('final-source-review', settled.settlementDigest, finalResultCandidate.OUTBOX_KEY,
      finalResultCandidate.PAYLOAD_HASH, sha256(canonicalJson(crmSummaryCandidate)));
    if (withFinal) requireEvidence(finalSourceDigest === expectedFinal);
    return Object.freeze({ ...settled, status: 'FinalSourcesPreparedReportHeld',
      ...(inspectImport ? { operation: Object.freeze(operation.row) } : {}),
      finalResultCandidate, crmSummaryCandidate, finalSourceDigest });
  }

  async function reportSources(d, deploymentRow, deployment, before, started, observedAt, result, verifiedOffice) {
    // Count-only calls stay unresolved. Intake contributes verified
    // classifications only, never a duration estimate or recovered value.
    requireEvidence(timestamp(deploymentRow.UPDATED_AT) <= started);
    // Capture the signed choice before facts are sorted for export. The call
    // key joins it to the private draft without adding a column to Analytics.
    const callbackRequestsByKey = Object.create(null);
    const requestKindsByKey = requestKindRequired ? Object.create(null) : null;
    const officeByKey = Object.create(null);
    const facts = before.rows.map(row => {
      const canonical = stored(row.CANONICAL_CALL_JSON);
      const fact = normalizeFactTimestamps('call', callFact(config, row, canonical));
      requireEvidence(!Object.hasOwn(callbackRequestsByKey, fact.CALL_KEY)
        && (canonical.callbackRequested !== true || fact.OFFICE_FOLLOW_UP_REQUIRED === true));
      callbackRequestsByKey[fact.CALL_KEY] = canonical.callbackRequested;
      // A signed no-request disposition has no intake kind. Preserve that
      // uncertainty without manufacturing intent for historical activations.
      if (requestKindsByKey) requestKindsByKey[fact.CALL_KEY] = canonical.noRequest ? 'unknown' : canonical.requestKind;
      // The journal uses a physical call key. Join before sorting the
      // exported facts, keeping the evidence out of the Analytics rows.
      if (verifiedOffice.has(row.CALL_KEY)) {
        requireEvidence(fact.OFFICE_FOLLOW_UP_REQUIRED === true && fact.HANDLED_RECORDED === true);
        officeByKey[fact.CALL_KEY] = verifiedOffice.get(row.CALL_KEY);
      }
      return fact;
    });
    requireEvidence(Object.keys(officeByKey).length === verifiedOffice.size);
    requireEvidence([deployment, ...facts].every(fact => Date.parse(fact.SOURCE_MODIFIED_AT) <= started
      && fact.SOURCE_MODIFIED_AT >= (fact.ENDED_AT || fact.STOPPED_AT)));
    const versions = before.rows.map(row => ['c:' + row.CALL_KEY.slice('call_'.length), Number(row.CALL_VERSION)])
      .sort(([a], [b]) => a < b ? -1 : 1);
    const sourceSet = crmReportSourceSet(config, d, versions);
    const requests = Object.values(callbackRequestsByKey);
    const callbackRequests = requests.every(value => typeof value === 'boolean')
      ? requests.filter(Boolean).length : null;
    const candidates = () => {
      const at = new Date(started).toISOString();
      return [createOutboxRow('deployment', deployment, at),
        ...facts.sort((a, b) => a.RECORD_KEY < b.RECORD_KEY ? -1 : 1)
          .map(fact => createOutboxRow('call', fact, at))];
    };
    if (enqueue) {
      requireEvidence(enqueueForInventoryDigest === result.inventoryDigest);
      requireCompleteIntake(deployment, facts, sourceSet.sourceVersions, callbackRequests);
      return candidates();
    }
    if (prepareSources) {
      // These are private candidates for a separate, approved outbox writer.
      // Never insert here. Even a Pending row can wake a connected sync job.
      requireEvidence(expectedInventory === result.inventoryDigest);
      return Object.freeze({ ...result, status: 'AnalyticsSourcesPreparedReportHeld',
        candidates: Object.freeze(candidates()) });
    }
    const partition = Object.freeze({ CLIENT_KEY: deployment.CLIENT_KEY, DEPLOYMENT_KEY: deployment.DEPLOYMENT_KEY,
      CONFIGURATION_VERSION: deployment.CONFIGURATION_VERSION, ENGAGEMENT_TYPE: deployment.ENGAGEMENT_TYPE,
      ENVIRONMENT: deployment.ENVIRONMENT, SOURCE_REVISION: deployment.SOURCE_REVISION });
    // A remote row can exist even if the import reply was lost. Independently
    // read all local versions around the provider comparison, without telling
    // either reader which identities or hashes are expected.
    const expected = verifySettlement && candidates().map(row => [row.OUTBOX_KEY, row.PAYLOAD_HASH])
      .sort(([a], [b]) => a.localeCompare(b));
    const history = verifySettlement && await settledHistory(partition, expected, started);
    // Use the fixed-target Analytics reader. Never supply a known-key filter.
    const deployments = await comparePartition(partition, 'deployment', [deployment], started);
    const calls = await comparePartition(partition, 'call', facts, started);
    const reportSourceDigest = seal('report-sources', result.inventoryDigest, JSON.stringify(sourceSet),
      JSON.stringify(deployments), JSON.stringify(calls));
    const settled = verifySettlement && Object.freeze({ ...result, status: 'AnalyticsSourcesSettledReportHeld', reportSourceDigest,
      callbackRequests, settlementDigest: seal('settled-sources', reportSourceDigest, history.historyDigest,
        JSON.stringify(callbackRequests)) });
    // Both post-import modes rebuild the same reviewed facts. Only the
    // independent completed-operation reader may issue draft evidence.
    let crmDigest, finalResult, imported;
    if (withFinal) {
      imported = finalSources(d, deployment, facts, sourceSet.sourceVersions, settled, started);
      const { finalResultCandidate: final, crmSummaryCandidate: summary } = imported;
      requireEvidence(isDeepStrictEqual(history.final, [final.OUTBOX_KEY, final.PAYLOAD_HASH]));
      const readyAt = Math.max(timestamp(summary.testEndAt), timestamp(final.SOURCE_MODIFIED_AT), history.baseSettledAt);
      if (reconcileFinal) crmDigest = await crmReadback(summary, started, readyAt);
      finalResult = Object.freeze(stored(final.PAYLOAD_JSON));
      await comparePartition(partition, 'final_test_result', [finalResult], started);
      if (reconcileFinal) requireEvidence(crmDigest === await crmReadback(summary, started, readyAt));
    } else await comparePartition(partition, 'final_test_result', [], started);
    if (verifySettlement) requireEvidence(isDeepStrictEqual(history, await settledHistory(partition, expected, started)));
    const { fresh, finished } = await recheckClosedInventory(d, deploymentRow, before, started, observedAt);
    if (!verifySettlement) return Object.freeze({ ...result, status: 'AnalyticsSourcesMatchedReportHeld',
      reportSourceDigest });
    if (inspectImport) return Object.freeze({ status: 'FinalImportVerifiedReportHeld',
      inventoryDigest: result.inventoryDigest, settlementDigest: settled.settlementDigest,
      finalSourceDigest: expectedFinal, fullHistoryDigest: history.fullHistoryDigest, operation: imported.operation });
    if (reconcileFinal) {
      const verified = Object.freeze({ ...settled, status: 'FinalSourcesReconciledReportHeld',
        finalSourceDigest: expectedFinal,
        finalReadbackDigest: seal('final-source-readback', expectedFinal, history.fullHistoryDigest, crmDigest) });
      privateCohorts.set(verified, Object.freeze({ partition, started, finished, finalResult,
        fullHistoryDigest: history.fullHistoryDigest, deployment: Object.freeze(deployment),
        requestKindsByKey: requestKindsByKey && Object.freeze(requestKindsByKey),
        callbackRequestsByKey: Object.freeze(callbackRequestsByKey), officeByKey: Object.freeze(officeByKey),
        calls: Object.freeze(facts.map(fact => Object.freeze(fact))) }));
      return verified;
    }
    if (!prepareFinal) return settled;
    const prepared = finalSources(fresh, deployment, facts, sourceSet.sourceVersions, settled, started);
    preparedChecks.set(prepared, async () => {
      const [latest] = await Promise.all([
        settledHistory(partition, expected, started),
        comparePartition(partition, 'deployment', [deployment], started),
        comparePartition(partition, 'call', facts, started),
        comparePartition(partition, 'final_test_result', [], started),
        recheckClosedInventory(d, deploymentRow, before, started, observedAt),
      ]);
      requireEvidence(isDeepStrictEqual(latest, history));
    });
    return prepared;
  }

  // This inventory pass is read-only. Neither source learns our count, call
  // identities or expected digest. Signers must enumerate closed journals,
  // including outstanding admissions, independently of the local tables.
  async function reconcileInventory(...args) {
    requireEvidence(args.length === 0);
    const d = await closedDeployment();
    if (restoredAt) requireEvidence(d.coverageMode === 'AfterHoursOnly');
    const deploymentRow = structuredClone(d.row);
    // Even a disconnected admission owns three receipts. Size the query
    // from the full admission partition, never the connected-call count.
    // Choose the existing per-kind path up front for 34–99 admissions.
    let admissionsPage = null;
    if (reconcileFinal && restoredAt && store.queryTelnyxReportGroup) {
      admissionsPage = structuredClone(await store.queryBounded(receipts, 'DEPLOYMENT_ID', d.deploymentId,
        'RECEIVED_AT', JOURNAL_LIMIT, { RECEIPT_KIND: 'telnyx_admission' }));
      requireEvidence(Array.isArray(admissionsPage) && admissionsPage.length < JOURNAL_LIMIT);
    }
    const before = structuredClone(await inventoryRows(d, admissionsPage?.length));
    if (fenced && d.testStatus === 'Completed') requireAutomaticClosure(d, before.connections);
    if (admissionsPage) requireEvidence(isDeepStrictEqual(admissionsPage, before.proofs));
    const started = now();
    async function readJournals(since) {
      const reference = { scope, challenge: sha256(randomUUID()), stoppedAt: d.stoppedAt, stopReason: d.stopReason };
      const journals = await Promise.all([
        signedRead(readAdmissionInventory, admissionKey, 'admission_inventory', INVENTORY,
          reference, config.platformTimeoutMs, ADMISSION),
        signedRead(readTerminalInventory, terminalKey, 'terminal_inventory', INVENTORY,
          reference, config.platformTimeoutMs, TERMINAL),
      ]);
      for (const { facts } of journals) {
        requireEvidence(Object.keys(reference).every(key => facts[key] === reference[key])
          && facts.status === 'closed_complete' && facts.count === before.proofs.length
          && Number.isSafeInteger(facts.observedAt) && facts.observedAt >= since && facts.observedAt <= now());
      }
      return journals;
    }
    const [admissions, terminals] = await readJournals(started);
    const { rows, events, conversations, proofs, intakes, requests, owners } = before;
    const heldAt = manual ? timestamp(before.hold.RECEIVED_AT) : null;
    const remaining = new Set(d.countedCallKeys);
    const byAdmission = new Map(terminals.entries.map(row => [row.admissionDigest, row]));
    const windows = new Map();
    const identities = [];
    const officeCounts = { pendingReview: 0, uncertain: 0, providerAccepted: 0, received: 0, acknowledged: 0 };
    const verifiedOffice = new Map();
    const seen = new Set();
    function take(group, key) {
      const row = group.find(item => item.EVENT_KEY === key);
      requireEvidence(row && !seen.has(key));
      seen.add(key);
      return row;
    }
    for (const admission of admissions.entries) {
      const entry = entryFrom(admission);
      verifyWindow(d, admission);
      const terminal = byAdmission.get(entry.admissionDigest);
      requireEvidence(terminal && terminal.disconnectedAt <= terminals.facts.observedAt);
      const proof = verifyOriginal(entry, d, take(proofs, entry.proofKey),
        entry.ownerKeys.map((key, i) => take(owners[i], key)));
      // Final revocation can lag Stop. Both the seal and any connection
      // must predate the hold, even if hangup and settlement follow it.
      if (manual) requireEvidence(proof.committedAt < heldAt);
      const pair = terminalFacts(entry, d, proof, terminal);
      if (fenced) {
        const connection = before.connections.rows.find(row => row.CALL_KEY === entry.callKey);
        const recordedAt = connections.matches(connection, entry, proof, terminal);
        requireEvidence(recordedAt <= timestamp(events.find(row => row.CALL_KEY === entry.callKey)?.RECEIVED_AT));
      }
      if (terminal.status === DISCONNECTED) {
        noConnectedWork(before, entry.callKey);
        const settled = take(events, pair.eventKey);
        verifyDisconnected(pair, terminal, settled, started);
        identities.push([entry.callKey, settled.PAYLOAD_FINGERPRINT]);
        continue;
      }
      if (manual) requireEvidence(terminal.connectedAt < heldAt);
      requireEvidence(remaining.delete(entry.callKey) && terminal.conversationEndedAt <= terminals.facts.observedAt);
      const { event, conversation } = pair;
      immutable(take(conversations, conversation.EVENT_KEY), conversation);
      const settled = take(events, event.EVENT_KEY);
      const row = rows.find(item => item.CALL_KEY === entry.callKey);
      const intake = intakes.find(item => item.CALL_KEY === entry.callKey);
      const request = requests.find(item => item.CALL_KEY === entry.callKey);
      windows.set(entry.callKey, countedWindow(entry, terminal, pair, settled, row, intake, started, request));
      const identity = [entry.callKey, event.PAYLOAD_FINGERPRINT];
      if (intake) identity.push(intake.PAYLOAD_FINGERPRINT);
      const journal = before.office.filter(item => item.CALL_KEY === entry.callKey);
      if (journal.length) {
        const history = officeHistory(d, entry, intake, journal);
        identity.push(history.digest);
        if (history.received) verifiedOffice.set(entry.callKey, Object.freeze({
          providerAccepted: history.accepted, received: true, acknowledged: history.acknowledged,
        }));
        if (history.pending) officeCounts.pendingReview++;
        if (history.uncertain) officeCounts.uncertain++;
        if (history.accepted) officeCounts.providerAccepted++;
        if (history.received) officeCounts.received++;
        if (history.acknowledged) officeCounts.acknowledged++;
      }
      identities.push(identity);
    }
    requireEvidence(!remaining.size && byAdmission.size === identities.length);
    verifyCountOrder(d, windows);
    // UPDATED_AT also rotates the retry scanner's cursor. A scan must not
    // create another Analytics version. The stop and verified terminal
    // completions date this closed cohort, including late counted calls.
    // Bind every projected field so a changed fact invalidates preparation.
    const modified = Math.max(timestamp(d.stoppedAt), ...events.map(event => timestamp(event.PROCESSED_AT)));
    const deployment = normalizeFactTimestamps('deployment', deploymentFact(config, d,
      { ...deploymentRow, UPDATED_AT: new Date(modified).toISOString() }));
    // Independent of signer ordering and the one-time read challenge. No
    // report, delivery or financial authority is granted by this comparison.
    identities.sort(([a], [b]) => a < b ? -1 : 1);
    // A grant for the same call set cannot survive a replaced operator
    // stop or rollback claim. Preserve existing automatic inventory digests.
    const closure = manual ? [seal('manual-closure/1', before.hold.ROWID, before.hold.PAYLOAD_FINGERPRINT,
      before.claim.ROWID, before.claim.PAYLOAD_FINGERPRINT, before.claim.RECEIVED_AT, before.claim.PROCESSED_AT)] : [];
    if (fenced) closure.push(seal('pilot-connections/1', JSON.stringify(before.connections.rows.map(row =>
      [row.EVENT_KEY, row.ROWID, row.PAYLOAD_FINGERPRINT]))));
    const result = Object.freeze({ status: 'InventoryVerifiedReportHeld', connectedCalls: windows.size,
      inFlightOvershoot: Math.max(0, windows.size - d.callLimit),
      ...(before.office.length ? { office: Object.freeze(officeCounts) } : {}),
      inventoryDigest: seal('inventory', scope, d.stoppedAt, d.stopReason, d.countVersion,
        JSON.stringify(identities), canonicalJson(deployment), ...closure) });
    let observedAt = Math.max(admissions.facts.observedAt, terminals.facts.observedAt);
    if (restoredAt) {
      const stopRef = seal(manual ? 'manual-restoration/1' : 'automatic-restoration/1',
        scope, d.activationEventKey, d.stopReason, d.stoppedAt, result.inventoryDigest);
      const at = now();
      requireEvidence(at >= observedAt && at - started <= config.maxSignatureAgeMs);
      observedAt = await restoredAt(stopRef, at, timestamp(d.stoppedAt));
    }
    if (automaticOnly && reconcileFinal) {
      // Keep both signed challenges when folding automatic restoration
      // into reconciliation. The second journal must still describe the
      // exact restored cohort before reading its imported facts.
      const at = now();
      requireEvidence(at >= observedAt && at - started <= config.maxSignatureAgeMs);
      const [freshAdmissions, freshTerminals] = await readJournals(at);
      const contents = journal => journal.entries.map(entry => canonicalJson(entry)).sort();
      requireEvidence(isDeepStrictEqual(contents(admissions), contents(freshAdmissions))
        && isDeepStrictEqual(contents(terminals), contents(freshTerminals)));
      observedAt = Math.max(freshAdmissions.facts.observedAt, freshTerminals.facts.observedAt);
    }
    // Bracket all signed observations with one pair of complete local reads.
    await recheckClosedInventory(d, deploymentRow, before, started, observedAt);
    if (compareSources || prepareSources || enqueue) {
      // A signed no-request disposition can flag an abandoned call for
      // internal review. It has no request owner and cannot issue an alert.
      // Every dispatchable follow-up still needs its own verified arrival.
      requireEvidence(!officeCounts.uncertain && !officeCounts.pendingReview
        && (!before.office.length || officeCounts.received === intakes.filter(row => !noRequest(row) &&
          stored(row.EVENT_DATA_JSON).officeFollowUpRequired === true).length));
    }
    if (enqueue) return {
      result, started, observedAt, deploymentRow, before,
      candidates: await reportSources(d, deploymentRow, deployment, before, started, observedAt, result, verifiedOffice),
      recheck: () => recheckClosedInventory(d, deploymentRow, before, started, observedAt),
    };
    if (automaticOnly && !withFinal) return Object.freeze({ ...result, status: 'AutomaticRestorationObservedReportHeld' });
    if (manual && !compareSources && !prepareSources) {
      return Object.freeze({ ...result, status: 'ManualRestorationObservedReportHeld' });
    }
    return compareSources || prepareSources
      ? reportSources(d, deploymentRow, deployment, before, started, observedAt, result, verifiedOffice) : result;
  }
  // This private composition only stages the closed cohort before import.
  // A partial prefix can survive a lost reply. Never overwrite, re-date,
  // or re-submit a row on an uncertain, changed or already active partition.
  function outboxHandoff() {
    const table = config.tables.ANALYTICS_OUTBOX_TABLE;
    const reference = Object.freeze({ scope, projectId: pin.projectId, deploymentId: pin.deploymentId,
      sourceRevision: pin.sourceRevision, inventoryDigest: enqueueForInventoryDigest });
    let attempted = false;

    const canWrite = Object.hasOwn(input, 'reserveBatch') && typeof store.insertTelnyxOutboxOnce === 'function';
    async function handoff(write, args) {
      requireEvidence(!args.length && (!write || !attempted));
      if (write) attempted = true;
      let grant = reference;
      const { candidates, result, started, observedAt, deploymentRow, before, recheck } = await reconcileInventory();
      const expected = new Map(candidates.map(row => [row.OUTBOX_KEY, row]));
      requireEvidence(expected.size === result.connectedCalls + 1 && expected.size < JOURNAL_LIMIT);
      const owners = new Map();
      function owner(row) {
        const candidate = expected.get(row?.OUTBOX_KEY);
        requireEvidence(candidate && /^[1-9]\d{0,29}$/.test(String(row.ROWID))
          && timestamp(row.CREATED_AT) <= now() && row.CREATED_AT >= candidate.SOURCE_MODIFIED_AT);
        // Compare all 39 values, allowing only Catalyst's numeric strings
        // and the original insert time of a pristine pending owner.
        const pending = createOutboxRow(candidate.RECORD_TYPE, stored(candidate.PAYLOAD_JSON), row.CREATED_AT);
        requireEvidence(Object.keys(row).every(key => Object.hasOwn(pending, key)
          || ['ROWID', 'CREATEDTIME', 'MODIFIEDTIME', 'CREATORID'].includes(key))
          && Object.entries(pending).every(([key, value]) =>
            row[key] === value || (typeof value === 'number' && row[key] === String(value))));
        const prior = owners.get(row.OUTBOX_KEY);
        requireEvidence(!prior || (prior.ROWID === row.ROWID && prior.CREATED_AT === row.CREATED_AT));
        owners.set(row.OUTBOX_KEY, row);
      }
      async function inspect(complete) {
        const rows = await store.queryBounded(table, 'DEPLOYMENT_KEY', candidates[0].DEPLOYMENT_KEY,
          'UPDATED_AT', JOURNAL_LIMIT);
        requireEvidence(rows.length <= expected.size && (!complete || rows.length === expected.size)
          && new Set(rows.map(row => row.OUTBOX_KEY)).size === rows.length
          && new Set(rows.map(row => String(row.ROWID))).size === rows.length
          && [...owners.keys()].every(key => rows.some(row => row.OUTBOX_KEY === key)));
        rows.forEach(owner);
      }
      async function current() {
        const at = now();
        requireEvidence(at >= observedAt && at - started <= config.maxSignatureAgeMs);
        requireEvidence(await boundedRead(signal => authorize({ ...grant, signal }), config.platformTimeoutMs) === true);
        if (manual) await recheck();
        requireEvidence(isDeepStrictEqual(deploymentRow,
          await store.unique(config.tables.DEPLOYMENT_TABLE, 'DEPLOYMENT_ID', pin.deploymentId)));
        requireEvidence(!(await store.queryBounded(receipts, 'DEPLOYMENT_ID', pin.deploymentId,
          'RECEIVED_AT', 1, { RECEIPT_KIND: 'telnyx_dispute' })).length
          && isDeepStrictEqual(await readHold(), before.hold));
        const end = now();
        requireEvidence(end >= at && end - started <= config.maxSignatureAgeMs);
        return true;
      }
      requireEvidence(await store.verifyTelnyxOutbox(candidates[0], async () => {
        await current();
        await inspect(!write);
        return true;
      }) === true);
      // Use the same exact key and independent provider-identity protocol
      // as ensureOutboxRow on both sides of one bounded insertRows request.
      const missing = [];
      for (const row of candidates) {
        const saved = await readOutboxOwnership(store, table, row);
        if (saved) owner(saved);
        else {
          requireEvidence(write && !owners.has(row.OUTBOX_KEY));
          missing.push(row);
        }
      }
      if (missing.length) {
        let ambiguous;
        try {
          await store.insertTelnyxOutboxOnce(missing, async () => {
            // The host must atomically consume its pinned grant, never key
            // it by the random owner alone. A cold start cannot reclaim it.
            grant = Object.freeze({ ...reference, batchOwner: sha256(randomUUID()) });
            requireEvidence(await boundedRead(signal => reserveBatch({ ...grant, signal }),
              config.platformTimeoutMs) === true);
            await recheck();
            await inspect(false);
            requireEvidence(missing.every(row => !owners.has(row.OUTBOX_KEY)));
            return current();
          }, async (signal, permitted) => {
            // The full review brackets the write. After SDK login, recheck
            // mutable state in one parallel pass, then read the same grant
            // under the remaining send deadline. Never reserve it again.
            const at = now();
            requireEvidence(at >= observedAt && at - started <= config.maxSignatureAgeMs && permitted());
            const [row, dispute, hold, records, notifications, claims] = await Promise.all([
              store.unique(config.tables.DEPLOYMENT_TABLE, 'DEPLOYMENT_ID', pin.deploymentId),
              store.queryBounded(receipts, 'DEPLOYMENT_ID', pin.deploymentId,
                'RECEIVED_AT', 1, { RECEIPT_KIND: 'telnyx_dispute' }),
              readHold(),
              store.queryBounded(calls, 'DEPLOYMENT_ID', pin.deploymentId, 'UPDATED_AT', JOURNAL_LIMIT),
              store.queryBounded(config.tables.NOTIFICATION_TABLE, 'DEPLOYMENT_ID', pin.deploymentId, 'UPDATED_AT', 1),
              manual ? store.queryBounded(receipts, 'DEPLOYMENT_ID', pin.deploymentId,
                'RECEIVED_AT', 2, { RECEIPT_KIND: 'control_claim' }) : [],
              inspect(false),
            ]);
            requireEvidence(isDeepStrictEqual(row, deploymentRow) && !dispute.length
              && isDeepStrictEqual(hold, before.hold) && isDeepStrictEqual(records, before.rows)
              && !notifications.length && (!manual || isDeepStrictEqual(claims, [before.claim]))
              && missing.every(item => !owners.has(item.OUTBOX_KEY)));
            const checked = now();
            requireEvidence(checked >= at && checked - started <= config.maxSignatureAgeMs && permitted());
            requireEvidence(await authorize({ ...grant, signal }) === true);
            const end = now();
            return end >= checked && end - started <= config.maxSignatureAgeMs;
          });
        } catch (error) {
          // A concurrent owner cannot clear a pre-dispatch denial. Only
          // transport ambiguity permits recovery via the full readback.
          if (!(error instanceof RevenueDeskError && error.code === 'OUTBOX_WRITE_AMBIGUOUS' && error.ambiguous)) throw error;
          ambiguous = error;
        }
        let incomplete = false;
        for (const row of candidates) {
          const saved = await readOutboxOwnership(store, table, row);
          if (saved) owner(saved);
          else incomplete = true;
        }
        if (incomplete && ambiguous) throw ambiguous;
        requireEvidence(!incomplete);
      }
      requireEvidence(await store.verifyTelnyxOutbox(candidates[0], async () => {
        await recheck();
        await current();
        await inspect(true);
        const end = now();
        return end >= observedAt && end - started <= config.maxSignatureAgeMs;
      }) === true);
      return Object.freeze({ ...result, status: 'AnalyticsSourcesPendingReportHeld', pending: expected.size });
    }
    return Object.freeze({
      ...(canWrite ? { enqueueReportSources: (...args) => handoff(true, args) } : {}),
      verifyQueuedSources: (...args) => handoff(false, args),
    });
  }
  if (phase) {
    verifyRestorationBinding(input[phase]);
    // BINDING_ID is part of the signed approval. A later activation cannot
    // substitute the original route, authorization, assistant or any signer.
    const approvalBinding = predecessorRef => 'telnyx_' + sha256(JSON.stringify([
      PURPOSE, 'approval/1', scope, ...signerRefs, predecessorRef,
    ]));
    const create = phase === 'staging' ? require('./telnyx-staging').createStagingRecorder
      : require('./telnyx-activation').createActivationRecorder;
    return create(input[phase], {
      phase, config, store, now, pin, approvalBinding, observe, routeReadback, stopKey, boundedRead, verifyReportClosure,
    });
  }
  if (enqueue) return outboxHandoff();
  if (connectionOnly) {
    verifyAdmissionPins();
    return Object.freeze({ recordConnection });
  }
  if (cutoffOnly) {
    verifyRestorationBinding(input.automaticCutoff);
    return Object.freeze({ checkAutomaticCutoff });
  }
  if (handlingOnly) return cutoffHandlingReader();
  if (stopOnly) return stopReader();
  if (inspectImport) return Object.freeze({ inspectImportedFinal: reconcileInventory });
  if (automaticOnly && !reconcileFinal) return Object.freeze({ observeAutomaticRestoration: reconcileInventory });
  if (office) return Object.freeze({ prepareOfficeHandoff: recordIntake });
  if (delivery) return Object.freeze({ reconcileOfficeReceipt: recordIntake });
  if (intakeOnly) return Object.freeze({ recordIntake });
  if (dispositionOnly) return Object.freeze({ recordDisposition: recordIntake });
  if (reconcileFinal) return Object.freeze({ reconcileFinalSources: reconcileInventory });
  if (prepareFinal) return Object.freeze({ prepareFinalSources: reconcileInventory });
  if (verifySettlement) return Object.freeze({ reconcileSettledSources: reconcileInventory });
  if (compareSources) return Object.freeze({ reconcileReportSources: reconcileInventory });
  if (prepareSources) return Object.freeze({ prepareReportSources: reconcileInventory });
  if (manual) return Object.freeze({ observeManualRestoration: reconcileInventory });
  return Object.freeze(inventoryOnly ? { reconcileInventory } : { admit, settle });
}

module.exports = { createTerminalReader, takeTelnyxDraftCohort, takeOfficeDraft, dispatchOfficeDraft, consumeOfficeSend, recheckPreparedFinal };
