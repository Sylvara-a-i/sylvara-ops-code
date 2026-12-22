'use strict';

const { canonicalJson, sha256 } = require('../functions/analytics_sync/lib/facts');
const { isReportAttemptBudget } = require('../functions/analytics_sync/lib/report-attempt-budget');

const METHOD_ID = 'contractor-documented-opportunity-value';
const METHOD_VERSION = 1;
const SCOPE_FIELDS = Object.freeze([
  'CLIENT_KEY', 'DEPLOYMENT_KEY', 'CONFIGURATION_VERSION',
  'ENVIRONMENT', 'ENGAGEMENT_TYPE', 'SOURCE_REVISION',
]);
const QUALIFYING_OUTCOMES = new Set(['potential_job', 'urgent_potential_job']);
const HASH = /^[a-f0-9]{64}$/;
const MAX_GROUPS = 10_000;

function requireCondition(condition, code) {
  if (!condition) { const error = new Error(code); error.code = code; throw error; }
}

function exactObject(value, fields) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && [Object.prototype, null].includes(Object.getPrototypeOf(value))
    && Object.keys(value).length === fields.length
    && fields.every((field) => Object.hasOwn(value, field));
}

function validInstant(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

function validateScope(scope) {
  requireCondition(exactObject(scope, SCOPE_FIELDS)
    && HASH.test(scope.CLIENT_KEY) && HASH.test(scope.DEPLOYMENT_KEY)
    && typeof scope.CONFIGURATION_VERSION === 'string'
    && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(scope.CONFIGURATION_VERSION)
    && scope.ENVIRONMENT === 'development' && scope.ENGAGEMENT_TYPE === 'free_test'
    && typeof scope.SOURCE_REVISION === 'string' && /^[a-f0-9]{40}$/.test(scope.SOURCE_REVISION),
  'OPPORTUNITY_SCOPE_INVALID');
}

function validateBasis(basis, reviewedAt, referenceRegistry, kind, groupKey) {
  if (basis === null) return null;
  requireCondition(exactObject(basis, ['amountMinorUnits', 'currency', 'evidenceReference', 'effectiveDate'])
    && Number.isSafeInteger(basis.amountMinorUnits) && basis.amountMinorUnits >= 0
    && typeof basis.currency === 'string' && /^[A-Z]{3}$/.test(basis.currency)
    && typeof basis.evidenceReference === 'string' && HASH.test(basis.evidenceReference)
    && typeof basis.effectiveDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(basis.effectiveDate)
    && validInstant(`${basis.effectiveDate}T00:00:00.000Z`)
    && basis.effectiveDate <= reviewedAt.slice(0, 10), 'OPPORTUNITY_VALUE_BASIS_INVALID');
  const previous = referenceRegistry.get(basis.evidenceReference);
  // Reusing one documented average is expected; one known job cannot become
  // multiple independently valued opportunities or conflict with another basis.
  requireCondition(!previous || (previous.kind === kind
    && canonicalJson(previous.basis) === canonicalJson(basis)
    && (kind === 'contractor_average_job' || previous.groupKey === groupKey)),
  'OPPORTUNITY_VALUE_REFERENCE_CONFLICT');
  referenceRegistry.set(basis.evidenceReference, { basis, kind, groupKey });
  return basis;
}

/** Derive a report-only estimate from reviewed contractor evidence.
 * The caller must first validate/attest the supplied call facts and calculate
 * their current rowset digest. Review metadata records results-review provenance;
 * it is not authentication, a workflow approval, or proof of a booked/lost job.
 * This pure function never changes canonical facts or contacts a provider.
 */
function buildOpportunityValue({ calls, scope, callRowsetDigest, evidence = null, now = Date.now(), requestKinds = null }) {
  validateScope(scope);
  requireCondition(Array.isArray(calls) && calls.length <= MAX_GROUPS
    && typeof callRowsetDigest === 'string' && HASH.test(callRowsetDigest)
    && Number.isFinite(now), 'OPPORTUNITY_INPUT_INVALID');
  const facts = new Map();
  for (const call of calls) {
    requireCondition(call && SCOPE_FIELDS.every((field) => call[field] === scope[field]),
      'OPPORTUNITY_SCOPE_CONFLICT');
    requireCondition(typeof call.CALL_KEY === 'string' && HASH.test(call.CALL_KEY)
      && !facts.has(call.CALL_KEY) && typeof call.HANDLED_RECORDED === 'boolean'
      && validInstant(call.SOURCE_MODIFIED_AT) && Date.parse(call.SOURCE_MODIFIED_AT) <= now,
    'OPPORTUNITY_CALL_INVALID');
    facts.set(call.CALL_KEY, call);
  }
  // Historical potential-job labels can include an existing job update.
  // Keep that call in the reconciled rowset but never value it as new work.
  const qualifying = new Set(calls.filter((call) => call.HANDLED_RECORDED
    && QUALIFYING_OUTCOMES.has(call.OUTCOME)
    && requestKinds?.[call.CALL_KEY] !== 'existing_job_follow_up').map((call) => call.CALL_KEY));
  const groups = [];
  const memberKeys = new Set();
  const groupKeys = new Set();
  const referenceRegistry = new Map();
  const totals = new Map();
  if (evidence !== null) {
    requireCondition(exactObject(evidence, [
      'schemaVersion', 'methodId', 'methodVersion', 'scope', 'callRowsetDigest', 'review', 'groups',
    ]) && evidence.schemaVersion === 1 && evidence.methodId === METHOD_ID
      && evidence.methodVersion === METHOD_VERSION, 'OPPORTUNITY_EVIDENCE_INVALID');
    validateScope(evidence.scope);
    requireCondition(SCOPE_FIELDS.every((field) => evidence.scope[field] === scope[field]),
      'OPPORTUNITY_SCOPE_CONFLICT');
    requireCondition(evidence.callRowsetDigest === callRowsetDigest, 'OPPORTUNITY_ROWSET_CONFLICT');
    requireCondition(exactObject(evidence.review, ['status', 'reviewedAt', 'reviewerReference'])
      && evidence.review.status === 'reviewed' && validInstant(evidence.review.reviewedAt)
      && Date.parse(evidence.review.reviewedAt) <= now
      && calls.every((call) => call.SOURCE_MODIFIED_AT <= evidence.review.reviewedAt)
      && typeof evidence.review.reviewerReference === 'string'
      && HASH.test(evidence.review.reviewerReference), 'OPPORTUNITY_REVIEW_INVALID');
    requireCondition(Array.isArray(evidence.groups) && evidence.groups.length <= MAX_GROUPS,
      'OPPORTUNITY_GROUP_INVALID');
    for (const group of evidence.groups) {
      requireCondition(exactObject(group, [
        'groupKey', 'callKeys', 'reviewStatus', 'knownJobValue', 'averageJobValue',
      ]) && typeof group.groupKey === 'string' && HASH.test(group.groupKey)
        && !groupKeys.has(group.groupKey) && Array.isArray(group.callKeys)
        && group.callKeys.length > 0 && group.callKeys.length <= calls.length
        && ['qualified', 'incomplete'].includes(group.reviewStatus), 'OPPORTUNITY_GROUP_INVALID');
      groupKeys.add(group.groupKey);
      for (const key of group.callKeys) {
        requireCondition(typeof key === 'string' && qualifying.has(key), 'OPPORTUNITY_MEMBER_INELIGIBLE');
        requireCondition(!memberKeys.has(key), 'OPPORTUNITY_MEMBER_DUPLICATE');
        memberKeys.add(key);
      }
      const known = validateBasis(group.knownJobValue, evidence.review.reviewedAt,
        referenceRegistry, 'contractor_known_job', group.groupKey);
      const average = validateBasis(group.averageJobValue, evidence.review.reviewedAt,
        referenceRegistry, 'contractor_average_job', group.groupKey);
      // Attaching an average to this reviewed group is the explicit applicability
      // decision. There is no global fallback, price-band midpoint or close rate.
      const selected = group.reviewStatus === 'qualified' ? known || average : null;
      const result = {
        groupKey: group.groupKey, callKeys: Object.freeze([...group.callKeys].sort()),
        status: selected ? 'valued' : 'unknown',
        basisType: selected ? (known ? 'contractor_known_job' : 'contractor_average_job') : null,
        amountMinorUnits: selected?.amountMinorUnits ?? null, currency: selected?.currency ?? null,
        unknownReason: selected ? null : (group.reviewStatus === 'incomplete'
          ? 'group_review_incomplete' : 'value_not_available'),
      };
      groups.push(Object.freeze(result));
      if (selected) {
        const current = totals.get(selected.currency) || { currency: selected.currency,
          amountMinorUnits: 0, valuedGroupCount: 0 };
        const amount = current.amountMinorUnits + selected.amountMinorUnits;
        requireCondition(Number.isSafeInteger(amount), 'OPPORTUNITY_TOTAL_OVERFLOW');
        totals.set(selected.currency, { ...current, amountMinorUnits: amount,
          valuedGroupCount: current.valuedGroupCount + 1 });
      }
    }
  }
  const valuedGroupCount = groups.filter((group) => group.status === 'valued').length;
  const unknownGroupCount = groups.length - valuedGroupCount;
  const ungroupedQualifiedCallCount = qualifying.size - memberKeys.size;
  return Object.freeze({
    label: 'Estimated Opportunity Value', methodId: METHOD_ID, methodVersion: METHOD_VERSION,
    status: valuedGroupCount === 0 ? 'not_available'
      : (unknownGroupCount > 0 || ungroupedQualifiedCallCount > 0 ? 'partial' : 'complete'),
    qualifiedCallCount: qualifying.size,
    reviewedGroupCount: evidence === null ? 0
      : evidence.groups.filter((group) => group.reviewStatus === 'qualified').length,
    valuedGroupCount, unknownGroupCount, ungroupedQualifiedCallCount,
    subtotals: Object.freeze([...totals.values()].sort((a, b) => a.currency.localeCompare(b.currency))
      .map((total) => Object.freeze(total))),
    groups: Object.freeze(groups.sort((a, b) => a.groupKey.localeCompare(b.groupKey))),
    limitation: 'An estimate for reviewed opportunities, not lost, booked, recovered, invoiced or collected revenue. Unknown groups and ungrouped calls are excluded from monetary subtotals.',
  });
}

const held = condition => requireCondition(condition, 'OUTCOME_REVIEW_REQUIRED');
const reference = value => typeof value === 'string' && HASH.test(value);
const financial = kind => kind === 'invoiced' || kind === 'collected';

function settledCalls(input, details, now, opportunityReview) {
  // The existing report gate checks the three Analytics rowsets, final totals,
  // checkpoint freshness and the in-process canonical ledger. Never reconstruct
  // private call facts from a caller-supplied list of favorable outcomes.
  const { buildFreeTestReport } = require('./build-free-test-report');
  const { clientCallRequestKinds, telnyxDraftRequestKinds } =
    require('../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/reporting');
  const report = buildFreeTestReport(input, now, details, opportunityReview);
  const signed = telnyxDraftRequestKinds(details, input.deployment, input.finalResult);
  const requestKinds = signed ?? clientCallRequestKinds(details);
  held(['completed', 'stopped'].includes(input.deployment.DEPLOYMENT_STATUS)
    && input.calls.length === details.rows.length && details.rows.length <= MAX_GROUPS);
  const { analytics_readback: readback, checkpoints } = input.evidence.scopes[0];
  const kinds = ['deployment', 'call', 'final_test_result'];
  const rowsets = Object.fromEntries(kinds.map(kind => [kind, readback.record_types[kind].rowset_digest]));
  const settledAt = Math.max(...kinds.filter(kind => kind !== 'call' || input.calls.length)
    .map(kind => Date.parse(checkpoints[kind].last_reconciled_at)));
  const calls = new Map();
  for (const [index, { fact, sourceVersion }] of details.rows.entries()) {
    if (!fact.HANDLED_RECORDED) continue;
    held(fact.CALL_STATUS === 'ended' && validInstant(fact.ENDED_AT) && fact.ENDED_AT >= fact.STARTED_AT
      && Date.parse(fact.ENDED_AT) <= now && !calls.has(fact.CALL_KEY));
    calls.set(fact.CALL_KEY, { fact, sourceVersion, intent: requestKinds?.[fact.CALL_KEY] ?? 'unknown',
      callback: report.callDetails[index].callbackRequested });
  }
  held(calls.size === input.finalResult.CALLS_CAPTURED);
  return { calls, rowsets, settledAt, signedIntent: signed !== null };
}

function classify(review, cohort, reserve) {
  held(Array.isArray(review.calls) && review.calls.length === cohort.calls.size);
  const rows = new Map(), groups = new Map();
  for (const row of review.calls) {
    held(exactObject(row, ['callKey', 'sourceVersion', 'kind', 'requestKind', 'intentReference',
      'callbackRequested', 'groupKey']) && cohort.calls.has(row.callKey) && !rows.has(row.callKey));
    const { fact, sourceVersion, callback, intent } = cohort.calls.get(row.callKey);
    const { kind, requestKind, groupKey, callbackRequested } = row;
    reserve(row.intentReference);
    held(row.sourceVersion === sourceVersion && fact.ENDED_AT <= review.reviewedAt
      && fact.SOURCE_MODIFIED_AT <= review.reviewedAt && (callback === undefined || callback === callbackRequested)
      && (intent === requestKind || (!cohort.signedIntent && intent === 'unknown'))
      && ['new_service_request', 'existing_job_follow_up', 'unknown'].includes(requestKind)
      && (!['unresolved', 'configuration_failure', 'sensitive_data_ended', 'caller_abandoned'].includes(fact.OUTCOME)
        || kind === 'unknown')
      && (fact.OUTCOME !== 'spam' || kind === 'spam'));
    const demand = kind === 'new_request' || kind === 'repeat';
    if (demand) {
      held(QUALIFYING_OUTCOMES.has(fact.OUTCOME) && requestKind === 'new_service_request' && reference(groupKey));
      if (kind === 'new_request') {
        held(!groups.has(groupKey));
        reserve(groupKey);
        groups.set(groupKey, fact.STARTED_AT);
      }
    } else {
      held(groupKey === null && (['spam', 'staff_test', 'unknown'].includes(kind)
        || (kind === 'existing_update' && requestKind === 'existing_job_follow_up'
          && (fact.OUTCOME === 'existing_customer' || QUALIFYING_OUTCOMES.has(fact.OUTCOME)))
        || (kind === 'unsuitable' && ['out_of_area', 'unsupported_service', 'other_general_inquiry'].includes(fact.OUTCOME))));
    }
    // An explicit callback can still be due for an unserviceable request.
    const needsChoice = demand || kind === 'existing_update';
    const canRequest = needsChoice || kind === 'unsuitable' || fact.OUTCOME === 'unresolved';
    held(callbackRequested === false || (canRequest && callbackRequested === true)
      || (!needsChoice && callbackRequested === null));
    rows.set(row.callKey, row);
  }
  // Only one serviceable new request can own a reviewed group. Repeat calls
  // retain their own callback history and cannot create an additional job.
  for (const row of rows.values()) if (row.kind === 'repeat') {
    held(groups.has(row.groupKey) && cohort.calls.get(row.callKey).fact.STARTED_AT >= groups.get(row.groupKey));
  }
  return rows;
}

// Equal totals or group IDs do not establish which job a repeat belongs to.
// Compare every member before the report replaces keys with local references.
function matchEstimateGroups(estimate, cohort, rows) {
  const members = new Map();
  for (const { callKey, groupKey, kind } of rows.values()) {
    const { fact, intent } = cohort.calls.get(callKey);
    held(kind !== 'unknown');
    if (groupKey !== null) members.set(callKey, groupKey);
    else if (QUALIFYING_OUTCOMES.has(fact.OUTCOME)) {
      // The ordinary renderer can exclude this historical potential-job label
      // only when the original canonical snapshot owns the update classification.
      held(kind === 'existing_update' && intent === 'existing_job_follow_up');
    }
  }
  held(Array.isArray(estimate?.groups) && estimate.groups.length <= members.size);
  for (const group of estimate.groups) {
    held(group.reviewStatus === 'qualified' && Array.isArray(group.callKeys)
      && group.callKeys.length > 0 && group.callKeys.length <= members.size);
    for (const key of group.callKeys) held(members.get(key) === group.groupKey && members.delete(key));
  }
  held(members.size === 0);
}

function latestConfirmations(review, cohort, rows, reserve) {
  held(Array.isArray(review.confirmations) && review.confirmations.length <= MAX_GROUPS);
  const latest = new Map();
  // Require the complete ordered history for each source record. A correction
  // replaces one prior version. A reversal closes that chain permanently.
  for (const item of review.confirmations) {
    const fields = ['recordKey', 'evidenceReference', 'revision', 'previous', 'status',
      'source', 'kind', 'callKey', 'observedAt'];
    if (financial(item?.kind)) fields.push('currency', 'amountMinorUnits');
    held(exactObject(item, fields));
    const { recordKey, callKey, observedAt, kind, source, status, revision } = item;
    const row = rows.get(callKey);
    held(row && validInstant(observedAt)
      && cohort.calls.get(callKey).fact.ENDED_AT <= observedAt && observedAt <= review.reviewedAt
      && ['confirmed', 'reversed'].includes(status));
    reserve(item.evidenceReference);
    if (financial(kind)) {
      held(row.groupKey && source === 'customer_ledger' && typeof item.currency === 'string'
        && /^[A-Z]{3}$/.test(item.currency) && Number.isSafeInteger(item.amountMinorUnits) && item.amountMinorUnits >= 0);
    } else {
      held(['customer_crm', 'customer_fsm'].includes(source) && ((kind === 'follow_up_completed'
        && (row.groupKey || row.kind === 'existing_update'))
        || (kind === 'callback_completed' && row.callbackRequested)
        || (row.groupKey && ['booked', 'attributed_job_completed'].includes(kind))));
    }
    const prior = latest.get(recordKey);
    if (prior) {
      held(prior.status === 'confirmed' && revision === prior.revision + 1 && item.previous === prior.evidenceReference
        && observedAt > prior.observedAt && kind === prior.kind && callKey === prior.callKey && source === prior.source
        && item.currency === prior.currency && (status !== 'reversed' || item.amountMinorUnits === prior.amountMinorUnits));
    } else {
      reserve(recordKey);
      held(revision === 1 && item.previous === null && status === 'confirmed');
    }
    latest.set(recordKey, item);
  }
  return [...latest.values()].filter(record => record.status === 'confirmed');
}

function summarize(rows, records) {
  const calls = [...rows.values()];
  const count = kind => calls.filter(row => row.kind === kind).length;
  const confirmed = (kinds, key) => new Set(records.filter(row => kinds.includes(row.kind))
    .map(record => rows.get(record.callKey)[key])).size || null;
  function totals(kind) {
    const sums = new Map();
    for (const item of records) if (item.kind === kind) {
      const sum = (sums.get(item.currency) || 0) + item.amountMinorUnits;
      held(Number.isSafeInteger(sum));
      sums.set(item.currency, sum);
    }
    return sums.size ? Object.freeze([...sums].sort(([a], [b]) => a.localeCompare(b))
      .map(([currency, amountMinorUnits]) => Object.freeze({ currency, amountMinorUnits }))) : null;
  }
  return Object.freeze({
    capturedCalls: calls.length, spamCalls: count('spam'), staffTestCalls: count('staff_test'),
    unsuitableCalls: count('unsuitable'), existingUpdates: count('existing_update'),
    repeatCalls: count('repeat'), unclassifiedCalls: count('unknown'),
    qualifiedOpportunities: count('unknown') ? null : count('new_request'),
    callbackRequests: calls.some(row => row.callbackRequested === null) ? null
      : calls.filter(row => row.callbackRequested).length,
    completedCallbacks: confirmed(['callback_completed'], 'callKey'),
    completedFollowUps: confirmed(['callback_completed', 'follow_up_completed'], 'callKey'),
    confirmedBookings: confirmed(['booked'], 'groupKey'),
    recoveredJobs: confirmed(['attributed_job_completed'], 'groupKey'),
    invoiced: totals('invoiced'), collected: totals('collected'),
  });
}

/** Private review only. Trusted bootstrap pins the complete contractor review
 * and supplies independent, read-only sources. Neither source receives any
 * expected identities or figures to echo. This never renders or delivers.
 */
async function reviewCallOutcomes({ input, details, budget, opportunityReview }, {
  readOutcomes, reviewDigest, readFinancialPermission, now = Date.now,
}) {
  let last = 0;
  function clock() {
    const at = now();
    held(Number.isSafeInteger(at) && at >= last);
    last = at;
    return at;
  }
  async function read(reader) {
    budget.consume('source_read');
    const start = clock();
    budget.assertActive();
    let abort;
    try {
      const cancelled = new Promise((_, reject) => {
        abort = () => reject(new Error('OUTCOME_REVIEW_REQUIRED'));
        budget.signal.addEventListener('abort', abort, { once: true });
      });
      const data = structuredClone(await Promise.race([Promise.resolve().then(() => {
        budget.assertActive();
        return reader(Object.freeze({ signal: budget.signal }));
      }), cancelled]));
      budget.assertActive();
      held(data.bindingVerified === true && Number.isSafeInteger(data.observedAt)
        && data.observedAt >= start && data.observedAt <= clock());
      return data;
    } finally { budget.signal.removeEventListener('abort', abort); }
  }
  async function readPinned() {
    const source = await read(readOutcomes);
    held(exactObject(source, ['bindingVerified', 'historyComplete', 'observedAt', 'review']) && source.historyComplete === true
      && sha256(canonicalJson({ purpose: 'private-call-outcomes-v1', review: source.review })) === reviewDigest);
    return source;
  }
  async function permission() {
    const grant = await read(readFinancialPermission);
    held(exactObject(grant, ['bindingVerified', 'observedAt', 'purpose', 'approved', 'reviewDigest',
      'authorizerReference', 'expiresAt']) && grant.approved === true
      && grant.purpose === 'private_financial_outcomes' && grant.reviewDigest === reviewDigest
      && Number.isSafeInteger(grant.expiresAt) && clock() < grant.expiresAt);
    return grant;
  }
  try {
    held(isReportAttemptBudget(budget) && reference(reviewDigest));
    budget.assertActive();
    const cohort = settledCalls(input, details, clock());
    const source = await readPinned();
    const { review } = source;
    held(exactObject(review, ['status', 'rowsets', 'reviewedAt', 'reviewerReference', 'calls', 'confirmations'])
      && review.status === 'reviewed'
      && exactObject(review.rowsets, Object.keys(cohort.rowsets))
      && canonicalJson(review.rowsets) === canonicalJson(cohort.rowsets)
      && validInstant(review.reviewedAt) && Date.parse(review.reviewedAt) >= cohort.settledAt
      && Date.parse(review.reviewedAt) <= source.observedAt);
    const seen = new Set([reviewDigest, ...Object.values(cohort.rowsets), ...cohort.calls.keys()]);
    function reserve(key) { held(reference(key) && !seen.has(key)); seen.add(key); }
    reserve(review.reviewerReference);
    const rows = classify(review, cohort, reserve);
    if (opportunityReview !== undefined) matchEstimateGroups(opportunityReview, cohort, rows);
    const records = latestConfirmations(review, cohort, rows, reserve);
    let expiry = Infinity;
    if (review.confirmations.some(item => financial(item.kind))) {
      held(typeof readFinancialPermission === 'function' && readFinancialPermission !== readOutcomes);
      const grant = await permission();
      reserve(grant.authorizerReference);
      expiry = grant.expiresAt;
      // A correction can arrive during permission lookup. Permission can
      // likewise be withdrawn while the complete history is rechecked.
      await readPinned();
      held(clock() < expiry);
      const final = await permission();
      held(final.authorizerReference === grant.authorizerReference && final.expiresAt === expiry);
    }
    const current = settledCalls(input, details, clock(), opportunityReview);
    held(canonicalJson(current.rowsets) === canonicalJson(cohort.rowsets) && current.settledAt === cohort.settledAt);
    const result = summarize(rows, records);
    budget.assertActive();
    held(clock() < expiry);
    return result;
  } catch { throw Object.assign(new Error('OUTCOME_REVIEW_REQUIRED'), { code: 'OUTCOME_REVIEW_REQUIRED' }); }
}

module.exports = { buildOpportunityValue, reviewCallOutcomes, METHOD_ID, METHOD_VERSION, SCOPE_FIELDS };
