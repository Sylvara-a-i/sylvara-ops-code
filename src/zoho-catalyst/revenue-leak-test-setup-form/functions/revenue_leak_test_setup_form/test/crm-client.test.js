"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { CrmClientError, READ_FIELDS, createCrmClient, createCrmReader } = require("../lib/crm-client");
const { verifySandboxConnection } = require("../../../tools/verify-sandbox-connection");

const IDS = Object.freeze({
  contact: `${"9".repeat(17)}1`,
  account: `${"9".repeat(17)}2`,
  deal: `${"9".repeat(17)}3`,
});
const OLD_TIME = "2026-08-14T12:00:00-05:00";
const NEW_TIME = "2026-08-14T12:01:00-05:00";
const READ_AUTHORIZATION = "Zoho-oauthtoken SyntheticReadToken123456789";
const WRITE_AUTHORIZATION = "Zoho-oauthtoken SyntheticWriteToken12345678";
const SYNTHETIC_ORG_REFERENCE = "200000000000001";
const CRM_ORGANIZATION_HASH = require("node:crypto")
  .createHash("sha256")
  .update(SYNTHETIC_ORG_REFERENCE, "utf8")
  .digest("hex");
const CONFIGURATION_REFERENCE =
  `form2cfgv1:7200000000001:${"a".repeat(40)}`;
const PROTECTED_DEAL_FIELDS = Object.freeze({
  Pipeline: "Synthetic Other Pipeline",
  Stage: "Synthetic Other Stage",
  Setup_Access_Issue_Request_ID: "20000000-0000-4000-8000-000000000002",
  Deployment_Record_ID: "synthetic-deployment-reference",
  Free_Test_Authorization_Status: "Signed",
  Authorization_Signed_At: "2026-08-14T18:05:00.987Z",
  Go_Live_Approval_Status: "Approved",
  Go_Live_Approved_At: "2026-08-14T18:10:00.654Z",
  Test_Status: "Live",
  Test_Phone_Number: "555-010-2200",
});

function config(overrides = {}) {
  return {
    crmApiBaseUrl: "https://sandbox.zohoapis.com/crm/v8",
    outboundTimeoutMs: 5000,
    outboundMaxBytes: 131072,
    crmOrganizationHash: CRM_ORGANIZATION_HASH,
    ...overrides,
  };
}

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function existingRecords() {
  return {
    contact: {
      id: IDS.contact,
      Modified_Time: OLD_TIME,
      Account_Name: { id: IDS.account },
      First_Name: "Casey",
      Last_Name: "Tester",
      Decision_Maker_Role: "Owner / Founder",
      Title: "Owner",
      Decision_Authority: "Authorized Signer",
      Email: "casey@example.invalid",
      Mobile: "555-010-2000",
    },
    account: {
      id: IDS.account,
      Modified_Time: OLD_TIME,
      Primary_Contact: { id: IDS.contact },
      Account_Name: "Synthetic Plumbing",
      Legal_Business_Name: "Synthetic Plumbing LLC",
      Phone: "555-010-2100",
      Phone_System_Provider: "Synthetic PBX",
      Primary_Service_Area: "Synthetic County",
      Normal_Business_Hours: "Monday-Friday 08:00-17:00",
      Field_Team_Size_Band: "Synthetic Approved Band",
      Services_Handled: ["Drain Cleaning"],
      Other_Service_Details: null,
    },
    deal: {
      ...Object.fromEntries(READ_FIELDS.Deals.map((field) => [field, null])),
      id: IDS.deal,
      Modified_Time: OLD_TIME,
      Pipeline: "Revenue Desk Sales",
      Stage: "Setup and Authorization",
      Account_Name: { id: IDS.account },
      Contact_Name: { id: IDS.contact },
      Setup_Access_Issue_Request_ID: "10000000-0000-4000-8000-000000000001",
      Current_Call_Handling: "Office Staff / Dispatcher",
      Requested_Test_Route: "No Answer / Overflow Only",
      Approved_Test_Route: "No Answer / Overflow Only",
      Alert_Recipient_Mobile: "555-010-2600",
      Setup_Access_Issued_At: "2026-08-14T17:55:00.000Z",
      Setup_Access_Verified_At: "2026-08-14T17:58:00.000Z",
      Configuration_Version: null,
      Deployment_Record_ID: null,
      Free_Test_Authorization_Status: "Not Sent",
      Authorization_Signed_At: null,
      Go_Live_Approval_Status: "Not Ready",
      Go_Live_Approved_At: null,
      Test_Status: "Not Started",
      Test_Duration_Days: 7,
      Test_Call_Limit: 25,
      Test_Scope_Version: "scope-v1",
      Entry_Offer: "Free Test",
      Submission_Channel: "Website",
      Free_Test_Request_Submitted_At: "2026-08-14T11:00:00-05:00",
      Intake_Submission_ID: "synthetic-intake-0001",
      Free_Test_Request_Notes: "Synthetic request",
    },
  };
}

function updates() {
  return {
    contactUpdate: {
      First_Name: "Casey",
      Last_Name: "Tester",
      Decision_Maker_Role: "Owner / Founder",
      Title: "Owner",
      Decision_Authority: "Authorized Signer",
    },
    accountUpdate: {
      Account_Name: "Synthetic Plumbing",
      Legal_Business_Name: "Synthetic Plumbing LLC",
      Phone: "555-010-2100",
      Phone_System_Provider: "Synthetic PBX",
      Primary_Service_Area: "Synthetic County",
      Normal_Business_Hours: "Monday-Friday 08:00-17:00",
      Field_Team_Size_Band: "Synthetic Approved Band",
      Services_Handled: ["Drain Cleaning"],
      Other_Service_Details: null,
    },
    dealUpdate: {
      Target_Start_Date: "2026-08-20",
      No_Answer_Delay: "5 Rings",
      Forwarding_Administrator_Name: "Synthetic Administrator",
      Forwarding_Administrator_Mobile: "555-010-2300",
      Approved_Fallback_Destination: "On-Call Mobile",
      Approved_Fallback_Number: "555-010-2400",
      Rollback_Contact_Name: "Synthetic Rollback Contact",
      Rollback_Contact_Mobile: "555-010-2500",
      Urgent_Call_Handling: "Alert + Capture Callback",
      Existing_Customer_Call_Handling: "Capture Callback Only",
      Alert_Recipient_Name: "Synthetic Alert Recipient",
      Alert_Recipient_Email: "alerts@example.invalid",
      Authorized_Representative_Confirmed: true,
      Test_Scope_Accepted: true,
      Authority_Confirmed_At: "2026-08-14T18:00:00.000Z",
      Test_Scope_Accepted_At: "2026-08-14T18:00:00.000Z",
      Setup_Form_Submission_ID: "synthetic-submission-0001",
      Setup_Form_Version: "form2-v1",
      Setup_Form_Submitted_At: "2026-08-14T18:00:00.000Z",
      Setup_Access_Status: "Submitted",
      Configuration_Version: CONFIGURATION_REFERENCE,
    },
  };
}

function acknowledgment(recordId) {
  return {
    data: [{
      code: "SUCCESS",
      details: { id: recordId, Modified_Time: NEW_TIME },
      message: "record updated",
      status: "success",
    }],
  };
}

function compositeAcknowledgment() {
  return {
    __composite_requests: [IDS.contact, IDS.account, IDS.deal].map((recordId) => ({
      code: "SUCCESS",
      details: { response: { status_code: 200, body: acknowledgment(recordId) } },
      message: "composite sub request executed successfully",
      status: "success",
    })),
  };
}

function duplicateRollbackAcknowledgment() {
  return {
    __composite_requests: [
      {
        code: "ROLLBACK_PERFORMED",
        details: { rollbacked_by_sub_request_index: 2 },
        message: "synthetic rollback",
        status: "error",
      },
      {
        code: "ROLLBACK_PERFORMED",
        details: { rollbacked_by_sub_request_index: 2 },
        message: "synthetic rollback",
        status: "error",
      },
      {
        code: "SUCCESS",
        details: {
          response: {
            status_code: 400,
            body: {
              data: [{
                code: "DUPLICATE_DATA",
                details: { api_name: "Setup_Form_Submission_ID" },
                message: "synthetic duplicate",
                status: "error",
              }],
            },
          },
        },
        message: "synthetic sub request executed",
        status: "success",
      },
    ],
  };
}

function afterRecords(selectedUpdates = updates()) {
  const existing = existingRecords();
  return {
    contact: { ...existing.contact, ...selectedUpdates.contactUpdate, Modified_Time: NEW_TIME },
    account: { ...existing.account, ...selectedUpdates.accountUpdate, Modified_Time: NEW_TIME },
    deal: { ...existing.deal, ...selectedUpdates.dealUpdate, Modified_Time: NEW_TIME },
  };
}

function clientWithFetch(fetchImpl) {
  return createCrmClient(config(), {
    readAuthorizationProvider: async () => READ_AUTHORIZATION,
    writeAuthorizationProvider: async () => WRITE_AUTHORIZATION,
    fetchImpl: async (url, options) => {
      if (new URL(url).pathname === "/crm/v8/org") {
        return jsonResponse({ org: [{ type: "sandbox", zgid: SYNTHETIC_ORG_REFERENCE }] });
      }
      return fetchImpl(url, options);
    },
  });
}

test("writer preflight reads only the organization and never grants the later dispatch", async () => {
  const requests = [];
  const crm = createCrmClient(config(), {
    readAuthorizationProvider: async () => assert.fail("writer preflight must use its own Connection"),
    writeAuthorizationProvider: async () => WRITE_AUTHORIZATION,
    beforeConditionalDispatch: async () => assert.fail("reservation requires a fresh writer check"),
    fetchImpl: async (url, { method }) => {
      requests.push([method, new URL(url).pathname]);
      const type = requests.length === 1 ? "sandbox" : "production";
      return jsonResponse({ org: [{ type, zgid: SYNTHETIC_ORG_REFERENCE }] });
    },
  });
  await crm.preflightWriterOrganization();
  await assert.rejects(crm.updateRecord("Contacts", IDS.contact, { First_Name: "Example" },
    { ifUnmodifiedSince: OLD_TIME }), { publicCode: "connection_organization_mismatch" });
  assert.deepEqual(requests, [["GET", "/crm/v8/org"], ["GET", "/crm/v8/org"]]);
});

test("an unsuccessful org-only reader refresh invalidates the cached credential", async () => {
  const requests = [];
  const crm = createCrmClient(config(), {
    readAuthorizationProvider: async () => READ_AUTHORIZATION,
    writeAuthorizationProvider: async () => assert.fail("no writer"),
    fetchImpl: async url => {
      requests.push(url.endsWith("/org") ? "org" : "record");
      if (!url.endsWith("/org")) return jsonResponse({ data: [existingRecords().contact] });
      const type = requests.length === 1 ? "sandbox" : "production";
      return jsonResponse({ org: [{ type, zgid: SYNTHETIC_ORG_REFERENCE }] });
    },
  });
  await crm.getRecord("Contacts", IDS.contact);
  await assert.rejects(crm.preflightReaderOrganization(), { publicCode: "connection_organization_mismatch" });
  await assert.rejects(crm.getRecord("Contacts", IDS.contact), { publicCode: "connection_organization_mismatch" });
  assert.deepEqual(requests, ["org", "record", "org", "org"]);
});

test("standalone Development verification uses only the reviewed grant and a single sandbox GET", async () => {
  for (const issue of ["none", "environment", "project", "drift", "rotated", "organization", "grant"]) {
    const connections = [];
    const requests = [];
    const pinned = {
      deploymentEnvironment: "development", connectionLinkName: "synthetic_grant",
      expectedCatalystProjectIdSha256: require("node:crypto").createHash("sha256").update("12345").digest("hex"),
      crmOrganizationHash: CRM_ORGANIZATION_HASH,
    };
    const app = {
      config: { environment: issue === "environment" ? "Production" : "Development",
        projectId: issue === "project" ? "99999" : "12345" },
      connections: () => ({
        async getConnectionCredentials(name) {
          connections.push(name);
          if (issue === "drift") app.config.projectId = "99999";
          if (issue === "grant") throw new Error("private provider detail");
          const rotated = issue === "rotated" && connections.length === 2;
          return { parameters: {}, headers: { Authorization: rotated ? WRITE_AUTHORIZATION : READ_AUTHORIZATION } };
        },
      }),
    };
    const check = verifySandboxConnection({ app, pinned, checkRuntime: () => 60000, fetchImpl: async (url, options) => {
      requests.push([url, options.method, options.redirect, options.body]);
      const type = issue === "organization" ? "production" : "sandbox";
      return jsonResponse({ org: [{ type, zgid: SYNTHETIC_ORG_REFERENCE }] });
    } });
    if (issue === "none") assert.deepEqual(await check, { matched: true });
    else await assert.rejects(check, error => !String(error).includes("private provider detail"));
    const expected = ["environment", "project"].includes(issue) ? 0 :
      ["drift", "grant", "organization"].includes(issue) ? 1 : 2;
    assert.deepEqual(connections, Array(expected).fill(pinned.connectionLinkName));
    assert.deepEqual(requests, expected === 2 || issue === "organization"
      ? [["https://sandbox.zohoapis.com/crm/v8/org", "GET", "error", undefined]] : []);
  }
});

test("a writer outside the pinned sandbox stops before reservation and dispatch", async () => {
  const expected = { type: "sandbox", zgid: SYNTHETIC_ORG_REFERENCE };
  for (const org of [
    [{ zgid: SYNTHETIC_ORG_REFERENCE }], [{ ...expected, type: "production" }],
    [{ ...expected, type: "developer" }], [{ ...expected, zgid: "987654321" }], [expected, expected],
  ]) {
    const requests = [];
    let reservations = 0;
    const crm = createCrmClient(config(), {
      authorizationProvider: async () => WRITE_AUTHORIZATION,
      beforeConditionalDispatch: async () => { reservations += 1; },
      fetchImpl: async (url, { method }) => {
        requests.push([method, url]);
        return jsonResponse({ org });
      },
    });
    await assert.rejects(crm.updateRecord("Contacts", IDS.contact, { First_Name: "Example" },
      { ifUnmodifiedSince: OLD_TIME }), { publicCode: "connection_organization_mismatch" });
    assert.deepEqual(requests, [["GET", "https://sandbox.zohoapis.com/crm/v8/org"]]);
    assert.equal(reservations, 0);
  }
});

test("a rotated reader must independently prove the pinned sandbox before its first record read", async () => {
  let resolutions = 0;
  const requests = [];
  const crm = createCrmClient(config(), {
    authorizationProvider: async () => ++resolutions <= 2 ? READ_AUTHORIZATION : WRITE_AUTHORIZATION,
    fetchImpl: async (url, { headers }) => {
      const original = headers.Authorization === READ_AUTHORIZATION;
      const orgLookup = url.endsWith("/org");
      requests.push([orgLookup, original]);
      return orgLookup
        ? jsonResponse({ org: [{ type: "sandbox", zgid: original ? SYNTHETIC_ORG_REFERENCE : "987654321" }] })
        : jsonResponse({ data: [existingRecords().contact] });
    },
  });
  await crm.getRecord("Contacts", IDS.contact);
  await assert.rejects(crm.getRecord("Contacts", IDS.contact), { publicCode: "connection_organization_mismatch" });
  assert.deepEqual(requests, [[true, true], [false, true], [true, false]]);
});

test("a credential change during the organization read cannot inherit its result", async () => {
  let changed = false;
  const requests = [];
  const crm = createCrmClient(config(), {
    authorizationProvider: async () => changed ? WRITE_AUTHORIZATION : READ_AUTHORIZATION,
    fetchImpl: async (url) => {
      requests.push(new URL(url).pathname);
      changed = true;
      return jsonResponse({ org: [{ type: "sandbox", zgid: SYNTHETIC_ORG_REFERENCE }] });
    },
  });
  await assert.rejects(crm.getRecord("Contacts", IDS.contact), { publicCode: "connection_organization_mismatch" });
  assert.deepEqual(requests, ["/crm/v8/org"]);
});

test("GET is restricted to one approved record endpoint and a fixed field projection", async () => {
  let captured;
  const record = existingRecords().contact;
  const client = clientWithFetch(async (url, options) => {
    captured = { url: new URL(url), options };
    return jsonResponse({ data: [record] });
  });

  assert.deepEqual(await client.getRecord("Contacts", IDS.contact), record);
  assert.equal(captured.url.pathname, `/crm/v8/Contacts/${IDS.contact}`);
  assert.equal(captured.url.searchParams.has("fields"), true);
  assert.equal(captured.url.searchParams.get("fields").includes("Email"), true);
  assert.equal(captured.options.method, "GET");
  assert.equal(captured.options.headers.Authorization, READ_AUTHORIZATION);
  assert.equal(captured.options.redirect, "error");
});

test("Deal reads immutable setup context, signature, go-live, and test-status controls", async () => {
  const capturedUrls = [];
  const record = existingRecords().deal;
  const client = clientWithFetch(async (url) => {
    capturedUrls.push(new URL(url));
    return jsonResponse({ data: [record] });
  });

  assert.deepEqual(await client.getRecord("Deals", IDS.deal), record);
  const fields = new Set(capturedUrls.flatMap((url) => url.searchParams.get("fields").split(",")));
  for (const field of Object.keys(PROTECTED_DEAL_FIELDS)) {
    assert.equal(fields.has(field), true, field);
  }
  assert.equal(fields.has("Configuration_Version"), true);
});

function projectedRecord(record, url) {
  const fields = new URL(url).searchParams.get("fields").split(",");
  return { id: record.id, ...Object.fromEntries(fields.map((field) => [field, record[field]])) };
}

test("a standalone Setup reader exposes only complete, selected sandbox record reads", async () => {
  const settings = config({ deploymentEnvironment: "development" });
  const existing = existingRecords();
  const records = { Contacts: existing.contact, Accounts: existing.account, Deals: existing.deal };
  const calls = [];
  const providers = {
    readAuthorizationProvider: async () => READ_AUTHORIZATION,
    async fetchImpl(url, options) {
      const { pathname, searchParams } = new URL(url);
      calls.push([pathname, options.method, options.body, options.redirect]);
      if (pathname.endsWith("/org")) return jsonResponse({ org: [{ type: "sandbox", zgid: SYNTHETIC_ORG_REFERENCE }] });
      const module = pathname.split("/")[3];
      assert.deepEqual([...searchParams.keys()], ["fields"]);
      assert.ok(searchParams.get("fields").split(",").every(field => READ_FIELDS[module].includes(field)));
      return jsonResponse({ data: [{ ...projectedRecord(records[module], url), Owner: { name: "unselected" } }] });
    },
  };
  const reader = createCrmReader(settings, providers);
  assert.ok(Object.isFrozen(reader));
  assert.deepEqual(Object.keys(reader).sort(), ["getRecord", "preflightReaderOrganization"]);
  assert.throws(() => createCrmClient(settings, providers), { publicCode: "configuration_invalid" });
  await assert.rejects(reader.getRecord("Leads", IDS.contact), { publicCode: "configuration_invalid" });
  await assert.rejects(reader.getRecord("Deals", IDS.deal + "/other"), { publicCode: "context_invalid" });
  assert.deepEqual(calls, []);
  await reader.preflightReaderOrganization();
  for (const [module, row] of Object.entries(records)) {
    const actual = await reader.getRecord(module, row.id);
    assert.deepEqual(actual, row);
    assert.ok(Object.isFrozen(actual));
  }
  assert.deepEqual(calls, ["org", "org", "Contacts/" + IDS.contact, "Accounts/" + IDS.account,
    "Deals/" + IDS.deal, "Deals/" + IDS.deal].map(path => ["/crm/v8/" + path, "GET", undefined, "error"]));
  for (const [module, field] of [["Contacts", "Email"], ["Accounts", "Other_Service_Details"], ["Deals", "Stage"]]) {
    delete records[module][field];
    await assert.rejects(reader.getRecord(module, records[module].id), { publicCode: "crm_dependency_failed" });
  }
});

test("Setup inspection rejects write capabilities, a wrong sandbox, changed credentials and mixed Deal revisions", async () => {
  const settings = config({ deploymentEnvironment: "development" });
  const calls = [];
  let token = READ_AUTHORIZATION;
  let fault = "sandbox";
  const providers = {
    readAuthorizationProvider: async () => token,
    async fetchImpl(url) {
      if (url.endsWith("/org")) {
        const type = fault === "sandbox" ? "production" : "sandbox";
        return jsonResponse({ org: [{ type, zgid: SYNTHETIC_ORG_REFERENCE }] });
      }
      calls.push(fault);
      const deal = projectedRecord(existingRecords().deal, url);
      if (fault === "rotation") token = "Zoho-oauthtoken " + "b".repeat(32);
      if (fault === "revision" && calls.length === 2) deal.Modified_Time = NEW_TIME;
      return jsonResponse({ data: [deal] });
    },
  };
  for (const patch of [{ deploymentEnvironment: "production" }, { crmApiBaseUrl: "https://www.zohoapis.com/crm/v8" },
    { outboundTimeoutMs: 0 }, { outboundMaxBytes: 524289 }, { fields: ["Email"] }]) {
    assert.throws(() => createCrmReader({ ...settings, ...patch }, providers), { publicCode: "configuration_invalid" });
  }
  for (const patch of [{ writeAuthorizationProvider: () => token }, { authorizationProvider: () => token },
    { fetchImpl: undefined }, { readAuthorizationProvider: null }]) {
    assert.throws(() => createCrmReader(settings, { ...providers, ...patch }), { publicCode: "configuration_invalid" });
  }
  const read = () => createCrmReader(settings, providers).getRecord("Deals", IDS.deal);
  await assert.rejects(read(), { publicCode: "connection_organization_mismatch" });
  fault = "revision";
  await assert.rejects(read(), { publicCode: "record_stale" });
  fault = "rotation";
  await assert.rejects(read(), { publicCode: "connection_organization_mismatch" });
  assert.deepEqual(calls, ["revision", "revision", "rotation"]);
});

test("a new reader grant cannot complete the second projection of a partially read Deal", async () => {
  let pages = 0;
  let rechecked = false;
  const reader = createCrmReader(config({ deploymentEnvironment: "development" }), {
    async readAuthorizationProvider() {
      if (rechecked) return "Zoho-oauthtoken " + "b".repeat(32);
      if (pages === 1) rechecked = true;
      return READ_AUTHORIZATION;
    },
    async fetchImpl(url) {
      if (url.endsWith("/org")) return jsonResponse({ org: [{ type: "sandbox", zgid: SYNTHETIC_ORG_REFERENCE }] });
      pages++;
      return jsonResponse({ data: [projectedRecord(existingRecords().deal, url)] });
    },
  });
  await assert.rejects(reader.getRecord("Deals", IDS.deal), { publicCode: "connection_organization_mismatch" });
  assert.equal(pages, 1);
});

test("Deal GET preserves all 54 fields in two bounded complete revision-bound projections", async () => {
  const calls = [];
  const record = existingRecords().deal;
  const client = clientWithFetch(async (url, options) => {
    calls.push({ url: new URL(url), options });
    return jsonResponse({ data: [projectedRecord(record, url)] });
  });

  assert.deepEqual(await client.getRecord("Deals", IDS.deal), record);
  assert.equal(calls.length, 2);
  const projections = calls.map(({ url, options }) => {
    assert.equal(url.pathname, `/crm/v8/Deals/${IDS.deal}`);
    assert.deepEqual([...url.searchParams.keys()], ["fields"]);
    assert.equal(options.method, "GET");
    assert.equal(options.body, undefined);
    assert.equal(options.headers.Authorization, READ_AUTHORIZATION);
    assert.equal(options.redirect, "error");
    const fields = url.searchParams.get("fields").split(",");
    assert.equal(new Set(fields).size, fields.length);
    assert.equal(fields.includes("Modified_Time"), true);
    return fields;
  });
  assert.deepEqual(projections.map((fields) => fields.length), [50, 5]);
  assert.equal(READ_FIELDS.Deals.length, 54);
  assert.deepEqual(new Set(projections.flat()), new Set(READ_FIELDS.Deals));
  assert.deepEqual(
    projections[0].filter((field) => projections[1].includes(field)),
    ["Modified_Time"],
  );
});

test("Deal projections never merge unrequested fields or let later extras overwrite prior fields", async () => {
  let calls = 0;
  const record = existingRecords().deal;
  const client = clientWithFetch(async (url) => {
    calls += 1;
    const projection = projectedRecord(record, url);
    projection.Unrelated_Private_Data = "synthetic-private-value";
    if (calls === 1) projection.Free_Test_Request_Notes = "wrong-unrequested-notes";
    else projection.Pipeline = "wrong-unrequested-pipeline";
    return jsonResponse({ data: [projection] });
  });

  const result = await client.getRecord("Deals", IDS.deal);
  assert.deepEqual(result, record);
  assert.equal(Object.hasOwn(result, "Unrelated_Private_Data"), false);
});

test("Deal projection failures return no partial result, do not retry, and expose no record data", async () => {
  const cases = [
    { name: "missing first field", at: 1, change: (record) => { delete record.Pipeline; } },
    { name: "missing later field", at: 2, change: (record) => {
      delete record.Free_Test_Request_Notes;
    } },
    { name: "wrong later identity", at: 2, change: (record) => { record.id = IDS.account; } },
    { name: "missing later identity", at: 2, change: (record) => { delete record.id; } },
    { name: "missing first revision", at: 1, change: (record) => { delete record.Modified_Time; } },
    { name: "null later revision", at: 2, change: (record) => { record.Modified_Time = null; } },
    { name: "invalid later revision", at: 2, change: (record) => {
      record.Modified_Time = "synthetic-private-invalid-revision";
    } },
    { name: "timezone-free later revision", at: 2, change: (record) => {
      record.Modified_Time = "2026-08-14T12:00:00";
    } },
    { name: "changed later revision", at: 2, change: (record) => {
      record.Modified_Time = NEW_TIME;
    }, code: "record_stale" },
  ];
  for (const scenario of cases) {
    let calls = 0;
    const source = existingRecords().deal;
    const client = clientWithFetch(async (url) => {
      calls += 1;
      // Full extra fields in the first response cannot compensate for a
      // missing requested key in the second response.
      const record = calls === 1 ? { ...source } : projectedRecord(source, url);
      if (calls === scenario.at) scenario.change(record);
      return jsonResponse({ data: [record] });
    });
    await assert.rejects(client.getRecord("Deals", IDS.deal), (error) => {
      assert.equal(error instanceof CrmClientError, true, scenario.name);
      assert.equal(error.ambiguous, false, scenario.name);
      if (scenario.code) assert.equal(error.publicCode, scenario.code, scenario.name);
      for (const privateValue of [IDS.deal, IDS.account, READ_AUTHORIZATION,
        source.Free_Test_Request_Notes, "synthetic-private-invalid-revision"]) {
        assert.equal(error.message.includes(privateValue), false, scenario.name);
      }
      return true;
    });
    assert.equal(calls, scenario.at, scenario.name);
  }
});

test("Deal second-projection duplicate records or HTTP failure cannot return the first projection", async () => {
  for (const failure of ["duplicate", "unavailable"]) {
    let calls = 0;
    const client = clientWithFetch(async (url) => {
      calls += 1;
      const record = projectedRecord(existingRecords().deal, url);
      if (calls === 2) {
        return failure === "duplicate"
          ? jsonResponse({ data: [record, record] })
          : jsonResponse({ code: "DEPENDENCY_UNAVAILABLE" }, 503);
      }
      return jsonResponse({ data: [record] });
    });
    await assert.rejects(client.getRecord("Deals", IDS.deal), CrmClientError);
    assert.equal(calls, 2);
  }
});

test("Deal projection success and failure do not log CRM payloads or authorization", async (context) => {
  const logged = [];
  for (const method of ["log", "warn", "error", "info", "debug"]) {
    context.mock.method(console, method, (...args) => { logged.push(args); });
  }
  const client = clientWithFetch(async (url) => jsonResponse({
    data: [projectedRecord(existingRecords().deal, url)],
  }));
  await client.getRecord("Deals", IDS.deal);
  const rejected = clientWithFetch(async () => jsonResponse({ data: [{
    id: IDS.deal,
    Modified_Time: "synthetic-private-invalid-revision",
    Secret: "synthetic-private-value",
  }] }));
  await assert.rejects(rejected.getRecord("Deals", IDS.deal), CrmClientError);
  assert.deepEqual(logged, []);
});

test("Contact and Account GETs retain their existing single projections and response behavior", async () => {
  for (const [module, record] of [
    ["Contacts", existingRecords().contact],
    ["Accounts", existingRecords().account],
  ]) {
    const calls = [];
    const client = clientWithFetch(async (url) => {
      calls.push(new URL(url));
      return jsonResponse({ data: [record] });
    });
    assert.deepEqual(await client.getRecord(module, record.id), record);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].searchParams.get("fields").split(","), READ_FIELDS[module]);
  }
});

test("uses one ordered rollback composite and verifies all three records by independent GET", async () => {
  const calls = [];
  const readbacks = afterRecords();
  const client = clientWithFetch(async (url, options) => {
    const parsed = new URL(url);
    calls.push({ parsed, options });
    if (parsed.pathname.endsWith("/__composite_requests")) {
      return jsonResponse(compositeAcknowledgment());
    }
    if (parsed.pathname.includes("/Contacts/")) return jsonResponse({ data: [readbacks.contact] });
    if (parsed.pathname.includes("/Accounts/")) return jsonResponse({ data: [readbacks.account] });
    if (parsed.pathname.includes("/Deals/")) return jsonResponse({ data: [readbacks.deal] });
    throw new Error("unexpected synthetic route");
  });

  const result = await client.updateForm2Composite(existingRecords(), updates());
  assert.equal(result.deal.Setup_Form_Version, "form2-v1");
  assert.equal(result.deal.Configuration_Version, CONFIGURATION_REFERENCE);
  assert.equal(result.replayed, false);
  assert.equal(calls.length, 5);
  const composite = calls[0];
  const body = JSON.parse(composite.options.body);
  assert.equal(composite.parsed.pathname, "/crm/v8/__composite_requests");
  assert.equal(composite.options.method, "POST");
  assert.equal(composite.options.headers.Authorization, WRITE_AUTHORIZATION);
  assert.equal(body.rollback_on_fail, true);
  assert.equal(body.parallel_execution, false);
  assert.deepEqual(
    body.__composite_requests.map((entry) => entry.uri),
    [
      `/crm/v8/Contacts/${IDS.contact}`,
      `/crm/v8/Accounts/${IDS.account}`,
      `/crm/v8/Deals/${IDS.deal}`,
    ],
  );
  assert.deepEqual(body.__composite_requests.map((entry) => entry.method), ["PUT", "PUT", "PUT"]);
  assert.deepEqual(
    body.__composite_requests.map((entry) => entry.headers["If-Unmodified-Since"]),
    [OLD_TIME, OLD_TIME, OLD_TIME],
  );
  assert.deepEqual(
    body.__composite_requests.map((entry) => entry.body.trigger),
    [[], [], []],
  );
  assert.deepEqual(
    body.__composite_requests[2].body.data[0],
    {
      id: IDS.deal,
      ...updates().dealUpdate,
      Authority_Confirmed_At: "2026-08-14T18:00:00+00:00",
      Test_Scope_Accepted_At: "2026-08-14T18:00:00+00:00",
      Setup_Form_Submitted_At: "2026-08-14T18:00:00+00:00",
    },
  );
  assert.equal(JSON.stringify(body).includes("casey@example.invalid"), false);
});

test("composite readback verifies serialized CRM DateTimes when source timestamps include milliseconds", async () => {
  const selectedUpdates = updates();
  selectedUpdates.dealUpdate.Authority_Confirmed_At = "2026-08-14T18:00:00.123Z";
  selectedUpdates.dealUpdate.Test_Scope_Accepted_At = "2026-08-14T18:00:00.456Z";
  selectedUpdates.dealUpdate.Setup_Form_Submitted_At = "2026-08-14T18:00:00.789Z";
  const readbacks = afterRecords(selectedUpdates);
  readbacks.deal.Authority_Confirmed_At = "2026-08-14T18:00:00+00:00";
  readbacks.deal.Test_Scope_Accepted_At = "2026-08-14T18:00:00+00:00";
  readbacks.deal.Setup_Form_Submitted_At = "2026-08-14T18:00:00+00:00";
  let compositeBody;
  const client = clientWithFetch(async (url, options) => {
    const path = new URL(url).pathname;
    if (path.endsWith("/__composite_requests")) {
      compositeBody = JSON.parse(options.body);
      return jsonResponse(compositeAcknowledgment());
    }
    if (path.includes("/Contacts/")) return jsonResponse({ data: [readbacks.contact] });
    if (path.includes("/Accounts/")) return jsonResponse({ data: [readbacks.account] });
    return jsonResponse({ data: [readbacks.deal] });
  });

  const result = await client.updateForm2Composite(existingRecords(), selectedUpdates);

  assert.equal(result.replayed, false);
  assert.deepEqual(
    {
      Authority_Confirmed_At:
        compositeBody.__composite_requests[2].body.data[0].Authority_Confirmed_At,
      Test_Scope_Accepted_At:
        compositeBody.__composite_requests[2].body.data[0].Test_Scope_Accepted_At,
      Setup_Form_Submitted_At:
        compositeBody.__composite_requests[2].body.data[0].Setup_Form_Submitted_At,
    },
    {
      Authority_Confirmed_At: "2026-08-14T18:00:00+00:00",
      Test_Scope_Accepted_At: "2026-08-14T18:00:00+00:00",
      Setup_Form_Submitted_At: "2026-08-14T18:00:00+00:00",
    },
  );
});

test("an exact Deal duplicate rollback is a replay only after all-three-record readback", async () => {
  const calls = [];
  const readbacks = afterRecords();
  const client = clientWithFetch(async (url) => {
    const path = new URL(url).pathname;
    calls.push(path);
    if (path.endsWith("/__composite_requests")) {
      return jsonResponse(duplicateRollbackAcknowledgment(), 400);
    }
    if (path.includes("/Contacts/")) return jsonResponse({ data: [readbacks.contact] });
    if (path.includes("/Accounts/")) return jsonResponse({ data: [readbacks.account] });
    if (path.includes("/Deals/")) return jsonResponse({ data: [readbacks.deal] });
    throw new Error("unexpected synthetic route");
  });

  const result = await client.updateForm2Composite(existingRecords(), updates());
  assert.equal(result.replayed, true);
  assert.equal(result.deal.Setup_Form_Submission_ID, "synthetic-submission-0001");
  assert.equal(calls.length, 5);
});

test("a Deal duplicate rollback with a mismatched readback requires reconciliation", async () => {
  const readbacks = afterRecords();
  readbacks.deal.Setup_Form_Submission_ID = "synthetic-other-submission";
  const client = clientWithFetch(async (url) => {
    const path = new URL(url).pathname;
    if (path.endsWith("/__composite_requests")) {
      return jsonResponse(duplicateRollbackAcknowledgment(), 400);
    }
    if (path.includes("/Contacts/")) return jsonResponse({ data: [readbacks.contact] });
    if (path.includes("/Accounts/")) return jsonResponse({ data: [readbacks.account] });
    return jsonResponse({ data: [readbacks.deal] });
  });

  await assert.rejects(
    client.updateForm2Composite(existingRecords(), updates()),
    (error) =>
      error instanceof CrmClientError &&
      error.ambiguous === true &&
      error.publicCode === "reconciliation_required",
  );
});

test("a Deal duplicate rollback with an unavailable readback requires reconciliation", async () => {
  const client = clientWithFetch(async (url) => {
    const path = new URL(url).pathname;
    return path.endsWith("/__composite_requests")
      ? jsonResponse(duplicateRollbackAcknowledgment(), 400)
      : jsonResponse({ code: "DEPENDENCY_UNAVAILABLE" }, 503);
  });

  await assert.rejects(
    client.updateForm2Composite(existingRecords(), updates()),
    (error) =>
      error instanceof CrmClientError &&
      error.ambiguous === true &&
      error.publicCode === "reconciliation_required",
  );
});

test("an unproven HTTP 400 is not mistaken for the documented Deal rollback", async () => {
  const client = clientWithFetch(async () => jsonResponse({
    code: "DUPLICATE_DATA",
    status: "error",
  }, 400));

  await assert.rejects(
    client.updateForm2Composite(existingRecords(), updates()),
    (error) =>
      error instanceof CrmClientError &&
      error.ambiguous === true &&
      error.publicCode === "reconciliation_required",
  );
});

test("a duplicate rollback with the wrong failure index is not accepted", async () => {
  const rollback = duplicateRollbackAcknowledgment();
  rollback.__composite_requests[0].details.rollbacked_by_sub_request_index = "2";
  const client = clientWithFetch(async () => jsonResponse(rollback, 400));

  await assert.rejects(
    client.updateForm2Composite(existingRecords(), updates()),
    (error) =>
      error instanceof CrmClientError &&
      error.ambiguous === true &&
      error.publicCode === "reconciliation_required",
  );
});

test("malformed composite success and readback mismatch are ambiguous", async () => {
  const malformed = clientWithFetch(async () => jsonResponse({ __composite_requests: [] }));
  await assert.rejects(
    malformed.updateForm2Composite(existingRecords(), updates()),
    (error) => error instanceof CrmClientError && error.ambiguous === true,
  );

  let first = true;
  const readbacks = afterRecords();
  readbacks.deal.Setup_Form_Version = "wrong-version";
  const mismatched = clientWithFetch(async (url) => {
    const path = new URL(url).pathname;
    if (first) {
      first = false;
      return jsonResponse(compositeAcknowledgment());
    }
    if (path.includes("/Contacts/")) return jsonResponse({ data: [readbacks.contact] });
    if (path.includes("/Accounts/")) return jsonResponse({ data: [readbacks.account] });
    return jsonResponse({ data: [readbacks.deal] });
  });
  await assert.rejects(
    mismatched.updateForm2Composite(existingRecords(), updates()),
    (error) => error instanceof CrmClientError && error.ambiguous === true,
  );
});

test("approved route references remain raw and unwritten through independent composite readback", async () => {
  for (const reference of ["After-Hours", "No-Answer/Overflow", "Both"]) {
    const existing = existingRecords();
    existing.deal.Approved_Test_Route = reference;
    const before = structuredClone(existing);
    const readbacks = afterRecords();
    readbacks.deal.Approved_Test_Route = reference;
    const client = clientWithFetch(async (url, options) => {
      const path = new URL(url).pathname;
      if (path.endsWith("/__composite_requests")) {
        const body = JSON.parse(options.body);
        for (const request of body.__composite_requests) {
          assert.equal(Object.hasOwn(request.body.data[0], "Approved_Test_Route"), false);
        }
        return jsonResponse(compositeAcknowledgment());
      }
      if (path.includes("/Contacts/")) return jsonResponse({ data: [readbacks.contact] });
      if (path.includes("/Accounts/")) return jsonResponse({ data: [readbacks.account] });
      return jsonResponse({ data: [readbacks.deal] });
    });

    const result = await client.updateForm2Composite(existing, updates());

    assert.equal(result.deal.Approved_Test_Route, reference);
    assert.deepEqual(existing, before);
  }
});

test("approved route representation drift during composite write requires reconciliation", async () => {
  for (const [reference, canonical] of [
    ["After-Hours", "After Hours Only"],
    ["No-Answer/Overflow", "No Answer / Overflow Only"],
    ["Both", "After Hours + Overflow"],
  ]) {
    const existing = existingRecords();
    existing.deal.Approved_Test_Route = reference;
    const readbacks = afterRecords();
    readbacks.deal.Approved_Test_Route = canonical;
    const client = clientWithFetch(async (url) => {
      const path = new URL(url).pathname;
      if (path.endsWith("/__composite_requests")) return jsonResponse(compositeAcknowledgment());
      if (path.includes("/Contacts/")) return jsonResponse({ data: [readbacks.contact] });
      if (path.includes("/Accounts/")) return jsonResponse({ data: [readbacks.account] });
      return jsonResponse({ data: [readbacks.deal] });
    });

    await assert.rejects(
      client.updateForm2Composite(existing, updates()),
      (error) => error instanceof CrmClientError &&
        error.ambiguous === true && error.publicCode === "reconciliation_required",
    );
  }
});

test("post-composite readback rejects workflow changes to locked Contact identity", async () => {
  for (const [field, value] of [
    ["Email", "changed@example.invalid"],
    ["Mobile", "555-010-2999"],
  ]) {
    let first = true;
    const readbacks = afterRecords();
    readbacks.contact[field] = value;
    const client = clientWithFetch(async (url) => {
      const path = new URL(url).pathname;
      if (first) {
        first = false;
        return jsonResponse(compositeAcknowledgment());
      }
      if (path.includes("/Contacts/")) return jsonResponse({ data: [readbacks.contact] });
      if (path.includes("/Accounts/")) return jsonResponse({ data: [readbacks.account] });
      return jsonResponse({ data: [readbacks.deal] });
    });
    await assert.rejects(
      client.updateForm2Composite(existingRecords(), updates()),
      (error) =>
        error instanceof CrmClientError &&
        error.ambiguous === true &&
        error.publicCode === "reconciliation_required",
    );
  }
});

test("post-composite readback rejects workflow changes to setup access timestamps", async () => {
  for (const [field, value] of [
    ["Setup_Access_Issued_At", null],
    ["Setup_Access_Verified_At", "2026-08-14T18:00:30.000Z"],
  ]) {
    let first = true;
    const readbacks = afterRecords();
    readbacks.deal[field] = value;
    const client = clientWithFetch(async (url) => {
      const path = new URL(url).pathname;
      if (first) {
        first = false;
        return jsonResponse(compositeAcknowledgment());
      }
      if (path.includes("/Contacts/")) return jsonResponse({ data: [readbacks.contact] });
      if (path.includes("/Accounts/")) return jsonResponse({ data: [readbacks.account] });
      return jsonResponse({ data: [readbacks.deal] });
    });
    await assert.rejects(
      client.updateForm2Composite(existingRecords(), updates()),
      (error) =>
        error instanceof CrmClientError &&
        error.ambiguous === true &&
        error.publicCode === "reconciliation_required",
    );
  }
});

test("Form 2 cannot write or indirectly mutate immutable setup, signature, go-live, or test-status controls", async () => {
  let fetchCalls = 0;
  const rejectingClient = clientWithFetch(async () => {
    fetchCalls += 1;
    return jsonResponse({});
  });
  for (const [field, value] of Object.entries(PROTECTED_DEAL_FIELDS)) {
    const selectedUpdates = updates();
    selectedUpdates.dealUpdate[field] = value;
    await assert.rejects(
      rejectingClient.updateForm2Composite(existingRecords(), selectedUpdates),
      (error) =>
        error instanceof CrmClientError && error.publicCode === "configuration_invalid",
      field,
    );
  }
  assert.equal(fetchCalls, 0);

  for (const [field, value] of Object.entries(PROTECTED_DEAL_FIELDS)) {
    const readbacks = afterRecords();
    readbacks.deal[field] = value;
    const client = clientWithFetch(async (url) => {
      const path = new URL(url).pathname;
      if (path.endsWith("/__composite_requests")) {
        return jsonResponse(compositeAcknowledgment());
      }
      if (path.includes("/Contacts/")) return jsonResponse({ data: [readbacks.contact] });
      if (path.includes("/Accounts/")) return jsonResponse({ data: [readbacks.account] });
      return jsonResponse({ data: [readbacks.deal] });
    });
    await assert.rejects(
      client.updateForm2Composite(existingRecords(), updates()),
      (error) =>
        error instanceof CrmClientError &&
        error.ambiguous === true &&
        error.publicCode === "reconciliation_required",
      field,
    );
  }
});

test("single-record update requires a precondition and authoritative readback", async () => {
  let call = 0;
  const readback = { ...existingRecords().contact, First_Name: "Changed", Modified_Time: NEW_TIME };
  const client = clientWithFetch(async () => {
    call += 1;
    return call === 1
      ? jsonResponse(acknowledgment(IDS.contact))
      : jsonResponse({ data: [readback] });
  });
  const result = await client.updateRecord(
    "Contacts",
    IDS.contact,
    { First_Name: "Changed" },
    { ifUnmodifiedSince: OLD_TIME },
  );
  assert.equal(result.First_Name, "Changed");
});

test("single-record update serializes CRM DateTime fields to the documented wire format", async () => {
  let call = 0;
  let updateBody;
  const readback = {
    ...existingRecords().deal,
    Setup_Access_Status: "Issued",
    Setup_Access_Issued_At: "2026-08-14T13:00:00-05:00",
    Setup_Access_Verified_At: null,
    Modified_Time: NEW_TIME,
  };
  const client = clientWithFetch(async (_url, options) => {
    call += 1;
    if (call === 1) {
      updateBody = JSON.parse(options.body);
      return jsonResponse(acknowledgment(IDS.deal));
    }
    return jsonResponse({ data: [readback] });
  });

  await client.updateRecord(
    "Deals",
    IDS.deal,
    {
      Setup_Access_Status: "Issued",
      Setup_Access_Issued_At: "2026-08-14T18:00:00.987Z",
      Setup_Access_Verified_At: null,
    },
    { ifUnmodifiedSince: OLD_TIME },
  );

  assert.deepEqual(updateBody.data[0], {
    id: IDS.deal,
    Setup_Access_Status: "Issued",
    Setup_Access_Issued_At: "2026-08-14T18:00:00+00:00",
    Setup_Access_Verified_At: null,
  });
  assert.deepEqual(updateBody.trigger, []);
});

test("stale writes are rejected without being classified as ambiguous", async () => {
  const client = clientWithFetch(async () => jsonResponse({ code: "ALREADY_MODIFIED" }, 412));
  await assert.rejects(
    client.updateRecord(
      "Contacts",
      IDS.contact,
      { First_Name: "Changed" },
      { ifUnmodifiedSince: OLD_TIME },
    ),
    (error) =>
      error instanceof CrmClientError &&
      error.ambiguous === false &&
      error.publicCode === "record_stale",
  );
});

test("authorization failure occurs before fetch and never exposes authorization material", async () => {
  let fetchCalls = 0;
  const client = createCrmClient(config(), {
    readAuthorizationProvider: async () => { throw new Error("synthetic secret failure"); },
    writeAuthorizationProvider: async () => WRITE_AUTHORIZATION,
    fetchImpl: async () => {
      fetchCalls += 1;
      return jsonResponse({});
    },
  });
  await assert.rejects(
    client.getRecord("Contacts", IDS.contact),
    (error) =>
      error instanceof CrmClientError &&
      !error.message.includes("secret") &&
      !error.message.includes("oauthtoken"),
  );
  assert.equal(fetchCalls, 0);
});

test("rejects non-V8 bases, unapproved modules, and non-allowlisted update fields", async () => {
  for (const crmApiBaseUrl of [
    "https://example.invalid/crm/v8",
    "https://www.zohoapis.com/crm/v8",
    "https://sandbox.zohoapis.com:443/crm/v8",
    "https://zohoapis.evil.com/crm/v8",
    "https://www.zohoapis.evil.com/crm/v8",
    "https://www.zohoapis.eu/crm/v8",
  ]) {
    let authorizationCalls = 0;
    let fetchCalls = 0;
    assert.throws(
      () => createCrmClient(config({ crmApiBaseUrl }), {
        authorizationProvider: async () => {
          authorizationCalls += 1;
          return READ_AUTHORIZATION;
        },
        fetchImpl: async () => {
          fetchCalls += 1;
          return jsonResponse({});
        },
      }),
      CrmClientError,
    );
    assert.equal(authorizationCalls, 0);
    assert.equal(fetchCalls, 0);
  }
  const client = clientWithFetch(async () => jsonResponse({}));
  await assert.rejects(client.getRecord("Leads", IDS.contact), CrmClientError);
  await assert.rejects(
    client.updateRecord(
      "Contacts",
      IDS.contact,
      { Email: "changed@example.invalid" },
      { ifUnmodifiedSince: OLD_TIME },
    ),
    CrmClientError,
  );
});
