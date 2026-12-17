"use strict";

// Local composition only. The host must supply independently authenticated,
// pre-bound readers. No transport request, caller-selected IDs or approval flag
// can be passed to compare or commit. Nothing in functions/ imports this file.
const { isDeepStrictEqual: same } = require("node:util");
const { createReviewSource } = require("./evidence-first");
const { requireReadyPreimage } = require("./single-use-policy");
const { requireCompatibleJournalStorage } = require("./catalyst-single-use-journal");
const { createCrmClient, READ_FIELDS } = require("../functions/revenue_leak_test_setup_form/lib/crm-client");
const { withOperationTimeout } = require("../functions/revenue_leak_test_setup_form/lib/operation-timeout");
const { createCatalystSessionStore } = require("../functions/revenue_leak_test_setup_form/lib/session-store");
const { createWorkflowStore, PRIVATE_COMMIT } = require("../functions/revenue_leak_test_setup_form/lib/workflow-store");

const HASH = /^[a-f0-9]{64}$/;
function requireMatch(ok) {
  if (!ok) throw new Error("Reviewer evidence unavailable");
}

function accessTimes(session) {
  // The ordinary composite compares these two server-owned timestamps to
  // its verification baseline. Deferred issuance must both write and verify
  // them at CRM precision, never accept them from a form or an operator.
  const crmTime = value => new Date(value).toISOString().replace(/\.\d{3}Z$/, "+00:00");
  return { Setup_Access_Issued_At: crmTime(session.issuedAt), Setup_Access_Verified_At: crmTime(session.verifiedAt) };
}

// A Deal-only review starts from a captured private comparison, never a
// request, copied receipt or V3 writer. Keep the prepared stores out of the
// committer. A restart loses the comparison, not the durable dispatch claim.
const captures = new WeakMap();
function requireIsolatedStores(dependencies) {
  const { config } = dependencies;
  // Reject known shared/probe bindings before any preparation. A host would
  // still have to attest the actual adapter and physical storage separately.
  const schema = require("../config/datastore-schema.json");
  const excluded = new Set([...schema.tables.map(row => row.expected_api_name),
    ...schema.quarantined_unbound_probe_artifacts.map(row => row.api_name)].map(name => name.toLowerCase()));
  const names = [config.sessionTableName, config.prefillTableName, config.submissionTableName, config.proofTableName];
  requireMatch(!dependencies.canonicalAdapter && names.every(name =>
    typeof name === "string" && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name) && !excluded.has(name.toLowerCase())) &&
    new Set(names.map(name => name.toLowerCase())).size === 4);
}

function prepareDealReview(dependencies, readQuarantine) {
  requireIsolatedStores(dependencies);
  const { config, pins } = structuredClone({ config: dependencies.config, pins: dependencies.pins });
  const now = dependencies.now;
  const { preparation, compare } = createReviewSource(dependencies, readQuarantine);
  return Object.freeze({ ...preparation, async capture() {
    await preparation.capture();
    const ticket = Object.freeze({});
    captures.set(ticket, { compare, config, pins, now });
    return ticket;
  } });
}

function createDealReviewer(ticket, options) {
  const prepared = captures.get(ticket);
  requireMatch(prepared && !options.canonicalAdapter && !options.singleUseBackend);
  captures.delete(ticket);
  return buildReviewer(prepared, options, prepared.compare);
}

function createPrivateReviewer(dependencies, options) {
  requireMatch(!options.isolatedAdapter && !options.isolatedBackend && !options.singleUseBackend);
  return buildReviewer(dependencies, options);
}

// A separate composition, never a fallback when the canonical store fails.
// Only an isolated store may make the real V3 transitions for this fixture.
function createIsolatedReviewer(dependencies, options) {
  requireIsolatedStores(dependencies);
  requireMatch(options.isolatedAdapter && options.isolatedBackend && !options.canonicalAdapter &&
    !options.dealBackend && !options.singleUseBackend && typeof options.isolatedBackend.signEvidence === "function");
  return buildReviewer(dependencies, options, undefined, options.isolatedBackend);
}

// This is a separate private composition. The ordinary canonical reviewer
// still requires Composite. A failed qualification cannot select either one.
function createSingleUseReviewer(dependencies, options) {
  const { createPolicy, bindTransport, TABLES } = require("./single-use-policy");
  const { keyId } = require("./private-voice-evidence");
  const { config, pins, now = Date.now } = dependencies;
  const { singleUseBackend: backend, canonicalAdapter, readAuthenticatedIntent } = options;
  requireMatch(backend && canonicalAdapter && !options.dealBackend && !options.isolatedBackend &&
    !options.isolatedAdapter && !options.crmTransport && !dependencies.canonicalAdapter &&
    Object.entries(TABLES).every(([key, name]) => config[key] === name) &&
    typeof backend.signEvidence === "function" && typeof backend.readIsolation === "function" &&
    [backend.readGrant, backend.readAuthority, backend.readIsolation, readAuthenticatedIntent]
      .every((fn, i, all) => typeof fn === "function" && all.indexOf(fn) === i));
  const policy = createPolicy({ ...backend, now, material: config.workflowKeyMaterial });
  const { scope } = policy;
  requireMatch(scope.reviewerPrincipalHash === options.reviewerPrincipalHash &&
    scope.projectHash === options.projectHash && scope.writer.principalHash === backend.writerPrincipalHash &&
    scope.verifierKeyHash === keyId(backend.publicKey) &&
    scope.organizationHash === config.crmOrganizationHash && scope.sourceRevision === config.sourceRevision &&
    scope.formIdentityHash === config.formIdentityHash && scope.formVersion === config.form2FormVersion &&
    ["issueRequestKey", "journeyBindingDigest", "preimageDigest"].every(key => scope[key] === pins[key]) &&
    ["start", "end", "dealId", "contactId", "accountId"].every(key => scope[key] === config.oneDealProbe[key]));
  return buildReviewer(dependencies, { ...options, crmTransport: bindTransport(backend, policy) },
    undefined, backend, policy);
}

function buildReviewer(dependencies, {
  canonicalAdapter, isolatedAdapter, crmTransport, readQuarantine, readClosure, readAuthenticatedIntent,
  reviewerPrincipalHash, projectHash, dealBackend,
}, capturedComparison, setupBackend, policy) {
  const { now = Date.now } = dependencies;
  const config = structuredClone(dependencies.config);
  const { end, dealId, accountId, contactId } = config.oneDealProbe;
  const { issueRequestKey, journeyBindingDigest } = dependencies.pins;
  requireMatch(config.deploymentEnvironment === "development" && config.form2AccessStatuses.submitted === "Submitted" &&
    [projectHash, reviewerPrincipalHash, issueRequestKey, journeyBindingDigest].every(
      value => typeof value === "string" && HASH.test(value)) &&
    [readClosure, readAuthenticatedIntent, capturedComparison ?? readQuarantine, crmTransport?.fetchImpl,
      crmTransport?.readAuthorizationProvider, crmTransport?.writeAuthorizationProvider]
      .every(fn => typeof fn === "function") &&
    crmTransport.readAuthorizationProvider !== crmTransport.writeAuthorizationProvider);
  const adapter = setupBackend && !policy ? isolatedAdapter : canonicalAdapter;
  const sessions = capturedComparison ? null : createCatalystSessionStore(adapter, config, { now });
  // The store can otherwise reclaim a failed pre-commit attempt on conflict.
  const workflow = capturedComparison ? null :
    createWorkflowStore(adapter, { ...config, maxSubmissionAttempts: 1 }, { now });
  const source = capturedComparison ? { compare: capturedComparison } :
    createReviewSource({ ...dependencies, sessionStore: sessions, workflowStore: workflow },
      readQuarantine, policy ? readIssuePreimage : undefined);
  // These read-only dependencies belong to the assisted host. Never give
  // the Deal writer a Leads grant or a general-purpose Form 1 adapter.
  const assisted = policy && {
    queryAssistedForm1: setupBackend.queryAssistedForm1,
    conversionReader: setupBackend.conversionReader,
    config: { environment: config.deploymentEnvironment, crmOrganizationSha256: config.crmOrganizationHash,
      form1DestinationSha256: setupBackend.form1DestinationSha256, form2WorkflowHmacMaterial: config.workflowKeyMaterial,
      platformTimeoutMs: Math.min(config.platformOperationTimeoutMs, 5000) },
  };
  const verifyLineage = (boundedRead, cutoff) =>
    require("./private-voice-evidence").verifyAssistedConversion(assisted, policy, boundedRead, cutoff);
  // The write connection may take time to resolve and attest its org. Burn
  // the only dispatch capability and recheck authority at the actual send.
  let beforeWrite, prepareDispatch;
  const { fetchImpl } = crmTransport;
  const crm = createCrmClient(config, {
    ...crmTransport,
    beforeConditionalDispatch: policy ? async () => {
      const prepare = prepareDispatch;
      prepareDispatch = undefined;
      requireMatch(prepare && beforeWrite);
      await prepare();
    } : undefined,
    async fetchImpl(url, options) {
      if (options.method !== "GET") {
        const check = beforeWrite;
        beforeWrite = undefined;
        requireMatch(check);
        if (policy) {
          // No asynchronous work between the last deadline check and PUT.
          options = check(url, options);
        } else if (capturedComparison || setupBackend) {
          options = await check(url, options);
        } else {
          requireMatch(options.method === "POST" && new URL(url).pathname === "/crm/v8/__composite_requests");
          await check();
        }
        requireMatch(!options.signal.aborted);
      }
      return fetchImpl(url, options);
    },
  });
  let phase = capturedComparison ? "captured" : "preparing";
  let last = end;
  function clock() {
    const time = policy ? policy.current() : now();
    requireMatch(Number.isSafeInteger(time) && time >= last && time < end + 60_000);
    last = time;
    return time;
  }
  const read = operation => withOperationTimeout(operation, Math.min(5000, end + 60_000 - clock()));

  async function closed() {
    // This observation covers ingress, including the old receiver. It cannot
    // give the separate reviewer permission to commit.
    const before = clock();
    const c = await read(readClosure);
    requireMatch(c.environment === "development" && c.projectHash === projectHash &&
      c.sourceRevision === config.sourceRevision && c.issueRequestKey === issueRequestKey &&
      c.windowEnd === end && Number.isSafeInteger(c.observedAt) && c.observedAt >= before && c.observedAt <= clock() &&
      c.oldReceiverDenied === true && c.issueDenied === true && c.prefillDenied === true &&
      c.submitDenied === true && c.inFlight === 0 && c.crmWritesDisabled === true);
    return c.sessionRowId;
  }

  async function readIssuePreimage(issueRead) {
    // The general CRM policy may share a reader with the auditor. The
    // lifetime journal cannot, so check before CRM reads or issuing a link.
    const journalStorage = structuredClone(setupBackend.journalStorage);
    requireCompatibleJournalStorage(policy.scope, journalStorage);
    // The closed-review clock starts at the end of the Issue window. Use the
    // earlier deadline and an independent GET-only client for this check.
    const reader = createCrmClient(config, {
      ...crmTransport,
      fetchImpl(url, options) {
        requireMatch(options.method === "GET" && policy.current() < end);
        return fetchImpl(url, options);
      },
    });
    await issueRead(reader.preflightWriterOrganization);
    const existing = await preimage(reader, issueRead);
    requireReadyPreimage(existing, policy.scope, config.form2FieldTeamSizeBands);
    await verifyLineage(issueRead, policy.current());
    // Another request may have claimed the Deal while CRM was read. Repeat
    // both checks, then revalidate the grant and authority before issuance.
    requireMatch(!await issueRead(() => sessions.readByIssueRequestKey(issueRequestKey)) &&
      !await issueRead(() => sessions.readActiveByCrmDealId(dealId)));
    await issueRead(policy.confirm);
    requireMatch(same(journalStorage, setupBackend.journalStorage));
    return existing;
  }

  async function preimage(client = crm, boundedRead = read) {
    const contact = await boundedRead(() => client.getRecord("Contacts", contactId));
    const account = await boundedRead(() => client.getRecord("Accounts", accountId));
    const deal = await boundedRead(() => client.getRecord("Deals", dealId));
    for (const [module, row] of [["Contacts", contact], ["Accounts", account], ["Deals", deal]]) {
      requireMatch(READ_FIELDS[module].every(name => Object.hasOwn(row, name)));
    }
    requireMatch(deal.Test_Status === "Not Started" && !deal.Test_Start_At && !deal.Test_End_At &&
      !deal.Approved_Configuration_Version && typeof deal.Intake_Submission_ID === "string" &&
      /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(deal.Intake_Submission_ID));
    if (!policy) return { contact, account, deal };
    // Only single-projection reads can retain an unrequested top-level
    // Owner that the independent Setup reader omits. Keep all selected
    // fields, including nulls and nested lookups. Hold any other extras.
    function linked(module, row) {
      const fields = ["id", ...READ_FIELDS[module]];
      requireMatch(Object.keys(row).every(name => name === "Owner" || fields.includes(name)));
      return Object.fromEntries(fields.map(name => [name, row[name]]));
    }
    return { contact: linked("Contacts", contact), account: linked("Accounts", account), deal };
  }

  async function compare({ includeDecision = false } = {}) {
    const disclosure = policy && await policy.confirm();
    const id = await closed();
    const existing = await preimage();
    if (policy) requireReadyPreimage(existing, policy.scope, config.form2FieldTeamSizeBands);
    const evidence = { ...await source.compare(existing), existing, disclosure };
    requireMatch(id === evidence.session.rowId && await closed() === id);
    // For the isolated PUT, bracket both native verification and the
    // read-only decision lookup with the same CRM comparison. Drift during
    // either read must fail before changing the session or taking a lease.
    if (includeDecision) {
      requireMatch(setupBackend && evidence.reviewDigest === reviewed);
      if (policy) await verifyLineage(read, Date.parse(evidence.session.issuedAt));
      evidence.intent = await authorize(evidence);
    }
    evidence.context(await preimage());
    return evidence;
  }

  // A comparison is evidence for a separate decision. The authenticated host
  // returns its own scoped decision without seeing our expected values.
  let reviewed, reviewedAt;
  async function inspect(...args) {
    try {
      requireMatch(!args.length && phase === "captured");
      phase = "inspecting";
      const { reviewDigest, disclosure } = await compare();
      reviewedAt = clock();
      reviewed = reviewDigest;
      phase = "reviewed";
      return Object.freeze({ reviewDigest, ...(policy && { disclosure, authorityDigest: policy.approval.authorityDigest,
        grantDigest: policy.scope.grantDigest }), authorized: false, commitEnabled: false });
    } catch {
      throw new Error("Private comparison held. Reconcile before proceeding.");
    }
  }

  async function authorize(evidence) {
    // The subject is authenticated by the host, never taken from the decision body.
    const { principalHash, intent } = structuredClone(await read(readAuthenticatedIntent));
    requireMatch(principalHash === reviewerPrincipalHash);
    const { issuedAt, expiresAt } = intent;
    requireMatch(Number.isSafeInteger(issuedAt) && Number.isSafeInteger(expiresAt) &&
      issuedAt >= reviewedAt && issuedAt <= clock() && last < expiresAt && expiresAt <= end + 60_000 &&
      same(intent, {
        action: capturedComparison ? "record-form2-entry-only-v1" :
          policy ? policy.scope.action : setupBackend ? "commit-isolated-form2-v1" : "commit-reviewed-form2-v1",
        ...(policy && { residualApproval: policy.approval }),
        reviewerPrincipalHash, projectHash, environment: "development",
        sourceRevision: config.sourceRevision, issueRequestKey, journeyBindingDigest, dealId,
        journeyId: evidence.existing.deal.Intake_Submission_ID, sessionRowId: evidence.session.rowId,
        entryId: evidence.entryId, uniqueId: evidence.uniqueId, reviewDigest: reviewed, issuedAt, expiresAt,
      }));
    if (policy) {
      policy.bindDecision(intent);
      await policy.confirm();
      policy.bindDecision(intent);
    }
    return intent;
  }

  if (capturedComparison) {
    const { recordDealEntry } = require("./deal-entry-receipt");
    async function record(...args) {
      try {
        requireMatch(!args.length && phase === "reviewed");
        phase = "spent";
        const evidence = await compare();
        requireMatch(evidence.reviewDigest === reviewed);
        const intent = await authorize(evidence);
        const verify = async () => {
          await evidence.confirmEvidence();
          requireMatch(await closed() === evidence.session.rowId && same(intent, await authorize(evidence)) &&
            clock() < Math.min(intent.expiresAt, Date.parse(evidence.session.expiresAt),
              Date.parse(evidence.revision.handleExpiresAt)));
        };
        return await recordDealEntry({ config, evidence, intent, verify, clock, read, preimage, crm,
          backend: dealBackend, readDecision: () => read(readAuthenticatedIntent),
          arm(check) { beforeWrite = check; } });
      } catch {
        throw new Error("Deal receipt held. Reconcile without replay.");
      }
    }
    return Object.freeze({ inspect, record });
  }

  async function commit(...args) {
    let claim, finalizing = false;
    try {
      requireMatch(!args.length && phase === "reviewed");
      phase = "spent";
      const evidence = await compare({ includeDecision: Boolean(setupBackend) });
      const { binding, session, revision, existing, consumption } = evidence;
      requireMatch(evidence.reviewDigest === reviewed);
      const intent = setupBackend ? evidence.intent : await authorize(evidence);
      if (policy) {
        const { requireSingleUseSetup } = require("./deal-entry-receipt");
        requireSingleUseSetup(existing, evidence.proposed);
        // Forms accepts 255 characters here. The Voice configuration accepts
        // 120. Hold the signed submission before spending the unique claim.
        const { dealUpdate } = evidence.proposed;
        requireMatch([dealUpdate.Alert_Recipient_Name, dealUpdate.Forwarding_Administrator_Name,
          dealUpdate.Rollback_Contact_Name].every(name => name.length <= 120));
      }
      const expires = () => Math.min(intent.expiresAt, Date.parse(session.expiresAt),
        Date.parse(revision.handleExpiresAt), claim ? Date.parse(claim.leaseExpiresAt) : Infinity);
      const current = (budget = 0) => requireMatch(evidence.clock() + budget < expires());
      const locked = async expected => {
        requireMatch(same(await sessions.readActiveByCrmDealId(dealId), expected) &&
          same(await sessions.readByIssueRequestKey(issueRequestKey), expected));
      };
      await locked(session);
      requireMatch(await workflow.readSubmission(binding) === null);
      current();
      const submitting = await sessions.beginSubmission(session.rowId, binding.submissionFingerprint);
      requireMatch(same(submitting, { ...session, status: "submitting", updatedAt: submitting.updatedAt,
        lastOutcome: "submitting_" + binding.submissionFingerprint }));
      await locked(submitting);
      current();
      // beginSubmission can return a matching concurrent owner. Only the
      // unique first insertion AND exclusive prefill consumption can write.
      const result = await workflow.claimSubmission(binding);
      requireMatch(result.outcome === "claimed");
      claim = result.receipt;
      const reference = { rowId: claim.rowId, leaseOwner: claim.leaseOwner };
      requireMatch(claim.attemptCount === 1 && claim.status === "processing" && claim.lastOutcome === "processing" &&
        !claim.failedAt && !claim.reconciliationRequiredAt && !claim.succeededAt &&
        claim.submissionKey === evidence.submissionKey && claim.sourceRevision === config.sourceRevision &&
        claim.sourceEnvironment === "development" && claim.prefillKey === revision.prefillKey &&
        claim.sessionRowId === session.rowId && claim.submissionFingerprint === binding.submissionFingerprint);
      const updates = evidence.updatesFor(claim);
      current();
      const consumed = await workflow.consumePrefill(consumption);
      requireMatch(same(consumed, { ...revision, status: "submitted", lastOutcome: "submitted",
        consumptionOwner: consumed.consumptionOwner, submittedAt: consumed.submittedAt, updatedAt: consumed.submittedAt }));
      async function fence(expected, receipt = claim) {
        await locked(expected);
        requireMatch(same(await workflow.readSubmission(binding), receipt) &&
          same(await workflow.readPrefillById(binding.prefillId), consumed));
        const proof = await evidence.confirmEvidence();
        requireMatch(await closed() === session.rowId && same(await authorize(evidence), intent));
        current();
        return proof;
      }
      const times = accessTimes(session);
      let finalize;
      if (setupBackend) {
        // dispatchOnce independently compares all three records both before
        // and after reservation. Never reuse the pre-lease snapshot there.
        const { dispatchIsolatedSetup, dispatchSingleUseSetup } = require("./deal-entry-receipt");
        // The final CRM and journal reads can exhaust the original claim
        // after a successful fence. Recheck at entry to each private operation,
        // including the signer and conditional append, without renewing it.
        const withinLease = operation => read(() => {
          current();
          return operation();
        });
        // One budget covers every audit, read and insert of this operation.
        // A timed-out Promise can continue, so withdraw dispatch authority too.
        const journalWrite = async operation => {
          const start = clock();
          const deadline = Math.min(start + 5000, expires(), end + 60_000);
          requireMatch(start < deadline);
          const controller = new AbortController();
          try {
            return await withOperationTimeout(() => {
              current();
              requireMatch(clock() < deadline);
              return operation(Object.freeze({ deadline, signal: controller.signal }));
            }, deadline - start, { ambiguous: true });
          } finally {
            controller.abort();
          }
        };
        const dispatch = policy ? dispatchSingleUseSetup : dispatchIsolatedSetup;
        finalize = await dispatch({ config, evidence, intent, clock, read: withinLease, preimage, crm,
          backend: setupBackend, policy, journalWrite, leaseDeadline: expires(), verify: () => fence(submitting),
          verifyLineage: () => verifyLineage(withinLease, Date.parse(session.issuedAt)),
          requireDispatchBudget: () => current(config.outboundTimeoutMs),
          arm(check, prepare) { beforeWrite = check; prepareDispatch = prepare; } },
        updates, times);
      } else {
        evidence.context(await preimage());
        beforeWrite = () => fence(submitting);
        // Compare the two deferred timestamps against the verified session.
        const baseline = { ...existing, deal: { ...existing.deal, ...times } };
        try {
          const outcome = await crm.updateForm2Composite(baseline,
            { ...updates, dealUpdate: { ...updates.dealUpdate, ...times } });
          requireMatch(outcome.replayed === false);
        } finally {
          beforeWrite = undefined;
        }
      }
      await fence(submitting);
      const submitted = await sessions.markSubmitted(session.rowId, binding.submissionFingerprint);
      requireMatch(same(submitted, { ...submitting, status: "submitted", lastOutcome: "submitted",
        submittedAt: submitted.submittedAt, updatedAt: submitted.submittedAt }));
      await fence(submitted);
      // Never overwrite a possibly committed success with a compensating
      // failure. A lost response here requires independent reconciliation.
      finalizing = true;
      const success = policy ? await workflow.markPrivateSubmissionCommitted(reference)
        : await workflow.markSubmissionSucceeded(reference);
      const terminal = policy ? PRIVATE_COMMIT : { status: "succeeded", lastOutcome: "succeeded" };
      requireMatch(same(success, { ...claim, ...terminal,
        succeededAt: success.succeededAt, updatedAt: success.succeededAt }) &&
        same(await workflow.readSubmission(binding), success));
      if (setupBackend) return await finalize({ submission: success, session: submitted, prefill: consumed,
        confirm: () => fence(submitted, success) });
      return Object.freeze({ result: "submitted_verified", authorized: false });
    } catch {
      if (claim && !finalizing) {
        try {
          await workflow.markSubmissionReconciliationRequired(
            { rowId: claim.rowId, leaseOwner: claim.leaseOwner }, "private_review_held");
        } catch {
          // A missing hold acknowledgment is also terminal for this operator.
        }
      }
      throw new Error("Private commit held. Reconcile before proceeding.");
    }
  }

  const { capture, ...preparation } = source.preparation;
  preparation.capture = async () => {
    const result = await capture();
    phase = "captured";
    return result;
  };
  if (policy) {
    for (const [name, operation] of Object.entries(preparation)) {
      preparation[name] = async (...args) => {
        try {
          requireMatch(phase === "preparing");
          await policy.confirm();
          return await operation(...args);
        } catch {
          phase = "spent";
          throw new Error("Single-use preparation held. Reconcile before proceeding.");
        }
      };
    }
  }
  return Object.freeze({ preparation: Object.freeze(preparation), inspect, commit });
}

module.exports = { createPrivateReviewer, prepareDealReview, createDealReviewer, createIsolatedReviewer,
  createSingleUseReviewer };
