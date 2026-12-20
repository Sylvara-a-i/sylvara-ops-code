"use strict";

const { isDeepStrictEqual } = require("node:util");
const { validatePins } = require("./sandbox-reader-job");
const { assistedForm1Digest } = require("./assisted-receipt");
const { createConnectionAuthorizationProvider } =
  require("../functions/revenue_leak_test_setup_form/lib/connection-boundary");
const { destinationDigest } = require("../functions/revenue_leak_test_setup_form/lib/destinations");
const { requestJson } = require("../functions/revenue_leak_test_setup_form/lib/http");
const { withOperationTimeout } = require("../functions/revenue_leak_test_setup_form/lib/operation-timeout");
const { CRM_API_BASE_URL, createForm2VoiceReaders } =
  require("../../revenue-desk-call-runtime/functions/revenue_desk_route_control/lib/crm-client");
const { TABLE, FIELDS, createConfigurationSourceReader } =
  require("../../revenue-desk-call-runtime/functions/revenue_desk_route_control/lib/configuration-source-reader");

function held() {
  throw new Error("Private assisted read unavailable");
}

// In SDK 3.4.0 the Connections API requests admin scope and ZCQL requests
// user scope. A strict user cannot switch to admin implicitly. Never use the
// connection host for table reads or hand it to downstream callers.
function bindAssistedScope(host) {
  const { app, connectionApp } = host;
  const { config, credential, zcql } = app;
  const { config: target, credential: managed, connections } = connectionApp;
  const scoped = (identity, role) => identity.strictScope === true &&
    identity.getCurrentUser() === role && identity.getCurrentUserType() === role;
  return () => host.app === app && host.connectionApp === connectionApp &&
    credential !== managed && app.credential === credential && connectionApp.credential === managed &&
    scoped(credential, "user") && scoped(managed, "admin") && app.config === config &&
    connectionApp.config === target && Object.isFrozen(target) && target.projectId === config.projectId &&
    target.environment === config.environment && app.zcql === zcql && typeof zcql === "function" &&
    connectionApp.connections === connections && typeof connections === "function";
}

// Only the private, authenticated host supplies this Job's reviewed physical
// grants, the signed scope and the runtime check for the same project and pool.
// A successful read never issues a form, signs a receipt or authorizes Voice.
function createPrivateAssistedReaders(host) {
  return bindReaders(host, false);
}

// Before independent review there is no receipt digest or conversion time
// to compare. Keep first observation separate from the signed-scope reader.
async function captureAssistedConversion(host, ...extra) {
  if (extra.length) held();
  return bindReaders(host, true);
}

function bindReaders(host, capture) {
  try {
    const { app, connectionApp, pinned, review, checkRuntime, fetchImpl, now = Date.now } = host;
    const config = capture ? structuredClone(host.config) : host.config;
    const target = app.config;
    const sameApp = bindAssistedScope(host);
    const project = target.projectId;
    const scope = structuredClone(pinned);
    const grants = structuredClone(review);
    const { platformTimeoutMs: timeout, form1DestinationSha256, form2WorkflowHmacMaterial } = config;
    const { leadId, dealId, contactId, accountId, journeyId, organizationHash } = scope;
    const { form1_reader: lead, form2_reader: deal } = grants;
    const hash = value => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
    if (!Object.isFrozen(target) || !["Development", "development"].includes(target.environment) ||
        !(typeof project === "string" || Number.isSafeInteger(project)) || !/^[1-9][0-9]{0,29}$/.test(String(project)) ||
        destinationDigest(String(project)) !== scope.projectHash || grants.expectedCatalystProjectIdSha256 !== scope.projectHash ||
        scope.environment !== "development" || grants.crmOrganizationHash !== organizationHash ||
        config.crmOrganizationSha256 !== organizationHash || scope.reader.organizationHash !== organizationHash ||
        !["principalHash", "connectionHash", "versionHash"].every(key => deal[key] === scope.reader[key]) ||
        ![scope.writer.connectionHash, scope.writer.principalHash, scope.reviewerPrincipalHash].every(hash) ||
        [lead, deal].some(grant => grant.connectionHash === scope.writer.connectionHash ||
          [scope.writer.principalHash, scope.reviewerPrincipalHash].includes(grant.principalHash)) ||
        ![accountId, contactId].every(id => typeof id === "string" && /^[1-9][0-9]{9,29}$/.test(id)) ||
        new Set([leadId, dealId, accountId, contactId]).size !== 4 ||
        typeof form2WorkflowHmacMaterial !== "string" || Buffer.byteLength(form2WorkflowHmacMaterial) < 32 ||
        Buffer.byteLength(form2WorkflowHmacMaterial) > 256 ||
        !hash(form1DestinationSha256) ||
        (capture ? Object.hasOwn(scope, "form1ReceiptDigest") || Object.hasOwn(scope, "convertedAt")
          : !hash(scope.form1ReceiptDigest)) ||
        typeof fetchImpl !== "function") held();

    // Freeze the capability after any denial. A late SDK result or a restored
    // clock cannot resume work that crossed the original review deadline.
    let closed = false;
    let last = 0;
    function current(reserve = 0) {
      if (closed || !sameApp()) held();
      const remaining = checkRuntime();
      const at = now();
      if (!Number.isSafeInteger(remaining) || remaining <= reserve || at < last || !sameApp() ||
          validatePins(grants, at) <= reserve) held();
      if (capture && (host.checkRuntime !== checkRuntime || host.fetchImpl !== fetchImpl ||
          (host.now ?? Date.now) !== now || !isDeepStrictEqual(host.config, config) ||
          !isDeepStrictEqual(host.pinned, scope) || !isDeepStrictEqual(host.review, grants))) held();
      last = at;
      return at;
    }
    current();
    async function guarded(operation, reserve = 0) {
      try {
        current(reserve);
        const result = await operation();
        current();
        return result;
      } catch {
        closed = true;
        held();
      }
    }
    function reader({ connectionLinkName }) {
      const resolve = createConnectionAuthorizationProvider(connectionApp, connectionLinkName, timeout);
      return { connectionLinkName, authorization: () => guarded(resolve, timeout) };
    }
    const pair = createForm2VoiceReaders(config, {
      leadId, dealId, journeyId, now, leadReader: reader(lead), dealReader: reader(deal),
      fetchImpl: (url, options) => guarded(async () => {
        if (!url.startsWith(CRM_API_BASE_URL + "/") || options.method !== "GET" || options.body !== undefined ||
            options.redirect !== "error" || options.signal.aborted) held();
        // Preserve the outer CRM deadline while applying the Forms byte limit.
        const { status, json } = await requestJson(url, options,
          { timeoutMs: timeout, maximumBytes: 131072, sideEffecting: false },
          (targetUrl, init) => fetchImpl(targetUrl, { ...init, signal: AbortSignal.any([options.signal, init.signal]) }));
        return { status, json: async () => json };
      }, timeout),
    });
    // createForm2VoiceReaders validated the Journey grammar. The source
    // reader supplies the statement for comparison only, never for dispatch.
    const select = `SELECT ${FIELDS.join(", ")} FROM ${TABLE} WHERE INTAKE_SUBMISSION_ID = '${journeyId}' LIMIT 2`;
    let receiptDigest = scope.form1ReceiptDigest;
    async function queryAssistedForm1(statement, ...extra) {
      return guarded(async () => {
        if (statement !== select || extra.length) held();
        const rows = await withOperationTimeout(() => {
          current(timeout);
          return app.zcql().executeZCQLQuery(select);
        }, timeout);
        if (!Array.isArray(rows) || rows.length !== 1) held();
        const source = Object.hasOwn(rows[0], TABLE) ? rows[0][TABLE] : rows[0];
        if (!FIELDS.every(name => Object.hasOwn(source, name))) held();
        const row = Object.fromEntries(FIELDS.map(name => [name, source[name]]));
        if (row.CRM_LEAD_ID !== leadId || row.INTAKE_SUBMISSION_ID !== journeyId ||
            row.CRM_ORGANIZATION_HASH !== organizationHash || row.FORM_IDENTITY_HASH !== form1DestinationSha256 ||
            row.SOURCE_ENVIRONMENT !== "development" || row.STATUS !== "consumed" || row.REVOKED_AT) held();
        const digest = assistedForm1Digest(row, form2WorkflowHmacMaterial);
        if (capture && receiptDigest === undefined) receiptDigest = digest;
        if (digest !== receiptDigest) held();
        return [{ [TABLE]: row }];
      }, timeout);
    }
    function readConversion(id) {
      return guarded(async () => {
        const actual = await pair.conversionReader.readConversion(id);
        if (actual.accountId !== accountId || actual.contactId !== contactId ||
            (!capture && actual.convertedAt !== scope.convertedAt)) held();
        return actual;
      }, timeout);
    }
    function getDeal(id) {
      return guarded(async () => {
        const row = await pair.crm.getDeal(id);
        if (row.Account_Name?.id !== accountId || row.Contact_Name?.id !== contactId) held();
        return row;
      }, timeout);
    }
    if (capture) return guarded(async () => {
      const source = createConfigurationSourceReader(
        { zcql: () => ({ executeZCQLQuery: queryAssistedForm1 }) }, config, { now });
      const original = await source.readAssistedLineage(journeyId);
      const before = current();
      const { convertedAt, observedAt } = await readConversion(leadId);
      if (Date.parse(original.consumedAt) > Date.parse(convertedAt) || Date.parse(convertedAt) > before ||
          Date.parse(observedAt) < before || Date.parse(observedAt) > current()) held();

      // This limited projection establishes the original inactive Deal only.
      // Issue still requires the complete, separately approved CRM preimage.
      const deal = await getDeal(dealId);
      if (deal.Pipeline !== "Revenue Desk Sales" || deal.Stage !== "Setup and Authorization" ||
          deal.Entry_Offer !== "Free 7-Day Missed-Call" || deal.Approved_Test_Route !== "After-Hours" ||
          deal.Setup_Access_Status !== "Not Issued" || deal.Test_Status !== "Not Started" ||
          deal.Go_Live_Approval_Status !== "Not Ready" || Date.parse(deal.Modified_Time) < Date.parse(convertedAt) ||
          Date.parse(deal.Modified_Time) > current() ||
          [deal.Authorized_Representative_Confirmed, deal.Test_Scope_Accepted]
            .some(value => value !== null && value !== false) ||
          [deal.Setup_Access_Verified_At, deal.Setup_Form_Submission_ID, deal.Setup_Form_Submitted_At,
            deal.Authority_Confirmed_At, deal.Test_Scope_Accepted_At, deal.Setup_Form_Version,
            deal.Deployment_Record_ID, deal.Configuration_Version, deal.Go_Live_Approved_At,
            deal.Approved_Deployment_Record_ID, deal.Approved_Configuration_Version,
            deal.Test_Start_At, deal.Test_End_At, deal.Test_End_Reason, deal.Rollback_Completed_At]
            .some(value => value !== null && value !== "")) held();
      await source.readAssistedLineage(journeyId);
      return Object.freeze({ form1ReceiptDigest: receiptDigest, convertedAt });
    }, timeout);
    return Object.freeze({ queryAssistedForm1, conversionReader: Object.freeze({ readConversion }),
      crm: Object.freeze({ getDeal }) });
  } catch {
    held();
  }
}

module.exports = { createPrivateAssistedReaders, captureAssistedConversion, bindAssistedScope };
