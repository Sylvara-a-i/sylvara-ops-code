"use strict";

const { createHash } = require("node:crypto");
const { createConnectionAuthorizationProvider } = require("../functions/revenue_leak_test_setup_form/lib/connection-boundary");
const { createCrmClient } = require("../functions/revenue_leak_test_setup_form/lib/crm-client");
const { CRM_API_BASE_URL } = require("../functions/revenue_leak_test_setup_form/lib/destinations");

function hold() {
  throw new Error("CRM sandbox Connection unverified");
}

// Private host dependencies only. Use one independently reviewed Connection
// pin per invocation. This check never imports or invokes either controller.
async function verifySandboxConnection({ app, pinned, fetchImpl }) {
  const { connectionLinkName, expectedCatalystProjectIdSha256, crmOrganizationHash } = pinned ?? {};
  if (pinned?.deploymentEnvironment !== "development" || typeof fetchImpl !== "function" ||
      typeof connectionLinkName !== "string" || !/^[A-Za-z][A-Za-z0-9_]{0,99}$/.test(connectionLinkName)) hold();

  function checkHost() {
    const { projectId, environment } = app?.config ?? {};
    if (!["Development", "development"].includes(environment) ||
        !(typeof projectId === "string" || Number.isSafeInteger(projectId)) ||
        !/^[1-9][0-9]{0,29}$/.test(String(projectId)) ||
        createHash("sha256").update(String(projectId)).digest("hex") !== expectedCatalystProjectIdSha256) hold();
  }

  const resolve = createConnectionAuthorizationProvider(app, connectionLinkName, 5000);
  let requested = false;
  const client = createCrmClient({
    crmApiBaseUrl: CRM_API_BASE_URL, crmOrganizationHash, outboundTimeoutMs: 5000, outboundMaxBytes: 131072,
  }, {
    async readAuthorizationProvider() {
      checkHost();
      const header = await resolve();
      checkHost();
      return header;
    },
    writeAuthorizationProvider: hold,
    fetchImpl(url, options) {
      checkHost();
      if (requested || url !== `${CRM_API_BASE_URL}/org` || options.method !== "GET" ||
          options.redirect !== "error" || options.body !== undefined) hold();
      requested = true;
      return fetchImpl(url, options);
    },
  });
  await client.preflightReaderOrganization();
  checkHost();
  return Object.freeze({ matched: true });
}

module.exports = { verifySandboxConnection };
