"use strict";

const assert = require("node:assert/strict");
const { createHash, createHmac } = require("node:crypto");
const test = require("node:test");
const { createEvidenceStage } = require("./evidence-first");
const { SETUP_FIELDS, screenDealWriter } = require("./crm-writer-permissions");
const singleUse = require("./single-use-policy");
const { createCatalystSessionStore } = require("../functions/revenue_leak_test_setup_form/lib/session-store");
const { createWorkflowStore } = require("../functions/revenue_leak_test_setup_form/lib/workflow-store");
const { createVerificationProofStore } = require("../functions/revenue_leak_test_setup_form/lib/verification-proof-store");
const { otpAcceptanceReference } = require("../functions/revenue_leak_test_setup_form/lib/catalyst-mail");
const { createVerificationService } = require("../functions/revenue_leak_test_setup_form/lib/verification-service");
const { CLIENT_KEYS } = require("../functions/revenue_leak_test_setup_form/lib/form-contract");
const { fingerprintSnapshot, fingerprintSubmission } = require("../functions/revenue_leak_test_setup_form/lib/snapshot");
const {
  deriveIssueRequestKey, generatePrefillHandle, hashPrefillHandle, prefillBindingDigest,
  proofBindingDigest, proofDestinationDigest, proofKey,
} = require("../functions/revenue_leak_test_setup_form/lib/security");

const START = Date.parse("2026-08-14T18:00:00.000Z");
const issueRequestId = "10000000-0000-4000-8000-000000000001";
const contactId = "9".repeat(15) + "1";
const accountId = "9".repeat(15) + "2";
const dealId = "9".repeat(15) + "3";
const modified = "2026-08-14T12:00:00-05:00";
const held = /^Error: Form 2 held at \w+\. Reconcile before proceeding\.$/;
const aliases = Object.fromEntries(CLIENT_KEYS.map((key, index) => [key, "Control" + index]));
Object.assign(aliases, { submissionId: "UniqueId", prefillId: "SingleLine2", configurationRevision: "SingleLine3" });

// Emulate only the existing conditional/unique store interface. No SDK or IO.
function memory() {
  const rows = { Sessions: [], Prefills: [], Receipts: [], Proofs: [] };
  const find = field => async (table, key) => rows[table].filter(r => r[field] === key).map(r => ({ ...r }));
  const adapter = {
    findRowsByDealIssuanceKey: find("DEAL_ISSUANCE_KEY"), findRowsByIssueRequestKey: find("ISSUE_REQUEST_KEY"),
    findRowsByTokenHash: find("ACCESS_TOKEN_HASH"), findRowsByRowId: find("ROWID"),
    findRowsByPrefillKey: find("PREFILL_KEY"), findRowsByPrefillHandleHash: find("PREFILL_HANDLE_HASH"),
    findRowsBySubmissionKey: find("SUBMISSION_KEY"), findRowsByProofKey: find("PROOF_KEY"),
    async insertRow(table, row) {
      const unique = { Sessions: ["ISSUE_REQUEST_KEY", "DEAL_ISSUANCE_KEY"],
        Prefills: ["PREFILL_KEY"], Receipts: ["SUBMISSION_KEY"], Proofs: ["PROOF_KEY"] };
      if (rows[table].some(r => unique[table].some(k => row[k] === r[k]))) throw new Error("duplicate");
      rows[table].push({ ...row, ROWID: String(rows[table].length + 1) });
    },
    async updateRow(table, patch, expected) {
      const row = rows[table].find(r => r.ROWID === patch.ROWID);
      if (!row || Object.keys(expected).some(k => row[k] !== expected[k])) throw new Error("conflict");
      Object.assign(row, patch);
    },
  };
  return { adapter, rows };
}

function post(url, body, secret) {
  return { method: "POST", url, headers: { "content-type": "application/json", "x-test-source": secret },
    rawBody: Buffer.from(JSON.stringify(body)) };
}

function fixture(t, project = row => row, reviewer, singleUseOptions) {
  const { adapter, rows } = memory();
  const current = { ms: START };
  const now = () => current.ms;
  const existing = {
    contact: { id: contactId, Account_Name: { id: accountId }, Modified_Time: modified,
      Email: "casey@example.invalid", First_Name: "Casey", Last_Name: "Tester", Mobile: "+1 (202) 555-0109",
      Decision_Maker_Role: "Owner / Founder", Title: "Owner", Decision_Authority: "Authorized Signer" },
    account: { id: accountId, Modified_Time: modified, Primary_Contact: { id: contactId },
      Account_Name: "Synthetic Plumbing", Legal_Business_Name: "Synthetic Plumbing LLC",
      Phone: "+1 (202) 555-0110", Phone_System_Provider: "Synthetic PBX", Primary_Service_Area: "Synthetic County",
      Normal_Business_Hours: "Monday-Friday 08:00-17:00", Field_Team_Size_Band: "Synthetic Approved Band",
      Services_Handled: ["Drain Cleaning"], Other_Service_Details: null },
    deal: { id: dealId, Modified_Time: modified, Pipeline: "Revenue Desk Sales", Stage: "Setup and Authorization",
      Intake_Submission_ID: "synthetic-intake-0001", Contact_Name: { id: contactId }, Account_Name: { id: accountId },
      Entry_Offer: "Free 7-Day Missed-Call", Current_Call_Handling: "Office Staff / Dispatcher",
      Requested_Test_Route: "After Hours Only", Approved_Test_Route: "After-Hours", Setup_Access_Status: "Not Issued",
      Setup_Access_Issue_Request_ID: issueRequestId, Setup_Access_Issued_At: null, Setup_Access_Verified_At: null,
      Setup_Form_Submission_ID: null, Setup_Form_Submitted_At: null, Configuration_Version: null,
      Free_Test_Authorization_Status: "Not Sent", Authorization_Signed_At: null, Go_Live_Approved_At: null,
      Go_Live_Approval_Status: "Not Ready",
      Approved_Deployment_Record_ID: null, Deployment_Record_ID: null },
  };
  const config = {
    sessionTableName: "Sessions", prefillTableName: "Prefills", submissionTableName: "Receipts",
    sessionTtlSeconds: 3600, verifiedSessionTtlSeconds: 1800, prefillHandleTtlSeconds: 600,
    maxVerificationAttempts: 3, maxSubmissionAttempts: 3, platformOperationTimeoutMs: 5000,
    deploymentEnvironment: "development", sourceRevision: "a".repeat(40),
    workflowKeyMaterial: "W".repeat(43), proofHmacSecret: "H".repeat(43), tokenPepper: "P".repeat(43),
    issueHeaderName: "x-test-source", formsHeaderName: "x-test-source",
    issueHeaderSecret: "I".repeat(43), submissionHeaderSecret: "S".repeat(43), prefillHeaderSecret: "F".repeat(43),
    issuePath: "/issue", prefillPath: "/prefill", submissionPath: "/submit",
    crmOrganizationHash: "c".repeat(64), formIdentityHash: "d".repeat(64), form2DestinationSha256: "d".repeat(64),
    form2FormVersion: "form2-v1", form2PhoneSystemProviders: ["Synthetic PBX"],
    form2FieldTeamSizeBands: ["Synthetic Approved Band"],
    form2AccessStatuses: { initial: "Not Issued", submitted: "Submitted" },
    proofMode: "send_development", form2ProofMaxSends: 1, oneDealSubmissionEnabled: true,
    form2MailFrom: "verified@example.invalid", form2MailOrgId: "123456",
    expectedCatalystProjectIdSha256: "f".repeat(64), form2ProofTemplateVersion: "email-otp-v1",
    proofTableName: "Proofs", form2ProofTtlSeconds: 300, form2ProofMaxAttempts: 3,
    form2ProofResendCooldownSeconds: 60, form2ProofSendLeaseSeconds: 30,
  };
  if (reviewer) {
    const { READ_FIELDS } = require("../functions/revenue_leak_test_setup_form/lib/crm-client");
    for (const field of READ_FIELDS.Deals) existing.deal[field] ??= null;
    existing.deal.Test_Status = "Not Started";
    Object.assign(config, { crmApiBaseUrl: "https://sandbox.zohoapis.com/crm/v8",
      outboundTimeoutMs: 5000, outboundMaxBytes: 131072,
      crmOrganizationHash: createHash("sha256").update("200000000000001").digest("hex") });
  }
  if (singleUseOptions) {
    // Use the canonical names and a private in-memory adapter only.
    existing.account.Phone = "+12025550110";
    // Pin the actual source values so an unusable record cannot be rejected
    // merely because the CRM image drifted after review.
    singleUseOptions.beforePin?.(existing);
    const tables = new Map(Object.entries(singleUse.TABLES).map(([key, name]) => [name, config[key]]));
    for (const [key, operation] of Object.entries(adapter)) {
      adapter[key] = (table, ...args) => {
        assert.ok(tables.has(table));
        return operation(tables.get(table), ...args);
      };
    }
    Object.assign(config, singleUse.TABLES);
  }
  const digest = proofDestinationDigest(existing.contact.Email, config.proofHmacSecret);
  config.form2ProofAllowedRecipientDigests = [digest];
  config.oneDealProbe = { start: START, end: START + 300000, contactId, accountId, dealId, digest };
  const pins = {
    signatureField: "SyntheticSignature",
    nativeForm: { id: "21001", signatureId: "21002", modifiedTime: "2026-08-14T17:59:00Z",
      formIdentityHash: config.formIdentityHash, version: config.form2FormVersion, apiNames: { ...aliases } },
    issueRequestKey: deriveIssueRequestKey(issueRequestId),
    preimageDigest: fingerprintSnapshot(existing, config.workflowKeyMaterial),
    journeyBindingDigest: prefillBindingDigest({
      crmContactId: contactId, crmAccountId: accountId, crmDealId: dealId,
      journeyId: existing.deal.Intake_Submission_ID, expectedStage: "form2", formVersion: config.form2FormVersion,
      formIdentityHash: config.formIdentityHash, crmOrganizationHash: config.crmOrganizationHash,
      configurationRevision: config.sourceRevision,
    }, config.workflowKeyMaterial),
  };
  const sessions = createCatalystSessionStore(adapter, config, { now });
  const workflow = createWorkflowStore(adapter, config, { now });
  const record = { uniqueId: "00012" };
  const signature = { api_name: pins.signatureField, id: "21002", type: "signature", mandatory: true };
  const form = { id: "21001", modified_time: pins.nativeForm.modifiedTime, skip_validation: false,
    pages: [{ fields: Object.values(aliases).map(api_name => ({ api_name })) }, { fields: [signature] }] };
  const entry = { id: "987654", SyntheticSignature: "/synthetic/attachment.png",
    ADDED_TIME: "2026-08-14T18:00:00Z", MODIFIED_TIME: "2026-08-14T18:00:00Z" };
  const audit = { complete: true, events: [{ id: "987654", uniqueId: "00012", action: "created", atMs: START,
    formId: "21001", signatureId: "21002", formIdentityHash: config.formIdentityHash,
    formVersion: config.form2FormVersion, signatureField: pins.signatureField,
    signatureRefDigest: createHmac("sha256", config.workflowKeyMaterial)
      .update("sylvara.form2.native-reference.v1\0")
      .update(JSON.stringify(["21001", "987654", "21002", "/synthetic/attachment.png"])).digest("hex"),
  }] };
  const results = { status: "success", code: "SUCCESS",
    data: { info: { page: 1, limit: 2, has_more: false, status: "submitted" }, records: [entry] } };
  let ownerReads = 0, effects = 0;
  const forbidden = () => { effects++; throw new Error("Forbidden effect"); };
  const proofStore = createVerificationProofStore(adapter, config, { now });
  const service = createVerificationService({ config, crmClient: { getRecord: forbidden },
    mailAdapter: { sendOtp: forbidden }, proofStore, sessionStore: sessions, now });
  const verificationService = {
    requestEmailOtp: forbidden, exchangeSetupToken: forbidden, verifyEmailOtp: forbidden,
    consumeVerifiedProof: service.consumeVerifiedProof,
  };
  const metadata = {};
  const proofReads = [];
  async function readProofMetadata({ table, columns, proofKey: key, limit }) {
    assert.equal(table, config.proofTableName);
    assert.equal(limit, 2);
    assert.equal(columns.length, 25);
    assert.ok(!columns.includes("OTP_DIGEST") && !columns.includes("PROVIDER_RESULT_REFERENCE"));
    assert.equal(key, proofKey(rows.Sessions[0].ROWID, config.proofHmacSecret));
    proofReads.push(metadata.STATUS);
    return rows.Proofs.filter(row => row.PROOF_KEY === key).slice(0, limit).map(row =>
      project(Object.fromEntries(columns.filter(name => Object.hasOwn(row, name)).map(name => [name, row[name]]))));
  }
  const nativeReader = {
    async getForm(id) {
      ownerReads++;
      assert.equal(id, "21001");
      return { status: "success", code: "SUCCESS", data: { form } };
    },
    async searchRecords(id, query) {
      ownerReads++;
      assert.equal(id, "21001");
      assert.deepEqual(query, {
        search: { conditions: [{ api_name: "SingleLine2", operator: "equals", value: projectionId }] },
        fields: ["UniqueId", "SingleLine2", "SingleLine3", ...CLIENT_KEYS.map(key => aliases[key]),
          "SyntheticSignature", "ADDED_TIME", "MODIFIED_TIME"],
        page: 1, limit: 2, status: "submitted",
      });
      return results;
    },
    async readCreation(query) {
      ownerReads++;
      assert.deepEqual(query, { formId: "21001", id: "987654", signatureId: "21002" });
      return audit;
    },
  };
  const deps = { config, pins, sessionStore: sessions, workflowStore: workflow, verificationService, now,
    ownerFormDetails: { status: "success", code: "SUCCESS", data: { form: structuredClone(form) } },
    readProofMetadata,
    nativeReader, crmClient: { getRecord: forbidden, updateRecord: forbidden, updateForm2Composite: forbidden },
    send: forbidden, authorize: forbidden };
  t.after(() => {
    assert.equal(effects, 0);
    if (!reviewer) {
      assert.ok(!rows.Receipts.some(r => r.STATUS === "succeeded") && !rows.Sessions.some(r => r.STATUS === "submitted"));
    }
    assert.ok(!JSON.stringify(rows).includes("casey@example.invalid"));
    assert.ok(!JSON.stringify(rows).includes("attachment.png"));
  });
  const stage = reviewer ? reviewer({ deps, existing, adapter, rows }) : createEvidenceStage(deps);
  const issue = () => stage.issue(post("/issue", { dealId, issueRequestId }, config.issueHeaderSecret), existing);
  const handle = generatePrefillHandle();
  const verify = async (change = () => {}) => {
    const row = rows.Sessions[0];
    await sessions.exchangeSetupToken(row.ACCESS_TOKEN_HASH, "exchange_" + "f".repeat(64));
    // Start from a synthetic verified row, without code generation or delivery.
    // The real proof store and service perform the conditional consumption.
    const locator = { proofRowId: "70", verificationId: proofKey(row.ROWID, config.proofHmacSecret) };
    const binding = { sessionRowId: row.ROWID, issueRequestKey: pins.issueRequestKey, tokenHash: row.ACCESS_TOKEN_HASH,
      crmDealId: dealId, crmContactId: contactId, crmAccountId: accountId, journeyBindingDigest: pins.journeyBindingDigest };
    const stamp = new Date(now()).toISOString();
    Object.assign(metadata, {
      ROWID: locator.proofRowId, PROOF_KEY: locator.verificationId, SESSION_ROW_ID: row.ROWID,
      BINDING_DIGEST: proofBindingDigest(binding, digest, config.proofHmacSecret), DESTINATION_DIGEST: digest,
      OTP_DIGEST: "0".repeat(64), OTP_GENERATION: 1, STATUS: "verified", ATTEMPT_COUNT: 0, MAX_ATTEMPTS: 3,
      SEND_COUNT: 1, MAX_SENDS: 1, ISSUED_AT: stamp, EXPIRES_AT: new Date(now() + 300000).toISOString(),
      LAST_ATTEMPT_AT: "", VERIFICATION_OWNER: "", VERIFICATION_LEASE_EXPIRES_AT: "",
      VERIFIED_AT: stamp, CONSUMED_AT: "", PROVIDER_STATE: "accepted", PROVIDER_ATTEMPT_COUNT: 1,
      PROVIDER_INVOKED_AT: stamp,
      SOURCE_REVISION: config.sourceRevision, SOURCE_ENVIRONMENT: "development",
      LAST_OUTCOME: "email_otp_verified", UPDATED_AT: stamp,
    });
    metadata.PROVIDER_RESULT_REFERENCE = otpAcceptanceReference(config, {
      proofKey: metadata.PROOF_KEY, otpGeneration: metadata.OTP_GENERATION, otpDigest: metadata.OTP_DIGEST,
      destinationDigest: metadata.DESTINATION_DIGEST, expiresAt: metadata.EXPIRES_AT,
    });
    rows.Proofs.push(metadata);
    change(metadata, locator);
    return stage.verify(existing, hashPrefillHandle(handle, config.workflowKeyMaterial), locator);
  };
  let projectionId;
  const prepare = async () => {
    assert.equal(await issue(), "staged");
    assert.equal(await verify(), "verified");
    const projection = await stage.prefill(post("/prefill", { prefillHandle: handle }, config.prefillHeaderSecret), existing);
    projectionId = projection.prefillId;
    record.body = { ...Object.fromEntries(CLIENT_KEYS.map(key => [key, projection[key]])),
      configurationRevision: projection.configurationRevision, prefillId: projection.prefillId, submissionId: record.uniqueId,
      requestedStartDate: "2026-08-20", noAnswerDelay: null,
      forwardingAdministratorName: "Synthetic Administrator", forwardingAdministratorMobile: "2025550111",
      approvedFallbackDestination: "On-Call Mobile", approvedFallbackNumber: "2025550112",
      rollbackContactName: "Synthetic Rollback Contact", rollbackContactMobile: "2025550113",
      urgentCallHandling: "Alert + Capture Callback", existingCustomerCallHandling: "Capture Callback Only",
      alertRecipientName: "Synthetic Alert Recipient", alertRecipientEmail: "alerts@example.invalid",
      authorizedRepresentativeConfirmed: "true", testScopeAccepted: "true" };
    assert.equal(Object.keys(record.body).length, 36);
    for (const [key, value] of Object.entries(record.body)) entry[aliases[key]] = structuredClone(value);
  };
  const receive = (secret = config.submissionHeaderSecret) => stage.quarantine(post("/submit", record.body, secret));
  return { adapter, rows, current, existing, deps, record, results, form, signature, entry, audit, metadata, proofReads,
    stage, issue, verify, prepare, receive,
    inspect: () => stage.inspect(existing), reads: () => ownerReads };
}

test("same Journey matches only for review with a non-success receipt and unchanged CRM preimage", async t => {
  const f = fixture(t);
  const before = structuredClone(f.existing);
  await f.prepare();
  assert.equal(await f.receive(), "quarantined");
  assert.equal(f.reads(), 0);
  assert.deepEqual(f.proofReads, ["verified", "consumed"]);
  assert.equal(f.rows.Receipts[0].STATUS, "reconciliation_required");
  assert.equal(f.rows.Prefills[0].STATUS, "ready");
  assert.equal(f.rows.Sessions[0].STATUS, "submitting");
  const { reviewDigest, ...outcome } = await f.inspect();
  assert.ok(/^[a-f0-9]{64}$/.test(reviewDigest));
  assert.deepEqual(outcome, { result: "matched_for_review", commitEnabled: false, authorized: false });
  assert.deepEqual(f.existing, before);
  await assert.rejects(f.inspect, held);
  assert.equal(f.reads(), 3);
  assert.deepEqual(f.proofReads, ["verified", "consumed", "consumed"]);
});

test("owner decision boxes and second-precision timestamps bind to the exact independent creation event", async t => {
  const f = fixture(t);
  await f.prepare();
  f.entry[aliases.authorizedRepresentativeConfirmed] = true;
  f.entry[aliases.testScopeAccepted] = true;
  f.audit.events[0].atMs += 750;
  f.current.ms += 1250;
  await f.receive();
  assert.equal((await f.inspect()).result, "matched_for_review");
});

for (const [name, change] of Object.entries({
  "missing preflight": d => delete d.ownerFormDetails,
  "missing owner access method": d => delete d.nativeReader.getForm,
  "missing record search": d => delete d.nativeReader.searchRecords,
  "missing independent creation reader": d => delete d.nativeReader.readCreation,
  "missing proof reader": d => delete d.readProofMetadata,
  "proof store aliases sessions": d => d.config.proofTableName = d.config.sessionTableName,
  "absent proof lifetime": d => delete d.config.form2ProofTtlSeconds,
  "invalid attempt limit": d => d.config.form2ProofMaxAttempts = 0,
  "changed revision": d => d.ownerFormDetails.data.form.modified_time = "2026-08-14T17:59:01Z",
  "missing mapped field": d => d.ownerFormDetails.data.form.pages[0].fields.pop(),
  "ambiguous mapping": d => d.pins.nativeForm.apiNames.prefillId = "UniqueId",
  "optional signature": d => d.ownerFormDetails.data.form.pages[1].fields[0].mandatory = false,
  "unapproved recipient": d => d.config.form2ProofAllowedRecipientDigests = [],
})) {
  test(name + " fails preflight before any claim", t => {
    const f = fixture(t);
    change(f.deps);
    assert.throws(() => createEvidenceStage(f.deps));
    assert.equal(f.rows.Sessions.length, 0);
    assert.equal(f.reads(), 0);
  });
}

test("concurrent and later deliveries cannot win a second claim or start the reader", async t => {
  const f = fixture(t);
  await f.prepare();
  const pair = await Promise.allSettled([f.receive(), f.receive()]);
  assert.equal(pair.filter(result => result.status === "fulfilled").length, 1);
  f.record.body.submissionId = "00013";
  await assert.rejects(f.receive, held);
  assert.equal(f.rows.Receipts.length, 1);
  assert.equal(f.reads(), 0);
});

test("no unrestricted, Production or extended-window operation", t => {
  const { deps } = fixture(t);
  for (const override of [{ oneDealProbe: null }, { deploymentEnvironment: "production" },
    { oneDealSubmissionEnabled: false }, { form2ProofMaxSends: 2 },
    { oneDealProbe: { ...deps.config.oneDealProbe, end: START + 300001 } }]) {
    assert.throws(() => createEvidenceStage({ ...deps, config: { ...deps.config, ...override } }));
  }
});

test("a different route's credential cannot stage Issue", async t => {
  const f = fixture(t);
  await assert.rejects(f.stage.issue(post("/issue", { dealId, issueRequestId },
    f.deps.config.submissionHeaderSecret), f.existing), held);
  assert.equal(f.rows.Sessions.length, 0);
});

test("a fresh local instance cannot reacquire an existing Deal or reissue", async t => {
  const f = fixture(t);
  await f.issue();
  const other = createEvidenceStage(f.deps);
  await assert.rejects(other.issue(post("/issue", { dealId, issueRequestId },
    f.deps.config.issueHeaderSecret), f.existing), held);
  assert.equal(f.rows.Sessions.length, 1);
});

test("an issued session alone cannot substitute for a completed exchange", async t => {
  const f = fixture(t);
  await f.issue();
  await assert.rejects(f.stage.verify(f.existing, "a".repeat(64), {
    proofRowId: "70", verificationId: proofKey(f.rows.Sessions[0].ROWID, f.deps.config.proofHmacSecret),
  }), held);
  assert.equal(f.rows.Prefills.length, 0);
});

test("the Submit source cannot redeem a Prefill handle", async t => {
  const f = fixture(t);
  await f.issue();
  await f.verify();
  await assert.rejects(f.stage.prefill(post("/prefill", {}, f.deps.config.submissionHeaderSecret), f.existing), held);
  assert.equal(f.rows.Prefills[0].STATUS, "handle_issued");
});

test("wrong Journey or CRM preimage fails before any staging", async t => {
  const f = fixture(t);
  f.existing.deal.Intake_Submission_ID += "-other";
  await assert.rejects(f.issue, held);
  assert.equal(f.rows.Sessions.length, 0);
});

test("wrong consumed proof binding cannot mint a prefill", async t => {
  const f = fixture(t);
  const original = f.deps.verificationService.consumeVerifiedProof;
  f.deps.verificationService.consumeVerifiedProof = async binding => ({ ...await original(binding), bindingDigest: "0".repeat(64) });
  await f.issue();
  await assert.rejects(f.verify, held);
  assert.equal(f.rows.Prefills.length, 0);
});

for (const [name, change] of Object.entries({
  "recovered proof": row => Object.assign(row, {
    STATUS: "consumed", LAST_OUTCOME: "proof_consumed", CONSUMED_AT: row.VERIFIED_AT,
  }),
  "different issuance row": (_, receipt) => receipt.proofRowId = "71",
  "different verification ID": (_, receipt) => receipt.verificationId = "0".repeat(64),
  "missing provider invocation": row => delete row.PROVIDER_INVOKED_AT,
  "delivery before issue": row => row.PROVIDER_INVOKED_AT = new Date(START - 1).toISOString(),
  "wrong acceptance generation": row => row.OTP_GENERATION = 2,
  "exhausted failed attempts": row => row.ATTEMPT_COUNT = row.MAX_ATTEMPTS,
  "stale verification owner": row => row.VERIFICATION_OWNER = "unexpected",
  "ambiguous proof matches": (row, _, f) => f.rows.Proofs.push({ ...row, ROWID: "71" }),
})) {
  test(name + " stops before proof consumption", async t => {
    const f = fixture(t);
    await f.issue();
    let consumed = false;
    f.deps.verificationService.consumeVerifiedProof = () => { consumed = true; throw new Error("unexpected"); };
    await assert.rejects(f.verify((row, locator) => change(row, locator, f)), held);
    assert.equal(consumed, false);
    assert.equal(f.rows.Prefills.length, 0);
    assert.equal(f.reads(), 0);
  });
}

test("private proof consumption rejects a receipt that metadata alone cannot authenticate", async t => {
  const f = fixture(t);
  await f.issue();
  await assert.rejects(f.verify(row => { row.PROVIDER_RESULT_REFERENCE = "mail_" + "0".repeat(64); }), held);
  assert.equal(f.metadata.STATUS, "verified");
  assert.equal(f.rows.Prefills.length, 0);
  assert.equal(f.reads(), 0);
});

test("a projection returning an unrequested column cannot consume the proof", async t => {
  const f = fixture(t, row => ({ ...row, UNREQUESTED: true }));
  await f.issue();
  await assert.rejects(f.verify, held);
  assert.equal(f.metadata.STATUS, "verified");
  assert.equal(f.rows.Prefills.length, 0);
});

test("a different valid-looking counter after consumption cannot mint a handle", async t => {
  const f = fixture(t, row => row.STATUS === "consumed"
    ? { ...row, ATTEMPT_COUNT: 1, LAST_ATTEMPT_AT: row.ISSUED_AT } : row);
  await f.issue();
  await assert.rejects(f.verify, held);
  assert.equal(f.metadata.STATUS, "consumed");
  assert.equal(f.rows.Prefills.length, 0);
});

test("failed code attempts are separate from the single provider send", async t => {
  const f = fixture(t);
  await f.issue();
  assert.equal(await f.verify(row => Object.assign(row, {
    ATTEMPT_COUNT: "1", PROVIDER_ATTEMPT_COUNT: "1", LAST_ATTEMPT_AT: row.ISSUED_AT,
  })), "verified");
  assert.equal(f.metadata.STATUS, "consumed");
});

test("a lost acknowledgement and unavailable proof readback never retry consumption or mint a handle", async t => {
  const f = fixture(t);
  await f.issue();
  const update = f.adapter.updateRow;
  const find = f.adapter.findRowsByRowId;
  let writes = 0;
  f.adapter.updateRow = async (table, patch, expected) => {
    await update(table, patch, expected);
    if (table === "Proofs") {
      writes++;
      f.adapter.findRowsByRowId = async (target, key) => {
        if (target === "Proofs") throw new Error("private read failure");
        return find(target, key);
      };
      throw new Error("lost reply");
    }
  };
  await assert.rejects(f.verify, held);
  await assert.rejects(f.stage.verify(f.existing, "a".repeat(64)), held);
  assert.equal(f.metadata.STATUS, "consumed");
  assert.equal(writes, 1);
  assert.equal(f.rows.Prefills.length, 0);
  assert.deepEqual(f.proofReads, ["verified"]);
});

test("matching entry and audit cannot override a locked identity change", async t => {
  const f = fixture(t);
  await f.prepare();
  f.record.body.businessEmail = "different@example.invalid";
  f.entry[aliases.businessEmail] = "different@example.invalid";
  await f.receive();
  await assert.rejects(f.inspect, held);
  assert.equal(f.reads(), 3);
});

for (const [name, change] of Object.entries({
  "wrong header": f => f.deps.config.submissionHeaderSecret = f.deps.config.issueHeaderSecret,
  "self-attested signature": f => f.record.body.signature = true,
  "wrong revision": f => f.record.body.configurationRevision = "f".repeat(40),
  "wrong prefill": f => f.record.body.prefillId = issueRequestId,
  "different verification attempt": f => f.rows.Prefills[0].SESSION_ATTEMPT_COUNT++,
  "stale modified time": f => f.rows.Prefills[0].DEAL_MODIFIED_TIME = "2026-08-14T12:00:01-05:00",
  "expired at the exact deadline": f => f.current.ms += 300000,
  "backwards clock": f => f.current.ms--,
})) {
  test(name + " denies intake before a claim", async t => {
    const f = fixture(t);
    await f.prepare();
    change(f);
    await assert.rejects(f.receive, held);
    assert.equal(f.rows.Receipts.length, 0);
    assert.equal(f.reads(), 0);
  });
}

for (const [name, change] of Object.entries({
  "missing independent reader": f => f.deps.nativeReader.searchRecords = undefined,
  "incomplete search": f => f.results.data.info.has_more = true,
  "partially saved draft": f => f.results.data.info.status = "partially_saved",
  "absent submission status": f => delete f.results.data.info.status,
  "malformed submission status": f => f.results.data.info.status = ["submitted"],
  "unknown submission status": f => f.results.data.info.status = "pending",
  "missing page markers": f => delete f.results.data.info,
  "wrong response page": f => f.results.data.info.page = 2,
  "truncated page size": f => f.results.data.info.limit = 1,
  "provider rejection with stale data": f => f.results.code = "UNAUTHORIZED",
  "zero entries": f => f.results.data.records = [],
  "multiple native entries": f => f.results.data.records.push(f.entry),
  "wrong native ID": f => f.audit.events[0].id += "9",
  "stripped leading zeros": f => f.entry.UniqueId = "12",
  "different native form": f => f.form.id = "21003",
  "different native version": f => f.audit.events[0].formVersion = "form2-v2",
  "different form in audit": f => f.audit.events[0].formId = "21003",
  "changed form revision": f => f.form.modified_time = "2026-08-14T18:01:00Z",
  "disabled validation": f => f.form.skip_validation = true,
  "field replaced under same name": f => f.signature.id = "21004",
  "optional signature": f => f.signature.mandatory = false,
  "ordinary field named Signature": f => f.signature.type = "single_line",
  "signature on another field": f => f.audit.events[0].signatureField = "Other",
  "different prefill on the owner record": f => f.entry.SingleLine2 = issueRequestId,
  "different source on owner record": f => f.entry.SingleLine3 = "b".repeat(40),
  "wrong proof revision": f => f.metadata.SOURCE_REVISION = "b".repeat(40),
  "stub proof": f => f.metadata.PROVIDER_STATE = "stubbed",
  "second email": f => f.metadata.SEND_COUNT = 2,
  "different proof row": f => f.metadata.ROWID = "71",
  "extra provider attempt": f => f.metadata.PROVIDER_ATTEMPT_COUNT = 2,
  "uncleared verification lease": f => f.metadata.VERIFICATION_LEASE_EXPIRES_AT = new Date(START + 10000).toISOString(),
  "changed field": f => f.entry[aliases.jobTitle] = "Changed",
  "missing owner field": f => delete f.entry[aliases.noAnswerDelay],
  "missing signature": f => delete f.entry.SyntheticSignature,
  "empty signature": f => f.entry.SyntheticSignature = "",
  "different signature reference": f => f.entry.SyntheticSignature = "/synthetic/edited.png",
  "external URL": f => f.entry.SyntheticSignature = "https://example.invalid/attachment.png",
  "edited timestamp": f => f.entry.MODIFIED_TIME = "2026-08-14T18:00:01Z",
  "different native creation time": f => f.entry.ADDED_TIME = f.entry.MODIFIED_TIME = "2026-08-14T18:00:02Z",
  "current signature only": f => delete f.audit.events[0].signatureRefDigest,
  "different original signature": f => f.audit.events[0].signatureRefDigest = "f".repeat(64),
  "edited entry": f => f.audit.events.push({ action: "edited" }),
  "incomplete creation history": f => f.audit.complete = false,
  "creation before prefill": f => f.audit.events[0].atMs--,
  "creation after receipt": f => f.audit.events[0].atMs++,
  "time only": f => f.audit.events[0].action = "timestamp",
  "missing native receipt linkage": f => f.rows.Receipts[0].SUBMISSION_KEY = "f".repeat(64),
  "changed Journey": f => f.rows.Sessions[0].JOURNEY_BINDING_DIGEST = "b".repeat(64),
  "changed source": f => f.rows.Receipts[0].SOURCE_REVISION = "b".repeat(40),
  "changed CRM preimage": f => f.existing.contact.Modified_Time = "2026-08-14T12:30:00-05:00",
  "claim changes during native read": f => {
    f.deps.nativeReader.readCreation = async () => { f.rows.Receipts[0].STATUS = "failed"; return f.audit; };
  },
  "session expiry changes during native read": f => {
    f.deps.nativeReader.readCreation = async () => {
      f.rows.Sessions[0].EXPIRES_AT = new Date(START + 1900000).toISOString();
      return f.audit;
    };
  },
  "window closes during independent read": f => {
    f.deps.nativeReader.readCreation = async () => { f.current.ms += 300000; return f.audit; };
  },
})) {
  test(name + " cannot produce review evidence", async t => {
    const f = fixture(t);
    await f.prepare();
    await f.receive();
    change(f);
    await assert.rejects(f.inspect, held);
    assert.equal(f.rows.Receipts.length, 1);
  });
}

test("an ambiguous insert and unavailable readback latch the hold without replay or error leakage", async t => {
  const f = fixture(t);
  await f.prepare();
  const insert = f.adapter.insertRow;
  f.adapter.insertRow = async (table, row) => {
    await insert(table, row);
    if (table === "Receipts") {
      f.adapter.findRowsBySubmissionKey = async () => { throw new Error("sensitive adapter detail"); };
      throw new Error("ambiguous response");
    }
  };
  await assert.rejects(f.receive, held);
  await assert.rejects(f.receive, held);
  await assert.rejects(f.inspect, held);
  assert.equal(f.rows.Receipts.length, 1);
  assert.equal(f.reads(), 0);
});

const commitHeld = /^Error: Private commit held\. Reconcile before proceeding\.$/;

async function privateFixture(t, ledger, isolated) {
  const { createPrivateReviewer, prepareDealReview, createDealReviewer, createIsolatedReviewer, createSingleUseReviewer } =
    require("./private-reviewer");
  const qa = memory();
  const state = { writes: [], reads: [], holds: [], intent: null, gets: 0 };
  const count = name => {
    if (state.meter) state.meter[name] = (state.meter[name] || 0) + 1;
  };
  const reviewerPrincipalHash = "b".repeat(64), projectHash = createHash("sha256").update("505").digest("hex");
  const f = fixture(t, undefined, ({ deps, existing, adapter, rows }) => {
    const { config, pins, now } = deps;
    const live = state.live = structuredClone(existing);
    const records = { Contacts: live.contact, Accounts: live.account, Deals: live.deal };
    state.closure = { environment: "development", sourceRevision: config.sourceRevision,
      issueRequestKey: pins.issueRequestKey, windowEnd: config.oneDealProbe.end, projectHash, sessionRowId: "1",
      oldReceiverDenied: true, issueDenied: true, prefillDenied: true, submitDenied: true,
      inFlight: 0, crmWritesDisabled: true };
    const crmTransport = {
      readAuthorizationProvider: async () => "Zoho-oauthtoken SyntheticReadToken123456789",
      writeAuthorizationProvider: async () => "Zoho-oauthtoken SyntheticWriteToken12345678",
      async fetchImpl(url, options) {
        const path = new URL(url).pathname.split("/");
        if (options.method === "GET") state.gets++;
        if (path[3] === "org") {
          const writer = options.headers.Authorization.includes("SyntheticWrite");
          if (writer) state.onWriteOrg?.();
          const role = writer ? "writer" : "reader";
          return Response.json({ org: [{ type: state.productionRole === role ? "production" : "sandbox",
            zgid: "200000000000001" }] });
        }
        if (options.method === "GET") {
          state.onRecordRead?.(path[3]);
          const record = structuredClone(records[path[3]]);
          assert.equal(record.id, path[4]);
          if (state.writes.length) {
            state.reads.push(path[3]);
            state.onReadback?.();
            if (state.failure === "read" && path[3] === "Contacts") throw new Error("private provider error");
            if (state.failure === "partial" && path[3] === "Accounts") delete record.Phone;
            if (state.failure === "protected" && path[3] === "Deals") record.Authorization_Signed_At = modified;
          }
          return Response.json({ data: [record] });
        }
        state.writes.push(JSON.parse(options.body));
        if (ledger) {
          state.request = { path: new URL(url).pathname, method: options.method,
            version: options.headers["If-Unmodified-Since"] };
          assert.equal(ledger.events.length, 1);
          if (isolated) {
            assert.equal(rows.Receipts[0].STATUS, "processing");
            assert.equal(rows.Sessions[0].STATUS, "submitting");
            assert.equal(live.deal.Setup_Form_Submission_ID, null);
          }
          if (state.failure === "stale") return Response.json({ code: "ALREADY_MODIFIED" }, { status: 412 });
          Object.assign(live.deal, state.writes[0].data[0]);
          live.deal.Modified_Time = new Date(now()).toISOString();
          if (state.failure === "same-second") live.deal.Modified_Time = "2026-08-14T12:00:00.999-05:00";
          if (state.failure === "predates approval") live.deal.Modified_Time = new Date(now() - 1000).toISOString();
          if (state.failure === "future") live.deal.Modified_Time = new Date(now() + 1000).toISOString();
          state.afterPut?.();
          if (state.failure === "abort") {
            if (!options.signal.aborted) {
              await new Promise(resolve => options.signal.addEventListener("abort", resolve, { once: true }));
            }
            state.putAborted = true;
            throw new Error("synthetic response timeout");
          }
          if (state.failure === "ambiguous") throw new Error("lost response after write");
          return Response.json({ data: [{ status: "success", code: "SUCCESS", details: { id: dealId } }] });
        }
        assert.equal(options.method, "POST");
        assert.equal(path[3], "__composite_requests");
        assert.equal(rows.Receipts[0].STATUS, "processing");
        assert.equal(rows.Sessions[0].STATUS, "submitting");
        assert.equal(rows.Prefills[0].STATUS, "submitted");
        const responses = state.writes[0].__composite_requests.map(request => {
          const { id, ...changes } = request.body.data[0];
          const target = records[request.uri.split("/")[3]];
          assert.equal(target.id, id);
          Object.assign(target, changes, { Modified_Time: "2026-08-14T12:05:01-05:00" });
          const body = { data: [{ status: "success", code: "SUCCESS", details: { id } }] };
          return { status: "success", code: "SUCCESS", details: { response: { body, status_code: 200 } } };
        });
        if (state.failure === "ambiguous") throw new Error("private provider error");
        return Response.json({ __composite_requests: responses });
      },
    };
    state.readTransport = { readAuthorizationProvider: crmTransport.readAuthorizationProvider,
      fetchImpl: crmTransport.fetchImpl };
    const options = {
      reviewerPrincipalHash, projectHash, crmTransport,
      readClosure: async () => {
        count("closure");
        return { ...state.closure, observedAt: now() };
      },
      readAuthenticatedIntent: async () => {
        count("intent");
        state.onDecisionRead?.();
        return { principalHash: state.subject, intent: state.intent };
      },
      readQuarantine: async query => {
        count("quarantine");
        assert.deepEqual(query, { sessionRowId: "1", limit: 2 });
        return state.holds;
      },
    };
    if (ledger) {
      state.isolation = { environment: "development", organizationHash: config.crmOrganizationHash,
        projectHash, dealId, journeyId: existing.deal.Intake_Submission_ID, issueRequestKey: pins.issueRequestKey,
        exclusiveWriter: "form2-deal-entry-v1", exclusiveThrough: config.oneDealProbe.end + 60_000,
        writerPrincipalHash: "2".repeat(64), heldUntilReconciled: true, updatableFields: ["Setup_Form_Submission_ID"],
        field: { type: "text", length: 100, unique: "case_insensitive", activeLayout: true },
        otherWriters: 0, activeAutomation: 0, pendingActions: 0, cadences: 0, outboundSubscriptions: 0,
        reviewDispatch: false, canonicalWritesDisabled: true, transportAttempts: 1, epoch: "f".repeat(64) };
      const backend = {
        journal: ledger, writerPrincipalHash: "2".repeat(64), receiptKey: "x".repeat(43),
        readIsolation: async () => {
          count("isolation");
          return { ...state.isolation, reviewDigest: state.intent.reviewDigest, observedAt: now() };
        },
      };
      if (isolated) {
        Object.assign(state.isolation, isolated.isolation);
        const signingBackend = {
          ...backend, publicKey: isolated.publicKey, signEvidence: async bytes => {
            assert.equal(rows.Receipts[0].STATUS, isolated.single ? "private_committed" : "succeeded");
            assert.ok(["Deals", "Contacts", "Accounts"].every(name => state.reads.includes(name)));
            assert.equal(ledger.events.length, 1);
            return isolated.sign(bytes);
          },
        };
        if (isolated.single) {
          if (isolated.single.httpBudget) config.outboundTimeoutMs = isolated.single.httpBudget;
          const { crmTransport: transport, ...review } = options;
          const singleUseBackend = singleUseFixtureBackend(deps, existing, rows, state, signingBackend, transport,
            isolated.single);
          state.operator = createSingleUseReviewer(deps, { ...review, canonicalAdapter: adapter, singleUseBackend });
        } else {
          state.operator = createIsolatedReviewer(deps, { ...options, isolatedAdapter: adapter,
            isolatedBackend: signingBackend });
        }
        return state.operator.preparation;
      }
      state.reviewer = ticket => createDealReviewer(ticket, { ...options, dealBackend: backend });
      return prepareDealReview(deps, options.readQuarantine);
    }
    state.operator = createPrivateReviewer(deps, { ...options, canonicalAdapter: adapter });
    return state.operator.preparation;
  }, isolated?.single);
  if (isolated?.single?.beforeIssue) return { ...f, state };
  await f.prepare();
  if (isolated?.single && !isolated.unsupportedHandling) {
    f.record.body.existingCustomerCallHandling = "Alert + Capture Callback";
    f.entry[aliases.existingCustomerCallHandling] = "Alert + Capture Callback";
    for (const [key, value] of Object.entries(isolated.single.submittedNames ?? {})) {
      f.record.body[key] = value;
      f.entry[aliases[key]] = value;
    }
  }
  if (isolated?.changeContact) {
    f.record.body.firstName = "Updated";
    f.entry[aliases.firstName] = "Updated";
  }
  const { config, pins, now } = f.deps;
  // Separate, synthetic quarantine. Give it a deliberately different row ID.
  const quarantine = createWorkflowStore(qa.adapter, { ...config,
    submissionTableName: "Receipts", prefillTableName: "Prefills" }, { now });
  const { submissionId: uniqueId, prefillId, configurationRevision, ...values } = f.record.body;
  const submissionId = config.form2FormVersion + ":" + uniqueId;
  const binding = { submissionId, prefillId, sessionRowId: "1", submissionFingerprint: fingerprintSubmission(
    { submissionId, prefillId, configurationRevision, values }, config.workflowKeyMaterial) };
  const { receipt } = await quarantine.claimSubmission(binding);
  const hold = await quarantine.markSubmissionReconciliationRequired(
    { rowId: receipt.rowId, leaseOwner: receipt.leaseOwner }, "awaiting_native_evidence");
  state.holds.push({ ...hold, rowId: "91" });
  const ticket = await f.stage.capture();
  if (ledger && !isolated) state.operator = state.reviewer(ticket);
  f.current.ms = config.oneDealProbe.end;
  const review = await state.operator.inspect();
  if (isolated?.single) state.disclosure = review.disclosure;
  assert.equal(review.authorized, false);
  assert.equal(review.commitEnabled, false);
  assert.equal(state.writes.length, 0);
  assert.equal(f.rows.Receipts.length, 0);
  assert.equal(f.rows.Sessions[0].STATUS, "verified");
  state.subject = reviewerPrincipalHash;
  state.intent = {
    action: isolated?.single ? singleUse.ACTION : isolated ? "commit-isolated-form2-v1" :
      ledger ? "record-form2-entry-only-v1" : "commit-reviewed-form2-v1",
    ...(isolated?.single && { residualApproval: { ...state.approval } }),
    reviewerPrincipalHash, projectHash, environment: "development",
    issueRequestKey: pins.issueRequestKey, journeyBindingDigest: pins.journeyBindingDigest,
    sourceRevision: config.sourceRevision, dealId, journeyId: f.existing.deal.Intake_Submission_ID,
    entryId: f.entry.id, uniqueId, sessionRowId: "1", reviewDigest: review.reviewDigest,
    issuedAt: now(), expiresAt: now() + 60_000,
  };
  return { ...f, state, binding, commit: state.operator.commit };
}

test("private reviewer commits once, preserves quarantine, and passes the bound Voice staging reader", async t => {
  const f = await privateFixture(t);
  const { writes, reads, live, holds } = f.state;
  const [first, second] = await Promise.allSettled([f.commit(), f.commit()]);
  assert.equal(first.status, "fulfilled");
  assert.deepEqual(first.value, { result: "submitted_verified", authorized: false });
  assert.equal(second.status, "rejected");
  await assert.rejects(f.commit, commitHeld);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].rollback_on_fail, true);
  assert.equal(writes[0].parallel_execution, false);
  assert.deepEqual(writes[0].__composite_requests.map(r => r.uri),
    ["/crm/v8/Contacts/" + contactId, "/crm/v8/Accounts/" + accountId, "/crm/v8/Deals/" + dealId]);
  for (const request of writes[0].__composite_requests) {
    assert.equal(request.headers["If-Unmodified-Since"], modified);
    assert.deepEqual(request.body.trigger, []);
  }
  assert.deepEqual(new Set(reads), new Set(["Contacts", "Accounts", "Deals"]));
  assert.equal(live.deal.Free_Test_Authorization_Status, "Not Sent");
  assert.equal(live.deal.Authorization_Signed_At, null);
  assert.equal(live.deal.Setup_Form_Submission_ID, "form2-v1:00012");
  assert.equal(holds[0].status, "reconciliation_required");
  const { reader, command } = stagingReader(f);
  const source = await reader.readStagingSource(command);
  assert.match(source.evidenceFingerprint, /^[a-f0-9]{64}$/);
  assert.equal(source.priorApproval, null);
  live.deal.Setup_Form_Submission_ID = "form2-v1:12";
  await assert.rejects(reader.readStagingSource(command), { code: "FORM2_EVIDENCE_INVALID" });
});

function stagingSettings(f) {
  const { deterministicIdempotencyKey } =
    require("../../revenue-desk-call-runtime/functions/revenue_desk_route_control/lib/journey-core-service");
  const { config } = f.deps;
  const journeyId = f.existing.deal.Intake_Submission_ID;
  const configurationVersionId = "form2cfgv1:1:" + config.sourceRevision;
  const command = { dealId, journeyId, configurationVersionId,
    idempotencyKey: deterministicIdempotencyKey("approve", dealId, journeyId, configurationVersionId) };
  return { command, config: { environment: "development", deploymentMode: "active",
    tables: { EVENT_RECEIPT_TABLE: "SyntheticControl" },
    crmOrganizationSha256: config.crmOrganizationHash, form2DestinationSha256: config.formIdentityHash,
    form2FormVersion: config.form2FormVersion, form2WorkflowHmacMaterial: config.workflowKeyMaterial,
    eventChainSecret: "v".repeat(32) } };
}

function canonicalReader(rows) {
  const { createForm2EvidenceStore } =
    require("../../revenue-desk-call-runtime/functions/revenue_desk_route_control/lib/form2-evidence-store");
  // Run Voice's actual lookups as well as its validator. Only the four
  // exact synthetic selects are available to the reader.
  const queries = new Map([
    ["SELECT * FROM Form2SubmissionsV3 WHERE ROWID = 1 LIMIT 2", rows.Receipts],
    ["SELECT * FROM Form2PrefillsV3 WHERE PREFILL_KEY = '" + rows.Prefills[0].PREFILL_KEY + "' LIMIT 2",
      rows.Prefills],
    ["SELECT * FROM Form2SessionsV3Runtime WHERE ROWID = 1 LIMIT 2", rows.Sessions],
    ["SELECT * FROM Form2VerificationProofsV3 WHERE SESSION_ROW_ID = '1' LIMIT 2", rows.Proofs],
  ]);
  return createForm2EvidenceStore({
    zcql: () => ({ executeZCQLQuery: async statement => queries.get(statement) }),
  }, { timeoutMs: 500 });
}

function stagingReader(f) {
  const { live } = f.state;
  const { createJourneyCoreControlService } =
    require("../../revenue-desk-call-runtime/functions/revenue_desk_route_control/lib/journey-core-service");
  const { config, command } = stagingSettings(f);
  const reader = createJourneyCoreControlService({
    config,
    store: { queryBounded: async () => [] }, crm: { getDeal: async () => live.deal },
    evidenceStore: canonicalReader(f.rows),
  });
  return { reader, command };
}

for (const [name, change] of Object.entries({
  "different Deal": f => f.state.intent.dealId = accountId,
  "different Journey": f => f.state.intent.journeyId += "2",
  "different entry": f => f.state.intent.entryId = "987655",
  "different native Unique ID": f => f.state.intent.uniqueId = "12",
  "different review digest": f => f.state.intent.reviewDigest = "f".repeat(64),
  "different authenticated principal": f => f.state.subject = "a".repeat(64),
  "missing intent": f => f.state.intent = null,
  "missing consumed proof": f => f.rows.Proofs.pop(),
  "no creation signature": f => delete f.audit.events[0].signatureRefDigest,
  "changed payload": f => f.entry[aliases.alertRecipientName] = "Changed",
  "different prefill": f => f.entry.SingleLine2 = issueRequestId,
  "different revision": f => f.entry.SingleLine3 = "c".repeat(40),
  "second receipt": f => f.state.holds.push(f.state.holds[0]),
  "changed preimage": f => f.state.live.deal.Modified_Time = "2026-08-14T12:01:00-05:00",
  "reopened ingress": f => f.state.closure.issueDenied = false,
  "expired authority": f => f.current.ms += 60_000,
})) {
  test("private reviewer rejects " + name + " before claim", async t => {
    const f = await privateFixture(t);
    change(f);
    await assert.rejects(f.commit, commitHeld);
    assert.equal(f.state.writes.length, 0);
    assert.equal(f.rows.Receipts.length, 0);
    assert.equal(f.rows.Sessions[0].STATUS, "verified");
    assert.equal(f.rows.Prefills[0].STATUS, "ready");
  });
}

test("private reviewer cannot reclaim a prior canonical submission", async t => {
  const f = await privateFixture(t);
  const { receipt } = await f.deps.workflowStore.claimSubmission(f.binding);
  await f.deps.workflowStore.markSubmissionFailed({ rowId: receipt.rowId, leaseOwner: receipt.leaseOwner },
    "retryable_precommit");
  const before = structuredClone(f.rows);
  await assert.rejects(f.commit, commitHeld);
  assert.deepEqual(f.rows, before);
  assert.equal(f.state.writes.length, 0);
});

test("private reviewer loses authority while the write organization resolves", async t => {
  const f = await privateFixture(t);
  f.state.onWriteOrg = () => { f.state.subject = null; };
  await assert.rejects(f.commit, commitHeld);
  assert.equal(f.state.writes.length, 0);
  assert.equal(f.rows.Receipts[0].STATUS, "reconciliation_required");
});

test("private reviewer stops on a competing canonical claim after the empty read", async t => {
  const f = await privateFixture(t);
  const insert = f.adapter.insertRow;
  f.adapter.insertRow = async (table, row) => {
    assert.equal(table, "Receipts");
    await insert(table, { ...row, LEASE_OWNER: issueRequestId });
    throw new Error("duplicate");
  };
  await assert.rejects(f.commit, commitHeld);
  assert.equal(f.state.writes.length, 0);
  assert.equal(f.rows.Receipts[0].STATUS, "processing");
  assert.equal(f.rows.Receipts[0].LEASE_OWNER, issueRequestId);
  assert.equal(f.rows.Prefills[0].STATUS, "ready");
});

test("private reviewer leaves a possibly successful final receipt untouched on lost readback", async t => {
  const f = await privateFixture(t);
  const update = f.adapter.updateRow;
  const transitions = [];
  f.adapter.updateRow = async (table, patch, expected) => {
    await update(table, patch, expected);
    if (table === "Receipts") {
      transitions.push(patch.STATUS);
      f.adapter.findRowsByRowId = async () => { throw new Error("private read error"); };
      throw new Error("private write error");
    }
  };
  await assert.rejects(f.commit, commitHeld);
  await assert.rejects(f.commit, commitHeld);
  assert.deepEqual(transitions, ["succeeded"]);
  assert.equal(f.state.writes.length, 1);
  assert.equal(f.rows.Receipts[0].STATUS, "succeeded");
  assert.equal(f.rows.Sessions[0].STATUS, "submitted");
});

for (const failure of ["ambiguous", "read", "partial", "protected"]) {
  test("private reviewer holds " + failure + " CRM result without replay", async t => {
    const f = await privateFixture(t);
    f.state.failure = failure;
    await assert.rejects(f.commit, commitHeld);
    await assert.rejects(f.commit, commitHeld);
    assert.equal(f.state.writes.length, 1);
    assert.equal(f.rows.Receipts[0].STATUS, "reconciliation_required");
    assert.equal(f.rows.Receipts[0].SUCCEEDED_AT, "");
    assert.equal(f.rows.Sessions[0].STATUS, "submitting");
    assert.equal(f.rows.Prefills[0].STATUS, "submitted");
  });
}

// Simulate one durable, atomic backend shared by independent operator instances.
// Its history survives the loss of either process. No real project or disk IO.
function fakeJournal() {
  const reservations = new Set();
  return {
    events: [],
    async read(key) { return reservations.has(key) ? structuredClone(this.events) : []; },
    async reserveOnce(keys, event) {
      if (keys.some(key => reservations.has(key))) return false;
      keys.forEach(key => reservations.add(key));
      this.events.push(structuredClone(event));
      this.afterReserve?.();
      return true;
    },
    async appendOnce(key, previous, receipt) {
      if (!reservations.has(key) || this.events.length !== 1) return false;
      assert.deepEqual(previous, this.events[0]);
      this.events.push(structuredClone(receipt));
      this.afterReceipt?.();
      return true;
    },
  };
}

const markerHeld = /^Error: Deal receipt held\. Reconcile without replay\.$/;
test("Deal receipt preparation rejects canonical stores and probe tables", t => {
  const { prepareDealReview } = require("./private-reviewer");
  const f = fixture(t);
  for (const name of ["Form2SessionsV3Runtime", "Form2SessionsV3", "Form2PrefillsV3",
    "Form2SubmissionsV3", "Form2VerificationProofsV3", "ZZZ_Quarantined_Form2SessionsV3_TypeProbe"]) {
    const config = { ...f.deps.config, sessionTableName: name };
    assert.throws(() => prepareDealReview({ ...f.deps, config }, async () => []), /Reviewer evidence unavailable/);
  }
  assert.equal(f.rows.Sessions.length, 0);
});

test("Deal receipt sends one conditional marker only and never produces Voice authority", async t => {
  const journal = fakeJournal();
  const f = await privateFixture(t, journal);
  const before = structuredClone(f.rows);
  const { state } = f;
  assert.deepEqual(Object.keys(state.operator), ["inspect", "record"]);
  const result = await state.operator.record();
  assert.deepEqual(result, { result: "entry_recorded_for_review", authorized: false, voiceReady: false });
  await assert.rejects(state.operator.record, markerHeld);
  assert.deepEqual(state.request, { method: "PUT", path: "/crm/v8/Deals/" + dealId, version: modified });
  assert.deepEqual(state.writes, [{ data: [{ id: dealId, Setup_Form_Submission_ID: "form2-v1:00012" }],
    trigger: [], skip_feature_execution: [{ name: "cadences" }] }]);
  assert.ok(state.reads.filter(module => module === "Deals").length >= 2);
  assert.equal(state.gets, 36);
  assert.equal(f.reads(), 6);
  assert.equal(state.live.deal.Configuration_Version, null);
  assert.equal(state.live.deal.Setup_Access_Status, "Not Issued");
  assert.equal(state.live.deal.Free_Test_Authorization_Status, "Not Sent");
  assert.deepEqual(before, f.rows);
  assert.equal(journal.events.length, 2);
  for (const forbidden of [dealId, f.entry.id, "attachment.png", "example.invalid", state.intent.journeyId]) {
    assert.ok(!JSON.stringify(journal.events).includes(forbidden));
  }
});

for (const [label, reject] of Object.entries({
  "no creation reference": f => delete f.audit.events[0].signatureRefDigest,
  "different provider entry": f => f.audit.events[0].id += "0",
  "different Unique ID": f => f.state.intent.uniqueId = "12",
  "different Journey": f => f.state.intent.journeyId += "2",
  "different Deal": f => f.state.intent.dealId = accountId,
  "V3 commit intent": f => f.state.intent.action = "commit-reviewed-form2-v1",
  "editable status only": f => f.state.live.deal.Setup_Access_Status = "Submitted",
  "no exclusive writer": f => delete f.state.isolation.epoch,
  "reviewer as writer": f => f.state.isolation.writerPrincipalHash = f.state.subject,
  "unbounded writer": f => f.state.isolation.updatableFields.push("Test_Status"),
  "field permission drift": f => f.state.isolation.field.unique = "not_unique",
  "active workflow": f => f.state.isolation.activeAutomation++,
  "active Cadence": f => f.state.isolation.cadences++,
  "unknown outbound subscriptions": f => delete f.state.isolation.outboundSubscriptions,
  "canonical writer still enabled": f => f.state.isolation.canonicalWritesDisabled = false,
})) {
  test("Deal receipt refuses " + label, async t => {
    const journal = fakeJournal();
    const f = await privateFixture(t, journal);
    reject(f);
    await assert.rejects(f.state.operator.record, markerHeld);
    assert.equal(f.state.writes.length, 0);
    assert.equal(journal.events.length, 0);
  });
}

test("Deal receipt competing processes share one immutable dispatch reservation", async t => {
  const journal = fakeJournal();
  const f = await privateFixture(t, journal);
  const other = await privateFixture(t, journal);
  const results = await Promise.allSettled([f.state.operator.record(), other.state.operator.record()]);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  assert.equal(f.state.writes.length + other.state.writes.length, 1);
  assert.equal(journal.events.length, 2);
});

test("Deal receipt cannot become a Voice approval through editable CRM fields", async t => {
  const f = await privateFixture(t, fakeJournal());
  await f.state.operator.record();
  const { reader, command } = stagingReader(f);
  // Even a syntactically valid pointer cannot supply the missing V3 receipt.
  Object.assign(f.state.live.deal, { Setup_Access_Status: "Submitted",
    Configuration_Version: command.configurationVersionId, Authorized_Representative_Confirmed: true,
    Test_Scope_Accepted: true, Authorization_Signed_At: modified });
  await assert.rejects(reader.readStagingSource(command), { code: "FORM2_EVIDENCE_INVALID" });
});

test("Deal receipt lost final append response cannot dispatch again", async t => {
  const journal = fakeJournal();
  const f = await privateFixture(t, journal);
  journal.afterReceipt = () => { throw new Error("lost receipt response"); };
  await assert.rejects(f.state.operator.record, markerHeld);
  const other = await privateFixture(t, journal);
  await assert.rejects(other.state.operator.record, markerHeld);
  assert.equal(journal.events.length, 2);
  assert.equal(f.state.writes.length + other.state.writes.length, 1);
});

for (const failure of ["stale", "ambiguous", "same-second", "protected", "partial", "read"]) {
  test("Deal receipt holds " + failure + " after dispatch, even after restart", async t => {
    const journal = fakeJournal();
    const f = await privateFixture(t, journal);
    f.state.failure = failure;
    await assert.rejects(f.state.operator.record, markerHeld);
    assert.equal(f.state.writes.length, 1);
    assert.ok(f.state.reads.includes("Deals"));
    assert.equal(journal.events.length, 1);
    const restarted = await privateFixture(t, journal);
    await assert.rejects(restarted.state.operator.record, markerHeld);
    assert.equal(restarted.state.writes.length, 0);
  });
}

for (const failure of ["lost claim", "same timestamp edit", "writer changed"]) {
  test("Deal receipt stops before dispatch on " + failure, async t => {
    const journal = fakeJournal();
    const f = await privateFixture(t, journal);
    journal.afterReserve = () => {
      if (failure === "lost claim") throw new Error("unavailable");
      if (failure === "same timestamp edit") f.state.live.deal.Test_Call_Limit = 99;
      if (failure === "writer changed") f.state.isolation.epoch = "1".repeat(64);
    };
    await assert.rejects(f.state.operator.record, markerHeld);
    assert.equal(journal.events.length, 1);
    assert.equal(f.state.writes.length, 0);
    const restarted = await privateFixture(t, journal);
    await assert.rejects(restarted.state.operator.record, markerHeld);
    assert.equal(restarted.state.writes.length, 0);
  });
}

test("Deal receipt refuses a changed durable seal even with an exact CRM marker", async t => {
  const journal = fakeJournal();
  const f = await privateFixture(t, journal);
  journal.afterReceipt = () => { journal.events[1].seal = "0".repeat(64); };
  await assert.rejects(f.state.operator.record, markerHeld);
  assert.equal(f.state.writes.length, 1);
  assert.equal(f.state.live.deal.Setup_Form_Submission_ID, "form2-v1:00012");
});

test("Deal receipt independent reader rejects an editable marker, a wrong decision, or a corrupted MAC", async t => {
  const { readDealReceipt } = require("./deal-entry-receipt");
  const journal = fakeJournal();
  const f = await privateFixture(t, journal);
  const { state } = f;
  const reread = () => readDealReceipt({
    config: f.deps.config, receiptKey: "x".repeat(43), readHistory: key => journal.read(key),
    readDecision: async () => ({ principalHash: state.subject, intent: state.intent }),
    readContext: async () => structuredClone(state.live),
  });
  const held = /Deal receipt unavailable/;
  state.live.deal.Setup_Form_Submission_ID = "form2-v1:00012";
  await assert.rejects(reread, held);
  state.live.deal.Setup_Form_Submission_ID = null;
  await state.operator.record();
  assert.equal((await reread()).authorized, false);
  state.live.deal.Setup_Access_Status = "Submitted";
  await assert.rejects(reread, held);
  state.live.deal.Setup_Access_Status = "Not Issued";
  const saved = state.intent.reviewDigest;
  state.intent.reviewDigest = "1".repeat(64);
  await assert.rejects(reread, held);
  state.intent.reviewDigest = saved;
  journal.events[1].seal = "0".repeat(64);
  await assert.rejects(reread, held);
  assert.equal(state.writes.length, 1);
});

function writerSnapshot() {
  return {
    execution: "connection", module: "Deals",
    profile: { id: "writer", administrator: false, editDeals: true, editAllDeals: false },
    fields: SETUP_FIELDS.map(api_name => ({
      api_name, operation_type: { api_update: true }, field_read_only: false,
      profiles: [{ id: "other", permission_type: "read_only" }, { id: "writer", permission_type: "read_write" }],
    })),
  };
}

test("writer permissions cannot authorize a Deal even with an exact field match", () => {
  const snapshot = writerSnapshot();
  assert.equal(SETUP_FIELDS.length, 23);
  assert.deepEqual(screenDealWriter(snapshot),
    { authorized: false, reason: "field_match_only", missing: [], outsideCount: 0 });
  assert.equal(screenDealWriter({ ...snapshot, execution: "direct-function" }).reason, "ambient_admin");
  for (const flags of [{ administrator: true }, { editAllDeals: true }, { editDeals: false }, { administrator: null }]) {
    assert.equal(screenDealWriter({ ...snapshot, profile: { ...snapshot.profile, ...flags } }).reason, "profile_ineligible");
  }
});

test("writer permissions distinguish the authorizer's field limits from reader and customization flags", () => {
  const snapshot = writerSnapshot();
  const [a, b, c, d, e] = snapshot.fields;
  a.profiles[1].permission_type = "read_only";
  a.allowed_permissions_to_update = { read_write: true };
  a.read_only = false;
  b.profiles[1].permission_type = "hidden";
  c.operation_type.api_update = false;
  d.field_read_only = true;
  snapshot.fields.push({ ...e, api_name: "OutsideSetup", read_only: true });
  assert.deepEqual(screenDealWriter(snapshot), {
    authorized: false, reason: "field_mismatch", missing: SETUP_FIELDS.slice(0, 4), outsideCount: 1,
  });
  snapshot.fields.pop();
  assert.equal(screenDealWriter(snapshot).reason, "field_mismatch");
  const extra = writerSnapshot();
  extra.fields.push({ ...e, api_name: "OutsideSetup" });
  assert.equal(screenDealWriter(extra).reason, "field_mismatch");
});

test("writer permissions reject ambiguous, incomplete or unrelated field metadata", () => {
  for (const change of [
    s => s.module = "Accounts", s => s.fields.push(s.fields[0]), s => s.fields[0].profiles.pop(),
    s => s.fields[0].profiles.push(s.fields[0].profiles[1]), s => delete s.fields[0].operation_type,
    s => s.fields[0].profiles[1].permission_type = "unknown",
  ]) {
    const snapshot = writerSnapshot();
    change(snapshot);
    assert.deepEqual(screenDealWriter(snapshot), { authorized: false, reason: "unknown_metadata" });
  }
  const missing = writerSnapshot();
  const removed = missing.fields.pop();
  assert.deepEqual(screenDealWriter(missing).missing, [removed.api_name]);
});

// An ephemeral fixture key never leaves this test process. Voice receives
// only its public half. No external signing, profile, database or routing.
async function isolatedFixture(t, journal = fakeJournal(), changeContact = false, single = false) {
  const { generateKeyPairSync, sign } = require("node:crypto");
  const { readPrivateStaging } = require("./private-voice-evidence");
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const updatableFields = [...SETUP_FIELDS];
  const isolated = {
    publicKey, changeContact, signatures: 0, single, unsupportedHandling: single?.unsupportedHandling,
    sign(bytes) {
      isolated.signatures++;
      return sign(null, bytes, privateKey).toString("hex");
    },
    isolation: {
      authority: "form2-isolated-staging-v1", exclusiveWriter: "form2-isolated-setup-v1", updatableFields,
      configurationVersionId: "form2cfgv1:1:" + "a".repeat(40),
      verifierKeyHash: createHash("sha256").update(publicKey.export({ format: "der", type: "spki" })).digest("hex"),
      verifierReady: true, canonicalReadsDisabled: true, canonicalWritesDisabled: true, canonicalReferenceAbsent: true,
      privateStoresOnly: true, relatedRecordsFrozen: true,
      noBillingOrPriorApproval: true,
    },
  };
  const f = await privateFixture(t, journal, isolated);
  if (single.beforeIssue) return { ...f, journal };
  const { state, deps } = f;
  const { config, command } = stagingSettings(f);
  const authority = { ...isolated.isolation, environment: "development", active: true, epoch: "f".repeat(64),
    writerPrincipalHash: "2".repeat(64), projectHash: createHash("sha256").update("505").digest("hex"),
    reviewDigest: state.intent.reviewDigest,
    closedAt: deps.config.oneDealProbe.end };
  const options = {
    config, command, publicKey, writerPrincipalHash: authority.writerPrincipalHash, now: deps.now,
    readHistory: key => journal.read(key),
    readDecision: async () => ({ principalHash: state.subject, intent: structuredClone(state.intent) }),
    readAuthority: async () => ({ ...authority, observedAt: deps.now() }),
    readContext: async () => structuredClone(state.live),
    crm: { async getDeal(id) {
      assert.equal(id, dealId);
      state.voiceGets = (state.voiceGets || 0) + 1;
      return { ...structuredClone(state.live.deal), Billing_Subscription_ID: null, Reason_For_Loss__s: null };
    } },
    store: { async queryBounded(...args) {
      assert.deepEqual(args, ["SyntheticControl", "CONFIGURATION_VERSION_ID", command.configurationVersionId,
        "RECEIVED_AT", 100, { RECEIPT_KIND: "journey_core_control" }]);
      return [];
    } },
  };
  return { ...f, journal, isolated, options, authority, readSource: () => readPrivateStaging(options) };
}

const unavailable = /^Error: Private staging evidence unavailable$/;

function singleUseFixtureBackend({ config, pins, now }, existing, rows, state, signing, transport,
  { grantMode, configureJournal }) {
  // The independent inventory deliberately includes broader access outside
  // the code boundary. A bare statement that 23 writes are allowed is invalid.
  const hash = value => createHash("sha256").update(value).digest("hex");
  const binding = principalHash => ({ principalHash, organizationHash: config.crmOrganizationHash,
    connectionHash: hash("connection/" + principalHash), versionHash: hash("version/" + principalHash) });
  const writer = binding(signing.writerPrincipalHash), reader = binding(hash("read-only"));
  const reach = (name, targetId, fields) => ({ inventoryDigest: hash("membership/" + name),
    recordCount: 4, fields: [...fields].sort(), allWritableFields: [...fields].sort(), targetId, targetIncluded: true });
  state.grant = { binding: writer, scopes: ["ZohoCRM.composite_requests.CUSTOM", "ZohoCRM.modules.accounts.UPDATE",
    "ZohoCRM.modules.contacts.UPDATE", "ZohoCRM.modules.deals.UPDATE", "ZohoCRM.org.READ"],
    effective: { Accounts: reach("Accounts", accountId, ["Phone"]), Contacts: reach("Contacts", contactId, ["Title"]),
      Deals: reach("Deals", dealId, [...SETUP_FIELDS, "Stage", "Pipeline"]) },
    complete: true, administrative: false, shared: false, otherPrivileges: [] };
  if (grantMode === "minimum") {
    state.grant.scopes = ["ZohoCRM.modules.deals.UPDATE", "ZohoCRM.org.READ"];
    const { Accounts, Contacts, Deals } = state.grant.effective;
    for (const reach of [Accounts, Contacts]) {
      Object.assign(reach, { recordCount: 0, targetIncluded: false, fields: [], allWritableFields: [] });
    }
    Object.assign(Deals, { recordCount: 1, fields: [...SETUP_FIELDS], allWritableFields: [...SETUP_FIELDS] });
  }
  const { start, end } = config.oneDealProbe;
  const { assistedForm1Digest } = require("./private-voice-evidence");
  const pinned = { action: singleUse.ACTION, environment: "development", projectHash: state.closure.projectHash,
    organizationHash: config.crmOrganizationHash, sourceRevision: config.sourceRevision, artifactHash: hash("artifact"),
    leadId: "1000000001", contactId, accountId, dealId, journeyId: existing.deal.Intake_Submission_ID,
    convertedAt: new Date(modified).toISOString(),
    issueRequestKey: pins.issueRequestKey,
    journeyBindingDigest: pins.journeyBindingDigest, preimageDigest: pins.preimageDigest,
    formIdentityHash: config.formIdentityHash, formVersion: config.form2FormVersion, reviewerPrincipalHash: "b".repeat(64),
    reader, writer, auditorPrincipalHash: hash("grant audit"),
    grantMode, grantDigest: singleUse.grantDigest(state.grant, config.workflowKeyMaterial),
    storageDigest: hash("four canonical identities"), verifierKeyHash: state.isolation.verifierKeyHash,
    epoch: state.isolation.epoch, start, end, expiresAt: end + 60_000 };
  pinned.form1ReceiptDigest = assistedForm1Digest(assistedForm1Row(pinned), config.workflowKeyMaterial);
  const managed = label => ({ principalHash: hash(label), connectionHash: hash(label + " connector"),
    versionHash: hash(label + " version") });
  state.journalStorage = { claimTableHash: hash("reserve"), commitTableHash: hash("commit"),
    reader: managed("journal read"), inserter: managed("journal insert") };
  configureJournal?.(pinned, state);
  state.auditor = pinned.auditorPrincipalHash;
  const independent = state.independent = {
    pinned: structuredClone(pinned),
    readAuthority: async () => ({ ...state.authority, observedAt: now() }),
    readGrant: async () => ({ grant: structuredClone(state.grant), reader: state.readerBinding,
      readerReadOnly: true, readerAdministrative: false, readerShared: false,
      principalHash: state.auditor, observedAt: now() }),
    readCanonical: id => canonicalReader(rows).readBundle(id),
  };
  const { approval } = singleUse.createPolicy({ ...independent, now, material: config.workflowKeyMaterial });
  state.approval = approval;
  state.authority = { authorityDigest: approval.authorityDigest, epoch: pinned.epoch, kind: singleUse.KIND,
    artifactHash: pinned.artifactHash, storageDigest: pinned.storageDigest,
    expiresAt: pinned.expiresAt, active: true, revoked: false, routeInactive: true,
    legacyWriterDenied: true, unsignedV3ConsumptionDenied: true, manualTransitionPending: true };
  for (const name of ["canonicalReferenceAbsent", "canonicalReadsDisabled", "canonicalWritesDisabled",
    "privateStoresOnly", "updatableFields"]) delete state.isolation[name];
  Object.assign(state.isolation, { authority: singleUse.KIND, exclusiveWriter: singleUse.WRITER,
    enforcedFields: [...SETUP_FIELDS], grantDigest: pinned.grantDigest, authorityDigest: approval.authorityDigest,
    storageDigest: pinned.storageDigest, canonicalReviewerOnly: true, privateRuntimeOnly: true,
    noAlternateConsumer: true, callbackDeliveryDenied: true });
  state.writerBinding = structuredClone(writer);
  state.readerBinding = structuredClone(reader);
  const { form1, conversion, ...readers } = assistedReaders(pinned, now);
  Object.assign(state, { form1, conversion });
  return { ...signing, ...independent, ...readers, journalStorage: state.journalStorage, fetchImpl: transport.fetchImpl,
    resolveReader: async () => ({ binding: state.readerBinding, authorization: await transport.readAuthorizationProvider() }),
    resolveWriter: async () => ({ binding: state.writerBinding, authorization: await transport.writeAuthorizationProvider() }),
  };
}

async function singleFixture(t, { journal = fakeJournal(), changeContact, unsupportedHandling,
  grantMode = "residual", httpBudget, submittedNames } = {}) {
  const f = await isolatedFixture(t, journal, changeContact, {
    unsupportedHandling, grantMode, httpBudget, submittedNames,
  });
  const { readSingleUseStaging } = require("./private-voice-evidence");
  const { state, options, current, commit } = f;
  const { pinned, readCanonical } = state.independent;
  const archive = structuredClone(state.grant);
  delete options.readAuthority;
  delete options.readContext;
  Object.assign(options, { pinned: structuredClone(pinned), readCanonical,
    readStagingAuthority: async challenge => ({ ...state.staging, challenge, observedAt: current.ms }),
    readCurrentContext: async challenge => ({ reader: state.readerBinding, observedAt: current.ms,
      challenge, context: structuredClone(state.live) }),
  });
  // Independently model the read-only audit after write capability removal.
  // No later read consults an active writer, its resolver or its live grant.
  f.commit = async (...args) => {
    try { return await commit(...args); }
    finally {
      const receipt = journal.events[1];
      if (receipt && !state.staging) {
        state.authority.active = false;
        state.staging = { kind: singleUse.STAGING, principalHash: pinned.auditorPrincipalHash, reader: pinned.reader,
          authorityDigest: state.approval.authorityDigest, epoch: pinned.epoch, storageDigest: pinned.storageDigest,
          sealDigest: createHash("sha256").update(Buffer.from(receipt.signature, "hex")).digest("hex"),
          issuedAt: current.ms, expiresAt: current.ms + 60_000, committedAt: current.ms, closedAt: current.ms,
          active: true, revoked: false, readOnly: true, writerDisabled: true, routeInactive: true,
          unsignedV3ConsumptionDenied: true, manualTransitionPending: true, archivedGrant: archive };
      }
    }
  };
  f.readSource = () => readSingleUseStaging(f.options);
  return f;
}

async function assertOrdinaryVoiceHeld(f) {
  const { deterministicIdempotencyKey } =
    require("../../revenue-desk-call-runtime/functions/revenue_desk_route_control/lib/journey-core-service");
  const { reader, command } = stagingReader(f);
  const { dealId, journeyId, configurationVersionId } = command;
  const invalid = { code: "FORM2_EVIDENCE_INVALID" };
  await assert.rejects(reader.readStagingSource(command), invalid);
  await assert.rejects(reader.approve(command), invalid);
  await assert.rejects(reader.activate({ ...command,
    idempotencyKey: deterministicIdempotencyKey("activate", dealId, journeyId, configurationVersionId) }), invalid);
}

test("single-use binds one disclosed 23-field PUT to signed authorization and fresh Voice V3 staging", async t => {
  const f = await singleFixture(t, { journal: diskJournal(t) });
  const { journal, state, isolated, rows } = f;
  assert.equal(state.disclosure.mode, "residual");
  assert.equal(state.intent.residualApproval.acceptBroaderGrant, true);
  assert.ok(state.disclosure.scopes.includes("ZohoCRM.composite_requests.CUSTOM"));
  assert.ok(state.disclosure.effective.Deals.allWritableFields.includes("Stage"));
  assert.equal(state.disclosure.effective.Accounts.recordCount, 4);
  assert.ok(!Object.hasOwn(state.disclosure.effective.Deals, "targetId"));
  await assert.rejects(f.readSource, unavailable);
  const result = await f.commit();
  assert.equal(result.authorized, false);
  assert.equal(result.voiceReady, false);
  assert.equal(state.writes.length, 1);
  assert.deepEqual(state.request, { method: "PUT", path: "/crm/v8/Deals/" + dealId, version: modified });
  const [{ data: [{ id, ...patch }] }] = state.writes;
  assert.deepEqual(state.writes[0], { data: [{ id: dealId, ...patch }], trigger: [],
    skip_feature_execution: [{ name: "cadences" }] });
  assert.equal(id, dealId);
  assert.deepEqual(Object.keys(patch).sort(), SETUP_FIELDS);
  assert.equal(patch.Setup_Form_Submission_ID, "form2-v1:00012");
  assert.equal(patch.Configuration_Version, f.options.command.configurationVersionId);
  assert.equal(state.live.deal.Stage, "Setup and Authorization");
  assert.equal(state.live.deal.Test_Status, "Not Started");
  assert.equal(state.live.deal.Free_Test_Authorization_Status, "Not Sent");
  assert.equal(state.live.deal.Authorization_Signed_At, null);
  assert.deepEqual(state.live.account, f.existing.account);
  assert.deepEqual(state.live.contact, f.existing.contact);
  assert.equal(rows.Receipts[0].STATUS, "private_committed");
  assert.equal(rows.Receipts[0].LAST_OUTCOME, "signed_receipt_required");
  await assertOrdinaryVoiceHeld(f);
  assert.equal(rows.Proofs[0].STATUS, "consumed");
  assert.equal(isolated.signatures, 1);
  assert.equal(journal.events.length, 2);
  assert.equal(journal.events[1].body.kind, singleUse.KIND);
  assert.equal(journal.events[1].body.expiresAt, state.intent.issuedAt + 30_000);
  const verified = await f.readSource();
  assert.equal(verified.signedAuthorizationVerified, true);
  assert.equal(verified.authorized, false);
  assert.equal(verified.voiceReady, false);
  assert.equal(verified.result, "signed_form2_verified_for_inactive_staging");
  assert.match(verified.evidenceFingerprint, /^[a-f0-9]{64}$/);
  assert.equal(state.voiceGets, 1);
  await assert.rejects(f.commit, commitHeld);
  await assert.rejects(() => require("./private-voice-evidence").readPrivateStaging(f.options), unavailable);
  assert.equal(state.writes.length, 1);
  for (const forbidden of ["OTP_DIGEST", "PROVIDER_RESULT_REFERENCE", "ACCESS_TOKEN_HASH", "PREFILL_HANDLE_HASH",
    "attachment.png", "example.invalid", "SyntheticWrite", "ZohoCRM."]) {
    assert.ok(!JSON.stringify(journal.events).includes(forbidden));
  }
});

const issueHeld = /^Error: Single-use preparation held\. Reconcile before proceeding\.$/;
function preIssueFixture(t, beforePin, configureJournal) {
  return isolatedFixture(t, fakeJournal(), false, { beforeIssue: true, grantMode: "minimum", beforePin, configureJournal });
}

test("single-use journal accepts six distinct principals and four distinct Connections before Issue", async t => {
  const f = await preIssueFixture(t);
  const { independent: { pinned }, journalStorage } = f.state;
  const connections = [pinned.reader, pinned.writer, journalStorage.reader, journalStorage.inserter];
  assert.equal(new Set([...connections.map(row => row.principalHash), pinned.auditorPrincipalHash,
    pinned.reviewerPrincipalHash]).size, 6);
  assert.equal(new Set(connections.map(row => row.connectionHash)).size, 4);
  assert.equal(await f.issue(), "staged");
  assert.equal(f.rows.Sessions.length, 1);
  assert.equal(f.rows.Prefills.length + f.rows.Proofs.length + f.rows.Receipts.length +
    f.journal.events.length + f.state.writes.length, 0);
});

for (const [reason, change] of Object.entries({
  "auditor also acting as the CRM reader": p => { p.auditorPrincipalHash = p.reader.principalHash; },
  "storage reader acting as auditor": (p, s) => { s.journalStorage.reader.principalHash = p.auditorPrincipalHash; },
  "inserter acting as reviewer": (p, s) => { s.journalStorage.inserter.principalHash = p.reviewerPrincipalHash; },
  "shared journal principal": (_, { journalStorage: s }) => { s.inserter.principalHash = s.reader.principalHash; },
  "reused CRM Connection": (p, s) => { s.journalStorage.reader.connectionHash = p.writer.connectionHash; },
  "reused journal Connection": (_, { journalStorage: s }) => { s.inserter.connectionHash = s.reader.connectionHash; },
  "reused physical table": (_, { journalStorage: s }) => { s.commitTableHash = s.claimTableHash; },
  "missing inserter version": (_, s) => { delete s.journalStorage.inserter.versionHash; },
  "missing journal manifest": (_, s) => { delete s.journalStorage; },
})) {
  test("single-use journal holds before Issue on " + reason, async t => {
    const f = await preIssueFixture(t, undefined, change);
    await assert.rejects(f.issue, issueHeld);
    assert.deepEqual(f.rows, { Sessions: [], Prefills: [], Receipts: [], Proofs: [] });
    assert.equal(f.state.form1.reads + f.state.gets + f.state.writes.length + f.journal.events.length + f.reads(), 0);
  });
}

test("single-use rejects incompatible native conversion pins before Issue", async t => {
  const f = await preIssueFixture(t);
  const { independent } = f.state;
  const bind = changes => singleUse.createPolicy({ ...independent, now: f.deps.now,
    material: f.deps.config.workflowKeyMaterial, pinned: { ...independent.pinned, ...changes } });
  const invalid = /^Error: Single-use authorization unavailable$/;
  for (const field of ["leadId", "accountId", "contactId", "dealId"]) {
    for (const value of ["100000001", "0".repeat(10), "1".repeat(31), 1000000001]) {
      assert.throws(() => bind({ [field]: value }), invalid);
    }
  }
  assert.throws(() => bind({ leadId: dealId }), invalid);
  for (const convertedAt of [undefined, modified, "invalid", START]) assert.throws(() => bind({ convertedAt }), invalid);
  assert.notEqual(bind({ convertedAt: new Date(START).toISOString() }).approval.authorityDigest,
    bind({}).approval.authorityDigest);
  assert.throws(() => bind({ form1ReceiptDigest: "unknown" }), invalid);
  const { form1ReceiptDigest, ...legacy } = independent.pinned;
  assert.throws(() => singleUse.createPolicy({ ...independent, now: f.deps.now,
    material: f.deps.config.workflowKeyMaterial, pinned: legacy }), invalid);
  assert.notEqual(bind({ form1ReceiptDigest: "f".repeat(64) }).approval.authorityDigest,
    bind({ form1ReceiptDigest }).approval.authorityDigest);
  for (const journeyId of ["", ".invalid", "has space", "A".repeat(101)]) {
    assert.throws(() => bind({ journeyId }), invalid);
  }
  assert.doesNotThrow(() => bind({ leadId: "1".repeat(30), journeyId: "A._:-" + "x".repeat(95) }));
  assert.deepEqual(f.rows, { Sessions: [], Prefills: [], Receipts: [], Proofs: [] });
  assert.equal(f.state.gets + f.state.writes.length + f.journal.events.length + f.reads(), 0);
});

test("single-use authenticates Issue before reading either sandbox Connection", async t => {
  const f = await preIssueFixture(t);
  await assert.rejects(f.stage.issue(post("/issue", { dealId, issueRequestId },
    f.deps.config.submissionHeaderSecret), f.existing), issueHeld);
  assert.equal(f.state.form1.reads, 0);
  assert.equal(f.state.gets + f.state.writes.length + f.rows.Sessions.length, 0);
});

test("single-use verifies both Connections and every live record before spending Issue", async t => {
  const f = await preIssueFixture(t);
  const reads = [];
  f.state.onRecordRead = module => {
    assert.equal(f.rows.Sessions.length, 0);
    reads.push(module);
  };
  assert.equal(await f.issue(), "staged");
  assert.deepEqual(reads, ["Contacts", "Accounts", "Deals", "Deals"]);
  assert.equal(f.state.gets, 6);
  assert.equal(f.state.form1.reads, 2);
  assert.equal(f.rows.Sessions.length, 1);
  assert.equal(f.state.writes.length + f.rows.Proofs.length + f.journal.events.length, 0);
});

async function inspectSetup(f) {
  const { createCrmReader } = require("../functions/revenue_leak_test_setup_form/lib/crm-client");
  const { deploymentEnvironment, crmApiBaseUrl, crmOrganizationHash, outboundTimeoutMs, outboundMaxBytes } = f.deps.config;
  const reader = createCrmReader({ deploymentEnvironment, crmApiBaseUrl, crmOrganizationHash,
    outboundTimeoutMs, outboundMaxBytes }, f.state.readTransport);
  return {
    contact: await reader.getRecord("Contacts", contactId),
    account: await reader.getRecord("Accounts", accountId),
    deal: await reader.getRecord("Deals", dealId),
  };
}

test("single-use verifies the same selected CRM image as the independent Setup reader", async t => {
  const f = await preIssueFixture(t);
  f.state.live.contact.Owner = { name: "Unselected" };
  f.state.live.account.Owner = { name: "Unselected" };
  const read = await inspectSetup(f);
  assert.deepEqual(read, f.existing);
  assert.equal(fingerprintSnapshot(read, f.deps.config.workflowKeyMaterial), f.deps.pins.preimageDigest);
  assert.equal(await f.issue(), "staged");
  assert.equal(f.rows.Sessions.length, 1);
  assert.equal(f.state.writes.length, 0);
});

test("single-use signs the full reader projection and checks nested lookups again in staging", async t => {
  const f = await singleFixture(t);
  f.state.live.contact.Owner = { name: "Unselected" };
  f.state.live.account.Owner = { name: "Unselected" };
  await f.commit();
  assert.equal(f.state.writes.length, 1);
  const original = f.options.readCurrentContext;
  f.options.readCurrentContext = async challenge => ({
    ...await original(challenge), context: await inspectSetup(f),
  });
  assert.equal((await f.readSource()).signedAuthorizationVerified, true);
  f.state.live.contact.Account_Name.name = "Changed";
  await assert.rejects(f.readSource, unavailable);
  assert.equal(f.state.writes.length, 1);
});

test("single-use checks the pinned assisted session around native conversion before Issue", async t => {
  for (const change of [
    s => s.form1.rows.pop(),
    s => s.form1.rows.push(structuredClone(s.form1.rows[0])),
    s => { s.form1.rows[0].REVOKED_AT = modified; },
    s => { s.form1.onConversionRead = () => { s.form1.rows[0].ROWID = "72"; }; },
    s => { s.conversion.originalLeadId = "1000000002"; },
    s => { s.conversion.journeyId += "-other"; },
    s => { s.conversion.accountId = "1000000002"; },
    s => { s.conversion.contactId = "1000000002"; },
    s => { s.conversion.dealId = "1000000002"; },
    s => { s.conversion.convertedAt = new Date(START - 1000).toISOString(); },
    s => { s.form1.observedAt = START - 1; },
    s => { s.form1.observedAt = START + 1; },
  ]) {
    const f = await preIssueFixture(t);
    change(f.state);
    await assert.rejects(f.issue, issueHeld);
    assert.ok(f.state.form1.reads > 0);
    assert.deepEqual(f.rows, { Sessions: [], Prefills: [], Receipts: [], Proofs: [] });
    assert.equal(f.state.writes.length + f.journal.events.length, 0);
  }
});

test("single-use refreshes native observations after Issue while preserving the original conversion", async t => {
  const f = await singleFixture(t);
  assert.equal(f.state.form1.reads, 2);
  const observations = [];
  f.state.form1.onConversionRead = () => observations.push(f.current.ms);
  f.journal.afterReserve = () => { f.current.ms++; };
  await f.commit();
  assert.equal(f.state.form1.reads, 6);
  assert.equal(observations.length, 2);
  assert.ok(Date.parse(f.rows.Sessions[0].ISSUED_AT) < observations[0] && observations[0] < observations[1]);
  assert.equal(f.state.writes.length, 1);
});

for (const [name, beforePin] of Object.entries({
  "missing first name": x => x.contact.First_Name = null,
  "missing last name": x => x.contact.Last_Name = "",
  "missing decision maker role": x => x.contact.Decision_Maker_Role = null,
  "trimmed legal name": x => x.account.Legal_Business_Name += " ",
  "missing company name": x => x.account.Account_Name = null,
  "long Voice company name": x => x.account.Account_Name = "A".repeat(121),
  "missing main number": x => x.account.Phone = null,
  "unreconciled main number": x => x.account.Phone = "+1 (202) 555-0110",
  "multiline service area": x => x.account.Primary_Service_Area = "North\nSouth",
  "long Voice hours": x => x.account.Normal_Business_Hours = "A".repeat(501),
  "team size outside approved choices": x => x.account.Field_Team_Size_Band = "Synthetic Other Band",
  "stale Other service details": x => x.account.Other_Service_Details = "Legacy detail",
})) {
  test("single-use blocks pinned " + name + " before Issue without spending any effect", async t => {
    const f = await preIssueFixture(t, beforePin);
    const before = structuredClone(f.rows);
    await assert.rejects(f.issue, issueHeld);
    assert.deepEqual(f.state.live, f.existing);
    assert.deepEqual(f.rows, before);
    assert.equal(f.state.writes.length + f.journal.events.length + f.reads(), 0);
  });
}

test("single-use accepts frozen values at the Voice limits with a formatted contact mobile", async t => {
  const f = await preIssueFixture(t, x => {
    x.account.Account_Name = "A".repeat(120);
    x.account.Normal_Business_Hours = "A".repeat(500);
    x.account.Primary_Service_Area = "A".repeat(2000);
    x.contact.Title = null;
  });
  assert.equal(await f.issue(), "staged");
  assert.equal(f.rows.Sessions.length, 1);
  assert.equal(f.state.writes.length + f.rows.Proofs.length + f.journal.events.length, 0);
});

test("single-use stops if a competing session appears during the CRM read", async t => {
  const first = await preIssueFixture(t);
  await first.issue();
  for (const duringRead of [false, true]) {
    const f = await preIssueFixture(t);
    const other = structuredClone(first.rows.Sessions[0]);
    if (duringRead) f.state.onWriteOrg = () => f.rows.Sessions.push(other);
    else f.rows.Sessions.push(other);
    await assert.rejects(f.issue, issueHeld);
    assert.deepEqual(f.rows.Sessions, first.rows.Sessions);
    assert.equal(f.state.gets, duringRead ? 6 : 0);
    assert.equal(f.state.writes.length + f.rows.Proofs.length + f.journal.events.length, 0);
  }
});

for (const [reason, change] of Object.entries({
  "production reader": f => f.state.productionRole = "reader",
  "production writer": f => f.state.productionRole = "writer",
  "rotated writer": f => { f.state.onWriteOrg = () => { f.state.writerBinding.versionHash = "8".repeat(64); }; },
  "rotated journal reader during CRM reads": f => {
    f.state.onWriteOrg = () => { f.state.journalStorage.reader.versionHash = "8".repeat(64); };
  },
  "changed Contact": f => f.state.live.contact.Decision_Authority = null,
  "unexpected Contact field": f => f.state.live.contact.Other_Field = "Unselected",
  "unexpected Account field": f => f.state.live.account.Extra = null,
  "missing Contact field": f => delete f.state.live.contact.Title,
  "missing null Account field": f => delete f.state.live.account.Other_Service_Details,
  "changed nested Account lookup": f => f.state.live.account.Primary_Contact.name = "Changed",
  "changed Account without a modified time change": f => f.state.live.account.Legal_Business_Name = "Changed",
  "changed Journey": f => f.state.live.deal.Intake_Submission_ID += "2",
  "incomplete Deal projection": f => delete f.state.live.deal.Test_Status,
  "revoked authority during CRM reads": f => { f.state.onRecordRead = () => { f.state.authority.revoked = true; }; },
  "grant drift during CRM reads": f => { f.state.onRecordRead = () => { f.state.grant.administrative = true; }; },
  "expiry during CRM reads": f => { f.state.onRecordRead = () => { f.current.ms = f.deps.config.oneDealProbe.end; }; },
})) {
  test("single-use refuses Issue before any effects on " + reason, async t => {
    const f = await preIssueFixture(t);
    change(f);
    const before = structuredClone(f.rows);
    await assert.rejects(f.issue, issueHeld);
    const reads = f.state.gets;
    assert.ok(reads > 0);
    await assert.rejects(f.issue, issueHeld);
    assert.equal(f.state.gets, reads);
    assert.deepEqual(f.rows, before);
    assert.equal(f.state.writes.length + f.journal.events.length + f.reads(), 0);
  });
}

test("single-use refuses every missing linked answer and unsupported handling before claiming", async t => {
  const { requireReadyPreimage } = singleUse;
  const f = await singleFixture(t, { unsupportedHandling: true });
  const scope = f.state.independent.pinned;
  const bands = f.deps.config.form2FieldTeamSizeBands;
  assert.doesNotThrow(() => requireReadyPreimage(f.existing, scope, bands));
  for (const key of ["Decision_Authority", "Legal_Business_Name", "Phone_System_Provider",
    "Primary_Service_Area", "Normal_Business_Hours", "Field_Team_Size_Band", "Services_Handled"]) {
    const image = structuredClone(f.existing);
    image[key === "Decision_Authority" ? "contact" : "account"][key] = null;
    assert.throws(() => requireReadyPreimage(image, scope, bands), /authorization unavailable/);
  }
  for (const candidate of [f, await singleFixture(t, { changeContact: true })]) {
    await assert.rejects(candidate.commit, commitHeld);
    assert.equal(candidate.state.writes.length + candidate.rows.Receipts.length + candidate.journal.events.length, 0);
  }
});

const voiceNames = ["alertRecipientName", "forwardingAdministratorName", "rollbackContactName"];
for (const field of voiceNames) {
  test("single-use holds an overlong signed " + field + " before consuming the submission", async t => {
    const f = await singleFixture(t, { submittedNames: { [field]: "A".repeat(121) } });
    const before = structuredClone(f.rows);
    await assert.rejects(f.commit, commitHeld);
    assert.deepEqual(f.rows, before);
    assert.equal(f.state.writes.length + f.journal.events.length, 0);
  });
}

test("single-use preserves signed names at the Voice limit through inactive preparation", async t => {
  const submittedNames = Object.fromEntries(voiceNames.map((field, i) => [field, String(i).repeat(120)]));
  const f = await singleFixture(t, { submittedNames });
  await f.commit();
  const { candidate } = await inactivePreparation(f).run();
  assert.equal(candidate.notificationRecipient.name, submittedNames.alertRecipientName);
  assert.equal(candidate.forwardingAdministratorName, submittedNames.forwardingAdministratorName);
  assert.equal(candidate.rollbackContactName, submittedNames.rollbackContactName);
  assert.equal(candidate.approved, false);
});

test("single-use rejects an incomplete or privileged grant even when a matching seal is requested", async t => {
  const f = await singleFixture(t);
  const { grant } = f.state;
  const seal = value => singleUse.grantDigest(value, f.deps.config.workflowKeyMaterial);
  for (const change of [
    value => { value.shared = true; },
    value => { value.administrative = true; },
    value => { value.complete = false; },
    value => { value.scopes.push("ZohoCRM.modules.ALL"); },
    value => { value.scopes.pop(); },
    value => { value.otherPrivileges.push("Blueprint"); },
    value => { delete value.effective.Contacts; },
    value => { value.effective.Deals.fields.splice(value.effective.Deals.fields.indexOf("Setup_Form_Version"), 1); },
    value => { value.effective.Deals.targetIncluded = false; },
  ]) {
    const copy = structuredClone(grant);
    change(copy);
    assert.throws(() => seal(copy), /authorization unavailable/);
  }
  await assert.rejects(f.commit({ dealId, fields: SETUP_FIELDS }), commitHeld);
  assert.equal(f.state.writes.length, 0);
});

for (const [reason, change] of Object.entries({
  "replaced Form 1": f => { f.state.form1.rows[0].ROWID = "72"; },
  "stale conversion observation": f => { f.state.form1.observedAt = START; },
  "conversion after Issue": f => { f.state.conversion.convertedAt = new Date(START + 1000).toISOString(); },
  "approval omitted": f => delete f.state.intent.residualApproval,
  "residual scope declined": f => f.state.intent.residualApproval.acceptBroaderGrant = false,
  "other action": f => f.state.intent.action = "commit-reviewed-form2-v1",
  "other reviewer": f => f.state.subject = "c".repeat(64),
  "other Deal": f => f.state.intent.dealId = accountId,
  "other Journey": f => f.state.intent.journeyId += "2",
  "other native entry": f => f.state.intent.entryId += "1",
  "other Unique ID": f => f.state.intent.uniqueId = "12",
  "expired writer": f => f.current.ms += 60_000,
  "extended approval": f => f.state.intent.expiresAt++,
  "revoked before claim": f => f.state.authority.revoked = true,
  "unsigned consumer enabled": f => f.state.authority.unsignedV3ConsumptionDenied = false,
  "earlier manual transition": f => f.state.authority.manualTransitionPending = false,
  "permission inventory drift": f => f.state.grant.effective.Deals.recordCount++,
  "undisclosed extra field reach": f => f.state.grant.effective.Accounts.allWritableFields.push("Title"),
  "effective grant for another Deal": f => f.state.grant.effective.Deals.targetId = accountId,
  "self-reported grant": f => f.state.auditor = f.state.writerBinding.principalHash,
  "different build": f => f.state.authority.artifactHash = "8".repeat(64),
  "broader grant hidden": f => f.state.grant.effective.Deals.fields = [...SETUP_FIELDS],
  "reader switched": f => f.state.readerBinding.principalHash = "a".repeat(64),
  "missing signature at creation": f => delete f.audit.events[0].signatureRefDigest,
  "native edit": f => f.audit.events.push({ action: "edit" }),
  "unconsumed OTP": f => f.rows.Proofs[0].STATUS = "verified",
  "different prefill": f => f.entry.SingleLine2 = issueRequestId,
  "prior submission": f => f.rows.Receipts.push({ SUBMISSION_KEY: f.state.holds[0].submissionKey }),
  "drift without timestamp change": f => f.state.live.deal.Current_Call_Handling = "Changed",
})) {
  test("single-use pre-claim denial on " + reason, async t => {
    const f = await singleFixture(t);
    change(f);
    const before = structuredClone(f.rows);
    await assert.rejects(f.commit, commitHeld);
    assert.deepEqual(f.rows, before);
    assert.equal(f.state.writes.length + f.journal.events.length + f.isolated.signatures, 0);
  });
}

for (const [reason, change] of Object.entries({
  "writer binding changed": f => { f.state.onWriteOrg = () => { f.state.writerBinding.versionHash = "8".repeat(64); }; },
  "wrong storage": f => f.state.isolation.storageDigest = "9".repeat(64),
  "arbitrary field": f => f.state.isolation.enforcedFields.push("Stage"),
  "callback still open": f => f.state.isolation.callbackDeliveryDenied = false,
  "competing writer": f => f.state.isolation.otherWriters++,
  "pending effect": f => f.state.isolation.pendingActions++,
  "unisolated outbound subscription": f => f.state.isolation.outboundSubscriptions++,
  "Cadence": f => f.state.isolation.cadences++,
  "automatic review": f => f.state.isolation.reviewDispatch = true,
  "expired lease": f => { f.journal.afterReserve = () => { f.current.ms += 30_000; }; },
  "Form 1 revoked after reservation": f => {
    f.journal.afterReserve = () => { f.state.form1.rows[0].REVOKED_AT = modified; };
  },
  "conversion changed after reservation": f => {
    f.journal.afterReserve = () => { f.state.conversion.convertedAt = new Date(START - 1000).toISOString(); };
  },
  "Form 1 changed during the final conversion read": f => {
    f.journal.afterReserve = () => {
      f.state.form1.onConversionRead = () => { f.state.form1.rows[0].ROWID = "72"; };
    };
  },
  "revoked during reservation": f => { f.journal.afterReserve = () => { f.state.authority.revoked = true; }; },
  "grant change during reservation": f => { f.journal.afterReserve = () => { f.state.grant.complete = false; }; },
  "signature removed during reservation": f => {
    f.journal.afterReserve = () => { delete f.audit.events[0].signatureRefDigest; };
  },
})) {
  test("single-use refuses dispatch on " + reason, async t => {
    const f = await singleFixture(t);
    change(f);
    await assert.rejects(f.commit, commitHeld);
    await assert.rejects(f.commit, commitHeld);
    assert.equal(f.state.writes.length + f.isolated.signatures, 0);
    assert.equal(f.rows.Receipts[0].STATUS, "reconciliation_required");
    await assert.rejects(f.readSource, unavailable);
  });
}

for (const failure of ["stale", "ambiguous", "same-second", "partial", "protected", "read"]) {
  test("single-use spends the four-key claim after " + failure, async t => {
    const journal = diskJournal(t);
    const f = await singleFixture(t, { journal });
    f.state.failure = failure;
    await assert.rejects(f.commit, commitHeld);
    assert.equal(f.state.writes.length, 1);
    assert.equal(journal.events.length, 1);
    assert.equal(f.isolated.signatures, 0);
    assert.equal(f.rows.Receipts[0].STATUS, "reconciliation_required");
    await assert.rejects(f.readSource, unavailable);
    const otherProcess = await singleFixture(t, { journal });
    await assert.rejects(otherProcess.commit, commitHeld);
    assert.equal(otherProcess.state.writes.length, 0);
  });
}

test("single-use independent attempts share one durable winner", async t => {
  const journal = diskJournal(t);
  const attempts = await Promise.all([singleFixture(t, { journal }), singleFixture(t, { journal })]);
  const results = await Promise.allSettled(attempts.map(f => f.commit()));
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(attempts.reduce((count, f) => count + f.state.writes.length, 0), 1);
  assert.equal(journal.events.length, 2);
});

test("single-use lost reservation and lost receipt acknowledgments are never replayable", async t => {
  for (const hook of ["afterReserve", "afterReceipt"]) {
    const journal = diskJournal(t);
    const f = await singleFixture(t, { journal });
    journal[hook] = () => { throw new Error("unknown"); };
    await assert.rejects(f.commit, commitHeld);
    await assert.rejects(f.commit, commitHeld);
    assert.equal(f.state.writes.length, hook === "afterReserve" ? 0 : 1);
    if (hook === "afterReserve") await assert.rejects(f.readSource, unavailable);
    else assert.equal((await f.readSource()).signedAuthorizationVerified, true);
    const restarted = await singleFixture(t, { journal });
    await assert.rejects(restarted.commit, commitHeld);
    assert.equal(restarted.state.writes.length, 0);
  }
});

test("single-use crash before signing cannot reach ordinary staging, approval or activation", async t => {
  const f = await singleFixture(t);
  f.isolated.sign = () => "0".repeat(128);
  await assert.rejects(f.commit, commitHeld);
  assert.equal(f.rows.Receipts[0].STATUS, "private_committed");
  assert.equal(f.journal.events.length, 1);
  await assertOrdinaryVoiceHeld(f);
  await assert.rejects(f.readSource, unavailable);
  await assert.rejects(f.commit, commitHeld);
  assert.equal(f.state.writes.length, 1);
});

for (const [reason, change] of Object.entries({
  "claim tampered": f => f.journal.events[0].attempt += "x",
  "altered native creation decision": f => f.state.intent.reviewDigest = "0".repeat(64),
  "different archived grant": f => f.state.staging.archivedGrant.effective.Accounts.recordCount++,
  "altered seal": f => f.journal.events[1].signature = "0".repeat(128),
  "duplicate event": f => f.journal.events.push(f.journal.events[1]),
  "changed commitment outcome": f => f.rows.Receipts[0].LAST_OUTCOME = "succeeded",
  "partial canonical read": f => delete f.rows.Prefills[0].SNAPSHOT_FINGERPRINT,
  "other session": f => f.rows.Sessions[0].JOURNEY_BINDING_DIGEST = "1".repeat(64),
  "other receipt": f => f.rows.Receipts[0].SUBMISSION_KEY = "1".repeat(64),
  "revoked OTP": f => f.rows.Proofs[0].STATUS = "revoked",
  "read approval expired": f => f.current.ms += 60_000,
  "revoked approval": f => f.state.staging.revoked = true,
  "already transitioned": f => f.state.live.deal.Stage = "Test Authorized",
  "route active": f => f.state.staging.routeInactive = false,
  "manual transition pending no longer": f => f.state.staging.manualTransitionPending = false,
  "lost revocation reader": f => f.options.readStagingAuthority = async () => { throw new Error("unavailable"); },
  "revoked while verifying": f => { f.options.store.queryBounded = async () => {
    f.state.staging.revoked = true;
    return [];
  }; },
})) {
  test("single-use Voice refusal on " + reason, async t => {
    const f = await singleFixture(t);
    await f.commit();
    change(f);
    await assert.rejects(f.readSource, unavailable);
    await assertOrdinaryVoiceHeld(f);
    assert.equal(f.state.writes.length, 1);
  });
}

test("single-use private staging interface returns the bound initial Voice source only before transition", async t => {
  const { createSingleUseStagingReader } = require("./private-voice-evidence");
  const f = await singleFixture(t);
  const { form1 } = inactivePreparation(f);
  const { command } = f.options;
  const reader = createSingleUseStagingReader(f.options);
  assert.deepEqual(Object.keys(reader), ["readStagingSource"]);
  await assert.rejects(() => reader.readStagingSource(command), unavailable);
  assert.equal(form1.reads, 0);
  await f.commit();
  const verified = await reader.readStagingSource(structuredClone(command), { expectedDeploymentId: undefined });
  assert.equal(form1.reads, 2);
  assert.equal(verified.deal.Modified_Time, f.state.live.deal.Modified_Time);
  assert.equal(verified.priorApproval, null);
  assert.equal(verified.bundle.session.VERIFIED_AT, f.rows.Sessions[0].VERIFIED_AT);
  assert.equal(verified.bundle.submission.STATUS, "private_committed");
  assert.equal(verified.bundle.submission.LAST_OUTCOME, "signed_receipt_required");
  assert.equal(verified.bundle.proof.STATUS, "consumed");
  assert.equal(verified.evidenceFingerprint, (await f.readSource()).evidenceFingerprint);
  await assert.rejects(() => reader.readStagingSource({ ...command, journeyId: "other" }), unavailable);
  await assert.rejects(() => reader.readStagingSource(command, { expectedDeploymentId: "other" }), unavailable);
  f.state.staging.manualTransitionPending = false;
  await assert.rejects(() => reader.readStagingSource(command), unavailable);
  assert.equal(f.state.writes.length, 1);
});

test("single-use private Voice source withholds the bundle when the original assisted receipt changes", async t => {
  const { createSingleUseStagingReader } = require("./private-voice-evidence");
  const f = await singleFixture(t);
  await f.commit();
  const withoutLineage = createSingleUseStagingReader(f.options);
  const { form1 } = inactivePreparation(f);
  const reader = createSingleUseStagingReader(f.options);
  await reader.readStagingSource(f.options.command);
  form1.rows[0].REVOKED_AT = new Date(f.current.ms).toISOString();
  await assert.rejects(() => reader.readStagingSource(f.options.command), unavailable);
  assert.equal(form1.reads, 3);
  await assert.rejects(() => withoutLineage.readStagingSource(f.options.command), unavailable);
  assert.equal(f.state.writes.length, 1);
});

test("single-use private Voice source rejects conversion, claim or authorization drift before returning", async t => {
  const { createSingleUseStagingReader } = require("./private-voice-evidence");
  for (const drift of ["conversion", "claim", "authorization"]) {
    const f = await singleFixture(t);
    await f.commit();
    inactivePreparation(f, (conversion, form1) => {
      if (drift === "conversion") conversion.dealId = "1000000002";
      if (drift === "claim") form1.rows[0].SUBMISSION_CLAIM_ID = "10000000-0000-4000-8000-000000000003";
      if (drift === "authorization") f.state.staging.revoked = true;
    });
    const reader = createSingleUseStagingReader(f.options);
    await assert.rejects(() => reader.readStagingSource(f.options.command), unavailable, drift);
    assert.equal(f.state.writes.length, 1);
  }
});

test("single-use rejects a late signing decision or lost independent CRM read before final append", async t => {
  for (const expire of [true, false]) {
    const f = await singleFixture(t);
    const sign = f.isolated.sign;
    f.isolated.sign = bytes => {
      if (expire) f.current.ms += 30_000;
      else f.state.failure = "partial";
      return sign(bytes);
    };
    await assert.rejects(f.commit, commitHeld);
    assert.equal(f.journal.events.length, 1);
    assert.equal(f.state.writes.length, 1);
    await assert.rejects(f.readSource, unavailable);
  }
});

test("single-use requires a unique canonical reread at signing and rejects stale or duplicate evidence", async t => {
  const f = await singleFixture(t);
  const sign = f.isolated.sign;
  f.isolated.sign = bytes => {
    f.rows.Receipts.push({ ...f.rows.Receipts[0] });
    return sign(bytes);
  };
  await assert.rejects(f.commit, commitHeld);
  assert.equal(f.journal.events.length, 1);
  assert.equal(f.state.writes.length, 1);
  await assert.rejects(f.readSource, unavailable);
});


function assistedForm1Row(pinned) {
  const at = minutes => new Date(Date.parse(modified) + minutes * 60_000).toISOString();
  return {
    ROWID: "71", CRM_LEAD_ID: pinned.leadId, INTAKE_SUBMISSION_ID: pinned.journeyId,
    CRM_ORGANIZATION_HASH: pinned.organizationHash, CRM_MODULE: "Leads", EXPECTED_STAGE: "form1",
    FORM_IDENTITY_HASH: "d".repeat(64), SOURCE_ENVIRONMENT: "development",
    SOURCE_REVISION: "c".repeat(40), CONFIGURATION_REVISION: "c".repeat(40), STATUS: "consumed",
    LAST_OUTCOME: "submitted", CREATED_AT: at(-6), ISSUED_AT: at(-6), EXPIRES_AT: at(4),
    LAST_PREFILLED_AT: at(-5), PREFILL_HANDLE_CONSUMED_AT: at(-5), SUBMISSION_STARTED_AT: at(-3),
    CONSUMED_AT: at(-2), UPDATED_AT: at(-2), REVOKED_AT: null, SUBMISSION_FINGERPRINT: "b".repeat(64),
    SUBMISSION_CLAIM_ID: "10000000-0000-4000-8000-000000000002",
    CRM_RECORD_VERSION: at(-4), PREFILL_COUNT: 1, MAX_PREFILLS: 1, SESSION_VERSION: 5,
  };
}

function assistedReaders(pinned, now, onConversionRead) {
  const { FIELDS, TABLE } =
    require("../../revenue-desk-call-runtime/functions/revenue_desk_route_control/lib/configuration-source-reader");
  const { createConfigurationConversionReader } =
    require("../../revenue-desk-call-runtime/functions/revenue_desk_route_control/lib/configuration-conversion-reader");
  const row = assistedForm1Row(pinned);
  const form1 = { rows: [row], reads: 0 };
  async function queryAssistedForm1(statement) {
    assert.equal(statement, "SELECT " + FIELDS.join(", ") + " FROM " + TABLE +
      " WHERE INTAKE_SUBMISSION_ID = '" + pinned.journeyId + "' LIMIT 2");
    form1.reads++;
    return form1.rows.map(record => ({ [TABLE]: structuredClone(record) }));
  }
  const conversion = { originalLeadId: pinned.leadId, accountId, contactId, dealId,
    journeyId: pinned.journeyId, convertedAt: modified };
  async function getNativeConversion(id) {
    assert.equal(id, pinned.leadId);
    (onConversionRead ?? form1.onConversionRead)?.(conversion, form1);
    return {
      data: [{ id: conversion.originalLeadId, Converted__s: true, Intake_Submission_ID: conversion.journeyId,
        Converted_Account: { id: conversion.accountId }, Converted_Contact: { id: conversion.contactId },
        Converted_Deal: { id: conversion.dealId }, Converted_Date_Time: conversion.convertedAt,
        Modified_Time: conversion.convertedAt }],
      info: { count: 1, more_records: false },
    };
  }
  const conversionReader = createConfigurationConversionReader({ now: () => form1.observedAt ?? now(),
    crm: { getNativeConversion } });
  form1.getNativeConversion = getNativeConversion;
  return { conversion, form1, form1DestinationSha256: row.FORM_IDENTITY_HASH, queryAssistedForm1, conversionReader };
}

function inactivePreparation(f, onConversionRead) {
  const { prepareSingleUseInactive } = require("./private-voice-evidence");
  const { syntheticPreparationInputs } = require("../../revenue-desk-release/test/fixtures/free-test-preparation");
  const [{ review }] = syntheticPreparationInputs();
  review.notificationHandoff.acknowledgedAt = new Date(START).toISOString();
  review.serviceAreaSourceText = f.existing.account.Primary_Service_Area;
  review.serviceArea = { cities: ["Synthetic County"], zips: [] };
  const { form1, conversion, form1DestinationSha256, ...readers } =
    assistedReaders(f.options.pinned, f.deps.now, onConversionRead);
  Object.assign(f.options.config, { form1DestinationSha256, platformTimeoutMs: 500 });
  Object.assign(f.options, readers);
  return { review, conversion, form1, run: () => prepareSingleUseInactive(f.options, review) };
}

async function pairedPreparation(t) {
  const { CRM_API_BASE_URL } =
    require("../../revenue-desk-call-runtime/functions/revenue_desk_route_control/lib/crm-client");
  const f = await singleFixture(t);
  const { run, form1, conversion, review: interpretation } = inactivePreparation(f);
  await f.commit();
  const { pinned, config, crm, queryAssistedForm1 } = f.options;
  const reads = [], credentials = [];
  const organization = "200000000000001";
  const hash = value => createHash("sha256").update(value).digest("hex");
  const review = { deploymentEnvironment: "development", expectedCatalystProjectIdSha256: pinned.projectHash,
    expectedPoolIdSha256: hash("pool"), crmOrganizationHash: pinned.organizationHash, runId: "a".repeat(32),
    reviewedAt: new Date(f.deps.now()).toISOString(), expiresAt: new Date(f.deps.now() + 60_000).toISOString(),
    form1_reader: { connectionLinkName: "synthetic_lead", principalHash: hash("lead reader"),
      connectionHash: hash("lead connection"), versionHash: hash("lead version"),
      scopes: ["ZohoCRM.org.READ", "ZohoCRM.modules.leads.READ"] },
    form2_reader: { connectionLinkName: "synthetic_deal", principalHash: pinned.reader.principalHash,
      connectionHash: pinned.reader.connectionHash, versionHash: pinned.reader.versionHash,
      scopes: ["ZohoCRM.org.READ", "ZohoCRM.modules.contacts.READ", "ZohoCRM.modules.accounts.READ",
        "ZohoCRM.modules.deals.READ"] } };
  const target = Object.freeze({ projectId: "505", environment: "Development" });
  const app = { config: target,
    credential: { strictScope: true, getCurrentUser: () => "user", getCurrentUserType: () => "user" },
    zcql: () => ({ executeZCQLQuery: queryAssistedForm1 }) };
  const connectionApp = { config: target,
    credential: { strictScope: true, getCurrentUser: () => "admin", getCurrentUserType: () => "admin" },
    connections: () => ({ async getConnectionCredentials(name) {
      credentials.push(name);
      return { headers: { Authorization: "Zoho-oauthtoken " + hash(name) }, parameters: {} };
    } }) };
  const settings = { app, connectionApp, review, pinned, now: f.deps.now, checkRuntime: () => 30_000,
    config: { ...config, crmOrganizationId: organization, crmApiBaseUrl: CRM_API_BASE_URL },
    async fetchImpl(url, options) {
      assert.equal(options.method, "GET");
      assert.equal(options.redirect, "error");
      const path = url.split("?")[0];
      if (path === CRM_API_BASE_URL + "/org") {
        reads.push("org");
        return Response.json({ org: [{ type: "sandbox", zgid: organization }] });
      }
      if (path === CRM_API_BASE_URL + "/Leads") {
        reads.push("lead");
        return Response.json(await form1.getNativeConversion(new URL(url).searchParams.get("ids")));
      }
      assert.equal(path, CRM_API_BASE_URL + "/Deals/" + dealId);
      reads.push("deal");
      return Response.json({ data: [await crm.getDeal(dealId)] });
    },
  };
  return { f, settings, reads, credentials, run, form1, conversion, interpretation };
}

test("paired read-only CRM grants reach inactive preparation after the single V3 update", async t => {
  const { createPrivateAssistedReaders } = require("./private-assisted-readers");
  const { f, settings, reads, credentials, run, form1, conversion } = await pairedPreparation(t);
  const pair = createPrivateAssistedReaders(settings);
  Object.assign(f.options, pair);
  const result = await run();
  assert.equal(result.status, "prepared_local_only");
  assert.equal(result.candidate.approved, false);
  assert.equal(result.deploymentAuthorized, false);
  assert.equal(form1.reads, 2);
  assert.equal(credentials.length, 18);
  assert.deepEqual(reads, ["org", "org", "deal", "org", "org", "lead", "org", "org", "deal"]);
  conversion.dealId = contactId;
  await assert.rejects(run, unavailable);
});

async function telnyxPreparation(t) {
  const { createTelnyxInactiveReader } = require("./private-telnyx-inactive");
  const { f, settings, reads, form1, conversion, interpretation } = await pairedPreparation(t);
  const { app, connectionApp, config, checkRuntime, fetchImpl, review: grants } = settings;
  const { deploymentId, ...review } = interpretation;
  const host = { app, connectionApp, checkRuntime, fetchImpl, grants, review };
  Object.assign(config, { sourceRevision: "b".repeat(40), tables: {
    EVENT_RECEIPT_TABLE: "RevenueDeskEventReceipts", DEPLOYMENT_TABLE: "RevenueDeskDeployments",
    CONFIGURATION_VERSION_TABLE: "RevenueDeskConfigurationVersions" } });
  const options = { ...f.options, config };
  const script = { queries: [] };
  const query = app.zcql().executeZCQLQuery;
  app.zcql = () => ({ async executeZCQLQuery(sql) {
    if (sql.includes("FROM RevenueLeakTestRequestFormSessions ")) return query(sql);
    assert.match(sql, /^SELECT ROWID FROM RevenueDesk(EventReceipts|Deployments|ConfigurationVersions) WHERE .* LIMIT 1$/);
    script.queries.push(sql);
    return script.read ? script.read(sql, script.queries.length) : [];
  } });
  return { f, host, script, options, conversion, form1, reads, create: () => createTelnyxInactiveReader(options, host) };
}

const telnyxHold = /^Error: Inactive Telnyx handoff unavailable$/;
test("inactive Telnyx proposal binds signed assisted setup and can only reread the same inactive Journey", async t => {
  const { f, create, form1, reads, script } = await telnyxPreparation(t);
  const reader = create();
  const proposal = await reader.read();
  assert.equal(proposal.kind, "telnyx-after-hours-inactive-v1");
  assert.equal(proposal.dealId, dealId);
  assert.equal(proposal.journeyId, f.options.command.journeyId);
  assert.equal(proposal.configurationVersionId, f.options.command.configurationVersionId);
  assert.equal(proposal.coverageMode, "AfterHoursOnly");
  assert.equal(proposal.durationHours, 168);
  assert.equal(proposal.callLimit, 25);
  assert.equal(proposal.billingMode, "none");
  assert.equal(proposal.sourceRevision, "b".repeat(40));
  assert.equal(proposal.form2SourceRevision, f.options.pinned.sourceRevision);
  assert.match(proposal.deploymentId, /^telnyx_dev_v1_[0-9a-f]{64}$/);
  assert.match(proposal.fingerprint, /^[a-f0-9]{64}$/);
  assert.ok(Object.isFrozen(proposal));
  const snapshot = JSON.parse(proposal.configurationJson);
  assert.equal(snapshot.deploymentId, proposal.deploymentId);
  assert.equal(snapshot.configurationVersion, proposal.configurationVersionId);
  assert.equal(snapshot.approved, false);
  assert.equal(snapshot.notificationRecipient.approved, false);
  assert.equal(proposal.providerVerified, false);
  assert.equal(proposal.deploymentAuthorized, false);
  assert.equal(proposal.active, false);
  assert.equal(form1.reads, 2);
  assert.equal(reads.length, 9);
  assert.equal(script.queries.length, 6);
  assert.ok(script.queries.every(sql => sql.includes(proposal.deploymentId) && sql.includes("cfgdeploy_")));
  assert.ok(script.queries.some(sql => sql.includes(proposal.claimKey)));
  assert.ok(script.queries.some(sql => sql.includes(proposal.deploymentKey)));
  assert.deepEqual(await reader.read(proposal.fingerprint), proposal);
  assert.deepEqual(await create().read(proposal.fingerprint), proposal);
  const { createRouteControlService, ROLLBACK_REASONS } =
    require("../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/route-control-service");
  const forbidden = new Proxy({}, { get: () => assert.fail("legacy operation") });
  const legacy = createRouteControlService({ config: f.options.config, store: forbidden, crm: forbidden, provider: forbidden });
  const command = { ...f.options.command, deploymentId: proposal.deploymentId };
  for (const action of ["approve", "activate", "rollback"]) {
    await assert.rejects(legacy[action](action === "rollback"
      ? { ...command, reason: [...ROLLBACK_REASONS][0] } : command), { code: "CONTROL_PRECONDITION_FAILED" });
  }
  assert.equal(f.state.writes.length, 1);
  assert.equal(f.state.live.deal.Deployment_Record_ID, null);
});

test("Telnyx proposal holds existing claims and partial rows in either deployment namespace", async t => {
  const { DatabaseSync } = require("node:sqlite");
  const { configurationDeploymentId } =
    require("../../revenue-desk-call-runtime/functions/revenue_desk_route_control/lib/configuration-staging-service");
  const { create, script, f } = await telnyxPreparation(t);
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE RevenueDeskEventReceipts (EVENT_KEY, DEPLOYMENT_ID, CONFIGURATION_VERSION_ID);" +
    "CREATE TABLE RevenueDeskConfigurationVersions (DEPLOYMENT_ID, CONFIGURATION_VERSION_ID);" +
    "CREATE TABLE RevenueDeskDeployments (DEPLOYMENT_ID, DEPLOYMENT_KEY, ACTIVE_CONFIGURATION_VERSION_ID," +
    " APPROVED_CONFIGURATION_VERSION_ID)");
  script.read = sql => db.prepare(sql).all();
  const stage = await create().read();
  const originalId = configurationDeploymentId(dealId, stage.journeyId);
  for (const [table, column, key] of [
    ["EventReceipts", "EVENT_KEY", stage.claimKey],
    ["EventReceipts", "DEPLOYMENT_ID", originalId],
    ["EventReceipts", "CONFIGURATION_VERSION_ID", stage.configurationVersionId],
    ["ConfigurationVersions", "DEPLOYMENT_ID", stage.deploymentId],
    ["ConfigurationVersions", "DEPLOYMENT_ID", originalId],
    ["Deployments", "DEPLOYMENT_KEY", stage.deploymentKey],
    ["Deployments", "ACTIVE_CONFIGURATION_VERSION_ID", stage.configurationVersionId],
    ["Deployments", "APPROVED_CONFIGURATION_VERSION_ID", stage.configurationVersionId],
  ]) {
    db.exec("SAVEPOINT fixture");
    db.prepare("INSERT INTO RevenueDesk" + table + " (" + column + ") VALUES (?)").run(key);
    await assert.rejects(create().read(stage.fingerprint), telnyxHold);
    db.exec("ROLLBACK TO fixture; RELEASE fixture");
  }
  script.queries.length = 0;
  script.read = (sql, index) => index === 6 ? [{ ROWID: "81" }] : [];
  await assert.rejects(create().read(stage.fingerprint), telnyxHold);
  assert.equal(script.queries.length, 6);
  assert.equal(f.state.writes.length, 1);
});

test("Telnyx proposal requires a fresh signed setup, consumed request and independent inactive read", async t => {
  for (const change of [
    x => { x.form1.rows[0].REVOKED_AT = modified; },
    x => { x.conversion.accountId = contactId; },
    x => { x.f.state.staging.revoked = true; },
    x => { x.f.state.live.deal.Deployment_Record_ID = "other"; },
    x => { x.f.rows.Proofs[0].STATUS = "verified"; },
    x => { x.f.current.ms += 60_000; },
    x => { x.script.read = () => null; },
    x => { x.script.read = () => { throw new Error("private error"); }; },
    x => { x.script.read = (_, index) => { if (index === 6) x.f.state.staging.active = false; return []; }; },
  ]) {
    const x = await telnyxPreparation(t);
    const reader = x.create();
    const proposal = await reader.read();
    x.script.queries.length = 0;
    change(x);
    await assert.rejects(reader.read(proposal.fingerprint), telnyxHold);
    assert.equal(x.f.state.writes.length, 1);
  }
});

test("Telnyx proposal refuses caller identity, drift, overlap and a stale review after restart", async t => {
  const { create, options, host, script } = await telnyxPreparation(t);
  const reader = create();
  const pending = reader.read();
  await assert.rejects(reader.read(), telnyxHold);
  const proposal = await pending;
  await assert.rejects(create().read({ deploymentId: proposal.deploymentId }), telnyxHold);
  for (const key of ["deploymentId", "approved", "providerTiming", "routeEvidenceRef"]) {
    host.review[key] = "untrusted";
    assert.throws(create, telnyxHold);
    delete host.review[key];
  }
  assert.equal(script.queries.length, 6);
  host.review.callbackExpectation = "Different office review instructions.";
  await assert.rejects(reader.read(), telnyxHold);
  await assert.rejects(create().read(proposal.fingerprint), telnyxHold);
  const revised = await create().read();
  assert.notEqual(revised.fingerprint, proposal.fingerprint);
  assert.equal(revised.deploymentId, proposal.deploymentId);
  assert.equal(revised.deploymentKey, proposal.deploymentKey);
  assert.equal(revised.claimKey, proposal.claimKey);
  options.config.tables.EVENT_RECEIPT_TABLE = "OtherTable";
  assert.throws(create, telnyxHold);
});

const claimHold = /^Error: Inactive claim held\. Reconcile the original receipt without another insert\.$/;

function insertTransport(writer, db, name, columns, script) {
  script.posts = 0;
  script.inserts = [];
  const requester = { app: writer, async send(packet) {
    script.posts++;
    await script.beforeBody?.();
    const chunks = [];
    // Mirror the SDK's raw transport. A silent close of the body leaves a
    // pending request because the SDK ends the sink only on error or EOF.
    const { Writable } = require("node:stream");
    await new Promise((resolve, reject) => {
      const sink = new Writable({ write(chunk, _, done) { chunks.push(chunk); done(); } });
      sink.once("finish", () => {
        script.finished?.resolve(Buffer.concat(chunks).length);
        resolve();
      });
      packet.data.on("error", error => {
        reject(error);
        sink.end();
      });
      packet.data.pipe(sink);
    });
    const bytes = Buffer.concat(chunks);
    const [row] = JSON.parse(bytes);
    script.inserts.push({ row, method: packet.method, path: packet.path, type: packet.type,
      bytes: bytes.length, length: packet.headers["Content-Length"], scope: packet.user });
    if (!script.drop) db.prepare("INSERT INTO " + name + " (" + columns.join(",") + ") VALUES (" +
      columns.map(() => "?").join(",") + ")").run(...columns.map(k => row[k]));
    if (script.lost) throw new Error("private response error");
    return { status: 200 };
  } };
  return requester;
}

async function claimFixture(t) {
  const { DatabaseSync } = require("node:sqlite");
  const { generateKeyPairSync, sign } = require("node:crypto");
  const { claimMessage, openTelnyxClaim, reconcileTelnyxClaim } = require("./private-telnyx-claim");
  const x = await telnyxPreparation(t);
  const { f, options, host, script } = x;
  const { app } = host;
  const name = "RevenueDeskEventReceipts";
  const columns = ["EVENT_KEY", "RECEIPT_KIND", "EVENT_TYPE", "EVENT_DATA_JSON", "PAYLOAD_FINGERPRINT",
    "DEPLOYMENT_ID", "CONFIGURATION_VERSION_ID", "STATUS", "RECEIPT_VERSION", "ATTEMPT_COUNT",
    "RECEIVED_AT", "SOURCE_REVISION", "SOURCE_ENVIRONMENT"];
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE " + name + " (ROWID INTEGER PRIMARY KEY, " + columns.join(", ") + ", UNIQUE (EVENT_KEY));" +
    "CREATE TABLE RevenueDeskConfigurationVersions (DEPLOYMENT_ID, CONFIGURATION_VERSION_ID);" +
    "CREATE TABLE RevenueDeskDeployments (DEPLOYMENT_ID, DEPLOYMENT_KEY, ACTIVE_CONFIGURATION_VERSION_ID," +
    " APPROVED_CONFIGURATION_VERSION_ID)");
  script.read = sql => db.prepare(sql).all();
  const hash = value => createHash("sha256").update(value).digest("hex");
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const access = { ownerKey: publicKey, storage: {
    readerHash: hash("audit"), writerHash: hash("insert"), inventoryHash: hash("scope"),
    keyHash: hash(publicKey.export({ type: "spki", format: "der" })),
  }, async readAccess(request) {
    const observation = { ...request, observedAt: f.current.ms, storage: structuredClone(access.storage), active: true,
      readerSelectOnly: true, writerInsertOnly: true, uniqueEventKey: true, singleAttempt: true, routeInactive: true };
    if (request.mode === "review") {
      assert.equal(Object.hasOwn(request, "archivedRowId"), false);
      Object.assign(observation, { archivedRowId: script.archivedRowId, writerDisabled: true });
    }
    script.authority?.(observation);
    return observation;
  } };
  const user = () => ({ strictScope: true, getCurrentUser: () => "user", getCurrentUserType: () => "user" });
  const sql = app.zcql().executeZCQLQuery;
  app.zcql = () => ({ async executeZCQLQuery(statement) {
    if (statement.startsWith("SELECT ROWID FROM " + name) && statement.endsWith(" LIMIT 2")) {
      return db.prepare(statement).all().map(row => ({ [name]: { ROWID: String(row.ROWID) } }));
    }
    if (!statement.startsWith("SELECT ROWID, EVENT_KEY,")) return sql(statement);
    assert.doesNotMatch(statement, / OR /);
    const rows = db.prepare(statement).all().map(row => ({ [name]: { ...row, ROWID: String(row.ROWID),
      ATTEMPT_COUNT: String(row.ATTEMPT_COUNT) } }));
    script.readback?.(rows);
    return rows;
  } });
  app.datastore = () => assert.fail("The strict query reader must not fetch column metadata");
  access.readMetadata = async request => {
    assert.equal(request.table, name);
    const result = columns.map(column_name => ({ column_name, is_mandatory: true, is_unique: column_name === "EVENT_KEY" }));
    script.metadata?.(result);
    return { ...request, columns: result, observedAt: f.current.ms, active: true, metadataOnly: true };
  };
  const writer = { config: app.config, credential: user(), datastore: () => ({ table(identifier) {
    assert.equal(identifier, name);
    return { identifier, requester };
  } }) };
  const requester = insertTransport(writer, db, name, columns, script);
  const stage = await x.create().read();
  const signTicket = ticket => sign(null, claimMessage(ticket), privateKey).toString("hex");
  const begin = async () => {
    const { ticket, claim } = await openTelnyxClaim(options, host, access, writer, stage.fingerprint);
    const signature = signTicket(ticket);
    return { ticket, signature, claim, send: () => claim(signature),
      recover: (original = ticket) => reconcileTelnyxClaim(options, host, access, original, signature) };
  };
  return { ...x, access, writer, begin, db, stage };
}

async function claimedProposal(t) {
  const { readClaimedTelnyxConfiguration } = require("./private-telnyx-inactive");
  const x = await claimFixture(t);
  const { ticket, signature, send } = await x.begin();
  const { rowId } = await send();
  x.script.archivedRowId = rowId;
  const archive = { ticket, signature, rowId };
  x.writer.credential = null;
  x.script.queries.length = 0;
  return { ...x, archive, project: (...extra) =>
    readClaimedTelnyxConfiguration(x.options, x.host, x.access, archive, ...extra) };
}

test("claimed Telnyx proposal projects the exact inactive schema under a fresh read after expiry", async t => {
  const { configurationSnapshotFingerprint } =
    require("../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/approval-control");
  const { f, stage, project, archive, host, script, create, db } = await claimedProposal(t);
  await assert.rejects(create().read(), telnyxHold);
  const result = await project();
  const { configurationRow: row } = result;
  assert.deepEqual(row, {
    CONFIGURATION_VERSION_ID: stage.configurationVersionId, DEPLOYMENT_ID: stage.deploymentId,
    CONFIGURATION_VERSION: stage.configurationVersionId, CONFIGURATION_JSON: stage.configurationJson,
    ENGAGEMENT_TYPE: "free_test", CAPABILITY_PROFILE: "call_gap_monitor_v1", PLAN_TIER: stage.planTier,
    DEPLOYMENT_STATUS: "Not Started", GO_LIVE_APPROVAL_STATUS: "Not Ready", LIMIT_POLICY: stage.limitPolicy,
    BILLING_MODE: "none", NUMBER_OWNERSHIP: "unassigned", ENVIRONMENT: "development",
    STATUS: "Inactive", APPROVAL_STATUS: "Not Ready", SOURCE_REVISION: stage.sourceRevision,
    SOURCE_ENVIRONMENT: "development", CREATED_AT: new Date(archive.ticket.issuedAt).toISOString(), ACTIVATED_AT: null,
  });
  assert.deepEqual(result, { status: "inactive_configuration_projected", claimRowId: archive.rowId,
    proposal: stage.fingerprint, configurationRow: row, configurationFingerprint: configurationSnapshotFingerprint(row),
    approved: false, active: false, providerVerified: false, deploymentAuthorized: false, manualTransitionPending: true });
  assert.ok(Object.isFrozen(row) && Object.isFrozen(result));
  f.current.ms += 120_000;
  assert.ok(f.current.ms > archive.ticket.expiresAt);
  await assert.rejects(project(), telnyxHold);
  Object.assign(host.grants, { reviewedAt: new Date(f.current.ms).toISOString(),
    expiresAt: new Date(f.current.ms + 60_000).toISOString() });
  await assert.rejects(project(), telnyxHold);
  Object.assign(f.state.staging, { issuedAt: f.current.ms, expiresAt: f.current.ms + 30_000 });
  assert.deepEqual(await project(), result);
  assert.equal(script.posts, 1);
  assert.equal(f.state.writes.length, 1);
  assert.equal(f.state.live.deal.Deployment_Record_ID, null);
  for (const table of ["RevenueDeskConfigurationVersions", "RevenueDeskDeployments"]) {
    assert.equal(db.prepare("SELECT COUNT(*) n FROM " + table).get().n, 0);
  }
});

test("claimed Telnyx proposal rejects any second ownership row or replaced physical claim", async t => {
  const { configurationDeploymentId } =
    require("../../revenue-desk-call-runtime/functions/revenue_desk_route_control/lib/configuration-staging-service");
  const { stage, project, db, archive, script } = await claimedProposal(t);
  const legacy = configurationDeploymentId(dealId, stage.journeyId);
  for (const [table, column, key] of [
    ["EventReceipts", "DEPLOYMENT_ID", legacy],
    ["EventReceipts", "DEPLOYMENT_ID", stage.deploymentId],
    ["EventReceipts", "CONFIGURATION_VERSION_ID", stage.configurationVersionId],
    ["ConfigurationVersions", "DEPLOYMENT_ID", legacy],
    ["ConfigurationVersions", "CONFIGURATION_VERSION_ID", stage.configurationVersionId],
    ["Deployments", "DEPLOYMENT_KEY", stage.deploymentKey],
    ["Deployments", "ACTIVE_CONFIGURATION_VERSION_ID", stage.configurationVersionId],
  ]) {
    db.exec("SAVEPOINT extra");
    db.prepare("INSERT INTO RevenueDesk" + table + " (" + column + ") VALUES (?)").run(key);
    await assert.rejects(project(), telnyxHold);
    db.exec("ROLLBACK TO extra; RELEASE extra");
  }
  script.readback = rows => rows.push(rows[0]);
  await assert.rejects(project(), telnyxHold);
  delete script.readback;
  db.exec("UPDATE RevenueDeskEventReceipts SET ROWID=88");
  await assert.rejects(project(), telnyxHold);
  archive.rowId = "88";
  await assert.rejects(project(), telnyxHold);
  assert.equal(script.posts, 1);
});

test("claimed Telnyx proposal requires current grants, original tenant and unmodified signed evidence", async t => {
  for (const change of [
    x => { x.archive.signature = "a".repeat(128); },
    x => { x.options.pinned.organizationHash = "c".repeat(64); },
    x => { x.host.grants.form1_reader.scopes.pop(); },
    x => { x.host.grants.form2_reader.scopes.pop(); },
    x => { x.host.review.callbackExpectation = "Other handling."; },
    x => { x.form1.rows[0].REVOKED_AT = modified; },
    x => { x.f.rows.Proofs[0].STATUS = "verified"; },
    x => { x.script.authority = observed => { delete observed.readerSelectOnly; }; },
    x => { x.script.authority = observed => { observed.writerDisabled = false; }; },
    x => { x.script.authority = observed => { observed.active = x.script.queries.length < 4; }; },
    x => { x.script.read = (sql, i) => { if (i === 4) x.f.state.staging.revoked = true; return []; }; },
  ]) {
    const x = await claimedProposal(t);
    change(x);
    await assert.rejects(x.project(), telnyxHold);
    assert.equal(x.script.posts, 1);
    assert.equal(x.f.state.writes.length, 1);
  }
});

const versionHold = /^Error: Inactive configuration held\. Reconcile without another insert\.$/;

async function configurationFixture(t) {
  const { openTelnyxConfiguration, reconcileTelnyxConfiguration, configurationMessage } =
    require("./private-telnyx-claim");
  const { generateKeyPairSync, sign } = require("node:crypto");
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const hash = value => createHash("sha256").update(value).digest("hex");
  const x = await claimedProposal(t);
  const { db, host, f, options, access: original, archive } = x;
  const { app, checkRuntime } = host;
  const expected = await x.project();
  const name = "RevenueDeskConfigurationVersions";
  const columns = require("../../revenue-desk-call-runtime/config/datastore-schema.json")
    .tables.find(table => table.api_name === name).columns;
  const keys = columns.map(c => c.api_name);
  for (const key of keys) {
    if (!["DEPLOYMENT_ID", "CONFIGURATION_VERSION_ID"].includes(key)) db.exec("ALTER TABLE " + name + " ADD " + key);
  }
  db.exec("CREATE UNIQUE INDEX version_key ON " + name + " (CONFIGURATION_VERSION_ID)");
  const script = { archivedVersionRowId: null };
  const sql = app.zcql().executeZCQLQuery;
  app.zcql = () => ({ async executeZCQLQuery(statement) {
    if (!statement.includes(" FROM " + name + " ") || !statement.endsWith(" LIMIT 2")) return sql(statement);
    const result = db.prepare(statement).all().map(input => {
      const { rowid, ...row } = input;
      return { [name]: { ...row, ROWID: String(rowid) } };
    });
    if (statement.startsWith("SELECT ROWID, ")) {
      assert.match(statement, / AND ACTIVATED_AT IS NULL LIMIT 2$/);
      script.readback?.(result);
    }
    return result;
  } });
  async function readMetadata(request) {
    assert.equal(request.table, name);
    const fields = columns.map(c => ({ column_name: c.api_name, table_id: "775",
      is_mandatory: c.mandatory, is_unique: c.unique, data_type: c.type.replace("_", " "),
      ...(c.api_name === "CONFIGURATION_JSON" ? { audit_consent: true } : {}),
      max_length: String(c.max_length) }));
    // Development lists system columns first. Never infer the key or
    // encrypted field from the order of the provider's metadata.
    fields.unshift(...["ROWID", "CREATORID", "CREATEDTIME", "MODIFIEDTIME"]
      .map(column_name => ({ column_name, table_id: "775", is_unique: false })));
    const response = { ...request, columns: fields, observedAt: f.current.ms, active: true, metadataOnly: true };
    script.metadata?.(fields, response);
    return response;
  }
  const access = { ownerKey: publicKey, tableHash: hash("775"), readMetadata, storage: {
    readerHash: original.storage.readerHash, writerHash: hash("configuration writer"),
    inventoryHash: hash("configuration grants"), keyHash: hash(publicKey.export({ type: "spki", format: "der" })),
  }, async readAccess(request) {
    assert.deepEqual(Object.keys(request).sort(), ["action", "challenge", "mode", "scope"]);
    const result = { ...request, observedAt: f.current.ms, storage: structuredClone(access.storage),
      tableHash: access.tableHash, archivedVersionRowId: script.archivedVersionRowId, ...script.approved,
      claimRowId: archive.rowId, active: true, readerSelectOnly: true, writerInsertOnly: true,
      exclusiveWriter: true, singleAttempt: true, routeInactive: true };
    if (request.mode === "recover" || request.mode === "review") result.writerDisabled = true;
    script.authority?.(result);
    return result;
  } };
  const writer = { config: app.config, credential: { ...app.credential }, datastore: () => ({ table(identifier) {
    assert.equal(identifier, name);
    return { identifier, requester };
  } }) };
  const requester = insertTransport(writer, db, name, keys, script);
  async function begin() {
    const { ticket, store } = await openTelnyxConfiguration(options, host, original, archive, access, writer);
    const signature = sign(null, configurationMessage(ticket), privateKey).toString("hex");
    script.approved ??= { attempt: ticket.attempt, signatureHash: hash(Buffer.from(signature, "hex")) };
    return { ticket, signature, store, send: () => store(signature), recover: (copy = ticket) =>
      reconcileTelnyxConfiguration(options, { app, checkRuntime }, original, archive, access, copy, signature) };
  }
  return { ...x, version: script, versionAccess: access, versionWriter: writer, begin, expected };
}

async function storedConfiguration(t) {
  const { reviewStoredTelnyxConfiguration } = require("./private-telnyx-inactive");
  const x = await configurationFixture(t);
  const operation = await x.begin();
  const saved = await operation.send();
  x.version.archivedVersionRowId = saved.configurationRowId;
  x.versionWriter.credential = null;
  const verify = (...extra) => reviewStoredTelnyxConfiguration(x.options, x.host, x.access,
    x.archive, x.versionAccess, operation.ticket, operation.signature, ...extra);
  return { ...x, operation, saved, verify };
}

test("stored Telnyx version requires current assisted evidence even after storage recovery", async t => {
  const { f, host, version, form1, reads, verify, saved, db, project, create, operation, script } =
    await storedConfiguration(t);
  const expected = { ...saved, status: "inactive_configuration_revalidated" };
  const counts = [form1.reads, reads.length];
  const observed = await verify();
  assert.deepEqual(observed, expected);
  assert.ok(Object.isFrozen(observed));
  assert.deepEqual([form1.reads - counts[0], reads.length - counts[1]], [4, 18]);
  await assert.rejects(verify(saved.configurationRowId), telnyxHold);
  await assert.rejects(create().read(), telnyxHold);
  await assert.rejects(project(), telnyxHold);
  f.current.ms += 120_000;
  assert.ok(f.current.ms > operation.ticket.expiresAt);
  assert.deepEqual(await operation.recover(), saved);
  await assert.rejects(verify(), telnyxHold);
  Object.assign(host.grants, { reviewedAt: new Date(f.current.ms).toISOString(),
    expiresAt: new Date(f.current.ms + 60_000).toISOString() });
  await assert.rejects(verify(), telnyxHold);
  Object.assign(f.state.staging, { issuedAt: f.current.ms, expiresAt: f.current.ms + 30_000 });
  assert.deepEqual(await verify(), expected);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM RevenueDeskDeployments").get().n, 0);
  assert.deepEqual([script.posts, version.posts, f.state.writes.length], [1, 1, 1]);
  assert.equal(f.state.live.deal.Deployment_Record_ID, null);
});

test("stored Telnyx version rejects changed authorization, CRM dependencies or physical owners", async t => {
  const { configurationDeploymentId } =
    require("../../revenue-desk-call-runtime/functions/revenue_desk_route_control/lib/configuration-staging-service");
  for (const [name, change] of Object.entries({
    "missing version archive": x => { x.version.archivedVersionRowId = null; },
    "missing claim archive": x => { x.script.archivedRowId = null; },
    "version writer enabled": x => { x.version.authority = result => { result.writerDisabled = false; }; },
    "claim writer enabled": x => { x.script.authority = result => { result.writerDisabled = false; }; },
    "signature replaced": x => { x.operation.signature = "0".repeat(128); },
    "withdrawn staging": x => { x.f.state.staging.revoked = true; },
    "Form 1 revoked": x => { x.form1.rows[0].REVOKED_AT = modified; },
    "Lead changed": x => { x.conversion.dealId = contactId; },
    "linked record changed": x => { x.f.state.live.contact.Decision_Authority = "Changed"; },
    "Deal advanced": x => { x.f.state.live.deal.Stage = "Test Authorized"; },
    "changed review": x => { x.host.review.callbackExpectation = "Changed office instruction."; },
    "configuration replaced": x => { x.db.exec("UPDATE RevenueDeskConfigurationVersions SET ROWID=21"); },
    "claim replaced": x => { x.db.exec("UPDATE RevenueDeskEventReceipts SET ROWID=38"); },
    "activated": x => { x.db.exec("UPDATE RevenueDeskConfigurationVersions SET ACTIVATED_AT='earlier'"); },
    "other provider": x => {
      x.db.prepare("INSERT INTO RevenueDeskConfigurationVersions (DEPLOYMENT_ID) VALUES (?)")
        .run(configurationDeploymentId(dealId, x.stage.journeyId));
    },
    "deployment exists": x => {
      x.db.prepare("INSERT INTO RevenueDeskDeployments (DEPLOYMENT_KEY) VALUES (?)").run(x.stage.deploymentKey);
    },
  })) {
    await t.test(name, async child => {
      const x = await storedConfiguration(child);
      change(x);
      await assert.rejects(x.verify(), telnyxHold);
      assert.deepEqual([x.script.posts, x.version.posts, x.f.state.writes.length], [1, 1, 1]);
    });
  }
});

test("stored Telnyx version rechecks current authority and owners after the last approval observation", async t => {
  for (const fault of ["withdrawn", "expired", "different ticket", "activated", "deployment", "duplicate",
    "Deal advanced", "Form 1 revoked", "claim replaced", "claim deployment", "claim revocation"]) {
    await t.test(fault, async child => {
      const x = await storedConfiguration(child);
      let observations = 0;
      const claim = fault.startsWith("claim ");
      const last = claim ? 12 : 4;
      const authority = claim ? x.script : x.version;
      authority.authority = state => {
        if (state.mode !== "review" || ++observations !== last) return;
        if (fault === "claim replaced") x.db.exec("UPDATE RevenueDeskEventReceipts SET ROWID=38");
        if (fault === "claim revocation") x.f.state.staging.revoked = true;
        if (fault === "Deal advanced") x.f.state.live.deal.Stage = "Test Authorized";
        if (fault === "Form 1 revoked") x.form1.rows[0].REVOKED_AT = modified;
        if (fault === "withdrawn") x.f.state.staging.revoked = true;
        if (fault === "expired") x.f.current.ms = x.f.state.staging.expiresAt;
        if (fault === "different ticket") x.f.state.staging.expiresAt++;
        if (fault === "activated") x.db.exec("UPDATE RevenueDeskConfigurationVersions SET ACTIVATED_AT='changed'");
        if (fault === "deployment" || fault === "claim deployment") {
          x.db.prepare("INSERT INTO RevenueDeskDeployments (DEPLOYMENT_KEY) VALUES (?)").run(x.stage.deploymentKey);
        }
        if (fault === "duplicate") {
          x.db.prepare("INSERT INTO RevenueDeskConfigurationVersions (DEPLOYMENT_ID) VALUES (?)")
            .run(x.stage.deploymentId);
        }
      };
      await assert.rejects(x.verify(), telnyxHold);
      assert.equal(observations, last);
      assert.deepEqual([x.script.posts, x.version.posts, x.f.state.writes.length], [1, 1, 1]);
    });
  }
});

test("Telnyx version stores the exact inactive row once and recovers after expiry without a writer", async t => {
  const { version, expected, f, begin, script, db, versionWriter, options } = await configurationFixture(t);
  version.lost = true;
  const operation = await begin();
  const pending = operation.send();
  await assert.rejects(operation.send(), versionHold);
  const result = await pending;
  version.archivedVersionRowId = result.configurationRowId;
  assert.deepEqual(result, { status: "inactive_configuration_verified", claimRowId: expected.claimRowId,
    configurationRowId: "1", configurationFingerprint: expected.configurationFingerprint,
    approved: false, active: false, providerVerified: false, deploymentAuthorized: false, manualTransitionPending: true });
  assert.equal(version.posts, 1);
  const [{ row, scope, type, path }] = version.inserts;
  assert.deepEqual(row, expected.configurationRow);
  assert.deepEqual([scope, type, path], ["user", "raw", "/table/RevenueDeskConfigurationVersions/row"]);
  await assert.rejects(begin(), versionHold);
  f.current.ms += 120_000;
  versionWriter.credential = null;
  options.readStagingAuthority = assert.fail;
  version.authority = state => { state.writerDisabled = false; };
  await assert.rejects(operation.recover(), versionHold);
  delete version.authority;
  assert.deepEqual(await operation.recover(), result);
  await assert.rejects(operation.recover({ ...operation.ticket, attempt: "changed" }), versionHold);
  db.exec("UPDATE RevenueDeskConfigurationVersions SET ACTIVATED_AT='unexpected'");
  await assert.rejects(operation.recover(), versionHold);
  db.exec("UPDATE RevenueDeskConfigurationVersions SET ACTIVATED_AT=NULL");
  db.exec("UPDATE RevenueDeskConfigurationVersions SET ROWID=22");
  await assert.rejects(operation.recover(), versionHold);
  assert.deepEqual([script.posts, f.state.writes.length, version.posts], [1, 1, 1]);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM RevenueDeskDeployments").get().n, 0);
});

test("Telnyx version requires explicit audit consent for encrypted configuration storage", async t => {
  for (const value of [false, undefined, "true"]) {
    const { version, begin } = await configurationFixture(t);
    const attempt = await begin();
    version.metadata = fields => {
      const field = fields.find(c => c.column_name === "CONFIGURATION_JSON");
      if (value === undefined) delete field.audit_consent;
      else field.audit_consent = value;
    };
    await assert.rejects(attempt.send(), versionHold);
    assert.equal(version.posts, 0);
  }
});

test("Telnyx version rejects mutation or activation immediately after the first exact read", async t => {
  for (const mutation of ["CONFIGURATION_JSON=CONFIGURATION_JSON || ' '", "ACTIVATED_AT='unexpected'"]) {
    const { db, version, begin } = await configurationFixture(t);
    const operation = await begin();
    let exactReads = 0;
    version.readback = () => {
      if (++exactReads === 1) db.exec("UPDATE RevenueDeskConfigurationVersions SET " + mutation);
    };
    await assert.rejects(operation.send(), versionHold);
    assert.equal(exactReads, 2);
    await assert.rejects(operation.recover(), versionHold);
    assert.equal(version.posts, 1);
  }
});

test("Telnyx version can first verify after restart and must retain that physical ID thereafter", async t => {
  const { db, version, begin } = await configurationFixture(t);
  const operation = await begin();
  version.readback = () => { throw new Error("Synthetic interrupted read"); };
  await assert.rejects(operation.send(), versionHold);
  delete version.readback;
  const result = await operation.recover();
  version.archivedVersionRowId = result.configurationRowId;
  assert.deepEqual(await operation.recover(), result);
  db.exec("UPDATE RevenueDeskConfigurationVersions SET ROWID=22");
  await assert.rejects(operation.recover(), versionHold);
  assert.equal(version.posts, 1);
});

test("Telnyx version admits only the independently archived attempt even with two signed workers", async t => {
  const { begin, version } = await configurationFixture(t);
  const first = await begin(), other = await begin(), replay = await begin();
  await assert.rejects(replay.store(first.signature), versionHold);
  const settled = await Promise.allSettled([first.send(), other.send()]);
  assert.deepEqual(settled.map(result => result.status), ["fulfilled", "rejected"]);
  await assert.rejects(other.recover(), versionHold);
  assert.equal(version.posts, 1);
});

test("Telnyx version rejects schema drift, changed evidence and unverified roles before the POST", async t => {
  const column = (fields, name) => fields.find(field => field.column_name === name);
  for (const change of [
    x => { x.version.metadata = (_, state) => { state.challenge = "replay"; }; },
    x => { x.version.metadata = (_, state) => { state.metadataOnly = false; }; },
    x => { x.version.metadata = (_, state) => { state.projectHash = "0".repeat(64); }; },
    x => { x.version.metadata = fields => { column(fields, "CONFIGURATION_VERSION_ID").is_unique = false; }; },
    x => { x.version.metadata = fields => { column(fields, "CONFIGURATION_JSON").data_type = "varchar"; }; },
    x => { x.version.metadata = fields => { column(fields, "CONFIGURATION_VERSION").default_value = "Unexpected"; }; },
    x => { x.version.metadata = fields => { column(fields, "CREATORID").table_id = "991"; }; },
    x => { x.version.authority = state => { state.exclusiveWriter = false; }; },
    x => { x.versionWriter.credential = x.host.app.credential; },
    x => { x.f.rows.Proofs[0].STATUS = "verified"; },
    x => { x.form1.rows[0].REVOKED_AT = modified; },
  ]) {
    const x = await configurationFixture(t);
    const attempt = await x.begin();
    change(x);
    await assert.rejects(attempt.send(), versionHold);
    await assert.rejects(attempt.send(), versionHold);
    assert.equal(x.version.posts, 0);
  }
});

test("Telnyx version withholds bytes on withdrawal, changed claim or competing deployment during SDK login", async t => {
  for (const change of [
    x => { x.f.state.staging.revoked = true; },
    x => { x.version.approved.signatureHash = "0".repeat(64); },
    x => { x.script.archivedRowId = "591"; },
    x => { x.db.exec("UPDATE RevenueDeskEventReceipts SET STATUS='Lost'"); },
    x => { x.db.prepare("INSERT INTO RevenueDeskDeployments (DEPLOYMENT_KEY) VALUES (?)").run(x.stage.deploymentKey); },
  ]) {
    const x = await configurationFixture(t);
    const attempt = await x.begin();
    x.version.beforeBody = () => change(x);
    await assert.rejects(attempt.send(), versionHold);
    assert.deepEqual([x.version.posts, x.version.inserts.length], [1, 0]);
  }
});

test("Telnyx version times out without retrying or releasing a late SDK body", async t => {
  const { begin, version } = await configurationFixture(t);
  const attempt = await begin();
  const gate = Promise.withResolvers();
  version.finished = Promise.withResolvers();
  version.beforeBody = () => gate.promise;
  await assert.rejects(attempt.send(), versionHold);
  gate.resolve();
  const { withOperationTimeout } = require("../functions/revenue_leak_test_setup_form/lib/operation-timeout");
  assert.equal(await withOperationTimeout(() => version.finished.promise, 2000), 0);
  await assert.rejects(attempt.send(), versionHold);
  await assert.rejects(attempt.recover(), versionHold);
  assert.equal(version.posts, 1);
});

test("Telnyx version holds missing, ambiguous and altered readback without another insert", async t => {
  for (const change of [
    s => { s.drop = true; },
    s => { s.readback = rows => rows.push(rows[0]); },
    s => { s.readback = rows => { delete rows[0].RevenueDeskConfigurationVersions.CREATED_AT; }; },
    s => { s.readback = rows => { rows[0].RevenueDeskConfigurationVersions.ACTIVATED_AT = null; }; },
    s => { s.readback = rows => { rows[0].RevenueDeskConfigurationVersions.CONFIGURATION_JSON += " "; }; },
  ]) {
    const { version, begin } = await configurationFixture(t);
    const attempt = await begin();
    change(version);
    await assert.rejects(attempt.send(), versionHold);
    await assert.rejects(attempt.recover(), versionHold);
    await assert.rejects(attempt.send(), versionHold);
    assert.equal(version.posts, 1);
  }
});

test("Telnyx claim verifies its own lost response, retains a minimal row and reconciles after expiry", async t => {
  const { f, stage, begin, script, db } = await claimFixture(t);
  script.lost = true;
  const attempt = await begin();
  const result = await attempt.send();
  assert.deepEqual(result, { status: "inactive_claim_verified", rowId: "1", proposal: stage.fingerprint,
    approved: false, active: false, deploymentAuthorized: false });
  const [{ row, method, path, scope, type, bytes, length }] = script.inserts;
  assert.deepEqual({ method, path, scope, type, length }, { method: "POST", path: "/table/RevenueDeskEventReceipts/row",
    scope: "user", type: "raw", length: String(bytes) });
  assert.equal(row.EVENT_KEY, stage.claimKey);
  assert.equal(row.CONFIGURATION_VERSION_ID, stage.configurationVersionId);
  assert.equal(row.DEPLOYMENT_ID, stage.deploymentId);
  assert.equal(row.EVENT_DATA_JSON, JSON.stringify({ proposal: stage.fingerprint, attempt: attempt.ticket.attempt }));
  assert.equal(JSON.stringify(row).includes(attempt.signature), false);
  await assert.rejects(attempt.send(), claimHold);
  await assert.rejects(begin(), claimHold);
  f.current.ms += 120_000;
  assert.deepEqual(await attempt.recover(), result);
  await assert.rejects(attempt.recover({ ...attempt.ticket, proposal: "c".repeat(64) }), claimHold);
  db.exec("UPDATE RevenueDeskEventReceipts SET STATUS = 'Completed'");
  await assert.rejects(attempt.recover(), claimHold);
  assert.equal(script.posts, 1);
  assert.equal(f.state.writes.length, 1);
  assert.equal(f.state.live.deal.Deployment_Record_ID, null);
});

test("Telnyx claim ties a simultaneous winner to one attempt on the shared provider key", async t => {
  const { begin, script, db } = await claimFixture(t);
  const left = await begin(), right = await begin();
  const gate = Promise.withResolvers();
  script.beforeBody = async () => {
    if (script.posts === 2) gate.resolve();
    await gate.promise;
  };
  const results = await Promise.allSettled([left.send(), right.send()]);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  assert.equal(script.posts, 2);
  assert.equal(script.inserts.length, 2);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM RevenueDeskEventReceipts").get().n, 1);
  const winner = results.findIndex(r => r.status === "fulfilled");
  await assert.rejects([left, right][1 - winner].recover(), claimHold);
  assert.deepEqual(await [left, right][winner].recover(), results[winner].value);
  assert.equal(script.posts, 2);
});

test("Telnyx claim rejects a replayed signature, bad roles, evidence drift and a competing legacy claim", async t => {
  const { begin, f, script, db, stage, writer, host, options } = await claimFixture(t);
  const first = await begin(), second = await begin();
  await assert.rejects(second.claim(first.signature), claimHold);
  await assert.rejects(second.send(), claimHold);
  script.metadata = columns => { columns[0].is_unique = false; };
  await assert.rejects(first.send(), claimHold);
  delete script.metadata;
  for (const change of [
    x => { x.challenge = "wrong"; }, x => { x.active = false; }, x => { x.singleAttempt = false; },
    x => { x.storage.writerHash = x.storage.readerHash; }, x => { x.routeInactive = false; },
  ]) {
    const attempt = await begin();
    script.authority = change;
    await assert.rejects(attempt.send(), claimHold);
    delete script.authority;
  }
  const original = writer.credential;
  writer.credential = host.app.credential;
  await assert.rejects(begin(), claimHold);
  writer.credential = original;
  writer.credential.strictScope = false;
  await assert.rejects(begin(), claimHold);
  writer.credential.strictScope = true;
  const changed = await begin();
  f.state.staging.revoked = true;
  await assert.rejects(changed.send(), claimHold);
  f.state.staging.revoked = false;
  const drift = await begin();
  const revision = options.config.sourceRevision;
  options.config.sourceRevision = "a".repeat(40);
  await assert.rejects(drift.send(), claimHold);
  options.config.sourceRevision = revision;
  const legacy = await begin();
  db.prepare("INSERT INTO RevenueDeskEventReceipts (EVENT_KEY) VALUES (?)").run(stage.claimKey);
  await assert.rejects(legacy.send(), claimHold);
  await assert.rejects(legacy.recover(), claimHold);
  assert.equal(script.posts, 0);
});

test("Telnyx claim does not repeat an unobserved insert or accept a partial or conflicting row", async t => {
  for (const change of [
    s => { s.drop = true; },
    s => { s.readback = rows => rows.push(rows[0]); },
    s => { s.readback = rows => { delete rows[0].RevenueDeskEventReceipts.EVENT_DATA_JSON; }; },
    s => { s.readback = rows => { rows[0].RevenueDeskEventReceipts.ATTEMPT_COUNT = "01"; }; },
    s => { s.readback = rows => { rows[0].RevenueDeskEventReceipts.PAYLOAD_FINGERPRINT = "b".repeat(64); }; },
  ]) {
    const { begin, script } = await claimFixture(t);
    change(script);
    const attempt = await begin();
    await assert.rejects(attempt.send(), claimHold);
    await assert.rejects(attempt.send(), claimHold);
    await assert.rejects(attempt.recover(), claimHold);
    assert.equal(script.posts, 1);
  }
});

test("Telnyx claim withholds the body on late withdrawal, ticket replacement, drift or expiry", async t => {
  for (const change of [
    x => { x.f.current.ms += 60_000; },
    x => { x.f.state.staging.revoked = true; },
    x => { x.f.state.staging.expiresAt++; },
    x => { x.host.review.callbackExpectation = "Changed expectation."; },
    x => { x.writer.credential.strictScope = false; },
    x => { x.host.connectionApp.credential.strictScope = false; },
    x => { x.script.authority = response => { response.active = false; }; },
  ]) {
    const x = await claimFixture(t);
    const attempt = await x.begin();
    x.script.beforeBody = () => change(x);
    await assert.rejects(attempt.send(), claimHold);
    assert.equal(x.script.inserts.length, 0);
    assert.equal(x.script.posts, 1);
  }
});

test("Telnyx claim timeout ends a late SDK pipe and a stalled staging check without sending or retrying", async t => {
  for (const delay of ["login", "staging"]) {
    const { begin, script, options } = await claimFixture(t);
    const pending = Promise.withResolvers();
    const readAuthority = options.readStagingAuthority;
    let reads = 0;
    options.readStagingAuthority = challenge =>
      delay === "staging" && script.posts ? pending.promise : readAuthority(challenge);
    script.finished = Promise.withResolvers();
    script.readback = () => { reads++; };
    if (delay === "login") script.beforeBody = () => pending.promise;
    const attempt = await begin();
    await assert.rejects(attempt.send(), claimHold);
    assert.equal(reads, 1);
    if (delay === "login") pending.resolve();
    const { withOperationTimeout } = require("../functions/revenue_leak_test_setup_form/lib/operation-timeout");
    assert.equal(await withOperationTimeout(() => script.finished.promise, 2000), 0);
    await assert.rejects(attempt.send(), claimHold);
    await assert.rejects(attempt.recover(), claimHold);
    assert.equal(reads, 2);
    assert.equal(script.inserts.length, 0);
    assert.equal(script.posts, 1);
  }
});

test("single-use only prepares inactive Voice from the actual unchanged related records and V3 write order", async t => {
  const { prepareFreeTestConfiguration } =
    require("../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/free-test-preparation");
  const f = await singleFixture(t);
  const { run, review, conversion, form1 } = inactivePreparation(f);
  await assert.rejects(run, unavailable);
  assert.equal(form1.reads, 0);
  f.state.onDecisionRead = () => {
    if (f.rows.Sessions[0].STATUS === "submitted" && f.rows.Receipts[0].STATUS === "processing") {
      f.current.ms += 15;
    }
  };
  await f.commit();
  const result = await run();
  assert.equal(result.status, "prepared_local_only", result.unresolved?.join(","));
  assert.equal(form1.reads, 2);
  assert.deepEqual(result.unresolved, []);
  assert.equal(result.deploymentAuthorized, false);
  assert.equal(result.providerVerified, false);
  assert.equal(result.candidate.approved, false);
  assert.equal(result.candidate.notificationRecipient.approved, false);
  assert.equal(result.candidate.crmDealId, dealId);
  assert.equal(result.candidate.setupFormSubmissionId, f.state.live.deal.Setup_Form_Submission_ID);
  assert.equal(f.state.writes.length, 1);
  const { bundle } = f.journal.events[1].body;
  assert.ok(Date.parse(bundle.submission.SUCCEEDED_AT) > Date.parse(bundle.session.SUBMITTED_AT));
  // Neither an extra argument nor a serialized flag can change ordinary preparation.
  const crm = structuredClone(f.state.live);
  const input = { classification: "private-preparation", crm, review, singleUse: true, evidence: {
    ...structuredClone(bundle), capturedAt: new Date(f.current.ms).toISOString(),
    nativeConversion: { leadId: conversion.originalLeadId, accountId, contactId, dealId,
      intakeSubmissionId: conversion.journeyId },
    recordVersions: { contact: modified, account: modified, deal: crm.deal.Modified_Time } } };
  const ordinary = () => prepareFreeTestConfiguration(input, { now: f.current.ms, singleUse: true }, true);
  assert.deepEqual(ordinary().unresolved, ["SUBMISSION_EVIDENCE_INCOMPLETE"]);
  input.evidence.session.SUBMITTED_AT = input.evidence.submission.SUCCEEDED_AT;
  assert.deepEqual(ordinary().unresolved, ["SUBMISSION_EVIDENCE_INCOMPLETE"]);
  // The ordinary contract still requires all three Composite record versions.
  Object.assign(input.evidence.submission, { STATUS: "succeeded", LAST_OUTCOME: "succeeded" });
  assert.deepEqual(ordinary().unresolved, ["RECORD_VERSION_MISMATCH"]);
});

test("single-use inactive preparation requires one consumed assisted Form 1 before native conversion", async t => {
  const f = await singleFixture(t);
  await f.commit();
  const late = new Date(Date.parse(modified) + 1).toISOString();
  for (const change of [
    rows => rows.pop(),
    rows => rows.push({ ...rows[0], ROWID: "72" }),
    rows => rows[0].STATUS = "issued",
    rows => delete rows[0].REVOKED_AT,
    rows => rows[0].REVOKED_AT = late,
    rows => rows[0].CRM_LEAD_ID = "1000000002",
    rows => rows[0].INTAKE_SUBMISSION_ID = "another-journey",
    rows => rows[0].CRM_ORGANIZATION_HASH = "f".repeat(64),
    rows => rows[0].FORM_IDENTITY_HASH = "e".repeat(64),
    rows => Object.assign(rows[0], { CONSUMED_AT: late, UPDATED_AT: late }),
  ]) {
    const { run, form1 } = inactivePreparation(f);
    change(form1.rows);
    await assert.rejects(run, unavailable);
    assert.equal(form1.reads, 1);
  }
  const { run, conversion } = inactivePreparation(f);
  conversion.convertedAt = new Date(Date.parse(modified) - 180_000).toISOString();
  await assert.rejects(run, unavailable);
  conversion.convertedAt = new Date(Date.parse(f.rows.Sessions[0].VERIFIED_AT) + 1).toISOString();
  await assert.rejects(run, unavailable);
  conversion.convertedAt = modified;
  delete f.options.queryAssistedForm1;
  await assert.rejects(run, unavailable);
  assert.equal(f.state.writes.length, 1);
});

test("single-use rejects a stable replacement Form 1 receipt before native conversion", async t => {
  const f = await singleFixture(t);
  await f.commit();
  let conversions = 0;
  for (const change of [{ ROWID: "72" }, { SUBMISSION_FINGERPRINT: "a".repeat(64) },
    { SUBMISSION_CLAIM_ID: "10000000-0000-4000-8000-000000000003" }, { FORM_IDENTITY_HASH: "e".repeat(64) },
    { SOURCE_REVISION: "a".repeat(40), CONFIGURATION_REVISION: "a".repeat(40) }]) {
    const { run, form1 } = inactivePreparation(f, () => { conversions++; });
    const row = Object.assign(form1.rows[0], change);
    f.options.config.form1DestinationSha256 = row.FORM_IDENTITY_HASH;
    await assert.rejects(run, unavailable);
    assert.equal(form1.reads, 1);
  }
  // Even a matching replacement pin cannot reuse the previous decision.
  const { run, form1 } = inactivePreparation(f, () => { conversions++; });
  form1.rows[0].ROWID = "72";
  f.options.pinned.form1ReceiptDigest = require("./private-voice-evidence").assistedForm1Digest(
    form1.rows[0], f.options.config.form2WorkflowHmacMaterial);
  await assert.rejects(run, unavailable);
  assert.equal(form1.reads, 0);
  assert.equal(conversions, 0);
  assert.equal(f.state.writes.length, 1);
});

test("single-use inactive preparation rejects replacement Form 1 evidence during conversion", async t => {
  const f = await singleFixture(t);
  await f.commit();
  for (const change of [{ ROWID: "72" }, { SUBMISSION_FINGERPRINT: "a".repeat(64) },
    { SUBMISSION_CLAIM_ID: "10000000-0000-4000-8000-000000000003" },
    { SOURCE_REVISION: "a".repeat(40), CONFIGURATION_REVISION: "a".repeat(40) }]) {
    const { run, form1 } = inactivePreparation(f, (_, evidence) => Object.assign(evidence.rows[0], change));
    await assert.rejects(run, unavailable);
    assert.equal(form1.reads, 2);
  }
  assert.equal(f.state.writes.length, 1);
});

test("single-use inactive preparation denies foreign conversion, revocation or manual transition during read", async t => {
  for (const drift of ["conversion", "revocation", "transition", "linked answer", "changed read ticket"]) {
    const f = await singleFixture(t);
    await f.commit();
    const { run } = inactivePreparation(f, conversion => {
      if (drift === "conversion") conversion.dealId = "1000000002";
      if (drift === "revocation") f.state.staging.revoked = true;
      if (drift === "transition") f.state.live.deal.Stage = "Test Authorized";
      if (drift === "linked answer") f.state.live.contact.Decision_Authority = "Changed";
      if (drift === "changed read ticket") f.state.staging.expiresAt++;
    });
    await assert.rejects(run, unavailable);
    assert.equal(f.state.writes.length, 1);
  }
});

test("single-use native creation evidence drift during signing prevents the final append", async t => {
  const f = await singleFixture(t);
  const sign = f.isolated.sign;
  f.isolated.sign = bytes => {
    f.audit.events.push({ action: "edit" });
    return sign(bytes);
  };
  await assert.rejects(f.commit, commitHeld);
  assert.equal(f.journal.events.length, 1);
  assert.equal(f.state.writes.length, 1);
  await assert.rejects(f.readSource, unavailable);
});


test("single-use minimum writer needs only one Deal and no residual or Composite approval", async t => {
  const f = await singleFixture(t, { grantMode: "minimum", journal: diskJournal(t) });
  const { grant, intent } = f.state;
  assert.deepEqual(grant.scopes, ["ZohoCRM.modules.deals.UPDATE", "ZohoCRM.org.READ"]);
  assert.deepEqual(grant.effective.Deals.fields, SETUP_FIELDS);
  assert.equal(grant.effective.Deals.recordCount, 1);
  assert.equal(grant.effective.Contacts.recordCount + grant.effective.Accounts.recordCount, 0);
  assert.equal(intent.residualApproval.acceptBroaderGrant, false);
  assert.equal(intent.residualApproval.grantMode, "minimum");
  await f.commit();
  assert.equal(f.state.writes.length, 1);
  assert.equal((await f.readSource()).signedAuthorizationVerified, true);
});

test("single-use minimum grant cannot expand or silently switch to a residual decision", async t => {
  for (const change of [
    f => { f.state.grant.effective.Deals.recordCount++; },
    f => { f.state.grant.effective.Deals.fields = [...SETUP_FIELDS, "Stage"].sort(); },
    f => { f.state.grant.scopes.unshift("ZohoCRM.composite_requests.CUSTOM"); },
    f => { f.state.intent.residualApproval.acceptBroaderGrant = true; },
    f => { f.state.intent.residualApproval.grantMode = "residual"; },
  ]) {
    const f = await singleFixture(t, { grantMode: "minimum" });
    change(f);
    await assert.rejects(f.commit, commitHeld);
    assert.equal(f.state.writes.length + f.rows.Receipts.length, 0);
  }
});

test("single-use delayed staging requires independent current read authority and never renews writing", async t => {
  const f = await singleFixture(t, { grantMode: "minimum", journal: diskJournal(t) });
  await f.commit();
  const { state, current } = f;
  current.ms += 86_400_000;
  state.grant = null;
  state.authority.revoked = true;
  assert.ok(current.ms > state.intent.expiresAt);
  assert.equal(state.authority.active, false);
  await assert.rejects(f.readSource, unavailable);
  // A separate read-only ticket after shutdown, bound to the archived receipt.
  Object.assign(state.staging, { issuedAt: current.ms, expiresAt: current.ms + 30_000 });
  const fingerprint = (await f.readSource()).evidenceFingerprint;
  assert.equal((await inactivePreparation(f).run()).status, "prepared_local_only");
  await assert.rejects(f.commit, commitHeld);
  assert.equal((await f.readSource()).evidenceFingerprint, fingerprint);
  state.staging.revoked = true;
  await assert.rejects(f.readSource, unavailable);
  assert.equal(state.writes.length, 1);
  assert.equal(f.journal.events.length, 2);
});

for (const [name, drift] of Object.entries({
  "writer still armed": f => { f.state.staging.writerDisabled = false; },
  "unscoped review": f => { f.state.staging.readOnly = false; },
  "stale CRM response": f => {
    const read = f.options.readCurrentContext;
    f.options.readCurrentContext = async challenge => ({ ...await read(challenge), observedAt: f.current.ms - 1 });
  },
  "replayed CRM observation": f => {
    const read = f.options.readCurrentContext;
    f.options.readCurrentContext = () => read("earlier");
  },
  "changed CRM version": f => { f.state.live.deal.Modified_Time = new Date(f.current.ms).toISOString(); },
  "changed linked field without version change": f => { f.state.live.account.Phone = "+12025550199"; },
  "unknown observer": f => { f.state.staging.principalHash = f.state.writerBinding.principalHash; },
  "different sealed receipt": f => { f.state.staging.sealDigest = "0".repeat(64); },
  "late receipt commit": f => { f.state.staging.committedAt = f.state.staging.closedAt = f.state.intent.expiresAt; },
  "stale revocation read": f => {
    const read = f.options.readStagingAuthority;
    f.options.readStagingAuthority = async challenge => ({ ...await read(challenge), observedAt: f.current.ms - 1 });
  },
  "ticket replaced mid-read": f => { f.options.store.queryBounded = async () => {
    f.state.staging.expiresAt++;
    return [];
  }; },
})) {
  test("single-use delayed Voice verification holds on " + name, async t => {
    const f = await singleFixture(t);
    await f.commit();
    f.current.ms += 86_400_000;
    Object.assign(f.state.staging, { issuedAt: f.current.ms, expiresAt: f.current.ms + 30_000 });
    drift(f);
    await assert.rejects(f.readSource, unavailable);
    assert.equal(f.state.writes.length, 1);
  });
}

test("single-use reservation can outlast the HTTP budget without using any of the PUT timer", async t => {
  const journal = fakeJournal();
  const reserve = journal.reserveOnce;
  journal.reserveOnce = async function (...args) {
    await new Promise(resolve => setTimeout(resolve, 350));
    return reserve.call(this, ...args);
  };
  const f = await singleFixture(t, { journal, httpBudget: 250 });
  await f.commit();
  assert.equal(f.state.writes.length, 1);
  assert.equal(f.journal.events.length, 2);
});

test("single-use cannot dispatch with insufficient time for the bounded PUT after reservation", async t => {
  const f = await singleFixture(t, { journal: diskJournal(t) });
  f.journal.afterReserve = () => { f.current.ms += 25_000; }; // 5s left on a 30s lease
  await assert.rejects(f.commit, commitHeld);
  assert.equal(f.state.writes.length, 0);
  assert.equal(f.journal.events.length, 1);
  assert.equal(f.rows.Receipts[0].STATUS, "reconciliation_required");
});


test("single-use HTTP abort after a matching mutation stays spent through a database reopen", async t => {
  const journal = diskJournal(t);
  const f = await singleFixture(t, { journal, httpBudget: 250 });
  f.state.failure = "abort";
  await assert.rejects(f.commit, commitHeld);
  assert.equal(f.state.putAborted, true);
  assert.equal(f.state.writes.length, 1);
  assert.ok(f.state.live.deal.Setup_Form_Submission_ID);
  assert.equal(journal.events.length, 1);
  await assert.rejects(f.readSource, unavailable);
  const next = await singleFixture(t, { journal });
  await assert.rejects(next.commit, commitHeld);
  assert.equal(next.state.writes.length, 0);
});

test("single-use measures closed review and lease reads independently of later staging", async t => {
  const f = await singleFixture(t, { grantMode: "minimum" });
  const trace = [];
  const mark = phase => trace.push([phase, f.state.gets, f.reads(), f.state.form1.reads, f.state.writes.length]);
  mark("inspected");
  const insert = f.adapter.insertRow;
  f.adapter.insertRow = (table, row) => {
    assert.equal(table, singleUse.TABLES.submissionTableName);
    assert.equal(Date.parse(row.LEASE_EXPIRES_AT) - Date.parse(row.CLAIMED_AT), 30_000);
    mark("lease");
    return insert(table, row);
  };
  f.journal.afterReserve = () => mark("reserved");
  f.state.afterPut = () => mark("dispatched");
  f.journal.afterReceipt = () => mark("sealed");
  await f.commit();
  mark("finished");
  assert.deepEqual(trace, [
    ["inspected", 15, 3, 2, 0], ["lease", 23, 6, 4, 0], ["reserved", 28, 6, 4, 0],
    ["dispatched", 32, 9, 6, 1], ["sealed", 46, 15, 6, 1], ["finished", 50, 15, 6, 1],
  ]);
});


test("single-use inactive preparation withholds the candidate without confirmed alert monitoring", async t => {
  const f = await singleFixture(t);
  await f.commit();
  const { run, review } = inactivePreparation(f);
  delete review.notificationHandoff;
  const prepared = await run();
  assert.equal(prepared.status, "blocked");
  assert.equal(prepared.candidate, null);
  assert.deepEqual(prepared.unresolved, ["NOTIFICATION_HANDOFF_ACKNOWLEDGMENT_REQUIRED"]);
});

const journalHeld = /^Error: Private journal held\. Preserve both slots and reconcile\.$/;

// Only the storage boundary is synthetic. Use the same reviewer, lease,
// journal history, post-close authority and Voice reader as a private host.
async function lifetimeFixture(t) {
  const { journalScopeDigest, createJournal, createHistory } = require("./catalyst-single-use-journal");
  const f = await singleFixture(t);
  const { deps, state, current, journal } = f;
  const { pinned } = state.independent;
  const storage = state.journalStorage;
  const scope = structuredClone({ pinned, storage, intent: state.intent });
  const material = deps.config.workflowKeyMaterial;
  const approvedDigest = journalScopeDigest({ ...scope, material });
  const { claimTableHash, commitTableHash } = storage;
  const ledger = { claims: [], commits: [], calls: [], closed: false };
  const table = name => {
    if (name === claimTableHash) return ledger.claims;
    if (name === commitTableHash) return ledger.commits;
    throw new Error("Unbound table");
  };
  const base = challenge => ({ challenge, projectHash: pinned.projectHash, observedAt: current.ms });
  const options = {
    scope, approvedDigest, material, now: deps.now,
    readAuthority: async ({ challenge }) => {
      ledger.onAudit?.();
      return { ...base(challenge), approvedDigest,
        principalHash: pinned.auditorPrincipalHash, environment: "development", mode: ledger.closed ? "read" : "insert",
        preserved: true, exclusiveLifetimeSlots: true, immutableRows: true, transportAttempts: 1,
        managedSeparatePrincipals: true, authoritativeMillis: true, active: true, revoked: false,
        writerDisabled: ledger.closed, routeInactive: true, ...ledger.drift };
    },
    readRows: async ({ tableHash, limit, challenge, projectHash, expectedBinding }) => {
      assert.equal(limit, 2);
      assert.ok(projectHash === pinned.projectHash &&
        require("node:util").isDeepStrictEqual(expectedBinding, storage.reader));
      if (tableHash === claimTableHash) ledger.onRead?.();
      return { ...base(challenge), tableHash, rows: structuredClone(table(tableHash)),
        binding: storage.reader, ...ledger.readDrift };
    },
  };
  const insertOnce = async ({ tableHash, fields, challenge, projectHash, expectedBinding, deadline,
    signal, beforeDispatch }) => {
    assert.ok(current.ms < deadline && projectHash === pinned.projectHash &&
      require("node:util").isDeepStrictEqual(expectedBinding, storage.inserter));
    const rows = table(tableHash);
    if (ledger.beforeSend) await ledger.beforeSend(signal);
    beforeDispatch();
    ledger.calls.push(tableHash === claimTableHash ? "claim" : "commit");
    if (ledger.closed || rows.some(row => fields.SLOT === row.fields.SLOT)) throw new Error("Storage conflict");
    const row = { fields: structuredClone(fields), rowId: String(ledger.calls.length), committedAt: current.ms };
    rows.push(row);
    if (tableHash === claimTableHash) {
      journal.events.push({ attempt: fields.ATTEMPT, decision: fields.DECISION, seal: fields.SEAL });
    } else journal.events.push(JSON.parse(fields.RECEIPT));
    ledger.afterInsert?.(row, ledger.calls.at(-1));
    return { ...base(challenge), tableHash, binding: storage.inserter, rowId: row.rowId, inserted: true,
      ...ledger.insertDrift };
  };
  const writer = () => createJournal({ ...options, insertOnce });
  Object.assign(journal, writer());
  const reader = createHistory(options);
  f.options.readHistory = reader.read;
  const keys = require("./deal-entry-receipt").locks(deps.config, state.intent);
  const staging = f.options.readStagingAuthority;
  f.options.readStagingAuthority = async challenge => ({
    ...await staging(challenge), ...await reader.readCommit(keys[0]),
  });
  return { ...f, writer, reader, ledger, keys, journalOptions: options, insertOnce };
}

test("lifetime journal binds the original Deal once and verifies the real signed inactive reader after close", async t => {
  const f = await lifetimeFixture(t);
  await f.commit();
  const { ledger, reader, keys, journal } = f;
  assert.deepEqual(ledger.calls, ["claim", "commit"]);
  assert.equal(f.state.writes.length, 1);
  assert.ok(!Object.hasOwn(reader, "appendOnce") && !Object.hasOwn(reader, "reserveOnce"));
  await assert.rejects(reader.read(keys[0]), journalHeld);
  ledger.closed = true;
  const rows = await reader.read(keys[0]);
  assert.ok(require("node:util").isDeepStrictEqual(rows, journal.events));
  const verified = await f.readSource();
  assert.equal(verified.signedAuthorizationVerified, true);
  assert.equal(verified.authorized, false);
  assert.equal((await inactivePreparation(f).run()).status, "prepared_local_only");
  await assertOrdinaryVoiceHeld(f);
  await assert.rejects(f.writer().read(keys[0]), journalHeld);
  assert.equal(ledger.calls.length, 2);
  const commit = ledger.commits[0];
  for (const mutate of [
    row => row.committedAt--,
    row => row.committedAt = journal.events[1].body.expiresAt,
    row => row.fields.RECEIPT += " ",
    row => row.fields.RECEIPT = "x".repeat(8193),
    row => row.fields.CLAIM_ROW = "88",
    row => row.fields.ROW_MAC = "a".repeat(64),
  ]) {
    const row = structuredClone(commit);
    mutate(row);
    ledger.commits[0] = row;
    await assert.rejects(f.readSource, unavailable);
  }
  ledger.commits[0] = commit;
  ledger.claims.push(structuredClone(ledger.claims[0]));
  await assert.rejects(f.readSource, unavailable);
  ledger.claims.length = 0;
  await assert.rejects(f.readSource, unavailable);
  assert.equal(ledger.calls.length, 2);
});

test("lifetime journal rejects unapproved pins, managed identities and changed storage before writes", async t => {
  const f = await lifetimeFixture(t);
  const { journalScopeDigest, createHistory, createJournal } = require("./catalyst-single-use-journal");
  const { journalOptions: options, insertOnce } = f;
  assert.throws(() => createHistory({ ...options, insertOnce }), journalHeld);
  for (const mutate of [
    scope => scope.pinned.environment = "production",
    scope => scope.storage.claimTableHash = scope.storage.commitTableHash,
    scope => scope.storage.inserter = scope.storage.reader,
    scope => scope.storage.reader.principalHash = scope.pinned.writer.principalHash,
    scope => scope.intent.dealId = scope.pinned.contactId,
  ]) {
    const scope = structuredClone(options.scope);
    mutate(scope);
    const approvedDigest = journalScopeDigest({ ...scope, material: options.material });
    assert.throws(() => createJournal({ ...options, scope, approvedDigest, insertOnce }), journalHeld);
  }
  for (const key of ["entryId", "uniqueId"]) {
    const scope = structuredClone(options.scope);
    scope.intent[key] += "1";
    assert.throws(() => createJournal({ ...options, scope, insertOnce }), journalHeld);
  }
  for (const drift of [{ revoked: true }, { authoritativeMillis: false }, { transportAttempts: 2 },
    { immutableRows: false }, { exclusiveLifetimeSlots: false }, { approvedDigest: "0".repeat(64) }]) {
    f.ledger.drift = drift;
    await assert.rejects(f.journal.read(f.keys[0]), journalHeld);
  }
  f.ledger.drift = null;
  f.ledger.readDrift = { binding: options.scope.storage.inserter };
  await assert.rejects(f.commit, commitHeld);
  assert.equal(f.ledger.calls.length + f.state.writes.length, 0);
});

for (const fault of ["lost claim", "wrong acknowledgment", "late claim", "lost commit", "late commit"]) {
  test("lifetime journal holds without redispatch on " + fault, async t => {
    const f = await lifetimeFixture(t);
    const { ledger, current, keys, journal } = f;
    if (fault === "wrong acknowledgment") ledger.insertDrift = { rowId: "81" };
    ledger.afterInsert = (row, type) => {
      if (fault === "lost " + type) throw new Error("Synthetic provider detail");
      if (fault === "late " + type) row.committedAt = current.ms += 30_000;
    };
    await assert.rejects(f.commit, commitHeld);
    const dispatched = fault.endsWith("commit");
    assert.equal(f.state.writes.length, Number(dispatched));
    assert.deepEqual(ledger.calls, dispatched ? ["claim", "commit"] : ["claim"]);
    const deadline = ledger.claims[0].fields.DEADLINE_MS;
    const budget = { deadline: current.ms + 5000, signal: new AbortController().signal };
    await assert.rejects(journal.reserveOnce(keys, journal.events[0], deadline, budget), journalHeld);
    await assert.rejects(f.writer().reserveOnce(keys, journal.events[0], deadline, budget), journalHeld);
    await assert.rejects(f.writer().appendOnce(keys[0], journal.events[0], journal.events[1], budget), journalHeld);
    await assert.rejects(f.commit, commitHeld);
    ledger.closed = true;
    if (fault.startsWith("late")) await assert.rejects(f.reader.read(keys[0]), journalHeld);
    else {
      const retained = await f.reader.read(keys[0]);
      assert.ok(require("node:util").isDeepStrictEqual(retained, journal.events));
    }
    assert.equal(ledger.calls.length, dispatched ? 2 : 1);
  });
}

for (const operation of ["reserveOnce", "appendOnce"]) {
  for (const delay of ["cumulative reads", "transport resolution"]) {
    test("lifetime journal prevents late " + operation + " after " + delay, async t => {
      const { journal, ledger, current, commit, state } = await lifetimeFixture(t);
      const write = journal[operation];
      const start = current.ms;
      journal[operation] = (...args) => {
        if (delay === "cumulative reads") {
          ledger.onAudit = () => { current.ms += 3000; };
          ledger.onRead = () => { current.ms += 3000; };
        } else ledger.beforeSend = () => { current.ms += 5000; };
        return write(...args);
      };
      await assert.rejects(commit, commitHeld);
      assert.equal(current.ms - start, delay === "cumulative reads" ? 6000 : 5000);
      assert.deepEqual(ledger.calls, operation === "reserveOnce" ? [] : ["claim"]);
      assert.equal(state.writes.length, operation === "reserveOnce" ? 0 : 1);
    });
  }
}

test("lifetime journal revokes dispatch on an outer timeout even when its wall clock stalls", async t => {
  const { ledger, commit, state } = await lifetimeFixture(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let started, finish;
  const waiting = new Promise(resolve => { started = resolve; });
  ledger.beforeSend = signal => new Promise(resolve => { finish = resolve; started(signal); });
  const result = assert.rejects(commit, commitHeld);
  const signal = await waiting;
  t.mock.timers.tick(5000);
  await result;
  assert.equal(signal.aborted, true);
  finish();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ledger.calls.length + state.writes.length, 0);
});

test("one lifetime insert wins a concurrent claim and every other identity remains denied", async t => {
  const { keys, writer, ledger, current } = await lifetimeFixture(t);
  const claim = { attempt: require("node:crypto").randomUUID(), decision: "a".repeat(64), seal: "b".repeat(64) };
  const deadline = current.ms + 30_000;
  const budget = { deadline: current.ms + 5000, signal: new AbortController().signal };
  for (const i of keys.keys()) {
    const changed = [...keys];
    changed[i] = "e".repeat(64);
    await assert.rejects(writer().reserveOnce(changed, claim, deadline, budget), journalHeld);
  }
  assert.equal(ledger.calls.length, 0);
  const results = await Promise.allSettled([writer(), writer()].map(j => j.reserveOnce(keys, claim, deadline, budget)));
  assert.equal(results.filter(r => r.status === "fulfilled" && r.value === true).length, 1);
  assert.equal(results.filter(r => r.status === "rejected" && journalHeld.test(String(r.reason))).length, 1);
  assert.equal(ledger.claims.length, 1);
  assert.deepEqual(ledger.calls, ["claim", "claim"]);
  await assert.rejects(writer().reserveOnce(keys, claim, deadline, budget), journalHeld);
  assert.equal(ledger.calls.length, 2);
});

// Exercise the backend contract across real database closes. Only synthetic
// fixtures use this temporary file. It is never a hosted storage fallback.
function diskJournal(t) {
  const { DatabaseSync } = require("node:sqlite");
  const { mkdtempDisposableSync } = require("node:fs");
  const { join } = require("node:path");
  const dir = mkdtempDisposableSync(join(require("node:os").tmpdir(), "form2-test-"));
  t.after(() => dir.remove());
  function transaction(operation) {
    const db = new DatabaseSync(join(dir.path, "attempt.sqlite"));
    try {
      db.exec("PRAGMA synchronous = FULL");
      return operation(db);
    } finally {
      db.close();
    }
  }
  transaction(db => db.exec(
    "CREATE TABLE dispatch (deal TEXT PRIMARY KEY, journey TEXT UNIQUE NOT NULL, entry TEXT UNIQUE NOT NULL," +
    " submission TEXT UNIQUE NOT NULL, claim TEXT NOT NULL) STRICT;" +
    "CREATE TABLE evidence (deal TEXT PRIMARY KEY REFERENCES dispatch(deal), receipt TEXT NOT NULL) STRICT;"
  ));
  function history(key) {
    const row = transaction(db => db.prepare("SELECT claim, receipt FROM dispatch LEFT JOIN evidence USING(deal)" +
      " WHERE deal = ?").get(key));
    return row ? [JSON.parse(row.claim), ...(row.receipt ? [JSON.parse(row.receipt)] : [])] : [];
  }
  return {
    // Test transport assertion only. The producer always reads by exact Deal.
    get events() {
      const row = transaction(db => db.prepare("SELECT deal FROM dispatch").get());
      return row ? history(row.deal) : [];
    },
    read: history,
    reserveOnce(keys, claim) {
      const result = transaction(db => db.prepare("INSERT INTO dispatch VALUES (?, ?, ?, ?, ?)" +
        " ON CONFLICT DO NOTHING").run(...keys, JSON.stringify(claim)));
      this.afterReserve?.();
      return result.changes === 1;
    },
    appendOnce(key, claim, receipt) {
      const result = transaction(db => db.prepare("INSERT INTO evidence SELECT deal, ? FROM dispatch" +
        " WHERE deal = ? AND claim = ? ON CONFLICT DO NOTHING").run(
        JSON.stringify(receipt), key, JSON.stringify(claim)));
      this.afterReceipt?.();
      return result.changes === 1;
    },
  };
}

test("isolated staging reserves all four identities atomically and appends against the exact claim once", t => {
  const journal = diskJournal(t);
  const keys = ["deal", "journey", "entry", "submission"];
  const claim = { attempt: "one" };
  assert.equal(journal.reserveOnce(keys, claim), true);
  const other = keys.map(key => "other-" + key);
  for (let i = 0; i < keys.length; i++) {
    assert.equal(journal.reserveOnce(other.with(i, keys[i]), claim), false);
  }
  assert.equal(journal.reserveOnce(other, claim), true);
  assert.equal(journal.appendOnce(keys[0], { attempt: "other" }, {}), false);
  assert.equal(journal.appendOnce(keys[0], claim, { receipt: 1 }), true);
  assert.equal(journal.appendOnce(keys[0], claim, { receipt: 2 }), false);
  assert.deepEqual(journal.read(keys[0]), [claim, { receipt: 1 }]);
});

test("isolated staging lost durable reservation cannot be reclaimed after reopening", async t => {
  const journal = diskJournal(t);
  journal.afterReserve = () => { throw new Error("lost response"); };
  const first = await isolatedFixture(t, journal);
  await assert.rejects(first.commit, commitHeld);
  assert.equal(journal.events.length, 1);
  journal.afterReserve = undefined;
  const restarted = await isolatedFixture(t, journal);
  await assert.rejects(restarted.commit, commitHeld);
  assert.equal(first.state.writes.length + restarted.state.writes.length, 0);
  assert.equal(journal.events.length, 1);
});

test("isolated staging bounds CRM and native calls on each side of the lease and dispatch", async t => {
  const f = await isolatedFixture(t);
  const { state, adapter, journal } = f;
  const trace = [];
  const mark = phase => trace.push([phase, state.gets, f.reads(), state.writes.length]);
  mark("inspected");
  // Count adapter operations separately from provider HTTP. Record only
  // method categories. The hosted cost per adapter operation is unknown.
  const meter = {};
  let proofReads;
  function observe(target, method, category) {
    const original = target[method];
    target[method] = function (...args) {
      if (state.meter) meter[category] = (meter[category] || 0) + 1;
      return original.apply(this, args);
    };
  }
  for (const name of Object.keys(adapter)) observe(adapter, name, name.startsWith("find") ? "storeRead" : "storeWrite");
  for (const name of ["read", "reserveOnce", "appendOnce"]) observe(journal, name, name);
  const insert = adapter.insertRow;
  adapter.insertRow = async (table, row) => {
    assert.equal(table, "Receipts");
    assert.equal(Date.parse(row.LEASE_EXPIRES_AT) - Date.parse(row.CLAIMED_AT), 30_000);
    mark("lease");
    state.meter = meter;
    proofReads = f.proofReads.length;
    return insert(table, row);
  };
  state.onWriteOrg = () => mark("writer org");
  journal.afterReserve = () => mark("reserved");
  state.afterPut = () => mark("dispatched");
  journal.afterReceipt = () => mark("sealed");
  await f.commit();
  mark("finished");
  assert.equal(f.proofReads.length - proofReads, 11);
  assert.equal(f.isolated.signatures, 1);
  assert.deepEqual(meter, { storeRead: 44, storeWrite: 4, quarantine: 9, closure: 9, intent: 9, isolation: 7,
    read: 5, reserveOnce: 1, appendOnce: 1 });
  assert.deepEqual(trace, [
    ["inspected", 9, 3, 0], ["lease", 17, 6, 0], ["writer org", 18, 6, 0],
    ["reserved", 22, 6, 0], ["dispatched", 26, 9, 1], ["sealed", 36, 12, 1], ["finished", 40, 12, 1],
  ]);
});

// Advance the actual request timers and the reviewer's synthetic clock
// together. The signer stops before producing any evidence.
for (const [nested, elapsed, writes, reachesSigner] of [
  [5000, 5000, 0, false],
  [4999, 29999, 1, true],
  [4999, 30000, 1, false],
]) {
  test(`isolated staging deadline at ${nested} ms guarded PUT and ${elapsed} ms lease`, async t => {
    const f = await isolatedFixture(t);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const start = f.current.ms;
    const advance = ms => {
      f.current.ms += ms;
      t.mock.timers.tick(ms);
    };
    // The writer org read (GET 18) precedes the guarded PUT. Two shorter
    // operations share the PUT timer across the reservation.
    f.state.onDecisionRead = () => {
      if (f.state.gets === 18) advance(2500);
      if (f.state.writes.length) advance(1250);
    };
    f.journal.afterReserve = () => advance(nested - 2500);
    // Ten post-write GETs and four decision reads precede the signer.
    // Spend the last millisecond inside the final journal comparison.
    f.state.onReadback = () => advance(2000);
    const history = f.journal.read;
    f.journal.read = async key => {
      const events = await history.call(f.journal, key);
      if (f.state.reads.length === 10 && elapsed === 30000) advance(1);
      return events;
    };
    let reached = false;
    f.isolated.sign = () => { reached = true; throw new Error("No signing in timing fixture"); };
    await assert.rejects(f.commit, commitHeld);
    assert.equal(f.current.ms - start, elapsed);
    assert.equal(reached, reachesSigner);
    assert.equal(f.state.reads.length, writes ? 10 : 0);
    assert.equal(f.isolated.signatures, 0);
    assert.equal(f.journal.events.length, 1);
    f.journal.read = history;
    await assert.rejects(f.readSource, unavailable);
    await assert.rejects(f.commit, commitHeld);
    assert.equal(f.state.writes.length, writes);
  });
}

test("isolated staging catches same-second CRM drift during decision lookup before any private transition", async t => {
  const f = await isolatedFixture(t);
  const before = structuredClone(f.rows);
  f.state.onDecisionRead = () => { f.state.live.account.Phone = "+12025550123"; };
  await assert.rejects(f.commit, commitHeld);
  assert.deepEqual(f.rows, before);
  assert.equal(f.journal.events.length, 0);
  assert.equal(f.state.writes.length, 0);
});

for (const boundary of ["writer organization check", "reservation"]) {
  test("isolated staging catches same-second CRM drift during " + boundary, async t => {
    const f = await isolatedFixture(t);
    const change = () => { f.state.live.deal.Test_Call_Limit = 99; };
    if (boundary === "reservation") f.journal.afterReserve = change;
    else f.state.onWriteOrg = change;
    await assert.rejects(f.commit, commitHeld);
    assert.equal(f.journal.events.length, boundary === "reservation" ? 1 : 0);
    assert.equal(f.rows.Receipts[0].STATUS, "reconciliation_required");
    assert.equal(f.state.writes.length, 0);
    await assert.rejects(f.commit, commitHeld);
  });
}

test("isolated staging binds one final Deal PUT and one authenticated record to the actual Voice reader", async t => {
  const f = await isolatedFixture(t, diskJournal(t));
  const { journal, state, isolated, rows } = f;
  await assert.rejects(f.readSource, unavailable);
  assert.deepEqual(await f.commit(), { result: "private_evidence_recorded", authorized: false, voiceReady: false });
  assert.equal(state.writes.length, 1);
  assert.deepEqual(state.request, { method: "PUT", path: "/crm/v8/Deals/" + dealId, version: modified });
  const [{ data: [{ id, ...patch }], trigger, skip_feature_execution }] = state.writes;
  assert.equal(id, dealId);
  assert.deepEqual(Object.keys(patch).sort(), isolated.isolation.updatableFields);
  assert.deepEqual(trigger, []);
  assert.deepEqual(skip_feature_execution, [{ name: "cadences" }]);
  assert.equal(patch.Setup_Form_Submission_ID, "form2-v1:00012");
  assert.equal(patch.Configuration_Version, f.options.command.configurationVersionId);
  assert.equal(state.live.deal.Free_Test_Authorization_Status, "Not Sent");
  assert.equal(state.live.deal.Authorization_Signed_At, null);
  assert.deepEqual(state.live.account, f.existing.account);
  assert.deepEqual(state.live.contact, f.existing.contact);
  assert.equal(isolated.signatures, 1);
  assert.equal(journal.events.length, 2);
  assert.equal(f.reads(), 12);
  assert.equal(state.gets, 40); // Two org checks, nine full contexts, one split Deal readback.
  const bundle = journal.events[1].body.bundle;
  for (const [part, table] of Object.entries({ submission: "Receipts", session: "Sessions",
    proof: "Proofs", prefill: "Prefills" })) {
    for (const [field, value] of Object.entries(bundle[part])) assert.deepEqual(value, rows[table][0][field]);
  }
  for (const forbidden of ["OTP_DIGEST", "PROVIDER_RESULT_REFERENCE", "ACCESS_TOKEN_HASH", "PREFILL_HANDLE_HASH",
    "attachment.png", "example.invalid"]) assert.ok(!JSON.stringify(journal.events).includes(forbidden));
  const result = await f.readSource();
  assert.equal(result.result, "private_staging_verified");
  assert.equal(result.authorized, false);
  assert.equal(result.voiceReady, false);
  assert.match(result.evidenceFingerprint, /^[0-9a-f]{64}$/);
  assert.equal(state.voiceGets, 1);
  await assert.rejects(f.commit, commitHeld);
  assert.deepEqual(await f.readSource(), result);
  assert.equal(state.writes.length, 1);
});

for (const [reason, change] of Object.entries({
  "missing signature at creation": f => delete f.audit.events[0].signatureRefDigest,
  "post-creation edit": f => f.audit.events.push({ action: "edited" }),
  "wrong native record": f => f.state.intent.entryId += "1",
  "wrong Unique ID": f => f.state.intent.uniqueId = "12",
  "wrong Deal": f => f.state.intent.dealId = accountId,
  "wrong Journey": f => f.state.intent.journeyId += "2",
  "earlier marker decision": f => f.state.intent.action = "record-form2-entry-only-v1",
  "earlier V3 decision": f => f.state.intent.action = "commit-reviewed-form2-v1",
  "unsigned CRM approval": f => f.state.live.deal.Authorization_Signed_At = modified,
  "expired decision": f => f.current.ms += 60_000,
  "private verifier unavailable": f => delete f.state.isolation.verifierReady,
  "canonical source enabled": f => f.state.isolation.canonicalReadsDisabled = false,
  "ambiguous submission reference": f => delete f.state.isolation.canonicalReferenceAbsent,
  "writer field scope drift": f => f.state.isolation.updatableFields.push("Authorization_Signed_At"),
  "workflow enabled": f => f.state.isolation.activeAutomation++,
  "signature disappeared during reservation": f => {
    f.journal.afterReserve = () => delete f.audit.events[0].signatureRefDigest;
  },
  "submission lease expired during reservation": f => {
    f.journal.afterReserve = () => { f.current.ms += 30_000; };
  },
})) {
  test("isolated staging stops before CRM on " + reason, async t => {
    const f = await isolatedFixture(t);
    change(f);
    await assert.rejects(f.commit, commitHeld);
    assert.equal(f.state.writes.length, 0);
    assert.equal(f.isolated.signatures, 0);
    assert.equal(f.state.live.deal.Setup_Form_Submission_ID, null);
    await assert.rejects(f.readSource, unavailable);
  });
}

test("isolated staging refuses an otherwise valid entry needing related record edits", async t => {
  const f = await isolatedFixture(t, fakeJournal(), true);
  await assert.rejects(f.commit, commitHeld);
  assert.equal(f.state.writes.length, 0);
  assert.equal(f.journal.events.length, 0);
});

test("isolated staging competing backends have one winner across separate preparations", async t => {
  const journal = diskJournal(t);
  const first = await isolatedFixture(t, journal);
  const second = await isolatedFixture(t, journal);
  const results = await Promise.allSettled([first.commit(), second.commit()]);
  assert.equal(results.filter(x => x.status === "fulfilled").length, 1);
  assert.equal(first.state.writes.length + second.state.writes.length, 1);
  assert.equal(first.isolated.signatures + second.isolated.signatures, 1);
  assert.equal(journal.events.length, 2);
  const reads = await Promise.allSettled([first.readSource(), second.readSource()]);
  assert.equal(reads.filter(x => x.status === "fulfilled").length, 1);
});

for (const failure of ["stale", "ambiguous", "same-second", "predates approval", "future", "protected", "partial", "read"]) {
  test("isolated staging holds " + failure + " without replay or successful evidence", async t => {
    const f = await isolatedFixture(t, diskJournal(t));
    f.state.failure = failure;
    await assert.rejects(f.commit, commitHeld);
    assert.equal(f.state.writes.length, 1);
    assert.equal(f.isolated.signatures, 0);
    assert.equal(f.journal.events.length, 1);
    assert.equal(f.rows.Receipts[0].STATUS, "reconciliation_required");
    await assert.rejects(f.readSource, unavailable);
    const restart = await isolatedFixture(t, f.journal);
    await assert.rejects(restart.commit, commitHeld);
    assert.equal(restart.state.writes.length, 0);
  });
}

test("isolated staging cannot promote successful private rows after a failed seal", async t => {
  const f = await isolatedFixture(t);
  f.isolated.sign = () => "0".repeat(128);
  await assert.rejects(f.commit, commitHeld);
  assert.equal(f.state.writes.length, 1);
  assert.equal(f.rows.Receipts[0].STATUS, "succeeded");
  assert.equal(f.journal.events.length, 1);
  // The live reader is never selected, even when all four local rows match.
  await assert.rejects(f.readSource, unavailable);
  await assert.rejects(f.commit, commitHeld);
  assert.equal(f.state.writes.length, 1);
});

test("isolated staging rechecks creation after CRM and withholds evidence on a later edit", async t => {
  const f = await isolatedFixture(t);
  f.state.afterPut = () => f.audit.events.push({ action: "edited" });
  await assert.rejects(f.commit, commitHeld);
  assert.equal(f.state.writes.length, 1);
  assert.equal(f.isolated.signatures, 0);
  assert.equal(f.journal.events.length, 1);
  await assert.rejects(f.readSource, unavailable);
  await assert.rejects(f.commit, commitHeld);
  assert.equal(f.state.writes.length, 1);
});

test("isolated staging lost receipt acknowledgment requires independent readback and never a second write", async t => {
  const f = await isolatedFixture(t, diskJournal(t));
  f.journal.afterReceipt = () => { throw new Error("unknown"); };
  await assert.rejects(f.commit, commitHeld);
  assert.equal((await f.readSource()).result, "private_staging_verified");
  await assert.rejects(f.commit, commitHeld);
  assert.equal(f.state.writes.length, 1);
  assert.equal(f.journal.events.length, 2);
});

for (const [reason, change] of Object.entries({
  "private signature missing": f => delete f.journal.events[1].signature,
  "public key missing": f => delete f.options.publicKey,
  "unavailable trust service": f => f.options.readAuthority = async () => { throw new Error("unavailable"); },
  "prior control history": f => f.options.store.queryBounded = async () => [{}],
  "canonical fallback enabled": f => f.authority.canonicalReadsDisabled = false,
  "expired proof": f => f.current.ms += 60_000,
  "revoked authority": f => f.authority.active = false,
  "alternate writer": f => f.options.writerPrincipalHash = "a".repeat(64),
  "different native entry": f => f.state.intent.entryId += "0",
  "changed decision digest": f => f.state.intent.reviewDigest = "4".repeat(64),
  "different Journey binding": f => f.journal.events[1].body.bundle.session.JOURNEY_BINDING_DIGEST = "0".repeat(64),
  "edited CRM status": f => f.state.live.deal.Free_Test_Authorization_Status = "Signed",
  "edited CRM phone": f => f.state.live.account.Phone = "+12025550123",
  "missing billing readback": f => f.options.crm.getDeal = async () => f.state.live.deal,
  "different form version": f => f.options.config.form2FormVersion = "form2-other",
  "destination rejected by Voice despite a valid seal": f => f.options.config.form2DestinationSha256 = "1".repeat(64),
  "wrong submission row": f => f.journal.events[1].body.bundle.submission.ROWID = "91",
  "duplicate proof": f => f.journal.events.push(f.journal.events[1]),
  "unmatched reservation": f => f.journal.events[0].attempt = issueRequestId,
  "revocation during control read": f => f.options.store.queryBounded = async () => {
    f.authority.active = false;
    return [];
  },
})) {
  test("isolated staging reader rejects " + reason, async t => {
    const f = await isolatedFixture(t);
    await f.commit();
    change(f);
    await assert.rejects(f.readSource, unavailable);
    assert.equal(f.state.writes.length, 1);
  });
}
