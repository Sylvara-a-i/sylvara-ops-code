"use strict";

// Local Development review only. Deliberately outside functions/: no listener,
// CRM client, mailer, authorization writer, approval flag or success transition.
const { createHmac } = require("node:crypto");
const { bindOwnerForm } = require("./forms-owner-entry");
const { CLIENT_KEYS, validateForm2PayloadTypes, verifyRecordRelationships } =
  require("../functions/revenue_leak_test_setup_form/lib/form-contract");
const { buildConfigurationReference } = require("../functions/revenue_leak_test_setup_form/lib/handler");
const { parseJsonObject, readRawBody, validateJsonPost } =
  require("../functions/revenue_leak_test_setup_form/lib/http");
const { withOperationTimeout } = require("../functions/revenue_leak_test_setup_form/lib/operation-timeout");
const { buildNationalForm2Prefill, PHONE_POLICY, validateCanonicalForm2Payload } =
  require("../functions/revenue_leak_test_setup_form/lib/phone-contract");
const {
  constantTimeEqual, deriveAccessToken, deriveIssueRequestKey, hashAccessToken,
  hashPrefillHandle, prefillBindingDigest, proofBindingDigest, proofDestinationDigest,
  proofKey, verifyCustomHeader,
} = require("../functions/revenue_leak_test_setup_form/lib/security");
const { fingerprintSnapshot, fingerprintSubmission } =
  require("../functions/revenue_leak_test_setup_form/lib/snapshot");
const { requireEmailOtpVerified } = require("../functions/revenue_leak_test_setup_form/lib/verification-proof");

const SUBMIT_KEYS = ["submissionId", "prefillId", "configurationRevision", ...CLIENT_KEYS];
// The independent read must never request the code digest or delivery reference.
const PROOF_COLUMNS = Object.freeze([
  "ROWID", "PROOF_KEY", "SESSION_ROW_ID", "BINDING_DIGEST", "DESTINATION_DIGEST",
  "OTP_GENERATION", "STATUS", "ATTEMPT_COUNT", "MAX_ATTEMPTS", "SEND_COUNT", "MAX_SENDS",
  "ISSUED_AT", "EXPIRES_AT", "LAST_ATTEMPT_AT", "VERIFICATION_OWNER", "VERIFICATION_LEASE_EXPIRES_AT",
  "VERIFIED_AT", "CONSUMED_AT", "PROVIDER_STATE", "PROVIDER_ATTEMPT_COUNT", "PROVIDER_INVOKED_AT",
  "SOURCE_REVISION", "SOURCE_ENVIRONMENT", "LAST_OUTCOME", "UPDATED_AT",
]);
const HASH = /^[a-f0-9]{64}$/;
const HOLD = "awaiting_native_evidence";

function submissionKey(id, material) {
  return createHmac("sha256", material)
    .update("sylvara.form2.workflow-key.v1\0development\0submission\0" + id).digest("hex");
}

function check(ok) {
  if (!ok) throw new Error("Evidence unavailable");
}

function exact(object, keys) {
  check(object && Object.getPrototypeOf(object) === Object.prototype &&
    Reflect.ownKeys(object).length === keys.length && keys.every(key => Object.hasOwn(object, key)));
}

function digestMatches(value, expected) {
  return typeof value === "string" && HASH.test(value) && constantTimeEqual(value, expected);
}

function proofInstant(value) {
  const time = Date.parse(value);
  check(Number.isFinite(time) && new Date(time).toISOString() === value);
  return time;
}

function counter(value) {
  check((typeof value === "string" || typeof value === "number") && /^(?:[0-9]|10)$/.test(String(value)));
  return Number(value);
}

function submission(body, config, sessionRowId) {
  exact(body, SUBMIT_KEYS);
  check(typeof body.submissionId === "string" && /^[0-9]{1,30}$/.test(body.submissionId) &&
    body.configurationRevision === config.sourceRevision);
  const submissionId = config.form2FormVersion + ":" + body.submissionId;
  const values = Object.fromEntries(CLIENT_KEYS.map(key => [key, body[key]]));
  const decoded = { ...values };
  for (const key of ["authorizedRepresentativeConfirmed", "testScopeAccepted"]) {
    if (decoded[key] === "true") decoded[key] = true;
    if (decoded[key] === "false") decoded[key] = false;
  }
  validateForm2PayloadTypes(decoded);
  const { prefillId, configurationRevision } = body;
  const submissionFingerprint = fingerprintSubmission(
    { submissionId, prefillId, configurationRevision, values }, config.workflowKeyMaterial,
  );
  return { decoded, binding: { submissionId, prefillId, sessionRowId, submissionFingerprint } };
}

// Scope, preimages and the authenticated owner transport are private server
// inputs. No external connection or provider credentials ship with the tool.
function createEvidenceStage(dependencies) {
  return buildStage(dependencies);
}

// Only the private operator can select the separate, read-only quarantine.
// This variant has no Submit handler and never stages a canonical submission.
function createReviewSource(dependencies, readQuarantine, readIssuePreimage) {
  check(typeof readQuarantine === "function");
  return buildStage(dependencies, readQuarantine, readIssuePreimage);
}

function buildStage({
  config: input, pins, sessionStore: sessions, workflowStore: workflow,
  verificationService, readProofMetadata, nativeReader, ownerFormDetails, now = Date.now,
}, readQuarantine, readIssuePreimage) {
  const config = structuredClone(input);
  const { dealId, contactId, accountId, start, end, digest } = config.oneDealProbe ?? {};
  const { journeyBindingDigest, issueRequestKey, preimageDigest, signatureField } = pins ?? {};
  const { workflowKeyMaterial, proofHmacSecret, crmOrganizationHash, formIdentityHash } = config;
  const ids = { crmDealId: dealId, crmContactId: contactId, crmAccountId: accountId };
  const security = { crmOrganizationHash, journeyBindingDigest, formIdentityHash, expectedStage: "form2" };
  check(config.deploymentEnvironment === "development" && config.proofMode === "send_development" &&
    config.oneDealSubmissionEnabled === true && config.form2ProofMaxSends === 1 &&
    new Set(Object.values(ids)).size === 3 && config.form2AccessStatuses.initial === "Not Issued" &&
    typeof signatureField === "string" && /^[a-zA-Z][a-zA-Z0-9_]{0,99}$/.test(signatureField) &&
    Number.isSafeInteger(start) && start >= 1e12 && Number.isSafeInteger(end) && end < 1e13 &&
    end > start && end - start <= 300_000 && formIdentityHash === config.form2DestinationSha256 &&
    config.form2ProofAllowedRecipientDigests.some(value => digestMatches(digest, value)) &&
    new Set([config.issuePath, config.prefillPath, config.submissionPath]).size === 3 &&
    new Set([config.issueHeaderSecret, config.prefillHeaderSecret, config.submissionHeaderSecret]).size === 3);
  // Require a server-side metadata preflight before a session can be claimed.
  // This checks wiring only. Inspection must read the form and entry afresh.
  check(typeof verificationService?.consumeVerifiedProof === "function" && typeof readProofMetadata === "function" &&
    typeof nativeReader?.getForm === "function" && typeof nativeReader.searchRecords === "function" &&
    typeof nativeReader.readCreation === "function");
  check(Number.isSafeInteger(config.form2ProofMaxAttempts) && config.form2ProofMaxAttempts >= 2 &&
    config.form2ProofMaxAttempts <= 10 && Number.isSafeInteger(config.form2ProofTtlSeconds) &&
    config.form2ProofTtlSeconds >= 300 && config.form2ProofTtlSeconds <= 900 &&
    typeof config.proofTableName === "string" && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(config.proofTableName) &&
    ![config.sessionTableName, config.submissionTableName, config.prefillTableName].includes(config.proofTableName));
  const ownerForm = bindOwnerForm(config, pins);
  ownerForm.validateDetails(ownerFormDetails);
  let last = start, reviewing = false;
  const deadline = () => reviewing ? end + 60_000 : end;
  function clock() {
    const time = now();
    check(Number.isSafeInteger(time) && time >= last && time < deadline() && (!reviewing || time >= end));
    last = time;
    return time;
  }
  const read = operation => withOperationTimeout(operation, Math.min(5000, deadline() - clock()));

  // Latch before the first asynchronous operation. A failed/ambiguous stage
  // cannot be repeated by this operator. Durable locks also survive contention.
  let phase = "issue";
  function once(expected, next, operation) {
    return async (...args) => {
      try {
        check(phase === expected);
        phase = "hold";
        clock();
        const result = await operation(...args);
        clock();
        phase = next;
        return result;
      } catch {
        // Never forward adapter errors, raw requests or private identifiers.
        throw new Error("Form 2 held at " + expected + ". Reconcile before proceeding.");
      }
    };
  }

  async function post(request, path, header, secret) {
    check(validateJsonPost(request, new Set([path])) === path &&
      verifyCustomHeader(request.headers, header, secret));
    const raw = await readRawBody(request, { maximumBytes: 32768, timeoutMs: 5000 });
    clock();
    return parseJsonObject(raw);
  }

  function context(existing) {
    const { contact, account, deal } = existing;
    verifyRecordRelationships(existing);
    check(deal.id === dealId && contact.id === contactId && account.id === accountId &&
      deal.Pipeline === "Revenue Desk Sales" && deal.Stage === "Setup and Authorization" &&
      deal.Entry_Offer === "Free 7-Day Missed-Call" && deal.Approved_Test_Route === "After-Hours" &&
      deal.Setup_Access_Status === config.form2AccessStatuses.initial &&
      deal.Free_Test_Authorization_Status === "Not Sent" && deal.Go_Live_Approval_Status === "Not Ready" &&
      [deal.Setup_Access_Issued_At, deal.Setup_Access_Verified_At, deal.Setup_Form_Submission_ID,
        deal.Setup_Form_Submitted_At, deal.Deployment_Record_ID, deal.Approved_Deployment_Record_ID,
        deal.Authorization_Signed_At, deal.Go_Live_Approved_At, deal.Configuration_Version]
        .every(value => value === null || value === "") &&
      digestMatches(deriveIssueRequestKey(deal.Setup_Access_Issue_Request_ID), issueRequestKey) &&
      digestMatches(proofDestinationDigest(contact.Email, proofHmacSecret), digest) &&
      digestMatches(prefillBindingDigest({
        ...ids, ...security, journeyId: deal.Intake_Submission_ID,
        formVersion: config.form2FormVersion, configurationRevision: config.sourceRevision,
      }, workflowKeyMaterial), journeyBindingDigest) &&
      digestMatches(fingerprintSnapshot(existing, workflowKeyMaterial), preimageDigest));
    return buildNationalForm2Prefill(existing, {
      ...PHONE_POLICY, allowedPhoneSystemProviders: config.form2PhoneSystemProviders,
    });
  }

  let rowId, tokenHash, prefill, held, proofSeal, verifiedTimes, selectedId;
  function source(row) {
    check(row.sourceEnvironment === "development" && row.sourceRevision === config.sourceRevision);
  }

  async function active(status) {
    const session = await sessions.readActiveByCrmDealId(dealId);
    source(session);
    check(session.rowId === rowId && session.status === status &&
      session.crmDealId === dealId && session.crmContactId === contactId && session.crmAccountId === accountId &&
      digestMatches(session.issueRequestKey, issueRequestKey) && digestMatches(session.tokenHash, tokenHash) &&
      digestMatches(session.journeyBindingDigest, journeyBindingDigest) &&
      Date.parse(session.issuedAt) >= start && Date.parse(session.issuedAt) <= clock() &&
      Date.parse(session.expiresAt) > last && !session.expiredAt && !session.revokedAt &&
      !session.failedAt && !session.submittedAt);
    if (status !== "issued") check(session.attemptCount === 1 &&
      Date.parse(session.verifiedAt) >= Date.parse(session.issuedAt) && Date.parse(session.verifiedAt) <= last);
    // Verification changes the session expiry once. No later stage may move
    // any of these instants, even if the replacement window is still open.
    if (verifiedTimes) check(session.issuedAt === verifiedTimes.issuedAt &&
      session.verifiedAt === verifiedTimes.verifiedAt && session.expiresAt === verifiedTimes.expiresAt);
    return session;
  }

  async function issue(request, existing) {
    const body = await post(request, config.issuePath, config.issueHeaderName, config.issueHeaderSecret);
    exact(body, ["dealId", "issueRequestId"]);
    check(body.dealId === dealId && digestMatches(deriveIssueRequestKey(body.issueRequestId), issueRequestKey) &&
      !await sessions.readByIssueRequestKey(issueRequestKey) && !await sessions.readActiveByCrmDealId(dealId));
    context(existing);
    if (readIssuePreimage) {
      // Only the private single-use composition supplies this server-side
      // reader. Authenticate the request and reject prior effects before CRM.
      // The live image must satisfy the same immutable pins as the worksheet.
      context(await readIssuePreimage(read));
    }
    tokenHash = hashAccessToken(deriveAccessToken(body.issueRequestId, config.tokenPepper), config.tokenPepper);
    clock();
    const created = await sessions.issue({ ...ids, journeyBindingDigest, issueRequestKey, tokenHash });
    source(created);
    check(created.status === "issuing");
    rowId = created.rowId;
    clock();
    await sessions.markIssued(rowId);
    check((await active("issued")).lastOutcome === "issued");
    return "staged";
  }

  // The installed consumption path tolerates recovery of a consumed proof.
  // This single attempt must instead observe verified -> consumed exactly once.
  async function inspectProof(expected, state) {
    const rows = await read(() => readProofMetadata(Object.freeze({
      table: config.proofTableName, columns: PROOF_COLUMNS, proofKey: expected.key, limit: 2,
    })));
    check(Array.isArray(rows) && rows.length === 1);
    exact(rows[0], PROOF_COLUMNS);
    const { STATUS, LAST_OUTCOME, CONSUMED_AT, UPDATED_AT, ...fixed } = rows[0];
    check(STATUS === state && fixed.ROWID === expected.proofRowId && fixed.SESSION_ROW_ID === rowId &&
      fixed.SOURCE_ENVIRONMENT === "development" && fixed.SOURCE_REVISION === config.sourceRevision &&
      digestMatches(fixed.PROOF_KEY, expected.key) && digestMatches(fixed.DESTINATION_DIGEST, digest) &&
      digestMatches(fixed.BINDING_DIGEST, expected.bindingDigest) && fixed.PROVIDER_STATE === "accepted" &&
      counter(fixed.OTP_GENERATION) === 1 && counter(fixed.SEND_COUNT) === 1 && counter(fixed.MAX_SENDS) === 1 &&
      counter(fixed.PROVIDER_ATTEMPT_COUNT) === 1 && counter(fixed.MAX_ATTEMPTS) === config.form2ProofMaxAttempts &&
      [fixed.VERIFICATION_OWNER, fixed.VERIFICATION_LEASE_EXPIRES_AT].every(v => v === null || v === ""));
    const issued = proofInstant(fixed.ISSUED_AT);
    const invoked = proofInstant(fixed.PROVIDER_INVOKED_AT);
    const verified = proofInstant(fixed.VERIFIED_AT);
    const expires = proofInstant(fixed.EXPIRES_AT);
    const failed = counter(fixed.ATTEMPT_COUNT);
    check(failed < config.form2ProofMaxAttempts);
    if (failed === 0) {
      check(fixed.LAST_ATTEMPT_AT === "" || fixed.LAST_ATTEMPT_AT === null);
    } else {
      const lastFailure = proofInstant(fixed.LAST_ATTEMPT_AT);
      check(invoked <= lastFailure && lastFailure <= verified);
    }
    check(expected.issued <= issued && issued <= invoked && invoked <= verified && verified <= clock() &&
      verified < expires && expires === Math.min(issued + config.form2ProofTtlSeconds * 1000, expected.expires));
    if (state === "verified") {
      check(LAST_OUTCOME === "email_otp_verified" && (CONSUMED_AT === null || CONSUMED_AT === "") &&
        UPDATED_AT === fixed.VERIFIED_AT && clock() < expires);
    } else {
      const consumed = proofInstant(CONSUMED_AT);
      check(LAST_OUTCOME === "proof_consumed" && UPDATED_AT === CONSUMED_AT &&
        verified <= consumed && consumed < expires && consumed <= clock());
    }
    return { verifiedAt: fixed.VERIFIED_AT, expiresAt: fixed.EXPIRES_AT,
      // Only the verifier's columns. Never forward a code or delivery reference.
      projection: { SESSION_ROW_ID: fixed.SESSION_ROW_ID, STATUS, LAST_OUTCOME, CONSUMED_AT,
        PROOF_KEY: fixed.PROOF_KEY, BINDING_DIGEST: fixed.BINDING_DIGEST,
        DESTINATION_DIGEST: fixed.DESTINATION_DIGEST, VERIFIED_AT: fixed.VERIFIED_AT,
        SOURCE_REVISION: fixed.SOURCE_REVISION, SOURCE_ENVIRONMENT: fixed.SOURCE_ENVIRONMENT },
      identity: fingerprintSnapshot(fixed, workflowKeyMaterial),
      fingerprint: fingerprintSnapshot(rows[0], workflowKeyMaterial) };
  }

  // A private reservation readback supplies the locator before verification.
  // Never accept it from a request or derive it from the inspection result.
  async function verify(existing, prefillHandleHash, reservation) {
    check(typeof prefillHandleHash === "string" && HASH.test(prefillHandleHash));
    exact(reservation, ["proofRowId", "verificationId"]);
    const { proofRowId, verificationId } = reservation;
    const key = proofKey(rowId, proofHmacSecret);
    check(typeof proofRowId === "string" && /^[1-9][0-9]{0,29}$/.test(proofRowId) &&
      digestMatches(verificationId, key));
    const projection = context(existing);
    const session = await active("issued");
    check(/^exchange_[a-f0-9]{64}$/.test(session.lastOutcome) && session.attemptCount === 0);
    const binding = {
      ...ids, sessionRowId: rowId, issueRequestKey, tokenHash, journeyBindingDigest,
      issuedAt: session.issuedAt, expiresAt: session.expiresAt,
    };
    const expected = { proofRowId, key, bindingDigest: proofBindingDigest(binding, digest, proofHmacSecret),
      issued: proofInstant(session.issuedAt), expires: proofInstant(session.expiresAt) };
    const before = await inspectProof(expected, "verified");
    context(existing);
    const proof = await read(() => requireEmailOtpVerified(verificationService, binding, existing.contact.Email, clock));
    check(digestMatches(proof.proofKey, key) && digestMatches(proof.destinationDigest, digest) &&
      digestMatches(proof.bindingDigest, expected.bindingDigest) && proof.verifiedAt === before.verifiedAt &&
      proof.expiresAt === before.expiresAt);
    const after = await inspectProof(expected, "consumed");
    check(digestMatches(after.identity, before.identity));
    proofSeal = { expected, fingerprint: after.fingerprint };
    context(existing);
    clock();
    check((await sessions.verify(tokenHash)).outcome === "verified");
    const verified = await active("verified");
    check(verified.issuedAt === binding.issuedAt && Date.parse(verified.verifiedAt) >= Date.parse(proof.verifiedAt) &&
      Date.parse(verified.expiresAt) === Date.parse(verified.verifiedAt) + config.verifiedSessionTtlSeconds * 1000);
    verifiedTimes = { issuedAt: verified.issuedAt, verifiedAt: verified.verifiedAt, expiresAt: verified.expiresAt };
    context(existing);
    prefill = {
      ...ids, ...security, sessionRowId: rowId, sessionAttemptCount: verified.attemptCount,
      contactModifiedTime: existing.contact.Modified_Time, accountModifiedTime: existing.account.Modified_Time,
      dealModifiedTime: existing.deal.Modified_Time, snapshotFingerprint: fingerprintSnapshot(projection, workflowKeyMaterial),
      prefillHandleHash,
    };
    clock();
    const minted = await workflow.mintPrefill(prefill);
    check(minted.revision.handleVersion === 1);
    prefill.prefillKey = minted.revision.prefillKey;
    return "verified";
  }

  async function prepare(request, existing) {
    const body = await post(request, config.prefillPath, config.formsHeaderName, config.prefillHeaderSecret);
    exact(body, ["prefillHandle"]);
    const prefillHandleHash = hashPrefillHandle(body.prefillHandle, workflowKeyMaterial);
    check(digestMatches(prefillHandleHash, prefill.prefillHandleHash));
    const selected = await workflow.readPrefillHandle(prefillHandleHash);
    await active("verified");
    const projection = context(existing);
    check(digestMatches(fingerprintSnapshot(projection, workflowKeyMaterial), prefill.snapshotFingerprint));
    clock();
    const { revision, replayed } = await workflow.consumePrefillHandle({
      ...security, prefillHandleHash, configurationRevision: config.sourceRevision,
    });
    check(!replayed && revision.prefillKey === selected.revision.prefillKey);
    await lineage(selected.prefillId, "verified");
    selectedId = selected.prefillId;
    return { ...projection, prefillId: selected.prefillId, configurationRevision: config.sourceRevision };
  }

  async function lineage(prefillId, state) {
    const revision = await workflow.readPrefillById(prefillId);
    const session = await active(state);
    source(revision);
    check(Object.keys(prefill).every(key => revision[key] === prefill[key]) &&
      revision.status === "ready" && revision.lastOutcome === "ready" && revision.handleVersion === 1 &&
      Date.parse(revision.handleIssuedAt) >= Date.parse(session.verifiedAt) &&
      Date.parse(revision.handleConsumedAt) >= Date.parse(revision.handleIssuedAt) &&
      Date.parse(revision.handleConsumedAt) <= last && Date.parse(revision.handleExpiresAt) > last);
    return { revision, session };
  }

  // No owner read or CRM access on the webhook path. The durable session CAS
  // excludes competing entry IDs. The unique receipt excludes duplicate deliveries.
  async function quarantine(request) {
    const body = await post(request, config.submissionPath, config.formsHeaderName, config.submissionHeaderSecret);
    const { binding } = submission(body, config, rowId);
    await lineage(binding.prefillId, "verified");
    check(!await workflow.readSubmission(binding));
    clock();
    await sessions.beginSubmission(rowId, binding.submissionFingerprint);
    const { session } = await lineage(binding.prefillId, "submitting");
    check(session.lastOutcome === "submitting_" + binding.submissionFingerprint);
    const claim = await workflow.claimSubmission(binding, { allowRetry: false });
    check(claim.outcome === "claimed");
    const { rowId: receiptId, leaseOwner } = claim.receipt;
    clock();
    await workflow.markSubmissionReconciliationRequired({ rowId: receiptId, leaseOwner }, HOLD);
    held = { binding, receiptId };
    await readHold();
    return "quarantined";
  }

  async function readHold() {
    const { binding, receiptId } = held;
    const receipt = await workflow.readSubmission(binding);
    const { revision, session } = await lineage(binding.prefillId, "submitting");
    source(receipt);
    const key = submissionKey(binding.submissionId, workflowKeyMaterial);
    check(session.lastOutcome === "submitting_" + binding.submissionFingerprint &&
      receipt.rowId === receiptId && receipt.attemptCount === 1 && receipt.sessionRowId === rowId &&
      digestMatches(receipt.submissionKey, key) && digestMatches(receipt.prefillKey, revision.prefillKey) &&
      digestMatches(receipt.submissionFingerprint, binding.submissionFingerprint) &&
      receipt.status === "reconciliation_required" && receipt.lastOutcome === HOLD &&
      !receipt.succeededAt && !receipt.failedAt && Date.parse(receipt.claimedAt) >= Date.parse(revision.handleConsumedAt) &&
      Date.parse(receipt.reconciliationRequiredAt) >= Date.parse(receipt.claimedAt) &&
      Date.parse(receipt.reconciliationRequiredAt) <= last);
    return { receipt, revision };
  }

  // Both comparisons use the same native creation evidence. Never infer a
  // signature from ADDED_TIME, checkboxes or a transport receipt.
  async function verifyNative(existing, revision, receipt, prefillId) {
    const entry = await ownerForm.findByPrefill(nativeReader, read, prefillId);
    clock();
    const native = submission(entry.body, config, rowId);
    const { binding } = native;
    const key = submissionKey(binding.submissionId, workflowKeyMaterial);
    check(binding.prefillId === prefillId && digestMatches(key, receipt.submissionKey) &&
      digestMatches(binding.submissionFingerprint, receipt.submissionFingerprint));
    // Only the independent audit supplies the creation-time reference. Do
    // not give it the reader's observed digest or expected submission time.
    const audit = await read(() => nativeReader.readCreation(Object.freeze({
      formId: ownerForm.id, id: entry.id, signatureId: ownerForm.signatureId,
    })));
    clock();
    check(audit.complete === true && Array.isArray(audit.events) && audit.events.length === 1);
    const creation = audit.events[0];
    check(creation.action === "created" && creation.id === entry.id && creation.uniqueId === entry.uniqueId &&
      creation.formId === ownerForm.id && creation.signatureId === ownerForm.signatureId &&
      creation.formIdentityHash === formIdentityHash && creation.formVersion === config.form2FormVersion &&
      creation.signatureField === signatureField && creation.atMs >= entry.added &&
      creation.atMs < entry.added + entry.precisionMs &&
      digestMatches(creation.signatureRefDigest, entry.signatureRefDigest) &&
      Number.isSafeInteger(creation.atMs) && creation.atMs >= Date.parse(revision.handleConsumedAt) &&
      creation.atMs <= Date.parse(receipt.claimedAt));
    context(existing);
    const updatesFor = canonical => validateCanonicalForm2Payload(native.decoded, {
      ...PHONE_POLICY, existing, trustedNow: receipt.claimedAt,
      setupFormVersion: config.form2FormVersion, submissionId: binding.submissionId,
      setupAccessSubmittedStatus: config.form2AccessStatuses.submitted,
      configurationVersion: buildConfigurationReference(canonical),
      allowedPhoneSystemProviders: config.form2PhoneSystemProviders,
      allowedFieldTeamSizeBands: config.form2FieldTeamSizeBands,
    });
    // This projection is only for pre-claim comparison. The final Deal
    // reference must be regenerated from the real canonical claim below.
    const { contactUpdate, accountUpdate, dealUpdate } = updatesFor(receipt);
    await confirmProof();
    // Internal comparison only. This domain is deliberately incompatible with
    // the Journey verifier's succeeded-receipt and authorization evidence.
    const reviewDigest = createHmac("sha256", workflowKeyMaterial)
      .update("sylvara.form2.quarantine-review.v1\0")
      .update(JSON.stringify([journeyBindingDigest, issueRequestKey, preimageDigest, proofSeal.fingerprint,
        rowId, verifiedTimes, receipt.rowId, receipt.submissionKey, receipt.submissionFingerprint, receipt.claimedAt,
        revision.prefillKey, revision.snapshotFingerprint, revision.handleConsumedAt, config.sourceRevision,
        formIdentityHash, config.form2FormVersion, ownerForm.id, ownerForm.modifiedTime, ownerForm.signatureId,
        entry.id, entry.uniqueId, signatureField,
        entry.signatureRefDigest, creation.atMs])).digest("hex");
    return { binding, reviewDigest, updatesFor, entryId: entry.id, uniqueId: entry.uniqueId,
      proposed: { contactUpdate, accountUpdate, dealUpdate } };
  }

  async function confirmProof() {
    const proof = await inspectProof(proofSeal.expected, "consumed");
    check(digestMatches(proof.fingerprint, proofSeal.fingerprint));
    return proof.projection;
  }

  async function inspect(existing) {
    context(existing);
    const { revision, receipt } = await readHold();
    const { binding, reviewDigest } = await verifyNative(existing, revision, receipt, held.binding.prefillId);
    const final = await readHold();
    context(existing);
    check(binding.submissionId === held.binding.submissionId && final.receipt.claimedAt === receipt.claimedAt &&
      final.revision.handleConsumedAt === revision.handleConsumedAt);
    return Object.freeze({ result: "matched_for_review", reviewDigest, commitEnabled: false, authorized: false });
  }

  const preparation = {
    issue: once("issue", "verify", issue),
    verify: once("verify", "prefill", verify),
    prefill: once("prefill", "submit", prepare),
  };
  if (readQuarantine) {
    // Capture a complete, unique observation before closure. A callback timestamp
    // discovered afterwards cannot extend the respondent's five-minute window.
    let captured;
    async function readIsolated() {
      const rows = await read(() => readQuarantine(Object.freeze({ sessionRowId: rowId, limit: 2 })));
      check(Array.isArray(rows) && rows.length === 1);
      const receipt = structuredClone(rows[0]);
      exact(receipt, ["rowId", "submissionKey", "prefillKey", "sessionRowId", "submissionFingerprint", "status",
        "leaseOwner", "leaseExpiresAt", "attemptCount", "claimedAt", "succeededAt", "failedAt",
        "reconciliationRequiredAt", "updatedAt", "sourceRevision", "sourceEnvironment", "lastOutcome"]);
      check(typeof receipt.leaseOwner === "string" &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(receipt.leaseOwner));
      return receipt;
    }
    async function observe() {
      const receipt = await readIsolated();
      const { session, revision } = await lineage(selectedId, "verified");
      source(receipt);
      check(session.lastOutcome === "verified" && revision.updatedAt === revision.handleConsumedAt &&
        typeof receipt.rowId === "string" && /^[1-9][0-9]{0,29}$/.test(receipt.rowId) &&
        receipt.sessionRowId === rowId && receipt.status === "reconciliation_required" &&
        receipt.lastOutcome === HOLD && receipt.attemptCount === 1 &&
        receipt.succeededAt === "" && receipt.failedAt === "" &&
        digestMatches(receipt.prefillKey, revision.prefillKey) && receipt.updatedAt === receipt.reconciliationRequiredAt &&
        proofInstant(revision.handleConsumedAt) <= proofInstant(receipt.claimedAt) &&
        proofInstant(receipt.claimedAt) <= proofInstant(receipt.updatedAt) &&
        proofInstant(receipt.updatedAt) < Math.min(end, proofInstant(receipt.leaseExpiresAt)) &&
        proofInstant(receipt.updatedAt) <= clock());
      const seal = fingerprintSnapshot({ receipt, revision, session }, workflowKeyMaterial);
      if (captured) check(digestMatches(seal, captured));
      return { seal, session, revision, receipt };
    }
    async function capture() {
      captured = (await observe()).seal;
      return "held_before_close";
    }
    async function compare(existing) {
      check(phase === "captured" && captured);
      reviewing = true;
      clock();
      context(existing);
      const { receipt, revision, session } = await observe();
      const verified = await verifyNative(existing, revision, receipt, selectedId);
      await observe();
      context(existing);
      // Once the canonical lock advances, compare only the isolated row
      // against its captured image. Neither store may repair the other.
      async function confirmEvidence() {
        const proof = await confirmProof();
        check(digestMatches(fingerprintSnapshot({ receipt: await readIsolated(), revision, session },
          workflowKeyMaterial), captured));
        return proof;
      }
      async function reconfirmNative() {
        // The digest must still cover the original preimage, even after CRM
        // changes. The committer verifies the CRM postimage separately.
        const fresh = await verifyNative(existing, revision, receipt, selectedId);
        check(digestMatches(fresh.reviewDigest, verified.reviewDigest));
      }
      const { prefillHandleHash, prefillKey, ...fixed } = prefill;
      return { ...verified, session, revision, confirmEvidence, reconfirmNative, context, clock,
        submissionKey: receipt.submissionKey,
        consumption: { ...fixed, prefillId: selectedId } };
    }
    return Object.freeze({ preparation: Object.freeze({ ...preparation, capture: once("submit", "captured", capture) }),
      compare });
  }
  return Object.freeze({
    ...preparation,
    quarantine: once("submit", "inspect", quarantine),
    inspect: once("inspect", "closed", inspect),
  });
}

module.exports = { createEvidenceStage, createReviewSource };
