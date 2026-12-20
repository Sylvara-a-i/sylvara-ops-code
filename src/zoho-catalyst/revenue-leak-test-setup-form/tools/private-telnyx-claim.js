"use strict";

const { createHash, randomUUID, verify } = require("node:crypto");
const { Readable } = require("node:stream");
const { isDeepStrictEqual: same } = require("node:util");
const { withOperationTimeout } = require("../functions/revenue_leak_test_setup_form/lib/operation-timeout");
const { fingerprintSnapshot } = require("../functions/revenue_leak_test_setup_form/lib/snapshot");
const { createTelnyxInactiveReader, telnyxClaimIdentity } = require("./private-telnyx-inactive");
const { bindAssistedScope } = require("./private-assisted-readers");

const TABLE = "RevenueDeskEventReceipts";
const ACTION = "telnyx-inactive-claim-v1";
const held = () => new Error("Inactive claim held. Reconcile the original receipt without another insert.");
const hash = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const sha = value => createHash("sha256").update(value).digest("hex");
function check(ok) {
  if (!ok) throw held();
}

// The owner signs this separate action only. A signature over Form 2, a
// configuration review or a later activation must never spend the claim.
function claimMessage({ scope, proposal, attempt, issuedAt, expiresAt }) {
  return Buffer.from(JSON.stringify([ACTION, scope, proposal, attempt, issuedAt, expiresAt]), "ascii");
}

// The private host pins the owner key and the independently reviewed grant
// inventory. The app that reads the proposal also verifies the physical row.
// A historical review never accepts the inserter or resolves writer access.
function bind(options, host, access, writer) {
  const { now = Date.now } = options;
  const { app, checkRuntime } = host;
  const { ownerKey, readAccess } = access;
  const { grants, review } = writer ? structuredClone({ grants: host.grants, review: host.review }) : {};
  const { config, pinned, command, storage } = structuredClone({
    config: options.config, pinned: options.pinned, command: options.command, storage: access.storage,
  });
  const { readerHash, writerHash, inventoryHash, keyHash } = storage;
  const { eventChainSecret, sourceRevision, platformTimeoutMs: timeout } = config;
  const ids = telnyxClaimIdentity(config, command);
  check(config.environment === "development" && pinned.environment === "development" &&
    config.tables.EVENT_RECEIPT_TABLE === TABLE && config.crmOrganizationSha256 === pinned.organizationHash &&
    command.dealId === pinned.dealId && command.journeyId === pinned.journeyId &&
    ids.evidenceRevision === pinned.sourceRevision && /^[a-f0-9]{40}$/.test(sourceRevision) &&
    Number.isSafeInteger(timeout) && timeout >= 1 && timeout <= 5000 &&
    ownerKey.type === "public" && ownerKey.asymmetricKeyType === "ed25519" &&
    keyHash === sha(ownerKey.export({ type: "spki", format: "der" })) && keyHash !== pinned.verifierKeyHash &&
    [readerHash, writerHash, inventoryHash, pinned.projectHash].every(hash) &&
    same(storage, { readerHash, writerHash, inventoryHash, keyHash }) &&
    ![readerHash, pinned.reader.principalHash, pinned.writer.principalHash, pinned.auditorPrincipalHash,
      pinned.reviewerPrincipalHash].includes(writerHash) && readerHash !== pinned.writer.principalHash &&
    typeof readAccess === "function" && typeof checkRuntime === "function");
  const scope = fingerprintSnapshot({ action: ACTION, table: TABLE, storage, ids, pinned, sourceRevision },
    eventChainSecret);
  const project = app.config;
  check(Object.isFrozen(project) && ["Development", "development"].includes(project.environment) &&
    /^[1-9][0-9]{0,29}$/.test(project.projectId) && sha(String(project.projectId)) === pinned.projectHash);
  function principal(sdk) {
    const { config: target, credential, datastore, zcql } = sdk;
    check(Object.isFrozen(target) && target.projectId === project.projectId &&
      target.environment === project.environment && typeof datastore === "function");
    return () => check(sdk.config === target && sdk.credential === credential &&
      sdk.datastore === datastore && sdk.zcql === zcql && credential.strictScope === true &&
      credential.getCurrentUser() === "user" && credential.getCurrentUserType() === "user");
  }
  const audit = principal(app);
  const insert = writer && principal(writer);
  const paired = writer && bindAssistedScope(host);
  let last = 0;
  function guard(reserve = 0) {
    const at = now(), remaining = checkRuntime();
    audit();
    if (insert) {
      insert();
      check(paired() && writer.credential !== app.credential);
    }
    check(Number.isSafeInteger(at) && at >= last && Number.isSafeInteger(remaining) && remaining > reserve &&
      host.app === app && host.checkRuntime === checkRuntime && access.readAccess === readAccess &&
      (!writer || (same(host.grants, grants) && same(host.review, review))) &&
      access.ownerKey === ownerKey && same(access.storage, storage) && same(options.config, config) &&
      same(options.command, command) && same(options.pinned, pinned));
    last = at;
    return at;
  }
  async function confirm(ticket, mode, archivedRowId) {
    const challenge = randomUUID();
    const before = guard(timeout);
    const request = { challenge, mode, action: ACTION, scope, attempt: ticket.attempt };
    const result = await withOperationTimeout(() => readAccess({ ...request }), timeout);
    const { observedAt } = result;
    // The independent reviewer retrieves the original physical ID from the
    // retained decision. Do not supply a value it can merely echo back.
    const archive = mode === "review" ? { archivedRowId, writerDisabled: true } : {};
    check(Number.isSafeInteger(observedAt) && before <= observedAt && observedAt <= guard() &&
      same(result, { ...request, observedAt, storage, active: true, readerSelectOnly: true,
        writerInsertOnly: true, uniqueEventKey: true, singleAttempt: true, routeInactive: true, ...archive }));
  }
  function receipt(ticket, signature) {
    const { proposal, attempt, issuedAt, expiresAt } = ticket;
    check(same(ticket, { action: ACTION, scope, proposal, attempt, issuedAt, expiresAt }) && hash(proposal) &&
      typeof attempt === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(attempt) &&
      [issuedAt, expiresAt].every(Number.isSafeInteger) && issuedAt <= guard() &&
      issuedAt < expiresAt && expiresAt - issuedAt <= 300_000 &&
      typeof signature === "string" && /^[a-f0-9]{128}$/.test(signature) &&
      verify(null, claimMessage(ticket), ownerKey, Buffer.from(signature, "hex")));
    // Omit the signature, CRM context and all candidate details. A signature
    // digest identifies this attempt even if the response never arrives.
    return { EVENT_KEY: ids.claimKey, RECEIPT_KIND: "telnyx_inactive_claim", EVENT_TYPE: "claim_inactive",
      EVENT_DATA_JSON: JSON.stringify({ proposal, attempt }),
      PAYLOAD_FINGERPRINT: sha(Buffer.from(signature, "hex")),
      DEPLOYMENT_ID: ids.deploymentId, CONFIGURATION_VERSION_ID: ids.configurationVersionId,
      STATUS: "Claimed", RECEIPT_VERSION: 0, ATTEMPT_COUNT: 1, RECEIVED_AT: new Date(issuedAt).toISOString(),
      SOURCE_REVISION: sourceRevision, SOURCE_ENVIRONMENT: "development" };
  }
  async function readback(ticket, row, archivedRowId) {
    const mode = archivedRowId ? "review" : "read";
    await confirm(ticket, mode, archivedRowId);
    const select = sql => withOperationTimeout(() => {
      guard(timeout);
      return app.zcql().executeZCQLQuery(sql);
    }, timeout);
    const byKey = " FROM " + TABLE + " WHERE EVENT_KEY = '" + ids.claimKey + "'";
    if (archivedRowId) {
      // Only inspect identifiers across both provider namespaces. Never
      // pull a competing event payload into the private reviewer.
      const owners = await select("SELECT ROWID" + byKey +
        " OR CONFIGURATION_VERSION_ID = '" + ids.configurationVersionId + "' OR DEPLOYMENT_ID = '" +
        ids.deploymentId + "' OR DEPLOYMENT_ID = '" + ids.legacy + "' LIMIT 2");
      check(same(owners, [{ [TABLE]: { ROWID: archivedRowId } }]));
    }
    const rows = await select("SELECT ROWID, " + Object.keys(row).join(", ") + byKey + " LIMIT 2");
    // SDK 3.4.0 wraps rows by table. Only BigInt columns have two wire forms.
    const actual = structuredClone(rows);
    const copy = actual[0][TABLE];
    const { ROWID } = copy;
    check(typeof ROWID === "string" && /^[1-9][0-9]{0,29}$/.test(ROWID));
    for (const k of ["RECEIPT_VERSION", "ATTEMPT_COUNT"]) {
      if (copy[k] === String(row[k])) copy[k] = row[k];
    }
    check((!archivedRowId || archivedRowId === ROWID) && same(actual, [{ [TABLE]: { ROWID, ...row } }]));
    await confirm(ticket, mode, archivedRowId);
    if (archivedRowId) return actual.map(record => record[TABLE].RECEIPT_KIND);
    return Object.freeze({ status: "inactive_claim_verified", rowId: ROWID, proposal: ticket.proposal,
      approved: false, active: false, deploymentAuthorized: false });
  }
  guard();
  return { scope, guard, confirm, receipt, readback, timeout };
}

async function verifyKey(app, row, guard, timeout) {
  const table = app.datastore().table(TABLE);
  check(table.identifier === TABLE);
  const columns = await withOperationTimeout(() => {
    guard(timeout);
    return table.getAllColumns();
  }, timeout);
  const names = columns.map(c => c.column_name);
  const key = columns.find(c => c.column_name === "EVENT_KEY");
  check(table.identifier === TABLE && key.is_unique === true && key.is_mandatory === true &&
    new Set(names).size === columns.length && Object.keys(row).every(k => names.includes(k)));
}

// One worker owns a random challenge. Nothing can reopen it after an
// exception, timeout or process restart. A competing worker cannot claim
// another provider's original Journey or recognize its receipt as its own.
async function openTelnyxClaim(options, host, access, writer, proposal) {
  try {
    check(writer && hash(proposal));
    const { scope, guard, confirm, receipt, readback, timeout } = bind(options, host, access, writer);
    // Bind the post-login check to the same revocable staging ticket that
    // survived the signed setup and CRM reads. Never accept a replacement.
    const { readStagingAuthority } = options;
    let staging;
    async function readTicket(challenge) {
      check(options.readStagingAuthority === readStagingAuthority);
      const before = guard(timeout);
      const result = structuredClone(await readStagingAuthority(challenge));
      const { challenge: echo, observedAt, ...state } = result;
      check(echo === challenge && Number.isSafeInteger(observedAt) && observedAt >= before &&
        observedAt <= guard() && (!staging || same(staging, state)));
      staging = state;
      return result;
    }
    const reader = createTelnyxInactiveReader({ ...options, readStagingAuthority: readTicket }, host);
    await reader.read(proposal);
    const issuedAt = guard();
    const expiresAt = Math.min(issuedAt + 300_000, Date.parse(host.grants.expiresAt), staging.expiresAt);
    check(issuedAt + timeout < expiresAt);
    const ticket = Object.freeze({ action: ACTION, scope, proposal, attempt: randomUUID(), issuedAt, expiresAt });
    let spent = false;
    async function claim(signature, ...extra) {
      try {
        check(!spent);
        spent = true;
        check(!extra.length && guard(timeout) + timeout < expiresAt);
        const row = receipt(ticket, signature);
        await confirm(ticket, "insert");
        await verifyKey(host.app, row, guard, timeout);
        const table = writer.datastore().table(TABLE);
        const { requester } = table;
        const send = requester.send;
        const current = () => check(guard(timeout) + timeout < expiresAt && table.identifier === TABLE &&
          table.requester === requester && requester.app === writer && typeof send === "function" &&
          requester.send === send);
        current();
        await reader.read(proposal);
        current();
        // SDK 3.4.0 retries JSON inserts after a socket error. A raw stream
        // disables that retry. Check the deadline again after SDK auth, at
        // the moment the request body is first pulled.
        const bytes = Buffer.from(JSON.stringify([row]));
        let open = true;
        const data = Readable.from((async function* () {
          check(open);
          current();
          await confirm(ticket, "insert");
          check(open);
          await withOperationTimeout(() => readTicket(randomUUID()), timeout);
          check(open);
          current();
          yield bytes;
        })());
        try {
          await withOperationTimeout(() => {
            current();
            return requester.send({ method: "POST", path: "/table/" + TABLE + "/row", catalyst: true,
              user: "user", type: "raw", data,
              headers: { "Content-Type": "application/json", "Content-Length": String(bytes.length) } });
          }, timeout, { ambiguous: true });
        } catch {
          // Even a duplicate response is not independent evidence. Only the
          // exact digest on the original row can settle this specific attempt.
        } finally {
          // SDK 3.4.0 ends its request on body error or EOF. A silent
          // destroy before a delayed login finishes leaves that pipe open.
          // Allow a late pull to hit the guard and close with zero bytes.
          open = false;
        }
        return await readback(ticket, row);
      } catch { throw held(); }
    }
    return Object.freeze({ ticket, claim });
  } catch { throw held(); }
}

// A fresh read grant may check a historical signature after its insertion
// window closed. It cannot continue preparation or reissue a lost write.
async function reconcileTelnyxClaim(options, host, access, ticket, signature) {
  try {
    const { receipt, readback } = bind(options, host, access);
    const original = structuredClone(ticket);
    return await readback(original, receipt(original, signature));
  } catch { throw held(); }
}

// A new review can inspect a historical signature, but only with its first
// independently retained row identity. Bind once across both evidence reads.
function createClaimReview(options, host, access, archive) {
  const { ticket, signature, rowId } = structuredClone(archive);
  check(same(archive, { ticket, signature, rowId }) && typeof rowId === "string" && /^[1-9][0-9]{0,29}$/.test(rowId));
  const { receipt, readback } = bind(options, host, access);
  const row = receipt(ticket, signature);
  return Object.freeze({ rowId, proposal: ticket.proposal, createdAt: row.RECEIVED_AT,
    readKinds: () => readback(ticket, row, rowId) });
}

module.exports = { claimMessage, openTelnyxClaim, reconcileTelnyxClaim, createClaimReview };
