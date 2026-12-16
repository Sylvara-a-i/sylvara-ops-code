"use strict";

// Private Development experiments. No route, transport, database or credentials
// are provided. A marker is never a Voice source. Only a separate isolated
// workflow can supply a real configuration reference from a claimed receipt.
const { createHash, randomUUID } = require("node:crypto");
const { isDeepStrictEqual: same } = require("node:util");
const { constantTimeEqual } = require("../functions/revenue_leak_test_setup_form/lib/security");
const { fingerprintSnapshot } = require("../functions/revenue_leak_test_setup_form/lib/snapshot");

function check(condition) {
  if (!condition) throw new Error("Deal entry unavailable");
}

// Stable across revisions, operator restarts, decision changes and MAC key
// rotation. The backend must atomically reserve ALL keys, with no TTL or reset.
function digest(...parts) {
  return createHash("sha256").update(JSON.stringify(["form2-entry-lock-v1", "development", ...parts])).digest("hex");
}

function dealLock(organizationHash, dealId) {
  return digest("deal", organizationHash, dealId);
}

function locks(config, intent) {
  return Object.freeze([
    dealLock(config.crmOrganizationHash, intent.dealId),
    digest("journey", config.crmOrganizationHash, intent.journeyId),
    digest("entry", config.formIdentityHash, intent.entryId),
    digest("submission", config.formIdentityHash, intent.uniqueId),
  ]);
}

function sealFor(config, receiptKey) {
  check(config.deploymentEnvironment === "development" &&
    typeof receiptKey === "string" && receiptKey.length >= 32 && !Object.values(config).includes(receiptKey));
  return (kind, value) => fingerprintSnapshot({ domain: "form2-deal-entry-v1", kind, value }, receiptKey);
}

// Reconciliation uses an independently retained authenticated decision and a
// fresh record projection. It never calls the writer or authorizes a Journey.
async function readDealReceipt({ config, receiptKey, readHistory, readContext, readDecision }) {
  try {
    const mac = sealFor(config, receiptKey);
    const { principalHash, intent } = structuredClone(await readDecision());
    check(principalHash === intent.reviewerPrincipalHash && intent.action === "record-form2-entry-only-v1" &&
      intent.environment === "development" && intent.sourceRevision === config.sourceRevision &&
      intent.dealId === config.oneDealProbe.dealId);
    const keys = locks(config, intent);
    const events = structuredClone(await readHistory(keys[0]));
    check(Array.isArray(events) && events.length === 2);
    const [claim, receipt] = events;
    const marker = config.form2FormVersion + ":" + intent.uniqueId;
    const decision = mac("decision", { intent, marker });
    check(constantTimeEqual(claim.decision, decision) && constantTimeEqual(claim.seal,
      mac("dispatch", { keys, attempt: claim.attempt, decision })));
    const current = await readContext();
    const { deal } = current;
    check(deal.id === intent.dealId && deal.Intake_Submission_ID === intent.journeyId &&
      deal.Setup_Form_Submission_ID === marker && constantTimeEqual(receipt.postimage, mac("readback", current)) &&
      constantTimeEqual(receipt.seal, mac("verified", { claim, postimage: receipt.postimage, epoch: receipt.epoch })));
    return Object.freeze({ result: "entry_recorded_for_review", authorized: false, voiceReady: false });
  } catch {
    throw new Error("Deal receipt unavailable");
  }
}

function recordDealEntry(options) {
  return dispatchOnce(options);
}

function requireUnchangedRelated({ contact, account }, updates) {
  const { normalizeUsPhone } = require("../functions/revenue_leak_test_setup_form/lib/us-phone-policy");
  // A single Deal PUT is sufficient only if the related records already
  // match. Compare the existing phone under the canonical US policy.
  for (const [field, value] of Object.entries(updates.contactUpdate)) check(same(contact[field], value));
  for (const [field, value] of Object.entries(updates.accountUpdate)) {
    const current = field === "Phone"
      ? normalizeUsPhone(account.Phone, { countryCode: "US", required: true }) : account[field];
    check(same(current, value));
  }
}

function requireSingleUseSetup(existing, updates) {
  requireUnchangedRelated(existing, updates);
  const { accountUpdate, dealUpdate } = updates;
  check(typeof accountUpdate.Field_Team_Size_Band === "string" && accountUpdate.Field_Team_Size_Band.trim() &&
    !accountUpdate.Services_Handled.includes("Other") &&
    dealUpdate.Urgent_Call_Handling === "Alert + Capture Callback" &&
    dealUpdate.Existing_Customer_Call_Handling === "Alert + Capture Callback");
}

function setupPatch(options, updates, times) {
  const patch = { ...updates.dealUpdate, ...times };
  for (const key of ["Setup_Form_Submitted_At", "Authority_Confirmed_At", "Test_Scope_Accepted_At"]) {
    patch[key] = new Date(patch[key]).toISOString().replace(/\.\d{3}Z$/, "+00:00");
  }
  check(patch.Setup_Form_Submission_ID === options.evidence.binding.submissionId &&
    patch.Setup_Access_Status === "Submitted" && patch.Configuration_Version);
  return patch;
}

function dispatchIsolatedSetup(options, updates, times) {
  check(!options.policy);
  requireUnchangedRelated(options.evidence.existing, updates);
  return dispatchOnce(options, setupPatch(options, updates, times));
}

function dispatchSingleUseSetup(options, updates, times) {
  const { SETUP_FIELDS } = require("./crm-writer-permissions");
  requireSingleUseSetup(options.evidence.existing, updates);
  const patch = setupPatch(options, updates, times);
  check(options.policy && same(Object.keys(patch).sort(), SETUP_FIELDS));
  options.policy.bindDecision(options.intent);
  return dispatchOnce(options, patch, options.policy);
}

async function dispatchOnce({ config, evidence, intent, verify, clock, read, preimage, crm, backend, arm,
  readDecision, requireDispatchBudget, leaseDeadline, journalWrite, verifyLineage }, setup, policy) {
  const { ACTION, WRITER } = require("./single-use-policy");
  const { journal, receiptKey, readIsolation, writerPrincipalHash } = backend;
  check(typeof writerPrincipalHash === "string" && /^[a-f0-9]{64}$/.test(writerPrincipalHash) &&
    writerPrincipalHash !== intent.reviewerPrincipalHash &&
    [journal.reserveOnce, journal.appendOnce, journal.read, readIsolation].every(fn => typeof fn === "function"));
  const { existing, binding, entryId, uniqueId, reviewDigest } = evidence;
  const { deal } = existing;
  const marker = binding.submissionId;
  check(typeof uniqueId === "string" && /^[0-9]{1,30}$/.test(uniqueId) &&
    marker === config.form2FormVersion + ":" + uniqueId && marker.length <= 100 &&
    [null, ""].includes(deal.Setup_Form_Submission_ID));
  check(intent.entryId === entryId && intent.uniqueId === uniqueId && intent.reviewDigest === reviewDigest &&
    intent.dealId === deal.id && intent.journeyId === deal.Intake_Submission_ID &&
    intent.action === (policy ? ACTION : setup ? "commit-isolated-form2-v1" : "record-form2-entry-only-v1"));
  const patch = setup ?? { Setup_Form_Submission_ID: marker };
  const authority = setup && require("./private-voice-evidence").createProducer({
    config, intent, patch, backend, read, clock, policy, leaseDeadline,
  });
  const keys = locks(config, intent);
  const mac = sealFor(config, receiptKey);
  // The independently rederived review digest in the decision already covers the
  // preimage, native creation event, proof, revision, prefill and raw fingerprint.
  const decision = setup ? mac(policy ? WRITER : "isolated-decision", { intent, patch }) :
    mac("decision", { intent, marker });
  const attempt = randomUUID();
  const claim = Object.freeze({ attempt, decision, seal: mac("dispatch", { keys, attempt, decision }) });
  const history = () => read(() => journal.read(keys[0]));

  // A timestamp precondition cannot exclude concurrent writers in the same
  // second. Require a separate authenticated, continuously enforced writer
  // fence on this record, not a queue snapshot or the reviewer's assurance.
  let epoch;
  async function fenced(confirm = verify) {
    const since = clock();
    const observed = await read(readIsolation);
    check(observed.environment === "development" && observed.organizationHash === config.crmOrganizationHash &&
      observed.dealId === deal.id && observed.journeyId === deal.Intake_Submission_ID &&
      observed.issueRequestKey === intent.issueRequestKey && observed.reviewDigest === reviewDigest &&
      observed.projectHash === intent.projectHash && observed.exclusiveWriter ===
        (policy ? WRITER : setup ? "form2-isolated-setup-v1" : "form2-deal-entry-v1") &&
      observed.writerPrincipalHash === writerPrincipalHash && observed.heldUntilReconciled === true &&
      same(policy ? observed.enforcedFields : observed.updatableFields, Object.keys(patch).sort()) &&
      same(observed.field, { type: "text", length: 100, unique: "case_insensitive", activeLayout: true }) &&
      Number.isSafeInteger(observed.observedAt) && observed.observedAt >= since && observed.observedAt <= clock() &&
      Number.isSafeInteger(observed.exclusiveThrough) && observed.exclusiveThrough >= intent.expiresAt &&
      observed.otherWriters === 0 && observed.activeAutomation === 0 && observed.pendingActions === 0 &&
      observed.cadences === 0 && observed.outboundSubscriptions === 0 && observed.reviewDispatch === false &&
      (policy ? observed.canonicalReviewerOnly === true : observed.canonicalWritesDisabled === true) &&
      observed.transportAttempts === 1 &&
      typeof observed.epoch === "string" && /^[a-f0-9]{64}$/.test(observed.epoch));
    epoch ??= observed.epoch;
    check(observed.epoch === epoch);
    if (setup) authority.checkIsolation(observed);
    const proof = await confirm();
    if (policy) policy.bindDecision(intent);
    return proof;
  }

  await fenced();
  check(same(await history(), []));
  let sent = false, reserved = false;
  function validate(url, options) {
    check(!sent && options.method === "PUT" && options.redirect === "error" &&
      url === config.crmApiBaseUrl + "/Deals/" + deal.id &&
      options.headers["If-Unmodified-Since"] === deal.Modified_Time &&
      same(JSON.parse(options.body), { data: [{ id: deal.id, ...patch }], trigger: [] }));
  }
  async function reserve() {
    check(!reserved && !sent);
    await fenced();
    evidence.context(await preimage());
    if (policy) requireDispatchBudget();
    // A lost acknowledgment, including one before the PUT, spends the claim.
    // A duplicate must never recover dispatch authority by rereading it.
    const acquired = policy ? await journalWrite(window => journal.reserveOnce(keys, claim, leaseDeadline, window))
      : await read(() => journal.reserveOnce(keys, claim));
    check(acquired === true && same(await history(), [claim]));
    if (setup) await evidence.reconfirmNative();
    if (policy) await verifyLineage();
    evidence.context(await preimage());
    await fenced();
    reserved = true;
  }
  function dispatch(options) {
    check(reserved && !sent && !options.signal.aborted);
    if (policy) {
      policy.bindDecision(intent);
      requireDispatchBudget();
    }
    sent = true;
    return { ...options, body: JSON.stringify({ data: [{ id: deal.id, ...patch }],
      trigger: [], skip_feature_execution: [{ name: "cadences" }] }) };
  }
  if (policy) arm((url, options) => {
    validate(url, options);
    return dispatch(options);
  }, reserve);
  else arm(async (url, options) => {
    validate(url, options);
    await reserve();
    return dispatch(options);
  });

  let after;
  try {
    // The existing client checks both connection organizations, the exact
    // acknowledgment ID and an independent GET via the read connection.
    after = await crm.updateRecord("Deals", deal.id, patch, { ifUnmodifiedSince: deal.Modified_Time });
  } catch {
    if (sent) {
      // Even a matching current value cannot turn a missing ack or 412 into
      // success. Retain the dispatch lock for independent reconciliation.
      try { await read(() => crm.getRecord("Deals", deal.id)); } catch { /* still held */ }
    }
    throw new Error("Deal readback required");
  } finally {
    arm(undefined);
  }
  const changedAt = Math.floor(Date.parse(after.Modified_Time) / 1000);
  check(sent && changedAt > Math.floor(Date.parse(deal.Modified_Time) / 1000) &&
    same(after, { ...deal, ...patch, Modified_Time: after.Modified_Time }));
  // A newer CRM version can still predate this decision. Compare only at
  // the precision of the independent CRM observation and require the fence.
  if (setup) check(changedAt >= Math.floor(intent.issuedAt / 1000) && changedAt <= Math.floor(clock() / 1000));
  await fenced();
  const observed = await preimage();
  check(same(observed, { ...existing, deal: after }) && same(await history(), [claim]));
  if (setup) {
    // Only the real submitted session and successful bound receipt can
    // finalize this claim. No finalizer can repeat the CRM dispatch.
    return async ({ submission, session, prefill, confirm }) => {
      await evidence.reconfirmNative();
      const proof = await fenced(confirm);
      check(same(await preimage(), observed) && same(await history(), [claim]));
      const receipt = await authority.attest({ submission, session, prefill, proof, claim, epoch, observed });
      await fenced(confirm);
      if (policy) {
        await evidence.reconfirmNative();
        await read(() => policy.canonical(receipt.body.bundle));
        check(same(await preimage(), observed));
        await fenced(confirm);
      }
      const appended = policy ? await journalWrite(window => journal.appendOnce(keys[0], claim, receipt, window))
        : await read(() => journal.appendOnce(keys[0], claim, receipt));
      check(appended === true);
      check(same(await history(), [claim, receipt]) && same(await preimage(), observed));
      await fenced(confirm);
      return Object.freeze({ result: "private_evidence_recorded", authorized: false, voiceReady: false });
    };
  }
  const postimage = mac("readback", observed);
  const receipt = Object.freeze({ postimage, epoch, seal: mac("verified", { claim, postimage, epoch }) });
  await fenced();
  check(await read(() => journal.appendOnce(keys[0], claim, receipt)) === true);
  const result = await readDealReceipt({ config, receiptKey, readContext: preimage, readDecision,
    readHistory: async () => {
      const rows = await history();
      check(same(rows, [claim, receipt]));
      return rows;
    } });
  await fenced();
  return result;
}

module.exports = { recordDealEntry, readDealReceipt, dispatchIsolatedSetup, dispatchSingleUseSetup,
  requireSingleUseSetup, dealLock, locks };
