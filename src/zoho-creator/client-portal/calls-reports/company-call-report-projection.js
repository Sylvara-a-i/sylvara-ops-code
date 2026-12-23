"use strict";

const { createHash } = require("node:crypto");
const { assertCompanyIdentity } = require("../company-settings-requests/service-area-request-contract");
const continuations = new WeakMap();
const reportReads = new WeakMap();
const conversationReads = new WeakMap();
// Same maximum as the existing immutable report-delivery storage reader.
const MAX_PRIVATE_BYTES = 2 * 1024 * 1024;
const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const byteLength = Object.getOwnPropertyDescriptor(typedArrayPrototype, "byteLength").get;
const byteOffset = Object.getOwnPropertyDescriptor(typedArrayPrototype, "byteOffset").get;
const backingBuffer = Object.getOwnPropertyDescriptor(typedArrayPrototype, "buffer").get;
const arrayBufferLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "byteLength").get;
const OUTCOMES = Object.freeze(["potential_job", "existing_customer", "urgent_potential_job", "spam",
  "unsupported_service", "out_of_area", "other_general_inquiry", "sensitive_data_ended",
  "configuration_failure", "caller_abandoned", "unresolved"]);

function deny() { throw new TypeError("Invalid company call/report projection evidence"); }
function record(value, keys) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value))) deny();
  const actual = Reflect.ownKeys(value);
  if (actual.length !== keys.length || actual.some(key => !keys.includes(key))) deny();
  const copy = {};
  for (const key of keys) {
    const d = Object.getOwnPropertyDescriptor(value, key);
    if (!d || !Object.hasOwn(d, "value")) deny();
    copy[key] = d.value;
  }
  return copy;
}
function list(value) {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype ||
      value.length > 1000 || Reflect.ownKeys(value).length !== value.length + 1) deny();
  return Array.from({ length: value.length }, (_, i) => {
    const d = Object.getOwnPropertyDescriptor(value, String(i));
    if (!d || !Object.hasOwn(d, "value")) deny();
    return d.value;
  });
}
function id(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value)) deny();
  return value;
}
function hash(value) {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) deny();
  return value;
}
function instant(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) deny();
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || new Date(ms).toISOString() !== value) deny();
  return ms;
}
function date(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) deny();
  instant(value + "T00:00:00.000Z");
}
function digest(value) { return createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex"); }
function compare(a, b) { return a < b ? -1 : a > b ? 1 : 0; }
function freeze(value) {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

function reportPreference(value, policy, company, accountId) {
  if (value === null) return null;
  const saved = record(value, ["version", "environment", "organizationId", "principalId",
    "creatorAccountId", "crmAccountId", "resource", "dateRange"]);
  if (saved.version !== 1 || saved.environment !== policy.expectedEnvironment ||
      saved.organizationId !== policy.expectedOrganizationId || saved.principalId !== company.principalId ||
      saved.creatorAccountId !== accountId || saved.crmAccountId !== company.contact.accountId ||
      saved.resource !== "reports") deny();
  if (saved.dateRange !== null) {
    saved.dateRange = record(saved.dateRange, ["start", "end"]);
    date(saved.dateRange.start); date(saved.dateRange.end);
    if (saved.dateRange.start > saved.dateRange.end) deny();
  }
  return saved;
}

function callFilters(value) {
  const filters = record(value, ["outcome", "dateRange"]);
  if (filters.outcome !== "all" && !OUTCOMES.includes(filters.outcome)) deny();
  if (filters.dateRange !== null) {
    filters.dateRange = record(filters.dateRange, ["start", "end"]);
    date(filters.dateRange.start); date(filters.dateRange.end);
    if (filters.dateRange.start > filters.dateRange.end) deny();
  }
  return filters;
}

// Only the protected host can bind a current admission and office read to
// the complete company snapshot. A keypad choice grants no portal access.
function launchObservation(value, source, target, view) {
  const row = record(value, ["schemaVersion", "environment", "clientId", "configurationVersion", "callKey",
    "startedAt", "endedAt", "observedAt", "callRevision", "historyRevision", "handoffStatus", "officeAcknowledged"]);
  hash(row.callRevision); hash(row.historyRevision);
  if (row.schemaVersion !== 1 || source.environment !== "development" || row.environment !== source.environment ||
      row.clientId !== target.clientId || row.configurationVersion !== target.configurationVersion ||
      row.callKey !== target.callKey || row.callRevision !== view.callRevision || view.redaction !== "verified" ||
      row.startedAt !== target.startedAt || row.endedAt !== target.endedAt || instant(row.startedAt) >= instant(row.endedAt) ||
      instant(row.observedAt) < instant(row.endedAt) || instant(row.observedAt) > instant(source.observedAt) ||
      !["sent", "acknowledged"].includes(row.handoffStatus) ||
      row.officeAcknowledged !== (row.handoffStatus === "acknowledged")) deny();
  return row;
}

// This is an offline server consistency boundary, NOT an authenticator. A
// protected composition must supply fresh identity, grants and canonical source
// receipts. Browser-created trusted/evidence/policy objects confer no authority.
function project(resource, input, trusted, evidence, policy, mode = "list") {
  try {
    const withPreference = mode === "preferred", withCallFilters = mode === "filtered", withRead = mode === "read";
    const launch = mode === "launch";
    const withConversation = mode === "conversation" || launch;
    const withEntitlement = withPreference || withRead;
    const request = record(input, withConversation ? ["Account", "callKey"] :
      withRead ? ["Account", "reportKey", "operation"] :
      ["Account", "limit", "cursor", ...(withPreference ? ["preference"] : []),
      ...(withCallFilters ? ["filters"] : [])]);
    if (withConversation) hash(request.callKey);
    else if (withRead) {
      id(request.reportKey);
      if (!["reports.view", "reports.download"].includes(request.operation)) deny();
    } else if (!Number.isSafeInteger(request.limit) || request.limit < 1 || request.limit > 100) deny();
    const filters = withCallFilters ? callFilters(request.filters) : null;
    const p = record(policy, ["expectedEnvironment", "expectedOrganizationId", "asOf", "maxAgeMs",
      ...(withEntitlement ? ["reportEntitlementPolicyRevision"] : [])]);
    if (!["development", "stage", "production"].includes(p.expectedEnvironment) ||
        !Number.isSafeInteger(p.maxAgeMs) || p.maxAgeMs <= 0) deny();
    id(p.expectedOrganizationId);
    const asOf = instant(p.asOf);
    function receipt(value, keys) {
      const r = record(value, ["environment", "organizationId", "observedAt", "complete", ...keys]);
      const age = asOf - instant(r.observedAt);
      if (r.complete !== true || r.environment !== p.expectedEnvironment ||
          r.organizationId !== p.expectedOrganizationId || age < 0 || age > p.maxAgeMs) deny();
      return r;
    }
    const t = receipt(trusted, ["company", "readGrant", "sourceBinding", "reportGrants",
      ...(withEntitlement ? ["reportEntitlement"] : []), ...(withConversation ? ["conversationView"] : [])]);
    const accountId = assertCompanyIdentity(t.company, request.Account);
    const crmAccountId = t.company.contact.accountId;
    // Also reject aliases of the canonical CRM account in the complete mapping.
    if (t.company.companyMappings.filter(m => m.crmAccountId === crmAccountId).length !== 1) deny();
    const grant = record(t.readGrant, ["principalId", "creatorAccountId", "operation", "active", "revision"]);
    id(grant.revision);
    if (grant.principalId !== t.company.principalId || grant.creatorAccountId !== accountId ||
        grant.operation !== `${resource}.read` || grant.active !== true) deny();
    const identity = [t.company.principalId, t.company.auditActorId, accountId,
      t.company.contact.id, crmAccountId, grant.operation, grant.revision];

    let preference = null, entitlement = null, authorityObservedAt = t.observedAt;
    if (withEntitlement) {
      if (withPreference) preference = reportPreference(request.preference, p, t.company, accountId);
      id(p.reportEntitlementPolicyRevision);
      entitlement = receipt(t.reportEntitlement, ["principalId", "creatorAccountId", "crmAccountId",
        "resource", "decision", "revision", "policyRevision", "validUntil", "periodStart", "periodEnd"]);
      id(entitlement.revision);
      if (entitlement.principalId !== t.company.principalId || entitlement.creatorAccountId !== accountId ||
          entitlement.crmAccountId !== crmAccountId || entitlement.resource !== "reports" ||
          entitlement.decision !== "eligible" || entitlement.policyRevision !== p.reportEntitlementPolicyRevision ||
          instant(entitlement.observedAt) > instant(t.observedAt) || instant(entitlement.validUntil) <= asOf) deny();
      date(entitlement.periodStart); date(entitlement.periodEnd);
      if (entitlement.periodStart > entitlement.periodEnd) deny();
      authorityObservedAt = entitlement.observedAt;
    }

    if (t.sourceBinding === null) {
      if (withRead || withConversation || evidence !== null || t.reportGrants !== null || request.cursor !== null) deny();
      return freeze({ state: "unknown", sourceState: "unknown", observedAt: authorityObservedAt,
        watermark: null, items: null, hasMore: false, nextCursor: null });
    }
    const binding = record(t.sourceBinding, ["creatorAccountId", "crmAccountId", "clientId", "deploymentId",
      "configurationVersion", "sourceRevision", "active", "revision"]);
    for (const key of Object.keys(binding).filter(k => k !== "active")) id(binding[key]);
    if (binding.creatorAccountId !== accountId || binding.crmAccountId !== crmAccountId || binding.active !== true) deny();
    function owner(row) {
      if (row.clientId !== binding.clientId || row.deploymentId !== binding.deploymentId ||
          row.configurationVersion !== binding.configurationVersion) deny();
    }
    const reportGrants = resource === "reports" ? list(t.reportGrants).map(value => {
      const g = record(value, ["principalId", "creatorAccountId", "reportKey", "operation", "active",
        "releaseRevision", "artifactVersion", "artifactSha256", "revision"]);
      for (const key of Object.keys(g).filter(k => k !== "active")) id(g[key]);
      hash(g.artifactSha256);
      if (g.principalId !== t.company.principalId || g.creatorAccountId !== accountId ||
          !["reports.view", "reports.download"].includes(g.operation) || typeof g.active !== "boolean") deny();
      return g;
    }) : [];
    if (resource === "calls" && t.reportGrants !== null) deny();
    const grantKeys = new Set();
    for (const g of reportGrants) {
      const key = JSON.stringify([g.reportKey, g.operation]);
      if (grantKeys.has(key)) deny();
      grantKeys.add(key);
    }
    reportGrants.sort((a, b) => compare(a.reportKey, b.reportKey) || compare(a.operation, b.operation));
    if (evidence === null) {
      if (withRead || withConversation || request.cursor !== null) deny();
      return freeze({ state: "unknown", sourceState: "unknown", observedAt: authorityObservedAt,
        watermark: null, items: null, hasMore: false, nextCursor: null });
    }
    const source = receipt(evidence, ["snapshotId", "watermark", "sourceRevision", "clientId", "deploymentId",
      "configurationVersion", "items", ...(withConversation ? ["detail"] : []), ...(launch ? ["history"] : [])]);
    owner(source);
    id(source.snapshotId);
    if (source.sourceRevision !== binding.sourceRevision) deny();
    const watermark = instant(source.watermark);
    // Watermark is the latest canonical change, not the current read time.
    // Completed histories may remain unchanged while observations stay fresh.
    if (watermark > instant(source.observedAt)) deny();
    const seen = new Set();
    // Validate every row, including unreleased or ungranted reports, before selection.
    const rows = list(source.items).map(value => {
      if (resource === "calls") {
        const c = record(value, ["callKey", "clientId", "deploymentId", "configurationVersion",
          "startedAt", "endedAt", "outcome"]);
        owner(c); hash(c.callKey);
        const start = instant(c.startedAt);
        if (start > watermark || !OUTCOMES.includes(c.outcome)) deny();
        if (c.endedAt !== null && (instant(c.endedAt) < start || instant(c.endedAt) > watermark)) deny();
        if (seen.has(c.callKey)) deny();
        seen.add(c.callKey);
        return c;
      }
      const r = record(value, ["reportKey", "clientId", "deploymentId", "configurationVersion", "periodStart",
        "periodEnd", "releaseState", "releaseRevision", "releasedAt", "artifact"]);
      owner(r); id(r.reportKey); date(r.periodStart); date(r.periodEnd);
      if (r.periodEnd < r.periodStart || r.periodEnd > source.watermark.slice(0, 10) ||
          !["draft", "released", "withdrawn"].includes(r.releaseState)) deny();
      if (r.releaseRevision !== null) id(r.releaseRevision);
      if (r.releasedAt !== null && (instant(r.releasedAt) > watermark ||
          r.releasedAt.slice(0, 10) < r.periodEnd)) deny();
      if (r.releaseState === "released" && (r.releaseRevision === null || r.releasedAt === null)) deny();
      if (r.artifact !== null) {
        r.artifact = record(r.artifact, ["version", "sha256", "accepted"]);
        id(r.artifact.version); hash(r.artifact.sha256);
        if (typeof r.artifact.accepted !== "boolean") deny();
      }
      if (seen.has(r.reportKey)) deny();
      seen.add(r.reportKey);
      return r;
    });
    const key = resource === "calls" ? "callKey" : "reportKey";
    if (withConversation) {
      const target = rows.find(c => c.callKey === request.callKey);
      if (!target?.endedAt || ["sensitive_data_ended", "configuration_failure"].includes(target.outcome)) deny();
      const selected = ["callKey", "clientId", "deploymentId", "configurationVersion", "sourceRevision", "sourceVersion"];
      const detail = record(source.detail, [...selected, "handled", "analysisComplete", "contentWithheld"]);
      owner(detail);
      if (detail.callKey !== target.callKey || detail.sourceRevision !== binding.sourceRevision ||
          !Number.isSafeInteger(detail.sourceVersion) || detail.sourceVersion < 1 ||
          detail.handled !== true || detail.analysisComplete !== true || detail.contentWithheld !== false) deny();
      // calls.read covers the list only. Require a separate, current decision
      // for the exact reviewed, company-visible revision of this call.
      const view = receipt(t.conversationView, [...selected, "principalId", "creatorAccountId",
        "crmAccountId", "operation", "active", "revision", "consent", "review", "reviewedAt", "coverage",
        "validUntil", "retentionUntil", "sha256", ...(launch ? ["callRevision", "redaction"] : [])]);
      id(view.revision); hash(view.sha256);
      if (selected.some(k => view[k] !== detail[k]) || view.principalId !== t.company.principalId ||
          view.creatorAccountId !== accountId || view.crmAccountId !== crmAccountId ||
          view.operation !== "calls.conversation.view" || view.active !== true ||
          view.consent !== "retention_and_company_view" || view.review !== "released" || view.coverage !== "complete" ||
          instant(view.observedAt) > instant(t.observedAt) ||
          instant(view.reviewedAt) < instant(target.endedAt) || instant(view.reviewedAt) > instant(view.observedAt) ||
          instant(view.validUntil) <= asOf || instant(view.retentionUntil) <= asOf) deny();
      const { observedAt, ...stableView } = view;
      const history = launch ? launchObservation(source.history, source, target, view) : null;
      const office = history ? { callRevision: history.callRevision, historyRevision: history.historyRevision,
        startedAt: target.startedAt, endedAt: target.endedAt,
        handoffStatus: history.handoffStatus, officeAcknowledged: history.officeAcknowledged } : {};
      const plan = freeze({ method: "GET", resource: "reviewed-conversation", operation: view.operation,
        environment: p.expectedEnvironment, organizationId: p.expectedOrganizationId,
        clientId: binding.clientId, deploymentId: binding.deploymentId, configurationVersion: binding.configurationVersion,
        sourceRevision: binding.sourceRevision, callKey: target.callKey,
        sourceVersion: detail.sourceVersion, revision: view.revision, sha256: view.sha256, checkedAt: p.asOf,
        ...office,
        observedAt: new Date(Math.min(instant(t.observedAt), instant(source.observedAt), instant(observedAt),
          history ? instant(history.observedAt) : asOf)).toISOString() });
      if (asOf - instant(plan.observedAt) > p.maxAgeMs) deny();
      conversationReads.set(plan, digest([mode, p.expectedEnvironment, p.expectedOrganizationId,
        p.maxAgeMs, identity, binding, target, stableView, office]));
      return plan;
    }
    rows.sort((a, b) => compare(a[key], b[key]));
    function permitted(row, operation) {
      return reportGrants.some(g => g.reportKey === row.reportKey && g.operation === operation && g.active &&
        g.releaseRevision === row.releaseRevision && g.artifactVersion === row.artifact.version &&
        g.artifactSha256 === row.artifact.sha256);
    }
    function viewable(row) {
      return row.releaseState === "released" && row.artifact !== null && row.artifact.accepted &&
        permitted(row, "reports.view") && (entitlement === null ||
          (row.periodStart >= entitlement.periodStart && row.periodEnd <= entitlement.periodEnd));
    }
    if (withRead) {
      const target = rows.find(row => row.reportKey === request.reportKey);
      // A list hint or key never authorizes this read. Unknown, hidden and absent
      // targets all deny identically, after every source row has validated.
      if (!target || !viewable(target) || !permitted(target, request.operation)) deny();
      const plan = freeze({ method: "GET", resource: "released-report-artifact", operation: request.operation,
        environment: p.expectedEnvironment, organizationId: p.expectedOrganizationId,
        principalId: t.company.principalId, creatorAccountId: accountId, crmAccountId,
        clientId: binding.clientId, deploymentId: binding.deploymentId,
        configurationVersion: binding.configurationVersion, sourceRevision: binding.sourceRevision,
        snapshotId: source.snapshotId, reportKey: target.reportKey, releaseRevision: target.releaseRevision,
        artifact: { version: target.artifact.version, sha256: target.artifact.sha256 }, checkedAt: p.asOf,
        observedAt: new Date(Math.min(instant(authorityObservedAt), instant(source.observedAt))).toISOString() });
      // Keep the full authorization identity private, including fields omitted
      // from the transport descriptor. A new snapshot may advance without
      // changing this selected artifact, but a changed authority requires restart.
      const { observedAt: entitlementObservation, ...stableEntitlement } = entitlement;
      const targetGrants = reportGrants.filter(g => g.reportKey === target.reportKey &&
        (g.operation === "reports.view" || g.operation === request.operation));
      reportReads.set(plan, digest([p.expectedEnvironment, p.expectedOrganizationId, p.maxAgeMs,
        p.reportEntitlementPolicyRevision, identity, binding, target, targetGrants, stableEntitlement]));
      return plan;
    }
    const bindingDigest = digest([resource, request.limit, p.expectedEnvironment, p.expectedOrganizationId,
      p.maxAgeMs, identity, binding, reportGrants, preference, entitlement, filters]);
    const snapshotDigest = digest([source.snapshotId, source.observedAt, source.watermark, rows]);
    const visible = resource === "calls" ? rows.map(c => ({ callKey: c.callKey, startedAt: c.startedAt,
      endedAt: c.endedAt, outcome: c.outcome })) : rows.filter(viewable).map(r => ({
      reportKey: r.reportKey, periodStart: r.periodStart, periodEnd: r.periodEnd, releasedAt: r.releasedAt,
      canDownload: permitted(r, "reports.download"),
    }));
    // Whole reporting periods must fit both bounds. Saved dates only narrow the
    // current entitled/released/view-authorized set, after every source row validates.
    const range = preference === null ? null : preference.dateRange;
    let items = range === null ? visible : visible.filter(r => r.periodStart >= range.start && r.periodEnd <= range.end);
    // Select from the fully validated snapshot BEFORE pagination. Filtering an
    // already sliced page could hide later matches or issue misleading cursors.
    // Dates are inclusive UTC call-start dates, not local dates or booking facts.
    if (filters !== null) {
      items = items.filter(c => (filters.outcome === "all" || c.outcome === filters.outcome) &&
        (filters.dateRange === null || (c.startedAt.slice(0, 10) >= filters.dateRange.start &&
          c.startedAt.slice(0, 10) <= filters.dateRange.end)));
    }
    const timeKey = resource === "calls" ? "startedAt" : "releasedAt";
    items.sort((a, b) => compare(b[timeKey], a[timeKey]) || compare(a[key], b[key]));
    let start = 0;
    if (request.cursor !== null) {
      const previous = continuations.get(request.cursor);
      if (!previous || previous.bindingDigest !== bindingDigest || previous.snapshotDigest !== snapshotDigest) deny();
      const index = items.findIndex(item => item[key] === previous.afterKey);
      if (index < 0) deny();
      start = index + 1;
    }
    const page = items.slice(start, start + request.limit);
    const hasMore = start + page.length < items.length;
    let nextCursor = null;
    if (hasMore) {
      // Process-local capability only: no unsigned browser cursor or durable token
      // protocol is introduced. Recheck fresh authority on every continuation.
      nextCursor = Object.freeze({});
      continuations.set(nextCursor, Object.freeze({ bindingDigest, snapshotDigest, afterKey: page.at(-1)[key] }));
    }
    // Do not disclose whether hidden drafts/withdrawn/ungranted reports exist.
    const sourceState = visible.length ? "available" : "empty";
    return freeze({ state: sourceState === "available" && items.length === 0 ? "no_matches" : sourceState, sourceState,
      observedAt: new Date(Math.min(instant(authorityObservedAt), instant(source.observedAt))).toISOString(),
      watermark: source.watermark, items: page, hasMore, nextCursor });
  } catch { deny(); }
}

function prepareCompanyCallsPage(input, trusted, evidence, policy) {
  return project("calls", input, trusted, evidence, policy);
}
function prepareFilteredCompanyCallsPage(input, trusted, evidence, policy) {
  return project("calls", input, trusted, evidence, policy, "filtered");
}
function prepareReleasedReportsPage(input, trusted, evidence, policy) {
  return project("reports", input, trusted, evidence, policy);
}
function preparePreferredReleasedReportsPage(input, trusted, evidence, policy) {
  return project("reports", input, trusted, evidence, policy, "preferred");
}
function prepareReleasedReportRead(input, trusted, evidence, policy) {
  return project("reports", input, trusted, evidence, policy, "read");
}

function prepareReviewedConversationRead(input, trusted, evidence, policy) {
  return project("calls", input, trusted, evidence, policy, "conversation");
}

// The protected reader obtains fresh authority after fetching the reviewed
// copy. Each attempt consumes its plan, including a revoked or failed read.
// The private handoff status can change without a new conversation.
// Keep ordinary and Launch read plans separate and consume both once.
function verifiedConversation(plan, bytes, input, trusted, evidence, policy, prepare) {
  const initial = conversationReads.get(plan);
  if (!initial) deny();
  conversationReads.delete(plan);
  const current = prepare(input, trusted, evidence, policy);
  if (conversationReads.get(current) !== initial || instant(current.observedAt) <= instant(plan.checkedAt)) deny();
  return { current, copy: copyVerifiedBytes(bytes, current.sha256) };
}

function verifyReviewedConversationReadBytes(plan, bytes, input, trusted, evidence, policy) {
  try {
    return verifiedConversation(plan, bytes, input, trusted, evidence, policy, prepareReviewedConversationRead).copy;
  } catch { deny(); }
}

function prepareLaunchConversationRead(input, trusted, evidence, policy) {
  return project("calls", input, trusted, evidence, policy, "launch");
}

// Only the exact, company-released redacted artifact is eligible. Parsing
// enforces a text-only format. It cannot establish redaction or consent.
function reviewedTurns(bytes, plan) {
  if (bytes.length > 128 * 1024) deny();
  const data = JSON.parse(bytes.toString("utf8"));
  // Require the compact serialization, including one occurrence of each key.
  if (!bytes.equals(Buffer.from(JSON.stringify(data)))) deny();
  const item = record(data, ["schemaVersion", "callRevision", "sourceVersion", "revision", "rows"]);
  if (item.schemaVersion !== 1 || item.callRevision !== plan.callRevision ||
      item.sourceVersion !== plan.sourceVersion || item.revision !== plan.revision) deny();
  const rows = list(item.rows);
  if (rows.length < 2 || rows.length > 256) deny();
  const speakers = new Set();
  const blocks = [];
  let previous;
  const turns = rows.map(row => {
    const { speaker, text } = record(row, ["speaker", "text"]);
    if (!["caller", "assistant"].includes(speaker) || typeof text !== "string" || !text.trim() ||
        text.length > 2000 || /[\p{C}\p{Zl}\p{Zp}\uFFFD<>@]|\b(?:https?:|www\.)/iu.test(text)) deny();
    if (speaker !== previous) blocks.push([]);
    blocks.at(-1).push(text);
    previous = speaker;
    speakers.add(speaker);
    return { speaker, text };
  });
  // A single utterance may be split across several caption fragments.
  if (speakers.size !== 2 || blocks.some(block =>
    /(?:\p{Nd}[\s().+-]*){7}/u.test(block.join(" ").normalize("NFKC")))) deny();
  return turns;
}

// Consume once. A changed office receipt requires a fresh read. Only a
// changed call or copy requires replacing the content release itself.
function verifyLaunchConversationRead(plan, bytes, input, trusted, evidence, policy) {
  let copy;
  try {
    const result = verifiedConversation(plan, bytes, input, trusted, evidence, policy, prepareLaunchConversationRead);
    copy = result.copy;
    const { current } = result;
    const { startedAt, endedAt, handoffStatus, officeAcknowledged } = current;
    return freeze({ startedAt, endedAt, handoffStatus, officeAcknowledged,
      review: "redacted", rows: reviewedTurns(copy, current) });
  } catch { deny(); }
  finally { copy?.fill(0); }
}

function copyVerifiedBytes(bytes, expectedSha256) {
  if (!Buffer.isBuffer(bytes) || Object.getPrototypeOf(bytes) !== Buffer.prototype) deny();
  // Native accessors avoid invoking caller-owned length/buffer properties.
  // Reject shared backing memory; copy before hashing so the returned bytes
  // cannot subsequently change through the provider's original buffer.
  const length = byteLength.call(bytes), buffer = backingBuffer.call(bytes);
  if (length < 1 || length > MAX_PRIVATE_BYTES) deny();
  arrayBufferLength.call(buffer); // Rejects SharedArrayBuffer without consulting its prototype.
  const copy = Buffer.allocUnsafeSlow(length);
  Uint8Array.prototype.set.call(copy, new Uint8Array(buffer, byteOffset.call(bytes), length));
  if (createHash("sha256").update(copy).digest("hex") !== expectedSha256) {
    copy.fill(0);
    deny();
  }
  return copy;
}

// Offline completion consistency only. The protected adapter must obtain the
// current envelopes AFTER its read and supply an honest current clock. This
// synchronous check cannot establish that ordering or authenticate any receipt.
function verifyReleasedReportReadBytes(plan, bytes, input, trusted, evidence, policy) {
  try {
    const initialBinding = reportReads.get(plan);
    if (!initialBinding) deny();
    const current = prepareReleasedReportRead(input, trusted, evidence, policy);
    if (reportReads.get(current) !== initialBinding || current.operation !== plan.operation ||
        instant(current.checkedAt) < instant(plan.checkedAt) ||
        instant(current.observedAt) < instant(plan.checkedAt)) deny();
    return copyVerifiedBytes(bytes, current.artifact.sha256);
  } catch { deny(); }
}

module.exports = { prepareCompanyCallsPage, prepareFilteredCompanyCallsPage,
  prepareReviewedConversationRead, verifyReviewedConversationReadBytes,
  prepareLaunchConversationRead, verifyLaunchConversationRead,
  prepareReleasedReportsPage, preparePreferredReleasedReportsPage, prepareReleasedReportRead,
  verifyReleasedReportReadBytes };
