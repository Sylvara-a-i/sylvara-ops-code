# CRM Report and Paid Conversion Orchestrator

**Status: active Development plus dependency-free dark Production; Production activation is not authorized.**

This package consumes the terminal free-test report summary and, later, performs one bounded paid operation after explicit acceptance. Billing is not used to start, run, stop, measure, or review the free test. CRM owns the relationship, report summary, human Results Review, and accepted commercial state; Billing owns the resulting customer, catalog, subscription, and subscription status. Zoho Books is deliberately absent.

Outbound CRM/Billing JSON reads keep the configured deadline active through headers,
bounded stream collection and decoding. Unfinished or oversized responses abort the
request and cancel the reader; cancellation is best effort and never establishes a
provider write outcome. An interrupted write requires authoritative reconciliation,
with no automatic write retry. Existing safe-read retries remain capped at two attempts.
This source contract does not qualify an installed transport or authorize paid execution.

## Noncharging Billing link reconciliation

An additional **unwired evidence collector** performs bounded list reads and
customer-detail hydration using injected GET-only readers. It always returns
`readStatus: incomplete`, including when an observed sweep ends. It cannot be
substituted for a qualified snapshot or an effective historical mapping. See
[the collector contract and qualification gates](tools/billing-read-collector.md).
The accompanying `lib/billing-read-adapter.js` supplies five narrow, fixed-US-origin
GET readers with explicit all-status filters and bounded body/cancellation handling.
It is also unwired; its configured organization is a destination, not evidence of
caller identity, Billing mode, snapshot consistency or historical ownership.

`lib/billing-link-reconciliation.js` is an unwired read-only foundation. Its pure
`reconcileBillingLink({ scope, attribution, snapshot })` returns `verified`,
`missing`, `conflict`, or `read_unavailable` with fixed, sanitized holds. `verified`
proves only the relationship within the supplied snapshot; it is not subscription
entitlement, commercial acceptance, current provider access, or charging authority.
Every result has null billable minutes/charge and `billingAuthority: false`.
`readBillingLink` accepts an injected read-only `readSnapshot` and redacts read
failures. It constructs no SDK, credential, write authority or lifecycle action.
The read wrapper has a maximum three-second monotonic deadline and no retries.
It passes `readSnapshot({ scope, attribution, signal })` a shared AbortSignal and
aborts it on timeout, failure or completion. Readers must propagate that signal
and separately bound their transport, bytes and pagination. Cancellation is
cooperative: synchronous work or a dependency that ignores the signal cannot be
interrupted, but results returned after the deadline cannot verify a link. The
deadline also covers snapshot reconciliation. This does not qualify the injected
reader's identity, permissions, consistency or provider access.

The normalized snapshot contract is intentionally not a guessed provider API:

- `scope`: `environment`, `clientId`, `deploymentId`, `configurationVersionId`,
  `configurationVersion`, `crmAccountId`, `crmDealId`, `billingOrganizationId`,
  `billingMode` (`test` or `live`). Both `snapshot.crm.scope` and
  `snapshot.billing.scope` must independently attest this exact binding.
- `snapshot.readStatus: 'complete'`; CRM `account.id`, `deal.id`,
  `deal.Account_Name.id`, and explicitly read `Billing_Customer_ID` /
  `Billing_Subscription_ID`. Null means proven missing; omitted fields are incomplete.
- Billing `customerPages` and `subscriptionPages`: ordered `{ page, hasMorePage,
  items }` pages, beginning at 1 with an explicit final false, at most 25 pages.
  Customer items contain `customerId` and authoritative `crmAccountId`; subscription
  items contain `subscriptionId`, `customerId`, `referenceId`. Exact reference
  filtering must yield one match. Independently read `customer` and `subscription`
  detail objects use the same normalized identity fields and must agree.
- `attribution.kind: 'current'` requires an explicit `subscriptionReference`.
  Historical attribution instead requires `startedAt`, `endedAt`, and `mapping`
  containing the exact scope, Billing IDs, subscription reference, private
  `evidenceReference`, and an explicit `[effectiveFrom, effectiveTo)` interval
  covering the whole call. Missing/invalid mapping yields `historical_link_unresolved`;
  current mutable CRM Billing fields never backfill history. Dates are canonical UTC.

A future scoped read adapter must establish these facts from authoritative reads,
including organization/mode attestation, exact pagination, independently verified
customer-to-CRM identity, and the existing deterministic subscription reference.
Do not populate attestations by copying requested IDs. The existing Billing client's
customer lookup verifies a deterministic synthetic TEST identity, not a generic
live CRM-account link; that implementation is a reference, not live mapping proof.
An empty TEST inventory correctly returns missing and must not be provisioned to
make this check pass. No real provider reads were used for these synthetic tests.

Do not call `ensureCustomer`, `ensurePaidSubscription`, lifecycle `reconcile` (which
can update CRM), or the commercial/catalog verifier from this path. There are no
new routes, actions, durable tables, customer communications, invoices, payments or
usage submissions. Existing pricing/catalog behavior is unchanged. Future Usage
Billing writes require a separately verified provider contract and explicit authority;
one-time add-ons do not establish a usage-submission contract. Revert these unwired
helpers/tests/docs to contain this source-only change.

### Verified GET contract and remaining producer gates

Official documentation reviewed **2026-11-03** establishes the following read
operations. It does not establish the installed identity, effective permissions,
organization mode, CRM synchronization model or actual response from any account.
This assessment adds no executable producer or provider access.

| Operation | Documented read contract | Permitted evidence |
| --- | --- | --- |
| `GET /billing/v1/subscriptions` | `ZohoSubscriptions.subscriptions.READ`; `filter_by=SubscriptionStatus.All`, explicit `page` / `per_page`; optional `reference_contains` is a contains search | Observed subscription identities and exact-reference candidates; never entitlement or historical ownership |
| `GET /billing/v1/subscriptions/{subscription_id}` | Same read scope; independently retrieve an existing subscription | Compare the selected subscription, reference and customer identity with the list observation |
| `GET /billing/v1/customers/{customer_id}` | `ZohoSubscriptions.customers.READ`; native `zcrm_account_id`, `zcrm_contact_id`, `is_linked_with_zohocrm` fields | Current customer-to-CRM evidence only; an account link and a contact link are different relationships |

Sources: [subscriptions](https://www.zoho.com/billing/api/v1/subscription/),
[customers](https://www.zoho.com/billing/api/v1/customers/).
The customer documentation describes the linkage flag as true for a linked
customer, but its example combines populated CRM identifiers with a false flag.
Do not turn that example into an exception: ambiguous, missing or contradictory
observations remain held until the actual read contract is qualified. No examples,
identifiers, credentials or customer payloads from those pages are copied here.

A collector must bind its API origin/data center and organization header to an
independently verified read identity and expected test/live mode. It must expose
only bounded GET operations, use read authorization only, minimize returned fields,
redact dependency errors, and construct no paid/provisioning configuration or write
provider. The existing mixed lifecycle clients are not that interface.

For a sweep, request explicit pages, validate each response and page context,
reject repeated pages/duplicate identities or reference conflicts, and stop at the
existing reconciliation ceiling of 25 pages. Missing final pagination evidence or
reaching the ceiling with more pages outstanding is incomplete. A final
`has_more_page: false` establishes only that the observed sweep ended. The
[pagination documentation](https://www.zoho.com/billing/api/v1/pagination/)
provides no atomic-snapshot guarantee; recording start/end times or doing two
matching sweeps does not create one. Keep concurrency/point-in-time completeness
unproven. A single customer detail read must not be repackaged as a complete
`customerPages` inventory or proof that no other customer has the same CRM reference.

The joined producer remains blocked on four explicit contracts:

1. A trusted, read-only execution boundary binding the caller, Catalyst project,
   environment and immutable tenant/deployment/configuration to the CRM and Billing
   identities. Neither copied request IDs nor token-shaped strings are attestation.
2. A complete, bounded canonical-row read with explicit truncation/pagination
   evidence. The current unpaginated `query` and capped `queryBounded` interfaces
   do not provide that general snapshot contract. Preserve raw `durationMs` and
   provider-wide completeness as unproven.
3. Qualified current CRM/Billing relationship responses and customer-reference
   inventory semantics. Preserve account/deal checks, independent detail readback,
   duplicate handling and the existing normalized snapshot validator.
4. Authoritative effective mapping evidence covering each whole historical call.
   Current native CRM identifiers, subscription dates or a completed sweep cannot
   supply it. [Events](https://www.zoho.com/billing/api/v1/events/) are accessible
   only for the preceding 180 days and omit actions before the current date for
   backdated subscriptions; recent subscription activities are not documented as
   an exhaustive mapping history. Missing history remains `historical_link_unresolved`.

Once those contracts exist, implement the trusted producer behind the existing
`readSnapshot` seam and exercise pagination changes, ownership conflicts, missing
history and transport failures with synthetic responses. Do not add a parallel
inventory result that pretends to satisfy the joined contract. No scopes/grants,
security changes, live reads, provisioning, financial amounts or billing rules are
authorized by this documentation; billable amounts remain null and authority false.

## Public Contract

The existing paid runtime remains on its exact monthly terms-v1 contract.
[Commercial terms v2 preparation](tools/commercial-terms-v2.md) adds an offline
candidate parser and extends the noncharging usage preview for annual base fees,
monthly voice/SMS allowances, separate rates and versioned policy/scope references.
It is not accepted by paid runtime configuration. Both v2 previews remain held,
with null billable minutes/charges and no billing authority. No working prices
or native customer evidence are published by these synthetic tests.

| Action | Required authoritative CRM state | Bounded outcome |
| --- | --- | --- |
| `sync_report_summary` | Exact revision-specific `CRMBillingOperations` row and matching Deal deployment/configuration; no conflicting reviewed or accepted state | Atomically claim once, write only verified terminal summary fields, and complete only after exact Deal readback; never write Stage or Results Review |
| `prepare_paid_subscription` | `ZZZ SYNTHETIC` Deal and Account; Revenue Desk free-test Deal; Initial Sale; Subscription Proposed; test Completed; results-review timestamp; acceptance Accepted with timestamp and version; exact current/approved deployment and configuration binding; exact approved monthly terms | Create or reconcile one TEST customer and one deterministic TEST subscription, then update only CRM integration fields after complete Billing readback |
| `reconcile` | Same synthetic accepted Deal, including Subscription Proposed or Closed Won | Read and reconcile the existing paid operation without creating another customer or subscription |

The request body contains only:

```json
{"schemaVersion":"crm-billing-lifecycle-v2","action":"prepare_paid_subscription","dealId":"100000000000001"}
```

For report synchronization the exact body is `{"schemaVersion":"crm-billing-lifecycle-v2","action":"sync_report_summary","dealId":"100000000000001","operationKey":"<64-hex-revision-key>"}`. The runtime worker sends only that binding; it never sends the report body or receives authority for paid actions. `ensure_customer`, `start_evaluation`, and `end_evaluation` are not public actions. Customer provisioning is private to accepted paid conversion. No Billing evaluation subscription is created for the free test.

The report caller uses the API Gateway `ZCFKEY` plus `SHARED_HEADER_NAME: REPORT_SUMMARY_HEADER_VALUE`. That secret is distinct from `SHARED_HEADER_VALUE`: report credentials cannot authorize paid actions, and the paid credential cannot authorize `sync_report_summary`. Pending and crashed `report_claim_*` pre-write rows use an `OPERATION_VERSION` fence. Exact `report_write_started_*` readback is required before the single conditional CRM PUT. Any possible write makes retries readback-only.

### Free-test report-only configuration

Keep `ENABLE_PAID_SUBSCRIPTION_PREPARATION=false`,
`ENABLE_TEST_DIRECT_CUSTOMER_PROVISIONING=false`, and
`ENABLE_DEVELOPMENT_COMPATIBILITY_PROBE=false` for the free test. The first two
flags must agree; reporting must never require enabling a financial capability.
With paid preparation disabled, the loader does not load `IDEMPOTENCY_PEPPER`,
the paid caller secret, Billing organization/API/Connections, provisioning mode, commercial/catalog
settings, paid stage mapping, or Analytics outbox table. Existing unused private
values need not be deleted or rotated to select this mode. Paid requests cannot
authenticate through the report credential, and no Billing client, Billing
Connection provider, or Analytics outbox is constructed for a report request,
even in a separately configured paid-capable installation.

The report still requires the independently bound CRM reader/writer, immutable
Development project proof, operation store, exact free-test CRM values, report
credential, and stable report partition key. Despite its name,
`ANALYTICS_PARTITION_HMAC_SECRET` also binds report identities; keep it unchanged
and consistent with the producer. It does not enable Analytics. Schema-v3 writes
add the exact `REPORT_MUTABLE_STAGE_VALUE` prerequisite described below.
These are source constraints, not evidence that the current tenant has been
reconfigured. Build/readback and report-only cutover remain separately approved.

`IDEMPOTENCY_PEPPER` derives only paid-operation, Billing-reference, and synthetic
customer identities. Report-only configuration omits the resulting
`idempotencyPepper` property; the report operation/guard identities still use the
unchanged `ANALYTICS_PARTITION_HMAC_SECRET`. An authorized removal of unused paid
secrets while paid mode stays disabled does not rotate or migrate retained paid
identities. Known exposure still requires protected remediation. Future paid
reactivation must satisfy the existing paid-key reconciliation/migration rules;
report-only acceptance does not close that broader rotation contract.

Schema-v3 summaries append a bounded source-version vector from the exact handled-call snapshot used in CRM summary arithmetic. All calls and notifications remain validated and available in the full report; unhandled attempts do not consume this vector's capacity. A differing Completed summary requires a strict component-wise advance, the same Account/Deal/deployment/configuration and unchanged terminal start/end/reason. The previous completed operation's full normalized CRM patch must still match. Missing fields are not treated as cleared: review, Plan, acceptance/version/start date, subscription state and Billing references must explicitly be null. `REPORT_MUTABLE_STAGE_VALUE` must be the independently verified stored API value of the pre-review Test Live stage; there is no guessed label default. Missing configuration contains v3 mutations. No Stage, review timestamp, paid field, route or clock is written. The vector is capped at 100 handled calls and the complete payload at 10000 UTF-8 bytes; excessive in-flight overshoot is contained, never truncated or called an accepted report. This storage ceiling does not change the 25-connected-call stop policy.

A schema-v3 manual rollback closeout may carry `testStatus=Rolled Back` only from the producer's verified completed control evidence. The consumer independently requires the same authoritative Account/Deal/deployment/configuration, existing CRM `Rolled Back` and `Closed Lost`, exact original start/end/reason and `Rollback_Completed_At`, and explicitly empty protected review/paid fields. It adds derived totals while preserving those facts; it cannot establish a rollback or turn one into `Completed`. Later revisions retain the same per-Deal guard and require strict source-version advance without changing the terminal status or clock. Older v1/v2 contracts remain Completed-only. These are source and synthetic-test constraints; installed field access and live manual closeout remain unverified.

All initial report writes, including retained v1/v2 operations, share a durable per-Deal `report_summary_write_guard` row in the existing operation table. It binds the authoritative Account/deployment permanently and retains confirmed/in-flight operation keys. Its CAS uses no time-based expiry: an ambiguous write stays reserved until exact CRM readback and durable operation completion agree. A new deployment or changed Account cannot create a second guard for that Deal. Schema-v3 old completed receipts remain unchanged when fresh CRM exactly matches a verified newer report. Different v1/v2 Completed reports are not auto-migrated; historical exact readback remains supported. Disable dispatch/contain the route before rollback; never delete guards, reset claims or run an older unguarded writer alongside this release. The Full Blueprint remains deferred; Results Review remains human-owned.

The temporary `validate_report_summary_contract` action exists only for immutable Development deployment evidence. It accepts exactly one of two built-in synthetic cases: legacy schema v1 with a non-null workflow-failure count, or schema v2 with unavailable workflow-failure evidence represented as null. It requires the report-only credential, the exact artifact-bound Development host/project, and `ENABLE_DEVELOPMENT_COMPATIBILITY_PROBE=true`; it parses and maps the built-in summary, returns only safe schema/mapping enums, and exits before Catalyst SDK, CRM, Billing, Connection, or Data Store initialization. Set the flag back to `false` immediately after both cases and verify the action rejects. It is unavailable in dark Production and is never an authorization path for report synchronization or paid actions.

## Source-only paid CRM compatibility preflight

`tools/validate-paid-crm-readback.js` exports the pure function
`validatePaidCrmReadback(evidence, expected)`. It compares independently collected
CRM metadata with the existing `Option 1 -> Launch`, `Option 2 -> Growth`,
`Pro -> Scale` and `future -> Scheduled`, `live -> Active` crosswalks.
Behavioral tests pin parity with the runtime without loading its clients or
configuration into this tool. Display labels never substitute for stored API
values. Additional valid options are permitted; duplicate API-value rows are
ambiguous even when identical.

This is a normalized evidence contract, **not a Zoho response adapter**. A trusted
caller must independently verify the CRM organization, effective layout and
executing principal and provide the following plain JSON objects. Do not pass
records, credentials, raw responses or customer data. Unknown keys are rejected;
private identifiers remain in memory and are never returned.

| Input | Required evidence |
| --- | --- |
| `expected` | `organizationId`, `layoutId`, `principalId`, `notBefore`, `evaluatedAt` |
| Every evidence section | `organizationId`, `moduleApiName: "Deals"`, `source: "independent_readback"`, `complete: true`, `capturedAt` |
| `evidence.fields` | `fields` rows: `apiName`, `dataType: "picklist"`; `Subscription_Status` also requires `apiUpdate: true`, `readOnly: false` |
| `evidence.picklists` | `fields` rows: `apiName`, `options` |
| `evidence.effectiveLayout` | `principalId`, exactly one `matches` row with `layoutId`, `active: true`, `fields`; each field has `apiName`, `options`; `Subscription_Status` requires `readOnly: false` |
| `evidence.permissions` | `principalId`, `layoutId`, `moduleRead: true`, `moduleUpdate: true`, `fields` rows with `apiName`, `read: true`; `Subscription_Status` also requires `update: true` |

Field arrays must contain one row for each of `Plan` and `Subscription_Status`.
Every option row contains `actualValue` and boolean `active`; optional
`displayValue` is descriptive only. Required values must be active in both the
independent API picklist readback and the effective layout. Completeness means
the collector proved the relevant inventory, pagination, effective layout
selection and permission scope; a successful general field response alone
does not establish those facts. The tool cannot authenticate a collector or
prove the truth of its assertions.

All timestamps use canonical UTC ISO strings with milliseconds, for example
`2026-01-01T00:00:00.000Z`. The caller supplies the authorized observation
interval `notBefore <= capturedAt <= evaluatedAt`; there is no default age,
clock read, catalog approval window or implied freshness policy. A missing
interval, malformed timestamp, stale/future section, wrong organization/module,
wrong layout/principal, partial evidence or ambiguous layout yields `unknown`
for the affected checks.

The result contains only a fixed schema/scope, `compatible`, `incompatible` or
`unknown`, and six checks with sanitized reason codes. Any proved mismatch makes
the overall result `incompatible`; otherwise any unknown check makes it
`unknown`. `futureStatus` and `liveStatus` remain separate: a complete readback
containing Active but lacking Scheduled fails the future mapping even when
the live mapping passes. Missing layout or permission evidence can never
produce overall compatibility.

Compatibility covers only the two named CRM fields and their access context.
It is not paid readiness, Billing catalog validation, write authorization,
runtime acceptance or deployment evidence. The tool has no CLI, network,
filesystem, environment, credentials, logs or writes and is not wired into any
runtime path. Report-only v0.5 remains independent of Billing and this preflight.
No provider setup is required to run it offline. Rollback is removal of these
source/test additions; no provider rollback exists because nothing is deployed.

Run the focused tests with Node 24.19.0 from the canonical function directory:

```powershell
node --test test/paid-crm-readback.test.js
npm run ci
```

Then run the repository verifier as documented in the root README. Tests use
synthetic metadata only; private independently collected evidence stays outside
Git and CI.

### Offline Local And Paired-ID Metadata Normalization

[`tools/normalize-paid-crm-metadata.js`](tools/normalize-paid-crm-metadata.js)
exports the pure `normalizePaidCrmMetadata(readbacks, expected)` helper for the
bounded cases where each field is explicitly local-only, or its raw option
readback contains one global ID and one local field ID for each actual API value.
The two fields may use different binding modes. It reconciles four independently
collected inventories before projecting the single local field option. It does not change
the validator's rejection of duplicate normalized option values, including
identical duplicates.

`expected` contains `organizationId`, `layoutId`, `notBefore`, `evaluatedAt`, and
exactly two `fields` binding rows with `apiName`, `fieldId`, `globalSetId` for
`Plan` and `Subscription_Status`. Each binding must include `globalSetId`: an
explicit `null` means independently verified local-only scope; a nonempty string
binds the exact global set. Missing, blank or malformed bindings are rejected,
never inferred as local-only. Field IDs and non-null global-set IDs must each be
unique. Every captured field binding must match the expected binding exactly.
Each of the following four readbacks has its own nonempty, distinct
`readbackId`, plus `organizationId`, `moduleApiName: "Deals"`,
`source: "independent_readback"`, `complete: true`, and canonical `capturedAt`
within the expected interval. A readback ID identifies a private capture, not
an option or an assertion of cryptographic authenticity. A collector must not
invent four capture IDs for copies of the same response.

| Readback | Payload beyond its envelope |
| --- | --- |
| `globalSets` | `sets`: exactly the non-null bound `{ globalSetId, options }` inventories; an explicit empty array when both fields are local-only |
| `fields` | `fields`: binding rows plus `dataType`, optional boolean `apiUpdate`/`readOnly`, and `options` |
| `rawOptions` | `fields`: binding rows plus the expected `layoutId` and raw local-only or paired `options` |
| `layout` | Expected `layoutId`, boolean `active`, `fields`: binding rows plus optional boolean `readOnly` and `options` |

Every option contains `id`, `actualValue`, boolean `active`, and optional
`displayValue`. These are allowlisted projections of already collected metadata,
not provider responses: the collector maps `actual_value`/`display_value` to
`actualValue`/`displayValue` and preserves every option row, ID and explicit
status. An omitted or unfamiliar status cannot be guessed as active. Exclude
all unrelated provider keys, records and credentials before calling the helper.
Labels never establish stored API values or ID namespace membership.

The global readback envelope remains required even when no global sets are bound;
local-only scope does not waive provenance, completeness or freshness checks.
An unbound extra global set is rejected. The collector maps a verified absence
of a global binding to explicit `null`; an omitted provider property or partial
response is not evidence of that absence.

The global and field inventories must each have unique IDs and actual values;
for a globally bound field their actual values and active states must agree exactly. No inventory ID may
belong to multiple rows or namespaces. Raw IDs must resolve to this exact
field's global or local inventory, once each, with matching actual value and
active state. For a local-only field, raw options must contain exactly the local
inventory IDs once each; global IDs cannot substitute or add a second copy.
Missing, repeated, unknown or cross-field IDs fail closed. The helper never
deduplicates by actual value or display label, repairs case or invents an option.
Configured layout options must resolve exclusively to local field IDs, once
each, with matching actual values and active states. This bounded normalizer
requires the whole local inventory in the configured layout; a restricted
layout subset is rejected as unsupported, never filled from the global set.

Success returns `status: "normalized"`, validator-compatible `fieldInventory`
containing only the `fields` and `picklists` sections, and a separate
`layoutInventory` describing configured metadata. Projected envelopes retain
the oldest contributing capture time. Failure returns `status: "rejected"`,
fixed reason codes and null inventories, without echoing input values. Successful
inventories contain private scope and metadata; keep them outside Git and logs.
Normalization does not imply compatibility: consistently missing Scheduled
stays absent and fails the validator's `futureStatus` check.

Pass `fieldInventory` to `validatePaidCrmReadback` with the validator's separately
established expected principal and scope. Add `effectiveLayout` and `permissions`
only from independent evidence for that executing principal. Configured layout
metadata is never promoted to effective-layout or permission evidence. Without
those readbacks the corresponding checks remain `unknown`; without a known
expected principal the existing validator keeps all checks `unknown`.

The helper has no CLI, IO, provider calls, runtime wiring or live configuration
effect. Report-only v0.5 remains independent. Run both focused suites with
`node --test test/paid-crm-readback.test.js test/paid-crm-metadata.test.js`, then
`npm run ci` and the repository verifier. All fixtures are synthetic. Rollback
is removal of the helper, its tests, syntax-check entry and this documentation.

## Approved Commercial Contract

Exact paid amounts are not duplicated in this component. Catalyst Development must provide
`PAID_COMMERCIAL_TERMS_JSON` as a private secret containing exactly one currency, a one-month
interval, one content-addressed acceptance version, one common usage rate in minor units, and
recurring/setup minor units for exactly `Launch::Monthly`, `Growth::Monthly`, and
`Scale::Monthly`. The acceptance version is exactly `terms-v1:<64 lowercase hex>`: its SHA-256
digest is derived from a deterministic fixed-order serialization of the currency, interval,
interval unit, common usage rate, and every recurring/setup pair. Reordering JSON properties does
not change it; changing any commercial term requires a new digest. A reused or caller-chosen label
is rejected. The Deal's `Subscription_Acceptance_Version` must exactly match that derived private
contract version, which binds the accepted terms to the private common usage rate without
depending on a nonexistent CRM rate field. When
`ENABLE_PAID_SUBSCRIPTION_PREPARATION=true`, unknown, missing, extra, fractional, zero, or
malformed values fail configuration before any CRM, Data Store, or Billing operation. When the
gate is `false`, the paid catalog, paid acceptance value, and Closed Won mapping may be absent;
both paid preparation and reconciliation reject before any dependency read while report-summary
synchronization remains available.
The runtime separately maps those three keys to private Billing plan codes plus one private
monthly recurring add-on code, exact unit, and product ID. The add-on must use unit pricing with
usage tracking enabled; annual plans and Enterprise are outside this runtime.

CRM currently returns the Plan picklist's API values rather than its display labels. The paid
boundary maps only `Option 1` to Launch, `Option 2` to Growth, and `Pro` to Scale. Display labels,
including `Launch`, `Growth`, and `Scale`, and every other value fail closed before Billing access.

## Ordering And Readback

The handler:

1. Re-reads the Deal and Account, requires both authoritative names to remain inside the `ZZZ SYNTHETIC` boundary, and validates pipeline, offer, type, stage, completed test, results review, exact configured acceptance version, monthly plan, `Monthly_Recurring_Revenue`, `Setup_Fee`, and start date. The connected-minute rate comes only from the version-bound private contract and is independently verified against the Billing add-on.
2. Claims a durable Deal/action operation whose fingerprint binds the Account, approved deployment/configuration version, Billing organization, acceptance evidence, selected plan code, add-on code/unit/product, recurring/setup/usage minor units, currency, interval, and start date.
3. Creates or verifies the TEST customer without updating CRM.
4. Re-reads CRM and revalidates every accepted input.
5. Reads the Billing TEST organization, plan, and metered add-on before subscription creation. The plan and add-on must share the configured product ID and exact `USD` currency. The add-on must read back as monthly `type=recurring`, `pricing_scheme=unit`, `is_usage_supported=true`, with unit exactly `minute`.
6. Creates or reconciles one deterministic subscription with `auto_collect=false`, no payment method, the selected plan, and the common usage add-on. Authoritative subscription readback must explicitly report quantity `1` (number or canonical string) for both the management plan and usage add-on. Missing, increased, or coercible quantities remain `reconciliation_required`; matching unit prices do not prove the accepted charge. This source-only guard does not establish the live provider response shape or grant usage, free-test, or portal entitlement.
7. Reads the full subscription and the catalog again. The customer, reference, product association, plan, recurring price, setup fee, exact `USD` currency, monthly interval, add-on identity/`minute` unit/product, metered rate, original start date, collection mode, payment boundary, and provider `future` or `live` status must all match. The immutable CRM mapping is `future` to `Scheduled` and `live` to `Active`; Closed Won reconciliation additionally requires raw provider status `live` and CRM status `Active`. A returned `current_term_starts_at` may advance on renewal but can never precede or substitute for the separately verified original start.
8. Makes one CRM integration update with the verified customer ID, subscription ID, mapped subscription status, `Paid Verified`, sync timestamp, and cleared safe error. Readback must contain `Billing_Automation_Error` as its own property with the exact value `null`; an omitted field is unresolved, not proof that CRM cleared it.
9. Marks the operation complete only after CRM readback succeeds.
10. Only after that completion readback, deterministically inserts or confirms one sanitized `conversion_status` v2 fact in `AnalyticsSyncOutbox`. The fact preserves `ENGAGEMENT_TYPE=free_test` as the originating evidence partition and records `TARGET_ENGAGEMENT_TYPE=paid_service` separately, so paid acceptance remains visible in free-test operations reporting. Its only unique identity is `OUTBOX_KEY`, derived as SHA-256 over the NUL-delimited `analytics-provider-version-v1` domain, record type, environment, client key, deployment key, record key, and `SOURCE_MODIFIED_AT` after `Date.toISOString()` normalization. Exact replay converges; the same key with a different immutable payload fails closed for reconciliation.

Missing or unfamiliar plan, add-on, or subscription evidence fails closed. Development paid preparation remains disabled. The required provider feature is **Usage Billing** with usage tracking on the recurring add-on; the legacy invoice-level Metered Billing preference is not equivalent and cannot satisfy the catalog gate. Before the add-on phase, private authenticated-settings evidence must prove the exact TEST organization, the `usage_billing` feature enabled, the usage-tracking add-on control available, current entitlement, canonical capture time, and a SHA-256 fingerprint of the private evidence. Product and plan creation do not use that settings attestation. Every catalog phase separately requires fresh private evidence that exact typed write, complete normalized readback, and mark-inactive rollback contracts are advertised and effective for the TEST tenant. Packet-supplied or environment-supplied hashes are not trust evidence: the registry digest must equal the immutable authority recorded in committed [`config/billing-catalog-capability-authority.json`](config/billing-catalog-capability-authority.json). That authority is currently non-executable because the installed **Sylvara Billing Changes** surface exposes no product, plan, or add-on creation, no Usage Billing settings operation, and no mark-inactive rollback operation. Therefore an absent registry and a caller-substituted registry both fail closed, no catalog mutation packet is executable, and the runtime gate must stay false. Source tests use an explicitly synthetic structural-validation path whose result is never live authority; those fixtures do not replace provider or tenant evidence.

## Security And Idempotency

- Production activation is code-blocked by the `production`/`dark` matrix. Dark mode returns unavailable before route parsing, SDK initialization, stores, Connections, CRM, Billing, or secrets.
- The exact API Gateway route requires `ZCFKEY`. The function also requires an action-scoped private route header: `REPORT_SUMMARY_HEADER_VALUE` for report sync and `SHARED_HEADER_VALUE` for paid/reconcile.
- CRM and Billing use separate read/write Connections and a fixed Billing organization.
- The TEST-only direct customer adapter attests `mode=test`, requires Billing as the sole joined app, uses a deterministic reserved `example.com` identity, disables portal and ACH, and stores no CRM Account data in Billing.
- `OPERATION_KEY` is mandatory and unique. A changed accepted term produces a fingerprint conflict, not another subscription.
- Component v2 uses a stable operation key and Billing `reference_id` derived only from the explicit `sylvara.crm-billing.idempotency.v1` domain, Development environment, Deal, and paid action. Acceptance version, plan/frequency, prices, start date, meter, Account, and Billing organization are bound to the immutable fingerprint. This stable-reference plus conflicting-fingerprint rule supersedes any design that puts mutable acceptance or commercial fields directly in the subscription reference: a changed acceptance cannot generate a second Billing lookup key.
- Stored `SOURCE_REVISION` remains immutable audit evidence but is not an equality gate during reconciliation; a later reviewed deployment can reconcile an older operation with the same exact identity and Development environment.
- `ANALYTICS_PARTITION_HMAC_SECRET` is a dedicated cross-producer partition key and must match the call runtime's private value while remaining distinct from `IDEMPOTENCY_PEPPER`. The outbox fact contains only opaque hashes, safe status enums, approved configuration identity, environment, revision, and timestamps—never raw CRM/Billing IDs, names, commercial amounts, PII, or secrets.
- [Subscription lookup](https://www.zoho.com/billing/api/v1/subscription/) combines `reference_contains` with `filter_by=SubscriptionStatus.All`. Require native code zero, the requested numeric page and size, a boolean continuation marker and distinct subscription IDs across all pages. Require one string customer ID before any paid subscription operation. Every result must carry a customer ID and contain the requested reference without surrounding whitespace. Conflicting top-level and nested owners stop reconciliation. Only the exact `reference_id` for the expected customer can match. A valid terminal search with no exact match is distinct from an unreadable search. This check establishes neither metered renewal nor delivery settings.
- For an offline check, run `node --test test/billing-client.test.js test/billing-read-collector.test.js` from the function directory. Confirm an incomplete page stops before the synthetic POST and an uncertain creation followed by a failed detail read stays held after one attempt. For any native discrepancy, disable the paid route and mutation switch, preserve the claim and reconcile the original reference and Billing history independently. Never create again or clear the hold to repair a lookup.
- Any unresolved state after a possible customer, subscription, or CRM side effect is marked `reconciliation_required`, never ordinary failed. Exact `processing` rows are also eligible for non-creating reconciliation after an uncertain completion mark. With the paid gate enabled, `reconcile` performs authoritative Billing readback, can complete an unresolved TEST-customer claim after exact readback, and may repair only non-conflicting CRM integration fields.
- Read-only CRM and Billing requests retry at most once for a transient connection, network, timeout, rate-limit, or provider response; writes never auto-retry. Fallible customer and organization reads occur before the private customer mutation claim, so exhausted pre-write reads leave no durable wedge and a later request can retry safely.
- `prepare_paid_subscription` never resumes a `processing` or `reconciliation_required` row. This intentionally avoids a second mutation owner when the original invocation or claim-insert response is uncertain. Only `reconcile` may inspect those rows, and it never creates a customer or subscription. If either authoritative resource is absent, reconciliation fails closed and leaves the operation untouched for operator containment.
- CRM Stage, acceptance, plan, price, and free-test state are never mutated here.
- Logs contain only request ID, source revision, coarse action, outcome, stage, and elapsed time.

`IDEMPOTENCY_PEPPER` is durable key-derivation material, not a route or transport credential. Rotating it changes operation keys, Billing references, and direct TEST-customer identity. Keep the route and paid-mutation gate disabled until every nonterminal operation is reconciled, every synthetic Billing side effect is independently cleaned up, and each retained operation scope is either migrated with exact key/fingerprint/reference readback or permanently retired with its synthetic CRM records. Because the currently exposed value must be revoked, it may not remain configured as a final previous-key overlap. If those gates cannot be proven, keep the route dark and stop; do not rotate blindly or create a second namespace.

## Development Setup

1. Use the existing Catalyst Development project, dedicated `CRMBillingOperations` table, and shared additive-v2 `AnalyticsSyncOutbox` contract. Keep Production untouched.
2. Point only to the isolated Zoho Billing TEST organization. For TEST customer creation use `CUSTOMER_PROVISIONING_MODE=test_direct_customer` with its explicit gate enabled. Do not attempt catalog creation until exact typed request, response, normalized readback, and mark-inactive connector contracts are available and proven for that tenant, and their one reviewed registry digest is committed in the capability-authority record. The current authority is non-executable because the installed Sylvara Billing Changes connector lacks those mutation and rollback tools. The usage add-on additionally requires a separately approved TEST-only settings action and fresh independent UI readback proving Usage Billing—not the legacy Metered Billing preference—is enabled and entitled; the installed connector also lacks a Usage Billing settings tool.
3. Configure every report-sync-required variable through private Catalyst configuration. Keep `ENABLE_PAID_SUBSCRIPTION_PREPARATION=false` until the paid catalog and commercial contract are separately approved; in this mode neither paid preparation nor reconciliation can read CRM, Data Store, or Billing.
4. Before enabling the paid gate, derive and configure the strict private `PAID_COMMERCIAL_TERMS_JSON` with its exact content-addressed acceptance version, `USD` currency, exactly three monthly plan-code mappings, the common usage add-on code, add-on unit exactly `minute`, exact associated product ID, immutable CRM status map `future` to `Scheduled` and `live` to `Active`, paid acceptance value, and Closed Won mapping. The enabled configuration rejects a missing, malformed, stale, reused, or mismatched version. Never copy populated commercial configuration into Git, logs, or test output.
5. Stamp the artifact source revision and Development ZAID binding during immutable packaging.
6. Before enabling paid preparation, independently read the TEST product, all three plans, common usage add-on, route, Connections, and function artifact. Readback must prove every field required by the schema-v4 phase contract. A response that omits currency, interval, usage-tracking, organization, concrete asset ID, product binding, defaults, or status is not normalized by assumption and leaves the runtime blocked. Only after complete proof may one ZZZ SYNTHETIC Growth conversion, duplicate replay, negative acceptance cases, and reconciliation be separately approved.
7. Keep the populated schema-v4 catalog packet outside the public repository. Bind `testOrganization.subscriptionsOnly=true` to the isolated Billing TEST mutation target. Bind `liveOrganization.subscriptionsOnly=false` to the existing Books-integrated live Billing organization only as the independently read, no-write `Revenue Desk` product reference; the approval target must remain the distinct TEST organization. Every phase carries one fresh `mutationPrestate` with complete product pagination; plans and add-on phases additionally require complete plan pagination, while the add-on phase also requires complete add-on pagination. Product creation requires zero exact product-name matches. Each plans packet contains all three tiers in canonical order: a missing tier has zero code/name matches, while every present tier has one concrete unique plan ID and a full normalized active readback exactly matching the approved organization, product, code, defaults, and commercial terms. The target tier must be missing. Add-on creation requires all three concrete exact plans plus zero exact add-on code/name matches. Product binds an omitted description, empty notification-email list, and omitted redirect. Plans bind infinite-until-cancelled billing, delayed setup-fee charging, omitted unit/tax/account IDs, and the exact three commercial definitions. The usage add-on binds Usage Billing tracking, the exact three plan-code associations, recurring unit pricing, `minute`, and omitted tax/account IDs. A prior ambiguous operation is never retried: a fresh packet with a new `operationAuthorizationId` may proceed only after its prestate binds the prior packet digest and fresh authoritative evidence resolving the target absent. A resolution proving the exact target exists validates as a no-create outcome and the mutation validator rejects the write. Each packet requires its own fresh capability attestation. Its request and response digests must match the separately supplied registry and the registry digest committed in the non-overridable capability-authority record; the current record is intentionally non-executable. Only `usage_addon` may contain a `usageBillingAttestation`; it must bind the exact TEST organization, `feature: usage_billing`, enabled state, entitlement, availability of the usage-tracking control, authenticated-settings source, canonical capture time, and private evidence fingerprint. All prestate and attestations must be no older than 15 minutes at validation and cannot postdate approval:

   ```text
   node tools/validate-private-catalog-packet.js <absolute-private-catalog-path> <absolute-private-approval-path>
   ```

   Both files must stay outside every checkout registered to the public Git repository; resolving outside the current worktree but into another attached checkout is rejected. They must resolve to two distinct, nonempty regular files no larger than 1 MiB, each with exactly one physical link. Packet and approval files, the private capability-contract registry, and the committed capability authority all reject duplicate object keys—including nested or escaped-equivalent keys—before ordinary JSON parsing can apply last-key-wins semantics. The CLI additionally rejects a packet unless its approved source revision equals current Git `HEAD`, the complete CRM/Billing package is clean including untracked files, and no tracked package file is hidden by `assume-unchanged` or `skip-worktree`. The separately approved schema-v4 envelope binds the complete packet, exact TEST organization, phase-specific operation, commercial terms, source revision, readback evidence, committed capability-registry digest, capability attestation, stable operation-authorization digest, and—only for the add-on phase—the Usage Billing attestation digest. `singleUse` remains declarative: the validator does not maintain a ledger. Approval timestamps may change on a reissued approval, but the returned `consumptionSha256` binds the packet's private UUID-v4 `operationAuthorizationId` and the exact complete packet while excluding the approval. Before any external write, an authorized executor must atomically claim the returned operation-authorization ID as its UNIQUE authority key, store that one consumption digest and target, reject an existing key or digest conflict, and retain the record after success, partial success, timeout, or ambiguity. No separate untracked packet digest is part of the consumption contract. Until that executor is implemented and proven, validation is not mutation authorization. `product` authorizes only `create_test_product`; each `plans` packet authorizes only one `create_test_plan`; `usage_addon` authorizes only `create_test_usage_addon`. None authorizes settings, subscription creation, the live organization, Production, deletion, or a retry. Rollback remains a separately approved exact mark-inactive action. The production validator rejects the currently non-executable committed capability authority even if a caller supplies a self-consistent replacement registry. The exported synthetic structural-test helper is test evidence only and explicitly identifies its result as synthetic; it must never be connected to an executor.

## Reproducible Development Artifact

From the function directory, `npm run artifact:build` is the default build-and-verify path. It requires `APPROVED_SOURCE_REVISION`, `CATALYST_DEVELOPMENT_ZAID`, and `DEVELOPMENT_RUNTIME_PROOF` in the process environment. The builder accepts only a clean checkout whose `HEAD` exactly equals the approved SHA, exports that commit into a private temporary directory, rejects unsupported Git entries and dependency sources, installs the lockfile with lifecycle scripts disabled, validates symlinks remain inside the artifact, and stamps the source SHA plus Development ZAID HMAC only in the exported copy. It returns the isolated artifact and manifest paths without printing the private inputs or digest; the checkout remains unstamped. Build-only success intentionally retains that exact temporary artifact for inspection. After inspection, remove only the returned `artifactRoot` after verifying that it is beneath the operating-system temporary directory and its basename starts with `sylvara-crm-billing-artifact-`; failed builds clean their own temporary root.

The default command cannot deploy. `npm run artifact:deploy-development` additionally requires the private Catalyst Development project, organization, and token variables plus `CONFIRM_CATALYST_DEVELOPMENT_DEPLOY=crm_billing_orchestrator`. Its CLI invocation is fixed to `functions:crm_billing_orchestrator`, US Development, and `--ignore-scripts`. The token is supplied only through the Catalyst CLI's supported `CATALYST_TOKEN` child environment, never through command-line arguments or emitted output. A nonzero or interrupted CLI result is ambiguous: independently read back the exact Development function before any retry. This command is not a Production deployment path.

The function never collects payment and never advances the Deal to Closed Won. The Blueprint may do so only after verified paid fields are present.

## Containment

Set `ENABLE_PAID_SUBSCRIPTION_PREPARATION=false` to stop both new paid mutations and runtime reconciliation while preserving report-summary synchronization. Disable the API Gateway route for complete containment, then revoke the Billing write Connection if needed. Preserve operation rows and reconcile CRM and Billing only after the paid catalog is approved, fully configured, independently read back, and the gate is deliberately re-enabled; do not delete evidence or retry unresolved rows blindly.

An insert timeout can leave an exact operation row in `processing` even though the caller did not receive the claim result. There is deliberately no public reset or reclaim action. For an operator-contained Development reset:

1. Disable the route and paid-mutation switch, confirm no invocation is still running, and preserve the exact row, key, fingerprint, status, timestamps, source revision, and Development environment in private evidence.
2. Read CRM integration fields, the deterministic TEST customer marker, the complete paginated subscription lookup for the exact stable reference, and the relevant Billing audit/history. Record the read time and evidence source privately.
3. If an exact customer and subscription exist, use only `reconcile`; never reset the claim. If either exists ambiguously or conflicts, keep the row contained for manual investigation.
4. Only when authoritative readback proves that neither customer nor subscription mutation occurred may an authorized operator remove the one exact Development operation row through the Data Store control plane, preserving the exported prestate and approval. Re-enable the route only after independent readback proves the row is absent and the kill switch/configuration are correct.

This reset is a controlled Development recovery procedure, not runtime behavior. It must never be inferred from a dependency error alone, and it is not authorized for Production.

## Local Validation

From `functions/crm_billing_orchestrator` with Node.js 24:

```powershell
npm ci --ignore-scripts --no-audit --no-fund
npm run ci
```

Passing tests prove local policy behavior only. They do not prove the live CRM fields, Billing TEST Usage Billing entitlement or setting, typed catalog write/rollback connector capability, complete provider response shapes, catalog or recurring usage-tracked add-on state, Catalyst Connections, Data Store, API Gateway, Blueprint, or deployed artifact.
