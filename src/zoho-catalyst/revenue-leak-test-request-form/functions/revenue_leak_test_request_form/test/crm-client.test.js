"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { Readable } = require("node:stream");
const test = require("node:test");
const { READ_FIELDS, createCrmClient, createCrmReader, createLeadBusinessReader,
  createSavedJourneyClient, savedJourneyId } = require("../lib/crm-client");
const { createConnectionAuthorizationProvider } = require("../lib/connection-boundary");

const RECORD_ID = "4000000001";
const EXISTING_JOURNEY = "journey_synthetic_001";
const RACE_WINNER = "journey_public_winner_002";
const MODIFIED = "2026-08-29T11:59:00.000Z";
const ZGID = "123456789";

function response(status, value) {
  const body = value === null ? null : Buffer.from(JSON.stringify(value), "utf8");
  return {
    status,
    headers: {
      get(name) {
        return String(name).toLowerCase() === "content-length" && body
          ? String(body.length) : null;
      },
    },
    body: body ? Readable.from([body]) : null,
  };
}

function record(journeyId, modified = MODIFIED) {
  return {
    data: [{ id: RECORD_ID, Modified_Time: modified, Intake_Submission_ID: journeyId }],
  };
}

function fixture(fetchImpl, options = {}) {
  const token = `Zoho-oauthtoken ${"a".repeat(32)}`;
  return createCrmClient({
    crmApiBaseUrl: "https://sandbox.zohoapis.com/crm/v8",
    crmOrganizationHash: crypto.createHash("sha256").update(ZGID).digest("hex"),
    outboundTimeoutMs: 1_000,
    outboundMaxBytes: 32_768,
  }, {
    readAuthorizationProvider: async () => token,
    writeAuthorizationProvider: async () => token,
    fetchImpl,
    ...options,
  });
}

const readerSettings = Object.freeze({
  deploymentEnvironment: "development", crmApiBaseUrl: "https://sandbox.zohoapis.com/crm/v8",
  crmOrganizationHash: crypto.createHash("sha256").update(ZGID).digest("hex"),
  outboundTimeoutMs: 1000, outboundMaxBytes: 32768,
});

test("the standalone Lead reader needs no writer and reads only a complete selected record", async () => {
  const calls = [];
  const lead = { ...Object.fromEntries(READ_FIELDS.map(field => [field, null])),
    ...record(EXISTING_JOURNEY).data[0] };
  const providers = {
    readAuthorizationProvider: async () => "Zoho-oauthtoken " + "a".repeat(32),
    async fetchImpl(url, options) {
      calls.push([url, options.method, options.redirect, options.body]);
      if (url.endsWith("/org")) return response(200, { org: [{ type: "sandbox", zgid: ZGID }] });
      return response(200, { data: [{ ...lead, Owner: { name: "unselected" } }] });
    },
  };
  const client = createCrmReader(readerSettings, providers);
  assert.ok(Object.isFrozen(client));
  assert.deepEqual(Object.keys(client).sort(), ["getRecord", "preflightReaderOrganization"]);
  assert.throws(() => createCrmClient(readerSettings, providers), { publicCode: "configuration_invalid" });
  await assert.rejects(client.getRecord("Deals", RECORD_ID), { publicCode: "configuration_invalid" });
  await assert.rejects(client.getRecord("Leads", RECORD_ID + "/other"));
  assert.deepEqual(calls, []);
  await client.preflightReaderOrganization();
  const actual = await client.getRecord("Leads", RECORD_ID);
  assert.ok(Object.isFrozen(actual));
  assert.deepEqual(actual, lead);
  const base = readerSettings.crmApiBaseUrl;
  const fields = new URLSearchParams({ fields: READ_FIELDS.join(",") });
  assert.deepEqual(calls, [base + "/org", base + "/org", base + "/Leads/" + RECORD_ID + "?" + fields]
    .map(url => [url, "GET", "error", undefined]));
  delete lead.Email;
  await assert.rejects(client.getRecord("Leads", RECORD_ID), { publicCode: "crm_dependency_failed" });
});

test("Lead inspection rejects unreviewed dependencies, sandbox mismatch and grant rotation", async () => {
  let token = "Zoho-oauthtoken " + "a".repeat(32);
  let sandbox = false;
  const calls = [];
  const providers = {
    readAuthorizationProvider: async () => token,
    async fetchImpl(url) {
      calls.push(new URL(url).pathname);
      if (url.endsWith("/org")) return response(200, { org: [{ type: sandbox ? "sandbox" : "production", zgid: ZGID }] });
      token = "Zoho-oauthtoken " + "b".repeat(32);
      return response(200, record(EXISTING_JOURNEY));
    },
  };
  for (const patch of [{ deploymentEnvironment: "production" }, { crmApiBaseUrl: "https://www.zohoapis.com/crm/v8" },
    { outboundTimeoutMs: 0 }, { outboundMaxBytes: 524289 }, { fields: ["Email"] }]) {
    assert.throws(() => createCrmReader({ ...readerSettings, ...patch }, providers), { publicCode: "configuration_invalid" });
  }
  for (const patch of [{ writeAuthorizationProvider: () => token }, { authorizationProvider: () => token },
    { fetchImpl: undefined }, { readAuthorizationProvider: null }]) {
    assert.throws(() => createCrmReader(readerSettings, { ...providers, ...patch }), { publicCode: "configuration_invalid" });
  }
  const client = createCrmReader(readerSettings, providers);
  await assert.rejects(client.getRecord("Leads", RECORD_ID), { publicCode: "connection_organization_mismatch" });
  sandbox = true;
  await assert.rejects(client.getRecord("Leads", RECORD_ID), { publicCode: "connection_organization_mismatch" });
  assert.deepEqual(calls, ["/crm/v8/org", "/crm/v8/org", "/crm/v8/Leads/" + RECORD_ID]);
});

function demoLead() {
  const target = { orgHash: readerSettings.crmOrganizationHash, module: "Leads", leadId: RECORD_ID };
  const modifiedTime = "2026-08-29T06:59:00-05:00";
  const fields = { Company: "Sample North", Primary_Service_Area: "00010",
    Normal_Business_Hours: null, Services_Handled: ["Drain Cleaning"] };
  const approval = { target, modifiedTime, synthetic: true, schemaVerified: true, automationContained: true,
    unconverted: true, serviceChoices: ["Drain Cleaning", "Water Heaters"],
    issuedAt: Date.parse(modifiedTime) + 1000, expiresAt: Date.parse(modifiedTime) + 301000 };
  const row = { id: RECORD_ID, Modified_Time: modifiedTime, Converted__s: false, ...fields, Entry_Offer: null,
    Free_Test_Contact_Consent: false, Intake_Submission_ID: null, Email: "unselected@example.invalid" };
  const state = { target, approval, row, fields, calls: [], at: approval.issuedAt, org: { type: "sandbox", zgid: ZGID },
    token: "a".repeat(32), result: { data: [row] } };
  const providers = {
    readAuthorizationProvider: async () => "Zoho-oauthtoken " + state.token,
    async fetchImpl(url, options) {
      state.calls.push([url, options.method, options.redirect, options.body]);
      if (url.endsWith("/org")) {
        state.afterOrg?.();
        return response(200, { org: [state.org] });
      }
      state.afterLead?.();
      return response(200, state.result);
    },
  };
  return Object.assign(state, { reader: (config = {}, transport = {}) =>
    createLeadBusinessReader({ ...readerSettings, ...config }, { ...providers, ...transport }, approval, () => state.at) });
}

test("private business review selects only the pinned Lead, returns four fields and never writes", async () => {
  const f = demoLead();
  const read = f.reader();
  const fields = new URLSearchParams({ fields: ["Company", "Primary_Service_Area", "Normal_Business_Hours",
    "Services_Handled", "Modified_Time", "Converted__s", "Entry_Offer", "Free_Test_Contact_Consent",
    "Intake_Submission_ID"].join(",") });
  const base = readerSettings.crmApiBaseUrl;
  assert.equal(typeof read, "function");
  for (const changes of [{ leadId: "4000000002" }, { orgHash: "c".repeat(64) }, { module: "Deals" }, { fields }]) {
    await assert.rejects(read({ ...f.target, ...changes }));
  }
  assert.deepEqual(f.calls, []);
  const result = await read({ ...f.target });
  assert.deepEqual(result, { target: f.target, environment: "sandbox", unconverted: true, eligible: true,
    modifiedTime: f.approval.modifiedTime, fields: f.fields });
  assert.ok(Object.isFrozen(result.fields.Services_Handled));
  Object.assign(f.row, { Primary_Service_Area: null, Services_Handled: null, $converted: false });
  const next = await read(f.target);
  assert.equal(next.fields.Primary_Service_Area, null);
  assert.equal(next.fields.Services_Handled, null);
  const pair = [base + "/org", base + "/Leads/" + RECORD_ID + "?" + fields]
    .map(url => [url, "GET", "error", undefined]);
  assert.deepEqual(f.calls, [...pair, ...pair]);
});

test("business review refuses a missing fixture approval, wrong organization or expanded authority", () => {
  for (const changes of [{ unconverted: false }, { synthetic: false }, { schemaVerified: false },
    { automationContained: false }, { modifiedTime: "2026-02-30T10:00:00+00:00" }, { serviceChoices: [] },
    { expiresAt: 0 }, { issuedAt: Date.parse("2026-08-29T11:58:00Z") }, { target: null }]) {
    const f = demoLead();
    Object.assign(f.approval, changes);
    assert.throws(f.reader, { publicCode: "configuration_invalid" });
    assert.deepEqual(f.calls, []);
  }
  const f = demoLead();
  for (const settings of [{ deploymentEnvironment: "production" }, { crmOrganizationHash: "e".repeat(64) },
    { crmApiBaseUrl: "https://www.zohoapis.com/crm/v8" }]) assert.throws(() => f.reader(settings));
  assert.throws(() => f.reader({}, { writeAuthorizationProvider: () => f.token }));
  assert.deepEqual(f.calls, []);
});

test("business review holds ambiguous versions, prior participation and missing conversion evidence", async () => {
  for (const changes of [{ id: "4000000002" }, { Modified_Time: "2026-08-29T11:59:00+00:00" },
    { Converted__s: true }, { Converted__s: null }, { Converted__s: "false" }, { $converted: true },
    { $converted: null }, { Converted_Contact: { id: "4000000003" } }, { Intake_Submission_ID: "started" },
    { Entry_Offer: "prior" }, { Free_Test_Contact_Consent: null }, { Free_Test_Contact_Consent: true },
    { Services_Handled: ["Unknown"] }, { Services_Handled: ["Drain Cleaning", "Drain Cleaning"] },
    { Services_Handled: "Drain Cleaning" }, { Normal_Business_Hours: {} }, { Primary_Service_Area: 1 },
    { Company: null }, { Company: " " }]) {
    const f = demoLead();
    Object.assign(f.row, changes);
    await assert.rejects(f.reader()(f.target));
  }
  for (const key of Object.keys(demoLead().row).filter(key => key !== "Email")) {
    const f = demoLead();
    delete f.row[key];
    await assert.rejects(f.reader()(f.target));
  }
});

test("business review refuses partial or conflicting sandbox results", async () => {
  for (const patch of [{ info: { more_records: true } }, { code: "INVALID_DATA" }, { status: "error" },
    { error: "invalid" }, { errors: ["missing"] }, { data: [] }]) {
    const f = demoLead();
    Object.assign(f.result, patch);
    await assert.rejects(f.reader()(f.target));
  }
  const f = demoLead();
  f.result.data.push(f.row);
  await assert.rejects(f.reader()(f.target));
});

for (const name of ["org", "row"]) {
  test("business review rejects conflicting evidence on the selected " + name, async () => {
    for (const patch of [{ status: "error", code: "RECORD_LOCKED" }, { status: "error" },
      { code: "RECORD_LOCKED" }, { error: "invalid" }, { errors: ["missing"] }, { info: { more_records: true } }]) {
      const f = demoLead();
      Object.assign(f[name], patch);
      await assert.rejects(f.reader()(f.target), { publicCode: "crm_dependency_failed" });
      assert.equal(f.calls.length, name === "org" ? 1 : 2);
    }
  });
}

test("sandbox business review checks the grant and authorization again around both GETs", async () => {
  for (const step of ["afterOrg", "afterLead"]) {
    for (const mutate of [f => { f.token = "b".repeat(32); }, f => { f.at = f.approval.expiresAt; },
      f => { f.target.leadId = "4000000002"; }, f => { f.approval.schemaVerified = false; },
      f => { f.approval.serviceChoices.reverse(); }, f => { f.approval.expiresAt++; }]) {
      const f = demoLead();
      f[step] = () => mutate(f);
      await assert.rejects(f.reader()(f.target));
      assert.equal(f.calls.length, step === "afterOrg" ? 1 : 2);
    }
  }
  const f = demoLead();
  f.org.type = "production";
  await assert.rejects(f.reader()(f.target), { publicCode: "connection_organization_mismatch" });
  assert.equal(f.calls.length, 1);
});

function savedHandoff() {
  const f = demoLead();
  const calls = [];
  const saved = structuredClone({ target: f.target, environment: "sandbox", unconverted: true,
    eligible: true, modifiedTime: f.approval.modifiedTime, fields: f.fields });
  const after = { ...saved, modifiedTime: "2026-08-29T06:59:01-05:00", journeyId: savedJourneyId(f.target) };
  const ack = { status: "success", code: "SUCCESS", details: { id: RECORD_ID, Modified_Time: after.modifiedTime } };
  const writerToken = "Zoho-oauthtoken " + "w".repeat(32);
  const providers = {
    readAuthorizationProvider: async () => "Zoho-oauthtoken " + f.token,
    async fetchImpl(url, options) {
      const writer = options.headers.Authorization === writerToken;
      calls.push({ url, options, writer });
      if (url.endsWith("/org")) {
        if (writer) f.writerChecked?.();
        return response(200, { org: [writer ? f.writerOrg : f.org] });
      }
      if (options.method !== "PUT") return response(200, f.result);
      f.commit();
      return f.reply();
    },
  };
  const client = (writer = true, options = {}) => createSavedJourneyClient(readerSettings, {
    ...providers, ...(writer ? { writeAuthorizationProvider: async () => f.writerToken } : {}), ...options,
  }, f.approval, () => f.at);
  return Object.assign(f, { saved, after, client, writerToken, writerOrg: { ...f.org }, ack, traffic: calls,
    commit: () => Object.assign(f.row, { Intake_Submission_ID: after.journeyId, Modified_Time: after.modifiedTime }),
    reply: () => response(200, { data: [ack] }),
    writes: () => calls.filter(call => call.options.method === "PUT") });
}

test("a separate saved Journey reader exposes only the selected blank or initialized Lead", async () => {
  const f = savedHandoff();
  const audit = f.client(false);
  assert.ok(Object.isFrozen(audit));
  assert.deepEqual(Object.keys(audit).sort(), ["readInitialized", "readSaved"]);
  assert.deepEqual(await audit.readSaved(), f.saved);
  await assert.rejects(audit.readInitialized());
  f.commit();
  await assert.rejects(audit.readSaved());
  await assert.rejects(f.reader()(f.target));
  // A separately reviewed recovery may be later than the original save.
  f.approval.modifiedTime = f.after.modifiedTime;
  f.approval.issuedAt = ++f.at;
  const current = await f.client(false).readInitialized();
  assert.deepEqual(current, f.after);
  assert.ok(Object.isFrozen(current) && Object.isFrozen(current.fields.Services_Handled));
  for (const patch of [{ Converted__s: true }, { Entry_Offer: "changed" }, { Free_Test_Contact_Consent: true },
    { Intake_Submission_ID: RACE_WINNER }, { Modified_Time: f.saved.modifiedTime },
    { Modified_Time: "2026-08-29T06:59:02-05:00" }, { id: RECORD_ID + "0" }]) {
    f.result.data = [{ ...f.row, ...patch }];
    await assert.rejects(f.client(false).readInitialized());
  }
  assert.deepEqual(f.writes(), []);
});

test("saved Journey access is confined to the approved Lead before resolving either connection", async () => {
  const f = savedHandoff();
  for (const patch of [{ module: "Deals" }, { orgHash: "" }, { leadId: "missing" }, { agent: true }]) {
    assert.throws(() => savedJourneyId({ ...f.target, ...patch }));
  }
  assert.throws(() => f.client(true, { onDiagnostic: () => {} }));
  assert.throws(() => f.client(true, { writeAuthorizationProvider: null }));
  let checks = 0;
  const client = f.client(true, { readAuthorizationProvider: () => { checks++; return f.writerToken; } });
  f.approval.automationContained = false;
  await assert.rejects(client.readSaved());
  await assert.rejects(client.readInitialized());
  await assert.rejects(client.initialize(f.saved, () => true));
  assert.equal(checks, 0);
  assert.deepEqual(f.traffic, []);
});

test("a fresh initialization admits the same whole second and rejects a stale version even with a matching reply", async () => {
  const f = savedHandoff();
  f.approval.issuedAt = f.at += 450;
  assert.deepEqual(await f.client().initialize(f.saved, () => true), f.after);
  const stale = savedHandoff();
  stale.approval.issuedAt = stale.at += 1000;
  await assert.rejects(stale.client().initialize(stale.saved, () => true), {
    publicCode: "reconciliation_required", ambiguous: true,
  });
  assert.equal(stale.writes().length, 1);
});

test("one saved-Lead attempt sets only its canonical Journey under the original version and suppresses automation", async () => {
  const f = savedHandoff();
  const writer = f.client();
  assert.ok(Object.isFrozen(writer));
  assert.deepEqual(Object.keys(writer).sort(), ["initialize", "readInitialized", "readSaved"]);
  const approve = async () => {
    assert.ok(f.traffic.at(-1).writer && f.traffic.at(-1).url.endsWith("/org"));
    return true;
  };
  const first = writer.initialize(f.saved, approve);
  await assert.rejects(writer.initialize(f.saved, approve));
  assert.deepEqual(await first, f.after);
  assert.deepEqual(f.traffic.map(c => [c.options.method, c.writer]), [
    ["GET", false], ["GET", false], ["GET", true], ["PUT", true], ["GET", false], ["GET", false],
  ]);
  const [{ url, options }] = f.writes();
  assert.equal(url, readerSettings.crmApiBaseUrl + "/Leads/" + RECORD_ID);
  assert.equal(options.redirect, "error");
  assert.equal(options.headers["If-Unmodified-Since"], f.saved.modifiedTime);
  assert.deepEqual(JSON.parse(options.body), { data: [{ id: RECORD_ID, Intake_Submission_ID: f.after.journeyId }],
    trigger: [], skip_feature_execution: [{ name: "cadences" }] });
  assert.deepEqual(await f.client(false).readInitialized(), f.after);
});

test("saved initialization holds on a stale snapshot, earlier Journey, grant drift or lost authority before dispatch", async () => {
  for (const change of [
    f => { f.row.Company = "Different"; }, f => { f.row.Modified_Time = f.after.modifiedTime; },
    f => { f.saved.target.leadId += "1"; }, f => { f.row.Intake_Submission_ID = f.after.journeyId; },
    f => { f.writerOrg.type = "production"; }, f => { f.writerOrg.zgid = "123"; },
    f => { f.writerChecked = () => { f.writerToken += "X"; }; },
    f => { f.approve = async () => false; }, f => { f.approve = async () => "true"; },
    f => { f.approve = async () => { f.at = f.approval.expiresAt; return true; }; },
    f => { f.approve = async () => { f.approval.automationContained = false; return true; }; },
    f => { f.approve = async () => { f.saved.fields.Company += " changed"; return true; }; },
  ]) {
    const f = savedHandoff();
    const writer = f.client();
    change(f);
    await assert.rejects(writer.initialize(f.saved, f.approve ?? (() => true)));
    assert.deepEqual(f.writes(), []);
  }
});

test("a missing acknowledgement, conflicting response or changed poststate requires reconciliation after one PUT", async () => {
  for (const reply of [
    () => { throw new Error("synthetic lost acknowledgement"); },
    f => response(412, { data: [f.ack] }), f => response(200, { data: [f.ack, f.ack] }),
    f => response(200, { data: [f.ack], error: "failed" }),
    f => response(200, { data: [{ ...f.ack, status: "error" }] }),
    f => response(200, { data: [{ ...f.ack, details: { id: RECORD_ID + "0" } }] }),
    f => response(200, { data: [{ ...f.ack, details: { id: RECORD_ID, Modified_Time: f.saved.modifiedTime } }] }),
    ...[{ Intake_Submission_ID: RACE_WINNER }, { Company: "Other" }, { Modified_Time: MODIFIED },
      { Converted__s: true }, { Services_Handled: null }, { Primary_Service_Area: "00020" },
      { Normal_Business_Hours: "Closed" }].map(patch => f => {
      Object.assign(f.row, patch);
      return response(200, { data: [f.ack] });
    }),
  ]) {
    const f = savedHandoff();
    f.reply = () => reply(f);
    const writer = f.client();
    await assert.rejects(writer.initialize(f.saved, () => true), {
      publicCode: "reconciliation_required", ambiguous: true,
    });
    await assert.rejects(writer.initialize(f.saved, () => true));
    assert.equal(f.writes().length, 1);
    assert.equal(f.traffic.at(-1).options.method, "GET");
    assert.equal(f.traffic.at(-1).writer, false);
  }
});

test("the reader requires exactly one pinned sandbox before accessing a Lead", async () => {
  const expected = { type: "sandbox", zgid: ZGID };
  for (const org of [
    [{ zgid: ZGID }], [{ ...expected, type: "production" }], [{ ...expected, type: "developer" }],
    [{ ...expected, zgid: "987654321" }], [expected, expected],
  ]) {
    const requests = [];
    const crm = fixture(async (url, { method }) => {
      requests.push([method, url]);
      return response(200, { org });
    });
    await assert.rejects(crm.getRecord("Leads", RECORD_ID), { publicCode: "connection_organization_mismatch" });
    assert.deepEqual(requests, [["GET", "https://sandbox.zohoapis.com/crm/v8/org"]]);
  }
});

test("replacing the writer after preflight requires a new sandbox check before PUT", async () => {
  let resolutions = 0;
  const methods = [];
  const crm = fixture(async (url, { method }) => {
    methods.push(method);
    assert.ok(url.endsWith("/org"));
    const type = methods.length === 1 ? "sandbox" : "production";
    return response(200, { org: [{ type, zgid: ZGID }] });
  }, {
    writeAuthorizationProvider: async () => `Zoho-oauthtoken ${(++resolutions <= 2 ? "a" : "b").repeat(32)}`,
  });
  await crm.preflightAssistedWrite();
  const update = { Intake_Submission_ID: EXISTING_JOURNEY, First_Name: "Example" };
  await assert.rejects(
    crm.completeAssistedSubmission("Leads", record(EXISTING_JOURNEY).data[0], update, MODIFIED),
    { publicCode: "connection_organization_mismatch" },
  );
  assert.deepEqual(methods, ["GET", "GET"]);
});

test("an explicit check never authorizes a later GET or PUT with the same credential", async () => {
  for (const writer of [false, true]) {
    const methods = [];
    const crm = fixture(async (url, { method }) => {
      methods.push(method);
      assert.equal(url, "https://sandbox.zohoapis.com/crm/v8/org");
      const type = methods.length === 1 ? "sandbox" : "production";
      return response(200, { org: [{ type, zgid: ZGID }] });
    });
    if (writer) await crm.preflightAssistedWrite();
    else await crm.preflightReaderOrganization();
    const patch = { Intake_Submission_ID: EXISTING_JOURNEY, First_Name: "Example" };
    await assert.rejects(writer
      ? crm.completeAssistedSubmission("Leads", record(EXISTING_JOURNEY).data[0], patch, MODIFIED)
      : crm.getRecord("Leads", RECORD_ID), { publicCode: "connection_organization_mismatch" });
    assert.deepEqual(methods, ["GET", "GET"]);
  }
});

test("each role rechecks its credential across its own organization read", async () => {
  for (const writer of [false, true]) {
    let resolutions = 0;
    const changed = async () => `Zoho-oauthtoken ${(++resolutions === 1 ? "a" : "b").repeat(32)}`;
    const wrong = async () => assert.fail("incorrect role");
    const crm = fixture(async () => response(200, { org: [{ type: "sandbox", zgid: ZGID }] }), {
      readAuthorizationProvider: writer ? wrong : changed,
      writeAuthorizationProvider: writer ? changed : wrong,
    });
    await assert.rejects(writer ? crm.preflightAssistedWrite() : crm.preflightReaderOrganization(),
      { publicCode: "connection_organization_mismatch" });
    assert.equal(resolutions, 2);
  }
});

test("existing CRM journey is authoritative and is never rewritten", async () => {
  const requests = [];
  const crm = fixture(async (url, options) => {
    requests.push({ url, options });
    if (url.endsWith("/org")) return response(200, { org: [{ type: "sandbox", zgid: ZGID }] });
    return response(200, record(EXISTING_JOURNEY));
  });
  const result = await crm.getOrInitializeJourney("Leads", RECORD_ID);
  assert.equal(result.journeyId, EXISTING_JOURNEY);
  assert.equal(result.initialized, false);
  assert.deepEqual(requests.map(({ options }) => options.method), ["GET", "GET"]);
});

test("blank CRM journey is initialized once with a version-fenced write and exact readback", async () => {
  const requests = [];
  let journey = "";
  const crm = fixture(async (url, options) => {
    requests.push({ url, options });
    if (url.endsWith("/org")) return response(200, { org: [{ type: "sandbox", zgid: ZGID }] });
    if (options.method === "PUT") {
      const payload = JSON.parse(options.body);
      assert.equal(options.headers["If-Unmodified-Since"], MODIFIED);
      assert.deepEqual(payload.trigger, []);
      journey = payload.data[0].Intake_Submission_ID;
      return response(200, { data: [{ status: "success", code: "SUCCESS",
        details: { id: RECORD_ID } }] });
    }
    return response(200, record(journey));
  });
  const result = await crm.getOrInitializeJourney("Leads", RECORD_ID);
  assert.match(result.journeyId, /^f1a_[a-f0-9]{40}$/);
  assert.equal(result.journeyId, savedJourneyId(demoLead().target));
  assert.equal(result.initialized, true);
  assert.equal(requests.filter(({ options }) => options.method === "PUT").length, 1);
});

test("a concurrent canonical journey wins a 412 race without a second write", async () => {
  const requests = [];
  let reads = 0;
  const crm = fixture(async (url, options) => {
    requests.push({ url, options });
    if (url.endsWith("/org")) return response(200, { org: [{ type: "sandbox", zgid: ZGID }] });
    if (options.method === "PUT") return response(412, { data: [] });
    reads += 1;
    return response(200, record(reads === 1 ? "" : RACE_WINNER,
      reads === 1 ? MODIFIED : "2026-08-29T12:00:00.000Z"));
  });
  const result = await crm.getOrInitializeJourney("Leads", RECORD_ID);
  assert.equal(result.journeyId, RACE_WINNER);
  assert.equal(result.initialized, false);
  assert.equal(requests.filter(({ options }) => options.method === "PUT").length, 1);
});

test("a stale blank record fails closed when no canonical winner is readable", async () => {
  const crm = fixture(async (url, options) => {
    if (url.endsWith("/org")) return response(200, { org: [{ type: "sandbox", zgid: ZGID }] });
    if (options.method === "PUT") return response(412, { data: [] });
    return response(200, record(""));
  });
  await assert.rejects(crm.getOrInitializeJourney("Leads", RECORD_ID),
    { publicCode: "record_stale", status: 409 });
});

test("only typed CRM receipts compare equivalent supported timestamps", () => {
  const crm = fixture(async () => assert.fail("comparison must not access CRM"));
  const expected = "2026-08-29T12:00:00+00:00";
  const equivalent = "2026-08-29T07:00:00-05:00";
  for (const field of ["Free_Test_Contact_Consent_At", "Free_Test_Request_Submitted_At"]) {
    assert.equal(crm.recordMatches({ [field]: equivalent }, { [field]: expected }), true);
    assert.equal(crm.recordMatches({ [field]: "2026-08-29T17:30:00+05:30" },
      { [field]: expected }), true);
    assert.equal(crm.recordMatches({ [field]: "2026-08-29T07:00:01-05:00" },
      { [field]: expected }), false);
    for (const invalid of [
      null, undefined, "", "2026-08-29T12:00:00", "2026-08-29T12:00:00Z",
      "2026-08-29T12:00:00.000+00:00", "2026-08-29T12:00:00+00:00 ",
      "2026-02-29T12:00:00+00:00", "2026-02-30T12:00:00+00:00",
      "2026-13-01T12:00:00+00:00", "2026-08-29T24:00:00+00:00",
      "2026-08-29T12:60:00+00:00", "2026-08-29T12:00:60+00:00",
      "2026-08-29T12:00:00+24:00", "2026-08-29T12:00:00+00:60",
      "0000-01-01T00:00:00+00:00", "+010000-01-01T00:00:00+00:00",
    ]) {
      assert.equal(crm.recordMatches({ [field]: invalid }, { [field]: expected }), false);
      assert.equal(crm.recordMatches({ [field]: invalid }, { [field]: invalid }), false);
    }
  }
  for (const field of ["Source_Page", "Modified_Time"]) {
    assert.equal(crm.recordMatches({ [field]: equivalent }, { [field]: expected }), false);
  }
});

test("a successful CRM update reconciles normalized receipt offsets without another write", async () => {
  let puts = 0;
  const diagnostics = [];
  const original = record(EXISTING_JOURNEY).data[0];
  let stored = { ...original };
  const patch = {
    Intake_Submission_ID: EXISTING_JOURNEY,
    Free_Test_Contact_Consent_At: "2026-08-29T12:00:00+00:00",
    Free_Test_Request_Submitted_At: "2026-08-29T12:00:00+00:00",
  };
  const crm = fixture(async (url, options) => {
    if (url.endsWith("/org")) return response(200, { org: [{ type: "sandbox", zgid: ZGID }] });
    if (options.method === "PUT") {
      puts += 1;
      assert.equal(options.headers["If-Unmodified-Since"], MODIFIED);
      assert.deepEqual(JSON.parse(options.body).data, [{ id: RECORD_ID, ...patch }]);
      stored = {
        ...original, ...patch, Modified_Time: "2026-08-29T07:00:02-05:00",
        Free_Test_Contact_Consent_At: "2026-08-29T07:00:00-05:00",
        Free_Test_Request_Submitted_At: "2026-08-29T07:00:00-05:00",
      };
      return response(200, { data: [{ status: "success", code: "SUCCESS",
        details: { id: RECORD_ID } }] });
    }
    return response(200, { data: [stored] });
  }, {
    onDiagnostic(event) {
      diagnostics.push(event);
      throw new Error("synthetic diagnostic callback failure");
    },
  });
  const completed = await crm.completeAssistedSubmission("Leads", original, patch, MODIFIED);
  assert.equal(completed.replayed, false);
  const replay = await crm.completeAssistedSubmission("Leads", completed.record, patch,
    completed.record.Modified_Time);
  assert.equal(replay.replayed, true);
  assert.equal(puts, 1);
  assert.equal(diagnostics.some(({ stage }) => stage === "writer_organization"), true);
  assert.equal(diagnostics.some(({ stage }) => stage === "crm_write"), true);
  assert.equal(diagnostics.some(({ stage }) => stage === "crm_readback"), true);
  await assert.rejects(() => crm.completeAssistedSubmission("Leads", original, patch,
    "2026-08-29T11:59:00+00:00"), { status: 409, publicCode: "record_stale" });
  assert.equal(puts, 1);
});

test("writer preflight performs only an organization GET and ignores callback rejection", async () => {
  const methods = [];
  let writerCredentials = 0;
  const crm = fixture(async (url, options) => {
    assert.equal(url, "https://sandbox.zohoapis.com/crm/v8/org");
    methods.push(options.method);
    return response(200, { org: [{ type: "sandbox", zgid: ZGID }] });
  }, {
    readAuthorizationProvider: async () => assert.fail("preflight must use the writer"),
    writeAuthorizationProvider: async () => {
      writerCredentials += 1;
      return `Zoho-oauthtoken ${"a".repeat(32)}`;
    },
    onDiagnostic: async () => { throw new Error("synthetic callback rejection"); },
  });
  assert.deepEqual(await crm.preflightAssistedWrite(), { ok: true });
  assert.deepEqual(await crm.preflightAssistedWrite(), { ok: true });
  assert.deepEqual(methods, ["GET", "GET"]);
  assert.equal(writerCredentials, 4);
});

test("writer credential failures retain only safe SDK code and numeric HTTP status", async () => {
  const privateText = "synthetic-private-provider-canary";
  for (const [code, statusCode, expectedCode, expectedStatus] of [
    ["INVALID_OAUTHTOKEN", 401, "INVALID_OAUTHTOKEN", 401],
    [privateText, privateText, null, null],
  ]) {
    const diagnostics = [];
    const provider = createConnectionAuthorizationProvider({
      connections: () => ({
        getConnectionCredentials: async () => {
          throw Object.assign(new Error(privateText), { code, statusCode, payload: privateText });
        },
      }),
    }, "synthetic_writer", 1000);
    const crm = fixture(async () => assert.fail("failed credentials must precede HTTP"), {
      writeAuthorizationProvider: provider,
      onDiagnostic: (event) => diagnostics.push(event),
    });
    await assert.rejects(() => crm.preflightAssistedWrite(), (error) => {
      assert.equal(error.publicCode, "connection_unavailable");
      assert.deepEqual(error.diagnostic, {
        stage: "writer_credentials", httpStatus: expectedStatus, providerCode: expectedCode,
      });
      assert.equal(JSON.stringify(error).includes(privateText), false);
      assert.equal(error.message.includes(privateText), false);
      return true;
    });
    assert.equal(diagnostics.length, 1);
    assert.equal(JSON.stringify(diagnostics).includes(privateText), false);
  }
});

test("writer organization rejection exposes only an allowlisted provider code", async () => {
  const privateText = "synthetic-private-organization-canary";
  for (const code of ["OAUTH_SCOPE_MISMATCH", privateText, { code: privateText }]) {
    const diagnostics = [];
    const methods = [];
    const crm = fixture(async (_url, options) => {
      methods.push(options.method);
      return response(401, { code, message: privateText, details: { id: privateText } });
    }, { onDiagnostic: (event) => diagnostics.push(event) });
    await assert.rejects(() => crm.preflightAssistedWrite(), (error) => {
      assert.equal(error.publicCode, "connection_organization_mismatch");
      assert.deepEqual(error.diagnostic, {
        stage: "writer_organization", httpStatus: 401,
        providerCode: code === "OAUTH_SCOPE_MISMATCH" ? code : null,
      });
      assert.equal(JSON.stringify(error).includes(privateText), false);
      return true;
    });
    assert.deepEqual(methods, ["GET"]);
    assert.equal(JSON.stringify(diagnostics).includes(privateText), false);
  }
});

test("malformed credentials and null diagnostic metadata keep the controlled failure", async () => {
  for (const writeAuthorizationProvider of [
    async () => null,
    async () => { throw Object.assign(new Error("synthetic private error"), { diagnostic: null }); },
    createConnectionAuthorizationProvider({
      connections: () => ({
        getConnectionCredentials: async () => ({ headers: {}, parameters: null }),
      }),
    }, "synthetic_writer", 1000),
  ]) {
    const crm = fixture(async () => assert.fail("malformed credentials must precede HTTP"), {
      writeAuthorizationProvider,
    });
    await assert.rejects(() => crm.preflightAssistedWrite(), (error) => {
      assert.equal(error.publicCode, "connection_unavailable");
      assert.deepEqual(error.diagnostic, {
        stage: "writer_credentials", httpStatus: null, providerCode: null,
      });
      return true;
    });
  }
});

test("a local Connection timeout is not reported as a provider HTTP response", async () => {
  const crm = fixture(async () => assert.fail("timed-out credentials must precede HTTP"), {
    writeAuthorizationProvider: createConnectionAuthorizationProvider({
      connections: () => ({ getConnectionCredentials: () => new Promise(() => {}) }),
    }, "synthetic_writer", 1),
  });
  await assert.rejects(() => crm.preflightAssistedWrite(), (error) => {
    assert.equal(error.publicCode, "connection_unavailable");
    assert.deepEqual(error.diagnostic, {
      stage: "writer_credentials", httpStatus: null, providerCode: null,
    });
    return true;
  });
});

test("CRM write rejection keeps safe diagnostics without retrying or leaking its payload", async () => {
  const privateText = "synthetic-private-write-canary";
  for (const code of ["INVALID_DATA", "DUPLICATE_DATA", privateText]) {
    let puts = 0;
    const diagnostics = [];
    const crm = fixture(async (url, options) => {
      if (url.endsWith("/org")) return response(200, { org: [{ type: "sandbox", zgid: ZGID }] });
      if (options.method === "PUT") {
        puts += 1;
        return response(400, { data: [{ code, message: privateText,
          details: { api_name: privateText, value: privateText } }] });
      }
      return response(200, record(EXISTING_JOURNEY));
    }, { onDiagnostic: (event) => diagnostics.push(event) });
    await assert.rejects(() => crm.completeAssistedSubmission("Leads",
      record(EXISTING_JOURNEY).data[0],
      { Intake_Submission_ID: EXISTING_JOURNEY, First_Name: "ZZZ" }, MODIFIED), (error) => {
      assert.equal(error.publicCode, "reconciliation_required");
      assert.equal(error.ambiguous, true);
      assert.deepEqual(error.diagnostic, {
        stage: "crm_write", httpStatus: 400, providerCode: code === privateText ? null : code,
      });
      assert.equal(JSON.stringify(error).includes(privateText), false);
      return true;
    });
    assert.equal(puts, 1);
    assert.equal(JSON.stringify(diagnostics).includes(privateText), false);
  }
});
