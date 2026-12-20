"use strict";

const { createHash, randomUUID, verify } = require("node:crypto");
const { Readable } = require("node:stream");
const { isDeepStrictEqual: same } = require("node:util");
const { withOperationTimeout } = require("../functions/revenue_leak_test_setup_form/lib/operation-timeout");
const { fingerprintSnapshot } = require("../functions/revenue_leak_test_setup_form/lib/snapshot");
const { createTelnyxInactiveReader, telnyxClaimIdentity, readClaimedTelnyxConfiguration } =
  require("./private-telnyx-inactive");
const { configurationStorage, configurationMessage } = require("./private-telnyx-configuration");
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
function bindStorage(options, host, access, writer) {
  const { now = Date.now } = options;
  const { app, checkRuntime } = host;
  const { ownerKey, readAccess, readMetadata, tableHash } = access;
  const { grants, review } = writer ? structuredClone({ grants: host.grants, review: host.review }) : {};
  const { config, pinned, command, storage } = structuredClone({
    config: options.config, pinned: options.pinned, command: options.command, storage: access.storage,
  });
  const { readerHash, writerHash, inventoryHash, keyHash } = storage;
  const { sourceRevision, platformTimeoutMs: timeout } = config;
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
      check(paired() && writer.credential !== app.credential && writerHash !== grants.form1_reader.principalHash);
    }
    check(Number.isSafeInteger(at) && at >= last && Number.isSafeInteger(remaining) && remaining > reserve &&
      host.app === app && host.checkRuntime === checkRuntime && access.readAccess === readAccess &&
      (!writer || (same(host.grants, grants) && same(host.review, review))) &&
      access.ownerKey === ownerKey && access.tableHash === tableHash && access.readMetadata === readMetadata &&
      same(access.storage, storage) && same(options.config, config) &&
      same(options.command, command) && same(options.pinned, pinned));
    last = at;
    return at;
  }
  // SDK 3.4.0 requests user credentials for getAllColumns. That does not
  // establish permission. Obtain only the independently observed schema,
  // without ever giving either row principal an administrative credential.
  async function metadata(table) {
    // Preserve the original strict-user preflight only for a legacy claim
    // host. Never fall back after a metadata denial or for a version insert.
    if (table === TABLE && readMetadata === undefined) {
      const target = app.datastore().table(TABLE);
      guard(timeout);
      check(target.identifier === TABLE);
      const columns = await withOperationTimeout(() => target.getAllColumns(), timeout);
      guard();
      check(target.identifier === TABLE);
      return columns;
    }
    check(typeof readMetadata === "function" && readMetadata !== readAccess &&
      [TABLE, "RevenueDeskConfigurationVersions"].includes(table));
    const request = { challenge: randomUUID(), table, projectHash: pinned.projectHash, inventoryHash };
    const before = guard(timeout);
    const reply = await withOperationTimeout(() => readMetadata({ ...request }), timeout);
    const { columns, observedAt } = reply;
    check(Number.isSafeInteger(observedAt) && before <= observedAt && observedAt <= guard() &&
      Array.isArray(columns) && columns.length <= 64 &&
      same(reply, { ...request, observedAt, columns, active: true, metadataOnly: true }));
    return structuredClone(columns);
  }
  guard();
  return { guard, timeout, app, config, pinned, ownerKey, readAccess, storage, ids, metadata };
}

function verifyTicket(ticket, signature, action, scope, guard, ownerKey, message) {
  const { proposal, attempt, issuedAt, expiresAt } = ticket;
  check(same(ticket, { action, scope, proposal, attempt, issuedAt, expiresAt }) && hash(proposal) &&
    typeof attempt === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(attempt) &&
    [issuedAt, expiresAt].every(Number.isSafeInteger) && issuedAt <= guard() &&
    issuedAt < expiresAt && expiresAt - issuedAt <= 300_000 &&
    typeof signature === "string" && /^[a-f0-9]{128}$/.test(signature) &&
    verify(null, message(ticket), ownerKey, Buffer.from(signature, "hex")));
}

function bind(options, host, access, writer) {
  const { guard, timeout, app, config, pinned, ownerKey, readAccess, storage, ids, metadata } =
    bindStorage(options, host, access, writer);
  const { sourceRevision, eventChainSecret } = config;
  const scope = fingerprintSnapshot({ action: ACTION, table: TABLE, storage, ids, pinned, sourceRevision },
    eventChainSecret);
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
    verifyTicket(ticket, signature, ACTION, scope, guard, ownerKey, claimMessage);
    const { proposal, attempt, issuedAt } = ticket;
    // Omit the signature, CRM context and all candidate details. A signature
    // digest identifies this attempt even if the response never arrives.
    return { EVENT_KEY: ids.claimKey, RECEIPT_KIND: "telnyx_inactive_claim", EVENT_TYPE: "claim_inactive",
      EVENT_DATA_JSON: JSON.stringify({ proposal, attempt }),
      PAYLOAD_FINGERPRINT: sha(Buffer.from(signature, "hex")),
      DEPLOYMENT_ID: ids.deploymentId, CONFIGURATION_VERSION_ID: ids.configurationVersionId,
      STATUS: "Claimed", RECEIPT_VERSION: 0, ATTEMPT_COUNT: 1, RECEIVED_AT: new Date(issuedAt).toISOString(),
      SOURCE_REVISION: sourceRevision, SOURCE_ENVIRONMENT: "development" };
  }
  async function physical(row, archivedRowId) {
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
    guard();
    return actual;
  }
  async function readback(ticket, row, archivedRowId) {
    const mode = archivedRowId ? "review" : "read";
    await confirm(ticket, mode, archivedRowId);
    const actual = await physical(row, archivedRowId);
    await confirm(ticket, mode, archivedRowId);
    if (archivedRowId) return actual.map(record => record[TABLE].RECEIPT_KIND);
    return Object.freeze({ status: "inactive_claim_verified", rowId: actual[0][TABLE].ROWID, proposal: ticket.proposal,
      approved: false, active: false, deploymentAuthorized: false });
  }
  return { scope, guard, confirm, receipt, readback, timeout, metadata, physical };
}

async function verifyKey(metadata, row) {
  const columns = await metadata(TABLE);
  const names = columns.map(c => c.column_name);
  const key = columns.find(c => c.column_name === "EVENT_KEY");
  check(key.is_unique === true && key.is_mandatory === true &&
    new Set(names).size === columns.length && Object.keys(row).every(k => names.includes(k)));
}

function bindStaging(options, guard, timeout) {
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
  return { options: { ...options, readStagingAuthority: readTicket }, readTicket, expires: () => staging.expiresAt };
}

// Shared only by these two signed operations. Keep the stream unexported.
// SDK 3.4.0 authenticates before piping raw data. It may retry JSON POSTs.
async function insertOnce(writer, name, row, guard, timeout, expiresAt, preflight, recheck) {
  const table = writer.datastore().table(name);
  const { requester } = table;
  const send = requester.send;
  let deadline = Infinity;
  const stopped = Promise.withResolvers();
  let open = true, released = false;
  const current = () => check(open && performance.now() < deadline && guard(timeout) + timeout < expiresAt &&
    table.identifier === name && table.requester === requester && requester.app === writer &&
    typeof send === "function" && requester.send === send);
  current();
  await preflight();
  deadline = performance.now() + timeout;
  current();
  const bytes = Buffer.from(JSON.stringify([row]));
  const data = Readable.from((async function* () {
    current();
    await Promise.race([recheck(current), stopped.promise]);
    current();
    released = true;
    yield bytes;
  })());
  try {
    await withOperationTimeout(() => {
      current();
      return send.call(requester, { method: "POST", path: "/table/" + name + "/row", catalyst: true,
        user: "user", type: "raw", data,
        headers: { "Content-Type": "application/json", "Content-Length": String(bytes.length) } });
    }, timeout, { ambiguous: true });
  } catch {
    // Only independent readback can confirm the result. Never retry.
  } finally {
    // An SDK pipe ends on body error or EOF. A silent destroy before a late
    // login leaves a hanging request. Fail pending and late pulls instead.
    open = false;
    stopped.resolve();
  }
  return released;
}

// One worker owns a random challenge. Nothing can reopen it after an
// exception, timeout or process restart. A competing worker cannot claim
// another provider's original Journey or recognize its receipt as its own.
async function openTelnyxClaim(options, host, access, writer, proposal) {
  try {
    check(writer && hash(proposal));
    const { scope, guard, confirm, receipt, readback, timeout, metadata } = bind(options, host, access, writer);
    const staging = bindStaging(options, guard, timeout);
    const reader = createTelnyxInactiveReader(staging.options, host);
    await reader.read(proposal);
    const issuedAt = guard();
    const expiresAt = Math.min(issuedAt + 300_000, Date.parse(host.grants.expiresAt), staging.expires());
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
        await verifyKey(metadata, row);
        await insertOnce(writer, TABLE, row, guard, timeout, expiresAt, () => reader.read(proposal), async current => {
          await confirm(ticket, "insert");
          current();
          await withOperationTimeout(() => staging.readTicket(randomUUID()), timeout);
        });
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
  return claimReview(options, host, access, archive).claim;
}

function claimReview(options, host, access, archive) {
  const { ticket, signature, rowId } = structuredClone(archive);
  check(same(archive, { ticket, signature, rowId }) && typeof rowId === "string" && /^[1-9][0-9]{0,29}$/.test(rowId));
  const { receipt, readback, physical } = bind(options, host, access);
  const row = receipt(ticket, signature);
  const claim = Object.freeze({ rowId, proposal: ticket.proposal, createdAt: row.RECEIVED_AT, signatureHash: row.PAYLOAD_FINGERPRINT,
    readKinds: () => readback(ticket, row, rowId) });
  return { claim, physicalKinds: async () => (await physical(row, rowId)).map(record => record[TABLE].RECEIPT_KIND) };
}

const versionHeld = () => new Error("Inactive configuration held. Reconcile without another insert.");

// The original receipt writer is disabled. The separate version writer
// receives only the row reconstructed by the private reader, never a payload
// from the signer. Its sole signature cannot be loaded into another worker.
async function openTelnyxConfiguration(options, host, original, archive, access, writer, ...extra) {
  try {
    check(writer && !extra.length);
    const binding = bindStorage(options, host, access, writer);
    const { guard, timeout, ownerKey } = binding;
    const retained = structuredClone(archive);
    const claim = createClaimReview(options, host, original, retained);
    const target = configurationStorage(binding, claim, original, access);
    const staging = bindStaging(options, guard, timeout);
    const read = () => readClaimedTelnyxConfiguration(staging.options, host, original, retained);
    const projection = await read();
    const { configurationRow } = projection;
    const issuedAt = guard(timeout);
    const expiresAt = Math.min(issuedAt + 300_000, Date.parse(host.grants.expiresAt), staging.expires());
    check(issuedAt + timeout < expiresAt);
    const ticket = Object.freeze({ action: target.action, scope: target.scope,
      proposal: target.digest(configurationRow), attempt: randomUUID(), issuedAt, expiresAt });
    let spent = false;
    async function store(signature, ...args) {
      try {
        check(!spent);
        spent = true;
        check(!args.length && guard(timeout) + timeout < expiresAt);
        verifyTicket(ticket, signature, target.action, target.scope, guard, ownerKey, configurationMessage);
        await target.confirm(ticket, signature, "insert");
        await target.verifyTable();
        const preflight = async () => check(same(await read(), projection));
        const released = await insertOnce(writer, target.table, configurationRow, guard, timeout, expiresAt, preflight, async current => {
          await target.checkEmpty();
          current();
          await target.confirm(ticket, signature, "insert");
          current();
          await withOperationTimeout(() => staging.readTicket(randomUUID()), timeout);
        });
        check(released);
        return await target.readback(ticket, signature);
      } catch { throw versionHeld(); }
    }
    return Object.freeze({ ticket, store });
  } catch { throw versionHeld(); }
}

function storedBinding(options, host, original, archive, access, ticket, signature) {
  const binding = bindStorage(options, host, access);
  const { claim, physicalKinds } = claimReview(options, host, original, archive);
  const target = configurationStorage(binding, claim, original, access);
  const copy = structuredClone(ticket);
  verifyTicket(copy, signature, target.action, target.scope, binding.guard, binding.ownerKey, configurationMessage);
  return { binding, claim, target, copy, physicalKinds };
}

// The assisted reviewer is distinct from cold storage recovery. Its
// authority and both archived physical IDs must survive the whole review.
function createStoredReview(options, host, original, archive, access, ticket, signature) {
  const { binding, claim, target, copy, physicalKinds } =
    storedBinding(options, host, original, archive, access, ticket, signature);
  const { guard, timeout } = binding;
  const readers = [options.readStagingAuthority, options.readCurrentContext, options.readCanonical,
    original.readAccess, access.readAccess];
  check(readers.every(fn => typeof fn === "function") && new Set(readers).size === readers.length);
  const staging = bindStaging(options, guard, timeout);
  async function current() {
    const state = await withOperationTimeout(() => staging.readTicket(randomUUID()), timeout);
    check(state.active === true && state.revoked === false && state.writerDisabled === true &&
      state.readOnly === true && state.routeInactive === true && state.manualTransitionPending === true &&
      guard() < staging.expires());
  }
  const read = () => target.readback(copy, signature, "review", current);
  return Object.freeze({ claim, options: staging.options, read, async confirm(row, before, recheck) {
    check(target.digest(row) === copy.proposal);
    // Do not start a new grant cycle in the closing pass. The same paired
    // reader checks the physical claim either side of the native conversion.
    const final = async () => {
      let remaining = 2;
      try {
        await recheck(Object.freeze({ readKinds() {
          check(remaining > 0 && guard() < staging.expires());
          remaining--;
          return physicalKinds();
        } }));
        check(remaining === 0);
      } finally { remaining = 0; }
      await current();
    };
    check(same(await target.readback(copy, signature, "review", current, final), before));
    check(guard() < staging.expires());
  } });
}

// Cold reconciliation needs only strict Select authority, the signed pair
// and the original claim. It never resolves the CRM grants or either writer.
async function reconcileTelnyxConfiguration(options, host, original, archive, access, ticket, signature, ...extra) {
  try {
    check(!extra.length);
    const { target, copy } = storedBinding(options, host, original, archive, access, ticket, signature);
    return await target.readback(copy, signature, "recover");
  } catch { throw versionHeld(); }
}

module.exports = { claimMessage, openTelnyxClaim, reconcileTelnyxClaim, createClaimReview, createStoredReview,
  configurationMessage, openTelnyxConfiguration, reconcileTelnyxConfiguration };
