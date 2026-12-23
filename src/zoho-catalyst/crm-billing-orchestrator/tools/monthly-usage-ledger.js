"use strict";

const { createHash } = require("node:crypto");
const { isDeepStrictEqual } = require("node:util");
const { previewUsageAllowancePeriod } = require("./preview-usage-period");
const { freeze } = require("./usage-allowance-scenario");
const { validReviewOwner, validEntry, timestamp: time, evidenceKey: id } = require("./billing-review-scope");
const { reconcileBillingLink } = require("../functions/crm_billing_orchestrator/lib/billing-link-reconciliation");

const digest = (...parts) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const monthKey = (subscription, startMs) => digest(subscription, startMs);

// Use the exact keys used by invoice_history and usage_months. A pending
// base can precede its allowance, so deriving its key must not create one.
function invoiceDocumentKeys({ scope, invoiceKey, subscriptionKey, agreementRef, basePeriod, usagePeriod }) {
  const subscription = digest(scope.billingOrganizationId, subscriptionKey);
  return {
    invoice: digest(scope.billingOrganizationId, invoiceKey),
    base: monthKey(subscription, basePeriod.startMs),
    usage: usagePeriod === null ? null : monthKey(subscription, usagePeriod.startMs),
    owner: digest(scope.billingOrganizationId, scope.clientId, scope.locationKey, agreementRef)
  };
}

const disabled = { invoiceReview: "pending", postingCapability: false, paidExecutionEligible: false,
  billingAuthority: false, automaticBilling: false, resubmit: false, billableMinutes: null, chargeMinor: null };

class ReviewHold extends Error {}
function requireEvidence(condition, reason) {
  if (!condition) throw new ReviewHold(reason);
}

function held(reason) {
  return freeze({ ...disabled, status: "reconciliation_required", holds: [reason] });
}

function reviewTransaction(db, operation, { readOnly = false } = {}) {
  try {
    db.exec(readOnly ? "BEGIN" : "BEGIN IMMEDIATE");
  } catch (error) {
    // Another process may own this file. Never treat a lock as a duplicate.
    if (error.code !== "ERR_SQLITE_ERROR" || ![5, 6].includes(error.errcode)) throw error;
    return held("ledger_busy");
  }
  let retainedEnd = false;
  try {
    const result = operation(readOnly ? null : () => {
      // The independently verified cancellation must survive a usage hold.
      // At this point no allowance, usage or invoice record has been touched.
      db.exec("SAVEPOINT verified_end");
      retainedEnd = true;
    });
    db.exec("COMMIT");
    return freeze({ ...disabled, ...result });
  } catch (error) {
    if (!(error instanceof ReviewHold)) throw error;
    if (retainedEnd) db.exec("ROLLBACK TO verified_end; COMMIT");
    return held(error.message);
  } finally {
    if (db.isTransaction) db.exec("ROLLBACK");
  }
}

function verifyMonth(scope, scenario, mapping, snapshot, preview, observedAtMs) {
  const { startMs, endMs } = scenario.period;
  requireEvidence(time(startMs) && time(endMs) && time(observedAtMs) && observedAtMs >= startMs
    && isDeepStrictEqual(mapping?.allowancePeriod, scenario.period)
    && mapping.policyReviewVersion === preview.policyReviewVersion, "original_period_or_terms_unverified");
  const relationship = reconcileBillingLink({ scope, snapshot, attribution: { kind: "historical", mapping,
    startedAt: new Date(startMs).toISOString(), endedAt: new Date(endMs).toISOString() } });
  requireEvidence(relationship.status === "verified", relationship.holds[0]);
  const link = relationship.link;
  requireEvidence(isDeepStrictEqual(snapshot.crm.scope, scope)
    && isDeepStrictEqual(snapshot.billing.scope, scope) && mapping.locationKey === scope.locationKey
    && scenario.scope.accountKey === scope.crmAccountId
    && scenario.scope.subscriptionKey === link.billingSubscriptionId
    && scenario.scope.configurationVersion === scope.configurationVersion, "source_scope_conflict");
  const service = snapshot.service;
  requireEvidence(service?.engagementType === "paid_service" && isDeepStrictEqual(service.scope, scope)
    && ["direct_paid", "reviewed_free_test"].includes(service.origin)
    && service.subscriptionKey === link.billingSubscriptionId
    && service.termsVersion === preview.commercialTermsVersion
    && service.policyReviewVersion === mapping.policyReviewVersion
    && id(service.activationReference) && service.activationReference === mapping.activationReference
    && time(service.acceptedAtMs) && time(service.startedAtMs)
    && service.acceptedAtMs <= service.startedAtMs && service.startedAtMs <= startMs,
  "paid_service_unverified");
  const { entry } = snapshot;
  requireEvidence(validEntry(entry, scope, service.acceptedAtMs)
    && entry.kind === service.origin && entry.evidenceKey === service.entryEvidenceKey,
  "entry_evidence_invalid");
  if (Object.hasOwn(service, "paidAcceptanceId")) {
    const accepted = Object.getOwnPropertyDescriptor(service, "paidAcceptanceId");
    requireEvidence(accepted.enumerable && id(accepted.value)
      && new Set([accepted.value, entry.evidenceKey, service.activationReference, service.subscriptionKey]).size === 4,
    "paid_service_unverified");
  }
  const sameAcceptance = row => !Object.hasOwn(row, "paidAcceptanceId") || (Object.hasOwn(service, "paidAcceptanceId")
    && row.paidAcceptanceId === service.paidAcceptanceId);
  requireEvidence(sameAcceptance(mapping) && sameAcceptance(snapshot.billing.subscription), "subscription_read_conflict");
  // Validate the end independently of whether this particular allowance
  // period was fully covered. Even a partial period can prove cancellation.
  const { status, cancellationAtMs, termChangeAtMs } = snapshot.billing.subscription;
  requireEvidence((status === "active" && cancellationAtMs === null)
    || (status === "canceled" && time(cancellationAtMs) && cancellationAtMs >= service.startedAtMs
      && cancellationAtMs <= observedAtMs),
  "cancellation_or_subscription_unresolved");
  requireEvidence(termChangeAtMs === null || (time(termChangeAtMs)
    && (termChangeAtMs <= startMs || termChangeAtMs >= endMs)), "mid_cycle_terms_review");
  // Identity-only lists are sufficient. If a list includes lifecycle evidence
  // it cannot contradict the independently read subscription detail.
  for (const page of snapshot.billing.subscriptionPages) {
    for (const item of page.items) {
      if (item.referenceId !== mapping.subscriptionReference) continue;
      requireEvidence(sameAcceptance(item) && ["status", "cancellationAtMs", "termChangeAtMs"].every(key =>
        !Object.hasOwn(item, key) || item[key] === snapshot.billing.subscription[key]), "subscription_read_conflict");
    }
  }
  requireEvidence(!preview.allowanceScenario.holds.includes("monthly_allowance_window_unresolved"),
    "monthly_allowance_window_unresolved");
  return link;
}

// The trusted projection supplies opaque references, never raw carrier IDs.
// Legacy synthetic snapshots have no carrier references.
function carrierReference(row, field) {
  if (!row || !(field in Object(row))) return null;
  const { value, enumerable } = Object.getOwnPropertyDescriptor(row, field) ?? {};
  requireEvidence(enumerable && typeof value === "string" && /^[a-f0-9]{64}$/.test(value),
    "carrier_parent_unverified");
  return value;
}

function sessionIndex(voice, scope, scenario, service, account) {
  requireEvidence(voice?.complete === true && isDeepStrictEqual(voice.scope, scope)
    && voice.activationReference === service.activationReference
    && voice.subscriptionKey === service.subscriptionKey && voice.revision === scenario.snapshot.revision
    && Array.isArray(voice.sessions) && voice.sessions.length <= 10000, "session_snapshot_unverified");
  requireEvidence(!Object.hasOwn(voice, "carrierParentKey") && !Object.hasOwn(voice, "carrierLegsKey"),
    "carrier_parent_unverified");
  const sessions = new Map();
  for (const session of voice.sessions) {
    requireEvidence(id(session?.callKey) && id(session.sessionKey), "session_link_invalid");
    requireEvidence(session.engagementType === "paid_service" && isDeepStrictEqual(session.scope, scope)
      && session.activationReference === service.activationReference
      && session.subscriptionKey === service.subscriptionKey, "session_scope_conflict");
    const ref = carrierReference(session, "carrierParentKey");
    const legs = carrierReference(session, "carrierLegsKey");
    requireEvidence(!Object.hasOwn(session, "carrierAccountKey") && !Object.hasOwn(session, "carrierRead")
      && (ref === null) === (account === null) && (legs === null) === (account === null),
      "carrier_parent_unverified");
    const parent = ref && digest("carrier-parent-v1", account, ref);
    const prior = sessions.get(session.callKey);
    requireEvidence(!prior || isDeepStrictEqual(prior.session, session), "session_link_conflict");
    sessions.set(session.callKey, { session, parent });
  }
  return sessions;
}

// The normalized session and carrier clocks corroborate one logical call.
// Provider-rounded usage cannot substitute for either endpoint, extend a
// call through human handoff or supply customer minutes.
function verifySession(session, row, observedAtMs, activatedAtMs) {
  requireEvidence(session && session.version === row.version && session.finalUsageVerified === true
    && Number.isSafeInteger(session.supplierSeconds) && session.supplierSeconds > 0, "session_usage_unverified");
  const { carrierConnectedAtMs, carrierEndedAtMs, noticeCompletedAtMs, consentAtMs,
    connectedAtMs, closedAtMs, handoffAtMs } = session;
  requireEvidence([carrierConnectedAtMs, carrierEndedAtMs, noticeCompletedAtMs,
    consentAtMs, connectedAtMs, closedAtMs].every(time)
    // A new paid activation cannot take over a call already in progress.
    // An existing paid call may cross the allowance boundary before AI connects.
    && activatedAtMs <= carrierConnectedAtMs
    && carrierConnectedAtMs < noticeCompletedAtMs && noticeCompletedAtMs <= consentAtMs
    && consentAtMs <= connectedAtMs && connectedAtMs < closedAtMs
    && closedAtMs <= carrierEndedAtMs && carrierEndedAtMs <= observedAtMs
    && (handoffAtMs === null || (time(handoffAtMs) && connectedAtMs < handoffAtMs
      && handoffAtMs <= carrierEndedAtMs)), "connection_time_unverified");
  const end = Math.min(closedAtMs, handoffAtMs ?? closedAtMs);
  requireEvidence(row.startMs === connectedAtMs && row.endMs === end
    && row.durationMs === end - connectedAtMs, "connection_time_conflict");
  // Supplier session seconds can include setup and finalization. Allow
  // whole-second precision but never accept a shorter conversation or
  // more than the entire carrier interval as corroborating final usage.
  requireEvidence(session.supplierSeconds >= Math.floor(row.durationMs / 1000)
    && session.supplierSeconds <= Math.ceil((carrierEndedAtMs - carrierConnectedAtMs) / 1000),
  "session_usage_conflict");
  return digest(session.sessionKey, carrierConnectedAtMs, carrierEndedAtMs, noticeCompletedAtMs, consentAtMs,
    connectedAtMs, closedAtMs, handoffAtMs, session.supplierSeconds,
    ...(session.carrierLegsKey ? [session.carrierLegsKey] : []));
}

function monthlyVoiceScenario(preview) {
  const terms = preview.commercialTermsPreview;
  const durationMs = preview.knownStartedCallDurationMsSubtotal;
  const minutes = durationMs % 60_000 === 0 ? durationMs / 60_000 : null;
  const excess = minutes === null ? null : Math.max(0, minutes - terms.includedVoiceMinutes);
  const amount = excess === null || terms.basePeriodMonths !== 1 ? null
    : BigInt(terms.baseChargeMinor) + BigInt(excess) * BigInt(terms.voiceOverageMinorPerMinute);
  requireEvidence(amount === null || amount <= BigInt(Number.MAX_SAFE_INTEGER), "amount_exceeds_safe_integer");
  // Limits are comparable in milliseconds without choosing any rounding rule.
  const allowance = BigInt(terms.includedVoiceMinutes) * 60_000n;
  const warning = BigInt(durationMs) > allowance ? "allowance_exceeded"
    : BigInt(durationMs) === allowance ? "allowance_reached" : null;
  return { durationMs, minutes, excessMinutes: excess, warning,
    basePlusVoiceMinor: amount === null ? null : Number(amount) };
}

/** Caller owns one local SQLite database, including across process restarts.
 * Only opaque identities, quantities and immutable review history are persisted.
 * No submission, pricing approval, invoice mutation or payment interface exists.
 */
function createMonthlyUsageLedger(db, owner) {
  if (!validReviewOwner(owner)) {
    throw new TypeError("Development TEST owner required");
  }
  // Never backfill an independently observed invoice customer from the
  // expected owner, infer a historical usage owner from today's reservation
  // or assume a missing end register means active service.
  // Preserve older files unchanged for independent reconciliation.
  const columns = db.prepare("PRAGMA table_info(allowance_owners)").all();
  const months = db.prepare("PRAGMA table_info(usage_months)").all();
  const ends = db.prepare("PRAGMA table_info(activation_ends)").all();
  const invoices = db.prepare("PRAGMA table_info(invoice_history)").all();
  const history = db.prepare("PRAGMA table_info(usage_history)").all();
  const required = (fields, keys) => keys.every(key => fields.some(column => column.name === key && column.notnull));
  const existing = [columns, months, ends, invoices, history].some(fields => fields.length);
  if (existing && (!required(columns, ["location"]) || !required(history, ["owner_binding"])
    || !required(months, ["activation", "provenance"])
    || !invoices.some(column => column.name === "customer" && column.type === "TEXT")
    || !required(ends, ["activation", "subscription", "provenance", "ended_ms"]))) {
    throw new TypeError("Prior ledger requires independent ownership reconciliation");
  }
  const scope = Object.freeze({ ...owner });
  const company = digest(scope.billingOrganizationId, scope.clientId, scope.crmAccountId);
  const location = digest(scope.billingOrganizationId, scope.clientId, scope.locationKey);
  const binding = digest(company, location, scope.crmDealId, scope.deploymentId,
    scope.configurationVersionId, scope.configurationVersion);
  const deal = digest(scope.billingOrganizationId, scope.crmDealId);
  const deployment = digest(scope.billingOrganizationId, scope.deploymentId);
  const subscriptionKey = key => digest(scope.billingOrganizationId, key);
  // Exclude invoice, observation, terms, version and period. Reassignment of an
  // existing source event within this organization is a conflict, not new usage.
  const usageKey = (kind, key) => digest("usage-v1", scope.billingOrganizationId, kind, key);
  db.exec(`
    CREATE TABLE IF NOT EXISTS usage_months (
      month TEXT PRIMARY KEY, subscription TEXT NOT NULL, company TEXT NOT NULL,
      customer TEXT NOT NULL, binding TEXT NOT NULL, terms TEXT NOT NULL,
      start_ms INTEGER NOT NULL, end_ms INTEGER NOT NULL,
      activation TEXT NOT NULL, provenance TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS usage_windows ON usage_months(subscription, start_ms, end_ms);
    CREATE INDEX IF NOT EXISTS activation_history ON usage_months(activation, provenance);
    CREATE INDEX IF NOT EXISTS customer_owners ON usage_months(customer, company);
    CREATE TABLE IF NOT EXISTS activation_ends (
      activation TEXT PRIMARY KEY NOT NULL, subscription TEXT UNIQUE NOT NULL,
      provenance TEXT NOT NULL, ended_ms INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS allowance_owners (
      month TEXT PRIMARY KEY REFERENCES usage_months(month), deal TEXT NOT NULL,
      deployment TEXT NOT NULL, reference TEXT NOT NULL, location TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS session_owners (
      usage TEXT PRIMARY KEY, session TEXT UNIQUE NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS usage_snapshots (
      month TEXT NOT NULL REFERENCES usage_months(month), kind TEXT NOT NULL, revision TEXT NOT NULL,
      fingerprint TEXT NOT NULL, observed_ms INTEGER NOT NULL, PRIMARY KEY (month, kind, revision)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS unposted_usage_previews (
      month TEXT NOT NULL REFERENCES usage_months(month), revision TEXT NOT NULL,
      proof TEXT NOT NULL, PRIMARY KEY (month, revision)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS reviewed_invoice_documents (
      invoice TEXT PRIMARY KEY, base_month TEXT UNIQUE NOT NULL, owner TEXT NOT NULL,
      usage_month TEXT UNIQUE REFERENCES usage_months(month),
      CHECK (usage_month IS NULL OR usage_month <> base_month)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS usage_history (
      usage TEXT NOT NULL, version INTEGER NOT NULL, month TEXT NOT NULL REFERENCES usage_months(month),
      kind TEXT NOT NULL, occurred_ms INTEGER NOT NULL, quantity INTEGER NOT NULL,
      fingerprint TEXT NOT NULL, observed_ms INTEGER NOT NULL, correction TEXT UNIQUE, owner_binding TEXT NOT NULL,
      PRIMARY KEY (usage, version)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS usage_by_month ON usage_history(month);
    CREATE TABLE IF NOT EXISTS invoice_history (
      usage TEXT NOT NULL, sequence INTEGER NOT NULL, version INTEGER NOT NULL,
      state TEXT NOT NULL, provider_usage TEXT, invoice TEXT, observed_ms INTEGER NOT NULL,
      customer TEXT CHECK ((state = 'lost_response') = (customer IS NULL)),
      PRIMARY KEY (usage, sequence), FOREIGN KEY (usage, version) REFERENCES usage_history(usage, version)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS provider_usage ON invoice_history(provider_usage);
    CREATE INDEX IF NOT EXISTS invoice_links ON invoice_history(invoice);
  `);

  const latest = db.prepare("SELECT * FROM usage_history WHERE usage = ? ORDER BY version DESC LIMIT 1");
  const claimSession = db.prepare("INSERT INTO session_owners VALUES (?, ?) ON CONFLICT DO NOTHING");
  const sessionOwner = db.prepare("SELECT session FROM session_owners WHERE usage = ?");
  // Check inside the transaction. Another connection may have registered
  // the first covered call since this ledger was opened. Legacy and read-only
  // reviews never initialize or backfill carrier ownership.
  const parentTables = db.prepare(`SELECT COUNT(*) AS count FROM sqlite_schema WHERE type='table'
    AND name IN ('carrier_activation_accounts', 'carrier_parent_owners')`);
  function parentOwners(create = false) {
    const { count } = parentTables.get();
    requireEvidence(count !== 1, "carrier_parent_owner_conflict");
    if (!count) {
      if (!create) return null;
      db.exec(`CREATE TABLE carrier_activation_accounts (activation TEXT PRIMARY KEY, account TEXT NOT NULL) STRICT;
        CREATE TABLE carrier_parent_owners (usage TEXT PRIMARY KEY, parent TEXT UNIQUE NOT NULL) STRICT;`);
    }
    return { read: db.prepare("SELECT parent FROM carrier_parent_owners WHERE usage = ?"),
      accountForMonth: db.prepare(`SELECT account FROM carrier_activation_accounts a
        JOIN usage_months m ON m.activation = a.activation WHERE m.month = ?`),
      claim: create && db.prepare("INSERT INTO carrier_parent_owners VALUES (?, ?) ON CONFLICT DO NOTHING") };
  }
  const allowanceOwner = db.prepare(`SELECT reference FROM allowance_owners
    WHERE month = ? AND deal = ? AND deployment = ? AND location = ?`);
  const conflictingOwner = db.prepare(`SELECT 1 FROM usage_history
    WHERE usage = ? AND (month <> ? OR kind <> ? OR owner_binding <> ?) LIMIT 1`);
  const invoiceHead = db.prepare("SELECT * FROM invoice_history WHERE usage = ? ORDER BY sequence DESC LIMIT 1");
  const reviewedDocument = db.prepare("SELECT base_month, usage_month FROM reviewed_invoice_documents WHERE invoice=?");
  const usageDocument = db.prepare("SELECT invoice FROM reviewed_invoice_documents WHERE usage_month=?");
  const baseDocument = db.prepare("SELECT invoice FROM reviewed_invoice_documents WHERE base_month=?");
  const customerConflict = db.prepare(`SELECT 1 FROM invoice_history i
    LEFT JOIN usage_history u ON u.usage = i.usage AND u.version = i.version
    LEFT JOIN usage_months m ON m.month = u.month
    WHERE i.usage = ? AND (m.customer IS NULL OR
      i.customer IS NOT CASE WHEN i.state = 'lost_response' THEN NULL ELSE m.customer END) LIMIT 1`);
  const append = db.prepare("INSERT INTO usage_history VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  const retired = db.prepare("SELECT 1 FROM invoice_history WHERE invoice = ? AND state = 'void_pending'");
  const linkedRetirements = db.prepare(`SELECT h.invoice FROM invoice_history h
    WHERE h.usage = ? AND h.state IN ('invoiced','corrected') AND EXISTS
      (SELECT 1 FROM invoice_history v WHERE v.invoice = h.invoice AND v.state = 'void_pending')`);
  const members = db.prepare(`SELECT usage FROM invoice_history
    WHERE invoice = ? AND state IN ('invoiced','corrected')`);
  const conflictingReplacement = db.prepare(`SELECT 1 FROM invoice_history v JOIN invoice_history r
    ON r.usage = v.usage AND r.sequence = v.sequence + 1
    WHERE v.invoice = ? AND v.state = 'void_pending' AND r.state = 'corrected' AND r.invoice <> ?`);

  // A later correction cannot establish who owned an earlier observation.
  // Recheck the chain before using it for a replay, month or shared void.
  function lastInvoice(usage) {
    const row = invoiceHead.get(usage);
    if (row) requireEvidence(!customerConflict.get(usage), "invoice_customer_conflict");
    return row;
  }

  // A verified void retires the invoice, not just the line on which it was
  // observed. Derive the hold from durable history without inventing readbacks
  // for sibling lines. Recheck after all usage corrections in this transaction.
  function aligned(invoice) {
    let replacement;
    let complete = true;
    const parents = parentOwners();
    for (const { usage } of members.iterate(invoice)) {
      const current = lastInvoice(usage);
      const row = latest.get(usage);
      // A pending sibling cannot hide lost ownership on another line.
      verifyRetainedOwner(row, parents);
      if (current.state !== "corrected" || current.version !== row.version
        || retired.get(current.invoice) || (replacement && replacement !== current.invoice)) complete = false;
      replacement = current.invoice;
    }
    return complete && Boolean(replacement);
  }

  function heldByVoid(usage, checked = new Map()) {
    for (const { invoice } of linkedRetirements.iterate(usage)) {
      if (!checked.has(invoice)) checked.set(invoice, aligned(invoice));
      if (!checked.get(invoice)) return true;
    }
    return false;
  }

  function verifiedEnd(subscription, activation, provenance) {
    const rows = db.prepare("SELECT * FROM activation_ends WHERE subscription = ? OR activation = ? LIMIT 2")
      .all(subscription, activation);
    if (!rows.length) return null;
    const [saved] = rows;
    requireEvidence(rows.length === 1 && saved.subscription === subscription && saved.activation === activation
      && saved.provenance === provenance && time(saved.ended_ms), "activation_history_conflict");
    return saved.ended_ms;
  }

  function retainedReference(month) {
    const row = allowanceOwner.get(month, deal, deployment, location);
    requireEvidence(row, "allowance_owner_conflict");
    return row.reference;
  }

  // Corrections can change quantities, never the allowance or original session.
  // Invoice events carry neither owner. Compare the retained pair with every
  // revision before reserving a provider key or acknowledging a replay.
  function usageOwner(usage, kind, month, reference, session, parent, account) {
    const proof = digest("usage-owner-v1", binding, month, usage, kind, reference, session,
      ...(parent ? [account, parent] : []));
    requireEvidence(!conflictingOwner.get(usage, month, kind, proof), "usage_owner_conflict");
    return proof;
  }

  function verifyRetainedOwner(row, parents = parentOwners()) {
    requireEvidence(row && ["voice", "sms"].includes(row.kind), "invoice_usage_unverified");
    const reference = retainedReference(row.month);
    const session = sessionOwner.get(row.usage);
    requireEvidence(Boolean(session) === (row.kind === "voice"), "session_owner_conflict");
    const parent = parents?.read.get(row.usage)?.parent ?? null;
    const account = parent && parents.accountForMonth.get(row.month)?.account;
    usageOwner(row.usage, row.kind, row.month, reference, session?.session ?? null, parent, account);
  }

  // A following base can be proposed before its first usage read. Share
  // the conflict checks without claiming a month, carrier or allowance.
  function inspectMonth(link, batch) {
    const { scenario: { period }, mapping, snapshot: { service, entry } } = batch;
    const subscription = subscriptionKey(link.billingSubscriptionId);
    const { startMs, endMs } = period;
    const month = monthKey(subscription, startMs);
    const reference = mapping.subscriptionReference;
    const terms = digest(mapping.policyReviewVersion, reference, mapping.evidenceReference);
    const customer = digest(scope.billingOrganizationId, link.billingCustomerId);
    // Monthly terms and usage may change. A single activation always points
    // to the original customer, location, entry decision and paid acceptance.
    const activation = digest(scope.billingOrganizationId, service.activationReference);
    // Preserve original fingerprints for earlier records. An activation
    // with distinct paid acceptance cannot drop or replace that ID.
    // Record each month's observed terms separately so a conflicting
    // renewal remains visible, even after a later, apparently correct read.
    const accepted = Object.hasOwn(service, "paidAcceptanceId") ? [service.paidAcceptanceId] : [];
    const provenance = digest(subscription, reference, customer, company, location, deal,
      entry.kind, entry.evidenceKey, entry.approvedAtMs ?? entry.reviewedAtMs, entry.completedAtMs ?? null,
      service.acceptedAtMs, service.startedAtMs, ...accepted);
    requireEvidence(!db.prepare("SELECT 1 FROM usage_months WHERE customer = ? AND company <> ?")
      .get(customer, company), "customer_owner_conflict");
    const overlaps = db.prepare(`SELECT * FROM usage_months WHERE subscription = ?
      AND (customer <> ? OR (start_ms < ? AND end_ms > ?)) LIMIT 2`).all(subscription, customer, endMs, startMs);
    requireEvidence(overlaps.length <= 1, "month_binding_conflict");
    const [prior] = overlaps;
    if (prior) {
      requireEvidence(prior.customer === customer && prior.binding === binding && prior.month === month
        && prior.start_ms === startMs && prior.end_ms === endMs && prior.terms === terms && prior.activation === activation,
      "month_binding_conflict");
    }
    // A replacement activation also needs independent review. Otherwise a
    // changed reference could silently move a subscription to another site.
    requireEvidence(!db.prepare(`SELECT 1 FROM usage_months
      WHERE (activation = ? AND provenance <> ?) OR (subscription = ? AND activation <> ?)`)
      .get(activation, provenance, subscription, activation), "activation_history_conflict");
    // Mutable subscription IDs and configuration revisions cannot reset an
    // overlapping allowance, even across a new Deal for the same location.
    const referenceKey = digest(scope.billingOrganizationId, reference);
    requireEvidence(!db.prepare(`SELECT 1 FROM usage_months m LEFT JOIN allowance_owners o USING (month)
      WHERE m.subscription <> ? AND m.start_ms < ? AND m.end_ms > ?
        AND (o.month IS NULL OR o.deal = ? OR o.deployment = ? OR o.reference = ? OR o.location = ?)`)
      .get(subscription, endMs, startMs, deal, deployment, referenceKey, location), "subscription_replacement_unverified");
    if (prior) {
      // An orphaned or contradictory owner is not a fresh assignment.
      requireEvidence(retainedReference(month) === referenceKey, "allowance_owner_conflict");
    }
    const saved = verifiedEnd(subscription, activation, provenance);
    return { month, prior, referenceKey, subscription, activation, provenance, customer, terms, startMs, endMs, saved };
  }

  function bindMonth(link, batch, retainEnd) {
    const { snapshot: { billing }, observedAtMs } = batch;
    const { month, prior, referenceKey, subscription, activation, provenance, customer, terms, startMs, endMs, saved }
      = inspectMonth(link, batch);
    const { cancellationAtMs } = billing.subscription;
    // Only ordinary usage review may register ownership or independently
    // retain a cancellation. Comparing an invoice is strictly observational.
    if (!retainEnd) requireEvidence(prior && (cancellationAtMs === null || saved !== null),
      "invoice_month_unverified");
    if (saved !== null) {
      // A delayed active observation from before the end can describe a
      // covered month. No new observation can erase or move the verified end.
      requireEvidence(cancellationAtMs === saved || (cancellationAtMs === null && observedAtMs < saved),
        "cancellation_history_conflict");
    } else if (cancellationAtMs !== null) {
      db.prepare("INSERT INTO activation_ends VALUES (?, ?, ?, ?)")
        .run(activation, subscription, provenance, cancellationAtMs);
      retainEnd();
    }
    const end = saved ?? cancellationAtMs;
    requireEvidence(end === null || endMs <= end, "cancellation_or_subscription_unresolved");
    // Pin coverage once per paid activation, after retaining any verified
    // cancellation. A later month cannot opt out or backfill old evidence.
    const account = carrierReference(batch.snapshot.voice, "carrierAccountKey");
    const parents = parentOwners(Boolean(retainEnd && account));
    const recorded = parents && db.prepare("SELECT account FROM carrier_activation_accounts WHERE activation = ?")
      .get(activation);
    if (retainEnd && account && !recorded) {
      requireEvidence(!db.prepare("SELECT 1 FROM usage_months WHERE activation = ?").get(activation),
        "activation_history_conflict");
      db.prepare("INSERT INTO carrier_activation_accounts VALUES (?, ?)").run(activation, account);
    } else requireEvidence((recorded?.account ?? null) === account, "activation_history_conflict");
    if (!prior) {
      db.prepare("INSERT INTO usage_months VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(month, subscription, company, customer, binding, terms, startMs, endMs, activation, provenance);
      db.prepare("INSERT INTO allowance_owners VALUES (?, ?, ?, ?, ?)").run(month, deal, deployment, referenceKey, location);
    }
    return { month, referenceKey, account, parents, retainedEnd: end };
  }

  function bindSnapshot(month, kind, revision, rows, observedAtMs, existingOnly) {
    const fingerprint = digest([...new Set(rows)].sort());
    if (existingOnly) {
      // An invoice comparison must not advance the source watermark or
      // register new usage under a snapshot that has not been reviewed.
      requireEvidence(db.prepare(`SELECT 1 FROM usage_snapshots
        WHERE month = ? AND kind = ? AND revision = ? AND fingerprint = ? AND observed_ms = ?`)
        .get(month, kind, revision, fingerprint, observedAtMs), "snapshot_revision_conflict");
      return;
    }
    // Advance even on an identical read. The original usage timestamps stay
    // immutable, and both sources roll back if either fingerprint conflicts.
    const saved = db.prepare(`INSERT INTO usage_snapshots VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(month, kind, revision) DO UPDATE SET observed_ms = MAX(observed_ms, excluded.observed_ms)
      WHERE fingerprint = excluded.fingerprint`).run(month, kind, revision, fingerprint, observedAtMs);
    requireEvidence(saved.changes === 1, "snapshot_revision_conflict");
  }

  function reviewMonth(batch) {
    return reviewPeriod(batch, null);
  }

  // Compare only an already observed invoice. Every current usage revision
  // must belong to that document, even when the monthly total is unchanged.
  function reviewInvoicedMonth(batch, invoiceKey, voidedKeys) {
    if (!id(invoiceKey) || !Array.isArray(voidedKeys) || !voidedKeys.every(id)
      || new Set(voidedKeys).size !== voidedKeys.length) return held("invoice_observation_invalid");
    const key = value => digest(scope.billingOrganizationId, value);
    return reviewPeriod(batch, { current: key(invoiceKey), voided: new Set(voidedKeys.map(key)) });
  }

  // An idle month has no usage line on which to observe an invoice. The
  // proposed key is only a conflict check and is never reserved or matched.
  function reviewEmptyMonth(batch, invoiceKey) {
    if (!id(invoiceKey)) return held("invoice_observation_invalid");
    return reviewPeriod(batch, { proposed: digest(scope.billingOrganizationId, invoiceKey) });
  }

  // A manually reviewed pending document can carry closed-period usage,
  // including the first period. This is a comparison before any submission.
  // It cannot mark usage invoiced, reserve a key or acknowledge a lost write.
  function reviewUnpostedMonth(batch, invoiceKey, listed, following) {
    if (!id(invoiceKey) || (listed !== undefined && (!id(listed?.revision)
      || !Number.isSafeInteger(listed.overageMinor) || listed.overageMinor < 0))) {
      return held("invoice_observation_invalid");
    }
    return reviewPeriod(batch, { unposted: digest(scope.billingOrganizationId, invoiceKey), listed, following });
  }

  // The initial metered invoice covers the plan at activation. Even a
  // matching total cannot assign later usage to that document.
  function reviewInitialBase(batch, invoiceKey) {
    if (!id(invoiceKey)) return held("invoice_observation_invalid");
    return reviewPeriod(batch, { initial: digest(scope.billingOrganizationId, invoiceKey) });
  }

  function reviewPeriod(batch, expectedInvoice) {
    const { scenario, mapping, snapshot, observedAtMs, corrections = [] } = batch ?? {};
    let preview;
    try { preview = previewUsageAllowancePeriod(scenario); }
    catch (error) {
      if (!(error instanceof TypeError)) throw error;
      return held("usage_snapshot_invalid");
    }
    const comparing = expectedInvoice !== null;
    const empty = comparing && Object.hasOwn(expectedInvoice, "proposed");
    const unposted = comparing && Object.hasOwn(expectedInvoice, "unposted");
    const initial = comparing && Object.hasOwn(expectedInvoice, "initial");
    return reviewTransaction(db, retainEnd => {
      const link = verifyMonth(scope, scenario, mapping, snapshot, preview, observedAtMs);
      const { startMs, endMs } = scenario.period;
      // Retain activation-month usage, but the first invoice needs separate
      // review whether or not the customer used any minutes.
      if (initial) requireEvidence(scenario.plan === "Launch" && scenario.frequency === "monthly"
        && snapshot.service.startedAtMs === startMs
        && preview.commercialTermsPreview.basePeriodMonths === 1, "invoice_month_unverified");
      else if (unposted) requireEvidence(scenario.plan === "Launch" && scenario.frequency === "monthly"
        && scenario.scenarioBasis === "synthetic" && !scenario.smsRecords.length && observedAtMs >= endMs
        && preview.commercialTermsPreview.basePeriodMonths === 1, "invoice_month_unverified");
      else if (comparing) requireEvidence(snapshot.service.startedAtMs < startMs && observedAtMs >= endMs,
        "invoice_month_unverified");
      const { month, referenceKey, account, parents, retainedEnd } = bindMonth(link, batch, retainEnd);
      // A historical month can still be reviewed after cancellation. Its
      // old "active" read cannot represent a pending base on that service.
      if (unposted) requireEvidence(retainedEnd === null, "cancellation_or_subscription_unresolved");
      if (unposted && expectedInvoice.following !== undefined) {
        // The agreement review has independently checked both contracts.
        // Require the next link to attest the same accepted terms as the
        // closed period. No following-period consumption enters this price.
        const next = expectedInvoice.following;
        requireEvidence(next?.scenario?.period?.startMs === endMs && next.scenario.period.endMs > endMs
          && next.scenario.plan === scenario.plan && next.scenario.frequency === scenario.frequency
          && next.scenario.scenarioBasis === "synthetic" && next.scenario.allowancePeriodMonths === 1
          && next.observedAtMs >= observedAtMs && next.observedAtMs < next.scenario.period.endMs,
        "invoice_month_unverified");
        const nextLink = verifyMonth(scope, next.scenario, next.mapping, next.snapshot, preview, next.observedAtMs);
        requireEvidence(nextLink.billingSubscriptionId === link.billingSubscriptionId
          && nextLink.billingCustomerId === link.billingCustomerId, "month_binding_conflict");
        const future = inspectMonth(nextLink, next);
        requireEvidence(future.saved === null && next.snapshot.billing.subscription.status === "active",
          "cancellation_or_subscription_unresolved");
      }
      // Keep exact intervals for review and keep the initial plan separate.
      // Two partial calls can add to a whole minute while the policy for
      // those calls is still unresolved. Never match usage on that basis.
      const comparingUsage = comparing && !initial && !empty;
      const holds = preview.allowanceScenario.holds.filter(h =>
        comparingUsage || h !== "fractional_voice_rounding_unresolved");
      requireEvidence(!holds.length, holds[0]);
      const sessions = sessionIndex(snapshot.voice, scope, scenario, snapshot.service, account);
      // A retained projection cannot be moved to another allowance or
      // re-dated to satisfy a fresh invoice comparison.
      requireEvidence(account ? isDeepStrictEqual(snapshot.voice.carrierRead, { startMs, endMs, observedAtMs })
        : !Object.hasOwn(snapshot.voice, "carrierRead"), "carrier_read_unverified");
      const monthlyVoice = monthlyVoiceScenario(preview);
      const lastRead = db.prepare("SELECT MAX(observed_ms) AS observed FROM usage_snapshots WHERE month=?")
        .get(month);
      requireEvidence((lastRead.observed ?? 0) <= observedAtMs, "incomplete_or_stale_month");
      const amendments = new Map();
      requireEvidence(Array.isArray(corrections) && corrections.length <= 20000, "invalid_correction");
      if (empty) {
        // Even zero-unit records and unattached sessions are activity.
        requireEvidence(monthlyVoice.basePlusVoiceMinor !== null
          && !scenario.records.length && !scenario.smsRecords.length && !sessions.size && !corrections.length,
        "invoice_month_unverified");
      }
      for (const change of corrections) {
        requireEvidence(["voice", "sms"].includes(change?.kind) && id(change.sourceKey)
          && id(change.correctionKey) && Number.isSafeInteger(change.previousVersion)
          && change.previousVersion > 0, "invalid_correction");
        const key = usageKey(change.kind, change.sourceKey);
        requireEvidence(!amendments.has(key), "duplicate_correction");
        amendments.set(key, change);
      }

      let added = 0, corrected = 0, late = 0;
      const seen = new Set();
      const sourceRows = { voice: [], sms: [] };
      const review = new Set();
      const observations = new Map();
      const invoiceItems = { unobserved: 0, lost_response: 0, pending: 0, invoiced: 0,
        void_pending: 0, corrected: 0 };
      function record(kind, key, row, occurred, ended, quantity) {
        requireEvidence(occurred >= startMs && occurred < endMs && ended <= endMs
          && ended <= observedAtMs, "usage_outside_original_period");
        const usage = usageKey(kind, key);
        // The v2 preview has already rejected contradictory duplicates in this snapshot.
        if (seen.has(usage)) return;
        seen.add(usage);
        const previous = latest.get(usage);
        if (comparing) requireEvidence(previous?.version === row.version, "invoice_month_unverified");
        const invoice = lastInvoice(usage);
        if (invoice) observations.set(usage, invoice);
        else invoiceItems.unobserved++;
        requireEvidence((invoice?.observed_ms ?? 0) <= observedAtMs, "incomplete_or_stale_month");
        let sessionProof = null, sessionKey = null, parent = null;
        if (kind === "voice") {
          const entry = sessions.get(key);
          const session = entry?.session;
          sessionProof = verifySession(session, row, observedAtMs, snapshot.service.startedAtMs);
          sessions.delete(key);
          sessionKey = digest("session-v1", session.sessionKey);
          parent = entry.parent;
          // Only new usage can acquire a session. A later snapshot cannot
          // reconstruct a missing owner or adopt an orphaned reservation.
          if (!previous) requireEvidence(claimSession.run(usage, sessionKey).changes === 1, "session_owner_conflict");
          if (parent && !previous) requireEvidence(parents.claim.run(usage, parent).changes === 1,
            "carrier_parent_owner_conflict");
        }
        requireEvidence((sessionOwner.get(usage)?.session ?? null) === sessionKey, "session_owner_conflict");
        requireEvidence((parents?.read.get(usage)?.parent ?? null) === parent, "carrier_parent_owner_conflict");
        const fingerprint = digest(occurred, ended, quantity, sessionProof);
        sourceRows[kind].push(digest(usage, row.version, fingerprint));
        const change = amendments.get(usage);
        amendments.delete(usage);
        const correction = change ? digest(company, change.correctionKey) : null;
        if (previous) {
          requireEvidence(previous.month === month && previous.occurred_ms === occurred,
            "original_usage_binding_conflict");
        }
        const ownership = usageOwner(usage, kind, month, referenceKey, sessionKey, parent, account);
        if (previous?.version === row.version) {
          requireEvidence(previous.fingerprint === fingerprint && (!change
            || (previous.correction === correction && change.previousVersion + 1 === row.version)),
          "conflicting_duplicate");
        } else {
          if (previous) {
            requireEvidence(previous.version === change?.previousVersion && row.version === previous.version + 1
              && previous.observed_ms <= observedAtMs, "correction_proof_required");
            corrected++;
          } else {
            requireEvidence(!change, "original_usage_missing");
            added++;
          }
          requireEvidence(!correction || !db.prepare("SELECT 1 FROM usage_history WHERE correction = ?")
            .get(correction), "correction_already_bound");
          append.run(usage, row.version, month, kind, occurred, quantity, fingerprint, observedAtMs, correction, ownership);
          if (observedAtMs >= endMs) late++;
        }
        if (invoice?.state === "lost_response") review.add("submission_unconfirmed");
        if (invoice && invoice.version !== row.version) review.add("invoice_revision_unresolved");
      }
      for (const row of scenario.records) record("voice", row.callKey, row, row.startMs, row.endMs, row.durationMs);
      requireEvidence(!sessions.size, "session_unmatched");
      for (const row of scenario.smsRecords) {
        record("sms", row.messageKey, row, row.occurredAtMs, row.occurredAtMs, row.segments);
      }
      requireEvidence(!amendments.size, "correction_target_missing");
      // A full replacement snapshot may add late usage, but cannot erase earlier
      // evidence or reset the allowance by omitting a previously observed item.
      const totals = db.prepare(`SELECT COUNT(DISTINCT usage) AS items, COUNT(*) AS revisions,
        SUM(observed_ms >= ?) AS late, COUNT(correction) AS corrections, MAX(observed_ms) AS observed
        FROM usage_history WHERE month = ?`).get(endMs, month);
      requireEvidence(totals.items === seen.size && (totals.observed ?? 0) <= observedAtMs,
        "incomplete_or_stale_month");
      bindSnapshot(month, "voice", scenario.snapshot.revision, sourceRows.voice, observedAtMs, comparing);
      bindSnapshot(month, "sms", scenario.smsSnapshot.revision, sourceRows.sms, observedAtMs, comparing);
      if (initial || empty || unposted) {
        // An unassigned document requires a single current snapshot
        // from each source. Equal timestamps cannot order competing reads.
        const { count } = db.prepare("SELECT COUNT(*) AS count FROM usage_snapshots WHERE month=? AND observed_ms=?")
          .get(month, observedAtMs);
        requireEvidence(count === 2, "snapshot_revision_conflict");
        const invoice = expectedInvoice.initial ?? expectedInvoice.proposed ?? expectedInvoice.unposted;
        requireEvidence(!db.prepare("SELECT 1 FROM invoice_history WHERE invoice = ? LIMIT 1")
          .get(invoice), "invoice_already_bound");
        // A retained initial document has no usage month. Only the following
        // document can carry the closed month's usage, never its own base month.
        const assigned = (unposted ? usageDocument : baseDocument).get(month);
        requireEvidence(!assigned || assigned.invoice === invoice, "invoice_already_bound");
        const reviewed = reviewedDocument.get(invoice);
        requireEvidence(!reviewed || (unposted ? reviewed.usage_month === month
          : reviewed.base_month === month && initial === (reviewed.usage_month === null)), "invoice_already_bound");
      }
      if (initial) {
        // Keep the first base comparison read-only and separate from the
        // allowance, usage, rounding and any later invoice observations.
        requireEvidence(!observations.size && !scenario.smsRecords.length, "invoice_month_unverified");
        return { status: "pending_invoice_review", currency: preview.currency,
          baseMinor: preview.commercialTermsPreview.baseChargeMinor, usageReview: "separate" };
      }
      const checked = new Map();
      for (const [usage, invoice] of observations) {
        if (heldByVoid(usage, checked)) {
          review.add("voided_invoice_review");
          invoiceItems.void_pending++;
        } else invoiceItems[invoice.state]++;
      }
      if (totals.late) review.add("late_usage_review");
      if (totals.corrections) review.add("usage_correction_review");
      const unresolved = review.has("submission_unconfirmed") || review.has("voided_invoice_review")
        || review.has("invoice_revision_unresolved") || monthlyVoice.minutes === null;
      // Keep a fingerprint of each complete, unsubmitted, post-close
      // illustration. A late item alone cannot explain an arbitrary delta.
      // Never reconstruct an old price from today's source or a draft total.
      function priceProof(revision, overage) {
        const row = db.prepare("SELECT fingerprint, observed_ms FROM usage_snapshots WHERE month=? AND kind='voice' AND revision=?")
          .get(month, revision);
        requireEvidence(row && row.observed_ms >= endMs && row.observed_ms <= observedAtMs,
          "usage_price_unverified");
        return digest("closed-voice-v1", month, revision, row.fingerprint, mapping.policyReviewVersion, overage);
      }
      if (!comparing && !observations.size && !unresolved && !retainedEnd && observedAtMs >= endMs
        && scenario.scenarioBasis === "synthetic" && scenario.plan === "Launch" && scenario.frequency === "monthly"
        && !scenario.smsRecords.length && !preview.allowanceScenario.holds.length) {
        const revision = scenario.snapshot.revision;
        const proof = priceProof(revision, preview.allowanceScenario.voice.overageMinor);
        db.prepare("INSERT OR IGNORE INTO unposted_usage_previews VALUES (?,?,?)").run(month, revision, proof);
        requireEvidence(db.prepare("SELECT proof FROM unposted_usage_previews WHERE month=? AND revision=?")
          .get(month, revision)?.proof === proof, "usage_price_unverified");
      }
      if (unposted) {
        // A pending observation also represents a previous attempt. The
        // manual comparison must never infer that the usage is still free.
        requireEvidence(!observations.size && !unresolved, "invoice_month_unverified");
        const { revision, overageMinor } = expectedInvoice.listed
          ?? { revision: scenario.snapshot.revision, overageMinor: preview.allowanceScenario.voice.overageMinor };
        const proof = priceProof(revision, overageMinor);
        requireEvidence(db.prepare("SELECT proof FROM unposted_usage_previews WHERE month=? AND revision=?")
          .get(month, revision)?.proof === proof, "usage_price_unverified");
      } else if (empty) {
        // An empty renewal also requires every earlier snapshot to agree.
        requireEvidence(!db.prepare("SELECT 1 FROM usage_snapshots WHERE month=? AND fingerprint <> ? LIMIT 1")
          .get(month, digest([])), "snapshot_revision_conflict");
      } else if (comparing) {
        requireEvidence(!unresolved
          && seen.size > 0 && observations.size === seen.size && Array.from(observations.values()).every(item =>
            ["invoiced", "corrected"].includes(item.state) && item.invoice === expectedInvoice.current
            && item.observed_ms >= endMs), "invoice_month_unverified");
        // A replacement must account for the same original documents on
        // every read. Never accept a different void with the same total.
        const voided = new Set();
        for (const usage of observations.keys()) {
          for (const { invoice } of linkedRetirements.iterate(usage)) voided.add(invoice);
        }
        requireEvidence(isDeepStrictEqual(voided, expectedInvoice.voided), "invoice_replacement_conflict");
      }
      return { status: unresolved ? "reconciliation_required" : "pending_invoice_review",
        ...(comparing ? { currency: preview.currency } : {}),
        period: { startMs, endMs }, added, corrected, late, invoiceItems,
        uniqueItems: totals.items, revisionCount: totals.revisions, previewRevision: preview.previewRevision,
        monthlyVoice, allowanceScenario: preview.allowanceScenario, holds: [...preview.holds, ...review] };
    }, { readOnly: comparing });
  }

  function boundUsage(event) {
    requireEvidence(isDeepStrictEqual(event.scope, scope) && ["voice", "sms"].includes(event.kind)
      && id(event.sourceKey) && id(event.subscriptionKey), "invoice_scope_conflict");
    const row = latest.get(usageKey(event.kind, event.sourceKey));
    const month = row && db.prepare("SELECT * FROM usage_months WHERE month = ?").get(row.month);
    requireEvidence(month && row.kind === event.kind && month.binding === binding
      && month.subscription === subscriptionKey(event.subscriptionKey)
      && event.period?.startMs === month.start_ms && event.period.endMs === month.end_ms,
    "invoice_usage_unverified");
    const end = verifiedEnd(month.subscription, month.activation, month.provenance);
    requireEvidence(end === null || month.end_ms <= end, "cancellation_or_subscription_unresolved");
    verifyRetainedOwner(row);
    return { row, customer: month.customer };
  }

  function observeInvoice(event) {
    return reviewTransaction(db, () => {
      requireEvidence(event && typeof event === "object", "invoice_observation_invalid");
      const { row, customer } = boundUsage(event);
      const prior = lastInvoice(row.usage);
      const { sequence, state, version, providerUsageKey, invoiceKey, observedAtMs, billingCustomerId } = event;
      requireEvidence(Number.isSafeInteger(sequence) && sequence > 0 && time(observedAtMs)
        && Number.isSafeInteger(version) && version > 0, "invoice_observation_invalid");
      const lost = state === "lost_response";
      requireEvidence(lost ? billingCustomerId == null && providerUsageKey === null && invoiceKey === null
          && event.complete === false && event.exactMatches === null && event.readback === null
        : event.readback === "independent" && event.complete === true && event.exactMatches === 1
          && id(billingCustomerId) && id(providerUsageKey)
          && (state === "pending" ? invoiceKey === null : id(invoiceKey)), "invoice_readback_required");
      // Unused provider keys alone cannot identify the customer, even on a
      // replacement invoice. Verify the independent read before reserving either key.
      const observedCustomer = lost ? null : digest(scope.billingOrganizationId, billingCustomerId);
      requireEvidence(lost || observedCustomer === customer, "invoice_customer_conflict");
      const provider = lost ? null : digest(scope.billingOrganizationId, providerUsageKey);
      const invoice = invoiceKey === null ? null : digest(scope.billingOrganizationId, invoiceKey);
      if (invoice) {
        const reviewed = reviewedDocument.get(invoice);
        requireEvidence(!reviewed || reviewed.usage_month === row.month, "invoice_already_bound");
        // A different original cannot silently replace a pending document.
        // A verified void and correction still follow the transition checks below.
        const original = usageDocument.get(row.month);
        requireEvidence(state !== "invoiced" || !original || original.invoice === invoice, "invoice_already_bound");
      }
      const existing = db.prepare("SELECT * FROM invoice_history WHERE usage = ? AND sequence = ?")
        .get(row.usage, sequence);
      if (existing) {
        requireEvidence(existing.state === state && existing.version === version && existing.customer === observedCustomer
          && existing.provider_usage === provider && existing.invoice === invoice
          && existing.observed_ms === observedAtMs, "invoice_revision_conflict");
      } else {
        // A lost response, pending line or void remains bound to the original
        // revision. Only an evidenced replacement can adopt corrected usage.
        const expectedVersion = !prior || state === "corrected" ? row.version : prior.version;
        requireEvidence(version === expectedVersion && sequence === (prior?.sequence ?? 0) + 1
          && observedAtMs >= Math.max(row.observed_ms, prior?.observed_ms ?? 0)
          && (!prior?.provider_usage || prior.provider_usage === provider), "invoice_link_conflict");
        const previous = prior?.state;
        const allowed = (!previous && lost)
          || ((!previous || previous === "lost_response") && ["pending", "invoiced"].includes(state))
          || (previous === "pending" && state === "invoiced")
          || (["invoiced", "corrected"].includes(previous) && state === "void_pending" && prior.invoice === invoice)
          || (previous === "void_pending" && state === "corrected" && prior.invoice !== invoice);
        requireEvidence(allowed, "invoice_transition_unverified");
        requireEvidence(!db.prepare("SELECT 1 FROM invoice_history WHERE provider_usage = ? AND usage <> ?")
          .get(provider, row.usage), "provider_usage_already_bound");
        if (invoice) {
          requireEvidence(!db.prepare(`SELECT 1 FROM invoice_history i JOIN usage_history u
            ON i.usage = u.usage AND i.version = u.version WHERE i.invoice = ? AND u.month <> ?`)
            .get(invoice, row.month), "invoice_already_bound");
          // A sibling may still attest its own void against the retired invoice.
          // No new original or replacement link to that invoice is admissible.
          requireEvidence(state === "void_pending" || !retired.get(invoice), "replaced_invoice_reused");
          requireEvidence(state !== "corrected" || !conflictingReplacement.get(prior.invoice, invoice),
            "invoice_replacement_conflict");
        }
        db.prepare("INSERT INTO invoice_history VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
          .run(row.usage, sequence, version, state, provider, invoice, observedAtMs, observedCustomer);
      }
      const current = lastInvoice(row.usage);
      const holds = [];
      if (heldByVoid(row.usage)) holds.push("voided_invoice_review");
      if (current.state === "lost_response") holds.push("submission_unconfirmed");
      if (current.version !== row.version) holds.push("invoice_revision_unresolved");
      return { status: holds.length ? "reconciliation_required" : "pending_invoice_review", holds,
        state: current.state, sequence: current.sequence, version: current.version, duplicate: Boolean(existing),
        usageRevisionMatches: current.version === row.version };
    });
  }

  return Object.freeze({ reviewMonth, observeInvoice, reviewInvoicedMonth, reviewEmptyMonth, reviewInitialBase,
    reviewUnpostedMonth });
}

module.exports = { createMonthlyUsageLedger, invoiceDocumentKeys };
