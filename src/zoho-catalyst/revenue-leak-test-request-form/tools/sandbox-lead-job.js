"use strict";

const { createHash } = require("node:crypto");
const { isDeepStrictEqual } = require("node:util");
const { createHandler, createSandboxJob, exact, requireMatch, validatePins: validateConnection } =
  require("../../revenue-leak-test-setup-form/tools/sandbox-connection-job");
const { CRM_API_BASE_URL } = require("../functions/revenue_leak_test_request_form/lib/config");
const { createConnectionAuthorizationProvider } = require("../functions/revenue_leak_test_request_form/lib/connection-boundary");
const { createCrmReader, READ_FIELDS } = require("../functions/revenue_leak_test_request_form/lib/crm-client");
const { constantTimeEqual, normalizeCrmRecordId } = require("../functions/revenue_leak_test_request_form/lib/security");

const STEP_MS = 5000;
const digest = text => createHash("sha256").update(text, "utf8").digest("hex");

// Compute separately on the independently approved synthetic image. Bind
// every projected value, including explicit nulls, to its sandbox and ID.
function projectionDigest(organizationHash, lead) {
  const fields = READ_FIELDS.map(field => {
    requireMatch(Object.hasOwn(lead, field) && lead[field] !== undefined);
    return [field, lead[field]];
  });
  return digest(JSON.stringify(["form1-synthetic-lead-v1", organizationHash, normalizeCrmRecordId(lead.id), fields]));
}

function validatePins(pins, now) {
  exact(pins, ["deploymentEnvironment", "expectedCatalystProjectIdSha256", "expectedPoolIdSha256",
    "crmOrganizationHash", "runId", "expiresAt", "reviewedAt", "form1_reader", "syntheticLead"]);
  const { form1_reader: grant, syntheticLead: lead, reviewedAt, ...host } = pins;
  exact(grant, ["connectionLinkName", "principalHash", "connectionHash", "versionHash", "scopes"]);
  exact(lead, ["id", "modifiedTime", "projectionHash", "fixtureEvidenceHash"]);
  requireMatch(isDeepStrictEqual(grant.scopes, ["ZohoCRM.org.READ", "ZohoCRM.modules.leads.READ"]) &&
    [grant.principalHash, grant.connectionHash, grant.versionHash, lead.fixtureEvidenceHash, lead.projectionHash]
      .every(value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value)));
  normalizeCrmRecordId(lead.id);
  const reviewed = Date.parse(reviewedAt);
  requireMatch(Number.isSafeInteger(reviewed) && new Date(reviewed).toISOString() === reviewedAt &&
    reviewed <= now && Date.parse(host.expiresAt) - reviewed <= 15 * 60_000);
  const stamp = lead.modifiedTime;
  requireMatch(typeof stamp === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?(?:Z|[+-]\d{2}:\d{2})$/.test(stamp)
    && Date.parse(stamp) <= reviewed);
  const local = stamp.slice(0, 19) + ".000Z";
  requireMatch(new Date(local).toISOString() === local);
  Object.freeze(lead);
  Object.freeze(grant.scopes);
  Object.freeze(grant);
  return validateConnection({ ...host, role: "form1_reader", connectionLinkName: grant.connectionLinkName }, now);
}

async function inspect({ app, pinned, fetchImpl, checkRuntime }) {
  const { syntheticLead: lead, form1_reader: grant, crmOrganizationHash } = pinned;
  const config = app.config;
  const project = config.projectId;
  requireMatch(["Development", "development"].includes(config.environment) &&
    (typeof project === "string" || Number.isSafeInteger(project)) && /^[1-9][0-9]{0,29}$/.test(String(project)) &&
    digest(String(project)) === pinned.expectedCatalystProjectIdSha256);
  const resolve = createConnectionAuthorizationProvider(app, grant.connectionLinkName, STEP_MS);
  const fields = new URLSearchParams({ fields: READ_FIELDS.join(",") });
  // The new reader verifies /org during getRecord. A separate preflight
  // would make a second organization request and exceed this allocation.
  const plan = ["resolve", CRM_API_BASE_URL + "/org", "resolve",
    CRM_API_BASE_URL + "/Leads/" + lead.id + "?" + fields, "resolve"];
  function before(step) {
    requireMatch(app.config === config && checkRuntime() > STEP_MS && plan.shift() === step);
  }
  const reader = createCrmReader({
    deploymentEnvironment: "development", crmApiBaseUrl: CRM_API_BASE_URL,
    crmOrganizationHash, outboundTimeoutMs: STEP_MS, outboundMaxBytes: 131072,
  }, {
    readAuthorizationProvider() {
      before("resolve");
      return resolve();
    },
    fetchImpl(url, options) {
      requireMatch(options.method === "GET" && options.body === undefined && options.redirect === "error");
      before(url);
      return fetchImpl(url, options);
    },
  });
  const observed = await reader.getRecord("Leads", lead.id);
  requireMatch(!plan.length && observed.id === lead.id && observed.Modified_Time === lead.modifiedTime &&
    constantTimeEqual(projectionDigest(crmOrganizationHash, observed), lead.projectionHash) &&
    app.config === config && checkRuntime() > 0);
}

function createLeadJob(options) {
  return createSandboxJob(options, { mode: "inspect_synthetic_lead", validate: validatePins, check: inspect });
}

module.exports = createHandler(createLeadJob);
module.exports.createLeadJob = createLeadJob;
module.exports.validatePins = validatePins;
module.exports.projectionDigest = projectionDigest;
