'use strict';

const { createHash } = require('node:crypto');
const { isDeepStrictEqual: same } = require('node:util');
const { validEntry, validReviewOwner, evidenceKey, timestamp } = require('../../crm-billing-orchestrator/tools/billing-review-scope');
const { deriveUsagePolicyReviewContractV2 } = require('../../crm-billing-orchestrator/tools/preview-usage-period');
const { reconcileBillingLink } = require('../../crm-billing-orchestrator/functions/crm_billing_orchestrator/lib/billing-link-reconciliation');
const { reportCrmPatchMatches } = require('../../crm-billing-orchestrator/functions/crm_billing_orchestrator/lib/report-summary');
const { disabled, exact, reference, Hold, requireEvidence: check } = require('./carrier-evidence');

const offline = { ...disabled, automaticBilling: false, paidExecutionEligible: false,
  providerApproval: 'unverified', setupEligibility: 'independent_history_required', resubmit: false };
const digest = (...values) => createHash('sha256').update(JSON.stringify(values)).digest('hex');
const held = reason => Object.freeze({ ...offline, status: 'reconciliation_required', holds: Object.freeze([reason]) });
const setupFields = ['businessRef', 'decisionRef', 'policyRef', 'approvedAtMs', 'status', 'kind',
  'lineRef', 'pairRef', 'supported', 'decision', 'amountMinor', 'quoteRef'];

// Only the declared synthetic UTC convention is supported. Always use the
// original day so a short February cannot move the March anniversary.
function anniversary(start, currentMs, offset) {
  const current = new Date(currentMs), year = current.getUTCFullYear();
  const month = current.getUTCMonth() + offset;
  const last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return Date.UTC(year, month, Math.min(new Date(start).getUTCDate(), last));
}

function confirmPeriod(start, period, mapping, subscription) {
  // The subscription detail must be a separate observation, not the same
  // mutable period object passed through from the scenario or mapping.
  check(exact(period, ['startMs', 'endMs']) && [start, period.startMs, period.endMs].every(timestamp)
    && start % 86400000 === 0 && period.startMs >= start && same(period, mapping.allowancePeriod)
    && subscription.period !== period && subscription.period !== mapping.allowancePeriod
    && subscription.periodReadback === 'independent' && same(period, subscription.period), 'period_unverified');
  check(period.startMs === anniversary(start, period.startMs, 0) && period.endMs === anniversary(start, period.startMs, 1)
    && Date.parse(mapping.effectiveFrom) === period.startMs && Date.parse(mapping.effectiveTo) === period.endMs,
  'period_unverified');
}

// Normalized subscription rows may omit commercial details. When present,
// compare each one with the accepted contract, even when both reads agree.
// Compare the applicable setup for this period with the agreed charge.
function confirmProjection(batch, scope, terms, setupMinor) {
  const { scenario, mapping, snapshot } = batch;
  const { service, billing, crm } = snapshot;
  const { subscription } = billing;
  const facts = { ...terms, setupMinor, monthlyBaseMinor: terms.baseChargeMinor, baseMinor: terms.baseChargeMinor,
    billingFrequency: terms.frequency, commercialTermsVersion: terms.termsVersion,
    policyReviewVersion: service.policyReviewVersion, engagementType: 'paid_service', trial: false, isTrial: false,
    origin: service.origin, entryEvidenceKey: service.entryEvidenceKey, paidAcceptanceId: service.paidAcceptanceId,
    acceptedAtMs: service.acceptedAtMs,
    startedAtMs: service.startedAtMs, subscriptionKey: service.subscriptionKey, activationReference: service.activationReference,
    billingCustomerId: mapping.billingCustomerId, billingSubscriptionId: mapping.billingSubscriptionId,
    subscriptionReference: mapping.subscriptionReference, allowancePeriod: scenario.period };
  const agrees = row => Object.keys(facts).every(key => !Object.hasOwn(row, key) || same(row[key], facts[key]));
  check([batch, scenario, mapping, snapshot, service, billing, crm, crm.account, crm.deal].every(agrees),
    'terms_unverified');
  const owned = row => (!Object.hasOwn(row, 'scope') || same(row.scope, scope))
    && Object.keys(scope).every(key => !Object.hasOwn(row, key) || row[key] === scope[key]) && agrees(row);
  check(owned(billing.customer), 'customer_conflict');
  const expected = { ...scope, scope, ...facts, customerId: mapping.billingCustomerId, customerKey: mapping.billingCustomerId,
    subscriptionId: mapping.billingSubscriptionId, referenceId: mapping.subscriptionReference,
    period: scenario.period, periodReadback: 'independent',
    status: subscription.status, cancellationAtMs: subscription.cancellationAtMs, termChangeAtMs: subscription.termChangeAtMs };
  const matches = row => exact(row, Object.keys(row))
    && Object.keys(row).every(key => Object.hasOwn(expected, key) && same(row[key], expected[key]));
  check(matches(subscription), 'subscription_conflict');
  // A contains-search can return unrelated customers and other subscriptions
  // for this customer. The same provider ID under a second owner or reference
  // contradicts the exact match even if it came back on a different page.
  for (const page of billing.customerPages) {
    for (const row of page.items) {
      if (row.customerId !== mapping.billingCustomerId && row.crmAccountId !== scope.crmAccountId) continue;
      check(owned(row) && row.customerId === mapping.billingCustomerId && row.crmAccountId === scope.crmAccountId,
        'customer_conflict');
    }
  }
  for (const page of billing.subscriptionPages) {
    for (const row of page.items) {
      if (row.subscriptionId !== mapping.billingSubscriptionId && row.referenceId !== mapping.subscriptionReference) continue;
      check(row !== subscription && matches(row)
        && row.subscriptionId === mapping.billingSubscriptionId && row.customerId === mapping.billingCustomerId
        && row.referenceId === mapping.subscriptionReference, 'subscription_conflict');
    }
  }
}

function matchesCrmTime(value, ms) {
  // Reuse the report reader's time-zone and calendar checks for both
  // DateTime fields. Only the exact instant or its CRM projection is valid.
  const instant = typeof value === 'string' ? Date.parse(value) : NaN;
  return (instant === ms || instant === ms - ms % 1000)
    && reportCrmPatchMatches({ Test_End_At: value }, { Test_End_At: new Date(ms).toISOString() });
}

// Compare the independently confirmed Results Review with the original
// CRM projection. A label on the service or agreement alone cannot turn
// a live, rolled-back or unreviewed test into a paid entry.
function checkConversion(snapshot, scope, required) {
  const { entry, crm: { deal }, reviewedTest } = snapshot;
  if (entry.kind === 'direct_paid') {
    // A separate direct qualification can skip the test. Relabeling the
    // same Deal cannot bypass the closeout of a test that already started.
    check(!Object.hasOwn(snapshot, 'reviewedTest')
      && (!Object.hasOwn(deal, 'Test_Status') || [null, 'Not Started'].includes(deal.Test_Status))
      && ['Test_Start_At', 'Test_End_At', 'Results_Review_At'].every(k => !Object.hasOwn(deal, k) || deal[k] === null),
    'entry_conflict');
    return null;
  }
  const { completedAtMs, reviewedAtMs, evidenceKey } = entry;
  const projected = ['Test_Status', 'Test_End_At', 'Results_Review_At'].some(k => Object.hasOwn(deal, k));
  if (required || projected) {
    check(deal.Test_Status === 'Completed' && matchesCrmTime(deal.Test_End_At, completedAtMs)
      && matchesCrmTime(deal.Results_Review_At, reviewedAtMs), 'test_review_unverified');
  }
  if (!required && !Object.hasOwn(snapshot, 'reviewedTest')) return null;
  const { clientId, locationKey, crmAccountId, crmDealId, billingOrganizationId } = scope;
  const { testRef, closeoutRef, verifiedAtMs } = reviewedTest ?? {};
  const expected = { source: 'independent_readback', clientId, locationKey, crmAccountId, crmDealId,
    billingOrganizationId, testRef, closeoutRef, evidenceKey, completedAtMs, verifiedAtMs, reviewedAtMs };
  check(reference(testRef) && reference(closeoutRef) && new Set([testRef, closeoutRef, evidenceKey]).size === 3
    && timestamp(verifiedAtMs) && completedAtMs < verifiedAtMs && verifiedAtMs <= reviewedAtMs
    && exact(reviewedTest, Object.keys(expected)) && same(reviewedTest, expected), 'test_review_unverified');
  return expected;
}

// Verify the historical relationship independently of the proposed setup.
// No usage, dispatch or payment is verified by this terms-only comparison.
function inspect(batch, scope) {
  const { scenario, mapping, snapshot, observedAtMs } = batch;
  const { service, entry, billing, crm } = snapshot;
  const { period, plan, frequency } = scenario;
  check(scenario.scenarioBasis === 'synthetic' && plan === 'Launch' && frequency === 'monthly'
    && scenario.allowancePeriodMonths === 1 && timestamp(observedAtMs)
    && same(service.scope, scope) && same(crm.scope, scope) && same(billing.scope, scope)
    && mapping.locationKey === scope.locationKey && scenario.scope.accountKey === scope.crmAccountId
    && scenario.scope.configurationVersion === scope.configurationVersion, 'scope_unverified');
  const subscription = billing.subscription;
  confirmPeriod(service.startedAtMs, period, mapping, subscription);
  const { status } = reconcileBillingLink({ scope, snapshot, attribution: { kind: 'historical', mapping,
    startedAt: mapping.effectiveFrom, endedAt: mapping.effectiveTo } });
  check(status === 'verified' && service.engagementType === 'paid_service'
    && service.subscriptionKey === mapping.billingSubscriptionId && service.subscriptionKey === scenario.scope.subscriptionKey
    && evidenceKey(service.activationReference) && service.activationReference === mapping.activationReference
    && service.activationReference === subscription.activationReference && service.startedAtMs >= service.acceptedAtMs
    && observedAtMs >= period.startMs && validEntry(entry, scope, service.acceptedAtMs)
    && service.origin === entry.kind && entry.evidenceKey === service.entryEvidenceKey, 'activation_unverified');
  const { cancellationAtMs, termChangeAtMs } = subscription;
  check(((subscription.status === 'active' && cancellationAtMs === null)
    || (subscription.status === 'canceled' && timestamp(cancellationAtMs)
      && cancellationAtMs >= period.endMs && cancellationAtMs <= observedAtMs))
    && (termChangeAtMs === null || (timestamp(termChangeAtMs) && termChangeAtMs >= period.endMs)),
  'service_changed');
  const contract = deriveUsagePolicyReviewContractV2(scenario.commercialTermsJson, plan, frequency, scenario.policy);
  const terms = contract.commercialTermsPreview;
  check(!contract.unresolvedPolicyChoices.length && terms.scopeVersion
    && Object.values(terms.policyVersions).every(Boolean) && terms.termsVersion === service.termsVersion
    && contract.reviewVersion === service.policyReviewVersion && contract.reviewVersion === mapping.policyReviewVersion,
  'terms_unverified');
  // Coverage versions can change within a deployment. Its identity cannot
  // change under an old acceptance or consume the original allowance.
  const binding = digest(scope.billingOrganizationId, scope.clientId, scope.crmAccountId, scope.locationKey,
    scope.deploymentId, scope.crmDealId, mapping.billingCustomerId, service.subscriptionKey, mapping.subscriptionReference,
    service.activationReference, service.acceptedAtMs, service.startedAtMs, entry.kind, entry.evidenceKey,
    entry.approvedAtMs ?? entry.reviewedAtMs, entry.completedAtMs, service.termsVersion, service.policyReviewVersion);
  return { binding, service, terms, period, initial: period.startMs === service.startedAtMs };
}

function approvedSetup(acceptance, setup, scope, service, policyRef) {
  check(exact(setup, setupFields), 'setup_unverified');
  // Before the first durable decision there is no prior digest to catch a
  // changed line, pairing or quoted amount under an unchanged reference.
  // Compare the terms in the separately captured acceptance as well.
  const expected = { scope, engagementType: 'paid_service', status: 'accepted', acceptedAtMs: service.acceptedAtMs,
    startMs: service.startedAtMs, entryKind: service.origin, entryEvidenceKey: service.entryEvidenceKey,
    ...(Object.hasOwn(service, 'paidAcceptanceId') ? { paidAcceptanceId: service.paidAcceptanceId } : {}),
    plan: 'Launch', frequency: 'monthly', termsVersion: service.termsVersion,
    policyReviewVersion: service.policyReviewVersion, setupDecisionRef: setup.decisionRef, setupDecision: setup };
  check(exact(acceptance, Object.keys(expected)) && acceptance.setupDecision !== setup
    && exact(acceptance.setupDecision, setupFields) && same(acceptance, expected), 'acceptance_unverified');
  check(setup.status === 'approved' && setup.policyRef === policyRef
    && setup.businessRef === scope.crmAccountId && timestamp(setup.approvedAtMs)
    && setup.approvedAtMs <= service.acceptedAtMs && typeof setup.supported === 'boolean'
    && [setup.decisionRef, setup.lineRef, setup.pairRef].every(evidenceKey)
    && (setup.kind === 'custom' || (setup.kind === 'standard' && setup.supported))
    && Number.isSafeInteger(setup.amountMinor) && setup.amountMinor >= 0 && !Object.is(setup.amountMinor, -0),
  'setup_unverified');
  return digest(scope.deploymentId, scope.configurationVersionId, scope.configurationVersion,
    ...setupFields.map(key => setup[key]));
}

// Keep the accepted commercial facts inspectable without reopening a mutable
// price catalog. The anchor stays the original service start on every renewal.
function acceptedTerms(service, terms) {
  const { plan, frequency, currency, baseChargeMinor, includedVoiceMinutes, voiceOverageMinorPerMinute,
    termsVersion, scopeVersion } = terms;
  const { origin, policyReviewVersion, acceptedAtMs, startedAtMs } = service;
  return JSON.stringify({ origin, plan, frequency, currency, baseChargeMinor, includedVoiceMinutes,
    voiceOverageMinorPerMinute, termsVersion, scopeVersion, policyReviewVersion, acceptedAtMs, startedAtMs,
    firstPeriodEndMs: anniversary(startedAtMs, startedAtMs, 1) });
}

const detailFields = ['accepted_terms', 'setup_kind', 'setup_decision', 'pair', 'deployment', 'paid_acceptance'];
const priorReceiptFields = ['subscription', 'organization', 'policy', 'business', 'client', 'customer',
  'location', 'activation', 'reference', 'deal', 'decision', 'line', 'quote', 'included_for',
  'binding', 'approval', 'amount', 'observed_ms', 'decision_ms', ...detailFields];
const conversionFields = ['entry_evidence', 'test_ref', 'closeout_ref', 'verified_ms'];
const receiptFields = [...priorReceiptFields, ...conversionFields];

/** Private synthetic review. One shared ledger serializes confirmed setup
 * decisions across all businesses. No counter is derived from contact,
 * location, billing period, or a list supplied by a caller. */
function createLaunchAgreementReview({ db, scope: owner, policyRef, includedBusinesses, periodRule }) {
  if (!validReviewOwner(owner) || !evidenceKey(policyRef) || !Number.isSafeInteger(includedBusinesses)
    || includedBusinesses < 0 || periodRule !== 'synthetic_utc_anniversary') {
    throw new TypeError('Synthetic Launch policy and Development TEST owner required.');
  }
  const scope = Object.freeze({ ...owner });
  const org = digest(scope.billingOrganizationId);
  const key = value => digest(org, value);
  const business = key(scope.crmAccountId);
  const policy = digest(policyRef, includedBusinesses, periodRule);
  db.exec(`CREATE TABLE IF NOT EXISTS launch_agreements (
    subscription TEXT PRIMARY KEY NOT NULL, organization TEXT NOT NULL, policy TEXT NOT NULL,
    business TEXT NOT NULL, client TEXT NOT NULL, customer TEXT NOT NULL,
    location TEXT UNIQUE NOT NULL, activation TEXT UNIQUE NOT NULL, reference TEXT UNIQUE NOT NULL,
    deal TEXT UNIQUE NOT NULL, decision TEXT UNIQUE NOT NULL, line TEXT UNIQUE NOT NULL, quote TEXT UNIQUE,
    included_for TEXT UNIQUE, binding TEXT NOT NULL, approval TEXT NOT NULL, amount INTEGER NOT NULL,
    observed_ms INTEGER NOT NULL, agreement TEXT UNIQUE NOT NULL, decision_ms INTEGER NOT NULL,
    accepted_terms TEXT NOT NULL, setup_kind TEXT NOT NULL, setup_decision TEXT NOT NULL, pair TEXT NOT NULL,
    deployment TEXT UNIQUE NOT NULL, paid_acceptance TEXT UNIQUE NOT NULL, entry_evidence TEXT UNIQUE NOT NULL,
    test_ref TEXT UNIQUE, closeout_ref TEXT UNIQUE, verified_ms INTEGER
  ) STRICT`);
  // Never backfill amounts, scope or decision timing from a later catalog.
  // Keep prior receipt formats read-only. A partial change is ambiguous.
  const columns = db.prepare('PRAGMA table_info(launch_agreements)').all().map(column => column.name);
  const timed = columns.includes('decision_ms');
  const detailed = timed && detailFields.every(field => columns.includes(field));
  const entryBound = detailed && conversionFields.every(field => columns.includes(field));

  function receipt(row) {
    if (entryBound) return digest('launch-agreement-v4', ...receiptFields.map(field => row[field]));
    check(!conversionFields.some(field => columns.includes(field)), 'setup_history_unverified');
    if (detailed) return digest('launch-agreement-v3', ...priorReceiptFields.map(field => row[field]));
    check(!detailFields.some(field => columns.includes(field)), 'setup_history_unverified');
    return timed ? digest(row.binding, row.approval, policy, row.amount, row.decision_ms)
      : digest(row.binding, row.approval, policy, row.amount);
  }

  function validSetupReceipt(row) {
    // Only an included standard setup can have a zero amount. The nullable
    // uniqueness marker is an index of that decision, never its authority.
    return row.organization === org && row.policy === policy
      && Number.isSafeInteger(row.amount) && row.amount >= 0
      && (row.amount === 0 ? row.included_for === row.business && row.quote === null : row.included_for === null)
      && (!timed || timestamp(row.decision_ms))
      && row.agreement === receipt(row);
  }

  function entryHistory(origins, decisions) {
    check(entryBound, 'setup_history_unverified');
    // Filtering on the marker could hide a prior award if it went missing.
    const history = db.prepare('SELECT * FROM launch_agreements WHERE organization=?').all(org);
    check(history.every(validSetupReceipt), 'setup_history_unverified');
    // A qualification or Results Review belongs to one location. A matching
    // timestamp or a later paid acceptance cannot transfer that decision.
    check(origins.every(id => !decisions.has(id)), 'entry_conflict');
    for (const row of history) {
      const prior = [row.entry_evidence, row.test_ref, row.closeout_ref];
      const used = [...prior, row.decision, row.quote, row.paid_acceptance, row.activation, row.subscription];
      check(!prior.some(id => decisions.has(id)) && !origins.some(id => used.includes(id)), 'entry_conflict');
    }
    return history;
  }

  function includedSetup(setup, history) {
    const awards = history.filter(row => row.amount === 0);
    check(awards.length <= includedBusinesses, 'setup_history_unverified');
    const existing = history.filter(row => row.business === business);
    // Order by the separately accepted decision, never insertion or read
    // time. A late entry cannot displace an award or turn it into a fee.
    // Equal timestamps and completeness still require independent review.
    if (existing.length) {
      check(existing.some(row => row.decision_ms <= setup.approvedAtMs), 'setup_order_unverified');
      return false;
    }
    if (setup.kind !== 'standard') return false;
    if (awards.length < includedBusinesses) return true;
    check(awards.every(row => row.decision_ms <= setup.approvedAtMs), 'setup_order_unverified');
    return false;
  }

  function verify(batch, accepting, acceptance, setup) {
    const { binding, service, terms, period, initial } = inspect(batch, scope);
    // Use the same separate acceptance as the paid call and office readers.
    // A result review, a setup quote and a verified start are different acts.
    const paid = service.paidAcceptanceId;
    if (detailed) check(evidenceKey(paid) && new Set([paid, service.entryEvidenceKey,
      service.activationReference, service.subscriptionKey]).size === 4, 'acceptance_unverified');
    const accepted = acceptedTerms(service, terms);
    const subscription = key(service.subscriptionKey);
    const entry = key(service.entryEvidenceKey);
    const conversion = checkConversion(batch.snapshot, scope, entryBound);
    const test = conversion ? key(conversion.testRef) : null;
    const closeout = conversion ? key(conversion.closeoutRef) : null;
    const verified = conversion?.verifiedAtMs ?? null;
    const lookup = db.prepare('SELECT * FROM launch_agreements WHERE subscription=?');
    const prior = lookup.get(subscription);
    check(prior || accepting, 'agreement_unverified');
    check(!prior || (prior.policy === policy && prior.binding === binding && prior.observed_ms <= batch.observedAtMs),
      'agreement_conflict');
    confirmProjection(batch, scope, terms, initial ? prior?.amount ?? setup?.amountMinor : 0);
    if (accepting) {
      check(initial, 'initial_period_required');
      const approval = approvedSetup(acceptance, setup, scope, service, policyRef);
      if (detailed) check(paid !== setup.decisionRef && paid !== setup.quoteRef, 'acceptance_unverified');
      if (prior) check(approval === prior.approval, 'setup_conflict');
      else {
        check(batch.snapshot.billing.subscription.status === 'active', 'activation_unverified');
        const client = key(scope.clientId), customer = key(batch.mapping.billingCustomerId);
        check(!db.prepare(`SELECT 1 FROM launch_agreements WHERE organization=? AND
          (policy<>? OR ((client=? OR customer=?) AND business<>?)
           OR (business=? AND (client<>? OR customer<>?)))`)
          .get(org, policy, client, customer, business, business, client, customer),
        'policy_or_business_conflict');
        const decisions = new Set([key(paid), key(setup.decisionRef), key(service.activationReference), subscription]);
        if (setup.quoteRef !== null) decisions.add(key(setup.quoteRef));
        const history = entryHistory(conversion ? [entry, test, closeout] : [entry], decisions);
        const included = includedSetup(setup, history);
        const { decision, amountMinor, quoteRef } = setup;
        if (included) check(decision === 'included' && amountMinor === 0 && quoteRef === null, 'setup_decision_required');
        else if (decision === 'quoted') check(evidenceKey(quoteRef) && amountMinor > 0, 'quote_unverified');
        else check(setup.kind === 'standard' && decision === 'standard_fee'
          && terms.setupMinor > 0 && amountMinor === terms.setupMinor && quoteRef === null, 'setup_decision_required');
        // Mirror the monthly ledger's deployment owner. A different deal
        // or location cannot take an award under another installation.
        const row = { subscription, organization: org, policy, business, client, customer,
          deployment: key(scope.deploymentId), paid_acceptance: key(paid), entry_evidence: entry,
          test_ref: test, closeout_ref: closeout, verified_ms: verified,
          location: digest(business, scope.locationKey), activation: key(service.activationReference),
          reference: key(batch.mapping.subscriptionReference), deal: key(scope.crmDealId), decision: key(setup.decisionRef),
          line: key(setup.lineRef), quote: quoteRef && key(quoteRef), included_for: included ? business : null,
          binding, approval, amount: amountMinor, observed_ms: batch.observedAtMs, decision_ms: setup.approvedAtMs,
          accepted_terms: accepted, setup_kind: setup.kind, setup_decision: decision, pair: key(setup.pairRef) };
        const inserted = db.prepare(`INSERT INTO launch_agreements (${receiptFields.join(',')},agreement)
          VALUES (${receiptFields.map(() => '?').join(',')},?) ON CONFLICT DO NOTHING`)
          .run(...receiptFields.map(field => row[field]), receipt(row));
        check(inserted.changes === 1, 'setup_conflict');
      }
    }
    const saved = prior ?? lookup.get(subscription);
    check(saved && saved.business === business && saved.binding === binding && validSetupReceipt(saved)
      && (!entryBound || (saved.entry_evidence === entry && saved.test_ref === test
        && saved.closeout_ref === closeout && saved.verified_ms === verified))
      && (!detailed || (saved.accepted_terms === accepted && saved.paid_acceptance === key(paid))),
      'agreement_unverified');
    if (!accepting && setup !== undefined) {
      // Compare the original setup without accepting it again. Historical
      // receipts without an independent pairing cannot establish this link.
      check(entryBound && exact(setup, ['lineRef', 'pairRef']) && evidenceKey(setup.lineRef)
        && evidenceKey(setup.pairRef) && saved.line === key(setup.lineRef) && saved.pair === key(setup.pairRef),
      'installation_unverified');
    }
    return Object.freeze({ ...offline, status: 'verified', agreementRef: saved.agreement,
      period: Object.freeze({ ...period }), initial, ...(accepting ? { duplicate: Boolean(prior) } : {}),
      setupMinor: initial ? saved.amount : 0, baseMinor: terms.baseChargeMinor, includedVoiceMinutes: terms.includedVoiceMinutes,
      voiceOverageMinorPerMinute: terms.voiceOverageMinorPerMinute, termsVersion: terms.termsVersion,
      policyReviewVersion: service.policyReviewVersion });
  }

  function run(batch, accepting, acceptance, setup) {
    let started = false;
    try {
      if (accepting) {
        db.exec('BEGIN IMMEDIATE');
        started = true;
      }
      const result = verify(batch, accepting, acceptance, setup);
      if (started) db.exec('COMMIT');
      return result;
    } catch (error) {
      if (started && db.isTransaction) db.exec('ROLLBACK');
      return held(error instanceof Hold ? error.message : 'agreement_unavailable');
    }
  }
  return Object.freeze({ accept: (batch, acceptance, setup) => run(batch, true, acceptance, setup),
    reviewInstallation: (batch, setup) => run(batch, false, null, setup ?? null),
    review: batch => run(batch, false) });
}

module.exports = { createLaunchAgreementReview };
