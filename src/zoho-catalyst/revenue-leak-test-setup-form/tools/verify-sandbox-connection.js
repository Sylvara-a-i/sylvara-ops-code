"use strict";

const { createHash } = require("node:crypto");
const { createConnectionAuthorizationProvider } = require("../functions/revenue_leak_test_setup_form/lib/connection-boundary");
const { requestJson } = require("../functions/revenue_leak_test_setup_form/lib/http");
const { CRM_API_BASE_URL, matchesSandboxOrganization } = require("../functions/revenue_leak_test_setup_form/lib/destinations");
const STEP_MS = 5000;

function hold() {
  throw new Error("CRM sandbox Connection unverified");
}

// Private host dependencies only. Use one independently reviewed Connection
// pin per invocation. This check never imports or invokes either controller.
async function verifySandboxConnection({ app, pinned, fetchImpl, checkRuntime }) {
  const { connectionLinkName, expectedCatalystProjectIdSha256, crmOrganizationHash } = pinned ?? {};
  if (pinned?.deploymentEnvironment !== "development" || typeof fetchImpl !== "function" ||
      typeof checkRuntime !== "function" || typeof crmOrganizationHash !== "string" ||
      !/^[a-f0-9]{64}$/.test(crmOrganizationHash) ||
      typeof connectionLinkName !== "string" || !/^[A-Za-z][A-Za-z0-9_]{0,99}$/.test(connectionLinkName)) hold();

  function checkHost(requiredMs) {
    const remaining = checkRuntime();
    if (!Number.isSafeInteger(remaining) || remaining <= requiredMs) hold();
    const { projectId, environment } = app?.config ?? {};
    if (!["Development", "development"].includes(environment) ||
        !(typeof projectId === "string" || Number.isSafeInteger(projectId)) ||
        !/^[1-9][0-9]{0,29}$/.test(String(projectId)) ||
        createHash("sha256").update(String(projectId)).digest("hex") !== expectedCatalystProjectIdSha256) hold();
  }

  const resolve = createConnectionAuthorizationProvider(app, connectionLinkName, STEP_MS);
  // The SDK cannot cancel a pending grant lookup. Reserve the whole timeout
  // before beginning each step, and never proceed after a lost response.
  checkHost(STEP_MS);
  const authorization = await resolve();
  checkHost(STEP_MS);
  const response = await requestJson(`${CRM_API_BASE_URL}/org`, {
    method: "GET", headers: { Accept: "application/json", Authorization: authorization },
  }, { timeoutMs: STEP_MS, maximumBytes: 131072, sideEffecting: false }, fetchImpl);
  checkHost(STEP_MS);
  if (!matchesSandboxOrganization(response, crmOrganizationHash) || await resolve() !== authorization) hold();
  checkHost(0);
  return Object.freeze({ matched: true });
}

module.exports = { verifySandboxConnection };
