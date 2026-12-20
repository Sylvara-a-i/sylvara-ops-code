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
const { prepareSingleUseInactive } = require("./private-voice-evidence");
const { createPrivateAssistedReaders } = require("./private-assisted-readers");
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

// Both reads surround the native conversion. Existing evidence validation
// requires an empty Journey history. Broaden that veto to all matching events,
// either provider's pending claim, and partial configuration/deployment rows.
// No caller-controlled SQL, dynamic table, payload read or write capability.
function ownershipReader(app, config, ids, guard) {
  const { legacy, deploymentId, deploymentKey, claimKey, configurationVersionId: version } = ids;
  const byDeployment = "DEPLOYMENT_ID = '" + deploymentId + "' OR DEPLOYMENT_ID = '" + legacy + "'";
  const byVersion = "CONFIGURATION_VERSION_ID = '" + version + "'";
  const statements = [
    "SELECT ROWID FROM RevenueDeskEventReceipts WHERE " + byVersion + " OR EVENT_KEY = '" + claimKey +
      "' OR " + byDeployment + " LIMIT 1",
    "SELECT ROWID FROM RevenueDeskConfigurationVersions WHERE " + byVersion + " OR " + byDeployment + " LIMIT 1",
    "SELECT ROWID FROM RevenueDeskDeployments WHERE DEPLOYMENT_KEY = '" + deploymentKey + "' OR " + byDeployment +
      " OR ACTIVE_CONFIGURATION_VERSION_ID = '" + version + "' OR APPROVED_CONFIGURATION_VERSION_ID = '" + version +
      "' LIMIT 1",
  ];
  const timeout = config.platformTimeoutMs;
  return Object.freeze({
    async queryBounded(...args) {
      if (!same(args, [TABLES.EVENT_RECEIPT_TABLE, "CONFIGURATION_VERSION_ID", version,
        "RECEIVED_AT", 100, { RECEIPT_KIND }])) held();
      const observations = await Promise.all(statements.map(sql => withOperationTimeout(async () => {
        guard(timeout);
        const rows = await app.zcql().executeZCQLQuery(sql);
        guard();
        if (!same(rows, [])) held();
        return rows;
      }, timeout)));
      return observations[0];
    },
  });
}

// Private read-only composition. The proposal stays in this host. Its digest
// identifies the exact material for separate review, never permission to use it.
function createTelnyxInactiveReader(options, host) {
  try {
    const { app, checkRuntime, fetchImpl } = host;
    const { config, command, pinned } = structuredClone({ config: options.config,
      command: options.command, pinned: options.pinned });
    const { grants, review } = structuredClone({ grants: host.grants, review: host.review });
    const now = options.now ?? Date.now;
    const { config: target, connections, zcql } = app;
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
      if (closed || !Number.isSafeInteger(at) || at < last || host.app !== app || app.config !== target ||
          host.checkRuntime !== checkRuntime || host.fetchImpl !== fetchImpl ||
          app.connections !== connections || app.zcql !== zcql || !Number.isSafeInteger(remaining) ||
          remaining <= reserve || validatePins(grants, at) <= reserve ||
          !same(host.review, review) || !same(host.grants, grants) ||
          !same(options.pinned, pinned) || !same(options.config, config) || !same(options.command, command)) held();
      last = at;
      return remaining;
    }
    const readers = createPrivateAssistedReaders({ app, review: grants, config, pinned, checkRuntime: guard, fetchImpl, now });
    const staging = { ...options, config, command, pinned, now, ...readers,
      store: ownershipReader(app, config, ids, guard) };
    return Object.freeze({
      async read(...args) {
        if (busy || closed || args.length > 1 ||
            (args.length && !(typeof args[0] === "string" && /^[a-f0-9]{64}$/.test(args[0])))) held();
        busy = true;
        try {
          guard();
          const prepared = await prepareSingleUseInactive(staging, { ...review, deploymentId: ids.deploymentId });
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

module.exports = { createTelnyxInactiveReader };
