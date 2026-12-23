# Call Reporting Metric Contract

## Status

- Repository status: **Proposed**
- Live Catalyst datasets: **Unknown**
- Internal diagnostic: **Scoped Catalyst query with reviewed CSV**
- Assisted Results Review: **Independent source and Analytics reconciliation, exact private reports and authorized recipient evidence required**
- Live model, schedules and access controls: **Require independent verification**
- Customer-facing use: **Not authorized by this document**

Use the [current release criteria](../../product/free-revenue-leak-test-release-contract.md#first-release-acceptance)
and [Zoho Analytics standard](analytics.md) for reporting. The internal CSV
in [ADR 0006](../../adr/0006-shared-seven-day-monitor-with-client-number-isolation.md)
is retained for historical comparison. It cannot establish a Results Review.

A report is evidence about a bounded workflow. It is not transactional truth and it does not prove a booking, completed job, invoice, payment, or recovered revenue unless the metric is reconciled to the authoritative system that owns that outcome.

## Required Metric Metadata

Every published metric must document:

- metric name and version;
- business question;
- authoritative source system and source object;
- analytical grain;
- stable source key;
- numerator, denominator, formula, and units;
- included and excluded records;
- time field, time zone, and reporting-period boundary;
- null, duplicate, late-arriving, corrected, and deleted-record behavior;
- estimated versus verified status;
- sensitivity and permitted audience;
- refresh method, watermark, and acceptable staleness;
- reconciliation owner and source report;
- correction procedure; and
- conditions that suppress external publication.

Do not implement a metric that lacks a stable source key or reproducible definition.

## Canonical Dimensions

The table below preserves the original three-mode projection. For a
[new schedule](../../product/free-revenue-leak-test-release-contract.md#assisted-test-schedules),
require a separate revision that binds the approved window and priority to
the actual call. Distinguish first answer, verified busy, verified no answer
and unknown. A schedule name alone cannot prove a miss. Require a matching
reader, baseline and report before releasing any new projection. Preserve
historical values and original report permissions.

Every call fact must use these dimensions where applicable:

| Dimension | Contract |
|---|---|
| `Client ID` | Immutable internal client partition; mandatory on every client-reporting fact |
| `Deployment ID` | Immutable free-test deployment partition; mandatory with Client ID on every free-test fact |
| `Configuration Version` | Immutable approved deployment snapshot effective for the call |
| `Call Key` | Opaque stable keyed-HMAC lookup key derived from the provider call identifier; the raw provider identifier is excluded |
| `Agent ID` | Provider agent that handled the call; descriptive only for the shared free-test agent and never a tenant key |
| `Agent Version` | Reviewed shared Retell flow version effective for the call; distinct from Configuration Version |
| `Environment` | Development or Production; never combined without an explicit filter |
| `Coverage Mode` | One canonical deployment value: `AfterHoursOnly`, `NoAnswerOverflowOnly`, or `AfterHoursAndOverflow` |
| `Coverage Trigger` | Per-call `AfterHours` or `NoAnswerOverflow` where known; never substituted for Coverage Mode |
| `Started At` | Source timestamp normalized to UTC |
| `Ended At` | Source timestamp normalized to UTC |
| `Local Reporting Date` | Date derived with the approved client reporting time zone |
| `Outcome Version` | Version of the classification and metric taxonomy |
| `Data Watermark` | Latest canonical Catalyst update included in the query/export |
| `Reconciliation Status` | Pending, verified, corrected, rejected, or unresolved |
| `Notification State` | Durable Catalyst email record; Development defaults to `DryRunRecorded`, while the single controlled send may use `Pending`, `Sending`, `Sent`, `RetryRequired`, `Ambiguous`, or `TerminalFailure` |

Display labels and company names are not join keys.

For free-test facts, match on the opaque `Call Key` and require immutable `Client ID` and `Deployment ID` partitions on the same row. Any ownership conflict fails closed. The shared Agent ID is never sufficient ownership evidence.

## Free-Test Outcome Taxonomy

Each processed free-test call receives exactly one high-level outcome:

| Canonical value | Report label |
| --- | --- |
| `potential_job` | Potential Job |
| `existing_customer` | Existing Customer |
| `urgent_potential_job` | Urgent Potential Job |
| `spam` | Spam |
| `unsupported_service` | Unsupported Service |
| `out_of_area` | Out Of Area |
| `other_general_inquiry` | Other / General Inquiry |
| `sensitive_data_ended` | Sensitive Data Ended |
| `configuration_failure` | Configuration Failure |
| `caller_abandoned` | Caller Abandoned |
| `unresolved` | Unresolved |

Do not create overlapping high-level outcomes or count one call in two outcome totals. Urgency may remain a separate detail, but an urgent new opportunity uses `urgent_potential_job`, not both potential-job categories. A configuration failure is operational evidence and never a client opportunity.

## Canonical Metrics

### Eligible Calls

**Question:** How many calls were inside the approved coverage and workflow boundary?

- Grain: one client and call.
- Primary source: normalized Catalyst call record plus approved client configuration.
- Include: calls whose environment, agent binding, coverage window, direction, and workflow intent satisfy the approved contract.
- Exclude: synthetic tests from Production reports, duplicate events, spam when the report definition excludes it, and calls outside the approved route.
- Verification: operationally derived; not customer-system revenue truth.

### Total Calls Handled And Limit Progress

- `Total Calls Handled` counts distinct finalized opaque Call Keys within the immutable Client ID and Deployment ID partitions.
- Keep the historical finalized count separate from current admission. An approved test stops admitting new calls at the earlier of the elapsed limit or the 25th distinct accepted connection. Count repeats and connected spam. Exclude retries and staff pickups before connection.
- Allow already admitted calls to settle. Show any overshoot. A closed admission gate cannot prove that the original route has been restored.
- Operational evidence shows handled count, limit (25), remaining count before the threshold, and `in_flight_overshoot = max(handled_count - 25, 0)` after it.
- Report overshoot honestly and explain that it represents calls already admitted before the threshold became visible. Do not claim an exact concurrency cap.
- Replay changes none of these values.

### Calls Completed Or Correctly Escalated

**Question:** How many eligible calls reached one approved terminal disposition?

- Grain: one eligible call.
- Numerator: eligible calls with one valid terminal disposition and no unresolved integration state.
- Denominator: eligible calls.
- Approved terminal classes may include qualified callback request, verified booking, human route requested, ineligible, or bounded fallback according to the workflow version.
- Do not count an attempted transfer as a completed human handoff.

### Qualified Opportunities

**Question:** How many eligible calls met the approved qualification rules for a new service opportunity?

- Grain: one call.
- Source: Catalyst outcome classification.
- Required fields: approved service intent, service-area eligibility, property-type eligibility, and minimum callback or booking facts.
- Exclude: existing-customer service requests unless a separately versioned metric includes them.
- Status: estimated operational opportunity until reconciled to a customer-system outcome.

### Callback Or Booking Requests

**Question:** How many calls produced a valid request for an approved callback or booking action?

- Grain: one call.
- Source: Catalyst disposition or customer-system request record.
- Separate:
  - request captured;
  - downstream write attempted;
  - downstream write verified; and
  - customer accepted or scheduled.
- Never combine those states into one "booked" metric.

### Verified Appointments

**Question:** How many calls are matched to an appointment in the authoritative customer scheduling or field-service system?

- Grain: one client, call, and authoritative appointment.
- Source: customer system.
- Required: stable customer-system record identifier, successful readback, and reconciliation timestamp.
- Deduplicate reschedules and replacements according to the customer-system contract.
- A Retell analysis field or CRM note cannot independently verify this metric.

### Transfer Attempted

- Grain: one transfer attempt.
- Source: Retell transfer event normalized in Catalyst.
- Trigger: `transfer_started`.
- Multiple attempts on one call remain separate attempts.

### Transfer Bridged

- Grain: one transfer attempt.
- Source: Retell transfer event normalized in Catalyst.
- Trigger: `transfer_bridged`.
- Do not infer bridge success from `call_ended`, prompt text, or a transfer request.

### Transfer Cancelled Or Failed

- Grain: one transfer attempt.
- Source: `transfer_cancelled`, provider error state, or approved timeout classification.
- Report provider cancellation separately from downstream unavailability when the contract supports that distinction.

### Human Escalation Share

**Question:** What share of eligible calls required a human route or manual review?

- Numerator: eligible calls with an approved human-escalation or manual-review disposition.
- Denominator: eligible calls.
- Separate a requested route from a bridged route.
- Review repeated reason codes; a high share can indicate weak workflow fit or hidden support labor.

### Unresolved Calls

- Grain: one eligible call.
- Source: Catalyst.
- Include: missing required facts, conflicting duplicate, ambiguous downstream write, unknown agent-client binding, uncertain outcome, stale configuration, or failed reconciliation.
- Unresolved calls are never silently reassigned to a successful class to improve a rate.

### Technical Failures

- Grain: one call or one integration operation, depending on the report.
- Source: Catalyst operational state and verified provider/customer-system errors.
- Examples: signature rejection, schema rejection, provider timeout, duplicate conflict, failed canonical write, tenant-filter rejection, or CSV reconciliation mismatch.
- Separate caller/business outcomes from platform failures.

### Estimated Opportunity Value

**Question:** What modeled commercial value is associated with qualified opportunities?

- Source: an approved customer-provided or contract-approved value model.
- Grain: one qualified opportunity.
- Required: method version, assumptions, currency, effective date, and confidence label.
- Never label this metric as revenue, collected revenue, or recovered revenue.
- Do not add value to spam, excluded, duplicate, unresolved, or unqualified calls.

Every value field must carry exactly one evidence status:

| Canonical value | Meaning |
| --- | --- |
| `confirmed_revenue` | Revenue reconciled to the authoritative financial/customer outcome |
| `booked_revenue` | Booked value reconciled to the authoritative scheduling/customer outcome |
| `customer_supplied_estimate` | Customer-supplied estimated job value, not verified revenue |
| `internal_estimate_with_method` | Internally estimated opportunity value with an approved method/version |
| `unknown` | No defensible value evidence |

Confirmed/booked labels require authoritative reconciliation. Internal estimates require a documented method version; never multiply calls by an arbitrary amount.

### Verified Booked Value

- Source: authoritative customer scheduling or field-service system.
- Required: reconciled appointment or accepted job request plus an approved value basis.
- Keep separate from completed, invoiced, and paid value.

### Verified Completed Value

- Source: authoritative completed-job or work-order status.
- Required: stable record, completion state, completion time, and value basis.
- A scheduled appointment does not qualify.

### Verified Invoiced Value

- Source: the customer's approved invoicing or accounting system.
- Required: invoice record, amount, currency, and attribution contract.
- Do not infer from quoted work.

### Verified Paid Value

- Source: the customer's approved payment or accounting system.
- Required: payment record, amount, currency, attribution contract, and reconciliation date.
- This is the strongest commercial outcome in the reporting chain but still requires a documented call-attribution method.

## Outcome Ladder

Reports must preserve the outcome ladder rather than collapse it:

```text
Call handled
    -> qualified opportunity
        -> callback or booking requested
            -> appointment verified
                -> job completed
                    -> invoice issued
                        -> payment verified
```

Each step has its own source, timestamp, and verification state. A later step may be absent without invalidating earlier operational evidence.

## Free-Test Or Evaluation Report

Use the scoped Catalyst export for internal diagnosis. Review these measures for one company at a time.

- total calls handled;
- potential jobs and urgent potential jobs;
- existing customers;
- spam, unsupported, out-of-area, other/general, and unresolved calls;
- Catalyst Mail state, including default `DryRunRecorded`, the one controlled delivery result, and any missing, retrying, ambiguous, or terminal-failure record;
- calls by date/time and after-hours versus no-answer/overflow where known;
- handled-call limit, any in-flight overshoot, and seven-day period progress;
- representative redacted outcome summaries; and
- estimated opportunity value only with its documented method/version.

Do not include raw transcripts, recordings, caller phone numbers, caller addresses, recipient email addresses, unrestricted call-detail exports, or an unverified revenue claim.

Keep the isolated phone check independent of Analytics and delivery.
For the assisted release, match the original CRM journey, accepted
connections, Analytics cohort and private report pair before handoff.
Verify restoration, the selected schedule and the signed audience.
A missing link holds the review. No automatic delivery is authorized.

A recommendation may be:

- continue with the same bounded workflow;
- correct the workflow and retest; or
- stop because the workflow, data, support burden, or customer value is not credible.

## Paid Monthly Report

Launch requires one [Monthly Performance Report](../../product/free-revenue-leak-test-release-contract.md#monthly-performance-report)
per agreed period using the office review. Keep appointments by source,
open, closed and unknown outcomes, overdue actions and backup interventions
distinct. Verify any approved change, retest and recurrence against comparable
work. Distinguish the exact document sent, the receipt and confirmed
inspection. Additional metrics below need their own evidence.

- eligible-call volume and completion rate;
- qualified-opportunity rate;
- verified callback, appointment, or job outcomes;
- transfer performance;
- unresolved and technical-failure rates;
- human-escalation share;
- estimated opportunity value;
- separately verified booked, completed, invoiced, or paid value;
- period-over-period comparison;
- source watermark and refresh time; and
- reconciliation and correction status.

Do not automate client delivery merely because a dashboard looks correct.

## Report Acceptance Gates

Before an internal query/CSV is accepted:

1. the report period, client, environment, and time zone are explicit;
2. `count_distinct(Client ID) = 1` and only approved Deployment IDs across every included dataset;
3. canonical Catalyst call count and exported row count reconcile for the approved period;
4. duplicate source keys are zero or explicitly quarantined;
5. no canonical call or processing item included in the period is unresolved without an explicit label;
6. the query/export watermark meets the approved freshness requirement;
7. estimated and verified values are visually and semantically separate;
8. no recording, transcript, raw payload, phone number, address, credential, or unrestricted identifier appears;
9. any external recipient is separately approved; the internal MVP does not deliver the CSV automatically;
10. query filters, export storage, and access permissions were tested with a non-admin identity;
11. correction history is preserved; and
12. an authorized reviewer approves the final output.

Fail closed when any gate is unknown.

## Client Isolation

Every Catalyst query and CSV export requires immutable `Client ID` and `Deployment ID` predicates on every free-test row. This is a model contract, not Production authorization.

- Fixed-client reports use server-side query criteria; display-name filtering is prohibited.
- A client must never be able to change a filter to another client.
- Source tables and unrestricted queries are not shared with clients.
- Public or no-login links are prohibited.
- CSV files inherit the source classification, use approved private storage, and require recipient review before any later external delivery.

## Corrections And Late Data

- Preserve source modified time, load time, metric version, and reconciliation status.
- A corrected source outcome changes a later query/export with an explicit correction record; do not erase the fact that an earlier report was different.
- Late customer-system outcomes may update later periods or a labeled prior-period correction according to the approved reporting policy.
- Deleted or withdrawn source records require a documented tombstone or correction path so export totals do not silently drift.

## Privacy And Export Boundary

Catalyst queries, exports and Analytics include only the fields required for the approved metrics.

Excluded by default:

- recordings;
- full transcripts;
- raw webhook bodies;
- caller phone numbers;
- caller street addresses;
- payment-card or bank data;
- credentials, tokens, or secret-bearing URLs;
- unrestricted CRM records;
- raw customer-system payloads; and
- provider prompts or private customer rule sets.

A sanitized call-detail view may use opaque call references and redacted summaries only when the client contract and privacy review allow it.

## Validation Fixtures

Use synthetic data to test:

- zero-call periods;
- duplicate events and calls;
- multiple transfer attempts;
- missing and conflicting deployment/number mappings;
- replay and delayed events that preserve embedded call ownership;
- duplicate Catalyst Mail dry-run behavior, one controlled send with no second delivery on replay, and attempted cross-client email reference;
- count-at-25 rejection and already-in-flight overshoot disclosure;
- initial-validation number freeze, preserved historical ownership, and documented post-completion cooldown;
- late and corrected customer-system outcomes;
- unknown or stale metric versions;
- time-zone and period-boundary behavior;
- null and malformed values;
- query failure and CSV count mismatch;
- cross-client join attempts;
- non-admin sharing and export restrictions;
- estimated-versus-verified labeling; and
- exact aggregate reconciliation to known expected values.

## Change Control

A metric change requires:

1. a versioned definition;
2. an impact assessment for prior reports;
3. synthetic regression fixtures;
4. Development readback;
5. a decision on backfill or forward-only application;
6. review of client-facing labels and claims;
7. Production approval; and
8. a correction note when previously delivered values change.

A GitHub merge establishes reviewed intent only. It does not change a live Catalyst query, export, Analytics formula, schedule, share, or delivered customer report.
