# Commercial terms v2 and noncharging usage preview

This is **offline preparation for the v1 product**, not paid execution. The
existing `PAID_COMMERCIAL_TERMS_JSON` configuration and paid lifecycle continue
to require the unchanged terms-v1 contract and reject terms-v2. No public route,
provider call, grant, catalog, charge, invoice, subscription, deployment or
customer communication is added. Commercial working terms are not published here.

## Why this format exists

The legacy paid contract contains only monthly base/setup amounts and one common
minute rate. A future paid offer can also require annual upfront base fees,
monthly included voice/SMS allowances, separate overage rates, refund terms and
versioned service scope. Leaving any of those outside the version identity would
allow a material change to reuse an old content identifier.

`lib/commercial-terms-v2.js` validates one bounded private candidate and produces a
`terms-v2:<sha256>` content version. This is not an acceptance signature or proof
that the terms have been approved, paid, cost-validated, published, or implemented.

## Exact input

`deriveCommercialTermsV2Version(core)` accepts these exact fields:

| Field | Contract |
| --- | --- |
| `currency` | `USD` |
| `annualTermMonths` | `12` |
| `annualBaseDiscountBasisPoints` | Integer 0–9,999; applies to annual base only |
| `allowancePeriodMonths` / `allowanceRollover` | `1` / `false`; this does not choose a cutoff or reset anchor |
| `voiceOverageMinorPerMinute` / `smsOverageMinorPerSegment` | Positive integer minor currency units, maximum 1,000,000,000 |
| `annualRefund` | Exact booleans `unusedWholeMonthsRefundable`, `currentMonthRefundable`, `completedSetupRefundable` |
| `policyVersions` | Exact seven policy names from the existing usage preview, each null or `policy-v1:<sha256>` |
| `plans` | Exactly `Launch`, `Growth`, `Scale` |

Each plan contains exactly `monthlyBaseMinor`, `annualBaseMinor`, `setupMinor`,
`includedVoiceMinutes`, `includedSmsSegments` and `scopeVersion`. Base amounts
must be positive integers; setup and included quantities may explicitly be zero.
All numeric amounts/quantities are bounded at 1,000,000,000. Negative zero,
coercion, floating-point amounts and omitted fields are rejected. `scopeVersion`
is null or a `policy-v1:<sha256>` reference to the private service scope.

The seven policy names are `connectedTimeDefinition`, `rounding`, `exclusions`,
`periodAttribution`, `lateEventsAndCorrections`, `usageLimits` and `disputes`.
References identify private content; this module does not fetch those bodies or
verify their approval. Null is an explicit unresolved reference, never a default.
Policy references and separate review prose are both version-bound but are not
claimed to have matching or implemented meaning.

The explicit annual amount must equal monthly base × 12 ×
(10,000 − discount basis points) / 10,000 exactly. Integer arithmetic rejects a
fractional-cent result instead of silently choosing a rounding policy. Setup,
usage rates and monthly allowances are never discounted or multiplied by twelve.
This checks a supplied quote; it does not compute an invoice, refund, proration
or allowance consumption.

`parseCommercialTermsV2(raw)` takes at most 16 KiB of UTF-8 JSON containing the
same core fields plus their exact `termsVersion`. Unknown keys, missing keys,
inherited fields and accessor properties at the object-validation boundary are
rejected. Property ordering does not change the canonical version. Every field
and explicit null participates in that version. Input objects are not retained.

The parser returns deeply frozen terms, missing policy/scope references, fixed
qualification holds, `paidExecutionEligible: false` and `billingAuthority: false`.
Even a candidate with every reference supplied retains all qualification holds.

## Plan selection and usage evidence

`selectCommercialTermsV2(candidate, plan, frequency)` accepts only the exact
parser-returned object, a canonical plan name and `monthly` or `annual`. These
are local model values, not unverified CRM picklist or Billing API values. A
deserialized candidate must be parsed again; the local object brand is only a
type boundary and is not an authorization mechanism.

The selected preview distinguishes `basePeriodMonths` (1 or 12) from
`allowancePeriodMonths` (always 1). It carries the unchanged setup, quoted usage
rates, monthly included quantities and content references. It cannot enable a
paid operation.

The existing `tools/preview-usage-period.js` exports two additional offline seams:

- `deriveUsagePolicyReviewContractV2(commercialTermsJson, plan, frequency, policy)`
  binds the selected candidate and all explicit review prose to a review version.
- `previewUsagePeriodV2(input)` takes the existing exact scope, period, snapshot,
  policy and records contract, a v2 `commercialTermsJson`, and explicit `plan` /
  `frequency`. It reuses the existing raw-evidence/deduplication algorithm.

V2 outputs use `commercialTermsVersion`, not `commercialAcceptanceVersion`, and
carry the selected quote as `commercialTermsPreview`. They retain null
`billableMinutes` and `chargeMinor`, false billing authority, and all commercial,
policy and native qualification holds. Raw duration does not consume allowances,
prove remaining minutes, select rounding, resolve transfer legs, determine
billable periods or produce an overage charge. Annual input does not turn the
supplied observation period into an annual allowance bucket.

Duplicate, conflicting, unknown-duration, incomplete-snapshot and cross-period
observations retain the existing conservative handling. V1 exports and output
semantics remain available unchanged. Neither path is imported by a runtime route.

The separate [v1.0 allowance preview](usage-allowance-preview.md) composes this
evidence with explicitly synthetic whole-minute and SMS-segment scenarios. Its
exact-cent examples retain all commercial approval and policy holds; they do not
make raw durations billable or establish current Sylvara prices. Unknown SMS
segmentation, fractional minutes, incomplete evidence and conflicting revisions
withhold the affected scenario amounts. The existing v1/v2 outputs above remain
unchanged.

## Invoice corrections and late usage qualification

Official vendor behavior reviewed on 2026-11-10 remains **Reference**, not verified
account access or an executable API contract. Zoho's [March 2026 update](https://help.zoho.com/portal/en/community/topic/whats-new-in-zoho-billing-march-2026)
says voiding an invoice returns its linked usage records to Pending and permits
late usage dates back to subscription activation. Its [May 2026 update](https://help.zoho.com/portal/en/community/topic/whats-new-in-zoho-billing-may-2026)
describes an early-access API for regenerating a current-term invoice after usage
correction. Neither announcement proves entitlement, payload semantics, payment
or notification effects in a particular organization.

The existing preview accepts source-call evidence, not provider usage records or
invoice state. It has no durable submission ledger, write adapter, invoice action
or correction executor. Synthetic tests verify that provider lifecycle metadata
is rejected, repeated identical calls still count once within each supplied
snapshot, and late prior-period calls are not moved into the observation-time
period. All results stay held and noncharging. A changed snapshot/preview revision
is an observation identity, not a new usage identity or submission authorization.
These tests do not prove deduplication across provider writes or persistence.

Before any future submission or correction executor is allowed:

- Preserve a durable scoped identity for the original source usage and its exact
  provider usage linkage. Do not derive a new submission identity from invoice
  status, replacement invoice ID, snapshot revision or preview revision.
- Treat Invoiced-to-Pending after a void as reconciliation of the existing usage,
  never proof that it was not submitted. Missing, stale, conflicting or uncertain
  linkage must hold; provider status alone must never release a second submit.
- Qualify complete authoritative readback, concurrent/replayed observations,
  ambiguous writes, invoice replacement and correction history. Preserve prior
  submission evidence when invoices are voided or regenerated.
- Separately approve late-event cutoffs, historical period/rate/allowance mapping
  and correction handling. Native acceptance of an old date does not authorize
  billing it now or changing a closed period.
- Verify the exact organization's entitlement and supported API contract, including
  activation-date bounds, current-term limits, payment collection, credits/refunds,
  customer notifications and Billing/Books ownership. Do not invoke regeneration
  or submit usage as a capability probe.

No endpoint, status mapping, settlement policy or paid authority is introduced by
this qualification note. Existing native and commercial holds remain unchanged.

## Offline paid review and monthly history

[Paid eligibility](paid-eligibility.js) compares synthetic Development and TEST
snapshots. Direct approval and completed free-test review have distinct evidence
and attribution. Both require a separate paid acceptance. A changed proposal
changes its fingerprint while preserving the Deal operation key. An ambiguous
prior attempt, stale subscription search, pending delivery or unresolved receiver
state keeps the review on hold. The sync-only case reuses the gateway's four
[independent comparisons](../../billing-webhook-gateway/tools/reconcile-sync-only.js)
in sequence, including the first insert and its physical row readback.
Each transition requires a distinct event key and semantic fingerprint.
`eligible_for_review` grants no conversion, activation or billing authority.

[Monthly usage](monthly-usage-ledger.js) accepts only synthetic evidence with an
explicit paid activation, historical company, location, configuration, terms,
subscription and allowance period. Supply a dedicated local Node SQLite database
and preserve it across reviews. Leave older ledgers missing location ownership,
activation history, the cancellation register, invoice customer evidence or
the per-revision `usage_history.owner_binding` intact for independent
reconciliation. Never infer earlier ownership from current reservations or
backfill these records from a later snapshot. Keep databases and journals
outside Git.

- Supply the same scoped entry evidence used for prior acceptance in
  `snapshot.entry`. Match its kind and evidence key to `service.origin` and
  `service.entryEvidenceKey`. Direct sales need their own dated approval.
  Free-test attribution requires evidence of completion and review before
  acceptance. Preserve the original customer, location, decision, acceptance
  and activation dates across months. A changed activation reference on the
  same subscription also requires independent review. This comparison verifies historical
  consistency only. It never enables execution or confirms a conversion.
- Bind one connected AI session to one logical call. Check notice and consent
  before connection, carrier bounds, confirmed closure and final supplier usage.
  A call answered before paid activation stays excluded even if the AI joins
  later. Replays and corrections must retain the original session owner.
  Hold implausible session seconds and missing or changed allowance ownership.
  The AI interval ends at the earlier of closure or the handoff boundary. It
  excludes ringing, notice, downstream transfer time and supplier rounding.
- For [carrier-backed review](../../revenue-desk-release/carrier-statement-review.md#call-evidence-before-monthly-review),
  supply `snapshot.voice.carrierAccountKey` and the exact allowance start,
  end and observed milliseconds in `carrierRead`. Each session carries
  `carrierParentKey` and `carrierLegsKey`. The three keys are opaque
  references of 64 lowercase hex characters. The trusted source must
  establish the provider account and original inbound parent. Keep raw provider
  IDs and individual legs outside the usage snapshot. All companies and periods
  sharing a provider account must use the same ledger and stable references.
  The first covered activation pins the account. Each parent can own only one
  logical call and session, including through corrections and invoice review.
  Preserve the two carrier ownership tables with the ledger. Older synthetic
  snapshots that omit all carrier fields retain their session-only checks. A
  coverage change on an existing activation requires separate reconciliation.
- Sum distinct milliseconds once. `monthlyVoice.warning` identifies a reached or
  exceeded allowance locally. No message is queued. `basePlusVoiceMinor` is a
  monthly, whole-aggregate illustration excluding tax, setup and SMS. Fractional
  aggregate minutes retain raw duration and withhold that amount. The original
  per-call preview and its unresolved policy holds remain unchanged.
- Try two separate half-minute conversations in a fictional renewal period.
  Keep both intervals. Even if the whole-minute illustration agrees with the
  invoice, hold the recurring usage comparison until the rounding policy is
  approved. Preserve the observed invoice and reconcile the original usage.
  Compare the initial plan separately from usage in the activation month.
- Review late usage in its original period. Reconcile corrections against the
  prior revision. An uncertain response requires independent evidence. A void
  holds all linked lines until every replacement matches one invoice. A replay
  never requests a submission. The ledger stores local observations only.
- For each confirmed invoice or pending usage observation, compare the
  independently read `billingCustomerId` to the customer for the original
  month. Recheck the same match on replay, void and replacement. A fresh
  invoice identifier cannot establish ownership. Retain only the scoped
  digest. A lost response carries no confirmed customer or provider keys.
- Before accepting any invoice observation, recheck the allowance and original
  session against the ownership digest on every revision of that usage item.
  SMS has no voice session. A shared void also requires all linked owners to
  match. If an owner is missing or changed, preserve the prior invoice history
  and leave any proposed provider and invoice keys unclaimed.
- A verified cancellation survives incomplete usage and a restart. It binds
  the original subscription and activation. Keep partially covered periods
  and later allowances or invoice observations on hold. Review corrections
  for wholly covered months against the same history. An active snapshot
  cannot undo cancellation. Never recreate an empty register as a repair.
- After closing a month, run `reviewMonth` on the complete final read before
  using `reviewInvoicedMonth`. The latter only compares existing observations.
  It cannot record cancellation, advance a watermark, accept a new revision
  or assign a provider key. Both source snapshots must match the recorded
  post-close observation time, even for an empty SMS source. Every current
  usage revision must belong to the same independently observed invoice.
  Pass the exact set of earlier voided documents. The
  [separate comparison](../../revenue-desk-release/README.md#offline-invoice-and-posting-comparison)
  owns the synthetic accounting checks. Keep Books out of this orchestrator.
- For a recurring month with no usage, first record both complete post-close
  reads with `reviewMonth`. Then call `reviewEmptyMonth(batch, invoiceKey)`
  with the same evidence and a proposed invoice key. The recorded month must
  start strictly after paid service began, have a monthly base and be fully
  covered by that activation. Both final snapshots must be current and
  unambiguous. Any voice or SMS record, session, correction or earlier
  evidence of activity in that month holds the comparison, even at zero units.
  The key must be absent from all usage invoice history for the organization,
  including voids and replacements. This read-only check returns a base-only
  illustration with `pending_invoice_review`. It neither reserves the key nor
  confirms an invoice. Independent base, charge, invoice and posting evidence
  remains necessary outside the ledger.
- For an initial monthly Launch plan, call `reviewInitialBase(batch, invoiceKey)`
  only after the ordinary review has recorded the exact paid activation
  and both current source snapshots. Activation must coincide with the
  start of the period. The comparison checks the initial fee separately
  from later calls, including those already over the allowance. An existing
  usage invoice observation or an ambiguous current revision holds the
  comparison. It cannot reserve a document or close a usage period. The
  [first invoice check](../../revenue-desk-release/README.md#first-invoice-check)
  separately verifies the observed dispatch and accounting evidence.

### Monthly agreement and manual pending review

The [Launch agreement](../../revenue-desk-release/lib/launch-agreement.js)
binds the location, deployment, qualifying business, entry path, activation,
accepted terms and separate setup decision in a shared synthetic ledger.
New rows retain the base, allowance, rate, revision and original period
alongside the setup decision and scoped references. A reused deployment
or conflicting billing owner cannot consume a setup allowance. Compare the stored
facts with the independent acceptance and subscription on renewal.
Keep the original database when reopening. Do not migrate or replace
unmatched decisions. Synthetic anniversary checks use a UTC convention.
The subscription, allowance and history must agree on each full period.
A schedule change cannot begin a new one. Missing, interrupted or changed
service needs separate review.

The monthly ledger keeps conflicting provider observations for review.
A later matching read cannot erase the disagreement. Only the original
agreement determines the accepted price. Keep the invoice comparison
on hold until the discrepancy has been reconciled independently.

1. Match the independent paid acceptance ID from service start through
   renewal. Keep it separate from qualification or Results Review, the
   setup or quote, the subscription and the activation. Compare the setup
   agreement independently, even for included work. A later setup needs
   an agreed fee or its own approved quote. No blanket later fee is assumed.
   Resolve ties and verify the complete order of qualifying decisions
   independently before relying on inclusion. A ledger without original
   decision times or accepted details can replay its old receipts but
   cannot grant new setups.
2. During the period, [warning previews](../../revenue-desk-release/lib/launch-usage-warnings.js)
   compare exact connected duration with reviewed thresholds. They suppress
   repeated and superseded levels. They have no address, text or sender.
3. Record the complete closed period with `reviewMonth`. The ledger keeps
   a price fingerprint for each eligible unposted snapshot. Do not recreate
   a missing earlier price by reversing the latest correction.
4. The [pending comparison](../../revenue-desk-release/lib/launch-pending-review.js)
   models a separate initial document, a pending base for the following
   period and usage for the prior closed period. This is one synthetic
   convention awaiting provider verification. Check every line and the
   complete approved setup on the initial document only. The read-only
   `reviewUnpostedMonth` requires the listed amount to match the observed
   revision. A correction can show a difference for human review only.
   An unexplained amount, prior submission, cancellation, unresolved
   fraction or ambiguous response stops comparison. Recheck the following
   period against any existing ownership, price and cancellation records
   without registering it or allocating any of its usage.
5. Retain the comparison revision with the independent evidence. Changing
   a document or line can change the comparison without changing usage.
   Reconcile the original attempt before any separately approved action.
   The exercise makes no claim about taxes, dispatch, collection or posting.
6. Keep one local ledger for the comparison group. After reviewing the
   documents, call `compare.recordDocuments(input, result.comparisonRevision)`
   separately on a writable connection. The comparison itself is read-only.
   The receipt binds opaque keys for the organization, location, agreement,
   invoice and periods in one transaction. It leaves amounts and provider
   records untouched. Require `documents_recorded` and compare again before
   advancing. An identical replay must report `duplicate`.

Initialize the local schema on a writable copy before opening it read-only.
Preserve the original ledger. A missing prior review or an invoice belonging
to another period or location holds the renewal. Check the original documents
and independent history before continuing. Never infer ownership from a
matching amount, delete a receipt to clear a conflict or retry a provider
action to repair a local comparison.

For a local exercise, run `node --test test/launch-agreement.test.js
test/launch-usage-warnings.test.js test/launch-pending-review.test.js` from
`revenue-desk-release` in one command. Compare a busy period with a quieter
renewal, then change one setup decision or one invoice line. Reopen the
ledger and reuse the earlier invoice for a different month's base. Each
mismatch must withhold the result. Keep the existing paid parser and receiver
unchanged and retain the ledger for reconciliation if a check fails.

Zoho documents [automatic initial invoicing for metered billing](https://www.zoho.com/us/billing/help/settings/preferences/metered-billing.html)
and [usage billing triggered by subscription changes](https://www.zoho.com/us/billing/help/sales/subscriptions/usage-billing.html).
Verify organization eligibility, receiver isolation, first-invoice delivery,
renewal, correction, cancellation and Books effects independently before any
separately authorized native exercise. Keep provider actions disabled.

## Verification and next integration gate

For a local smoke test from `functions/crm_billing_orchestrator`, run
`node --test test/paid-eligibility.test.js test/monthly-usage-ledger.test.js`
with Node 24. Check that demo and pilot records stay held, repeated snapshots
add zero usage after reopening and a first invoice for a different customer
leaves both histories unchanged. Confirm that the empty-month comparison
succeeds with SQLite writes disabled and holds after a late event. Confirm
that lost-response and void scenarios retain their holds. Every case leaves
payment and posting disabled.
To roll back, stop using the offline tools and preserve the private history.

Run the commercial-v2, usage-preview-v2 and existing usage-preview tests, then
the function's `npm run ci` and repository canonical verifier. All fixtures use
deliberately synthetic terms, scopes and identifiers. Never replace them with
private accepted terms, native customer data or live provider responses.

Future executable use must verify actual policy bodies and approval, effective
identity/ownership mappings, current native catalog/usage contracts, bounded
complete reads, accepted financial rules and separately authorized operations.
The current paid parser must not simply be changed to accept v2: the lifecycle
fingerprint, meter, allowance ledger, policy implementation and native readback
must first enforce every relevant term. Direct-paid onboarding also needs its
own eligibility evidence without inventing a completed free test.

Containment is to leave these functions offline. Source rollback removes the
new parser, previews, tests and documentation; no provider rollback is needed.
