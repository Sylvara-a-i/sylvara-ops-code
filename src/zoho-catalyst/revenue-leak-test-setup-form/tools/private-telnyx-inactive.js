"use strict";

const { isDeepStrictEqual: same } = require("node:util");
const { fingerprintSnapshot } = require("../functions/revenue_leak_test_setup_form/lib/snapshot");
const { withOperationTimeout } = require("../functions/revenue_leak_test_setup_form/lib/operation-timeout");
const { configurationClaimKey, configurationDeploymentId } =
  require("../../revenue-desk-call-runtime/functions/revenue_desk_route_control/lib/configuration-staging-service");
const { validateCommand, RECEIPT_KIND } =
  require("../../revenue-desk-call-runtime/functions/revenue_desk_route_control/lib/journey-core-service");
const { isTelnyxDeployment } =
  require("../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/test-number-assignment");
const { keyedDigest } = require("../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/security");
const { CONTRACT, CAPABILITY_PROFILES } =
  require("../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/contracts");
const { configurationSnapshotFingerprint } =
  require("../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/approval-control");
const { validateConfigurationVersionRow } =
  require("../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/configuration-version");
const schema = require("../../revenue-desk-call-runtime/config/datastore-schema.json");
const { prepareSingleUseInactive } = require("./private-voice-evidence");
const { createPrivateAssistedReaders, bindAssistedScope } = require("./private-assisted-readers");
const { validatePins } = require("./sandbox-reader-job");

const KIND = "telnyx-after-hours-inactive-v1";
const TABLES = Object.freeze({ DEPLOYMENT_TABLE: "RevenueDeskDeployments",
  CONFIGURATION_VERSION_TABLE: "RevenueDeskConfigurationVersions", EVENT_RECEIPT_TABLE: "RevenueDeskEventReceipts" });
const REVIEW = ["clientId", "notificationRecipientId", "countryCode", "notificationHandoff", "timeZone", "dstPolicy",
  "hoursSourceText", "weeklyHours", "hoursExceptions", "serviceAreaSourceText", "urgentHandlingSourceText",
  "serviceArea", "unsupportedServices", "urgentConditions", "callbackExpectation", "rollbackInstructions",
  "rollbackInstructionsVersion"];

function held() {
  throw new Error("Inactive Telnyx handoff unavailable");
}

// Share the original claim and physical deployment key across providers.
// Switching provider, release, or interpretation cannot allocate a second
// Journey. Only the visible deployment ID uses the reserved Telnyx namespace.
function identity(config, command) {
  const { dealId, journeyId, configurationVersionId, evidenceRevision } = validateCommand("approve", command);
  const legacy = configurationDeploymentId(dealId, journeyId);
  if (!/^cfgdeploy_[a-f0-9]{64}$/.test(legacy)) held();
  const deploymentId = "telnyx_dev_v1_" + legacy.slice("cfgdeploy_".length);
  const deploymentKey = "cfgdeployment_" + keyedDigest(config.eventChainSecret,
    "revenue-desk-configuration-deployment-v1", [config.environment, dealId, journeyId]);
  const claimKey = configurationClaimKey(config, command);
  if (!isTelnyxDeployment(deploymentId) || typeof configurationVersionId !== "string" ||
      Object.hasOwn(command, "deploymentId")) held();
  return { legacy, deploymentId, deploymentKey, claimKey, configurationVersionId, evidenceRevision };
}

// Keep both provider namespaces and the physical ownership keys in every
// read, including reconciliation after the first version is stored.
function ownershipQueries(ids, readback = false) {
  const { legacy, deploymentId, deploymentKey, claimKey, configurationVersionId: version } = ids;
  const byDeployment = "DEPLOYMENT_ID = '" + deploymentId + "' OR DEPLOYMENT_ID = '" + legacy + "'";
  const byVersion = "CONFIGURATION_VERSION_ID = '" + version + "'";
  return {
    events: "SELECT ROWID FROM RevenueDeskEventReceipts WHERE " + byVersion + " OR EVENT_KEY = '" + claimKey +
      "' OR " + byDeployment + " LIMIT 1",
    configurations: "SELECT ROWID FROM RevenueDeskConfigurationVersions WHERE " + byVersion + " OR " + byDeployment +
      (readback ? " LIMIT 2" : " LIMIT 1"),
    deployments: "SELECT ROWID FROM RevenueDeskDeployments WHERE DEPLOYMENT_KEY = '" + deploymentKey + "' OR " +
      byDeployment + " OR ACTIVE_CONFIGURATION_VERSION_ID = '" + version +
      "' OR APPROVED_CONFIGURATION_VERSION_ID = '" + version + "' LIMIT 1",
  };
}

// Both reads surround the native conversion. Existing evidence validation
// requires an empty Journey history. Broaden that veto to all matching events,
// either provider's pending claim, and partial configuration/deployment rows.
// A post-claim review permits only the original signed receipt, verified
// independently under the same version and both deployment namespaces.
function ownershipReader(app, config, ids, guard, claim, stored) {
  const { configurationVersionId: version } = ids;
  const { events, configurations, deployments } = ownershipQueries(ids, Boolean(stored));
  const expected = stored ? [{ [TABLES.CONFIGURATION_VERSION_TABLE]: { ROWID: stored.configurationRowId } }] : [];
  const timeout = config.platformTimeoutMs;
  return Object.freeze({
    async queryBounded(...args) {
      if (!same(args, [TABLES.EVENT_RECEIPT_TABLE, "CONFIGURATION_VERSION_ID", version,
        "RECEIVED_AT", 100, { RECEIPT_KIND }])) held();
      const inspect = (sql, allowed = []) => withOperationTimeout(async () => {
        guard(timeout);
        const rows = await app.zcql().executeZCQLQuery(sql);
        guard();
        if (!same(rows, allowed)) held();
        return rows;
      }, timeout);
      guard(timeout);
      const [kinds] = await Promise.all([claim ? claim.readKinds() : inspect(events),
        inspect(configurations, expected), inspect(deployments)]);
      guard();
      // The caller asks only for Journey control history. A verified
      // inactive claim has its own kind and is never a prior approval.
      return kinds.filter(kind => kind === RECEIPT_KIND);
    },
  });
}

// Private read-only composition. The proposal stays in this host. Its digest
// identifies the exact material for separate review, never permission to use it.
function createTelnyxInactiveReader(options, host) {
  return createReader(options, host);
}

function createReader(options, host, claim, archived) {
  try {
    const { app, connectionApp, checkRuntime, fetchImpl } = host;
    const { config, command, pinned } = structuredClone({ config: options.config,
      command: options.command, pinned: options.pinned });
    const { grants, review } = structuredClone({ grants: host.grants, review: host.review });
    const now = options.now ?? Date.now;
    const sameApp = bindAssistedScope(host);
    const fields = Object.hasOwn(review, "serviceAreaResolution") ? [...REVIEW, "serviceAreaResolution"] : REVIEW;
    if (!same(Object.keys(review).sort(), [...fields].sort()) || config.environment !== "development" ||
        !Object.entries(TABLES).every(([key, name]) => config.tables[key] === name) ||
        typeof config.sourceRevision !== "string" || !/^[0-9a-f]{40}$/.test(config.sourceRevision) ||
        typeof checkRuntime !== "function" || typeof now !== "function") held();
    const ids = identity(config, command);
    if (ids.evidenceRevision !== pinned.sourceRevision || command.journeyId !== pinned.journeyId ||
        command.dealId !== pinned.dealId) held();

    let closed = false, busy = false, prior;
    let last = 0;
    function guard(reserve = 0) {
      const at = now();
      const remaining = checkRuntime();
      if (closed || !Number.isSafeInteger(at) || at < last || !sameApp() ||
          host.checkRuntime !== checkRuntime || host.fetchImpl !== fetchImpl ||
          !Number.isSafeInteger(remaining) ||
          remaining <= reserve || validatePins(grants, at) <= reserve ||
          !same(host.review, review) || !same(host.grants, grants) ||
          !same(options.pinned, pinned) || !same(options.config, config) || !same(options.command, command)) held();
      last = at;
      return remaining;
    }
    const readers = createPrivateAssistedReaders({ app, connectionApp, review: grants, config, pinned,
      checkRuntime: guard, fetchImpl, now });
    const staging = { ...options, config, command, pinned, now, ...readers };
    return Object.freeze({
      async read(...args) {
        if (busy || closed || args.length > 1 ||
            (args.length && !(typeof args[0] === "string" && /^[a-f0-9]{64}$/.test(args[0])))) held();
        busy = true;
        try {
          guard();
          const stored = archived && await archived.read();
          if (archived) guard();
          const prepare = owner => prepareSingleUseInactive({
            ...staging, store: ownershipReader(app, config, ids, guard, owner, stored),
          }, { ...review, deploymentId: ids.deploymentId });
          const prepared = await prepare(claim);
          guard();
          const { candidate, evidenceFingerprint, reviewContext } = prepared;
          const profile = CAPABILITY_PROFILES.get(CONTRACT.capability_profile);
          if (prepared.status !== "prepared_local_only" || prepared.unresolved.length ||
              prepared.deploymentAuthorized !== false || prepared.providerVerified !== false ||
              !/^[0-9a-f]{64}$/.test(evidenceFingerprint) || candidate.approved !== false ||
              candidate.notificationRecipient.approved !== false || !candidate.notificationHandoff?.monitored ||
              candidate.deploymentId !== ids.deploymentId || candidate.crmDealId !== command.dealId ||
              candidate.configurationVersion !== ids.configurationVersionId ||
              candidate.coverageMode !== "AfterHoursOnly" || candidate.approvedTestRoute !== "After Hours Only" ||
              profile.id !== "call_gap_monitor_v1" || profile.billing_mode !== "none" ||
              CONTRACT.test_duration_days !== 7 || CONTRACT.handled_call_limit !== 25) held();

          const stage = { kind: KIND, environment: "development", projectHash: pinned.projectHash,
            organizationHash: pinned.organizationHash, sourceRevision: config.sourceRevision,
            form2SourceRevision: pinned.sourceRevision, form1ReceiptDigest: pinned.form1ReceiptDigest,
            evidenceFingerprint, journeyId: command.journeyId, dealId: command.dealId,
            clientId: candidate.clientId, deploymentId: ids.deploymentId, deploymentKey: ids.deploymentKey,
            claimKey: ids.claimKey, configurationVersionId: ids.configurationVersionId,
            configurationJson: JSON.stringify(candidate), reviewContextJson: JSON.stringify(reviewContext),
            engagementType: profile.engagement_type, capabilityProfile: profile.id, planTier: profile.plan_tier,
            limitPolicy: profile.limit_policy, billingMode: profile.billing_mode,
            durationHours: CONTRACT.test_duration_days * 24, callLimit: CONTRACT.handled_call_limit,
            coverageMode: candidate.coverageMode, approved: false, active: false, providerVerified: false,
            deploymentAuthorized: false, manualTransitionPending: true };
          const fingerprint = fingerprintSnapshot({ stage, review }, config.eventChainSecret);
          if ((prior && prior !== fingerprint) || (args.length && args[0] !== fingerprint)) held();
          if (archived) {
            const row = inactiveRow(stage, claim.createdAt);
            if (stored.claimRowId !== claim.rowId ||
                configurationSnapshotFingerprint(row) !== stored.configurationFingerprint) held();
            await archived.confirm(row, stored, async owner => {
              guard();
              if (!same(prepared, await prepare(owner))) held();
            });
            guard();
            return Object.freeze({ ...stored, status: "inactive_configuration_revalidated" });
          }
          prior = fingerprint;
          return Object.freeze({ ...stage, fingerprint });
        } catch {
          closed = true;
          held();
        } finally {
          busy = false;
        }
      },
    });
  } catch {
    held();
  }
}

// This projects an unassigned version only. The signed proposal creation
// time stays stable across fresh reviews. No provider write time is inferred.
function inactiveRow(stage, createdAt) {
  const row = Object.freeze({
    CONFIGURATION_VERSION_ID: stage.configurationVersionId, DEPLOYMENT_ID: stage.deploymentId,
    CONFIGURATION_VERSION: stage.configurationVersionId, CONFIGURATION_JSON: stage.configurationJson,
    ENGAGEMENT_TYPE: stage.engagementType, CAPABILITY_PROFILE: stage.capabilityProfile, PLAN_TIER: stage.planTier,
    DEPLOYMENT_STATUS: "Not Started", GO_LIVE_APPROVAL_STATUS: "Not Ready",
    LIMIT_POLICY: stage.limitPolicy, BILLING_MODE: stage.billingMode, NUMBER_OWNERSHIP: "unassigned",
    ENVIRONMENT: stage.environment, STATUS: "Inactive", APPROVAL_STATUS: "Not Ready",
    SOURCE_REVISION: stage.sourceRevision, SOURCE_ENVIRONMENT: stage.environment,
    CREATED_AT: createdAt, ACTIVATED_AT: null,
  });
  const table = schema.tables.find(t => t.api_name === TABLES.CONFIGURATION_VERSION_TABLE);
  if (!same(table.required_unique_columns, ["CONFIGURATION_VERSION_ID"]) ||
      !same(table.required_pii_ephi_columns, ["CONFIGURATION_JSON"]) ||
      !same(Object.keys(row).sort(), table.columns.map(c => c.api_name).sort())) held();
  for (const { api_name: name, type, max_length: max, mandatory, unique } of table.columns) {
    if (mandatory !== (name !== "ACTIVATED_AT") || unique !== (name === "CONFIGURATION_VERSION_ID") ||
        type !== (name === "CONFIGURATION_JSON" ? "encrypted_text" : "varchar") ||
        !Number.isSafeInteger(max) || (mandatory && (typeof row[name] !== "string" || !row[name] ||
          Buffer.byteLength(row[name], "utf8") > max))) held();
  }
  validateConfigurationVersionRow(row, { expectedEnvironment: "development", expectedSourceRevision: stage.sourceRevision,
    expectedDeploymentId: stage.deploymentId });
  return row;
}

async function readClaimedTelnyxConfiguration(options, host, access, archive, ...extra) {
  try {
    if (extra.length) held();
    // Resolve after module initialization. The original claim opener uses
    // the ordinary empty-history reader and cannot supply a claim override.
    const { createClaimReview } = require("./private-telnyx-claim");
    const claim = createClaimReview(options, host, access, archive);
    const stage = await createReader(options, host, claim).read(claim.proposal);
    const configurationRow = inactiveRow(stage, claim.createdAt);
    return Object.freeze({ status: "inactive_configuration_projected", claimRowId: claim.rowId,
      proposal: claim.proposal, configurationRow, configurationFingerprint: configurationSnapshotFingerprint(configurationRow),
      approved: false, active: false, providerVerified: false, deploymentAuthorized: false, manualTransitionPending: true });
  } catch { held(); }
}

// Only this separate entry can admit one installed version. Neither the
// caller nor the signed configuration supplies its physical row ID.
async function reviewStoredTelnyxConfiguration(options, host, original, archive, access, ticket, signature, ...extra) {
  try {
    if (extra.length) held();
    const { createStoredReview } = require("./private-telnyx-claim");
    const current = createStoredReview(options, host, original, archive, access, ticket, signature);
    return await createReader(current.options, host, current.claim, current).read(current.claim.proposal);
  } catch { held(); }
}

module.exports = { createTelnyxInactiveReader, telnyxClaimIdentity: identity, readClaimedTelnyxConfiguration,
  reviewStoredTelnyxConfiguration, ownershipQueries };
