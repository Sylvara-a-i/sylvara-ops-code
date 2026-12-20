"use strict";

const { Readable } = require("node:stream");
const { createRequire } = require("node:module");
// Resolve the reviewed SDK from Form 1's lockfile without adding this worker to the web package.
const sdkRequire = createRequire(require.resolve("../functions/revenue_leak_test_request_form/package.json"));
const { debuglog, types } = require("node:util");
const { assertCatalystSdkBinding } = require("../functions/revenue_leak_test_request_form/lib/catalyst-adapter");
const { FORM1_SESSION_TABLE_NAME: TABLE } = require("../functions/revenue_leak_test_request_form/lib/config");
const { savedJourneyId } = require("../functions/revenue_leak_test_request_form/lib/crm-client");
const { withOperationTimeout } = require("../functions/revenue_leak_test_request_form/lib/operation-timeout");
const { isValidTokenHash } = require("../functions/revenue_leak_test_request_form/lib/security");
const { MAX_PREFILLS } = require("../functions/revenue_leak_test_request_form/lib/session-store");

function check(condition) {
  if (!condition) throw new Error("Initial session insert unavailable");
}

// Only the initial saved-Lead row may cross this boundary. Build a detached
// copy so neither an accessor nor a change during approval can alter the POST.
function initialRow(value, config) {
  check(value && typeof value === "object" && !types.isProxy(value) && !Array.isArray(value));
  const field = key => Object.getOwnPropertyDescriptor(value, key)?.value;
  const leadId = field("CRM_LEAD_ID");
  const issuedAt = field("ISSUED_AT");
  check(typeof issuedAt === "string" && isValidTokenHash(field("TOKEN_HASH")));
  const at = Date.parse(issuedAt);
  check(Number.isFinite(at) && new Date(at).toISOString() === issuedAt);
  const row = {
    CRM_LEAD_ID: leadId, CRM_MODULE: "Leads", CRM_ORGANIZATION_HASH: config.crmOrganizationHash,
    INTAKE_SUBMISSION_ID: savedJourneyId({ orgHash: config.crmOrganizationHash, module: "Leads", leadId }),
    FORM_IDENTITY_HASH: config.formIdentityHash, ISSUING_ACTOR_HASH: config.issuingActorHash,
    SOURCE_REVISION: config.sourceRevision, SOURCE_ENVIRONMENT: "development", EXPECTED_STAGE: "form1",
    TOKEN_HASH: field("TOKEN_HASH"), STATUS: "issued", LAST_OUTCOME: "issued", SESSION_VERSION: 1,
    ISSUED_AT: issuedAt, CREATED_AT: issuedAt, UPDATED_AT: issuedAt,
    EXPIRES_AT: new Date(at + config.sessionTtlSeconds * 1000).toISOString(),
    PREFILL_COUNT: 0, MAX_PREFILLS, LAST_PREFILLED_AT: null, PREFILL_HANDLE_HASH: null,
    PREFILL_HANDLE_ISSUED_AT: null, PREFILL_HANDLE_EXPIRES_AT: null, PREFILL_HANDLE_CONSUMED_AT: null,
    PREFILL_CONSUMPTION_OWNER: null, PREFILL_ID: null, CONFIGURATION_REVISION: null,
    REVOKED_AT: null, CONSUMED_AT: null, SUBMISSION_FINGERPRINT: null, SUBMISSION_STARTED_AT: null,
    SUBMISSION_CLAIM_ID: null, CRM_RECORD_VERSION: null,
  };
  check(Reflect.ownKeys(value).length === Object.keys(row).length &&
    Object.entries(row).every(([name, expected]) => field(name) === expected));
  return row;
}

function sessionRequester(app, config) {
  check(process.env.X_ZOHO_CATALYST_ENVIRONMENT === "Development" &&
    process.env.ZC_SECURE?.toLowerCase() !== "override" && !process.env.NODE_DEBUG &&
    process.env.NODE_TLS_REJECT_UNAUTHORIZED !== "0" && !Object.hasOwn(process.env, "X_ZOHO_CATALYST_REQ_RETRY") &&
    !["http", "https", "net"].some(name => debuglog(name).enabled) &&
    sdkRequire("zcatalyst-sdk-node/package.json").version === "3.4.0");
  const constants = sdkRequire("zcatalyst-sdk-node/lib/utils/constants").default;
  const { logOptions } = sdkRequire("zcatalyst-sdk-node/lib/utils/logger").LOGGER;
  const { CatalystApp } = sdkRequire("zcatalyst-sdk-node/lib/catalyst-app");
  const { CatalystCredential } = sdkRequire("zcatalyst-sdk-node/lib/utils/credential");
  const { AuthorizedHttpClient } = sdkRequire("zcatalyst-sdk-node/lib/utils/api-request");
  check(constants.CATALYST_ORIGIN === "https://api.catalyst.zoho.com" && constants.IS_LOCAL === "false" &&
    constants.REQ_RETRY_THRESHOLD === 2 && logOptions.enable_debug === false && logOptions.enable_fine === false &&
    !types.isProxy(app) && app instanceof CatalystApp && Object.isFrozen(app.config) &&
    typeof app.config.projectKey === "string" && app.config.projectKey &&
    app.credential instanceof CatalystCredential && app.credential.strictScope === true &&
    app.credential.getCurrentUser() === "admin" && app.authenticateRequest === CatalystApp.prototype.authenticateRequest &&
    app.datastore === CatalystApp.prototype.datastore);
  assertCatalystSdkBinding(app, app.config.projectId, config);
  const { identifier, requester } = app.datastore().table(TABLE);
  check(identifier === TABLE && !types.isProxy(requester) && requester instanceof AuthorizedHttpClient &&
    requester.app === app && requester.send === AuthorizedHttpClient.prototype.send);
  return requester;
}

// The durable Journey claim fences separate workers. Spend this instance
// before awaiting approval, even if the caller loses the result.
function createSavedSessionInsert(app, config, reserve, recheck) {
  check(typeof reserve === "function" && typeof recheck === "function" && reserve !== recheck && Object.isFrozen(config) &&
    config?.deploymentMode === "active" && config.deploymentEnvironment === "development" &&
    !config.recoveryManifest && config.sessionTableName === TABLE &&
    Number.isSafeInteger(config.platformOperationTimeoutMs) &&
    config.platformOperationTimeoutMs >= 250 && config.platformOperationTimeoutMs <= 15000);
  // Preflight the SDK before the caller reserves the Journey or initializes
  // CRM. The actual insert still rechecks the live binding after approval.
  sessionRequester(app, config);
  const { config: project, credential } = app;
  let spent = false;
  return async function insertInitial(table, value) {
    check(!spent && table === TABLE);
    spent = true;
    const deadline = performance.now() + config.platformOperationTimeoutMs;
    const stopped = Promise.withResolvers();
    let closed = false;
    function currentRequester() {
      check(!closed && performance.now() < deadline && app.config === project && app.credential === credential);
      return sessionRequester(app, config);
    }
    try {
      const row = initialRow(value, config);
      const bytes = Buffer.from(JSON.stringify([row]));
      await withOperationTimeout(async () => {
        check(await reserve(currentRequester) === true);
        const requester = currentRequester();
        // SDK 3.4.0 retries JSON requests on socket errors, including POSTs.
        // A raw stream retains SDK authorization and disables that retry.
        // Authentication may outlast the grant. Re-read both owners and live
        // authority at the first SDK pull, without reserving a second time.
        const data = Readable.from((async function* () {
          currentRequester();
          check(await Promise.race([recheck(), stopped.promise]) === true);
          currentRequester();
          yield bytes;
        })());
        const response = await requester.send({
          method: "POST", path: `/table/${TABLE}/row`, catalyst: true, user: "user", type: "raw", data,
          headers: { "Content-Type": "application/json", "Content-Length": String(bytes.length) },
        });
        const saved = response?.data?.data;
        check(data.readableEnded && [200, 201].includes(response.statusCode) && response.data.status === "success" &&
          Array.isArray(saved) && saved.length === 1 && typeof saved[0]?.ROWID === "string" &&
          /^[1-9]\d{0,29}$/.test(saved[0].ROWID) &&
          Object.keys(row).every(name => !Object.hasOwn(saved[0], name) || saved[0][name] === row[name]));
      }, config.platformOperationTimeoutMs, { ambiguous: true });
    } catch {
      // The session store must resolve both acknowledgments and unknown
      // outcomes by exact readback. Never forward provider errors or payloads.
      throw new Error("Initial session insert unconfirmed");
    } finally {
      closed = true;
      // A pull already awaiting a reader must fail too. Destroying a stream
      // before the SDK pipes it would leave its request open after late login.
      stopped.resolve(false);
    }
  };
}

module.exports = { createSavedSessionInsert };
