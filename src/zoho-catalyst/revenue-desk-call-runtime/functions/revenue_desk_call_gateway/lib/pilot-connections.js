'use strict';

const { isDeepStrictEqual, types } = require('node:util');
const { invariant } = require('./errors');
const { canonicalJson, sha256 } = require('./analytics-outbox');

const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const id = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/.test(value);
const week = 168 * 60 * 60 * 1000;
const modes = ['AfterHoursOnly', 'NoAnswerOverflowOnly', 'AfterHoursAndOverflow', 'AlwaysOn', 'CustomHours'];
function check(ok) {
  invariant(ok, 'PILOT_CONNECTION_HELD', 'Connection evidence requires reconciliation.', { httpStatus: 409 });
}

function instant(value) {
  if (typeof value !== 'string') return NaN;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value ? ms : NaN;
}

function recordOf(row, fields) {
  return row && !types.isProxy(row) && Object.getPrototypeOf(row) === Object.prototype
    && Reflect.ownKeys(row).length === fields.length && fields.every(name => {
      const field = Object.getOwnPropertyDescriptor(row, name);
      return field?.enumerable && Object.hasOwn(field, 'value');
    });
}

// The original journey owns the connection history across verified route
// revisions. Never turn a replacement activation into a fresh allowance.
function assistedPilotScope(binding) {
  check(recordOf(binding, ['version', 'source', 'scope', 'journeyRef', 'dealRef', 'mainRef', 'deploymentId',
    'routeRef', 'activationRef', 'coverageMode', 'startedAt'])
    && recordOf(binding.scope, ['companyId', 'locationId', 'environment', 'profile']));
  const { version, source, scope, journeyRef, dealRef, mainRef, deploymentId, routeRef, activationRef,
    coverageMode, startedAt } = binding;
  const refs = [journeyRef, dealRef, mainRef, routeRef, activationRef];
  check(version === 'assisted_callback_test_v3' && source === 'synthetic'
    && scope.environment === 'development' && scope.profile === 'free_test'
    && [scope.companyId, scope.locationId, deploymentId].every(id)
    && refs.every(hash) && new Set(refs).size === refs.length && modes.includes(coverageMode)
    && Number.isSafeInteger(startedAt) && startedAt > 0 && startedAt + week <= 8.64e15);
  return sha256(JSON.stringify(['assisted-pilot-connections/3', scope.companyId, scope.locationId,
    journeyRef, dealRef, mainRef, deploymentId, startedAt]));
}

// An admission belongs to exactly one approved route within that history.
// The authenticated host owns the signature, consent and unique reservation.
function assistedAdmissionDigest(binding, admission) {
  const scope = assistedPilotScope(binding);
  check(admission && !types.isProxy(admission) && recordOf(admission, Object.keys(admission))
    && Object.keys(admission).every(name => id(name) && typeof admission[name] === 'string')
    && admission.scope === scope && [admission.admissionRef, admission.sessionRef,
      admission.legRef, admission.consentRef].every(hash));
  return sha256(JSON.stringify(['assisted-pilot-admission/3', scope, binding.routeRef, binding.activationRef,
    binding.coverageMode, canonicalJson(admission)]));
}

// The connection ledger is an observer. A late pickup remains a physical
// event but cannot confirm compliant handling or clear a review hold.
function assistedReservation(entry, committedAt, pickupBefore) {
  const { scope, consentRef, sessionRef, legRef } = entry.admission;
  return { scope, admissionDigest: entry.admissionDigest, committedAt, pickupBefore, consentRef, sessionRef, legRef };
}

function assistedDeployment(binding, deployment) {
  return recordOf(deployment, ['deploymentId', 'row', 'activation', 'coverageMode', 'actualStartAt',
    'expiresAt', 'callLimit', 'countedCallKeys', 'stoppedAt'])
    && deployment.deploymentId === binding.deploymentId && recordOf(deployment.row, ['ROWID'])
    && /^[1-9][0-9]*$/.test(String(deployment.row.ROWID))
    && isDeepStrictEqual(deployment.activation, binding) && deployment.coverageMode === binding.coverageMode
    && instant(deployment.actualStartAt) === binding.startedAt
    && instant(deployment.expiresAt) === binding.startedAt + week && deployment.callLimit === 25
    && Array.isArray(deployment.countedCallKeys)
    && new Set(deployment.countedCallKeys).size === deployment.countedCallKeys.length
    && (deployment.stoppedAt === null || (instant(deployment.stoppedAt) >= binding.startedAt
      && instant(deployment.stoppedAt) <= binding.startedAt + week));
}

/** Synthetic Development composition only. It grants no permission to
 * activate a line or accept an event from a provider. */
function createAssistedPilotConnections(options, binding) {
  check(options.scope === assistedPilotScope(binding) && options.kind === 'assisted_v3_connection'
    && options.admissionKind === 'assisted_v3_admission');
  return connectionLedger(options, Object.freeze({ ...binding, scope: Object.freeze({ ...binding.scope }) }));
}

function createPilotConnections(options) {
  check(options.kind !== 'assisted_v3_connection' && options.admissionKind !== 'assisted_v3_admission');
  return connectionLedger(options, null);
}

/**
 * A connection is a separate observation from both admission and hangup.
 * The provider adapter authenticates the source and checks the original
 * admission. This ledger only joins opaque identifiers. It never opens a
 * media path or increments the settled count.
 */
function connectionLedger({ scope, store, table, kind, admissionKind, limit, now, keyFor, seal, receipt,
  immutable, find, findTerminal }, binding) {
  const key = callKey => keyFor('connection', callKey);

  function projection(entry, proof, source) {
    if (binding) check(assistedAdmissionDigest(binding, entry.admission) === entry.admissionDigest);
    return { scope, admissionDigest: entry.admissionDigest, admissionSeal: proof.admissionSeal,
      conversationRef: source.conversationRef, connectedAt: source.connectedAt };
  }

  function payload(row) {
    try {
      const value = JSON.parse(row.EVENT_DATA_JSON);
      check(value && typeof value === 'object' && !Array.isArray(value));
      return value;
    } catch { check(false); }
  }

  function decode(row) {
    const stored = payload(row);
    const { admissionDigest, admissionSeal, conversationRef, connectedAt, recordedAt } = stored;
    const value = { scope, admissionDigest, admissionSeal, conversationRef, connectedAt, recordedAt };
    check(hash(admissionDigest) && hash(admissionSeal) && Number.isSafeInteger(recordedAt) && recordedAt <= now()
      && ((connectedAt === null && conversationRef === null)
        || (hash(conversationRef) && Number.isSafeInteger(connectedAt) && connectedAt <= recordedAt)));
    const at = new Date(recordedAt).toISOString();
    check(row.RECEIVED_AT === at && canonicalJson(value) === row.EVENT_DATA_JSON);
    immutable(row, receipt({ callKey: row.CALL_KEY, correlationId: row.CORRELATION_ID },
      'connection', key(row.CALL_KEY), value, at));
    return value;
  }

  function matches(row, entry, proof, source) {
    check(row && row.CALL_KEY === entry.callKey && row.CORRELATION_ID === entry.correlationId);
    const { recordedAt, ...value } = decode(row);
    check(isDeepStrictEqual(value, projection(entry, proof, source)));
    return recordedAt;
  }

  async function settled(entry, proof, terminal, terminalReceipt, known) {
    const row = await find(key(entry.callKey));
    if (known) check(isDeepStrictEqual(row, known.find(item => item.CALL_KEY === entry.callKey)));
    check(matches(row, entry, proof, terminal) <= Date.parse(terminalReceipt?.RECEIVED_AT));
    return structuredClone(row);
  }

  // Correction needs a positive receipt at the exact instant, verified by
  // its physical key as well as the deployment scan. A disconnect is no proof.
  async function witnessed(ledger, at) {
    const row = ledger.rows.find(item => item.RECEIVED_AT === at && decode(item).connectedAt !== null);
    return !!row && isDeepStrictEqual(row, await find(row.EVENT_KEY));
  }

  // A disconnected terminal and a real connection compete for the same
  // physical key. Replays compare the first observer's decision and time.
  async function record(entry, proof, source, known, fresh) {
    if (source.conversationRef !== null) check(!known.some(row =>
      row.CALL_KEY !== entry.callKey && decode(row).conversationRef === source.conversationRef));
    const id = key(entry.callKey);
    const prior = known.find(row => row.CALL_KEY === entry.callKey);
    let row = await find(id);
    // A missing or replaced winner cannot reset the original cutoff time.
    if (prior) check(isDeepStrictEqual(prior, row));
    if (row === null) {
      // The marker must precede any terminal receipt, including a disconnect
      // that never appeared in the deployment's counted call keys.
      check(await findTerminal(entry) === null);
      const recordedAt = now();
      if (source.connectedAt !== null && !fresh(recordedAt)) return null;
      const value = { ...projection(entry, proof, source), recordedAt };
      const candidate = receipt(entry, 'connection', id, value, new Date(recordedAt).toISOString());
      try { await store.insertUnique(table, 'EVENT_KEY', candidate, ['PAYLOAD_FINGERPRINT', 'EVENT_DATA_JSON']); }
      catch { /* Only the independently read, exact winner can settle this operation. */ }
      row = await find(id);
    }
    return matches(row, entry, proof, source);
  }

  // The adapter authenticates the independent media observation. It receives
  // neither a proposed connection time nor the seal it has to corroborate.
  // A null result withholds confirmation before any insert.
  async function confirm(entry, { approvedDeployment, original, observeConnection, readHold, maxAgeMs }) {
    const { admission, admissionDigest } = entry;
    if (!Number.isSafeInteger(maxAgeMs) || maxAgeMs <= 0) return null;
    if (binding && assistedAdmissionDigest(binding, admission) !== admissionDigest) return null;
    const before = await approvedDeployment(admission);
    if (binding && !assistedDeployment(binding, before)) return null;
    const physicalOwner = before.row.ROWID;
    const { actualStartAt, expiresAt } = before;
    const proof = await original(entry, before);
    const observing = now();
    const facts = await observeConnection();
    const received = now();
    const { connectedAt, observedAt, conversationRef } = facts;
    if (!([scope, admissionDigest, admission.admissionRef, admission.sessionRef, admission.legRef,
      proof.admissionSeal, conversationRef].every(hash)
      && admission.scope === scope && facts.scope === scope && facts.admissionRef === admission.admissionRef
      && facts.status === 'connected' && facts.admissionDigest === admissionDigest
      && facts.admissionSeal === proof.admissionSeal && facts.sessionRef === admission.sessionRef
      && facts.legRef === admission.legRef && Number.isSafeInteger(proof.committedAt)
      && [observing, observedAt, received, connectedAt].every(Number.isSafeInteger)
      && observing <= observedAt && observedAt <= received && received - observing <= maxAgeMs
      && proof.committedAt >= instant(actualStartAt) && connectedAt >= proof.committedAt
      && connectedAt <= observedAt && connectedAt < instant(expiresAt))) return null;

    // The deployment, original admission and Stop can change during the read.
    // Operator Stop wins a tie. A connection already at the automatic limit
    // still contributes to the actual witnessed total.
    const current = await approvedDeployment(admission);
    if (binding && (!assistedDeployment(binding, current) || current.row.ROWID !== physicalOwner)) return null;
    const known = await read(current, undefined, Infinity, undefined, binding && { entry, proof });
    const hold = await readHold();
    if (!((binding ? assistedDeployment(binding, current) : current.coverageMode === 'AfterHoursOnly')
      && before.deploymentId === current.deploymentId
      && current.actualStartAt === actualStartAt && current.expiresAt === expiresAt
      && before.activation && isDeepStrictEqual(before.activation, current.activation)
      && before.row.ROWID === current.row.ROWID && (await original(entry, current)).admissionSeal === proof.admissionSeal
      && (hold === null || connectedAt < instant(hold?.RECEIVED_AT))
      && (known.reachedAt === null || connectedAt <= known.reachedAt)
      && (!current.stoppedAt || connectedAt <= instant(current.stoppedAt)))) return null;
    const started = now();
    // The last physical reads may consume the remaining observation window.
    // Recheck only a new insert, never move an existing owner's timestamp.
    const fresh = at => Number.isSafeInteger(at) && at >= started && at - observedAt <= maxAgeMs;
    if (started < received || !fresh(started)) return null;
    if (await record(entry, proof, { connectedAt, conversationRef }, known.rows, fresh) === null) return null;
    if (binding && connectedAt >= known.reservations.get(admission.admissionRef).pickupBefore) return null;
    return { started, current, hold, connectedAt };
  }

  async function disconnect(entry, proof, terminal, known) {
    check(terminal.connectedAt === null && terminal.conversationRef === null && Array.isArray(known));
    if (binding) {
      const rows = await store.queryBounded(table, 'DEPLOYMENT_ID', binding.deploymentId, 'RECEIVED_AT',
        limit, { RECEIPT_KIND: admissionKind });
      await checkOwner(admissionOwners(binding.deploymentId, rows, Infinity), entry, proof);
    }
    return record(entry, proof, { connectedAt: null, conversationRef: null }, known);
  }

  function admissionOwners(deploymentId, admissions, proposedCutoff) {
    check(Array.isArray(admissions) && admissions.length < limit);
    const owners = new Map();
    const digests = new Set(), reserved = new Set();
    for (const owner of admissions) {
      const admission = payload(owner);
      if (binding) {
        const committed = instant(admission.committedAt);
        check(hash(admission.admissionDigest) && !digests.has(admission.admissionDigest)
          && committed >= binding.startedAt && committed < binding.startedAt + week && committed <= now());
        check(Number.isSafeInteger(admission.pickupBefore) && admission.pickupBefore > committed
          && admission.pickupBefore <= Math.min(committed + 60000, binding.startedAt + week));
        for (const key of [owner.EVENT_KEY, admission.sessionRef, admission.legRef, admission.consentRef]) {
          check(hash(key) && !reserved.has(key));
          reserved.add(key);
        }
        digests.add(admission.admissionDigest);
      }
      check(/^call_[a-f0-9]{64}$/.test(owner.CALL_KEY) && !owners.has(owner.CALL_KEY)
        && owner.RECEIPT_KIND === admissionKind && owner.STATUS === 'Completed' && /^[1-9][0-9]*$/.test(String(owner.ROWID))
        && owner.DEPLOYMENT_ID === deploymentId && owner.PAYLOAD_FINGERPRINT === seal('evidence', owner.EVENT_DATA_JSON)
        && admission.scope === scope && admission.committedAt === owner.PROCESSED_AT && owner.RECEIVED_AT === owner.PROCESSED_AT
        && Date.parse(admission.committedAt) < proposedCutoff);
      owners.set(owner.CALL_KEY, { owner, admission });
    }
    return owners;
  }

  // A v3 observation, including a disconnect, must resolve back to the
  // committed physical owner. A digest or permission read alone cannot.
  async function checkOwner(owners, entry, proof) {
    const { owner, admission } = owners.get(entry.callKey) ?? {};
    check(owner && owner.EVENT_KEY === entry.admission.admissionRef
      && isDeepStrictEqual(admission, assistedReservation(entry, admission.committedAt, admission.pickupBefore))
      && owner.CORRELATION_ID === entry.correlationId && admission.admissionDigest === entry.admissionDigest
      && instant(admission.committedAt) === proof.committedAt
      && seal('committed', owner.ROWID, owner.PAYLOAD_FINGERPRINT) === proof.admissionSeal
      && isDeepStrictEqual(owner, await find(owner.EVENT_KEY)));
  }

  // Read the complete, bounded partition. A stale seal, missing owner,
  // duplicate conversation or ambiguous page cannot justify a fresh admission.
  async function read(deployment, proofs, proposedCutoff = Infinity, reportRows, required) {
    if (binding) check(assistedDeployment(binding, deployment) && proofs === undefined && reportRows === undefined);
    const page = type => store.queryBounded(table, 'DEPLOYMENT_ID', deployment.deploymentId, 'RECEIVED_AT',
      limit, { RECEIPT_KIND: type });
    const observed = reportRows === undefined ? await page(kind) : reportRows;
    const admissions = proofs ?? await page(admissionKind);
    check(Array.isArray(observed) && observed.length < limit);
    const rows = [...observed];
    const owners = admissionOwners(deployment.deploymentId, admissions, proposedCutoff);
    if (binding && required) await checkOwner(owners, required.entry, required.proof);
    // An unsettled connection is absent from COUNTED_CALL_KEYS_JSON. A
    // filtered page can lag its unique insert, even across a fresh process.
    // Resolve each unrepresented admission by its own physical key.
    const missing = admissions.filter(owner => !rows.some(row => row.CALL_KEY === owner.CALL_KEY));
    // A grouped report page must already cover every sealed admission.
    // Never fill holes in that snapshot from a different read.
    if (reportRows !== undefined) check(!missing.length);
    for (let i = 0; i < missing.length; i += 4) {
      const found = await Promise.all(missing.slice(i, i + 4).map(async owner => {
        const row = await find(key(owner.CALL_KEY));
        check(row === null || row?.CALL_KEY === owner.CALL_KEY);
        return row;
      }));
      rows.push(...found.filter(Boolean));
    }
    check(rows.length < limit);
    // A final review requires a positive or disconnected marker for
    // every admission, including a claim that never reached the office.
    if (binding && proposedCutoff !== Infinity) {
      check(instant(deployment.stoppedAt) === proposedCutoff && owners.size === rows.length);
    }
    const reservations = new Map();
    if (binding) for (const { owner, admission } of owners.values()) reservations.set(owner.EVENT_KEY, admission);
    const calls = new Set();
    const connected = new Set();
    const conversations = new Set();
    const times = [];
    let latestStart = 0;
    for (const row of rows) {
      const facts = decode(row);
      const { owner, admission } = owners.get(row.CALL_KEY) ?? {};
      check(owner && owner.CORRELATION_ID === row.CORRELATION_ID
        && facts.admissionSeal === seal('committed', owner.ROWID, owner.PAYLOAD_FINGERPRINT)
        && !calls.has(row.CALL_KEY) && admission.admissionDigest === facts.admissionDigest
        && Date.parse(admission.committedAt) <= facts.recordedAt);
      calls.add(row.CALL_KEY);
      if (facts.connectedAt === null) continue;
      if (binding && proposedCutoff !== Infinity) check(facts.connectedAt < admission.pickupBefore);
      check(facts.connectedAt >= Date.parse(owner.PROCESSED_AT) && facts.connectedAt >= Date.parse(deployment.actualStartAt)
        && facts.connectedAt < Date.parse(deployment.expiresAt) && facts.connectedAt <= proposedCutoff
        && !conversations.has(facts.conversationRef));
      conversations.add(facts.conversationRef);
      connected.add(row.CALL_KEY);
      times.push(facts.recordedAt);
      latestStart = Math.max(latestStart, facts.connectedAt);
    }
    check(deployment.countedCallKeys.every(id => connected.has(id)));
    rows.sort((a, b) => a.RECEIVED_AT.localeCompare(b.RECEIVED_AT) || a.EVENT_KEY.localeCompare(b.EVENT_KEY));
    times.sort((a, b) => a - b);
    const reachedAt = times[deployment.callLimit - 1] ?? null;
    // A concurrent insert can expose a start past the first durable limit.
    // Preserve the threshold for immediate closure, but withhold the totals.
    return { rows, connected: times.length, reachedAt, lateStart: reachedAt !== null && latestStart > reachedAt,
      ...(binding ? { reservations } : {}) };
  }

  return Object.freeze({ confirm, disconnect, read, matches, settled, witnessed });
}

module.exports = { createPilotConnections, createAssistedPilotConnections, assistedPilotScope,
  assistedAdmissionDigest, assistedReservation };
