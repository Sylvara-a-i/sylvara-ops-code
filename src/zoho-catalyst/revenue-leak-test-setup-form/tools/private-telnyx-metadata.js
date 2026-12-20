"use strict";

const { createRequire } = require("node:module");
const { debuglog, isDeepStrictEqual: same, types } = require("node:util");
const { assertCatalystSdkBinding } = require("../functions/revenue_leak_test_setup_form/lib/catalyst-adapter");
const { destinationDigest } = require("../functions/revenue_leak_test_setup_form/lib/destinations");
const { withOperationTimeout } = require("../functions/revenue_leak_test_setup_form/lib/operation-timeout");
const { tables } = require("../../revenue-desk-call-runtime/config/datastore-schema.json");
const sdk = createRequire(require.resolve("../functions/revenue_leak_test_setup_form/package.json"));
const ALLOWED = ["RevenueDeskEventReceipts", "RevenueDeskConfigurationVersions"];
const SYSTEM = ["ROWID", "CREATEDTIME", "MODIFIEDTIME", "CREATORID"];
const hash = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const held = () => new Error("Inactive table metadata unavailable");
function check(ok) {
  if (!ok) throw held();
}

// Suppress provider defaults and other unneeded metadata. An unexpected
// application default can alter insert semantics, so reject it before projection.
function project(fields, schema, tableHash) {
  check(Array.isArray(fields) && fields.length === schema.columns.length + SYSTEM.length &&
    same(fields.map(c => c.column_name).sort(), [...SYSTEM, ...schema.columns.map(c => c.api_name)].sort()));
  return fields.map(field => {
    const { column_name, table_id, data_type, is_mandatory, is_unique, max_length } = field;
    check(typeof table_id === "string" && /^[1-9][0-9]{0,29}$/.test(table_id) && destinationDigest(table_id) === tableHash);
    if (SYSTEM.includes(column_name)) return { column_name, table_id };
    const expected = schema.columns.find(c => c.api_name === column_name);
    check(!Object.hasOwn(field, "default_value") && expected.mandatory === is_mandatory &&
      expected.unique === is_unique && data_type === expected.type.replace("_", " ") &&
      (expected.max_length === undefined || max_length === expected.max_length || max_length === String(expected.max_length)));
    const column = { column_name, table_id, data_type, is_mandatory, is_unique };
    if (expected.max_length !== undefined) column.max_length = max_length;
    if (expected.audit_consent) {
      check(field.audit_consent === true);
      column.audit_consent = true;
    }
    return column;
  });
}

// Bind one fixed table to the same reviewed Select grant. The host checks
// current effective access and remaining time. The SDK cannot attest either.
function createTelnyxMetadataReader(options, host, access, table) {
  try {
    const { app, checkRuntime } = host;
    const { config: projectConfig, credential } = app;
    const { config, pinned, now = Date.now } = options;
    const { projectHash } = pinned;
    const { tableHash } = access;
    const storage = structuredClone(access.storage);
    const { inventoryHash, readerHash, writerHash } = storage;
    const { platformTimeoutMs: timeout } = config;
    check(ALLOWED.includes(table) && [projectHash, tableHash, inventoryHash, readerHash, writerHash].every(hash) &&
      readerHash !== writerHash && Number.isSafeInteger(timeout) && timeout >= 250 && timeout <= 5000 &&
      Object.isFrozen(projectConfig) && !types.isProxy(app) && typeof projectConfig.projectKey === "string" &&
      projectConfig.projectKey && sdk("zcatalyst-sdk-node/package.json").version === "3.4.0");
    const schema = tables.find(t => t.api_name === table);
    const { CatalystApp } = sdk("zcatalyst-sdk-node/lib/catalyst-app");
    const { CatalystCredential } = sdk("zcatalyst-sdk-node/lib/utils/credential");
    const { AuthorizedHttpClient } = sdk("zcatalyst-sdk-node/lib/utils/api-request");
    const constants = sdk("zcatalyst-sdk-node/lib/utils/constants").default;
    const { logOptions } = sdk("zcatalyst-sdk-node/lib/utils/logger").LOGGER;
    const seen = new Set();
    let last = 0, busy = false, closed = false;
    function current(reserve = 0) {
      const at = now(), remaining = checkRuntime();
      check(!closed && Number.isSafeInteger(at) && at >= last && Number.isSafeInteger(remaining) && remaining > reserve &&
        host.checkRuntime === checkRuntime && host.app === app && options.config === config && options.pinned === pinned &&
        config.environment === "development" && config.platformTimeoutMs === timeout &&
        config.tables[schema.runtime_variable] === table && pinned.environment === "development" &&
        pinned.projectHash === projectHash && access.tableHash === tableHash && same(access.storage, storage));
      check(process.env.X_ZOHO_CATALYST_ENVIRONMENT === "Development" && constants.IS_LOCAL === "false" &&
        constants.CATALYST_ORIGIN === "https://api.catalyst.zoho.com" && process.env.ZC_SECURE?.toLowerCase() !== "override" &&
        !process.env.NODE_DEBUG && !["http", "https", "net"].some(name => debuglog(name).enabled) &&
        process.env.NODE_TLS_REJECT_UNAUTHORIZED !== "0" && !Object.hasOwn(process.env, "X_ZOHO_CATALYST_REQ_RETRY") &&
        logOptions.enable_debug === false && logOptions.enable_fine === false);
      // With strict scope, switchUser("user") on an admin app remains admin.
      check(app instanceof CatalystApp && app.config === projectConfig && app.credential === credential &&
        app.datastore === CatalystApp.prototype.datastore && app.authenticateRequest === CatalystApp.prototype.authenticateRequest &&
        credential instanceof CatalystCredential && credential.strictScope === true &&
        credential.getCurrentUser() === "user" && credential.getCurrentUserType() === "user");
      assertCatalystSdkBinding(app, String(projectConfig.projectId),
        { deploymentEnvironment: "development", expectedCatalystProjectIdSha256: projectHash });
      last = at;
      return at;
    }
    current(timeout);
    return async function readMetadata(request, ...extra) {
      if (closed || busy) throw held();
      const deadline = performance.now() + timeout;
      busy = true;
      try {
        const { challenge } = request;
        const expected = { challenge, table, projectHash, inventoryHash };
        check(!extra.length && same(request, expected) && typeof challenge === "string" &&
          /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(challenge) && !seen.has(challenge));
        seen.add(challenge);
        const response = await withOperationTimeout(() => {
          current(timeout);
          const target = app.datastore().table(table);
          const { requester } = target;
          check(target.identifier === table && requester instanceof AuthorizedHttpClient &&
            requester.app === app && requester.send === AuthorizedHttpClient.prototype.send &&
            performance.now() < deadline);
          // Same bodyless GET as getAllColumns(). The pinned SDK suppresses
          // automatic socket retries only for raw requests.
          return requester.send({ method: "GET", path: "/table/" + table + "/column",
            catalyst: true, user: "user", type: "raw" });
        }, timeout);
        const result = response.data;
        check(response.statusCode === 200 && result.status === "success" && same(request, expected));
        const columns = project(result.data, schema, tableHash);
        const observedAt = current();
        // A delayed event loop can process the response before its timer.
        check(performance.now() < deadline);
        return { ...expected, observedAt, columns, active: true, metadataOnly: true };
      } catch {
        closed = true;
        throw held();
      } finally {
        busy = false;
      }
    };
  } catch { throw held(); }
}

module.exports = { createTelnyxMetadataReader };
