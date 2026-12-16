"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomBytes } = require("node:crypto");
const { destinationDigest: digest } = require("../lib/destinations");
const { createReaderJob, identityOnly } = require("../../../tools/sandbox-reader-job");

const NOW = Date.parse("2026-12-16T12:00:00.000Z");
const synthetic = () => randomBytes(16).toString("hex");
const org = "https://sandbox.zohoapis.com/crm/v8/org";

function fixture({ identities = false } = {}) {
  const params = { mode: identities ? "verify_reader_identities" : "verify_forms_readers", runId: synthetic() };
  const grant = (link, ...modules) => ({
    connectionLinkName: link, principalHash: digest("owner"),
    ...(identities ? { consentEvidenceHash: digest("reviewed-consent-" + link) }
      : { connectionHash: digest("id-" + link), versionHash: digest("revision-" + link) }),
    scopes: ["ZohoCRM.org.READ", ...modules.map(name => "ZohoCRM.modules." + name + ".READ")],
  });
  const binding = {
    deploymentEnvironment: "development", expectedCatalystProjectIdSha256: digest("12345"),
    expectedPoolIdSha256: digest("67890"), crmOrganizationHash: digest("11111"), runId: params.runId,
    reviewedAt: new Date(NOW).toISOString(), expiresAt: new Date(NOW + 60000).toISOString(),
    form1_reader: grant("lead_read", "leads"), form2_reader: grant("setup_read", "contacts", "accounts", "deals"),
  };
  const events = [];
  const credentials = { lead_read: synthetic(), setup_read: synthetic() };
  const job = { getAllJobParams: () => params, getProjectDetails: () => ({ id: "12345" }),
    getJobPoolDetails: () => ({ id: "67890", type: "Function" }) };
  const context = { catalystHeaders: { "x-zc-projectid": "12345", "x-zc-environment": "Development" },
    closeWithSuccess: (...values) => events.push(["matched", ...values]),
    closeWithFailure: (...values) => events.push(["held", ...values]) };
  const state = {
    binding, credentials, events, params, job, context, time: NOW,
    response: { org: [{ zgid: "11111", type: "sandbox" }] },
    sdkRequire: require, nodeVersion: "24.22.1", env: { X_ZOHO_CATALYST_ENVIRONMENT: "Development" },
    initialize() {
      events.push("init");
      return { config: { projectId: "12345", environment: "Development" }, connections: () => ({
        async getConnectionCredentials(link) {
          events.push(link);
          state.onResolve?.(link);
          return { parameters: {}, headers: { Authorization: "Zoho-oauthtoken " + credentials[link] } };
        },
      }) };
    },
    async fetchImpl(url, options) {
      const link = events.at(-1);
      events.push([url, options.method, options.body, options.redirect,
        options.headers.Authorization === "Zoho-oauthtoken " + credentials[link]]);
      state.onRead?.(link);
      return new Response(JSON.stringify(state.response), { status: state.status ?? 200 });
    },
    run() {
      const create = identities ? identityOnly.createReaderJob : createReaderJob;
      return create({ ...state, now: () => state.time });
    },
  };
  return state;
}

const get = [org, "GET", undefined, "error", true];
const first = ["init", "lead_read", get, "lead_read"];
const both = [...first, "setup_read", get, "setup_read"];

test("paired Job rechecks both links after only one sandbox GET per role", async () => {
  for (const identities of [false, true]) {
    const f = fixture({ identities });
    const run = f.run();
    await run(f.job, f.context);
    await run(f.job, f.context);
    assert.deepEqual(f.events, [...both, "lead_read", "setup_read", ["matched"], ["held"]]);
  }
});

test("only the package selects the paired mode and its evidence requirements", async () => {
  for (const identities of [false, true]) {
    const other = fixture({ identities: !identities });
    for (const change of [
      f => { f.params.mode = other.params.mode; },
      f => { f.binding.form1_reader = other.binding.form1_reader; },
      f => { Object.assign(f.binding.form2_reader, other.binding.form2_reader); },
    ]) {
      const f = fixture({ identities });
      change(f);
      await f.run()(f.job, f.context);
      assert.deepEqual(f.events, [["held"]]);
    }
  }
});

test("identity-only review requires two distinct consent observations and exact fresh sandbox scopes", async () => {
  for (const change of [
    f => { f.binding.form2_reader.consentEvidenceHash = f.binding.form1_reader.consentEvidenceHash; },
    f => { f.binding.form1_reader.consentEvidenceHash = "invalid"; },
    f => { delete f.binding.form2_reader.principalHash; },
    f => { f.binding.form2_reader.connectionLinkName = "LEAD_READ"; },
    f => { f.binding.form1_reader.scopes.push("ZohoCRM.modules.leads.UPDATE"); },
    f => { f.binding.form2_reader.scopes.pop(); },
    f => { f.binding.deploymentEnvironment = "production"; },
    f => { f.time += 60000; },
  ]) {
    const f = fixture({ identities: true });
    change(f);
    await f.run()(f.job, f.context);
    assert.deepEqual(f.events, [["held"]]);
  }
});

test("a Lead reader rotation during the Setup GET holds the pair without another GET", async () => {
  for (const identities of [false, true]) {
    const f = fixture({ identities });
    f.onRead = link => { if (link === "setup_read") f.credentials.lead_read = synthetic(); };
    await f.run()(f.job, f.context);
    assert.deepEqual(f.events, [...both, "lead_read", ["held"]]);
  }
});

test("each final credential lookup requires its full budget and a matching result before expiry", async () => {
  for (const [at, change, final] of [
    [0, f => { f.time += 55000; }, []],
    [1, f => { f.time += 55000; }, ["lead_read"]],
    [2, f => { f.time += 60000; }, ["lead_read", "setup_read"]],
    [2, f => { f.credentials.setup_read = synthetic(); }, ["lead_read", "setup_read"]],
  ]) {
    const f = fixture();
    f.onResolve = () => { if (f.events.length === both.length + at) change(f); };
    await f.run()(f.job, f.context);
    assert.deepEqual(f.events, [...both, ...final, ["held"]]);
  }
});

test("wrong roles, aliases, unapproved scopes and stale review never touch the SDK", async () => {
  for (const mutate of [
    f => { f.params.mode = "verify_sandbox"; },
    f => { f.params.connectionLinkName = "other"; },
    f => { f.binding.form1_writer = f.binding.form1_reader; },
    f => { delete f.binding.form2_reader; },
    f => { f.binding.form1_reader.connectionLinkName = "SETUP_READ"; },
    f => { f.binding.form2_reader.connectionHash = f.binding.form1_reader.connectionHash; },
    f => { f.binding.form1_reader.principalHash = ""; },
    f => { delete f.binding.form2_reader.versionHash; },
    f => { f.binding.form1_reader.scopes.push("ZohoCRM.modules.deals.READ"); },
    f => { f.binding.form2_reader.scopes.push("ZohoCRM.modules.deals.UPDATE"); },
    f => { f.binding.form2_reader.scopes.shift(); },
    f => { f.binding.form1_reader.scopes = f.binding.form2_reader.scopes; },
    f => { f.binding.reviewedAt = new Date(NOW - 900000).toISOString(); },
    f => { f.binding.reviewedAt = new Date(NOW + 1).toISOString(); },
  ]) {
    const f = fixture();
    mutate(f);
    await f.run()(f.job, f.context);
    assert.deepEqual(f.events, [["held"]]);
  }
});

test("no partial success, shared credential, rotated grant, expired read or retry", async () => {
  const secondRead = change => f => { f.onRead = link => { if (link === "setup_read") change(f); }; };
  const second = [...first, "setup_read", get];
  for (const [mutate, expected] of [
    [f => { f.response.org[0].type = "production"; }, ["init", "lead_read", get]],
    [f => { f.credentials.setup_read = f.credentials.lead_read; }, [...first, "setup_read"]],
    [secondRead(f => { f.response.org[0].zgid = "77777"; }), second],
    [secondRead(f => { f.status = 429; }), second],
    [secondRead(f => { f.time += 60000; }), second],
    [secondRead(f => { f.credentials.setup_read = synthetic(); }), [...second, "setup_read"]],
    [secondRead(() => { throw new Error("private failure"); }), second],
  ]) {
    for (const identities of [false, true]) {
      const f = fixture({ identities });
      mutate(f);
      await f.run()(f.job, f.context);
      assert.deepEqual(f.events, [...expected, ["held"]]);
    }
  }
});
