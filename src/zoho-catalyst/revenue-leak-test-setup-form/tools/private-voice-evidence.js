"use strict";

// Inert private composition. Only the isolated committer gets a signing
// capability. The reader has a pinned public key and no general table adapter.
const { createHash, verify } = require("node:crypto");
const { isDeepStrictEqual: same } = require("node:util");
const { fingerprintSnapshot } = require("../functions/revenue_leak_test_setup_form/lib/snapshot");
const { PRIVATE_COMMIT } = require("../functions/revenue_leak_test_setup_form/lib/workflow-store");
const { withOperationTimeout } = require("../functions/revenue_leak_test_setup_form/lib/operation-timeout");
const { dealLock } = require("./deal-entry-receipt");
const { KIND: SIGNED, createStagingPolicy } = require("./single-use-policy");

const KIND = "form2-isolated-staging-v1";
const HASH = /^[a-f0-9]{64}$/;
function check(ok) {
  if (!ok) throw new Error("Private staging evidence unavailable");
}

function keyId(key) {
  check(key?.type === "public" && key.asymmetricKeyType === "ed25519");
  return createHash("sha256").update(key.export({ format: "der", type: "spki" })).digest("hex");
}

// Bind the complete authenticated decision (including the native creation
// digest), durable dispatch and CRM projection without journaling the form,
// raw decision, CRM body, signature reference or any bearer.
function message(material, intent, claim, observed, body) {
  const digest = fingerprintSnapshot({ domain: body.kind, intent, claim, observed, body }, material);
  return Buffer.from(body.kind + "\0" + digest, "ascii");
}

function verifySeal(key, bytes, signature) {
  check(typeof signature === "string" && /^[a-f0-9]{128}$/.test(signature) &&
    verify(null, bytes, key, Buffer.from(signature, "hex")));
}

// Project normalized, independently reread V3 store results. Never create a
// status, time, row ID or proof value to make the Voice validator pass.
function project(row, fields) {
  const output = {};
  for (const name of ["sourceRevision", "sourceEnvironment", "status", "lastOutcome", ...fields]) {
    check(Object.hasOwn(row, name));
    const column = name === "rowId" ? "ROWID" : name.replace(/[A-Z]/g, c => "_" + c).toUpperCase();
    output[column] = row[name];
  }
  return output;
}

function projectBundle(submission, prefill, session, proof) {
  const related = ["crmContactId", "crmAccountId", "crmDealId", "journeyBindingDigest", "submittedAt"];
  return {
    submission: project(submission, ["rowId", "sessionRowId", "submissionKey", "submissionFingerprint",
      "prefillKey", "succeededAt", "failedAt", "reconciliationRequiredAt"]),
    prefill: project(prefill, [...related, "sessionRowId", "prefillKey", "snapshotFingerprint",
      "handleConsumedAt", "crmOrganizationHash", "formIdentityHash", "expectedStage", "sessionAttemptCount",
      "reconciliationRequiredAt"]),
    session: project(session, [...related, "rowId", "attemptCount", "verifiedAt", "failedAt", "expiredAt", "revokedAt"]),
    proof,
  };
}

function createProducer({ config, intent, patch, backend, read, clock, policy, leaseDeadline }) {
  const { publicKey, writerPrincipalHash, signEvidence } = backend;
  const keyHash = keyId(publicKey);
  check(intent.action === (policy ? policy.scope.action : "commit-isolated-form2-v1") &&
    intent.environment === "development" &&
    typeof signEvidence === "function" && clock() < intent.expiresAt);
  function checkIsolation(state) {
    check(state.verifierKeyHash === keyHash && state.verifierReady === true &&
      state.relatedRecordsFrozen === true && state.noBillingOrPriorApproval === true &&
      state.configurationVersionId === patch.Configuration_Version);
    if (policy) {
      check(state.authority === SIGNED && state.epoch === policy.scope.epoch &&
        keyHash === policy.scope.verifierKeyHash && writerPrincipalHash === policy.scope.writer.principalHash &&
        state.grantDigest === policy.scope.grantDigest && state.authorityDigest === policy.approval.authorityDigest &&
        state.storageDigest === policy.scope.storageDigest && state.callbackDeliveryDenied === true &&
        state.noAlternateConsumer === true && state.privateRuntimeOnly === true);
    } else {
      check(state.authority === KIND && state.canonicalReadsDisabled === true && state.privateStoresOnly === true &&
        state.canonicalReferenceAbsent === true);
    }
  }
  async function attest({ submission, session, prefill, proof, claim, epoch, observed }) {
    const terminal = policy ? PRIVATE_COMMIT : { status: "succeeded", lastOutcome: "succeeded" };
    check(submission.status === terminal.status && submission.lastOutcome === terminal.lastOutcome &&
      session.status === "submitted" && prefill.status === "submitted" &&
      proof.STATUS === "consumed" && submission.rowId && observed.deal.Configuration_Version ===
        "form2cfgv1:" + submission.rowId + ":" + intent.sourceRevision &&
      submission.sessionRowId === intent.sessionRowId && proof.SESSION_ROW_ID === intent.sessionRowId &&
      submission.prefillKey === prefill.prefillKey && session.journeyBindingDigest === intent.journeyBindingDigest);
    // A later reader checks when the append actually committed against the
    // original exclusive deadline, even if the writer lost its response.
    const expiresAt = Math.min(intent.expiresAt, Date.parse(session.expiresAt), Date.parse(prefill.handleExpiresAt),
      policy ? leaseDeadline : Infinity);
    const bundle = projectBundle(submission, prefill, session, proof);
    if (policy) {
      await read(() => policy.canonical(bundle));
      await read(policy.confirm);
      policy.bindDecision(intent);
    }
    const body = { kind: policy ? SIGNED : KIND, keyHash, writerPrincipalHash, epoch, recordedAt: clock(), expiresAt,
      bundle };
    check(body.recordedAt < expiresAt && Date.parse(submission.succeededAt) <= body.recordedAt);
    const bytes = message(config.workflowKeyMaterial, intent, claim, observed, body);
    const signature = await read(() => signEvidence(Buffer.from(bytes)));
    verifySeal(publicKey, bytes, signature);
    return { body, signature };
  }
  return { checkIsolation, attest };
}

// Independently authenticated inputs only. The record cannot select its own
// key, writer, decision, authority, command or CRM reader.
function readPrivateStaging(options) {
  return readStaging(options);
}

// The caller cannot switch sources by changing the event's kind. This entry
// requires both the revocable authorization AND an independent canonical read.
async function verifiedSource(options) {
  try {
    const { config, pinned, readStagingAuthority, readCurrentContext, readCanonical, now = Date.now } = options;
    const policy = createStagingPolicy({ pinned, readStagingAuthority, readCurrentContext, readCanonical, now,
      material: config.form2WorkflowHmacMaterial });
    const { scope } = policy;
    check(scope.verifierKeyHash === keyId(options.publicKey) &&
      scope.writer.principalHash === options.writerPrincipalHash &&
      scope.organizationHash === config.crmOrganizationSha256 &&
      scope.formIdentityHash === config.form2DestinationSha256 && scope.formVersion === config.form2FormVersion &&
      scope.dealId === options.command.dealId && scope.journeyId === options.command.journeyId &&
      !Object.hasOwn(options.command, "deploymentId"));
    return await readStaging(options, policy);
  } catch {
    throw new Error("Private staging evidence unavailable");
  }
}

// Match only configuration staging's initial core.readStagingSource contract.
// Never register as a general-purpose core or accept a later deployment read.
// The source contains restricted data and must stay inside the trusted host.
function createSingleUseStagingReader(options) {
  const command = structuredClone(options.command);
  const bound = { ...options, command, pinned: structuredClone(options.pinned), config: structuredClone(options.config) };
  return Object.freeze({
    async readStagingSource(request, context = {}, ...extra) {
      check(!extra.length && same(request, command) &&
        (same(context, {}) || same(context, { expectedDeploymentId: undefined })));
      return (await verifiedAssistedSource(bound)).source;
    },
  });
}

async function readSingleUseStaging(options) {
  const { source } = await verifiedSource(options);
  return Object.freeze({ result: "signed_form2_verified_for_inactive_staging",
    evidenceFingerprint: source.evidenceFingerprint, signedAuthorizationVerified: true,
    authorized: false, voiceReady: false });
}

// The independent reviewer pins this before Issue. Bind the exact selected
// fields, including the claim owner omitted by the reduced Voice projection.
// The private approval carries only the digest, never a Form 1 record.
function assistedForm1Digest(row, material) {
  const { FIELDS, TABLE } =
    require("../../revenue-desk-call-runtime/functions/revenue_desk_route_control/lib/configuration-source-reader");
  const receipt = Object.fromEntries(FIELDS.map(name => {
    check(Object.hasOwn(row, name));
    return [name, row[name]];
  }));
  return fingerprintSnapshot({ domain: "form2-assisted-receipt-v1", table: TABLE, receipt }, material);
}

// Use the same restricted readers at Issue, before dispatch and during inactive
// preparation. The conversion is historical. Its observation must be fresh.
async function verifyAssistedConversion({ queryAssistedForm1, conversionReader, config }, policy, read, cutoff) {
  const { createConfigurationSourceReader, TABLE } =
    require("../../revenue-desk-call-runtime/functions/revenue_desk_route_control/lib/configuration-source-reader");
  const { leadId, accountId, contactId, dealId, journeyId, form1ReceiptDigest, convertedAt } = policy.scope;
  check(typeof queryAssistedForm1 === "function" && typeof conversionReader?.readConversion === "function" &&
    Number.isSafeInteger(cutoff) && Date.parse(convertedAt) <= cutoff);
  async function executeZCQLQuery(statement) {
    const rows = await queryAssistedForm1(statement);
    check(Array.isArray(rows) && rows.length === 1);
    const row = structuredClone(Object.hasOwn(rows[0], TABLE) ? rows[0][TABLE] : rows[0]);
    check(assistedForm1Digest(row, config.form2WorkflowHmacMaterial) === form1ReceiptDigest);
    return [{ [TABLE]: row }];
  }
  const reader = createConfigurationSourceReader({ zcql: () => ({ executeZCQLQuery }) },
    config, { now: policy.current });
  const readLineage = () => read(() => reader.readAssistedLineage(journeyId));
  const lineage = await readLineage();
  check(lineage.originalLeadId === leadId && lineage.journeyId === journeyId &&
    Date.parse(lineage.consumedAt) <= Date.parse(convertedAt));
  const before = policy.current();
  const converted = structuredClone(await read(() => conversionReader.readConversion(leadId)));
  const observed = Date.parse(converted.observedAt);
  check(converted.originalLeadId === leadId && converted.journeyId === journeyId &&
    converted.accountId === accountId && converted.contactId === contactId && converted.dealId === dealId &&
    converted.convertedAt === convertedAt && Date.parse(convertedAt) <= before &&
    before <= observed && observed <= policy.current() && new Date(observed).toISOString() === converted.observedAt);
  check(same(lineage, await readLineage()));
  return { leadId, accountId, contactId, dealId, intakeSubmissionId: journeyId };
}

// Both paths that release restricted data must verify the original assisted
// receipt and conversion, then recheck the seal under the same read ticket.
// The diagnostic above returns only a non-authorizing fingerprint.
async function verifiedAssistedSource(bound) {
  try {
    const { source, context, policy } = await verifiedSource(bound);
    const nativeConversion = await verifyAssistedConversion(bound, policy, policy.read,
      Date.parse(source.bundle.session.VERIFIED_AT));
    const fresh = await readStaging(bound, policy);
    check(same(source, fresh.source) && same(context, fresh.context));
    return { source, context, nativeConversion, observedAt: policy.current() };
  } catch {
    throw new Error("Private staging evidence unavailable");
  }
}

// Local-only consistency pass before a separate manual authorization. Never
// call the ordinary staging writer, which can also transition the CRM Deal.
async function prepareSingleUseInactive(options, review) {
  const { prepareSingleUseForm2Configuration } =
    require("../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/free-test-preparation");
  try {
    const bound = { ...options, command: structuredClone(options.command),
      pinned: structuredClone(options.pinned), config: structuredClone(options.config) };
    const prepared = await prepareSingleUseForm2Configuration(review, async () => {
      const { source, context, nativeConversion, observedAt } = await verifiedAssistedSource(bound);
      return { crm: { ...context, deal: source.deal }, bundle: source.bundle, observedAt, nativeConversion };
    });
    if (prepared.unresolved.length) {
      return Object.freeze({ ...prepared, status: "blocked", candidate: null, reviewContext: null });
    }
    return prepared;
  } catch {
    throw new Error("Private staging evidence unavailable");
  }
}

async function readStaging({ config, command, publicKey, writerPrincipalHash, readAuthority, readDecision,
  readHistory, readContext, crm, store, now = Date.now }, policy) {
  try {
    const { createJourneyCoreControlService, fingerprintPrivateInitialEvidence, RECEIPT_KIND, validateCommand } =
      require("../../revenue-desk-call-runtime/functions/revenue_desk_route_control/lib/journey-core-service");
    const { DEAL_FIELDS } =
      require("../../revenue-desk-call-runtime/functions/revenue_desk_route_control/lib/crm-client");
    const raw = structuredClone(command);
    const expected = validateCommand("approve", raw);
    const keyHash = keyId(publicKey);
    const key = dealLock(config.crmOrganizationSha256, expected.dealId);
    const read = operation => withOperationTimeout(operation, 5000);
    let last = now();
    check(Number.isSafeInteger(last) && config.environment === "development" &&
      config.deploymentMode === "active" && typeof config.tables?.EVENT_RECEIPT_TABLE === "string" &&
      config.tables.EVENT_RECEIPT_TABLE.length > 0 && typeof config.eventChainSecret === "string" &&
      config.eventChainSecret.length >= 32);
    const decision = structuredClone(await read(readDecision));
    const { intent, principalHash } = decision;
    check(intent.action === (policy ? policy.scope.action : "commit-isolated-form2-v1") &&
      intent.environment === "development" &&
      HASH.test(principalHash) && principalHash === intent.reviewerPrincipalHash &&
      HASH.test(writerPrincipalHash) && principalHash !== writerPrincipalHash &&
      intent.dealId === expected.dealId && intent.journeyId === expected.journeyId &&
      intent.sourceRevision === expected.evidenceRevision && HASH.test(intent.reviewDigest));
    const events = structuredClone(await read(() => readHistory(key)));
    check(Array.isArray(events) && events.length === 2);
    const [claim, receipt] = events;
    const { body, signature } = receipt;
    check(same(receipt, { body, signature }) && body.kind === (policy ? SIGNED : KIND) && body.keyHash === keyHash &&
      body.writerPrincipalHash === writerPrincipalHash && HASH.test(body.epoch) &&
      Number.isSafeInteger(body.recordedAt) && intent.issuedAt <= body.recordedAt && body.recordedAt <= last &&
      Number.isSafeInteger(body.expiresAt) && body.expiresAt <= intent.expiresAt &&
      body.bundle.submission.ROWID === expected.submissionRowId &&
      body.bundle.session.ROWID === intent.sessionRowId &&
      body.bundle.session.JOURNEY_BINDING_DIGEST === intent.journeyBindingDigest);

    async function current() {
      if (policy) {
        await policy.confirm(intent, receipt);
        const at = policy.current();
        check(at >= last);
        last = at;
        return;
      }
      const before = now();
      const state = await read(readAuthority);
      const after = now();
      check(state.authority === KIND && state.environment === "development" && state.active === true &&
        state.verifierReady === true && state.canonicalWritesDisabled === true && state.canonicalReadsDisabled === true &&
        state.canonicalReferenceAbsent === true && state.epoch === body.epoch && state.verifierKeyHash === keyHash &&
        state.projectHash === intent.projectHash && state.writerPrincipalHash === writerPrincipalHash &&
        state.reviewDigest === intent.reviewDigest && state.configurationVersionId === expected.configurationVersionId &&
        Number.isSafeInteger(state.closedAt) && intent.issuedAt >= state.closedAt &&
        intent.expiresAt <= state.closedAt + 60_000 && Number.isSafeInteger(state.observedAt) &&
        Number.isSafeInteger(before) && Number.isSafeInteger(after) &&
        last <= before && before <= state.observedAt && state.observedAt <= after && after < body.expiresAt);
      last = after;
    }
    await current();
    const currentContext = policy ? policy.readContext : readContext;
    const context = structuredClone(await read(currentContext));
    const { deal } = context;
    verifySeal(publicKey, message(config.form2WorkflowHmacMaterial, intent, claim, context, body), signature);
    check(deal.id === expected.dealId && deal.Intake_Submission_ID === expected.journeyId &&
      deal.Setup_Form_Submission_ID === config.form2FormVersion + ":" + intent.uniqueId &&
      deal.Configuration_Version === expected.configurationVersionId);
    if (policy) {
      check(context.account.id === policy.scope.accountId && context.contact.id === policy.scope.contactId &&
        deal.Stage === "Setup and Authorization" && deal.Test_Status === "Not Started" &&
        deal.Go_Live_Approval_Status === "Not Ready" && deal.Free_Test_Authorization_Status === "Not Sent" &&
        [null, ""].includes(deal.Authorization_Signed_At) &&
        deal.Urgent_Call_Handling === "Alert + Capture Callback" &&
        deal.Existing_Customer_Call_Handling === "Alert + Capture Callback");
      await policy.canonical(body.bundle);
    }

    // The independent Voice projection also owns billing and control history.
    const readers = {
      config, now,
      evidenceStore: { async readBundle(rowId) {
        check(rowId === expected.submissionRowId);
        return structuredClone(body.bundle);
      } },
      crm: { async getDeal(id) {
        check(id === expected.dealId);
        const live = structuredClone(await read(() => crm.getDeal(id)));
        for (const field of DEAL_FIELDS) {
          check(Object.hasOwn(live, field));
          if (field === "Billing_Subscription_ID" || field === "Reason_For_Loss__s") {
            check(live[field] === null || live[field] === "");
          } else check(Object.hasOwn(deal, field) && same(live[field], deal[field]));
        }
        return live;
      } },
      store: { async queryBounded(...args) {
        const rows = await read(() => store.queryBounded(...args));
        check(same(rows, []));
        return rows;
      } },
    };
    let source;
    if (policy) {
      // Keep the real V3 terminal state in the signed projection. No ordinary
      // service accepts this row, including between CRM commit and signing.
      const [bundle, live] = await Promise.all([
        readers.evidenceStore.readBundle(expected.submissionRowId),
        readers.crm.getDeal(expected.dealId),
        readers.store.queryBounded(config.tables.EVENT_RECEIPT_TABLE, "CONFIGURATION_VERSION_ID",
          expected.configurationVersionId, "RECEIVED_AT", 100, { RECEIPT_KIND }),
      ]);
      const sealDigest = createHash("sha256").update(Buffer.from(signature, "hex")).digest("hex");
      const evidenceFingerprint = fingerprintPrivateInitialEvidence(config, raw, bundle, live, sealDigest);
      source = Object.freeze({ bundle, deal: live, evidenceFingerprint, priorApproval: null });
    } else {
      source = await createJourneyCoreControlService(readers).readStagingSource(raw);
    }
    check(source.priorApproval === null && HASH.test(source.evidenceFingerprint) &&
      same(events, await read(() => readHistory(key))) && same(context, await read(currentContext)) &&
      same(decision, await read(readDecision)));
    if (policy) await policy.canonical(body.bundle);
    await current();
    if (policy) return { source, context, policy };
    return Object.freeze({ result: "private_staging_verified", evidenceFingerprint: source.evidenceFingerprint,
      authorized: false, voiceReady: false });
  } catch {
    throw new Error("Private staging evidence unavailable");
  }
}

module.exports = { createProducer, readPrivateStaging, readSingleUseStaging, createSingleUseStagingReader, assistedForm1Digest,
  verifyAssistedConversion, prepareSingleUseInactive, keyId };
