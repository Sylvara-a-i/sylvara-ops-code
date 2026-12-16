"use strict";

const { debuglog } = require("node:util");
const { verifySandboxConnection } = require("./verify-sandbox-connection");
const { destinationDigest } = require("../functions/revenue_leak_test_setup_form/lib/destinations");

const API_ORIGIN = "https://api.catalyst.zoho.com";
const ROLES = ["sandbox_identity", "form1_reader", "form1_writer", "form2_reader", "form2_deal_writer"];
const PINS = ["deploymentEnvironment", "expectedCatalystProjectIdSha256", "expectedPoolIdSha256",
  "crmOrganizationHash", "connectionLinkName", "role", "runId", "expiresAt"];

function requireMatch(condition) {
  if (!condition) throw new Error("Sandbox Job held");
}

function exact(value, keys) {
  requireMatch(value && Object.getPrototypeOf(value) === Object.prototype
    && Reflect.ownKeys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)));
}

function validatePins(pins, now) {
  exact(pins, PINS);
  requireMatch(PINS.every(key => typeof pins[key] === "string")
    && pins.deploymentEnvironment === "development" && ROLES.includes(pins.role)
    && /^[A-Za-z][A-Za-z0-9_]{0,99}$/.test(pins.connectionLinkName)
    && /^[a-f0-9]{32}$/.test(pins.runId)
    && [pins.expectedCatalystProjectIdSha256, pins.expectedPoolIdSha256, pins.crmOrganizationHash]
      .every(value => /^[a-f0-9]{64}$/.test(value)));
  const until = Date.parse(pins.expiresAt);
  requireMatch(Number.isSafeInteger(now) && Number.isSafeInteger(until)
    && new Date(until).toISOString() === pins.expiresAt && now < until && until - now <= 15 * 60_000);
  return until - now;
}

function identity(raw, digest) {
  requireMatch((typeof raw === "string" || Number.isSafeInteger(raw)) && /^[1-9][0-9]{0,29}$/.test(String(raw))
    && destinationDigest(String(raw)) === digest);
}

// SDK 3.4.0 supplies a Development default if the host omits its environment.
// Require the explicit context consumed by initialize() as well as the Job.
function checkContext(context, pins) {
  const sources = [context.headers, context.catalystHeaders].filter(value => value !== undefined);
  requireMatch(sources.length === 1);
  const [headers] = sources;
  for (const name of ["x-zc-projectid", "x-zc-environment"]) {
    requireMatch(Object.hasOwn(headers, name)
      && Object.keys(headers).filter(key => key.toLowerCase() === name).length === 1);
  }
  identity(headers["x-zc-projectid"], pins.expectedCatalystProjectIdSha256);
  requireMatch(["Development", "development"].includes(headers["x-zc-environment"]));
}

// SDK configuration and logging are captured at module initialization.
// Checking only the current environment can miss an earlier override.
function checkSdk(env, sdkRequire) {
  requireMatch((!env.X_ZOHO_CATALYST_CONSOLE_URL || env.X_ZOHO_CATALYST_CONSOLE_URL === API_ORIGIN)
    && (!env.X_ZOHO_CATALYST_IS_LOCAL || env.X_ZOHO_CATALYST_IS_LOCAL === "false")
    && (!env.ZC_LOG_LVL || env.ZC_LOG_LVL === "NONE") && !env.NODE_DEBUG && !env.DEBUG
    && !debuglog("http").enabled && !debuglog("https").enabled && !debuglog("net").enabled
    && sdkRequire("zcatalyst-sdk-node/package.json").version === "3.4.0");
  const constants = sdkRequire("zcatalyst-sdk-node/lib/utils/constants").default;
  const log = sdkRequire("zcatalyst-sdk-node/lib/utils/logger").LOGGER.logOptions;
  requireMatch(constants.CATALYST_ORIGIN === API_ORIGIN && constants.IS_LOCAL === "false"
    && constants.REQ_RETRY_THRESHOLD === 2 && log.enable_fine === false && log.enable_debug === false);
}

// The package entry point fixes the check. Job parameters cannot select a
// different mode, link, verifier or destination.
function createSandboxJob({ binding, env, initialize, fetchImpl, now = Date.now, nodeVersion = process.versions.node,
  sdkRequire = require }, { mode = "verify_sandbox", validate = validatePins, check = verifySandboxConnection } = {}) {
  const pins = Object.freeze(binding);
  let attempted = false;
  return async function verify(job, context) {
    function checkRuntime() {
      requireMatch(env.X_ZOHO_CATALYST_ENVIRONMENT === "Development"
        && !Object.hasOwn(env, "X_ZOHO_CATALYST_REQ_RETRY") && env.ZC_SECURE?.toLowerCase() !== "override"
        && env.NODE_TLS_REJECT_UNAUTHORIZED !== "0");
      const params = job.getAllJobParams();
      exact(params, ["mode", "runId"]);
      requireMatch(params.mode === mode && params.runId === pins.runId);
      const project = job.getProjectDetails();
      identity(project.id, pins.expectedCatalystProjectIdSha256);
      if (Object.hasOwn(project, "environment")) requireMatch(["Development", "development"].includes(project.environment));
      const pool = typeof job.getJobPoolDetails === "function" ? job.getJobPoolDetails() : job.getJobpoolDetails();
      identity(pool.id, pins.expectedPoolIdSha256);
      requireMatch(pool.type === "Function");
      checkContext(context, pins);
      checkSdk(env, sdkRequire);
      return validate(pins, now());
    }
    try {
      const version = /^24\.(\d+)\.(\d+)$/.exec(nodeVersion);
      requireMatch(!attempted && version && (+version[1] > 22 || (+version[1] === 22 && +version[2] >= 1)));
      checkRuntime();
      // Suppress a second invocation in this process. Independent cold workers
      // still require a single reviewed submission and zero provider retries.
      attempted = true;
      const app = initialize(context);
      Object.freeze(app.config);
      await check({ app, pinned: pins, fetchImpl, checkRuntime });
    } catch {
      return context.closeWithFailure();
    }
    return context.closeWithSuccess();
  };
}

function createHandler(factory) {
  let handler;
  return function sandboxJob(job, context) {
    try {
      handler ??= factory({ binding: require("./sandbox-binding.json"), env: process.env,
        initialize: ctx => require("zcatalyst-sdk-node").initialize(ctx), fetchImpl: globalThis.fetch });
    } catch {
      return context.closeWithFailure();
    }
    return handler(job, context);
  };
}

module.exports = createHandler(createSandboxJob);
module.exports.createHandler = createHandler;
module.exports.createSandboxJob = createSandboxJob;
module.exports.validatePins = validatePins;
module.exports.exact = exact;
module.exports.requireMatch = requireMatch;
