"use strict";

const { isDeepStrictEqual } = require("node:util");
const { createHandler, createSandboxJob, exact, requireMatch, validatePins: validateConnection } =
  require("./sandbox-connection-job");
const { verifySandboxConnection } = require("./verify-sandbox-connection");
const { createConnectionAuthorizationProvider } = require("../functions/revenue_leak_test_setup_form/lib/connection-boundary");
const { destinationDigest } = require("../functions/revenue_leak_test_setup_form/lib/destinations");
const LOOKUP_MS = 5000;

const SCOPES = {
  form1_reader: ["ZohoCRM.org.READ", "ZohoCRM.modules.leads.READ"],
  form2_reader: ["ZohoCRM.org.READ", "ZohoCRM.modules.contacts.READ", "ZohoCRM.modules.accounts.READ",
    "ZohoCRM.modules.deals.READ"],
};

function connection(pins, role) {
  const { deploymentEnvironment, expectedCatalystProjectIdSha256, expectedPoolIdSha256,
    crmOrganizationHash, runId, expiresAt } = pins;
  return { deploymentEnvironment, expectedCatalystProjectIdSha256, expectedPoolIdSha256,
    crmOrganizationHash, runId, expiresAt, role, connectionLinkName: pins[role].connectionLinkName };
}

// The private build checks the independent review digest. SDK 3.4.0 returns
// credentials, not a live inventory of scopes, principals or grant revisions.
function validateReview(pins, now, identityOnly) {
  exact(pins, ["deploymentEnvironment", "expectedCatalystProjectIdSha256", "expectedPoolIdSha256",
    "crmOrganizationHash", "runId", "expiresAt", "reviewedAt", ...Object.keys(SCOPES)]);
  const reviewed = Date.parse(pins.reviewedAt);
  requireMatch(Number.isSafeInteger(reviewed) && new Date(reviewed).toISOString() === pins.reviewedAt
    && reviewed <= now && Date.parse(pins.expiresAt) - reviewed <= 15 * 60_000);
  const evidence = identityOnly ? ["consentEvidenceHash"] : ["connectionHash", "versionHash"];
  for (const [role, scopes] of Object.entries(SCOPES)) {
    const grant = pins[role];
    exact(grant, ["connectionLinkName", "principalHash", "scopes", ...evidence]);
    requireMatch(isDeepStrictEqual(grant.scopes, scopes) &&
      ["principalHash", ...evidence].every(key =>
        typeof grant[key] === "string" && /^[a-f0-9]{64}$/.test(grant[key])));
    validateConnection(connection(pins, role), now);
    Object.freeze(grant.scopes);
    Object.freeze(grant);
  }
  const { form1_reader: lead, form2_reader: setup } = pins;
  const distinct = identityOnly ? "consentEvidenceHash" : "connectionHash";
  requireMatch(lead[distinct] !== setup[distinct] &&
    lead.connectionLinkName.toLowerCase() !== setup.connectionLinkName.toLowerCase());
  return Date.parse(pins.expiresAt) - now;
}

function validatePins(pins, now) {
  return validateReview(pins, now, false);
}

// Consent and creation evidence identifies the reviewed observation only.
// Never treat that digest as a physical Connection ID or grant revision.
function validateIdentityPins(pins, now) {
  return validateReview(pins, now, true);
}

async function verifyReaders({ app, pinned, fetchImpl, checkRuntime }) {
  // Distinct links must not resolve to one shared credential. Keep only a
  // transient digest and reject the second use before its organization GET.
  const fingerprints = new Map();
  const config = app.config;
  for (const role of Object.keys(SCOPES)) {
    await verifySandboxConnection({ app, pinned: connection(pinned, role), checkRuntime,
      fetchImpl(url, options) {
        const digest = destinationDigest(options.headers.Authorization);
        requireMatch(!fingerprints.has(digest));
        fingerprints.set(digest, role);
        return fetchImpl(url, options);
      } });
  }
  // A reader can rotate while its peer is being checked. Sample both again
  // after both GETs, under the same frozen SDK configuration and expiry.
  requireMatch(fingerprints.size === 2);
  for (const [expected, role] of fingerprints) {
    const resolve = createConnectionAuthorizationProvider(app, pinned[role].connectionLinkName, LOOKUP_MS);
    requireMatch(app.config === config && checkRuntime() > LOOKUP_MS);
    const current = destinationDigest(await resolve());
    requireMatch(app.config === config && checkRuntime() > 0 && current === expected);
  }
}

function createReaderJob(options) {
  return createSandboxJob(options, { mode: "verify_forms_readers", validate: validatePins, check: verifyReaders });
}

function createIdentityJob(options) {
  return createSandboxJob(options, { mode: "verify_reader_identities", validate: validateIdentityPins, check: verifyReaders });
}

module.exports = createHandler(createReaderJob);
module.exports.createReaderJob = createReaderJob;
module.exports.validatePins = validatePins;
// The separate builder entry point fixes this mode before any Job parameters
// are read. Neither package can fall back to the other evidence contract.
module.exports.identityOnly = createHandler(createIdentityJob);
module.exports.identityOnly.createReaderJob = createIdentityJob;
module.exports.identityOnly.validatePins = validateIdentityPins;
