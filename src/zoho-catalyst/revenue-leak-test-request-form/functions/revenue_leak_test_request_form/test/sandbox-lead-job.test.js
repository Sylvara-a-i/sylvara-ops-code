"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createHash, randomBytes } = require("node:crypto");
const { READ_FIELDS } = require("../lib/crm-client");
const { createLeadJob, projectionDigest } = require("../../../tools/sandbox-lead-job");

const NOW = Date.parse("2026-12-16T12:00:00.000Z");
const digest = value => createHash("sha256").update(value).digest("hex");
const random = () => randomBytes(16).toString("hex");
const base = "https://sandbox.zohoapis.com/crm/v8";
const org = base + "/org";
const leadUrl = base + "/Leads/4000000001?" + new URLSearchParams({ fields: READ_FIELDS.join(",") });
const flow = ["init", "lead_read", org, "lead_read", leadUrl, "lead_read"];

function fixture() {
  const params = { mode: "inspect_synthetic_lead", runId: random() };
  const lead = { ...Object.fromEntries(READ_FIELDS.map(name => [name, null])), id: "4000000001",
    Modified_Time: "2026-12-16T05:59:00-06:00", Company: "Synthetic Plumbing", Free_Test_Contact_Consent: false };
  const organization = digest("11111");
  const projectionHash = digest(JSON.stringify(["form1-synthetic-lead-v1", organization, lead.id,
    READ_FIELDS.map(name => [name, lead[name]])]));
  assert.equal(projectionDigest(organization, lead), projectionHash);
  const binding = {
    deploymentEnvironment: "development", expectedCatalystProjectIdSha256: digest("12345"),
    expectedPoolIdSha256: digest("67890"), crmOrganizationHash: organization, runId: params.runId,
    reviewedAt: new Date(NOW).toISOString(), expiresAt: new Date(NOW + 60000).toISOString(),
    form1_reader: { connectionLinkName: "lead_read", principalHash: digest("owner"),
      connectionHash: digest("connection"), versionHash: digest("grant-version"),
      scopes: ["ZohoCRM.org.READ", "ZohoCRM.modules.leads.READ"] },
    syntheticLead: { id: lead.id, modifiedTime: lead.Modified_Time, fixtureEvidenceHash: digest("fixture"), projectionHash },
  };
  const events = [];
  const job = { getAllJobParams: () => params, getProjectDetails: () => ({ id: "12345" }),
    getJobPoolDetails: () => ({ id: "67890", type: "Function" }) };
  const context = { catalystHeaders: { "x-zc-projectid": "12345", "x-zc-environment": "Development" },
    closeWithSuccess: (...args) => events.push(["matched", ...args]),
    closeWithFailure: (...args) => events.push(["held", ...args]) };
  const state = {
    bindings: binding, params, lead, job, context, events, now: NOW, credential: random(),
    appConfig: { projectId: "12345", environment: "Development" },
    organization: { org: [{ zgid: "11111", type: "sandbox" }] }, records: { data: [lead] },
    run() {
      return createLeadJob({ binding, now: () => state.now, nodeVersion: "24.22.1",
        env: { X_ZOHO_CATALYST_ENVIRONMENT: "Development" }, sdkRequire: require,
        initialize() {
          events.push("init");
          return { config: state.appConfig, connections: () => ({
            async getConnectionCredentials(name) {
              events.push(name);
              state.onResolve?.();
              return { parameters: {}, headers: { Authorization: "Zoho-oauthtoken " + state.credential } };
            },
          }) };
        },
        async fetchImpl(url, options) {
          events.push(url);
          assert.equal(options.method, "GET");
          assert.equal(options.redirect, "error");
          assert.equal(options.body, undefined);
          assert.ok(options.headers.Authorization === "Zoho-oauthtoken " + state.credential);
          state.onGet?.(url);
          return new Response(JSON.stringify(url === org ? state.organization : state.records),
            { status: state.status ?? 200 });
        },
      });
    },
  };
  return state;
}

test("one fresh organization read and one full synthetic Lead projection return status only", async () => {
  const f = fixture();
  f.lead.Owner = { name: "unrequested" };
  const run = f.run();
  await Promise.all([run(f.job, f.context), run(f.job, f.context)]);
  assert.deepEqual(f.events.filter(event => event[0] !== "held"), [...flow, ["matched"]]);
  assert.deepEqual(f.events.filter(event => event[0] === "held"), [["held"]]);
  assert.equal(f.lead.Intake_Submission_ID, null);
});

test("the Job never accepts record selection, stale approvals, consent-only grants or additional scopes", async () => {
  for (const mutate of [
    f => { f.params.id = f.lead.id; },
    f => { f.params.mode = "verify_reader_identities"; },
    f => { f.params.runId = random(); },
    f => { f.bindings.deploymentEnvironment = "production"; },
    f => { f.bindings.expectedPoolIdSha256 = digest("9999"); },
    f => { f.bindings.form1_reader.scopes.push("ZohoCRM.modules.leads.UPDATE"); },
    f => { f.bindings.form1_reader.scopes.pop(); },
    f => { f.bindings.form1_reader.consentEvidenceHash = digest("consent"); },
    f => { delete f.bindings.form1_reader.versionHash; },
    f => { delete f.bindings.syntheticLead.fixtureEvidenceHash; },
    f => { f.bindings.syntheticLead.id = "4000000001?extra"; },
    f => { f.bindings.syntheticLead.modifiedTime = "2026-02-30T00:00:00Z"; },
    f => { f.bindings.syntheticLead.modifiedTime = new Date(NOW + 1).toISOString(); },
    f => { f.bindings.syntheticLead.projectionHash = ""; },
    f => { f.now += 60000; },
    f => { f.now -= 1; },
  ]) {
    const f = fixture();
    mutate(f);
    await f.run()(f.job, f.context);
    assert.deepEqual(f.events, [["held"]]);
  }
});

test("a different sandbox, changing reader or exhausted budget prevents the Lead GET", async () => {
  for (const [mutate, completed] of [
    [f => { f.appConfig.projectId = "11111"; }, 1],
    [f => { f.now += 55000; }, 1],
    [f => { f.organization.org[0].type = "production"; }, 3],
    [f => { f.organization.org[0].zgid = "99999"; }, 3],
    [f => { f.organization.org.push(f.organization.org[0]); }, 3],
    [f => { f.onGet = () => { f.credential = random(); }; }, 4],
    [f => { f.onResolve = () => { if (f.events.length === 4) f.now += 55000; }; }, 4],
  ]) {
    const f = fixture();
    mutate(f);
    await f.run()(f.job, f.context);
    assert.deepEqual(f.events, [...flow.slice(0, completed), ["held"]]);
  }
});

test("no changed, partial, unknown or ambiguous Lead read can succeed or retry", async () => {
  for (const [mutate, completed = 6] of [
    [f => { f.lead.id = "4000000002"; }],
    [f => { f.records.data.push(f.lead); }],
    [f => { f.lead.Modified_Time = "2026-12-16T11:59:00Z";
      f.bindings.syntheticLead.projectionHash = projectionDigest(f.bindings.crmOrganizationHash, f.lead); }],
    [f => { f.lead.Company = "Different"; }],
    [f => { f.lead.Free_Test_Contact_Consent = null; }],
    [f => { delete f.lead.Email; }],
    [f => { f.onGet = url => { if (url === leadUrl) f.credential = random(); }; }],
    [f => { f.onGet = url => { if (url === leadUrl) f.status = 429; }; }],
    [f => { f.onGet = url => { if (url === leadUrl) throw new Error("private"); }; }, 5],
    [f => { f.onResolve = () => { if (f.events.length === 6) f.now += 60000; }; }],
  ]) {
    const f = fixture();
    mutate(f);
    await f.run()(f.job, f.context);
    assert.deepEqual(f.events, [...flow.slice(0, completed), ["held"]]);
  }
});
