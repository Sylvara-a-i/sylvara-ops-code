"use strict";

// Private source only. The host must supply independently verified, single-attempt
// operations. No general Data Store handle, environment lookup or route is installed.
const { createHash, randomUUID } = require("node:crypto");
const { isDeepStrictEqual: same } = require("node:util");
const { fingerprintSnapshot } = require("../functions/revenue_leak_test_setup_form/lib/snapshot");
const { withOperationTimeout } = require("../functions/revenue_leak_test_setup_form/lib/operation-timeout");
const { ACTION, KIND } = require("./single-use-policy");
const { locks } = require("./deal-entry-receipt");

const SLOT = "original-form2-lifetime-v1";
const MAX_RECEIPT_BYTES = 8192;
const hash = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const id = value => typeof value === "string" && /^[1-9][0-9]{0,29}$/.test(value);
const held = () => new Error("Private journal held. Preserve both slots and reconcile.");
function check(value) {
  if (!value) throw held();
}
function exact(value, keys) {
  check(value && Object.getPrototypeOf(value) === Object.prototype &&
    same(Reflect.ownKeys(value).sort(), keys.split(" ").sort()));
}

// The independent operator pins this *after* the native entry was identified.
// The slot never derives from the approval, CRM IDs, deployment or key generation.
function journalScopeDigest({ pinned, intent, storage, material }) {
  return fingerprintSnapshot({ kind: SLOT, pinned, intent, storage, maxReceiptBytes: MAX_RECEIPT_BYTES }, material);
}

// Check the lifetime journal's stricter separation before requesting a
// signature. This structural check grants no access or post-entry approval.
function requireCompatibleJournalStorage(pinned, storage) {
  exact(storage, "claimTableHash commitTableHash reader inserter");
  check(hash(storage.claimTableHash) && hash(storage.commitTableHash) &&
    storage.claimTableHash !== storage.commitTableHash);
  for (const binding of [storage.reader, storage.inserter]) {
    exact(binding, "principalHash connectionHash versionHash");
  }
  const connections = [storage.reader, storage.inserter, pinned.reader, pinned.writer];
  const principals = [...connections.map(item => item.principalHash), pinned.auditorPrincipalHash,
    pinned.reviewerPrincipalHash];
  check(principals.every(hash) && new Set(principals).size === principals.length &&
    connections.every(item => hash(item.connectionHash) && hash(item.versionHash)) &&
    new Set(connections.map(item => item.connectionHash)).size === connections.length);
}

function bind({ pinned, intent, storage, material, approvedDigest }) {
  check(pinned.environment === "development" && intent.environment === "development" &&
    pinned.action === ACTION && intent.action === ACTION && hash(pinned.projectHash) &&
    hash(pinned.storageDigest) && hash(pinned.organizationHash) && hash(pinned.formIdentityHash) &&
    hash(intent.reviewDigest) && hash(intent.residualApproval?.authorityDigest) &&
    id(intent.entryId) && typeof intent.uniqueId === "string" && /^[0-9]{1,30}$/.test(intent.uniqueId) &&
    id(intent.sessionRowId) && hash(pinned.verifierKeyHash) && hash(pinned.epoch) &&
    id(pinned.dealId) && typeof pinned.journeyId === "string" && pinned.journeyId.length > 0 &&
    Number.isSafeInteger(intent.issuedAt) && Number.isSafeInteger(intent.expiresAt) &&
    Number.isSafeInteger(pinned.end) && Number.isSafeInteger(pinned.expiresAt) && pinned.expiresAt <= pinned.end + 60_000 &&
    pinned.end <= intent.issuedAt && intent.issuedAt < intent.expiresAt && intent.expiresAt <= pinned.expiresAt &&
    ["dealId", "journeyId", "projectHash", "sourceRevision", "reviewerPrincipalHash", "issueRequestKey",
      "journeyBindingDigest"].every(field => pinned[field] === intent[field]));
  requireCompatibleJournalStorage(pinned, storage);
  check(hash(approvedDigest) && approvedDigest === journalScopeDigest({ pinned, intent, storage, material }));
  return locks({ crmOrganizationHash: pinned.organizationHash, formIdentityHash: pinned.formIdentityHash }, intent);
}

function validateClaim(claim) {
  exact(claim, "attempt decision seal");
  check(typeof claim.attempt === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(claim.attempt) &&
    hash(claim.decision) && hash(claim.seal));
}

// Keep only the restricted projection already signed by private-voice-evidence.
// Raw canonical rows include unrelated secret columns and must never be journaled.
function receiptText(receipt, pinned, intent) {
  exact(receipt, "body signature");
  const { body, signature } = receipt;
  exact(body, "kind keyHash writerPrincipalHash epoch recordedAt expiresAt bundle");
  check(typeof signature === "string" && /^[0-9a-f]{128}$/.test(signature) && body.kind === KIND &&
    body.keyHash === pinned.verifierKeyHash && body.epoch === pinned.epoch &&
    body.writerPrincipalHash === pinned.writer.principalHash && Number.isSafeInteger(body.recordedAt) &&
    Number.isSafeInteger(body.expiresAt) && body.recordedAt >= intent.issuedAt &&
    body.recordedAt < body.expiresAt && body.expiresAt <= intent.expiresAt);
  exact(body.bundle, "submission prefill session proof");
  const { submission, prefill, session, proof } = body.bundle;
  const common = "SOURCE_REVISION SOURCE_ENVIRONMENT STATUS LAST_OUTCOME ";
  const related = "CRM_CONTACT_ID CRM_ACCOUNT_ID CRM_DEAL_ID JOURNEY_BINDING_DIGEST SUBMITTED_AT ";
  exact(submission, common + "ROWID SESSION_ROW_ID SUBMISSION_KEY SUBMISSION_FINGERPRINT PREFILL_KEY " +
    "SUCCEEDED_AT FAILED_AT RECONCILIATION_REQUIRED_AT");
  exact(prefill, common + related + "SESSION_ROW_ID PREFILL_KEY SNAPSHOT_FINGERPRINT HANDLE_CONSUMED_AT " +
    "CRM_ORGANIZATION_HASH FORM_IDENTITY_HASH EXPECTED_STAGE SESSION_ATTEMPT_COUNT RECONCILIATION_REQUIRED_AT");
  exact(session, common + related + "ROWID ATTEMPT_COUNT VERIFIED_AT FAILED_AT EXPIRED_AT REVOKED_AT");
  exact(proof, common + "SESSION_ROW_ID CONSUMED_AT PROOF_KEY BINDING_DIGEST DESTINATION_DIGEST VERIFIED_AT");
  check(submission.STATUS === "private_committed" && submission.LAST_OUTCOME === "signed_receipt_required" &&
    session.STATUS === "submitted" && prefill.STATUS === "submitted" && proof.STATUS === "consumed" &&
    session.ROWID === intent.sessionRowId && [proof, prefill, submission].every(row =>
      row.SESSION_ROW_ID === session.ROWID) && [session, prefill].every(row =>
      row.CRM_DEAL_ID === intent.dealId && row.CRM_ACCOUNT_ID === pinned.accountId &&
      row.CRM_CONTACT_ID === pinned.contactId && row.JOURNEY_BINDING_DIGEST === intent.journeyBindingDigest));
  for (const row of Object.values(body.bundle)) {
    check(row.SOURCE_REVISION === pinned.sourceRevision && row.SOURCE_ENVIRONMENT === "development" &&
      Object.values(row).every(value => value === null || Number.isSafeInteger(value) ||
        (typeof value === "string" && /^[A-Za-z0-9_.:+-]{0,128}$/.test(value))));
  }
  const text = JSON.stringify(receipt);
  check(Buffer.byteLength(text) <= MAX_RECEIPT_BYTES);
  return text;
}

// Reader-only construction cannot recover a writer. Independent readback must
// supply authoritative commit instants, never inferred from the request clock.
function build(options, writing) {
  const { now, material, approvedDigest, readAuthority, readRows, insertOnce } = options;
  const { pinned, intent, storage } = structuredClone(options.scope);
  const keys = bind({ pinned, intent, storage, material, approvedDigest });
  const [DEAL_KEY, JOURNEY_KEY, ENTRY_KEY, SUBMISSION_KEY] = keys;
  check(typeof now === "function" && typeof readAuthority === "function" && typeof readRows === "function" &&
    readAuthority !== readRows && (!writing ? insertOnce === undefined :
      typeof insertOnce === "function" && readRows !== insertOnce && readAuthority !== insertOnce));
  let last = intent.issuedAt;
  function time() {
    const at = now();
    check(Number.isSafeInteger(at) && last <= at);
    last = at;
    return at;
  }
  async function observe(fn, input, until = Infinity) {
    const before = time(), challenge = randomUUID();
    check(before < until);
    const response = structuredClone(await withOperationTimeout(() => {
      check(time() < until && !input.signal?.aborted);
      return fn({ ...input, challenge });
    }, Math.min(5000, until - before)));
    check(response.challenge === challenge && Number.isSafeInteger(response.observedAt) &&
      before <= response.observedAt && response.observedAt <= time() && last < until);
    const { challenge: ignored, observedAt, ...result } = response;
    return { result, observedAt };
  }
  async function audit(until) {
    const { result } = await observe(readAuthority, {}, until);
    check(same(result, { approvedDigest, principalHash: pinned.auditorPrincipalHash,
      environment: "development", projectHash: pinned.projectHash, mode: writing ? "insert" : "read",
      preserved: true, exclusiveLifetimeSlots: true, immutableRows: true, transportAttempts: 1,
      managedSeparatePrincipals: true, authoritativeMillis: true, active: true, revoked: false,
      writerDisabled: !writing, routeInactive: true }));
  }
  const mac = row => fingerprintSnapshot({ domain: SLOT, approvedDigest, row }, material);
  function claimFields(claim, deadline) {
    validateClaim(claim);
    check(Number.isSafeInteger(deadline) && intent.issuedAt < deadline && deadline <= intent.expiresAt);
    const fields = { SLOT, DEAL_KEY, JOURNEY_KEY, ENTRY_KEY, SUBMISSION_KEY, DEADLINE_MS: deadline,
      ATTEMPT: claim.attempt, DECISION: claim.decision, SEAL: claim.seal, SCOPE_DIGEST: approvedDigest };
    return { ...fields, ROW_MAC: mac(fields) };
  }
  function commitFields(reservation, receipt) {
    const fields = { SLOT, CLAIM_ROW: reservation.rowId, CLAIM_MAC: reservation.fields.ROW_MAC,
      RECEIPT: receiptText(receipt, pinned, intent) };
    return { ...fields, ROW_MAC: mac(fields) };
  }
  async function readTable(tableHash, until) {
    const { result, observedAt } = await observe(readRows, { tableHash, limit: 2,
      projectHash: pinned.projectHash, expectedBinding: structuredClone(storage.reader) }, until);
    check(Array.isArray(result.rows) && result.rows.length <= 1 &&
      same(result, { binding: storage.reader, projectHash: pinned.projectHash, tableHash, rows: result.rows }));
    if (!result.rows.length) return null;
    const [row] = result.rows;
    exact(row, "rowId committedAt fields");
    check(id(row.rowId) && Number.isSafeInteger(row.committedAt) &&
      intent.issuedAt <= row.committedAt && row.committedAt <= observedAt);
    return row;
  }
  async function snapshot(key, until = Infinity) {
    check(key === DEAL_KEY);
    await audit(until);
    const [reservation, commit] = await Promise.all([
      readTable(storage.claimTableHash, until), readTable(storage.commitTableHash, until),
    ]);
    if (!reservation) {
      check(!commit);
      return { events: [] };
    }
    const { fields } = reservation;
    const claim = { attempt: fields.ATTEMPT, decision: fields.DECISION, seal: fields.SEAL };
    check(same(fields, claimFields(claim, fields.DEADLINE_MS)) && reservation.committedAt < fields.DEADLINE_MS);
    if (!commit) return { reservation, events: [claim] };
    const text = commit.fields.RECEIPT;
    check(typeof text === "string" && Buffer.byteLength(text) <= MAX_RECEIPT_BYTES);
    const receipt = JSON.parse(text);
    check(same(commit.fields, commitFields(reservation, receipt)) &&
      reservation.committedAt <= receipt.body.recordedAt && receipt.body.recordedAt <= commit.committedAt &&
      commit.committedAt < receipt.body.expiresAt && receipt.body.expiresAt <= fields.DEADLINE_MS);
    return { reservation, commit, events: [claim, receipt] };
  }
  const safe = operation => async (...args) => {
    try { return await operation(...args); } catch { throw held(); }
  };
  const read = safe(async key => (await snapshot(key)).events);
  if (!writing) return Object.freeze({ read, readCommit: safe(async key => {
    const { events, commit } = await snapshot(key);
    check(commit);
    return { committedAt: commit.committedAt,
      sealDigest: createHash("sha256").update(Buffer.from(events[1].signature, "hex")).digest("hex") };
  }) });

  // Never infer ownership from an existing row. Both an explicit insert
  // acknowledgment and an independent exact read are required for this process.
  function operationDeadline(window, expiresAt) {
    const start = time();
    check(window?.signal instanceof AbortSignal && !window.signal.aborted &&
      Number.isSafeInteger(window.deadline) && start < window.deadline &&
      window.deadline <= Math.min(start + 5000, expiresAt));
    return window.deadline;
  }
  async function insert(tableHash, fields, until, signal) {
    await audit(until);
    // The managed transport may await connection resolution. It must call
    // this once, synchronously with its final binding check and actual send.
    let dispatched = false;
    const beforeDispatch = () => {
      check(!dispatched && !signal.aborted && time() < until);
      dispatched = true;
    };
    const { result } = await observe(insertOnce, { tableHash, fields: structuredClone(fields),
      projectHash: pinned.projectHash, expectedBinding: structuredClone(storage.inserter),
      deadline: until, signal, beforeDispatch }, until);
    check(dispatched && !signal.aborted && id(result.rowId) && same(result, { inserted: true, binding: storage.inserter,
      projectHash: pinned.projectHash, tableHash, rowId: result.rowId }));
    return result.rowId;
  }
  let attempted = false, owner, deadline;
  const reserveOnce = safe(async (requested, event, leaseDeadline, window) => {
    check(!attempted && same(requested, keys) && Number.isSafeInteger(leaseDeadline));
    attempted = true;
    deadline = Math.min(leaseDeadline, intent.expiresAt);
    const until = operationDeadline(window, deadline);
    const fields = claimFields(structuredClone(event), deadline);
    check(!(await snapshot(DEAL_KEY, until)).reservation);
    const rowId = await insert(storage.claimTableHash, fields, until, window.signal);
    const history = await snapshot(DEAL_KEY, until);
    check(!window.signal.aborted && !history.commit && history.reservation?.rowId === rowId &&
      same(history.reservation.fields, fields));
    owner = history.reservation;
    return true;
  });
  const appendOnce = safe(async (key, previous, event, window) => {
    check(owner && key === DEAL_KEY);
    const reservation = owner;
    owner = undefined;
    const receipt = structuredClone(event), claim = structuredClone(previous);
    const fields = commitFields(reservation, receipt);
    const until = operationDeadline(window, receipt.body.expiresAt);
    check(reservation.committedAt <= receipt.body.recordedAt && receipt.body.recordedAt <= time() &&
      receipt.body.expiresAt <= deadline);
    const before = await snapshot(key, until);
    check(same(before.reservation, reservation) && same(before.events, [claim]));
    const rowId = await insert(storage.commitTableHash, fields, until, window.signal);
    const after = await snapshot(key, until);
    check(!window.signal.aborted && same(after.reservation, reservation) && after.commit?.rowId === rowId &&
      same(after.commit.fields, fields));
    return true;
  });
  return Object.freeze({ read, reserveOnce, appendOnce });
}

function createJournal(options) {
  try { return build(options, true); } catch { throw held(); }
}
function createHistory(options) {
  try { return build(options, false); } catch { throw held(); }
}

module.exports = { requireCompatibleJournalStorage, journalScopeDigest, createJournal, createHistory };
