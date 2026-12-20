"use strict";

const { createHash, createHmac, randomUUID } = require("node:crypto");
const { isDeepStrictEqual: same } = require("node:util");
const { assertCatalystSdkBinding } = require("../functions/revenue_leak_test_request_form/lib/catalyst-adapter");
const { createCatalystDataStoreAdapter } = require("../functions/revenue_leak_test_request_form/lib/catalyst-datastore-adapter");
const { loadConfig } = require("../functions/revenue_leak_test_request_form/lib/config");
const { createSavedJourneyClient, savedJourneyId } = require("../functions/revenue_leak_test_request_form/lib/crm-client");
const { buildAccessUrl } = require("../functions/revenue_leak_test_request_form/lib/handler");
const { hashToken, validateSecret } = require("../functions/revenue_leak_test_request_form/lib/security");
const { createSavedSessionInsert } = require("./saved-session-insert");
const { createSessionStore } = require("../functions/revenue_leak_test_request_form/lib/session-store");
const { ARTIFACT_SOURCE_REVISION } = require("../functions/revenue_leak_test_request_form/lib/source-revision");

const digest = value => createHash("sha256").update(value).digest("hex");
const validHash = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const validOwner = value => typeof value === "string" &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);

function check(ok) {
  if (!ok) throw new Error("Saved Form 1 handoff unavailable");
}

// Private Form 1 worker only. The operator never gets CRM credentials, the
// issuance key, or a choice of record, environment, approval or session.
function createSavedForm1Handoff(options, makeInsert = createSavedSessionInsert) {
  if (options?.enabled !== true) return undefined;
  const { environment, artifactRevision = ARTIFACT_SOURCE_REVISION, now = Date.now,
    app, auditor, crm, independent, readAuthority, issuanceKey, attempts } = options;
  const config = loadConfig(environment, artifactRevision);
  const permit = structuredClone(options.permit);
  const { projectId, sourceRevision, formIdentityHash, issuingActorHash, launch, priorAttempt } = permit;
  const { saved, operator, browser, launchKey, issuedAt, expiresAt, form1 } = launch;
  const { target, modifiedTime } = saved;
  const journeyId = savedJourneyId(target);
  // The visit slot fences a double tap. This second immutable key fences
  // replay at the private bridge, including from a different visit or worker.
  const dispatchKey = digest(JSON.stringify(["saved-journey/1", projectId, target.orgHash, journeyId]));
  const insertKey = digest(JSON.stringify(["saved-first-session/1", dispatchKey]));
  const proofKey = digest(JSON.stringify(["saved-session-proof/1", insertKey]));
  const resuming = permit.mode === "resume";
  const fresh = permit.mode === "issue";
  const apps = [app, auditor].map(client => ({ client, project: client.config, credential: client.credential }));
  check(config.deploymentEnvironment === "development" && config.deploymentMode === "active" && !config.recoveryManifest &&
    sourceRevision === config.sourceRevision && formIdentityHash === config.formIdentityHash &&
    issuingActorHash === config.issuingActorHash && typeof projectId === "string" &&
    typeof launch.projectId === "string" && /^[1-9][0-9]{0,29}$/.test(launch.projectId) && launch.projectId !== projectId &&
    launch.environment === "Development" && launch.crmEnvironment === "sandbox" &&
    launch.synthetic === true && launch.schemaVerified === true && launch.automationContained === true &&
    saved.eligible === true && saved.unconverted === true && saved.environment === "sandbox" &&
    target.orgHash === config.crmOrganizationHash && [operator, browser, launchKey, form1.approvalId].every(validHash) &&
    form1.destinationDigest === digest(config.form1AccessPublicUrl) &&
    (fresh ? priorAttempt === null : (resuming || permit.mode === "finish") && validHash(priorAttempt)) &&
    typeof readAuthority === "function" && typeof now === "function" && Object.isFrozen(attempts) &&
    typeof attempts?.receipt === "function" && (resuming || typeof attempts.reserve === "function") &&
    validateSecret(issuanceKey) && !Object.values(config).includes(issuanceKey) &&
    crm.readAuthorizationProvider !== independent.readAuthorizationProvider &&
    crm.writeAuthorizationProvider !== independent.readAuthorizationProvider &&
    Object.hasOwn(crm, "writeAuthorizationProvider") === fresh &&
    !Object.hasOwn(independent, "writeAuthorizationProvider"));

  function current() {
    const at = now();
    check(Number.isSafeInteger(at) && at >= issuedAt && at < expiresAt &&
      options.enabled === true && same(options.permit, permit) && options.readAuthority === readAuthority &&
      options.issuanceKey === issuanceKey && options.attempts === attempts && options.app === app && options.auditor === auditor &&
      same(loadConfig(environment, artifactRevision), config) && app !== auditor &&
      app.credential && auditor.credential && app.credential !== auditor.credential);
    for (const { client, project, credential } of apps) {
      check(client.config === project && client.credential === credential &&
        credential.strictScope === true && credential.getCurrentUser() === "admin");
      assertCatalystSdkBinding(client, projectId, config);
    }
    return at;
  }
  current();
  const adapter = createCatalystDataStoreAdapter(app, config);
  const sessions = createSessionStore(adapter, config, { now });
  const auditSessions = createSessionStore(createCatalystDataStoreAdapter(auditor, config), config, { now });
  const reader = providers => createSavedJourneyClient({
    deploymentEnvironment: config.deploymentEnvironment, crmApiBaseUrl: config.crmApiBaseUrl,
    crmOrganizationHash: config.crmOrganizationHash, outboundTimeoutMs: config.outboundTimeoutMs,
    outboundMaxBytes: config.outboundMaxBytes,
  }, providers, { target, modifiedTime, issuedAt, expiresAt, serviceChoices: launch.serviceChoices,
    synthetic: true, schemaVerified: true, automationContained: true, unconverted: true }, now);
  const primary = reader(crm);
  const audit = reader(independent);

  async function snapshot(client, selected) {
    current();
    check(same(selected, target));
    if (fresh) return client.readSaved();
    const { journeyId: observed, ...projection } = await client.readInitialized();
    current();
    check(observed === journeyId && same(projection, saved));
    return projection;
  }

  async function initialized() {
    const [record, witness] = await Promise.all([primary.readInitialized(), audit.readInitialized()]);
    check(same(record, witness) && same(record, { ...saved, journeyId, modifiedTime: record.modifiedTime }) &&
      (fresh || record.modifiedTime === modifiedTime));
    return record;
  }

  // A missing-session recovery must match the business fields from before
  // initialization, even though CRM may have advanced Modified_Time.
  function dispatchContent(attempt) {
    const { Company, Normal_Business_Hours, Primary_Service_Area, Services_Handled } = saved.fields;
    return createHmac("sha256", issuanceKey).update(JSON.stringify([
      "sylvara.form1.saved-journey.v1", dispatchKey, sourceRevision, formIdentityHash, issuingActorHash,
      launch.projectId, operator, form1.destinationDigest, Company, Normal_Business_Hours,
      Primary_Service_Area, Services_Handled, attempt,
    ])).digest("hex");
  }

  // A separate protected issuance key and two immutable owners reproduce
  // only this lane's credential. Legacy random links cannot be reopened.
  function credentials(record, owner, insertion) {
    const token = createHmac("sha256", issuanceKey).update(JSON.stringify([
      "sylvara.form1.saved-visit.v1", owner.content, owner.owner, insertion.owner, record.modifiedTime,
    ])).digest("base64url");
    return { token, binding: { crmModule: "Leads", recordId: target.leadId,
      journeyId, tokenHash: hashToken(token, config.tokenPepper) } };
  }

  async function run(selected, version, context, inspect) {
    const { signal, deadline } = context;
    const { permission, claim } = structuredClone({ permission: context.permission, claim: context.claim });
    const slot = digest(JSON.stringify(["lead-action/1", launch.projectId, launchKey, "form1"]));
    check(signal instanceof AbortSignal && Number.isSafeInteger(deadline) &&
      deadline <= permission.expiresAt && deadline <= current() + 12000 &&
      same(selected, target) && version === modifiedTime &&
      permission.purpose === "assisted_form1" && permission.status === "verified_active" &&
      same(permission.launch, launch) && validHash(permission.revision) && validHash(permission.visitClaim) &&
      Number.isSafeInteger(permission.issuedAt) && permission.issuedAt >= issuedAt &&
      Number.isSafeInteger(permission.expiresAt) && permission.expiresAt <= expiresAt &&
      permission.expiresAt - permission.issuedAt <= config.sessionTtlSeconds * 1000 &&
      claim.key === slot && validHash(claim.content) && priorAttempt !== claim.content &&
      validOwner(claim.owner));
    const ref = Object.freeze({ projectId: launch.projectId, launchKey, approvalId: form1.approvalId });
    function active(headroom = 0) {
      const at = current();
      check(!signal.aborted && permission.issuedAt <= at && at + headroom < deadline);
    }
    let owner, insertion, created;
    async function approved() {
      active();
      // A slow immutable receipt must never outlive our observation of Stop
      // or withdrawal. Read the combined live authority last, at dispatch.
      if (owner) {
        const [dispatch, insert] = await Promise.all([
          attempts.receipt(dispatchKey), insertion && attempts.receipt(insertKey),
        ]);
        check(same(dispatch, owner) && (!insertion || same(insert, insertion)));
        active();
      }
      const rows = await readAuthority(ref, signal);
      check(same(rows, [{ permit, permission, claim }]));
      active();
      return true;
    }
    await approved();
    const content = dispatchContent(priorAttempt ?? claim.content);
    if (inspect || !fresh) {
      const persisted = await attempts.receipt(dispatchKey);
      check(validOwner(persisted?.owner));
      owner = Object.freeze({ key: dispatchKey, owner: persisted.owner, content });
      check(same(persisted, owner));
    }
    if (inspect || resuming) {
      const persisted = await attempts.receipt(insertKey);
      check(validOwner(persisted?.owner));
      insertion = Object.freeze({ key: insertKey, owner: persisted.owner, content: owner.content });
      check(same(persisted, insertion));
    } else {
      const writeBudget = config.platformOperationTimeoutMs + (fresh ? config.outboundTimeoutMs : 0);
      active(writeBudget);
      const candidate = Object.freeze({ key: insertKey, owner: randomUUID(), content });
      // Reject an unsupported SDK or project before taking either slot or
      // initializing the Lead. The transport repeats this at dispatch.
      async function checkInsert() {
        await approved();
        active(config.platformOperationTimeoutMs);
        return true;
      }
      const insertRow = makeInsert(app, config, async assertOpen => {
        await checkInsert();
        // The store has now completed its last Journey lookup. A slow lookup
        // before this point must leave a demonstrably absent insert unspent.
        assertOpen();
        check(await attempts.reserve(candidate) === "inserted");
        insertion = candidate;
        assertOpen();
        return checkInsert();
      }, checkInsert);
      const [a, b, prior, other, dispatched, proof] = await Promise.all([snapshot(primary, target), snapshot(audit, target),
        sessions.readByJourneyId(journeyId), auditSessions.readByJourneyId(journeyId),
        attempts.receipt(insertKey), attempts.receipt(proofKey)]);
      check(same(a, saved) && same(b, saved) && prior === null && other === null && dispatched === null && proof === null);
      let written;
      if (fresh) {
        active(writeBudget);
        written = await primary.initialize(structuredClone(saved), async () => {
          // Wait for the final CRM version and writer checks before spending
          // the only dispatch slot. Never free a slot once dispatch is possible.
          await approved();
          active(writeBudget);
          owner = Object.freeze({ key: dispatchKey, owner: randomUUID(), content });
          check(await attempts.reserve(owner) === "inserted");
          await approved();
          active(writeBudget);
          return true;
        });
      }
      active();
      const record = await initialized();
      check(!fresh || same(record, written));
      // A separately approved finish may create only a demonstrably missing
      // first session. Never retry even an apparently absent submitted insert.
      active(config.platformOperationTimeoutMs);
      const { binding } = credentials(record, owner, candidate);
      const issuer = createSessionStore({ ...adapter, insertRow }, config, { now });
      created = await issuer.insertInitial(binding, approved);
      check(insertion === candidate);
    }
    active();
    const record = await initialized();
    const { binding, token } = credentials(record, owner, insertion);
    const [row, witness] = await Promise.all([sessions.readInitial(binding), auditSessions.readInitial(binding)]);
    check(same(row, witness) && (!created || same(row, created)) &&
      Date.parse(row.expiresAt) >= permission.expiresAt &&
      (resuming ? Date.parse(row.issuedAt) <= permission.issuedAt : Date.parse(row.issuedAt) >= permission.issuedAt));
    // Two fresh reads of a replacement row could still agree. Seal the
    // initial readback once, including its row ID, version and original TTL.
    // Neither inspection nor recovery may backfill a missing proof.
    const proof = Object.freeze({ key: proofKey, owner: insertion.owner,
      content: createHmac("sha256", issuanceKey).update(JSON.stringify([
        "sylvara.form1.initial-proof.v1", owner.owner, insertion.owner, content, row,
      ])).digest("hex") });
    if (created) {
      await approved();
      check(await attempts.reserve(proof) === "inserted");
    }
    active();
    check(same(await attempts.receipt(proofKey), proof));
    await approved();
    return Object.freeze({ target: Object.freeze({ ...target }), status: resuming ? "resumed" : "issued",
      accessUrl: buildAccessUrl(config, token) });
  }

  const call = inspect => async (selected, version, context) => {
    try { return await run(selected, version, context, inspect); }
    catch { throw new Error("Saved Form 1 handoff unavailable"); }
  };
  return Object.freeze({ read: selected => snapshot(primary, selected), audit: selected => snapshot(audit, selected),
    issueOrResume: call(false), verifyIssued: call(true) });
}

module.exports = { createSavedForm1Handoff };
