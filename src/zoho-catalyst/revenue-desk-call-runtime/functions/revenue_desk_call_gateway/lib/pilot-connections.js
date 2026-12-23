'use strict';

const { isDeepStrictEqual } = require('node:util');
const { invariant } = require('./errors');
const { canonicalJson } = require('./analytics-outbox');

const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
function check(ok) {
  invariant(ok, 'PILOT_CONNECTION_HELD', 'Connection evidence requires reconciliation.', { httpStatus: 409 });
}

function instant(value) {
  if (typeof value !== 'string') return NaN;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value ? ms : NaN;
}

/**
 * A connection is a separate observation from both admission and hangup.
 * The provider adapter authenticates the source and checks the original
 * admission. This ledger only joins opaque identifiers. It never opens a
 * media path or increments the settled count.
 */
function createPilotConnections({ scope, store, table, kind, admissionKind, limit, now, keyFor, seal, receipt,
  immutable, find, findTerminal }) {
  const key = callKey => keyFor('connection', callKey);

  function projection(entry, proof, source) {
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
    const before = await approvedDeployment(admission);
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
    const known = await read(current);
    const hold = await readHold();
    if (!(current.coverageMode === 'AfterHoursOnly' && before.deploymentId === current.deploymentId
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
    return { started, current, hold, connectedAt };
  }

  async function disconnect(entry, proof, terminal, known) {
    check(terminal.connectedAt === null && terminal.conversationRef === null && Array.isArray(known));
    return record(entry, proof, { connectedAt: null, conversationRef: null }, known);
  }

  // Read the complete, bounded partition. A stale seal, missing owner,
  // duplicate conversation or ambiguous page cannot justify a fresh admission.
  async function read(deployment, proofs, proposedCutoff = Infinity, reportRows) {
    const page = type => store.queryBounded(table, 'DEPLOYMENT_ID', deployment.deploymentId, 'RECEIVED_AT',
      limit, { RECEIPT_KIND: type });
    const observed = reportRows === undefined ? await page(kind) : reportRows;
    const admissions = proofs ?? await page(admissionKind);
    check(Array.isArray(observed) && observed.length < limit && Array.isArray(admissions) && admissions.length < limit);
    const rows = [...observed];
    const owners = new Map();
    for (const owner of admissions) {
      const admission = payload(owner);
      check(/^call_[a-f0-9]{64}$/.test(owner.CALL_KEY) && !owners.has(owner.CALL_KEY)
        && owner.RECEIPT_KIND === admissionKind && owner.STATUS === 'Completed' && /^[1-9][0-9]*$/.test(String(owner.ROWID))
        && owner.DEPLOYMENT_ID === deployment.deploymentId && owner.PAYLOAD_FINGERPRINT === seal('evidence', owner.EVENT_DATA_JSON)
        && admission.scope === scope && admission.committedAt === owner.PROCESSED_AT && owner.RECEIVED_AT === owner.PROCESSED_AT
        && Date.parse(admission.committedAt) < proposedCutoff);
      owners.set(owner.CALL_KEY, { owner, admission });
    }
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
    return { rows, connected: times.length, reachedAt, lateStart: reachedAt !== null && latestStart > reachedAt };
  }

  return Object.freeze({ confirm, disconnect, read, matches, settled, witnessed });
}

module.exports = { createPilotConnections };
