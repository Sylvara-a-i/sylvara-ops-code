"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { DatabaseSync } = require("node:sqlite");
const { mkdtempSync, unlinkSync, rmdirSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { installOfflineGuard } = require("../../../../revenue-desk-release/test/helpers/offline-guard");
const guard = installOfflineGuard();
const { createMonthlyUsageLedger } = require("../../../tools/monthly-usage-ledger");
const { input, call, message, january, scope } = require("./helpers-usage-allowance");
const { owner, month, session } = require("./helpers-billing-review");
test.after(() => { assert.deepEqual(guard.blocked, []); guard.restore(); });

function setup(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  return { db, ...createMonthlyUsageLedger(db, owner) };
}

function persistentLedger(t) {
  const directory = mkdtempSync(join(tmpdir(), "billing-review-"));
  const file = join(directory, "ledger.sqlite");
  let db;
  t.after(() => { if (db?.isOpen) db.close(); unlinkSync(file); rmdirSync(directory); });
  return function reopen() {
    if (db?.isOpen) db.close();
    db = new DatabaseSync(file);
    return createMonthlyUsageLedger(db, owner);
  };
}

function noncharging(result) {
  assert.equal(result.invoiceReview, "pending");
  for (const key of ["postingCapability", "automaticBilling", "billingAuthority", "resubmit",
    "paidExecutionEligible"]) assert.equal(result[key], false);
  assert.equal(result.chargeMinor, null);
  assert.equal(result.billableMinutes, null);
}

function hold(result, reason) {
  noncharging(result);
  assert.equal(result.status, "reconciliation_required");
  assert.deepEqual(result.holds, [reason]);
  assert.equal(result.allowanceScenario, undefined);
}

function invoice(sequence, state, invoiceKey = null, version = 1) {
  return { scope: { ...owner }, period: { ...january }, kind: "voice", sourceKey: "synthetic_call",
    subscriptionKey: scope.subscriptionKey, sequence, state, version, invoiceKey,
    billingCustomerId: state === "lost_response" ? null : "synthetic_customer",
    complete: state !== "lost_response", exactMatches: state === "lost_response" ? null : 1,
    observedAtMs: january.endMs + sequence * 100, readback: state === "lost_response" ? null : "independent",
    providerUsageKey: state === "lost_response" ? null : "synthetic_usage" };
}

function correction() {
  const amended = input({ voiceMinutes: 102 });
  amended.records[0].version = 2;
  amended.snapshot.revision = "c".repeat(64);
  const batch = month(amended);
  batch.corrections = [{ kind: "voice", sourceKey: "synthetic_call", previousVersion: 1,
    correctionKey: "synthetic_amendment" }];
  return batch;
}

function emptyMonth(options) {
  const scenario = input({ plan: "Launch", ...options });
  scenario.records = [];
  scenario.smsRecords = [];
  return { ...month(scenario), observedAtMs: scenario.period.endMs + 1 };
}

test("an unposted comparison reads the closed activation or renewal without claiming usage or a document", t => {
  for (const initial of [true, false]) {
    const { db, reviewMonth, reviewUnpostedMonth, reviewInvoicedMonth, observeInvoice } = setup(t);
    const scenario = input({ plan: "Launch" });
    scenario.smsRecords = [];
    const batch = month(scenario);
    // Move the greeting inside service for the activation case.
    if (initial) {
      const row = call("synthetic_call", 15 * 60000, january.startMs + 60000);
      batch.snapshot.service.startedAtMs = january.startMs;
      batch.scenario.records = [row];
      batch.snapshot.voice.sessions = [session(row)];
    }
    const check = () => reviewUnpostedMonth(batch, "new_document");
    const early = reviewMonth(batch);
    assert.equal(early.status, "pending_invoice_review");
    hold(check(), "invoice_month_unverified");
    batch.observedAtMs = january.endMs + 1;
    hold(check(), "snapshot_revision_conflict");
    assert.equal(reviewMonth(batch).added, 0);
    db.exec("PRAGMA query_only=ON");
    const result = check();
    noncharging(result);
    assert.equal(result.status, "pending_invoice_review");
    assert.deepEqual(result.monthlyVoice, early.monthlyVoice);
    assert.equal(result.invoiceItems.unobserved, 1);
    assert.deepEqual(check(), result);
    hold(reviewInvoicedMonth(batch, "new_document", []), "invoice_month_unverified");
    db.exec("PRAGMA query_only=OFF");
    assert.equal(observeInvoice(invoice(1, "lost_response")).state, "lost_response");
    batch.observedAtMs = january.endMs + 101;
    reviewMonth(batch);
    hold(check(), "invoice_month_unverified");
    assert.equal(observeInvoice(invoice(2, "pending")).state, "pending");
    batch.observedAtMs = january.endMs + 201;
    reviewMonth(batch);
    hold(check(), "invoice_month_unverified");
    assert.equal(observeInvoice(invoice(3, "invoiced", "new_document")).state, "invoiced");
    batch.observedAtMs = january.endMs + 301;
    reviewMonth(batch);
    hold(check(), "invoice_already_bound");
    hold(reviewUnpostedMonth(batch, "different"), "invoice_month_unverified");
  }
});

test("an unposted comparison cannot clear fractional holds or admit other plans and channels", t => {
  const { reviewMonth, reviewUnpostedMonth } = setup(t);
  for (const options of [{ plan: "Growth" }, { plan: "Launch", frequency: "annual" }, { plan: "Launch" }]) {
    const batch = { ...month(input(options)), observedAtMs: january.endMs };
    if (options.frequency || options.plan !== "Launch") batch.scenario.smsRecords = [];
    hold(reviewUnpostedMonth(batch, "candidate"), "invoice_month_unverified");
  }
  const scenario = input({ plan: "Launch" });
  scenario.smsRecords = [];
  scenario.records = [call("first", 30000), call("second", 30000, january.startMs + 60000)];
  const batch = { ...month(scenario), observedAtMs: january.endMs };
  assert.equal(reviewMonth(batch).monthlyVoice.minutes, 1);
  hold(reviewUnpostedMonth(batch, "candidate"), "fractional_voice_rounding_unresolved");
  hold(reviewUnpostedMonth(batch, ""), "invoice_observation_invalid");
});

test("a first base can be compared before month end only against the recorded activation and current reads", t => {
  const { db, reviewMonth, reviewInitialBase, reviewEmptyMonth } = setup(t);
  const first = emptyMonth();
  first.snapshot.service.startedAtMs = january.startMs;
  first.observedAtMs = january.startMs + 60000;
  hold(reviewInitialBase(first, "candidate"), "invoice_month_unverified");
  assert.equal(reviewMonth(first).uniqueItems, 0);
  db.exec("PRAGMA query_only=ON");
  const initial = reviewInitialBase(first, "candidate");
  noncharging(initial);
  assert.equal(initial.status, "pending_invoice_review");
  assert.equal(initial.usageReview, "separate");
  assert.equal(initial.baseMinor, 10000);
  assert.equal(initial.monthlyVoice, undefined);
  hold(reviewEmptyMonth(first, "candidate"), "invoice_month_unverified");
  hold(reviewInitialBase(first, null), "invoice_observation_invalid");
  const changed = structuredClone(first);
  changed.scenario.smsSnapshot.revision = "c".repeat(64);
  hold(reviewInitialBase(changed, "candidate"), "snapshot_revision_conflict");
  db.exec("PRAGMA query_only=OFF");
  assert.equal(reviewMonth(changed).uniqueItems, 0);
  hold(reviewInitialBase(first, "candidate"), "snapshot_revision_conflict");
  hold(reviewInitialBase(changed, "candidate"), "snapshot_revision_conflict");
  changed.observedAtMs++;
  assert.equal(reviewMonth(changed).uniqueItems, 0);
  assert.deepEqual(reviewInitialBase(changed, "candidate"), initial);
  hold(reviewInitialBase(first, "candidate"), "incomplete_or_stale_month");
});

test("an initial comparison cannot substitute a renewal, annual plan, different activation or partial end", t => {
  const first = emptyMonth();
  first.snapshot.service.startedAtMs = january.startMs;
  const annual = emptyMonth({ frequency: "annual" });
  annual.snapshot.service.startedAtMs = january.startMs;
  const otherPlan = emptyMonth({ plan: "Growth" });
  otherPlan.snapshot.service.startedAtMs = january.startMs;
  for (const batch of [annual, otherPlan, emptyMonth()]) {
    const ledger = setup(t);
    assert.equal(ledger.reviewMonth(batch).uniqueItems, 0);
    hold(ledger.reviewInitialBase(batch, "candidate"), "invoice_month_unverified");
  }
  const { reviewMonth, reviewInitialBase } = setup(t);
  assert.equal(reviewMonth(first).uniqueItems, 0);
  const changed = structuredClone(first);
  changed.mapping.activationReference = changed.snapshot.service.activationReference = "another_start";
  hold(reviewInitialBase(changed, "candidate"), "month_binding_conflict");
  const ended = canceled(structuredClone(first), january.endMs - 1);
  hold(reviewMonth(ended), "cancellation_or_subscription_unresolved");
  hold(reviewInitialBase(ended, "candidate"), "cancellation_or_subscription_unresolved");
});

test("a recorded empty recurring month yields only a read-only base illustration", t => {
  const { db, reviewMonth, reviewInvoicedMonth, reviewEmptyMonth } = setup(t);
  const batch = emptyMonth();
  hold(reviewEmptyMonth(batch, "candidate"), "invoice_month_unverified");
  const recorded = reviewMonth(batch);
  db.exec("PRAGMA query_only=ON");
  const result = reviewEmptyMonth(batch, "candidate");
  noncharging(result);
  assert.deepEqual(result, { ...recorded, currency: "USD" });
  assert.equal(result.status, "pending_invoice_review");
  assert.equal(result.uniqueItems, 0);
  assert.equal(result.monthlyVoice.basePlusVoiceMinor, 10_000);
  assert.equal(result.allowanceScenario.usageOverageMinor, 0);
  assert.deepEqual(reviewEmptyMonth(batch, "another_candidate"), result);
  hold(reviewInvoicedMonth(batch, "candidate", []), "invoice_month_unverified");
  hold(reviewEmptyMonth(batch, null), "invoice_observation_invalid");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM invoice_history").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM usage_history").get().n, 0);
});

test("empty review requires the only current pair of complete post-close reads", t => {
  const { db, reviewMonth, reviewEmptyMonth } = setup(t);
  const batch = emptyMonth();
  const early = { ...batch, observedAtMs: january.endMs - 1 };
  assert.equal(reviewMonth(early).uniqueItems, 0);
  hold(reviewEmptyMonth(early, "candidate"), "invoice_month_unverified");
  hold(reviewEmptyMonth(batch, "candidate"), "snapshot_revision_conflict");
  assert.equal(reviewMonth(batch).uniqueItems, 0);
  for (const [field, reason] of [["snapshot", "source_incomplete"], ["smsSnapshot", "sms_source_incomplete"]]) {
    const incomplete = structuredClone(batch);
    incomplete.scenario[field].complete = false;
    hold(reviewEmptyMonth(incomplete, "candidate"), reason);
  }
  const newer = structuredClone(batch);
  newer.scenario.smsSnapshot.revision = "c".repeat(64);
  hold(reviewEmptyMonth(newer, "candidate"), "snapshot_revision_conflict");
  assert.equal(reviewMonth(newer).uniqueItems, 0);
  hold(reviewEmptyMonth(batch, "candidate"), "snapshot_revision_conflict");
  newer.observedAtMs++;
  assert.equal(reviewMonth(newer).uniqueItems, 0);
  hold(reviewEmptyMonth(batch, "candidate"), "incomplete_or_stale_month");
  assert.equal(reviewEmptyMonth(newer, "candidate").uniqueItems, 0);
  db.prepare("UPDATE usage_snapshots SET fingerprint = 'inconsistent' WHERE observed_ms < ?").run(newer.observedAtMs);
  hold(reviewEmptyMonth(newer, "candidate"), "snapshot_revision_conflict");
});

test("empty review excludes activation, annual base, changed ownership and uncertain cancellation", t => {
  const first = emptyMonth();
  first.snapshot.service.startedAtMs = january.startMs;
  for (const batch of [first, emptyMonth({ frequency: "annual" })]) {
    const ledger = setup(t);
    assert.equal(ledger.reviewMonth(batch).uniqueItems, 0);
    hold(ledger.reviewEmptyMonth(batch, "candidate"), "invoice_month_unverified");
  }
  const { db, reviewMonth, reviewEmptyMonth } = setup(t);
  const active = emptyMonth();
  assert.equal(reviewMonth(active).uniqueItems, 0);
  db.exec("PRAGMA query_only=ON");
  const ended = canceled(emptyMonth());
  hold(reviewEmptyMonth(ended, "candidate"), "invoice_month_unverified");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM activation_ends").get().n, 0);
  db.exec("PRAGMA query_only=OFF");
  assert.equal(reviewMonth(ended).uniqueItems, 0);
  hold(reviewEmptyMonth(active, "candidate"), "cancellation_history_conflict");
  assert.equal(reviewEmptyMonth(ended, "candidate").uniqueItems, 0);
  db.exec("UPDATE usage_months SET start_ms = start_ms + 1");
  hold(reviewEmptyMonth(ended, "candidate"), "month_binding_conflict");
  db.exec("UPDATE usage_months SET start_ms = start_ms - 1");
  db.exec("DELETE FROM allowance_owners");
  hold(reviewEmptyMonth(ended, "candidate"), "allowance_owner_conflict");

  const other = setup(t);
  assert.equal(other.reviewMonth(active).uniqueItems, 0);
  const partial = canceled(emptyMonth(), january.endMs - 1);
  hold(other.reviewMonth(partial), "cancellation_or_subscription_unresolved");
  hold(other.reviewEmptyMonth(partial, "candidate"), "cancellation_or_subscription_unresolved");
});

test("zero-unit rows, stray sessions, corrections and late usage defeat an empty review", t => {
  const reopen = persistentLedger(t);
  const ledger = reopen();
  const batch = emptyMonth();
  assert.equal(ledger.reviewMonth(batch).uniqueItems, 0);
  for (const change of [
    row => row.scenario.records.push(call("zero_voice", 0)),
    row => row.scenario.smsRecords.push(message("zero_sms", 0)),
    row => row.snapshot.voice.sessions.push(month().snapshot.voice.sessions[0]),
    row => { row.corrections = correction().corrections; },
  ]) {
    const invalid = structuredClone(batch);
    change(invalid);
    hold(ledger.reviewEmptyMonth(invalid, "candidate"), "invoice_month_unverified");
  }
  const late = structuredClone(batch);
  late.scenario.smsSnapshot.revision = "e".repeat(64);
  late.scenario.smsRecords.push(message("late_message", 1));
  assert.equal(ledger.reviewMonth(late).late, 1);
  hold(reopen().reviewEmptyMonth(batch, "candidate"), "incomplete_or_stale_month");
});

test("an empty month cannot adopt another company's usage invoice or its retired predecessor", t => {
  const { db, reviewMonth, reviewEmptyMonth } = setup(t);
  const batch = emptyMonth();
  assert.equal(reviewMonth(batch).uniqueItems, 0);
  const other = { ...owner, clientId: "other_company", crmAccountId: "other_account", crmDealId: "10000003",
    deploymentId: "other_deployment", locationKey: "other_location" };
  const ledger = createMonthlyUsageLedger(db, other);
  assert.equal(ledger.reviewMonth(otherSubscription(other, "other_reference", "other_customer")).uniqueItems, 2);
  for (const [sequence, state, key] of [[1, "invoiced", "earlier"], [2, "void_pending", "earlier"],
    [3, "corrected", "replacement"]]) {
    assert.equal(ledger.observeInvoice({ ...invoice(sequence, state, key), scope: other,
      billingCustomerId: "other_customer", sourceKey: "other_call", subscriptionKey: "other_subscription" }).state, state);
    hold(reviewEmptyMonth(batch, key), "invoice_already_bound");
  }
  hold(reviewEmptyMonth(batch, "earlier"), "invoice_already_bound");
  assert.equal(reviewEmptyMonth(batch, "unused").uniqueItems, 0);
});

for (const [label, minutes, segments, total] of [
  ["zero", 0, 0, 0], ["exact", 100, 140, 0], ["overage", 103, 145, 146],
]) {
  test("monthly reconciliation, " + label + " voice and SMS on an annual plan", t => {
    const { reviewMonth } = setup(t);
    const scenario = input({ frequency: "annual", voiceMinutes: minutes, smsSegments: segments });
    if (!minutes) scenario.records = [];
    if (!segments) scenario.smsRecords = [];
    const batch = month(scenario);
    const result = reviewMonth(batch);
    noncharging(result);
    assert.equal(result.status, "pending_invoice_review");
    assert.equal(result.added, minutes ? 2 : 0);
    assert.equal(result.invoiceItems.unobserved, result.added);
    assert.equal(result.allowanceScenario.voice.observedUnits, minutes);
    assert.equal(result.monthlyVoice.warning, minutes === 0 ? null
      : minutes > 100 ? "allowance_exceeded" : "allowance_reached");
    assert.equal(result.monthlyVoice.basePlusVoiceMinor, null);
    assert.equal(result.allowanceScenario.sms.observedUnits, segments);
    assert.equal(result.allowanceScenario.usageOverageMinor, total);
    assert.equal(reviewMonth(batch).added, 0);
  });
}

test("exact duplicates and lost responses survive close and reopen, with no resubmission", t => {
  const reopen = persistentLedger(t);
  const first = reopen();
  const batch = month();
  batch.scenario.records.push(structuredClone(batch.scenario.records[0]));
  batch.scenario.smsRecords.push(structuredClone(batch.scenario.smsRecords[0]));
  assert.equal(first.reviewMonth(batch).uniqueItems, 2);
  const lost = invoice(1, "lost_response");
  const unconfirmed = first.observeInvoice(lost);
  noncharging(unconfirmed);
  assert.equal(unconfirmed.status, "reconciliation_required");
  const reopened = reopen();
  assert.equal(reopened.observeInvoice(lost).duplicate, true);
  batch.observedAtMs = january.endMs + 101;
  const review = reopened.reviewMonth(batch);
  assert.equal(review.added, 0);
  assert.equal(review.status, "reconciliation_required");
  assert.equal(review.invoiceItems.lost_response, 1);
  assert.ok(review.holds.includes("submission_unconfirmed"));
  const pending = invoice(2, "pending");
  hold(reopened.observeInvoice({ ...pending, readback: "http_success" }), "invoice_readback_required");
  hold(reopened.observeInvoice(invoice(2, "lost_response")), "invoice_transition_unverified");
  assert.equal(reopened.observeInvoice(pending).state, "pending");
  const confirmed = reopened.observeInvoice(invoice(3, "invoiced", "first"));
  noncharging(confirmed);
  assert.equal(confirmed.state, "invoiced");
  assert.equal(reopened.observeInvoice(lost).state, "invoiced");
});

test("identical reads persist the latest verified time across reopen, additions and corrections", t => {
  const reopen = persistentLedger(t);
  const ledger = reopen();
  const batch = month();
  const at = batch.observedAtMs;
  assert.equal(ledger.reviewMonth(batch).added, 2);
  assert.equal(ledger.reviewMonth({ ...batch, observedAtMs: at + 2000 }).added, 0);
  const next = reopen();
  const older = month();
  older.observedAtMs = at + 1000;
  older.scenario.snapshot.revision = "d".repeat(64);
  older.scenario.records.push(call("out_of_order", 60_000));
  older.snapshot.voice.revision = older.scenario.snapshot.revision;
  older.snapshot.voice.sessions = older.scenario.records.map(row => session(row));
  hold(next.reviewMonth(older), "incomplete_or_stale_month");
  const amended = correction();
  hold(next.reviewMonth({ ...amended, observedAtMs: at + 1500 }), "incomplete_or_stale_month");
  assert.equal(next.reviewMonth({ ...batch, observedAtMs: at + 2000 }).revisionCount, 2);
  // A new timestamp on voice must roll back if SMS fails later in the transaction.
  const failed = month();
  failed.observedAtMs = at + 6000;
  failed.scenario.smsRecords.push(message("conflicting_revision", 1));
  hold(next.reviewMonth(failed), "snapshot_revision_conflict");
  assert.equal(next.reviewMonth({ ...amended, observedAtMs: at + 3000 }).corrected, 1);
  assert.equal(next.reviewMonth({ ...amended, observedAtMs: at + 5000 }).corrected, 0);
  const final = reopen();
  hold(final.reviewMonth({ ...amended, observedAtMs: at + 4000 }), "incomplete_or_stale_month");
  const result = final.reviewMonth({ ...amended, observedAtMs: at + 5000 });
  noncharging(result);
  assert.equal(result.uniqueItems, 2);
  assert.equal(result.revisionCount, 3);
  assert.equal(result.late, 0);
});

function smsInvoice(sequence, state, invoiceKey) {
  return { ...invoice(sequence, state, invoiceKey), kind: "sms", sourceKey: "synthetic_message",
    providerUsageKey: "provider_sms" };
}

test("a shared void holds every linked line through reopen until one replacement is verified for all", t => {
  const reopen = persistentLedger(t);
  const ledger = reopen();
  const batch = month();
  ledger.reviewMonth(batch);
  ledger.observeInvoice(invoice(1, "invoiced", "original"));
  ledger.observeInvoice(smsInvoice(1, "invoiced", "original"));
  ledger.observeInvoice(invoice(2, "void_pending", "original"));
  const replacement = invoice(3, "corrected", "replacement");
  ledger.observeInvoice(replacement);
  const next = reopen();
  batch.observedAtMs = replacement.observedAtMs;
  const partial = next.reviewMonth(batch);
  noncharging(partial);
  assert.ok(partial.holds.includes("voided_invoice_review"));
  assert.equal(partial.status, "reconciliation_required");
  assert.equal(partial.invoiceItems.invoiced, 0);
  assert.equal(partial.invoiceItems.corrected, 0);
  assert.equal(partial.invoiceItems.void_pending, 2);
  const duplicate = next.observeInvoice(replacement);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.status, "reconciliation_required");
  assert.equal(next.observeInvoice(smsInvoice(2, "void_pending", "original")).state, "void_pending");
  hold(next.observeInvoice(smsInvoice(3, "corrected", "different")), "invoice_replacement_conflict");
  hold(next.observeInvoice({ ...smsInvoice(3, "corrected", "replacement"), complete: false }),
    "invoice_readback_required");
  assert.equal(next.reviewMonth(batch).invoiceItems.void_pending, 2);
  assert.equal(next.observeInvoice(smsInvoice(3, "corrected", "replacement")).state, "corrected");
  const verified = reopen().reviewMonth(batch);
  noncharging(verified);
  assert.equal(verified.status, "pending_invoice_review");
  assert.equal(verified.holds.includes("voided_invoice_review"), false);
  assert.equal(verified.invoiceItems.corrected, 2);
  assert.equal(verified.invoiceItems.void_pending, 0);
  assert.equal(verified.uniqueItems, 2);
});

test("an SMS correction cannot clear a shared void after the voice line loses its session", t => {
  for (const replay of [false, true]) {
    const { db, reviewMonth, observeInvoice } = setup(t);
    assert.equal(reviewMonth(month()).added, 2);
    for (const line of [smsInvoice, invoice]) {
      assert.equal(observeInvoice(line(1, "invoiced", "first")).state, "invoiced");
    }
    for (const line of [smsInvoice, invoice]) {
      assert.equal(observeInvoice(line(2, "void_pending", "first")).state, "void_pending");
    }
    assert.equal(observeInvoice(invoice(3, "corrected", "second")).state, "corrected");
    const replacement = smsInvoice(3, "corrected", "second");
    if (replay) assert.equal(observeInvoice(replacement).status, "pending_invoice_review");
    db.exec("DELETE FROM session_owners");
    const before = db.prepare("SELECT * FROM invoice_history").all();
    const reopened = createMonthlyUsageLedger(db, owner);
    hold(reopened.observeInvoice(smsInvoice(2, "void_pending", "first")), "session_owner_conflict");
    hold(reopened.observeInvoice(replacement), "session_owner_conflict");
    assert.deepEqual(db.prepare("SELECT * FROM invoice_history").all(), before);
  }
});

test("retired invoices reject new links before and after replacement without holding unrelated usage", t => {
  const { reviewMonth, observeInvoice } = setup(t);
  const batch = month();
  reviewMonth(batch);
  observeInvoice(invoice(1, "invoiced", "retired"));
  observeInvoice(invoice(2, "void_pending", "retired"));
  const lateLink = smsInvoice(1, "invoiced", "retired");
  lateLink.observedAtMs = january.endMs + 400;
  hold(observeInvoice(lateLink), "replaced_invoice_reused");
  observeInvoice(invoice(3, "corrected", "current"));
  hold(observeInvoice(lateLink), "replaced_invoice_reused");
  assert.equal(observeInvoice({ ...lateLink, invoiceKey: "unrelated" }).state, "invoiced");
  observeInvoice(invoice(4, "void_pending", "current"));
  batch.observedAtMs = lateLink.observedAtMs;
  const partial = reviewMonth(batch);
  assert.equal(partial.invoiceItems.void_pending, 1);
  assert.equal(partial.invoiceItems.invoiced, 1);
});

test("a lost response can only be resolved against the attempted version, even after a correction", t => {
  const { reviewMonth, observeInvoice } = setup(t);
  reviewMonth(month());
  observeInvoice(invoice(1, "lost_response"));
  const amended = correction();
  amended.observedAtMs = january.endMs + 101;
  const result = reviewMonth(amended);
  assert.equal(result.late, 1);
  assert.equal(result.status, "reconciliation_required");
  hold(observeInvoice(invoice(2, "pending", null, 2)), "invoice_link_conflict");
  const pending = invoice(2, "pending");
  for (const patch of [{ complete: false }, { exactMatches: 2 }]) {
    hold(observeInvoice({ ...pending, ...patch }), "invoice_readback_required");
  }
  const recovered = observeInvoice(pending);
  assert.equal(recovered.usageRevisionMatches, false);
  noncharging(recovered);
  amended.observedAtMs = january.endMs + 201;
  assert.ok(reviewMonth(amended).holds.includes("invoice_revision_unresolved"));
});

test("conflicting duplicates and omitted records roll back the entire snapshot", t => {
  const { reviewMonth, db } = setup(t);
  const batch = month();
  reviewMonth(batch);
  const conflict = month(input({ smsSegments: 150 }));
  conflict.scenario.records.push(call("new_call", 60_000));
  conflict.snapshot.voice.sessions.push(session(conflict.scenario.records[1]));
  hold(reviewMonth(conflict), "conflicting_duplicate");
  const omitted = month();
  omitted.scenario.smsRecords = [];
  hold(reviewMonth(omitted), "incomplete_or_stale_month");
  const sameRevision = month();
  sameRevision.scenario.records.push(call("new_call", 60_000));
  sameRevision.snapshot.voice.sessions.push(session(sameRevision.scenario.records[1]));
  hold(reviewMonth(sameRevision), "snapshot_revision_conflict");
  const contradictory = month();
  contradictory.scenario.smsRecords.push(message("synthetic_message", 99));
  hold(reviewMonth(contradictory), "conflicting_sms_evidence");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM usage_history").get().n, 2);
  assert.equal(reviewMonth(batch).revisionCount, 2);
});

function reviewedTest(snapshot) {
  const { acceptedAtMs } = snapshot.service;
  snapshot.entry = { scope: { ...owner }, kind: "reviewed_free_test", evidenceKey: "synthetic_review",
    completedAtMs: acceptedAtMs - 3, reviewedAtMs: acceptedAtMs - 2, testStatus: "completed" };
  Object.assign(snapshot.service, { origin: snapshot.entry.kind, entryEvidenceKey: snapshot.entry.evidenceKey });
}

test("an activation retains the same acceptance, start and entry evidence across months and reopen", t => {
  const reopen = persistentLedger(t);
  assert.equal(reopen().reviewMonth(month()).added, 2);
  const february = nextMonth();
  const next = reopen();
  for (const edit of [
    reviewedTest,
    s => { s.service.acceptedAtMs--; }, s => { s.service.startedAtMs++; },
    s => { s.entry.approvedAtMs--; },
    s => { s.entry.evidenceKey = s.service.entryEvidenceKey = "changed_approval"; },
  ]) {
    const changed = structuredClone(february);
    edit(changed.snapshot);
    hold(next.reviewMonth(changed), "activation_history_conflict");
  }
  const replaced = structuredClone(february);
  const { service, voice } = replaced.snapshot;
  service.activationReference = replaced.mapping.activationReference = voice.activationReference = "replacement";
  for (const session of voice.sessions) session.activationReference = "replacement";
  hold(next.reviewMonth(replaced), "activation_history_conflict");
  assert.equal(next.reviewMonth(february).added, 2);
  assert.equal(reopen().reviewMonth(month()).added, 0);
});

test("a paid acceptance survives reopen and cannot replace historical proof or drift between reads", t => {
  const attach = batch => {
    batch.snapshot.service.paidAcceptanceId = "separate_acceptance";
    return batch;
  };
  for (const prepare of [value => value, reviewedTest]) {
    const reopen = persistentLedger(t);
    const first = attach(month()), following = attach(nextMonth());
    prepare(first.snapshot);
    prepare(following.snapshot);
    for (const invalid of [null, "", first.snapshot.entry.evidenceKey, first.snapshot.service.activationReference,
      first.snapshot.service.subscriptionKey]) {
      const bad = structuredClone(first);
      bad.snapshot.service.paidAcceptanceId = invalid;
      hold(reopen().reviewMonth(bad), "paid_service_unverified");
    }
    assert.equal(reopen().reviewMonth(first).added, 2);
    const later = reopen();
    for (const change of [s => { delete s.paidAcceptanceId; }, s => { s.paidAcceptanceId = "replacement"; }]) {
      const altered = structuredClone(following);
      change(altered.snapshot.service);
      hold(later.reviewMonth(altered), "activation_history_conflict");
    }
    const { billing } = following.snapshot;
    for (const row of [following.mapping, billing.subscription, billing.subscriptionPages[0].items[0]]) {
      row.paidAcceptanceId = "different";
      hold(later.reviewMonth(following), "subscription_read_conflict");
      row.paidAcceptanceId = "separate_acceptance";
    }
    assert.equal(later.reviewMonth(following).added, 2);
    assert.equal(reopen().reviewMonth(first).added, 0);
  }
  const historical = persistentLedger(t);
  assert.equal(historical().reviewMonth(month()).added, 2);
  hold(historical().reviewMonth(attach(nextMonth())), "activation_history_conflict");
  assert.equal(historical().reviewMonth(nextMonth()).added, 2);
});

test("late records amend January, never consume a second allowance or change February", t => {
  const { reviewMonth } = setup(t);
  const januaryBatch = month();
  reviewMonth(januaryBatch);
  const period = { startMs: january.endMs, endMs: Date.UTC(2026, 2, 1) };
  const february = month(input({ period, voiceMinutes: 5, smsSegments: 4 }));
  hold(reviewMonth(february), "original_usage_binding_conflict");
  february.scenario.records[0].callKey = "february_voice";
  february.snapshot.voice.sessions = february.scenario.records.map(row => session(row));
  february.scenario.smsRecords[0].messageKey = "february_sms";
  assert.equal(reviewMonth(february).allowanceScenario.voice.remainingUnits, 95);
  januaryBatch.observedAtMs = period.endMs;
  januaryBatch.scenario.smsRecords.push(message("late_sms", 3, january.endMs - 1));
  januaryBatch.scenario.smsSnapshot.revision = "d".repeat(64);
  const result = reviewMonth(januaryBatch);
  assert.equal(result.late, 1);
  assert.equal(result.allowanceScenario.usageOverageMinor, 21);
  assert.ok(result.holds.includes("late_usage_review"));
  assert.equal(reviewMonth(januaryBatch).late, 0);
  assert.equal(reviewMonth(february).allowanceScenario.sms.remainingUnits, 136);
});

test("mid-cycle quantity corrections require exact prior version and preserve invoice history", t => {
  const { reviewMonth, observeInvoice, db } = setup(t);
  reviewMonth(month());
  const first = invoice(1, "invoiced", "first");
  first.observedAtMs = january.endMs - 1;
  assert.equal(observeInvoice(first).state, "invoiced");
  const amended = correction();
  hold(reviewMonth({ ...amended, corrections: [] }), "correction_proof_required");
  const result = reviewMonth(amended);
  assert.equal(result.corrected, 1);
  assert.equal(result.late, 0);
  assert.equal(result.allowanceScenario.usageOverageMinor, 74);
  assert.equal(result.uniqueItems, 2);
  assert.equal(result.revisionCount, 3);
  assert.ok(result.holds.includes("invoice_revision_unresolved"));
  assert.equal(result.status, "reconciliation_required");
  assert.equal(reviewMonth(amended).corrected, 0);
  hold(observeInvoice(invoice(2, "corrected", "replacement", 2)), "invoice_transition_unverified");
  assert.equal(observeInvoice(invoice(2, "void_pending", "first")).state, "void_pending");
  const replacement = invoice(3, "corrected", "replacement", 2);
  const corrected = observeInvoice(replacement);
  noncharging(corrected);
  assert.equal(corrected.state, "corrected");
  assert.equal(observeInvoice(replacement).duplicate, true);
  amended.observedAtMs = replacement.observedAtMs;
  const afterCorrection = reviewMonth(amended);
  assert.equal(afterCorrection.invoiceItems.corrected, 1);
  assert.equal(afterCorrection.invoiceItems.unobserved, 1);
  assert.equal(afterCorrection.holds.includes("invoice_revision_unresolved"), false);
  hold(observeInvoice({ ...replacement, invoiceKey: "other" }), "invoice_revision_conflict");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM invoice_history").get().n, 3);
  assert.equal(observeInvoice(invoice(4, "void_pending", "replacement", 2)).state, "void_pending");
  hold(observeInvoice(invoice(5, "corrected", "first", 2)), "replaced_invoice_reused");
});

function canceled(batch, at = january.endMs) {
  Object.assign(batch.snapshot.billing.subscription, { status: "canceled", cancellationAtMs: at });
  batch.observedAtMs = Math.max(batch.observedAtMs, at + 1);
  return batch;
}

function nextMonth() {
  const period = { startMs: january.endMs, endMs: Date.UTC(2026, 2, 1) };
  const scenario = input({ period });
  scenario.records[0].callKey = "next_call";
  scenario.smsRecords[0].messageKey = "next_message";
  return month(scenario);
}

test("a canceled activation cannot receive another allowance after restart", t => {
  const reopen = persistentLedger(t);
  assert.equal(reopen().reviewMonth(canceled(month())).uniqueItems, 2);
  const next = reopen();
  hold(next.reviewMonth(nextMonth()), "cancellation_history_conflict");
  hold(next.reviewMonth(canceled(nextMonth())), "cancellation_or_subscription_unresolved");
  for (const changed of [january.endMs - 1, january.endMs + 1]) {
    hold(next.reviewMonth(canceled(month(), changed)), "cancellation_history_conflict");
  }
  const amended = canceled(correction());
  const result = next.reviewMonth(amended);
  assert.equal(result.corrected, 1);
  assert.equal(result.added, 0);
  noncharging(result);
  assert.equal(next.observeInvoice(invoice(1, "invoiced", "original", 2)).usageRevisionMatches, true);
  amended.observedAtMs = january.endMs + 200;
  assert.equal(reopen().reviewMonth(amended).corrected, 0);
});

test("a partial end retains no allowance and still permits a delayed prior month", t => {
  const { db, reviewMonth } = setup(t);
  const at = january.endMs + 86_400_000;
  hold(reviewMonth(canceled(nextMonth(), at)), "cancellation_or_subscription_unresolved");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM usage_months").get().n, 0);
  const next = createMonthlyUsageLedger(db, owner);
  hold(next.reviewMonth(nextMonth()), "cancellation_history_conflict");
  // Even a pre-cancellation snapshot cannot establish a full post-end month.
  hold(next.reviewMonth({ ...nextMonth(), observedAtMs: at - 1 }), "cancellation_or_subscription_unresolved");
  const changed = month();
  changed.snapshot.service.acceptedAtMs--;
  hold(next.reviewMonth(changed), "activation_history_conflict");
  assert.equal(next.reviewMonth(month()).added, 2);
  assert.equal(next.reviewMonth(canceled(month(), at)).added, 0);
});

test("a late partial cancellation holds subsequent invoice observations without deleting history", t => {
  const { db, reviewMonth, observeInvoice } = setup(t);
  assert.equal(reviewMonth(month()).added, 2);
  assert.equal(observeInvoice(invoice(1, "pending")).state, "pending");
  const late = canceled(month(), january.endMs - 1);
  late.observedAtMs = january.endMs + 150;
  hold(reviewMonth(late), "cancellation_or_subscription_unresolved");
  hold(observeInvoice(invoice(2, "invoiced", "after_end")), "cancellation_or_subscription_unresolved");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM usage_history").get().n, 2);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM invoice_history").get().n, 1);
});

test("a separately verified end survives rollback of incomplete usage evidence", t => {
  for (const [damage, reason] of [
    [batch => { batch.snapshot.voice.sessions[0].finalUsageVerified = false; }, "session_usage_unverified"],
    [batch => { batch.scenario.snapshot.complete = false; }, "source_incomplete"],
    [batch => { batch.scenario.smsSnapshot.complete = false; }, "sms_source_incomplete"],
  ]) {
    const { db, reviewMonth } = setup(t);
    const batch = canceled(month());
    damage(batch);
    hold(reviewMonth(batch), reason);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM usage_months").get().n, 0);
    hold(reviewMonth(nextMonth()), "cancellation_history_conflict");
    assert.equal(reviewMonth(canceled(month())).added, 2);
  }
});

test("cancellation preserves the completed month, active changes never imply proration", t => {
  const { db, reviewMonth } = setup(t);
  const batch = month();
  const subscription = batch.snapshot.billing.subscription;
  subscription.termChangeAtMs = january.startMs + 1;
  hold(reviewMonth(batch), "mid_cycle_terms_review");
  subscription.termChangeAtMs = null;
  subscription.status = "canceled";
  for (const at of [null, batch.snapshot.service.startedAtMs - 1, january.startMs, january.endMs - 1]) {
    subscription.cancellationAtMs = at;
    // Distinct verified partial ends are independent scenarios.
    hold(setup(t).reviewMonth(batch), "cancellation_or_subscription_unresolved");
  }
  subscription.cancellationAtMs = january.endMs;
  hold(reviewMonth(batch), "cancellation_or_subscription_unresolved");
  batch.observedAtMs = january.endMs + 1;
  const listed = batch.snapshot.billing.subscriptionPages[0].items[0];
  listed.status = "active";
  hold(reviewMonth(batch), "subscription_read_conflict");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM activation_ends").get().n, 0);
  listed.status = "canceled";
  assert.equal(reviewMonth(batch).uniqueItems, 2);
  const remapped = month(input({ plan: "Scale" }));
  hold(reviewMonth(remapped), "month_binding_conflict");
});

function otherSubscription(selectedOwner, reference, customerId = "synthetic_customer") {
  const scenario = input();
  for (const row of [scenario, ...scenario.records, ...scenario.smsRecords]) {
    row.scope.subscriptionKey = "other_subscription";
    row.scope.accountKey = selectedOwner.crmAccountId;
    row.scope.configurationVersion = selectedOwner.configurationVersion;
  }
  scenario.records[0].callKey = "other_call";
  scenario.smsRecords[0].messageKey = "other_sms";
  const batch = month(scenario, selectedOwner, customerId);
  batch.mapping.subscriptionReference = reference;
  batch.snapshot.billing.subscription.referenceId = reference;
  batch.snapshot.billing.subscriptionPages[0].items[0].referenceId = reference;
  return batch;
}

test("overlapping service or reference cannot acquire a fresh allowance through another subscription ID", t => {
  const { db, reviewMonth } = setup(t);
  const original = month();
  assert.equal(reviewMonth(original).uniqueItems, 2);
  const sameReference = original.mapping.subscriptionReference;
  const differentDeal = { ...owner, crmDealId: "10000002", deploymentId: "other_deployment" };
  for (const [selected, reference] of [
    [owner, sameReference],
    [{ ...owner, configurationVersion: "updated", deploymentId: "changed" }, "different_reference"],
    [{ ...owner, crmDealId: "10000002" }, "different_reference"],
    [differentDeal, sameReference],
    [differentDeal, "different_reference"],
  ]) {
    const ledger = createMonthlyUsageLedger(db, selected);
    hold(ledger.reviewMonth(otherSubscription(selected, reference)), "subscription_replacement_unverified");
  }
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM usage_months").get().n, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM usage_history").get().n, 2);
  assert.equal(reviewMonth(original).added, 0);
  const secondLocation = { ...differentDeal, locationKey: "second_location" };
  const separate = createMonthlyUsageLedger(db, secondLocation);
  assert.equal(separate.reviewMonth(otherSubscription(secondLocation, "separate_reference")).added, 2);
});

test("foreign companies, missing history, duplicate exact links and reused invoice keys are held", t => {
  const { db, reviewMonth, observeInvoice } = setup(t);
  const other = { ...owner, clientId: "other_company", crmDealId: "10000003", deploymentId: "other_deployment" };
  assert.throws(() => createMonthlyUsageLedger(db, { ...owner, billingMode: "live" }), TypeError);
  const missing = month();
  missing.mapping.effectiveFrom = new Date(january.startMs + 1).toISOString();
  hold(reviewMonth(missing), "historical_link_unresolved");
  const duplicate = month();
  const page = duplicate.snapshot.billing.subscriptionPages[0];
  page.items.push({ ...page.items[0] });
  hold(reviewMonth(duplicate), "reference_not_unique");
  assert.equal(reviewMonth(month()).uniqueItems, 2);
  const foreign = createMonthlyUsageLedger(db, other);
  hold(foreign.reviewMonth(month(input(), other)), "customer_owner_conflict");
  hold(foreign.reviewMonth(month(input(), other, "other_customer")), "month_binding_conflict");
  const recorded = invoice(1, "invoiced", "first");
  assert.equal(observeInvoice(recorded).state, "invoiced");
  hold(observeInvoice({ ...recorded, scope: other }), "invoice_scope_conflict");
  hold(foreign.observeInvoice({ ...recorded, scope: other }), "invoice_usage_unverified");
  hold(observeInvoice({ ...recorded, kind: "sms", sourceKey: "synthetic_message" }), "provider_usage_already_bound");
  const secondOwner = { ...other, crmAccountId: "other_account" };
  const second = createMonthlyUsageLedger(db, secondOwner);
  const batch = otherSubscription(secondOwner, "other_reference", "other_customer");
  const originalSession = batch.snapshot.voice.sessions[0].sessionKey;
  batch.snapshot.voice.sessions[0].sessionKey = month().snapshot.voice.sessions[0].sessionKey;
  hold(second.reviewMonth(batch), "session_owner_conflict");
  batch.snapshot.voice.sessions[0].sessionKey = originalSession;
  assert.equal(second.reviewMonth(batch).added, 2);
  assert.equal(reviewMonth({ ...month(), observedAtMs: recorded.observedAtMs }).added, 0);
  hold(second.observeInvoice({ ...recorded, scope: secondOwner, subscriptionKey: "other_subscription",
    sourceKey: "other_call", providerUsageKey: "other_provider_usage",
    billingCustomerId: "other_customer" }), "invoice_already_bound");
});

test("a first-seen invoice cannot be reserved against another company's usage", t => {
  const first = setup(t);
  const other = { ...owner, clientId: "other_company", crmAccountId: "other_account",
    crmDealId: "10000003", deploymentId: "other_deployment" };
  const second = createMonthlyUsageLedger(first.db, other);
  assert.equal(first.reviewMonth(month()).added, 2);
  assert.equal(second.reviewMonth(otherSubscription(other, "other_reference", "other_customer")).added, 2);

  const observed = { ...invoice(1, "invoiced", "second_invoice"), billingCustomerId: "other_customer",
    providerUsageKey: "second_usage" };
  hold(first.observeInvoice(observed), "invoice_customer_conflict");
  assert.equal(first.db.prepare("SELECT COUNT(*) AS n FROM invoice_history").get().n, 0);
  const correct = { ...observed, scope: other, subscriptionKey: "other_subscription", sourceKey: "other_call" };
  assert.equal(second.observeInvoice(correct).state, "invoiced");
  assert.equal(second.observeInvoice(correct).duplicate, true);
});

test("invoice customer evidence is required on every transition and replay across restart", t => {
  const reopen = persistentLedger(t);
  assert.equal(reopen().reviewMonth(month()).added, 2);
  for (const event of [
    invoice(1, "pending"), invoice(2, "invoiced", "original"),
    invoice(3, "void_pending", "original"), invoice(4, "corrected", "replacement", 2),
  ]) {
    const ledger = reopen();
    if (event.state === "void_pending") {
      const changed = correction();
      changed.observedAtMs = january.endMs + 201;
      assert.equal(ledger.reviewMonth(changed).corrected, 1);
    }
    const foreign = { ...event, billingCustomerId: "other_customer" };
    const missing = { ...event };
    delete missing.billingCustomerId;
    hold(ledger.observeInvoice(foreign), "invoice_customer_conflict");
    hold(ledger.observeInvoice(missing), "invoice_readback_required");
    const accepted = ledger.observeInvoice(event);
    assert.equal(accepted.duplicate, false);
    assert.equal(accepted.state, event.state);
    noncharging(accepted);
    const next = reopen();
    hold(next.observeInvoice(foreign), "invoice_customer_conflict");
    hold(next.observeInvoice(missing), "invoice_readback_required");
    assert.equal(next.observeInvoice(event).duplicate, true);
  }
});

test("a legacy invoice cannot gain customer evidence when the ledger reopens", t => {
  const { db, reviewMonth, observeInvoice } = setup(t);
  reviewMonth(month());
  const event = invoice(1, "invoiced", "original");
  assert.equal(observeInvoice(event).state, "invoiced");
  db.exec("ALTER TABLE invoice_history DROP COLUMN customer");
  const before = db.prepare("SELECT * FROM invoice_history").all();
  assert.throws(() => createMonthlyUsageLedger(db, owner), /independent ownership reconciliation/);
  assert.deepEqual(db.prepare("SELECT * FROM invoice_history").all(), before);
});

test("an earlier invoice customer conflict cannot be hidden by a later matching revision", t => {
  const { db, reviewMonth, observeInvoice } = setup(t);
  const batch = month();
  reviewMonth(batch);
  const lost = invoice(1, "lost_response");
  delete lost.billingCustomerId;
  assert.equal(observeInvoice(lost).status, "reconciliation_required");
  assert.equal(db.prepare("SELECT customer FROM invoice_history").get().customer, null);
  assert.equal(observeInvoice(invoice(2, "pending")).state, "pending");
  const linked = invoice(3, "invoiced", "original");
  assert.equal(observeInvoice(linked).state, "invoiced");
  const stored = db.prepare("SELECT customer FROM invoice_history WHERE sequence = 3").get();
  assert.equal(stored.customer, db.prepare("SELECT customer FROM usage_months").get().customer);
  assert.notEqual(stored.customer, linked.billingCustomerId);

  db.exec("UPDATE invoice_history SET customer = 'other_owner' WHERE sequence = 2");
  const reopened = createMonthlyUsageLedger(db, owner);
  batch.observedAtMs = linked.observedAtMs;
  hold(reopened.reviewMonth(batch), "invoice_customer_conflict");
  hold(reopened.observeInvoice(linked), "invoice_customer_conflict");
  hold(reopened.observeInvoice(invoice(4, "void_pending", "original")), "invoice_customer_conflict");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM invoice_history").get().n, 3);
});

test("invoice observation, replay and void cannot adopt missing or changed usage owners", t => {
  for (const [sql, reason] of [
    ["DELETE FROM session_owners", "session_owner_conflict"],
    ["UPDATE session_owners SET session = lower(hex(zeroblob(32)))", "usage_owner_conflict"],
    ["DELETE FROM allowance_owners", "allowance_owner_conflict"],
    ["UPDATE allowance_owners SET deployment = 'other'", "allowance_owner_conflict"],
    ["UPDATE allowance_owners SET reference = lower(hex(zeroblob(32)))", "usage_owner_conflict"]
  ]) {
    for (const linked of [false, true]) {
      const { db, reviewMonth, observeInvoice } = setup(t);
      assert.equal(reviewMonth(month()).added, 2);
      const original = invoice(1, "invoiced", "original");
      if (linked) assert.equal(observeInvoice(original).state, "invoiced");
      db.exec(sql);
      const reopened = createMonthlyUsageLedger(db, owner);
      const before = db.prepare("SELECT total_changes() AS changes").get();
      hold(reopened.observeInvoice(original), reason);
      if (linked) hold(reopened.observeInvoice(invoice(2, "void_pending", "original")), reason);
      else hold(reopened.observeInvoice(invoice(1, "lost_response")), reason);
      if (sql.includes("allowance_owners")) {
        hold(reopened.observeInvoice(smsInvoice(1, "invoiced", "other")), reason);
      }
      assert.deepEqual(db.prepare("SELECT total_changes() AS changes").get(), before);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM invoice_history").get().n, Number(linked));
    }
  }
});

test("a correction cannot conceal an older ownership conflict from invoice replay or void", t => {
  const { db, reviewMonth, observeInvoice } = setup(t);
  assert.equal(reviewMonth(month()).added, 2);
  const original = invoice(1, "invoiced", "original");
  assert.equal(observeInvoice(original).state, "invoiced");
  const amended = correction();
  amended.observedAtMs = original.observedAtMs + 1;
  assert.equal(reviewMonth(amended).corrected, 1);
  assert.equal(observeInvoice(original).duplicate, true);
  db.exec(`UPDATE usage_history SET owner_binding = (SELECT owner_binding FROM usage_history WHERE kind = 'sms')
    WHERE kind = 'voice' AND version = 1`);
  const reopened = createMonthlyUsageLedger(db, owner);
  hold(reopened.observeInvoice(original), "usage_owner_conflict");
  hold(reopened.observeInvoice(invoice(2, "void_pending", "original")), "usage_owner_conflict");
  hold(reopened.reviewMonth(amended), "usage_owner_conflict");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM invoice_history").get().n, 1);
});

test("an old ledger cannot infer missing usage ownership from the current reservations", t => {
  const { db, reviewMonth, observeInvoice } = setup(t);
  assert.equal(reviewMonth(month()).added, 2);
  assert.equal(observeInvoice(invoice(1, "invoiced", "original")).state, "invoiced");
  db.exec("ALTER TABLE usage_history DROP COLUMN owner_binding");
  const schema = db.prepare("PRAGMA table_info(usage_history)").all();
  const rows = db.prepare("SELECT * FROM usage_history").all();
  assert.throws(() => createMonthlyUsageLedger(db, owner), /independent ownership reconciliation/);
  assert.deepEqual(db.prepare("PRAGMA table_info(usage_history)").all(), schema);
  assert.deepEqual(db.prepare("SELECT * FROM usage_history").all(), rows);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM invoice_history").get().n, 1);
});

test("a missing or conflicting allowance owner cannot be silently recreated on replay", t => {
  for (const sql of ["DELETE FROM allowance_owners", "UPDATE allowance_owners SET location = 'other'"]) {
    const { db, reviewMonth } = setup(t);
    assert.equal(reviewMonth(month()).status, "pending_invoice_review");
    db.exec(sql);
    const before = db.prepare("SELECT * FROM allowance_owners").all();
    hold(reviewMonth(month()), "allowance_owner_conflict");
    assert.deepEqual(db.prepare("SELECT * FROM allowance_owners").all(), before);
  }
});

test("a ledger without cancellation history cannot silently acquire an empty end register", t => {
  const { db, reviewMonth } = setup(t);
  assert.equal(reviewMonth(canceled(month())).added, 2);
  db.exec("DROP TABLE activation_ends");
  assert.throws(() => createMonthlyUsageLedger(db, owner), /independent ownership reconciliation/);
  assert.deepEqual(db.prepare("PRAGMA table_info(activation_ends)").all(), []);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM usage_history").get().n, 2);
});

test("a prior ledger missing location ownership is preserved for reconciliation", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE allowance_owners (month TEXT PRIMARY KEY) STRICT");
  db.exec("INSERT INTO allowance_owners VALUES ('legacy')");
  assert.throws(() => createMonthlyUsageLedger(db, owner), /independent ownership reconciliation/);
  assert.equal(db.prepare("SELECT month FROM allowance_owners").get().month, "legacy");
  assert.deepEqual(db.prepare("PRAGMA table_info(usage_months)").all(), []);
});

test("a prior location ledger lacking activation evidence stays untouched", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE allowance_owners (month TEXT PRIMARY KEY, location TEXT NOT NULL) STRICT");
  db.exec("INSERT INTO allowance_owners VALUES ('legacy','original')");
  db.exec("CREATE TABLE usage_months (month TEXT PRIMARY KEY, terms TEXT NOT NULL) STRICT");
  db.exec("INSERT INTO usage_months VALUES ('legacy','initial')");
  assert.throws(() => createMonthlyUsageLedger(db, owner), /independent ownership reconciliation/);
  assert.equal(db.prepare("SELECT location FROM allowance_owners").get().location, "original");
  assert.equal(db.prepare("SELECT terms FROM usage_months").get().terms, "initial");
  assert.deepEqual(db.prepare("PRAGMA table_info(usage_history)").all(), []);
});

test("invalid snapshots and contradictory lost acknowledgments cannot change local history", t => {
  const { db, reviewMonth, observeInvoice } = setup(t);
  const damaged = month();
  damaged.scenario.scenarioBasis = "live";
  hold(reviewMonth(damaged), "usage_snapshot_invalid");
  hold(reviewMonth(null), "usage_snapshot_invalid");
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM usage_months").get().count, 0);
  reviewMonth(month());
  hold(observeInvoice(null), "invoice_observation_invalid");
  for (const patch of [{ complete: true }, { providerUsageKey: "provider" }, { billingCustomerId: "synthetic_customer" },
    { exactMatches: 1 }, { invoiceKey: "provider" }, { readback: "independent" }]) {
    hold(observeInvoice({ ...invoice(1, "lost_response"), ...patch }), "invoice_readback_required");
  }
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM invoice_history").get().count, 0);
});

test("monthly voice totals aggregate distinct AI intervals before any rounding, excluding the human handoff", t => {
  const { reviewMonth } = setup(t);
  const scenario = input({ plan: "Launch", voiceMinutes: 50, smsSegments: 0 });
  scenario.smsRecords = [];
  scenario.records.push(call("fraction_a", 23456), call("fraction_b", 36544, january.startMs + 90000));
  const batch = month(scenario);
  const a = batch.snapshot.voice.sessions[1];
  a.handoffAtMs = a.closedAtMs;
  a.closedAtMs += 1000;
  a.supplierSeconds = 25;
  a.carrierEndedAtMs = a.closedAtMs + 600_000;
  batch.snapshot.voice.sessions.push(structuredClone(a));
  batch.scenario.records.push(structuredClone(scenario.records[1]));
  const result = reviewMonth(batch);
  noncharging(result);
  assert.equal(result.uniqueItems, 3);
  assert.deepEqual(result.monthlyVoice, { durationMs: 51 * 60_000, minutes: 51,
    excessMinutes: 1, basePlusVoiceMinor: 10_037, warning: "allowance_exceeded" });
  assert.equal(result.allowanceScenario.voice.overageMinor, null);
  assert.ok(result.holds.includes("fractional_voice_rounding_unresolved"));
});

test("a fractional month is retained for review without a monetary assumption", t => {
  const { reviewMonth } = setup(t);
  const scenario = input({ plan: "Launch" });
  scenario.records.push(call("fraction", 1));
  const batch = month(scenario);
  const result = reviewMonth(batch);
  noncharging(result);
  assert.equal(result.status, "reconciliation_required");
  assert.equal(result.monthlyVoice.durationMs, 100 * 60_000 + 1);
  assert.equal(result.monthlyVoice.minutes, null);
  assert.equal(result.monthlyVoice.warning, "allowance_exceeded");
  assert.equal(result.monthlyVoice.basePlusVoiceMinor, null);
  assert.equal(reviewMonth(batch).added, 0);
});

test("demo, pilot, missing activation and changed historical mappings cannot claim a paid session", t => {
  const { db, reviewMonth } = setup(t);
  for (const patch of [{ engagementType: "sales_demo" }, { engagementType: "free_test" },
    { origin: "pilot" }, { activationReference: null }, { subscriptionKey: "another" },
    { scope: { ...owner, locationKey: "second" } }, { termsVersion: "other" },
    { policyReviewVersion: "other" }, { startedAtMs: january.startMs + 1 },
    { acceptedAtMs: january.startMs + 1 }]) {
    const batch = month();
    Object.assign(batch.snapshot.service, patch);
    hold(reviewMonth(batch), "paid_service_unverified");
  }
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM usage_months").get().count, 0);
  const batch = month();
  batch.snapshot.service.origin = "reviewed_free_test";
  hold(reviewMonth(batch), "entry_evidence_invalid");
  reviewedTest(batch.snapshot);
  for (const edit of [
    s => { delete s.entry; }, s => { s.entry.scope.locationKey = "foreign"; },
    s => { s.entry.evidenceKey = "other"; }, s => { s.entry.testStatus = "in_progress"; },
    s => { s.entry.completedAtMs = s.entry.reviewedAtMs + 1; },
    s => { s.entry.reviewedAtMs = s.service.acceptedAtMs + 1; },
  ]) {
    const changed = structuredClone(batch);
    edit(changed.snapshot);
    hold(reviewMonth(changed), "entry_evidence_invalid");
  }
  assert.equal(reviewMonth(batch).added, 2);
  batch.mapping.evidenceReference = "other_history";
  hold(reviewMonth(batch), "month_binding_conflict");
});

test("a call already underway at activation cannot become paid when the AI connects", t => {
  for (const reviewed of [false, true]) {
    const { db, reviewMonth } = setup(t);
    const batch = month();
    const { service, entry } = batch.snapshot;
    entry.approvedAtMs = january.startMs - 3;
    service.acceptedAtMs = january.startMs - 1;
    service.startedAtMs = january.startMs;
    if (reviewed) reviewedTest(batch.snapshot);
    hold(reviewMonth(batch), "connection_time_unverified");
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM usage_months").get().n, 0);

    // A new allowance period during existing paid service is a different boundary.
    const ongoing = month();
    if (reviewed) reviewedTest(ongoing.snapshot);
    assert.equal(reviewMonth(ongoing).added, 2);
  }
});

test("carrier answer controls the activation boundary even when consent follows activation", t => {
  const { reviewMonth } = setup(t);
  const scenario = input();
  const [call] = scenario.records;
  call.startMs += 5000;
  call.endMs += 5000;
  const batch = month(scenario);
  batch.snapshot.service.startedAtMs = january.startMs;
  const [voice] = batch.snapshot.voice.sessions;
  voice.carrierConnectedAtMs = january.startMs - 1;
  hold(reviewMonth(batch), "connection_time_unverified");
  voice.carrierConnectedAtMs = january.startMs;
  assert.equal(reviewMonth(batch).added, 2);
});

test("require independent final usage, orderly clocks, original company and exact session evidence", t => {
  const { reviewMonth, db } = setup(t);
  for (const [patch, reason] of [
    [{ engagementType: "free_test" }, "session_scope_conflict"],
    [{ engagementType: "sales_demo" }, "session_scope_conflict"],
    [{ activationReference: "unapproved" }, "session_scope_conflict"],
    [{ scope: { ...owner, locationKey: "foreign" } }, "session_scope_conflict"],
    [{ subscriptionKey: "another" }, "session_scope_conflict"],
    [{ finalUsageVerified: false }, "session_usage_unverified"],
    [{ supplierSeconds: null }, "session_usage_unverified"],
    [{ supplierSeconds: 1 }, "session_usage_conflict"],
    [{ supplierSeconds: Number.MAX_SAFE_INTEGER }, "session_usage_conflict"],
    [{ closedAtMs: null }, "connection_time_unverified"],
    [{ noticeCompletedAtMs: null }, "connection_time_unverified"],
    [{ consentAtMs: january.startMs - 3000 }, "connection_time_unverified"],
    [{ consentAtMs: january.startMs + 1 }, "connection_time_unverified"],
    [{ carrierEndedAtMs: january.endMs }, "connection_time_unverified"],
    [{ connectedAtMs: january.startMs - 10_000 }, "connection_time_unverified"],
    [{ connectedAtMs: january.startMs + 1 }, "connection_time_conflict"],
    [{ handoffAtMs: january.startMs + 100 }, "connection_time_conflict"],
  ]) {
    const batch = month();
    Object.assign(batch.snapshot.voice.sessions[0], patch);
    hold(reviewMonth(batch), reason);
  }
  for (const patch of [{ complete: false }, { scope: { ...owner, clientId: "other" } },
    { revision: "f".repeat(64) }, { subscriptionKey: "foreign" }]) {
    const batch = month();
    Object.assign(batch.snapshot.voice, patch);
    hold(reviewMonth(batch), "session_snapshot_unverified");
  }
  const missing = month();
  missing.snapshot.voice.sessions = [];
  hold(reviewMonth(missing), "session_usage_unverified");
  const conflict = month();
  const first = conflict.snapshot.voice.sessions[0];
  conflict.snapshot.voice.sessions.push({ ...first, supplierSeconds: first.supplierSeconds + 1 });
  hold(reviewMonth(conflict), "session_link_conflict");
  conflict.snapshot.voice.sessions[1].callKey = "unmatched";
  hold(reviewMonth(conflict), "session_unmatched");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM session_owners").get().n, 0);
});

test("a missing session owner cannot be recreated by replay or reassigned during correction", t => {
  const { db, reviewMonth } = setup(t);
  assert.equal(reviewMonth(month()).added, 2);
  db.exec("DELETE FROM session_owners");
  const reopened = createMonthlyUsageLedger(db, owner);
  const reassigned = correction();
  reassigned.snapshot.voice.sessions[0].sessionKey = "replacement_session";
  for (const batch of [month(), correction(), reassigned]) {
    hold(reopened.reviewMonth(batch), "session_owner_conflict");
  }
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM session_owners").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM usage_history").get().n, 2);
});

test("a matching reservation without usage history cannot count as a fresh session", t => {
  const { db, reviewMonth } = setup(t);
  assert.equal(reviewMonth(month()).added, 2);
  db.exec("DELETE FROM usage_history WHERE kind = 'voice'");
  hold(reviewMonth(month()), "session_owner_conflict");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM usage_history").get().n, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM session_owners").get().n, 1);
});

test("one session cannot acquire a second call identity or change during a correction after restart", t => {
  const reopen = persistentLedger(t);
  const original = month();
  assert.equal(reopen().reviewMonth(original).added, 2);
  const extra = input();
  extra.records.push(call("another_leg", 60_000));
  extra.snapshot.revision = "e".repeat(64);
  const changed = month(extra);
  changed.snapshot.voice.sessions[1].sessionKey = changed.snapshot.voice.sessions[0].sessionKey;
  hold(reopen().reviewMonth(changed), "session_owner_conflict");
  const amendment = correction();
  amendment.snapshot.voice.sessions[0].sessionKey = "another_session";
  hold(reopen().reviewMonth(amendment), "session_owner_conflict");
  assert.equal(reopen().reviewMonth(original).revisionCount, 2);
});

function withParent(batch = month(), parent = "a".repeat(64), account = "b".repeat(64)) {
  batch.snapshot.voice.carrierAccountKey = account;
  batch.snapshot.voice.carrierRead = { ...batch.scenario.period, observedAtMs: batch.observedAtMs };
  for (const row of batch.snapshot.voice.sessions) {
    row.carrierParentKey = parent;
    row.carrierLegsKey = "e".repeat(64);
  }
  return batch;
}

test("one carrier parent cannot double a caller interval under a new call and session", t => {
  const { db, reviewMonth } = setup(t);
  const scenario = input({ plan: "Launch", voiceMinutes: 1 });
  scenario.smsRecords = [];
  scenario.records.push(call("second_leg", 60000));
  const batch = withParent(month(scenario));
  hold(reviewMonth(batch), "carrier_parent_owner_conflict");
  assert.equal(db.prepare("SELECT count(*) n FROM usage_history").get().n, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM session_owners").get().n, 0);
  delete batch.snapshot.voice.sessions[1].carrierParentKey;
  hold(reviewMonth(batch), "carrier_parent_unverified");
  batch.scenario.records[1] = structuredClone(batch.scenario.records[0]);
  batch.snapshot.voice.sessions[1] = structuredClone(batch.snapshot.voice.sessions[0]);
  const one = reviewMonth(batch);
  assert.equal(one.uniqueItems, 1);
  assert.equal(one.monthlyVoice.durationMs, 60000);
  assert.equal(reviewMonth(batch).added, 0);
  noncharging(one);
});

test("carrier parent proof requires opaque complete references and stable activation coverage", t => {
  const { reviewMonth } = setup(t);
  for (const change of [
    voice => { delete voice.carrierAccountKey; },
    voice => { delete voice.sessions[0].carrierParentKey; },
    voice => { delete voice.sessions[0].carrierLegsKey; },
    voice => { voice.carrierAccountKey = "AC" + "1".repeat(32); },
    voice => { voice.sessions[0].carrierParentKey = "CA" + "2".repeat(32); },
    voice => { voice.sessions[0].carrierParentKey = null; },
    voice => { voice.sessions[0].carrierAccountKey = "c".repeat(64); },
  ]) {
    const batch = withParent();
    change(batch.snapshot.voice);
    hold(reviewMonth(batch), "carrier_parent_unverified");
  }
  assert.equal(reviewMonth(withParent()).added, 2);
  hold(reviewMonth(month()), "activation_history_conflict");
  hold(reviewMonth(withParent(month(), undefined, "c".repeat(64))), "activation_history_conflict");
  const legacy = setup(t);
  assert.equal(legacy.reviewMonth(month()).added, 2);
  hold(legacy.reviewMonth(withParent()), "activation_history_conflict");
  assert.equal(legacy.reviewMonth(month()).added, 0);
});

test("carrier parent ownership survives restart, correction and the next allowance period", t => {
  const reopen = persistentLedger(t);
  assert.equal(reopen().reviewMonth(withParent()).added, 2);
  assert.equal(reopen().reviewMonth(withParent()).added, 0);
  hold(reopen().reviewMonth(withParent(correction(), "c".repeat(64))), "carrier_parent_owner_conflict");
  assert.equal(reopen().reviewMonth(withParent(correction())).corrected, 1);
  assert.equal(reopen().reviewMonth(withParent(correction())).corrected, 0);
  const period = { startMs: january.endMs, endMs: Date.UTC(2026, 2, 1) };
  const scenario = input({ period });
  scenario.records[0].callKey = "different_call";
  scenario.smsRecords = [];
  hold(reopen().reviewMonth(month(scenario)), "activation_history_conflict");
  hold(reopen().reviewMonth(withParent(month(scenario))), "carrier_parent_owner_conflict");
  assert.equal(reopen().reviewMonth(withParent(month(scenario), "c".repeat(64))).added, 1);
});

test("a carrier parent coverage conflict cannot conceal an independently observed cancellation", t => {
  const reopen = persistentLedger(t);
  assert.equal(reopen().reviewMonth(withParent()).added, 2);
  hold(reopen().reviewMonth(canceled(month())), "activation_history_conflict");
  hold(reopen().reviewMonth(withParent(nextMonth(), "c".repeat(64))), "cancellation_history_conflict");
  assert.equal(reopen().reviewMonth(withParent(canceled(month()))).added, 0);
});

test("carrier parent ownership spans companies in one provider account and survives invoice replay", t => {
  const { db, reviewMonth, observeInvoice } = setup(t);
  assert.equal(reviewMonth(withParent()).added, 2);
  const other = { ...owner, clientId: "other_company", crmAccountId: "other_account",
    crmDealId: "10000003", deploymentId: "other_deployment", billingOrganizationId: "other_org" };
  const peer = createMonthlyUsageLedger(db, other);
  const batch = otherSubscription(other, "other_reference", "other_customer");
  hold(peer.reviewMonth(withParent(batch)), "carrier_parent_owner_conflict");
  assert.equal(peer.reviewMonth(withParent(batch, undefined, "c".repeat(64))).added, 2);
  const observed = invoice(1, "invoiced", "first");
  assert.equal(observeInvoice(observed).state, "invoiced");
  const alter = db.prepare("UPDATE carrier_activation_accounts SET account = ? WHERE account = ?");
  alter.run("d".repeat(64), "b".repeat(64));
  hold(observeInvoice(observed), "usage_owner_conflict");
  alter.run("b".repeat(64), "d".repeat(64));
  assert.equal(observeInvoice(observed).state, "invoiced");
  db.exec("DELETE FROM carrier_parent_owners");
  hold(observeInvoice(observed), "usage_owner_conflict");
  hold(reviewMonth(withParent({ ...month(), observedAtMs: observed.observedAtMs })), "carrier_parent_owner_conflict");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM carrier_parent_owners").get().n, 0);
});

test("concurrent access cannot report a duplicate while ownership is uncommitted", t => {
  const directory = mkdtempSync(join(tmpdir(), "billing-lock-"));
  const file = join(directory, "ledger.sqlite");
  const first = new DatabaseSync(file);
  const second = new DatabaseSync(file);
  t.after(() => { first.close(); second.close(); unlinkSync(file); rmdirSync(directory); });
  const ledger = createMonthlyUsageLedger(first, owner);
  const observer = createMonthlyUsageLedger(second, owner);
  first.exec("BEGIN IMMEDIATE");
  hold(observer.reviewMonth(month()), "ledger_busy");
  first.exec("ROLLBACK");
  assert.equal(ledger.reviewMonth(month()).added, 2);
  assert.equal(observer.reviewMonth(month()).added, 0);
});
