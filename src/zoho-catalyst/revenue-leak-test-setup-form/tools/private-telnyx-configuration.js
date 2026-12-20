"use strict";

// Read-only checks for the private configuration insert. No writer, generic
// query, CRM transport or configuration supplied by the operator reaches here.
const { createHash, randomUUID } = require("node:crypto");
const { isDeepStrictEqual: same } = require("node:util");
const { withOperationTimeout } = require("../functions/revenue_leak_test_setup_form/lib/operation-timeout");
const { fingerprintSnapshot } = require("../functions/revenue_leak_test_setup_form/lib/snapshot");
const { configurationSnapshotFingerprint } =
  require("../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/approval-control");
const { ownershipQueries } = require("./private-telnyx-inactive");
const schema = require("../../revenue-desk-call-runtime/config/datastore-schema.json");

const TABLE = "RevenueDeskConfigurationVersions";
const ACTION = "telnyx-inactive-configuration-v1";
const SYSTEM = ["ROWID", "CREATEDTIME", "MODIFIEDTIME", "CREATORID"];
const columns = schema.tables.find(t => t.api_name === TABLE).columns;
const sha = value => createHash("sha256").update(value).digest("hex");
const rowId = value => typeof value === "string" && /^[1-9][0-9]{0,29}$/.test(value);
function check(ok) {
  if (!ok) throw new Error("Inactive configuration unavailable");
}

function configurationMessage({ scope, proposal, attempt, issuedAt, expiresAt }) {
  return Buffer.from(JSON.stringify([ACTION, scope, proposal, attempt, issuedAt, expiresAt]), "ascii");
}

function configurationStorage(binding, claim, original, access) {
  const { app, guard, config, pinned, ids, storage, readAccess, timeout } = binding;
  const { tableHash } = access;
  check(config.tables.CONFIGURATION_VERSION_TABLE === TABLE && config.tables.DEPLOYMENT_TABLE === "RevenueDeskDeployments" &&
    typeof tableHash === "string" && /^[a-f0-9]{64}$/.test(tableHash) &&
    storage.readerHash === original.storage.readerHash && storage.writerHash !== original.storage.writerHash &&
    storage.inventoryHash !== original.storage.inventoryHash && readAccess !== original.readAccess);
  const digest = value => fingerprintSnapshot(value, config.eventChainSecret);
  const scope = digest({ action: ACTION, table: TABLE, tableHash, storage, ids, projectHash: pinned.projectHash,
    organizationHash: pinned.organizationHash, sourceRevision: config.sourceRevision,
    claimRowId: claim.rowId, claimProposal: claim.proposal, claimStorage: original.storage,
    claimSignatureHash: claim.signatureHash });
  const queries = ownershipQueries(ids, true);
  const bounded = operation => withOperationTimeout(() => {
    guard(timeout);
    return operation();
  }, timeout);
  const select = sql => bounded(() => app.zcql().executeZCQLQuery(sql));

  async function verifyTable() {
    const actual = await binding.metadata(TABLE);
    check(access.tableHash === tableHash &&
      same(actual.map(c => c.column_name).sort(), [...SYSTEM, ...columns.map(c => c.api_name)].sort()));
    for (const field of actual) {
      check(rowId(field.table_id) && sha(field.table_id) === tableHash);
      if (SYSTEM.includes(field.column_name)) continue;
      const c = columns.find(item => item.api_name === field.column_name);
      check(!Object.hasOwn(field, "default_value") && field.is_mandatory === c.mandatory &&
        field.is_unique === c.unique && field.data_type === c.type.replace("_", " ") &&
        (c.api_name !== "CONFIGURATION_JSON" || (c.audit_consent === true && field.audit_consent === true)) &&
        (field.max_length === c.max_length || field.max_length === String(c.max_length)));
    }
  }

  // This table has no attempt column. Resolve exactly one independently
  // archived signature by scope, without supplying it or a candidate nonce.
  async function confirm(ticket, signature, mode) {
    const request = { challenge: randomUUID(), action: ACTION, scope, mode };
    const before = guard(timeout);
    const observed = await bounded(() => readAccess({ ...request }));
    const { observedAt, archivedVersionRowId } = observed;
    check(access.tableHash === tableHash && Number.isSafeInteger(observedAt) && observedAt >= before &&
      observedAt <= guard() && (archivedVersionRowId === null || (mode !== "insert" && rowId(archivedVersionRowId))) &&
      (mode !== "review" || rowId(archivedVersionRowId)) &&
      same(observed, { ...request, observedAt, storage, tableHash, archivedVersionRowId,
        attempt: ticket.attempt, signatureHash: sha(Buffer.from(signature, "hex")),
        claimRowId: claim.rowId, active: true, readerSelectOnly: true, writerInsertOnly: true,
        exclusiveWriter: true, singleAttempt: true, routeInactive: true,
        ...(["recover", "review"].includes(mode) ? { writerDisabled: true } : {}) }));
    return archivedVersionRowId;
  }

  async function inspect(stored) {
    const [versions, deployments] = await Promise.all([select(queries.configurations), select(queries.deployments),
      claim.readKinds(), verifyTable()]);
    guard();
    check(same(deployments, []));
    if (!stored) return check(same(versions, []));
    const id = versions[0]?.[TABLE]?.ROWID;
    check(rowId(id) && same(versions, [{ [TABLE]: { ROWID: id } }]));
    return id;
  }

  async function readback(ticket, signature, mode = "read", recheckStaging, finalReview) {
    const retained = await confirm(ticket, signature, mode);
    if (mode === "review") await recheckStaging();
    const id = await inspect(true);
    check(retained === null || retained === id);
    // ZCQL may omit nullable fields. Require the null predicate to match the
    // exact physical row and ask only for the 18 mandatory values.
    const required = columns.filter(c => c.mandatory).map(c => c.api_name);
    const sql = "SELECT ROWID, " + required.join(", ") +
      " FROM " + TABLE + " WHERE CONFIGURATION_VERSION_ID = '" + ids.configurationVersionId +
      "' AND ACTIVATED_AT IS NULL LIMIT 2";
    const rows = structuredClone(await select(sql));
    const { ROWID, ...values } = rows[0][TABLE];
    check(ROWID === id && same(rows, [{ [TABLE]: { ROWID, ...values } }]) && !Object.hasOwn(values, "ACTIVATED_AT"));
    const row = { ...values, ACTIVATED_AT: null };
    check(digest(row) === ticket.proposal &&
      same(Object.keys(row).sort(), columns.map(c => c.api_name).sort()) &&
      row.STATUS === "Inactive" && row.APPROVAL_STATUS === "Not Ready" &&
      row.DEPLOYMENT_STATUS === "Not Started" && row.GO_LIVE_APPROVAL_STATUS === "Not Ready" &&
      row.ENVIRONMENT === "development" && row.SOURCE_REVISION === config.sourceRevision &&
      row.CAPABILITY_PROFILE === "call_gap_monitor_v1" && row.BILLING_MODE === "none" &&
      row.NUMBER_OWNERSHIP === "unassigned" && row.DEPLOYMENT_ID === ids.deploymentId &&
      row.CONFIGURATION_VERSION === ids.configurationVersionId &&
      row.CONFIGURATION_VERSION_ID === ids.configurationVersionId && row.CREATED_AT === claim.createdAt);
    const candidate = JSON.parse(row.CONFIGURATION_JSON);
    check(candidate.approved === false && candidate.notificationRecipient.approved === false &&
      candidate.crmDealId === pinned.dealId && candidate.deploymentId === ids.deploymentId &&
      candidate.configurationVersion === ids.configurationVersionId && candidate.coverageMode === "AfterHoursOnly");
    const configurationFingerprint = configurationSnapshotFingerprint(row);
    check(await inspect(true) === id && await confirm(ticket, signature, mode) === retained);
    if (mode === "review") {
      await recheckStaging();
      if (finalReview) await finalReview();
    }
    // The same physical row could have changed or activated while the
    // ownership and grant checks ran. Reapply the predicate and compare it all.
    check(same(await select(sql), rows));
    guard();
    return Object.freeze({ status: "inactive_configuration_verified", claimRowId: claim.rowId,
      configurationRowId: id, configurationFingerprint, approved: false, active: false,
      providerVerified: false, deploymentAuthorized: false, manualTransitionPending: true });
  }
  return { table: TABLE, action: ACTION, scope, digest, confirm, readback, verifyTable,
    checkEmpty: () => inspect(false) };
}

module.exports = { configurationStorage, configurationMessage };
