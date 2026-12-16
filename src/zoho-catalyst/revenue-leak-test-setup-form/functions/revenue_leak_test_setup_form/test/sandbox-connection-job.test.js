"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomBytes } = require("node:crypto");
const sdk = require("zcatalyst-sdk-node");
const { destinationDigest } = require("../lib/destinations");
const { createSandboxJob } = require("../../../tools/sandbox-connection-job");

const NOW = Date.parse("2026-10-01T12:00:00.000Z");
const synthetic = () => randomBytes(16).toString("hex");

function fixture() {
  const params = { mode: "verify_sandbox", runId: synthetic() };
  const project = { id: "12345" };
  const pool = { id: "67890", type: "Function" };
  const binding = {
    role: "form2_deal_writer", deploymentEnvironment: "development",
    expectedCatalystProjectIdSha256: destinationDigest(project.id),
    expectedPoolIdSha256: destinationDigest(pool.id), crmOrganizationHash: destinationDigest("11111"),
    connectionLinkName: "synthetic_grant", runId: params.runId, expiresAt: new Date(NOW + 60000).toISOString(),
  };
  const events = [];
  const context = {
    catalystHeaders: {
      "x-zc-projectid": project.id, "x-zc-environment": "Development", "x-zc-project-key": synthetic(),
      "x-zc-admin-cred-type": "token", "x-zc-admin-cred-token": synthetic(),
      "x-zc-user-cred-type": "token", "x-zc-user-cred-token": synthetic(),
    },
    closeWithFailure: (...values) => events.push(["held", ...values]),
    closeWithSuccess: (...values) => events.push(["matched", ...values]),
  };
  const job = {
    getAllJobParams: () => params, getProjectDetails: () => project, getJobpoolDetails: () => pool,
  };
  const state = {
    time: NOW, params, pool, project, context, job, events, binding,
    grant: "Zoho-oauthtoken " + synthetic(), response: { org: [{ zgid: "11111", type: "sandbox" }] },
    nodeVersion: "24.22.1", env: { X_ZOHO_CATALYST_ENVIRONMENT: "Development" }, sdkRequire: require,
    initialize(ctx) {
      events.push("initialize");
      // Exercise the installed SDK header parser with synthetic context only.
      const app = sdk.initialize(ctx);
      state.afterInit?.(app);
      return { config: app.config, connections: () => ({
        async getConnectionCredentials(name) {
          events.push(["resolve", name]);
          state.beforeGrant?.();
          return { parameters: {}, headers: { Authorization: state.grant } };
        },
      }) };
    },
    async fetchImpl(url, options) {
      events.push([url, options.method, options.body, options.redirect, options.headers.Authorization === state.grant]);
      state.afterGet?.();
      return new Response(JSON.stringify(state.response), { status: state.status ?? 200 });
    },
    create() { return createSandboxJob({ ...state, now: () => state.time }); },
  };
  return state;
}

const grant = ["resolve", "synthetic_grant"];
const read = ["https://sandbox.zohoapis.com/crm/v8/org", "GET", undefined, "error", true];

test("each pinned role permits one organization GET with SDK readback and only a status outcome", async () => {
  for (const role of ["sandbox_identity", "form1_reader", "form1_writer", "form2_reader", "form2_deal_writer"]) {
    const f = fixture();
    f.binding.role = role;
    if (role.startsWith("form1")) {
      f.context.headers = f.context.catalystHeaders;
      delete f.context.catalystHeaders;
      f.job.getJobPoolDetails = f.job.getJobpoolDetails;
      delete f.job.getJobpoolDetails;
    }
    const run = f.create();
    await Promise.all([run(f.job, f.context), run(f.job, f.context)]);
    assert.deepEqual(f.events.filter(x => x[0] !== "held"), ["initialize", grant, read, grant, ["matched"]]);
    assert.deepEqual(f.events.filter(x => x[0] === "held"), [["held"]]);
  }
});

test("sandbox identity requires a unique sandbox zgid matching the independent inventory candidate", async () => {
  for (const org of [
    [{ type: "sandbox", zgid: "99999", id: "11111", primary_zuid: "11111" }],
    [{ type: "sandbox", org_id: "11111" }],
    [{ type: "production", zgid: "11111" }],
    [{ type: "sandbox", zgid: "11111" }, { type: "sandbox", zgid: "99999" }],
  ]) {
    const f = fixture();
    f.binding.role = "sandbox_identity";
    f.response = { org };
    await f.create()(f.job, f.context);
    assert.deepEqual(f.events, ["initialize", grant, read, ["held"]]);
  }
});

test("a missing environment cannot use the SDK default, and no caller can select a grant or destination", async () => {
  for (const change of [
    f => { delete f.env.X_ZOHO_CATALYST_ENVIRONMENT; },
    f => { f.env.X_ZOHO_CATALYST_ENVIRONMENT = "Production"; },
    f => { f.env.X_ZOHO_CATALYST_REQ_RETRY = "1"; },
    f => { f.env.ZC_SECURE = "override"; },
    f => { f.env.X_ZOHO_CATALYST_CONSOLE_URL = "https://example.invalid"; },
    f => { f.env.X_ZOHO_CATALYST_IS_LOCAL = "true"; },
    f => { f.env.ZC_LOG_LVL = "FINE"; },
    f => { f.env.NODE_DEBUG = "HTTP"; },
    f => { f.env.DEBUG = "*"; },
    f => { f.env.NODE_TLS_REJECT_UNAUTHORIZED = "0"; },
    f => { f.nodeVersion = "24.22.0"; },
    f => { delete f.context.catalystHeaders["x-zc-environment"]; },
    f => { f.context.catalystHeaders["x-zc-environment"] = "Production"; },
    f => { f.context.catalystHeaders["X-ZC-Environment"] = "Development"; },
    f => { f.context.headers = f.context.catalystHeaders; },
    f => { f.context.catalystHeaders["x-zc-projectid"] = "999"; },
    f => { f.project.id = 999; },
    f => { f.project.environment = "Production"; },
    f => { f.pool.id = "999"; },
    f => { f.pool.type = "Webhook"; },
    f => { f.params.runId = synthetic(); },
    f => { f.params.role = "form1_writer"; },
    f => { f.params.connectionLinkName = "other"; },
    f => { f.binding.crmOrganizationHash = "11"; },
    f => { f.binding.role = "composite_writer"; },
    f => { f.binding.url = "https://example.invalid"; },
    f => { f.binding.deploymentEnvironment = "production"; },
    f => { f.binding.connectionLinkName = " "; },
    f => { f.time += 60000; },
    f => { f.time -= 900000; },
  ]) {
    const f = fixture();
    change(f);
    await f.create()(f.job, f.context);
    assert.deepEqual(f.events, [["held"]]);
  }
});

test("cached SDK destination, local mode or logger drift blocks all Connection access", async () => {
  for (const [suffix, patch] of [
    ["/package.json", { version: "3.5.0" }],
    ["/utils/constants", { CATALYST_ORIGIN: "https://example.invalid" }],
    ["/utils/constants", { IS_LOCAL: "true" }],
    ["/utils/constants", { REQ_RETRY_THRESHOLD: 3 }],
    ["/utils/logger", { enable_debug: true }],
    ["/utils/logger", { enable_fine: true }],
  ]) {
    const f = fixture();
    f.sdkRequire = name => {
      const original = require(name);
      if (!name.endsWith(suffix)) return original;
      if (suffix === "/package.json") return { ...original, ...patch };
      if (suffix === "/utils/logger") return { LOGGER: { logOptions: { ...original.LOGGER.logOptions, ...patch } } };
      return { default: { ...original.default, ...patch } };
    };
    await f.create()(f.job, f.context);
    assert.deepEqual(f.events, [["held"]]);
  }
});

test("SDK drift, expiry, changed grants and unexpected responses hold without a retry or provider data", async () => {
  for (const [change, expected] of [
    [f => { f.afterInit = app => { app.config.projectId = "999"; }; }, []],
    [f => { f.afterInit = app => { app.config.environment = "Production"; }; }, []],
    [f => { f.time += 55000; }, []],
    [f => { f.beforeGrant = () => { f.time += 55001; }; }, [grant]],
    [f => { f.afterGet = () => { f.time += 59999; }; }, [grant, read]],
    [f => { f.beforeGrant = () => { f.time += 30000; }; }, [grant, read, grant]],
    [f => { f.beforeGrant = () => { f.time += 60000; }; }, [grant]],
    [f => { f.beforeGrant = () => { f.env.NODE_DEBUG = "http"; }; }, [grant]],
    [f => { f.afterGet = () => { f.env.ZC_LOG_LVL = "DEBUG"; }; }, [grant, read]],
    [f => { f.beforeGrant = () => { throw new Error("private provider detail"); }; }, [grant]],
    [f => { f.afterGet = () => { f.pool.id = "999"; }; }, [grant, read]],
    [f => { f.afterGet = () => { f.grant += "rotated"; }; }, [grant, read, grant]],
    [f => { f.response.org[0].type = "production"; }, [grant, read]],
    [f => { f.response.org[0].zgid = "888"; }, [grant, read]],
    [f => { f.response.org.push(f.response.org[0]); }, [grant, read]],
    [f => { f.status = 302; }, [grant, read]],
    [f => { f.status = 429; }, [grant, read]],
    [f => { f.response.extra = "x".repeat(131073); }, [grant, read]],
  ]) {
    const f = fixture();
    change(f);
    await f.create()(f.job, f.context);
    assert.deepEqual(f.events, ["initialize", ...expected, ["held"]]);
  }
});
