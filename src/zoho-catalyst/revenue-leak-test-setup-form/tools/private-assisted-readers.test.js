"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { installOfflineGuard } = require("../../revenue-desk-release/test/helpers/offline-guard");
const guard = installOfflineGuard();
const { captureAssistedConversion, createPrivateAssistedReaders } = require("./private-assisted-readers");
const { assistedForm1Digest, verifyAssistedConversion } = require("./private-voice-evidence");
const { CRM_API_BASE_URL, DEAL_FIELDS } =
  require("../../revenue-desk-call-runtime/functions/revenue_desk_route_control/lib/crm-client");
const { TABLE, FIELDS } =
  require("../../revenue-desk-call-runtime/functions/revenue_desk_route_control/lib/configuration-source-reader");

const hash = value => createHash("sha256").update(value).digest("hex");
const unavailable = /^Error: Private assisted read unavailable$/;
const leadId = "7000000000001", accountId = "7000000000002", contactId = "7000000000003", dealId = "7000000000004";
const journeyId = "synthetic_assisted";
const query = `SELECT ${FIELDS.join(", ")} FROM ${TABLE} WHERE INTAKE_SUBMISSION_ID = '${journeyId}' LIMIT 2`;
const start = Date.parse("2026-08-14T18:00:00.000Z");
const stamp = minutes => new Date(start + minutes * 60_000).toISOString();

function fixture() {
  const config = { environment: "development", platformTimeoutMs: 500, crmApiBaseUrl: CRM_API_BASE_URL,
    crmOrganizationId: "606", crmOrganizationSha256: hash("606"), form1DestinationSha256: hash("destination"),
    form2WorkflowHmacMaterial: "w".repeat(43) };
  const row = {
    ROWID: "71", CRM_LEAD_ID: leadId, INTAKE_SUBMISSION_ID: journeyId, CRM_ORGANIZATION_HASH: hash("606"),
    CRM_MODULE: "Leads", EXPECTED_STAGE: "form1", FORM_IDENTITY_HASH: config.form1DestinationSha256,
    SOURCE_ENVIRONMENT: "development", SOURCE_REVISION: "a".repeat(40), CONFIGURATION_REVISION: "a".repeat(40),
    STATUS: "consumed", LAST_OUTCOME: "submitted", CREATED_AT: stamp(-6), ISSUED_AT: stamp(-6), EXPIRES_AT: stamp(4),
    LAST_PREFILLED_AT: stamp(-5), PREFILL_HANDLE_CONSUMED_AT: stamp(-5), SUBMISSION_STARTED_AT: stamp(-3),
    CONSUMED_AT: stamp(-2), UPDATED_AT: stamp(-2), REVOKED_AT: null, SUBMISSION_FINGERPRINT: hash("submit"),
    SUBMISSION_CLAIM_ID: "10000000-0000-4000-8000-000000000002", CRM_RECORD_VERSION: stamp(-4),
    PREFILL_COUNT: 1, MAX_PREFILLS: 1, SESSION_VERSION: 5,
  };
  const reader = (name, scopes) => ({ connectionLinkName: name, principalHash: hash("user/" + name),
    connectionHash: hash("connection/" + name), versionHash: hash("version/" + name), scopes });
  const review = { deploymentEnvironment: "development", expectedCatalystProjectIdSha256: hash("505"),
    expectedPoolIdSha256: hash("pool"), crmOrganizationHash: hash("606"), runId: "d".repeat(32),
    reviewedAt: stamp(-1), expiresAt: stamp(10),
    form1_reader: reader("lead", ["ZohoCRM.org.READ", "ZohoCRM.modules.leads.READ"]),
    form2_reader: reader("setup", ["ZohoCRM.org.READ", "ZohoCRM.modules.contacts.READ",
      "ZohoCRM.modules.accounts.READ", "ZohoCRM.modules.deals.READ"]) };
  const { principalHash, connectionHash, versionHash } = review.form2_reader;
  const pinned = { leadId, dealId, accountId, contactId, journeyId, convertedAt: stamp(0),
    environment: "development", projectHash: hash("505"), organizationHash: hash("606"),
    reader: { principalHash, connectionHash, versionHash, organizationHash: hash("606") },
    writer: { principalHash: hash("writer"), connectionHash: hash("write") }, reviewerPrincipalHash: hash("reviewer"),
    form1ReceiptDigest: assistedForm1Digest(row, config.form2WorkflowHmacMaterial) };
  const records = { lead: { data: [{ id: leadId, Converted__s: true, Intake_Submission_ID: journeyId,
    Modified_Time: stamp(0), Converted_Date_Time: stamp(0), Converted_Account: { id: accountId },
    Converted_Deal: { id: dealId }, Converted_Contact: { id: contactId } }], info: { count: 1, more_records: false } },
  deal: { data: [{ ...Object.fromEntries(DEAL_FIELDS.map(field => [field, null])), id: dealId,
    Account_Name: { id: accountId }, Contact_Name: { id: contactId },
    Modified_Time: stamp(0), Intake_Submission_ID: journeyId, Owner: { name: "Unrequested" } }] } };
  const state = { at: start, active: true, reads: [], credentials: [], selects: [], rows: [{ [TABLE]: row }] };
  const target = Object.freeze({ projectId: "505", environment: "Development" });
  const connectionApp = { config: target,
    credential: { strictScope: true, getCurrentUser: () => "admin", getCurrentUserType: () => "admin" },
    connections: () => ({ async getConnectionCredentials(name) {
      state.credentials.push(name);
      return { headers: { Authorization: "Zoho-oauthtoken " + hash(name) }, parameters: {} };
    } }),
  };
  const app = { config: target,
    credential: { strictScope: true, getCurrentUser: () => "user", getCurrentUserType: () => "user" },
    zcql: () => ({ async executeZCQLQuery(sql) {
      state.selects.push(sql);
      state.onSelect?.();
      return structuredClone(state.rows);
    } }),
  };
  const options = { app, connectionApp, config, review, pinned, now: () => state.at,
    checkRuntime: () => state.active ? 30_000 : 0,
    async fetchImpl(url, init) {
      assert.equal(init.method, "GET");
      assert.equal(init.redirect, "error");
      assert.ok(!init.body && !init.signal.aborted && url.startsWith(CRM_API_BASE_URL + "/"));
      const path = new URL(url).pathname;
      state.reads.push(path);
      if (path.endsWith("/org")) return Response.json({ org: [{ type: "sandbox", zgid: "606" }] });
      const lead = path === "/crm/v8/Leads";
      assert.ok(lead || path === "/crm/v8/Deals/" + dealId);
      assert.equal(init.headers.Authorization, "Zoho-oauthtoken " + hash(lead ? "lead" : "setup"));
      state.onRecord?.();
      return Response.json(lead ? records.lead : records.deal);
    } };
  const make = () => createPrivateAssistedReaders(options);
  const verify = readers => verifyAssistedConversion({ ...readers, config },
    { scope: pinned, current: options.now }, operation => operation(), start);
  return { state, options, make, verify, row, records };
}

function firstRead() {
  const f = fixture();
  delete f.options.pinned.form1ReceiptDigest;
  delete f.options.pinned.convertedAt;
  Object.assign(f.records.deal.data[0], {
    Pipeline: "Revenue Desk Sales", Stage: "Setup and Authorization", Entry_Offer: "Free 7-Day Missed-Call",
    Approved_Test_Route: "After-Hours", Setup_Access_Status: "Not Issued",
    Test_Status: "Not Started", Go_Live_Approval_Status: "Not Ready",
  });
  return f;
}

test("first observation supplies only the original receipt and native UTC conversion to the independent review", async () => {
  const { state, options, records, row, make, verify } = firstRead();
  records.lead.data[0].Converted_Date_Time = "2026-08-14T12:59:00-05:00";
  const original = structuredClone(options.pinned);
  assert.throws(make, unavailable);
  const observed = await captureAssistedConversion(options);
  assert.ok(Object.isFrozen(observed));
  assert.deepEqual(observed, { form1ReceiptDigest: assistedForm1Digest(row, options.config.form2WorkflowHmacMaterial),
    convertedAt: stamp(-1) });
  assert.deepEqual(options.pinned, original);
  assert.deepEqual(state.selects, [query, query]);
  assert.deepEqual(state.reads, ["/crm/v8/org", "/crm/v8/org", "/crm/v8/Leads",
    "/crm/v8/org", "/crm/v8/org", "/crm/v8/Deals/" + dealId]);
  assert.equal(state.credentials.length, 12);
  assert.throws(make, unavailable);
  Object.assign(options.pinned, observed);
  assert.deepEqual(await verify(make()), { leadId, accountId, contactId, dealId, intakeSubmissionId: journeyId });
  assert.deepEqual(state.selects, [query, query, query, query]);
  records.lead.data[0].Converted_Date_Time = stamp(0);
  await assert.rejects(verify(make()));
  records.lead.data[0].Converted_Date_Time = stamp(-1);
  row.SESSION_VERSION++;
  await assert.rejects(verify(make()));
});

test("first observation cannot override existing pins or downgrade the private readers", async () => {
  for (const change of [
    f => { f.options.pinned.convertedAt = stamp(0); },
    f => { f.options.pinned.form1ReceiptDigest = hash("old"); },
    f => { f.options.pinned.contactId = dealId; },
    f => { f.options.config.environment = "production"; },
    f => { f.options.review.form1_reader.scopes.push("ZohoCRM.modules.leads.UPDATE"); },
    f => { f.options.connectionApp.credential.strictScope = false; },
    f => { f.state.at += 600_000; },
  ]) {
    const f = firstRead();
    change(f);
    await assert.rejects(captureAssistedConversion(f.options), unavailable);
    assert.equal(f.state.selects.length + f.state.reads.length + f.state.credentials.length, 0);
  }
  const f = firstRead();
  await assert.rejects(captureAssistedConversion(f.options, { leadId }), unavailable);
  assert.throws(() => createPrivateAssistedReaders(f.options, true), unavailable);
  assert.deepEqual(f.state.selects, []);
});

test("first observation requires the exact consumed session, conversion chronology and untouched linked Deal", async () => {
  for (const change of [
    f => { f.row.CRM_LEAD_ID = contactId; },
    f => { f.row.INTAKE_SUBMISSION_ID = "other"; },
    f => { delete f.row.REVOKED_AT; },
    f => { f.state.rows.push({ [TABLE]: f.row }); },
    f => { f.row.CONFIGURATION_REVISION = "b".repeat(40); },
    f => { f.row.PREFILL_HANDLE_CONSUMED_AT = stamp(-1); },
    f => { f.records.lead.data[0].Converted__s = false; },
    f => { f.records.lead.data[0].Converted_Date_Time = stamp(-3); },
    f => { f.records.lead.data[0].Converted_Date_Time = stamp(1); },
    f => { f.records.lead.data[0].Intake_Submission_ID = "other"; },
    f => { f.records.lead.data[0].Converted_Deal.id = "7000000000008"; },
    f => { f.records.lead.data[0].Converted_Contact.id = "7000000000008"; },
    f => { f.records.deal.data[0].Account_Name.id = "7000000000008"; },
    f => { f.records.deal.data[0].Intake_Submission_ID = "other"; },
    f => { f.records.deal.data[0].Stage = "Test Authorized"; },
    f => { f.records.deal.data[0].Modified_Time = stamp(-1); },
    f => { f.records.deal.data[0].Setup_Form_Submission_ID = "earlier"; },
    f => { f.records.deal.data[0].Go_Live_Approval_Status = "Approved"; },
    f => { f.records.deal.data[0].Approved_Test_Route = "Combined"; },
  ]) {
    const f = firstRead();
    change(f);
    await assert.rejects(captureAssistedConversion(f.options), unavailable);
    assert.equal(f.state.selects.length, 1);
  }
});

test("the closing session read rejects withdrawal, replacement or grant drift without disclosing provider data", async () => {
  for (const change of [
    f => { f.row.ROWID = "72"; },
    f => { f.row.SUBMISSION_CLAIM_ID = "10000000-0000-4000-8000-000000000003"; },
    f => { f.row.REVOKED_AT = stamp(0); },
    f => { f.state.active = false; },
    f => { f.state.at += 600_000; },
    f => { f.options.review.form1_reader.versionHash = hash("replacement"); },
    f => { f.options.pinned.journeyId = "another"; },
    f => { f.options.config.form1DestinationSha256 = hash("new"); },
    () => { throw new Error("Synthetic provider details"); },
  ]) {
    const f = firstRead();
    f.state.onSelect = () => { if (f.state.selects.length === 2) change(f); };
    await assert.rejects(captureAssistedConversion(f.options), error => {
      assert.match(String(error), unavailable);
      assert.equal(error.cause, undefined);
      assert.deepEqual(Object.keys(error), []);
      return true;
    });
    assert.deepEqual(f.state.selects, [query, query]);
    assert.equal(f.state.reads.length, 6);
  }
});

test("the actual private Form 2 verifier reads the same consumed receipt around the native conversion", async () => {
  const { make, verify, state, row } = fixture();
  const readers = make();
  assert.deepEqual(Object.keys(readers).sort(), ["conversionReader", "crm", "queryAssistedForm1"]);
  assert.deepEqual(Object.keys(readers.crm), ["getDeal"]);
  assert.deepEqual(Object.keys(readers.conversionReader), ["readConversion"]);
  assert.deepEqual(await verify(readers), { leadId, accountId, contactId, dealId, intakeSubmissionId: journeyId });
  assert.deepEqual(state.selects, [query, query]);
  assert.deepEqual(Object.keys(await readers.crm.getDeal(dealId)), DEAL_FIELDS);
  assert.deepEqual(state.reads, ["/crm/v8/org", "/crm/v8/org", "/crm/v8/Leads",
    "/crm/v8/org", "/crm/v8/org", "/crm/v8/Deals/" + dealId]);
  assert.equal(state.credentials.length, 12);
  state.rows = [{ ...row, UNREQUESTED: "omitted" }];
  assert.deepEqual(await readers.queryAssistedForm1(query), [{ [TABLE]: row }]);
});

test("identity-only pins, scope changes, grant aliases and the wrong project stop before any read", () => {
  for (const mutate of [
    o => { o.app.config = { ...o.app.config }; },
    o => { o.app.config = Object.freeze({ ...o.app.config, environment: "Production" }); },
    o => { o.connectionApp = o.app; },
    o => { o.connectionApp.config = Object.freeze({ ...o.app.config, projectId: "506" }); },
    o => { o.connectionApp.credential.strictScope = false; },
    o => { o.connectionApp.credential.getCurrentUser = () => "user"; },
    o => { o.app.credential.getCurrentUserType = () => "admin"; },
    o => { o.app.credential.strictScope = false; },
    o => { o.pinned.projectHash = hash("another"); },
    o => { o.review.expectedCatalystProjectIdSha256 = hash("another"); },
    o => { o.review.crmOrganizationHash = hash("another"); },
    o => { o.review.form2_reader.versionHash = hash("other"); },
    o => { o.pinned.contactId = o.pinned.accountId; },
    o => { o.review.form1_reader.principalHash = o.pinned.writer.principalHash; },
    o => { o.review.form1_reader.connectionHash = o.pinned.writer.connectionHash; },
    o => { o.review.form2_reader.principalHash = o.pinned.writer.principalHash; },
    o => { o.review.form1_reader.scopes.push("ZohoCRM.modules.leads.UPDATE"); },
    o => { delete o.review.form1_reader.versionHash; o.review.form1_reader.consentEvidenceHash = hash("old"); },
    o => { o.review.expiresAt = stamp(0); },
    o => { o.pinned.journeyId += "'"; },
  ]) {
    const f = fixture();
    mutate(f.options);
    assert.throws(f.make, unavailable);
    assert.equal(f.state.reads.length + f.state.selects.length + f.state.credentials.length, 0);
  }
});

test("only the fixed statement and signed receipt can reach the private reader", async () => {
  for (const params of [[query + " "], [query.replace(journeyId, "other")], [query, {}], ["SELECT * FROM " + TABLE]]) {
    const f = fixture();
    await assert.rejects(f.make().queryAssistedForm1(...params), unavailable);
    assert.deepEqual(f.state.selects, []);
  }
  for (const change of [
    f => { f.state.rows = []; },
    f => { f.state.rows.push({ [TABLE]: f.row }); },
    f => { f.row.SUBMISSION_CLAIM_ID = "10000000-0000-4000-8000-000000000003"; },
    f => { delete f.row.REVOKED_AT; },
    f => { f.state.rows = [{ [TABLE]: Object.create(f.row) }]; },
    f => { f.row.STATUS = "revoked"; },
    f => { f.state.onSelect = () => { throw new Error("Synthetic provider payload"); }; },
  ]) {
    const f = fixture();
    change(f);
    await assert.rejects(f.make().queryAssistedForm1(query), unavailable);
    assert.equal(f.state.credentials.length, 0);
  }
});

test("withdrawal, changed SDK identity and an expired review discard in-flight results and close the host", async () => {
  for (const change of [
    f => { f.state.active = false; },
    f => { f.state.at += 600_000; },
    f => { f.state.at -= 1; },
    f => { f.options.app.config = Object.freeze({ ...f.options.app.config }); },
    f => { f.options.connectionApp.connections = () => ({}); },
    f => { f.options.connectionApp.credential = { ...f.options.connectionApp.credential }; },
    f => { f.options.app.zcql = () => ({}); },
  ]) {
    for (const stage of ["onSelect", "onRecord"]) {
      const f = fixture();
      f.state[stage] = () => change(f);
      const readers = f.make();
      await assert.rejects(stage === "onSelect" ? readers.queryAssistedForm1(query) : readers.crm.getDeal(dealId), unavailable);
      f.state.active = true;
      const counts = structuredClone(f.state.credentials);
      await assert.rejects(readers.conversionReader.readConversion(leadId), unavailable);
      assert.deepEqual(f.state.credentials, counts);
    }
  }
});

test("a changed second session, conversion target or oversized provider record withholds lineage", async () => {
  for (const change of [
    f => { f.state.onRecord = () => { f.row.SUBMISSION_FINGERPRINT = hash("changed"); }; },
    f => { f.records.lead.data[0].Converted_Account.id = "7000000000055"; },
    f => { f.records.lead.data[0].extra = "z".repeat(131072); },
  ]) {
    const f = fixture();
    change(f);
    await assert.rejects(f.verify(f.make()));
  }
  const f = fixture();
  f.records.deal.data[0].Contact_Name.id = "7000000000055";
  await assert.rejects(f.make().crm.getDeal(dealId), unavailable);
});

test("a credential lookup losing authority cannot dispatch an organization or record request", async () => {
  const f = fixture();
  const connections = f.options.connectionApp.connections();
  f.options.connectionApp.connections = () => ({ async getConnectionCredentials(name) {
    const result = await connections.getConnectionCredentials(name);
    f.state.active = false;
    return result;
  } });
  await assert.rejects(f.make().conversionReader.readConversion(leadId), unavailable);
  assert.equal(f.state.credentials.length, 1);
  assert.deepEqual(f.state.reads, []);
});

test("a nearly exhausted review cannot start another managed lookup, request or statement", async () => {
  for (const budget of [1, 500]) {
    const f = fixture();
    f.options.checkRuntime = () => f.state.credentials.length ? budget : 30_000;
    await assert.rejects(f.make().crm.getDeal(dealId), unavailable);
    assert.equal(f.state.credentials.length, 1);
    assert.deepEqual(f.state.reads, []);
    const g = fixture();
    const readers = g.make();
    g.state.at += 600_000 - budget;
    await assert.rejects(readers.queryAssistedForm1(query), unavailable);
    assert.deepEqual(g.state.selects, []);
  }
});

test.after(() => {
  assert.deepEqual(guard.blocked, []);
  guard.restore();
});
