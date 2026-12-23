"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { prepareCompanyCallsPage, prepareFilteredCompanyCallsPage,
  prepareReleasedReportsPage, prepareReviewedConversationRead, verifyReviewedConversationReadBytes,
  prepareLaunchConversationRead, verifyLaunchConversationRead } =
  require("../company-call-report-projection");
const ERROR = /^Invalid company call\/report projection evidence$/;

function fixture(resource = "calls", suffix = "a") {
  const observedAt = "2026-10-12T12:00:00.000Z";
  const owner = { clientId: `synthetic-client-${suffix}`, deploymentId: `synthetic-deployment-${suffix}`,
    configurationVersion: "synthetic-config-v1" };
  const company = { principalId: `synthetic-principal-${suffix}`, auditActorId: `synthetic-actor-${suffix}`,
    contact: { id: `synthetic-contact-${suffix}`, accountId: `synthetic-crm-${suffix}` },
    companyMappings: [{ creatorAccountId: `synthetic-company-${suffix}`, crmAccountId: `synthetic-crm-${suffix}`, active: true }] };
  const calls = ["c", "a", "b"].map((key, index) => ({ ...owner, callKey: key.repeat(64),
    startedAt: index === 0 ? "2026-10-12T10:00:00.000Z" : "2026-10-12T11:00:00.000Z",
    endedAt: null, outcome: "unresolved" }));
  const reports = ["c", "a", "b", "d", "e", "f", "g"].map((key, index) => ({ ...owner,
    reportKey: `synthetic-report-${key}`, periodStart: "2026-10-01", periodEnd: "2026-10-07",
    releaseState: index === 3 ? "draft" : index === 4 ? "withdrawn" : "released",
    releaseRevision: "synthetic-release-v1", releasedAt: index === 0 ? "2026-10-11T10:00:00.000Z" : "2026-10-11T11:00:00.000Z",
    artifact: index === 6 ? null : { version: "synthetic-artifact-v1", sha256: "a".repeat(64), accepted: index !== 5 } }));
  const reportGrants = reports.map(r => ({ principalId: company.principalId,
    creatorAccountId: company.companyMappings[0].creatorAccountId, reportKey: r.reportKey,
    operation: "reports.view", active: true, releaseRevision: r.releaseRevision,
    artifactVersion: "synthetic-artifact-v1", artifactSha256: "a".repeat(64), revision: "synthetic-report-grant-v1" }));
  reportGrants.push({ ...reportGrants[1], operation: "reports.download" });
  return {
    resource,
    input: { Account: company.companyMappings[0].creatorAccountId, limit: 2, cursor: null },
    trusted: { environment: "development", organizationId: "synthetic-org", observedAt, complete: true, company,
      readGrant: { principalId: company.principalId, creatorAccountId: company.companyMappings[0].creatorAccountId,
        operation: `${resource}.read`, active: true, revision: "synthetic-read-v1" },
      sourceBinding: { ...owner, creatorAccountId: company.companyMappings[0].creatorAccountId,
        crmAccountId: company.contact.accountId, sourceRevision: "synthetic-source-v1", active: true, revision: "synthetic-binding-v1" },
      reportGrants: resource === "reports" ? reportGrants : null },
    evidence: { environment: "development", organizationId: "synthetic-org", observedAt, complete: true,
      snapshotId: "synthetic-snapshot-v1", watermark: observedAt, sourceRevision: "synthetic-source-v1", ...owner,
      items: resource === "reports" ? reports : calls },
    policy: { expectedEnvironment: "development", expectedOrganizationId: "synthetic-org",
      asOf: "2026-10-12T12:00:30.000Z", maxAgeMs: 60000 },
  };
}
function run(f) {
  return (f.resource === "calls" ? prepareCompanyCallsPage : prepareReleasedReportsPage)(f.input, f.trusted, f.evidence, f.policy);
}
function denied(f) { assert.throws(() => run(f), error => error instanceof TypeError && ERROR.test(error.message)); }
function frozen(value) {
  if (value && typeof value === "object") {
    assert.equal(Object.isFrozen(value), true);
    for (const child of Object.values(value)) frozen(child);
  }
}

const syntheticBytes = () => Buffer.from([7, 41, 19, 83]);

function conversation(suffix = "a") {
  const f = fixture("calls", suffix);
  const target = f.evidence.items[0];
  target.endedAt = "2026-10-12T10:01:00.000Z";
  target.outcome = "potential_job";
  f.input = { Account: f.input.Account, callKey: target.callKey };
  const { clientId, deploymentId, configurationVersion, sourceRevision, observedAt } = f.evidence;
  const selected = { callKey: target.callKey, clientId, deploymentId, configurationVersion, sourceRevision,
    sourceVersion: 3 };
  f.evidence.detail = { ...selected, handled: true, analysisComplete: true, contentWithheld: false };
  f.trusted.conversationView = { ...selected, environment: f.evidence.environment,
    organizationId: f.evidence.organizationId, observedAt, complete: true,
    principalId: f.trusted.company.principalId, creatorAccountId: f.input.Account,
    crmAccountId: f.trusted.company.contact.accountId, operation: "calls.conversation.view",
    active: true, revision: "view-1", consent: "retention_and_company_view", review: "released", coverage: "complete",
    reviewedAt: "2026-10-12T10:05:00.000Z", validUntil: "2026-10-13T00:00:00.000Z",
    retentionUntil: "2026-10-14T00:00:00.000Z", sha256: createHash("sha256").update(syntheticBytes()).digest("hex") };
  return f;
}
const planView = f => prepareReviewedConversationRead(f.input, f.trusted, f.evidence, f.policy);
const viewError = error => error instanceof TypeError && ERROR.test(error.message);

const { launchHistoryFixture, NOW: launchNow } =
  require("../../../../zoho-catalyst/revenue-desk-call-runtime/paid-agent-acceptance/helpers/launch-call-history");

// Start with a signed synthetic phone event and its actual office claim.
// Only the independent company grants, source certification and reviewed
// artifact are simulated at this boundary. No provider or paid profile.
function launchReview(history, now, change = () => {}) {
  const f = conversation();
  const { clientId, configurationVersion, callKey, callRevision, startedAt, endedAt, observedAt } = history;
  const { trusted, evidence, policy } = f;
  const selection = { clientId, configurationVersion };
  Object.assign(trusted.sourceBinding, selection);
  Object.assign(evidence, selection, { history, observedAt, watermark: endedAt, items: [
    { ...selection, deploymentId: evidence.deploymentId, callKey, startedAt, endedAt, outcome: "potential_job" },
  ] });
  f.input.callKey = callKey;
  Object.assign(evidence.detail, selection, { callKey });
  trusted.observedAt = policy.asOf = new Date(now).toISOString();
  const view = trusted.conversationView;
  Object.assign(view, selection, { callKey, callRevision, redaction: "verified", observedAt: trusted.observedAt,
    reviewedAt: endedAt, validUntil: new Date(Date.parse(endedAt) + 60000).toISOString(),
    retentionUntil: new Date(Date.parse(endedAt) + 90000).toISOString() });
  const content = { schemaVersion: 1, callRevision, sourceVersion: view.sourceVersion, revision: view.revision,
    rows: [{ speaker: "caller", text: "[details withheld]" }, { speaker: "assistant", text: "Synthetic review" }] };
  change(content);
  f.bytes = Buffer.from(JSON.stringify(content));
  view.sha256 = createHash("sha256").update(f.bytes).digest("hex");
  f.plan = () => prepareLaunchConversationRead(f.input, trusted, evidence, policy);
  f.finish = (plan, bytes = f.bytes) => verifyLaunchConversationRead(plan, bytes, f.input, trusted, evidence, policy);
  return f;
}

test("a reviewed Launch copy follows the exact admitted call and a late office acknowledgment without another send", async t => {
  const h = await launchHistoryFixture(t);
  const snapshot = async (offset, confirmed) => launchReview(await h.read({
    now: () => launchNow + offset,
    readOfficeAcknowledgment: confirmed ? r => ({ ...r, status: "office_acknowledged" }) : () => null,
  }), launchNow + offset);
  const first = await snapshot(6000, false), later = await snapshot(8000, false);
  const before = later.finish(first.plan());
  assert.equal(before.handoffStatus, "sent");
  assert.equal(before.officeAcknowledged, false);
  assert.equal(before.review, "redacted");
  assert.equal(before.rows.length, 2);
  frozen(before);
  const changed = await snapshot(10000, true), current = await snapshot(12000, true);
  const started = later.plan();
  assert.throws(() => changed.finish(started), viewError);
  assert.throws(() => current.finish(started), viewError);
  const after = current.finish(changed.plan());
  assert.equal(after.handoffStatus, "acknowledged");
  assert.equal(after.officeAcknowledged, true);
  assert.ok(after.rows[0].text === "[details withheld]");
  assert.deepEqual(Object.keys(after).sort(), ["endedAt", "handoffStatus", "officeAcknowledged", "review", "rows", "startedAt"]);
  assert.deepEqual(current.bytes, first.bytes);
  h.assertUnchanged();
});

test("a Launch review refuses stale, foreign, revoked, unreviewed or corrected evidence on either side of the read", async t => {
  const h = await launchHistoryFixture(t);
  const initial = await h.read(), current = await h.read({ now: () => launchNow + 9000 });
  const start = () => launchReview(initial, launchNow + 6000).plan();
  for (const change of [
    f => { f.evidence.history = null; },
    f => { f.evidence.history.clientId = "other"; },
    f => { f.evidence.history.callKey = "b".repeat(64); },
    f => { f.evidence.history.configurationVersion = "other"; },
    f => { f.evidence.history.callRevision = "c".repeat(64); },
    f => { f.evidence.history.environment = "production"; },
    f => { f.evidence.history.startedAt = f.evidence.history.endedAt; },
    f => { f.evidence.history.observedAt = f.evidence.history.startedAt; },
    f => { f.evidence.history.officeAcknowledged = true; },
    f => { f.evidence.history.recording = true; },
    f => { f.trusted.conversationView.consent = "withdrawn"; },
    f => { f.trusted.conversationView.redaction = "pending"; },
    f => { f.trusted.conversationView.callRevision = "d".repeat(64); },
    f => { f.trusted.company.principalId = "other"; },
  ]) {
    const later = launchReview(structuredClone(current), launchNow + 9000);
    change(later);
    assert.throws(later.plan, viewError);
    assert.throws(() => later.finish(start()), viewError);
  }
  const corrected = launchReview(current, launchNow + 9000);
  corrected.evidence.detail.sourceVersion++;
  corrected.trusted.conversationView.sourceVersion++;
  assert.throws(() => corrected.finish(start()), viewError);
  for (const change of [
    r => { r.callRevision = "c".repeat(64); },
    r => { r.sourceVersion++; },
    r => { r.revision = "superseded"; },
    r => { r.rows.push({ speaker: "caller", text: "1234567" }); },
    r => { r.rows.push({ speaker: "caller", text: "123" }, { speaker: "caller", text: "4567" }); },
    r => { r.rows.push({ speaker: "assistant", text: "(１２３)" }, { speaker: "assistant", text: "４５-" },
      { speaker: "assistant", text: "６７" }); },
    r => { r.rows[0].speaker = "assistant"; },
    r => { r.rows[0].text = "test@example.invalid"; },
    r => { r.rows[0].audio = ""; },
    r => { r.rows[0].text = "<tag>"; },
  ]) {
    const plan = launchReview(initial, launchNow + 6000, change).plan();
    assert.throws(() => launchReview(current, launchNow + 9000, change).finish(plan), viewError);
  }
  h.f.consent.status = "revoked";
  assert.equal(await h.read({ now: () => launchNow + 10000 }), null);
  h.assertUnchanged();
});

test("conversation view matches an exact company and a reviewed version without changing lists", () => {
  const a = conversation("a"), b = conversation("b");
  for (const f of [a, b]) {
    const plan = planView(f);
    assert.equal(plan.callKey, f.input.callKey);
    assert.equal(plan.sha256, f.trusted.conversationView.sha256);
    assert.equal(plan.operation, "calls.conversation.view");
    assert.equal(plan.clientId, f.trusted.sourceBinding.clientId);
    assert.doesNotMatch(JSON.stringify(plan), /text|transcript|recording|url|intent|summary|phone/i);
    frozen(plan);
    denied(f);
  }
  for (const mutate of [
    f => { f.input.Account = b.input.Account; },
    f => { f.trusted.conversationView = b.trusted.conversationView; },
    f => { f.evidence.detail = b.evidence.detail; },
    f => { f.evidence = b.evidence; },
    f => { f.evidence.items[1] = b.evidence.items[1]; },
  ]) {
    const f = conversation();
    mutate(f);
    assert.throws(() => planView(f), viewError);
  }
});

test("conversation view denies missing, withheld, unreviewed or unconsented content", () => {
  for (const mutate of [
    f => { delete f.trusted.conversationView; },
    f => { f.trusted.readGrant.active = false; },
    f => { f.trusted.conversationView.operation = "calls.read"; },
    f => { f.trusted.conversationView.active = false; },
    f => { f.trusted.conversationView.consent = "withdrawn"; },
    f => { f.trusted.conversationView.coverage = "partial"; },
    f => { f.trusted.conversationView.review = "pending"; },
    f => { f.trusted.conversationView.validUntil = f.policy.asOf; },
    f => { f.trusted.conversationView.retentionUntil = f.policy.asOf; },
    f => { f.trusted.conversationView.observedAt = "2026-10-12T11:00:00.000Z"; },
    f => { f.trusted.conversationView.observedAt = f.policy.asOf; },
    f => { f.trusted.conversationView.reviewedAt = "2026-10-12T09:00:00.000Z"; },
    f => { f.trusted.conversationView.sha256 = ""; },
    f => { f.evidence.complete = false; },
    f => { f.evidence.detail = null; },
    f => { f.evidence.detail.handled = false; },
    f => { delete f.evidence.detail.analysisComplete; },
    f => { f.evidence.detail.analysisComplete = false; },
    f => { f.evidence.detail.contentWithheld = true; },
    f => { f.evidence.detail.sourceVersion++; },
    f => { f.evidence.items[0].outcome = "sensitive_data_ended"; },
    f => { f.evidence.items[0].outcome = "configuration_failure"; },
    f => { f.evidence.items[0].endedAt = null; },
    f => { f.input.callKey = f.evidence.items[1].callKey; },
    f => { f.input.operation = "calls.read"; },
    f => { f.evidence.detail.text = "forbidden"; },
    f => { f.evidence = null; },
    f => { f.trusted.sourceBinding = null; },
  ]) {
    const f = conversation();
    mutate(f);
    assert.throws(() => planView(f), viewError);
  }
});

test("conversation view rechecks the selected digest, revocation and correction after a delayed read", () => {
  const initial = conversation(), plan = planView(initial);
  const fresh = (suffix = "a") => {
    const f = conversation(suffix);
    f.evidence.observedAt = f.trusted.observedAt = f.trusted.conversationView.observedAt =
      f.policy.asOf = "2026-10-12T12:00:31.000Z";
    return f;
  };
  const finish = (f, started = planView(initial), bytes = syntheticBytes()) => verifyReviewedConversationReadBytes(
    started, bytes, f.input, f.trusted, f.evidence, f.policy);
  assert.throws(() => finish(initial), viewError);
  assert.throws(() => finish(fresh(), structuredClone(plan)), viewError);
  assert.throws(() => finish(fresh("b")), viewError);
  for (const value of [plan.sha256, Buffer.alloc(0), Buffer.alloc(4), new Uint8Array(syntheticBytes()),
    Buffer.from(new SharedArrayBuffer(4)), Buffer.alloc(2 * 1024 * 1024 + 1)]) {
    const started = planView(initial);
    assert.throws(() => finish(fresh(), started, value), viewError);
    assert.throws(() => finish(fresh(), started), viewError);
  }
  for (const mutate of [
    f => { f.trusted.conversationView.consent = "withdrawn"; },
    f => { f.trusted.conversationView.revision = "view-2"; },
    f => { f.trusted.conversationView.active = false; },
    f => { f.trusted.conversationView.observedAt = plan.checkedAt; },
    f => { f.trusted.conversationView.retentionUntil = f.policy.asOf; },
    f => { f.trusted.sourceBinding.revision = "changed"; },
    f => { f.evidence.items[0].outcome = "spam"; },
    f => { f.evidence.detail.sourceVersion = f.trusted.conversationView.sourceVersion = 4; },
    f => { f.trusted.conversationView.sha256 = "e".repeat(64); },
    f => { f.evidence.detail.contentWithheld = true; },
    f => { f.evidence.detail.analysisComplete = false; },
  ]) {
    const f = fresh();
    mutate(f);
    assert.throws(() => finish(f), viewError);
  }
  const original = syntheticBytes(), copy = finish(fresh(), plan, original);
  original.fill(0);
  assert.deepEqual(copy, syntheticBytes());
  assert.notEqual(copy.buffer, original.buffer);
  assert.throws(() => finish(fresh(), plan), viewError);
});

function filteredFixture() {
  const f = fixture();
  f.input.filters = { outcome: "all", dateRange: null };
  return f;
}
function filtered(f) {
  return prepareFilteredCompanyCallsPage(f.input, f.trusted, f.evidence, f.policy);
}
function filterDenied(f) {
  assert.throws(() => filtered(f), error => error instanceof TypeError && ERROR.test(error.message));
}

test("filtered calls: opt-in preserves the existing API and sanitized output", () => {
  const original = fixture(), f = filteredFixture();
  original.input.limit = f.input.limit = 100;
  const before = structuredClone(f);
  assert.deepEqual(filtered(f), run(original));
  assert.deepEqual(f, before);
  denied(f); // Existing entry points do not silently accept filtering options.
  filterDenied(original); // The opt-in entry point requires explicit filters.
});

test("filtered calls: each canonical outcome is selected without inferring a booking", () => {
  // Read the owning runtime contract, not a second copy of the portal enum.
  // A new canonical outcome must fail here until the portal supports it.
  const contract = JSON.parse(fs.readFileSync(path.resolve(__dirname,
    "../../../../zoho-catalyst/revenue-desk-call-runtime/functions/revenue_desk_call_gateway/contracts/revenue-desk-call-contract.json"), "utf8"));
  assert.ok(Array.isArray(contract.outcomes) && contract.outcomes.length > 0);
  const outcomes = contract.outcomes.map(row => row.value);
  assert.equal(new Set(outcomes).size, outcomes.length);
  assert.ok(outcomes.every(value => typeof value === "string" && value !== "all"));
  for (const outcome of outcomes) {
    const f = filteredFixture();
    f.evidence.items[0].outcome = outcome;
    f.evidence.items[1].outcome = f.evidence.items[2].outcome = outcome === "spam" ? "unresolved" : "spam";
    f.input.filters.outcome = outcome;
    const result = filtered(f);
    assert.deepEqual(result.items.map(row => row.callKey), ["c".repeat(64)]);
    assert.deepEqual(Object.keys(result.items[0]), ["callKey", "startedAt", "endedAt", "outcome"]);
    assert.equal(result.items[0].outcome, outcome);
    assert.equal(result.hasMore, false);
  }
});

test("filtered calls: outcome and inclusive UTC start-date filters intersect before paging", () => {
  const f = filteredFixture();
  f.input.limit = 1;
  f.input.filters = { outcome: "unresolved", dateRange: { start: "2026-10-10", end: "2026-10-11" } };
  const template = f.evidence.items[0];
  f.evidence.items = [
    { ...template, callKey: "a".repeat(64), startedAt: "2026-10-10T00:00:00.000Z" },
    { ...template, callKey: "b".repeat(64), startedAt: "2026-10-11T23:59:59.999Z",
      endedAt: "2026-10-12T00:00:01.000Z" },
    { ...template, callKey: "c".repeat(64), startedAt: "2026-10-12T00:00:00.000Z" },
    { ...template, callKey: "d".repeat(64), startedAt: "2026-10-09T23:59:59.999Z" },
    { ...template, callKey: "e".repeat(64), startedAt: "2026-10-11T23:59:59.999Z", outcome: "spam" },
  ];
  const first = filtered(f);
  assert.equal(first.items[0].callKey, "b".repeat(64));
  assert.equal(first.hasMore, true);
  f.input.cursor = first.nextCursor;
  f.evidence.items.reverse();
  const second = filtered(f);
  assert.equal(second.items[0].callKey, "a".repeat(64));
  assert.equal(second.hasMore, false);
  assert.equal(second.nextCursor, null);
  assert.deepEqual(filtered(f), second);
});

test("filtered calls: unknown, certified empty and no matches remain different states", () => {
  const f = filteredFixture();
  f.input.filters.outcome = "spam";
  assert.equal(filtered(f).state, "no_matches");
  assert.equal(filtered(f).sourceState, "available");
  assert.deepEqual(filtered(f).items, []);
  assert.equal(filtered(f).hasMore, false);
  assert.equal(filtered(f).nextCursor, null);
  f.evidence.items = [];
  assert.equal(filtered(f).state, "empty");
  assert.equal(filtered(f).sourceState, "empty");
  f.evidence = null;
  assert.equal(filtered(f).state, "unknown");
  assert.equal(filtered(f).items, null);
  f.trusted.sourceBinding = null;
  assert.equal(filtered(f).state, "unknown");
  f.input.filters.dateRange = { start: "2026-10-13", end: "2026-10-12" };
  filterDenied(f); // Missing data must not mask an invalid request.
});

test("filtered calls: excluded rows and current authority still validate before selection", () => {
  const mutations = [
    f => { f.evidence.items[0].clientId = "synthetic-other"; },
    f => { f.evidence.items[0].outcome = "confirmed_booking"; },
    f => { f.evidence.items[0].endedAt = "2026-10-12T09:59:59.999Z"; },
    f => { f.evidence.items[0].transcript = "synthetic-forbidden"; },
    f => { f.evidence.items.push({ ...f.evidence.items[0] }); },
    f => { f.evidence.complete = false; },
    f => { f.evidence.observedAt = "2026-10-12T11:59:29.999Z"; },
    f => { f.trusted.readGrant.active = false; },
    f => { f.trusted.readGrant.operation = "reports.read"; },
    f => { f.input.Account = "synthetic-company-b"; },
  ];
  for (const mutate of mutations) {
    const f = filteredFixture();
    f.input.filters = { outcome: "spam", dateRange: { start: "2026-10-01", end: "2026-10-02" } };
    mutate(f); filterDenied(f);
  }
});

test("filtered calls: continuation binds filter values and cannot cross API modes", () => {
  const mutations = [
    f => { f.input.filters.outcome = "unresolved"; },
    f => { f.input.filters.dateRange = { start: "2026-10-01", end: "2026-10-12" }; },
    f => { f.trusted.readGrant.revision = "synthetic-read-v2"; },
    f => { f.trusted.readGrant.active = false; },
    f => { f.evidence.snapshotId = "synthetic-snapshot-v2"; },
    f => { f.input.limit = 1; },
  ];
  for (const mutate of mutations) {
    const f = filteredFixture();
    f.input.cursor = filtered(f).nextCursor;
    mutate(f); filterDenied(f);
  }
  const f = filteredFixture();
  f.input.cursor = run(fixture()).nextCursor;
  filterDenied(f);
  const original = fixture();
  original.input.cursor = filtered(filteredFixture()).nextCursor;
  denied(original);
  const same = filteredFixture();
  same.input.cursor = filtered(same).nextCursor;
  same.input.filters = { dateRange: null, outcome: "all" };
  assert.equal(filtered(same).items[0].callKey, "c".repeat(64));
});

test("filtered calls: exact filter data rejects malformed dates and accessors without coercion", () => {
  let reads = 0;
  const getter = { dateRange: null };
  Object.defineProperty(getter, "outcome", { get() { reads++; return "all"; } });
  const nestedGetter = { end: "2026-10-12" };
  Object.defineProperty(nestedGetter, "start", { get() { reads++; return "2026-10-01"; } });
  const coercible = { toString() { reads++; return "all"; } };
  const bad = [null, [], {}, { outcome: "all" }, { outcome: "All", dateRange: null },
    { outcome: "confirmed_booking", dateRange: null }, { outcome: coercible, dateRange: null },
    { outcome: "all", dateRange: null, extra: true },
    { outcome: "all", dateRange: null, [Symbol("extra")]: true },
    Object.create({ outcome: "all", dateRange: null }), getter,
    { outcome: "all", dateRange: nestedGetter },
    ...[
      { start: "2026-10-12", end: "2026-10-01" },
      { start: "2026-02-29", end: "2026-10-12" },
      { start: "2026-10-01", end: "2026-10-12T00:00:00.000Z" },
      { start: "2026-10-01", end: "2026-10-12", timeZone: "UTC" },
      { start: "2026-1-1", end: "2026-10-12" },
    ].map(dateRange => ({ outcome: "all", dateRange }))];
  for (const filters of bad) {
    const f = filteredFixture(); f.input.filters = filters; filterDenied(f);
  }
  assert.equal(reads, 0);
  const f = filteredFixture();
  f.input.filters = Object.assign(Object.create(null), { outcome: "all", dateRange: null });
  assert.equal(filtered(f).state, "available");
});

test("filtered calls: immutable detached results do not mutate inputs or saved filters", () => {
  const f = filteredFixture(), before = structuredClone(f), result = filtered(f);
  frozen(result);
  assert.deepEqual(f, before);
  const snapshot = JSON.stringify(result);
  f.evidence.items[1].outcome = "spam";
  f.input.filters.outcome = "spam";
  assert.equal(JSON.stringify(result), snapshot);
  assert.throws(() => result.items.push({}), TypeError);
});

for (const resource of ["calls", "reports"]) {
  test(`${resource}: independent company projections expose only permitted list fields`, () => {
    const a = fixture(resource), b = fixture(resource, "b");
    a.input.limit = b.input.limit = 100;
    const result = run(a);
    assert.equal(result.items.length, 3);
    assert.deepEqual(run(b), result);
    const json = JSON.stringify(result);
    for (const forbidden of ["principal", "clientId", "deploymentId", "configurationVersion", "sha256",
      "artifactVersion", "sourceRevision", "crmAccount", "transcript", "recording", "url", "releaseRevision"]) {
      assert.equal(json.includes(forbidden), false, forbidden);
    }
    assert.equal(result.state, "available");
    assert.equal(result.hasMore, false);
    assert.equal(result.nextCursor, null);
  });

  test(`${resource}: stable timestamp/key pagination survives source reordering and rechecks current authority`, () => {
    const f = fixture(resource);
    f.input.limit = 1;
    const key = resource === "calls" ? "callKey" : "reportKey";
    const first = run(f);
    f.input.cursor = first.nextCursor;
    f.evidence.items.reverse();
    if (resource === "reports") f.trusted.reportGrants.reverse();
    const second = run(f);
    assert.deepEqual(run(f), second); // A repeated continuation returns the same page.
    f.input.cursor = second.nextCursor;
    const third = run(f);
    assert.deepEqual([first, second, third].map(page => page.items[0][key]), resource === "calls" ?
      ["a", "b", "c"].map(c => c.repeat(64)) : ["a", "b", "c"].map(c => `synthetic-report-${c}`));
    assert.equal(third.hasMore, false);
    assert.equal(third.nextCursor, null);
    assert.equal(new Set([first, second, third].map(page => page.items[0][key])).size, 3);
  });

  test(`${resource}: unknown and certified empty are distinct; missing binding cannot certify an empty source`, () => {
    const f = fixture(resource);
    f.evidence = null;
    assert.equal(run(f).state, "unknown");
    assert.equal(run(f).items, null);
    f.trusted.sourceBinding = null;
    f.trusted.reportGrants = null;
    assert.equal(run(f).state, "unknown");
    f.evidence = fixture(resource).evidence;
    f.evidence.items = [];
    denied(f);
    const empty = fixture(resource);
    empty.evidence.items = [];
    const result = run(empty);
    assert.equal(result.state, "empty");
    assert.deepEqual(result.items, []);
    assert.equal(result.hasMore, false);
  });

  const invalid = {
    "forged account": f => { f.input.Account = "synthetic-company-b"; },
    "foreign principal grant": f => { f.trusted.readGrant.principalId = "synthetic-principal-b"; },
    "foreign company grant": f => { f.trusted.readGrant.creatorAccountId = "synthetic-company-b"; },
    "service-area permission is not read permission": f => { f.trusted.readGrant.operation = "service-area-request"; },
    "billing permission is not read permission": f => { f.trusted.readGrant.operation = "billing.read"; },
    "revoked read grant": f => { f.trusted.readGrant.active = false; },
    "inactive source binding": f => { f.trusted.sourceBinding.active = false; },
    "wrong CRM contact relationship": f => { f.trusted.company.contact.accountId = "synthetic-crm-b"; },
    "duplicate mapping": f => { f.trusted.company.companyMappings.push({ ...f.trusted.company.companyMappings[0] }); },
    "canonical account alias": f => { f.trusted.company.companyMappings.push({ ...f.trusted.company.companyMappings[0], creatorAccountId: "synthetic-company-b" }); },
    "inactive mapping": f => { f.trusted.company.companyMappings[0].active = false; },
    "wrong source binding account": f => { f.trusted.sourceBinding.crmAccountId = "synthetic-crm-b"; },
    "wrong source client": f => { f.evidence.clientId = "synthetic-client-b"; },
    "wrong source deployment": f => { f.evidence.deploymentId = "synthetic-deployment-b"; },
    "wrong source configuration": f => { f.evidence.configurationVersion = "synthetic-other-config"; },
    "wrong source revision": f => { f.evidence.sourceRevision = "synthetic-other-source"; },
    "cross-tenant row": f => { f.evidence.items.at(-1).clientId = "synthetic-client-b"; },
    "cross-deployment row": f => { f.evidence.items.at(-1).deploymentId = "synthetic-deployment-b"; },
    "row configuration mismatch": f => { f.evidence.items.at(-1).configurationVersion = "synthetic-other-config"; },
    "duplicate row": f => { f.evidence.items.push(structuredClone(f.evidence.items[0])); },
    "wrong environment": f => { f.evidence.environment = "production"; },
    "wrong organization": f => { f.trusted.organizationId = "synthetic-other-org"; },
    "incomplete source": f => { f.evidence.complete = false; },
    "incomplete authority": f => { f.trusted.complete = false; },
    "stale source": f => { f.evidence.observedAt = "2026-10-12T11:59:29.999Z"; },
    "stale authorization": f => { f.trusted.observedAt = "2026-10-12T11:59:29.999Z"; },
    "future source": f => { f.evidence.observedAt = "2026-10-12T12:00:30.001Z"; },
    "future authorization": f => { f.trusted.observedAt = "2026-10-12T12:00:30.001Z"; },
    "watermark beyond observation": f => { f.evidence.watermark = "2026-10-12T12:00:00.001Z"; },
    "invalid watermark": f => { f.evidence.watermark = "not-an-instant"; },
    "zero page size": f => { f.input.limit = 0; },
    "oversize page": f => { f.input.limit = 101; },
    "fractional page size": f => { f.input.limit = 1.5; },
    "forged cursor": f => { f.input.cursor = {}; },
    "private URL field": f => { f.evidence.items[0].url = "synthetic-forbidden"; },
    "raw content field": f => { f.evidence.items[0].transcript = "synthetic-forbidden"; },
    "sparse collection": f => { delete f.evidence.items[1]; },
    "oversize snapshot": f => { f.evidence.items = Array(1001).fill(f.evidence.items[0]); },
  };
  for (const [name, mutate] of Object.entries(invalid)) {
    test(`${resource}: rejects ${name}`, () => { const f = fixture(resource); mutate(f); denied(f); });
  }

  test(`${resource}: cursor pins company, grant/binding revisions, page size and exact snapshot`, () => {
    const mutations = [
      f => { f.trusted.readGrant.revision = "synthetic-read-v2"; },
      f => { f.trusted.readGrant.active = false; },
      f => { f.trusted.sourceBinding.revision = "synthetic-binding-v2"; },
      f => { f.evidence.snapshotId = "synthetic-snapshot-v2"; },
      f => { f.evidence.items.pop(); },
      f => { f.input.limit = 3; },
      f => { f.evidence = null; },
      f => { f.evidence.observedAt = "2026-10-12T12:00:01.000Z"; },
      f => { f.policy.asOf = "2026-10-12T12:01:00.001Z"; },
    ];
    for (const mutate of mutations) {
      const f = fixture(resource);
      f.input.cursor = run(f).nextCursor;
      mutate(f);
      denied(f);
    }
    const a = fixture(resource), b = fixture(resource, "b");
    b.input.cursor = run(a).nextCursor;
    denied(b);
    a.input.cursor = structuredClone(run(a).nextCursor);
    denied(a); // Serialization is deliberately not an authenticated cursor transport.
  });

  test(`${resource}: exact freshness boundary and oldest constituent observation`, () => {
    const f = fixture(resource);
    f.trusted.observedAt = "2026-10-12T11:59:30.000Z";
    assert.equal(run(f).observedAt, f.trusted.observedAt);
    f.trusted.observedAt = "2026-10-12T11:59:29.999Z";
    denied(f);
  });

  test(`${resource}: fresh observation of unchanged historical data remains valid`, () => {
    const f = fixture(resource);
    f.evidence.watermark = "2026-10-11T12:00:00.000Z";
    if (resource === "calls") {
      for (const row of f.evidence.items) row.startedAt = "2026-10-10T11:00:00.000Z";
    }
    const result = run(f);
    assert.equal(result.state, "available");
    assert.equal(result.watermark, "2026-10-11T12:00:00.000Z");
    assert.equal(result.observedAt, "2026-10-12T12:00:00.000Z");
  });

  test(`${resource}: detached immutable output and no input mutation`, () => {
    const f = fixture(resource), before = structuredClone(f), result = run(f);
    assert.deepEqual(f, before);
    frozen(result);
    const snapshot = JSON.stringify(result);
    f.evidence.items[1][resource === "calls" ? "outcome" : "periodStart"] = "changed";
    assert.equal(JSON.stringify(result), snapshot);
    assert.throws(() => result.items.push({}), TypeError);
  });
}

test("calls: source chronology, key and outcome are validated without reclassifying canonical facts", () => {
  const mutations = [
    f => { f.evidence.items[0].startedAt = "2026-10-12T12:01:00.000Z"; },
    f => { f.evidence.items[0].endedAt = "2026-10-12T09:00:00.000Z"; },
    f => { f.evidence.items[0].endedAt = "2026-10-12T12:01:00.000Z"; },
    f => { f.evidence.items[0].callKey = "raw-provider-id"; },
    f => { f.evidence.items[0].outcome = "guessed"; },
    f => { f.trusted.reportGrants = []; },
  ];
  for (const mutate of mutations) { const f = fixture(); mutate(f); denied(f); }
});

test("reports: release, accepted immutable artifact and exact view grant are all required", () => {
  const mutations = [
    f => { f.evidence.items[0].releaseState = "draft"; },
    f => { f.evidence.items[0].releaseState = "withdrawn"; },
    f => { f.evidence.items[0].artifact = null; },
    f => { f.evidence.items[0].artifact.accepted = false; },
    f => { f.evidence.items[0].artifact.version = "synthetic-artifact-v2"; },
    f => { f.evidence.items[0].artifact.sha256 = "b".repeat(64); },
    f => { f.evidence.items[0].releaseRevision = "synthetic-release-v2"; },
    f => { f.trusted.reportGrants[0].active = false; },
    f => { f.trusted.reportGrants.splice(0, 1); },
  ];
  for (const mutate of mutations) {
    const f = fixture("reports"); f.input.limit = 100; mutate(f);
    assert.equal(run(f).items.some(r => r.reportKey === "synthetic-report-c"), false);
  }
  const f = fixture("reports");
  const result = run(f);
  assert.equal(result.items[0].canDownload, true);
  assert.equal(result.items[1].canDownload, false);
  f.trusted.reportGrants.find(g => g.operation === "reports.download").active = false;
  assert.equal(run(f).items[0].canDownload, false);
});

test("reports: hidden rows do not leak presence and cannot hide cross-company or malformed evidence", () => {
  const f = fixture("reports");
  f.evidence.items.forEach(r => { r.releaseState = "draft"; });
  const hidden = run(f);
  f.evidence.items = [];
  assert.deepEqual(run(f), hidden);
  const hiddenForeign = fixture("reports");
  hiddenForeign.evidence.items[3].clientId = "synthetic-client-b";
  denied(hiddenForeign);
});

test("reports: invalid release facts and ambiguous authorization reject", () => {
  const mutations = [
    f => { f.evidence.items[0].releaseState = "sent"; },
    f => { f.evidence.items[0].releaseRevision = null; },
    f => { f.evidence.items[0].releasedAt = null; },
    f => { f.evidence.items[0].releasedAt = "2026-10-12T12:00:00.001Z"; },
    f => { f.evidence.items[0].periodStart = "2026-10-08"; },
    f => { f.evidence.items[0].periodEnd = "2026-10-13"; },
    f => { f.evidence.items[0].artifact.sha256 = "invalid"; },
    f => { f.trusted.reportGrants.push({ ...f.trusted.reportGrants[0], active: false }); },
    f => { f.trusted.reportGrants[0].principalId = "synthetic-principal-b"; },
    f => { f.trusted.reportGrants[0].creatorAccountId = "synthetic-company-b"; },
    f => { f.trusted.reportGrants[0].operation = "billing.read"; },
    f => { f.trusted.reportGrants = null; },
  ];
  for (const mutate of mutations) { const f = fixture("reports"); mutate(f); denied(f); }
});

test("report continuation rejects withdrawal, artifact replacement and grant changes", () => {
  for (const mutate of [
    f => { f.evidence.items[0].releaseState = "withdrawn"; },
    f => { f.evidence.items[0].artifact.sha256 = "b".repeat(64); },
    f => { f.trusted.reportGrants[0].active = false; },
    f => { f.trusted.reportGrants[0].revision = "synthetic-grant-v2"; },
  ]) {
    const f = fixture("reports"); f.input.cursor = run(f).nextCursor; mutate(f); denied(f);
  }
});

test("strict data shapes reject getters, symbols, prototypes and custom array iteration without invocation", () => {
  let invoked = 0;
  const getter = { get() { invoked++; return "synthetic-company-a"; }, enumerable: true };
  const mutations = [
    f => { Object.defineProperty(f.input, "Account", getter); },
    f => { Object.defineProperty(f.trusted, "company", getter); },
    f => { Object.defineProperty(f.trusted.company.contact, "accountId", getter); },
    f => { Object.defineProperty(f.evidence.items, "0", getter); },
    f => { Object.defineProperty(f.evidence.items[0], "outcome", getter); },
    f => { f.evidence.items[Symbol.iterator] = () => { invoked++; return [][Symbol.iterator](); }; },
    f => { f.evidence.items[0].toJSON = () => { invoked++; return {}; }; },
    f => { f.input[Symbol("extra")] = true; },
    f => { f.input = Object.create(f.input); },
  ];
  for (const mutate of mutations) { const f = fixture(); mutate(f); denied(f); }
  assert.equal(invoked, 0);
});

test("module has no provider, writer, logging or implicit clock capabilities", () => {
  let invoked = 0;
  const forbidden = () => { invoked++; throw new Error("forbidden capability"); };
  const context = vm.createContext({ module: { exports: {} }, fetch: forbidden, XMLHttpRequest: forbidden,
    console: { log: forbidden, error: forbidden }, setTimeout: forbidden,
    require(name) {
      if (name === "node:crypto") return require("node:crypto");
      if (name === "../company-settings-requests/service-area-request-contract") return context.companyModule;
      return forbidden();
    } });
  const load = file => vm.runInContext(`(function(module, require) {\n${fs.readFileSync(file, "utf8")}\n})(module, require);`, context);
  load(path.resolve(__dirname, "../../company-settings-requests/service-area-request-contract.js"));
  context.companyModule = context.module.exports;
  context.module = { exports: {} };
  load(path.resolve(__dirname, "../company-call-report-projection.js"));
  vm.runInContext(`Date.now = () => { throw new Error("implicit clock"); };
    const f = ${JSON.stringify(fixture())};
    const first = module.exports.prepareCompanyCallsPage(f.input, f.trusted, f.evidence, f.policy);
    f.input.cursor = first.nextCursor;
    module.exports.prepareCompanyCallsPage(f.input, f.trusted, f.evidence, f.policy);`, context);
  assert.equal(invoked, 0);
});
