# Revenue Desk Call Runtime

## Telnyx free-test evidence boundary

The [terminal reader](functions/revenue_desk_call_gateway/lib/telnyx-terminal.js)
has no registered HTTP, Job or scheduling path. Only a private Development
composition in dry-run mode can use it. The
[synthetic checks](functions/revenue_desk_call_gateway/test/telnyx-terminal.test.js)
exercise distinct admission and terminal signers. The approved activation
must bind both keys, the route, Journey, deployment and Telnyx configuration.
Reserve the server-assigned `telnyx_dev_v1_` deployment ID prefix for new
isolated Development cohorts. Route approval and activation both bind that
ID. Retell ingress, number fallback, service-area lookup and legacy report
projections reject the reserved cohort even if admission rows are missing.
The legacy controller rejects these identifiers before approval, activation
or rollback can replay a decision, mutate CRM, claim a rollback or select
a provider number. Test both staged and unstaged records. Preserve the
existing signed history. Prove physical activation and restoration
separately before allowing a call.

Before approval, bind the digest of the original After Hours Only handling
and the operator and observer public keys into the signed route evidence.
Keep both keys separate from each other and from the admission and terminal
signers. Never substitute a new route digest on an existing approval.

### Prepare a reviewed After Hours Only configuration

Use the [private staging step](functions/revenue_desk_call_gateway/lib/telnyx-staging.js)
only after the original signed submission, CRM readback and
[inactive configuration review](../revenue-leak-test-setup-form/tools/private-telnyx-inactive.js)
have passed. Archive that exact review before any new insert. The review
requires an empty deployment and cannot be repeated after staging.
The original Deal stays in Setup and Authorization throughout this step.

1. Pin the original Journey, four separate verification keys, the observed
   route and the approved number lookup. Keep the original business version
   label. Set the successor ID to `telnyx_cfg_v1_` followed by the lowercase
   SHA-256 of the deployment ID. Use a positive internal agent revision
   from 1 through 100000. Verify the separate Telnyx assistant reference.
2. Reserve one UUID for approval and use it to derive the activation key
   in the activation namespace. Supply only `binding`, `admissionKey`,
   `terminalKey` and `staging` to the private Development composition with
   mail in dry-run mode. Supply `operatorKey`, `observerKey`, `originalRoute`,
   `numberLookupHash`, `idempotencyKey`, `readAuthorization`, `readRoute`
   and an independently authenticated read-only `reader` in `staging`.
   The reader exposes `unique` and `queryBounded`. The separate writer
   needs `unique` and `insertUnique`.
3. Require a fresh signed `staging_authority` for this exact stage decision.
   Derive `reviewRef` from SHA-256 of the canonical JSON of the archived
   `inactive_configuration_revalidated` result. Bind the original setup,
   approval key, active authorization, reviewed number, pending transition
   and expiry. Independently sign `staging_route` for the same route,
   with monitoring acknowledged and forwarding off. Each reader must
   answer its own fresh challenge. Recheck withdrawal and ownership before
   and after each insert.
4. Call `stage()` without arguments. Verify one successor version and one
   deployment in Ready for Approval with Pending Internal Approval, zero
   calls and no start, expiry or approval. Both original rows must be
   unchanged. Capability flags on the immutable successor describe the
   future runtime. They cannot authorize calls. Check both version pointers
   across other deployments using the row-ID-only lookups.
5. On a lost response, read both rows independently. Within the same
   permitted window an exact completed pair can return
   `AlreadyReadyForApproval` without writes. A partial pair, missing
   evidence, competing owner or changed decision requires reconciliation.
   Keep forwarding off. Do not invent another ID, repeat an uncertain
   insert or delete the original setup.
6. Only after independent readback, verify the separate manual Test
   Authorized and Begin Setup and QA transitions in CRM. Verify the
   business label and complete the route checks before approval.

The [lifecycle tests](functions/revenue_desk_call_gateway/test/telnyx-activation.test.js)
cover two simultaneous contenders, failures between the writes, withdrawal
and recovery. Repeat these checks under separate permission in the isolated
environment before connecting a line. This module installs no endpoint,
changes no CRM fields and cannot alter forwarding.

### Select the report recipient before forwarding

This private Development step falls between the CRM approval in step 5
and the first forwarding change in [the start sequence](#record-the-start-of-an-after-hours-only-test).
Leave the original route inactive. The public controller cannot invoke
this review. Keep the existing non-Telnyx reporting path separate.

1. Supply the original signed claim archive to
   [createTelnyxReportOriginReader](../revenue-leak-test-setup-form/tools/private-telnyx-report-origin.js).
   Use the restricted Form 1 receipt and conversion readers. Check that
   exact receipt and the native conversion twice. A later CRM match
   cannot substitute for the original claim. Preserve the signature,
   first configuration and successor. Never repeat the empty-target
   check or create a second conversion after staging.
2. Compose [createTelnyxReportSetupReader](functions/revenue_desk_route_control/lib/report-setup-reader.js)
   with a frozen, read-only runtime store exposing only `unique`. Supply
   the `recipient` phase on its own with the original binding and key
   pair. Require fresh `recipient_authority` and `recipient_route` proof
   for the Scheduled deployment, the completed approval, unchanged
   number and inactive forwarding. Omit intent, write and activation
   credentials. Require the same internal operator, Deal, Contact,
   Account, Journey, approved business version and runtime configuration.
3. Retain the original request consent digest with the signed approval.
   Supply that digest as `originalConsentDigest` in the signed recipient
   authority. Compare it to the assisted request, current Contact and
   independent consent and suppression checks. Hold if the original proof
   is missing, even if the current Lead and Contact agree on an address.
   Never substitute a Lead address or treat selection as permission to
   deliver. Sign the latest permitted start and a positive reporting
   window. Recipient eligibility must extend strictly beyond that start
   plus 168 hours plus the reporting window. The short-lived review has
   its own deadline. Keep the reader and writer policy limits at least
   as long as the approved recipient window. Never extend a grant in code.
   The shared Scheduled reader and attestation checks apply to every
   carrier. Keep the Telnyx claim verifier specific to its original archive.
   Reject a later start at report selection. Preserve the old decision
   without attempting to replace the recipient.
4. Pass the reader to the [existing recipient writer](../revenue-desk-analytics/functions/analytics_sync/lib/report-recipient-writer.js)
   with a separate, authorized report store. Verify the single saved
   record and both identities independently. Test a concurrent selection,
   an uncertain insert, a changed address, a withdrawn decision and a
   Stop during the read. Preserve the original operation on any hold.
   Close the private entry and reconcile existing state before restarting.
   No email, CRM transition, forwarding or test clock follows from this
   record. A native delivery still needs separate current checks.

After an automatic cutoff, use the private Development `reportOrigin` phase
to verify the historical selection. Supply the original binding and verifier
keys, `originalRoute`, the approving `operatorIdHash` and the two independent
read-only stores from the recipient step. Pass its `readScheduledOrigin`
method to the protected report delivery factory. It reads the Deal and
deployment scope only and derives the claim and approval references again
from the retained predecessor and signed event chain. It cannot authorize
forwarding, renew approval or publish a report. A missing or changed origin
holds the scheduled handoff. The separate reconciliation and delivery gates
still apply. Existing unscheduled selections do not use this reader.

### Record the start of an After Hours Only test

The [private recorder](functions/revenue_desk_call_gateway/lib/telnyx-activation.js)
records readiness and a later verified route change in separate Development
operations. It cannot set up forwarding, open a line or write to CRM.
Keep admissions closed until the full sequence and restoration are proven.

1. Preserve the independently reviewed inactive claim and configuration
   on the same deployment. Leave both rows intact. Require a distinct
   successor version ID for the runtime and Analytics. Preserve the business
   version label and the original event chain, even across code revisions.
   Verify the manual CRM sequence separately. The Deal's configuration
   version must match that label at setup. Compare the approved version
   only after the separate internal approval is recorded.
2. Before approval, reserve the approval UUID and derive the activation
   event key with that UUID in the separate activation namespace. Require
   signed request kinds. Set `BINDING_ID` from the complete Telnyx scope
   and admission and terminal key digests plus the retained setup reference
   using the `approval/1` calculation. Derive that reference with
   `predecessorReference` after the signed setup review. It binds the
   physical rows and configuration but cannot verify the signature itself.
   The scope includes the original route evidence with both remaining
   key digests. Never relabel an approved deployment.
3. Confirm one Ready for Approval deployment with zero calls, a monitored
   destination and one matching number owner. Supply only `binding`,
   `admissionKey`, `terminalKey` and **one** of `approval` or `activation`
   to the private `telnyxTerminal` composition. Each operation takes the
   original route, operator and observer keys, operator identity and intent
   verifier, a reader and the three readers for authority, route and intent.
   Only approval takes the reserved UUID as `idempotencyKey`. Authenticate
   the read-only store separately. It exposes `unique` and `queryBounded`.
   The writer needs `unique`, `insertUnique` and `conditionalUpdate`.
4. Call `approve()` without arguments. Require fresh `approval_authority`
   and `approval_route` observations, a signed approval intent, the original
   setup, passed QA, Setup Pending in CRM and inactive forwarding. The
   approval status must stay Not Ready or Pending Internal Approval. Both
   clocks and all prior approval fields must be empty. Confirm one Prepared
   receipt, the Scheduled row and the Completed receipt independently.
   `ApprovalRecorded` and `ApprovalAlreadyRecorded` confirm the original
   approval time. Neither permits a call.
5. Record Internal Approval separately in CRM. Verify Setup and QA,
   Scheduled and Approved, the same Deal and Journey, test number,
   deployment, **business** version label, time and completed receipt.
   Convert the [CRM Date/Time](https://www.zoho.com/crm/developer/docs/api/v8/insert-records.html)
   to UTC at whole-second precision. Compare that exact second and keep
   the original millisecond decision time in the completed receipt.
   No test times may be populated. The runtime intent does not satisfy
   the CRM Blueprint evidence format. Never submit it as that evidence.
6. Complete [recipient review](#select-the-report-recipient-before-forwarding)
   before any forwarding change. Only after a separately approved,
   independently verified route change call `activate()` without
   arguments. Check fresh, independently signed
   `activation_authority` and `activation_route` observations against the same
   readback fingerprint. Verify the separate operator intent for that exact
   deployment and first route observation. Start the 168 hours at that
   observation. Never move the clock on retry.
7. Check the unique Prepared receipt, the versioned Live row and then the
   Completed receipt on independent readback. Expect `ActivationRecorded`.
   A lost final response can return `ActivationAlreadyRecorded` for the
   same unexpired, unused deployment. This confirms history only. Reconcile
   a partial write, Stop, changed binding, conflicting owner or expired test
   privately. Keep admissions held and preserve all rows.

Derive `crmBindingRef` independently from the CRM records. Hash the JSON
array of purpose, `approval-crm/1`, Deal ID, Journey ID, deployment ID,
business version label, setup submission ID and setup form version in
that order. For activation, verify the completed approval first. Hash the
JSON array of purpose, `approval-receipt/1`, approval event key, event
hash and stored payload fingerprint for `approvalReceiptRef`. Compare
the test phone through the same number lookup and digest as the route.
Use SHA-256 for these references. Never sign values echoed by the caller.
In the negative trial attempt activation before the manual CRM step.
Require zero new writes and no route observation. Repeat after the step
and verify the first forwarding observation sets the start time.

Run the [activation tests](functions/revenue_desk_call_gateway/test/telnyx-activation.test.js)
with the gateway tests. Before enabling the recorder, independently repeat
the two-owner race, lost responses, expiry during readback, 25th connected
call, cutoff and restoration on the approved isolated route. Local storage
checks cannot qualify Catalyst concurrency or carrier behavior.

### Admit and settle calls

For `admit()`, supply the same three values as `admissionRestoration` with
only `originalRoute`, `operatorKey` and `observerKey`. Keep stop and restoration
readers off this worker. A missing or mismatched binding blocks both new
and replayed admissions before any reservation. Continue settling previously
sealed calls with their original evidence even if those pins are unavailable.
Retain the original reader and runtime revision until all prior admissions settle.
This check cannot prove that the carrier can restore the originating line.

Call `admit()` before connection. It verifies current approval, the signed
admission, monitored handoff and exact handled count. It reserves the session,
leg and consent, then seals the independently verified admission receipt.
The first reservation blocks even a zero-call report. A duplicate can recover
the same seal while still eligible. It grants no second connection.
Check the deployment stop and this call's terminal receipt together.
A single bounded Catalyst query selects the event key for either exact
owner. The 25th connected call can also close the test without an operator
stop. Require the same deployment row, including the count version, on
both sides of that query. A match, changed row, expiry or unreadable result
withholds the seal. Never clear a prior reservation to retry.
The carrier still has to enforce the cutoff when connecting the call.

For Development acceptance interrupt both a fresh admission and a replay
with a confirmed Stop during the final lookup. Verify neither returns
clearance and that the original reservations survive. Repeat separately
with a hangup and a lost read response. On ambiguity keep admission closed
until independent readback resolves the original call.

At 24 connected calls, complete the 25th during that lookup. Neither a
new request nor a replay may receive another clearance. A call already
admitted before closure can still settle once. Preserve the original
cutoff and report the actual count even if it exceeds 25. A seal tied
with the cutoff in the same millisecond cannot establish earlier ownership.
Hold that settlement and report until independent evidence resolves it.

### Record pilot connections before terminal settlement

New pilot qualification requires both `requestKindRequired: true` and
`connectionFenceRequired: true` in the original signed binding. Keep the
same scope through configuration, approval, route readback, admission and
report review. Existing terminal-only records retain their historical
meaning. Never change these flags mid-test or infer a connection from an
admission, voicemail, elapsed time or terminal receipt.

The private Development harness exercises the shared
[`pilot-connections`](functions/revenue_desk_call_gateway/lib/pilot-connections.js)
ledger with the retained carrier adapter. Synthetic Twilio observations
exercise the same ledger with a separate scope. They do not authenticate
an actual parent, child or Live session. No route or scheduler is enabled.

1. Bind the original admission reader and an independent signed
   `readConnection` in place of `readTerminal`. Call `recordConnection()`
   only for that admitted session, after the real connection is observed.
   Verify the session, leg, original admission seal, conversation, observed
   time and unique persisted receipt by independent readback. Delay the
   final owner lookup beyond the observation window. Verify the stale
   result creates no marker and does not move the cutoff.
2. At 24 connections, race two already admitted calls, delay the first
   insert and lose a reply. Check the earliest recorded threshold against
   the 168-hour expiry. Hold admission on missing or contradictory evidence.
   Run the separate cutoff check to reconcile conflicting close times.
   It can only move a proven automatic cutoff earlier. It requires unchanged
   connection evidence and no report output. Never reopen the test.
3. Confirm the terminal worker reconciles each existing connection once
   and cannot backfill a positive connection. Verify an unconnected
   disconnect contributes zero. Simulate a missing or replaced marker
   after settlement. Both connected and disconnected replays must hold
   without creating a replacement. Report the actual overshoot separately.
   Re-read the original carrier handling before clearing restoration.
4. For the private archive, verify each cutoff against the complete
   admission and connection rows from that inventory pass. Count early
   disconnects when sizing the fixed query with inbox and acknowledgment
   records. A full page, missing decision or changed physical row holds
   the report. Keep the [original read limits](../revenue-desk-analytics/RUNBOOK.md).
   The signed 25-call rehearsal included a further disconnected admission
   and used 234 source reads for the archive. A reviewed operator Stop
   used all 240. These are local observations, with no delivery permission.

On uncertainty keep admission closed, retain every receipt and reconcile
both the connection ledger and the route. To roll back, disconnect the
private worker and leave its cohort on hold. Never downgrade it to the
historical terminal-only rules.

### Verify a manual stop

Use the separate private After Hours Only stop reader for the following checks.

1. Call `holdAdmissions()` on the private stop reader. Verify a single
   authenticated stop receipt on independent readback. A repeated stop
   must return the same held state. Reconcile an uncertain write before
   continuing. A stop is permanent for that deployment.
2. Check that new and replayed admissions cannot return a seal. Settle
   calls already admitted. Keep the report on hold, including after expiry.
3. Call `observeRestoration()` only after the originating provider restores
   the original handling. Require a new signed observation tied to that
   stop and matching the original route with forwarding inactive.
4. In an isolated test, change the deployment row, signed activation or
   Stop receipt during the observation. Repeat with a delayed first or
   last read that takes the full check past its freshness window. Each
   case must withhold confirmation and keep admissions closed.
5. Let a previously admitted call settle during a separate observation.
   Verify the count advances once and the observation is held. After
   reconciliation, obtain a fresh observation on the same Stop without
   repeating either the Stop or the carrier change. Keep reporting on hold.

These methods have no carrier or CRM write path. A matching observation
cannot close the deployment, release a report or prove physical routing.
Before live testing, qualify the original route capture and independent
signers, enforce the stop at the point of connection, prove restoration
on the originating line and reconcile the final lifecycle state.

### Reporting after an operator Stop

For a private After Hours Only test stopped by the operator before expiry,
keep the original admission hold. Wait for an independently verified
Stopped deployment, signed revocation and completed rollback claim. The
hold and the initial route observation alone cannot establish any of these.
The start recorder cannot close a deployment. There is no approved
Telnyx rollback writer here. Never substitute a different provider's
activation or invoke its rollback.

Use `manualRestoration` in the inventory inputs, with the four fields
described below for automatic restoration. Call `observeManualRestoration()`
without arguments. Expect `ManualRestorationObservedReportHeld` only when
the signed inventories reconcile, the stop and rollback records agree
and an independent observer confirms the original route is restored.
Historical operator rollback evidence without a hold can only be inventoried.
Every admission seal and any connection must strictly predate the hold.
Check a call connecting just before Stop, exactly at Stop and just after it
with rollback completed later. Preserve the actual counts in all three
cases. Only the first can pass restoration and proceed to Analytics.
Reconcile a tied or later seal even if the call never connected. Calls
admitted before Stop can still hang up and settle afterward.

Carry the same inputs through staging, settlement, final source review
and the [private draft reader](../revenue-desk-analytics/tools/read-reconciled-free-test-input.js).
Each pass needs a fresh observation. Verify pending rows after a lost
response on a new worker. Replace the hold in a synthetic test and check
that neither the old grant nor the old draft is usable. Keep the line
closed and preserve all receipts on a mismatch. The private draft cannot
update CRM, restore routing, deliver a report or authorize billing.

### Restoration after an automatic cutoff

Use a separate private Development runtime for a quiet test. Supply
`telnyxTerminal` with the approved `binding`, `admissionKey`,
`terminalKey` and `automaticCutoff`. The last object holds the same
`operatorKey`, `observerKey` and `originalRoute` as admission. Call
`checkAutomaticCutoff()` without arguments at expiry and after the
25th count. No scheduled caller or carrier action is installed here.

For an isolated Function Job, a trusted private bootstrap can export
[`createAutomaticCutoffJobHandler({ telnyxTerminal })`](functions/revenue_desk_call_gateway/lib/job-handler.js).
Bind one activation before accepting a request. Keep the reviewed runtime
and Function pool settings with dry-run Mail. Shared configuration still
reads `RETELL_SHARED_AGENT_ID` and `RETELL_SHARED_AGENT_VERSION` to verify
the recorded monitor, plus the dry-run sender metadata. Preserve the
verified values. These legacy names grant no provider access. This handler
uses no Retell or CRM dispatch credentials. Its only accepted
parameter is `mode=automatic_cutoff`. It does not run the shared retry
scan. The ordinary worker still rejects this mode. No shipped entry point
selects this handler.

- `AutomaticCutoffNotDue` returns the original expiry. It grants no
  clearance to connect another call.
- For a still-live test at or beyond 168 hours, the worker attempts one
  versioned expiry update on the selected deployment. It preserves the
  exact deadline even if the check runs late. A 25th connected call
  records its own cutoff. Always read back the first recorded limit.
- `AutomaticCutoffRestorationRequired` means local admission is closed.
  Check and restore the original handling immediately without waiting for
  intake. The connected count and overshoot can still grow as earlier
  calls settle. A fresh check cannot prove the route is restored.
  When a concurrent receipt shows a connection that began after the
  durable limit, `connectionReviewRequired` replaces the connected and
  overshoot totals. Preserve the receipts, restore the line immediately
  and reconcile the contradiction before reporting. A connection already
  established at the count cutoff can still finish later.

For Development acceptance use a quiet test and a second untouched test.
Check just before expiry, drop the expiry reply and confirm the same
cutoff on a fresh worker. Verify one count version advance, no unrelated
writes and no queued report. Repeat separately with a 25th count racing
expiry and a delayed hangup. On a competing manual Stop or uncertain
readback, preserve both records and reconcile before any retry. Qualify
the hosted conditional update and independent readback before use. Verify
the wrong pool, a deployment parameter and any ordinary Job mode fail
before storage access. Disable this private caller to contain a failure
and preserve the original cutoff.

#### Prepare the operator to restore the line

In the private bootstrap only, set `includeManualRestoration: true` on
the activation's `telnyxTerminal` object before constructing the cutoff
service or its dedicated Job handler. On the separate terminal service,
set the same flag alongside the verified `admissionRestoration` before
processing calls with `settle()`. Leave it absent for the original result
shape. Never pass a deployment, route or flag as a Job parameter.

1. After verified activation, read `checkAutomaticCutoff()` directly in
   the private operator process. While the test is open, `operatorSchedule`
   is a proposal marked `ScheduleUnverified`. Assign an operator to monitor
   both limits. A successful Job alone cannot tell the operator when to act.
2. Only after approval, use the [one-time console schedule](https://docs.catalyst.zoho.com/en/job-scheduling/help/implementation/submit-job-predefined-cron/)
   on the isolated Function pool. Select UTC explicitly. Copy the proposed
   date, time, cron and Job names, zero retries and sole parameter
   `mode=automatic_cutoff`. Verify one matching target and next run by
   independent readback. Check for an existing schedule after any uncertain
   response. Keep the shared retry worker unchanged.
3. The console uses whole seconds. Round up for this check only. Admission
   ends at the exact 168-hour deadline or the 25th distinct connected call,
   whichever comes first. Avoid copying numeric timestamps between the
   [older SDK example](https://docs.catalyst.zoho.com/en/sdk/nodejs/v2/job-scheduling/cron/create-one-time-cron/)
   and the [dynamic cron example](https://docs.catalyst.zoho.com/en/job-scheduling/help/implementation/submit-job-dynamic-cron/).
4. At either limit inspect `manualRestoration` immediately. After an
   uncertain count or missing result, read the same activation with
   `checkAutomaticCutoff()`. The stored cutoff identifies one pending
   action by `requestId` and preserves the original reason and time across
   late calls. Verify the original handling and remove only test forwarding.
   Preserve unrelated forwarding. Reconcile before any repeat action.

The Job logs only the restoration event and state when action is required.
Keep the detailed result private. Neither the event nor the pending item
proves notification, human acknowledgment or carrier restoration. Verify
the line independently below. If the scheduled target or time is wrong,
hold admissions, reconcile the original line and contain only the isolated
schedule. Do not run an unattended test without a verified operator handoff.

#### Check the original line before the last call settles

After `AutomaticCutoffRestorationRequired`, restore the originating line
through its separately approved procedure. Check the line immediately
even if an earlier call remains open. In a separate private Development
composition, use the same verified activation, public keys and original
handling digest. Supply the independent carrier observation reader.

```js
const check = createRuntimeService({
  config, store,
  telnyxTerminal: {
    binding, admissionKey, terminalKey,
    cutoffHandling: { operatorKey, observerKey, originalRoute, readRestoration },
  },
});
const result = await check.observeCutoffHandling();
```

This read-only instance exposes only `observeCutoffHandling()`. The signed
observation must show the original handling with test forwarding inactive.
Its fresh challenge and opaque reference bind this activation, physical
deployment row, stop reason and time. A changed row, expired observation
or conflicting operator Stop holds the check. Keep admission closed and
reconcile the original evidence before requesting a fresh observation.
Use the operator Stop procedure above if that hold wins.

`OriginalHandlingObserved` confirms the observation only. It supplies no
inventory digest and changes no routing or records. Verify this on a test
with a call still open at expiry and on another with a 26th call already
admitted. Check that a new admission is refused and reporting stays held.

#### Verify restoration again for the settled report

After the admitted calls settle, leave the original cutoff intact. Use
the private Development inventory reader with the additional
`automaticRestoration` object. Supply only `operatorKey`, `observerKey`,
`originalRoute` and `readRestoration`. The two public keys and the original
handling digest must match the activation's existing route evidence.
No operator stop request or new admission is needed.

Call `observeAutomaticRestoration()` without arguments. One signed pass
through both closed journals identifies the cohort, including any late
settlements. The independent observer signs the existing restoration
response with a fresh challenge and an opaque reference bound to the
activation, cutoff reason, time and inventory digest. It must observe the
original handling with test forwarding inactive. Local readback must still
match after the observation. A prior operator hold, incomplete journal,
changed deployment or missing proof keeps the check closed.

`AutomaticRestorationObservedReportHeld` returns the existing inventory
digest, connected count and overshoot. Use that digest for the separate
private preparation check below. Its normal revalidation still applies.
The observation cannot change routing, authorize delivery or replace
physical restoration evidence. This reader performs no writes.

For a controlled Development check, start a manual stop just before
expiry and delay its receipt until the last local inventory read. Test
an empty cohort and a previously admitted call with late intake. Repeat
after the Analytics and CRM comparisons. A confirmed stop must withhold
inventory approval, prepared rows and final results even with an earlier
restoration observation. If the stop read is uncertain, preserve the
original receipt and journals, hold submission and reconcile the stop
independently. Never clear it or replay an earlier approval.

### Admission and terminal journals

The bounded reader requires fewer than 100 entries in each complete
journal. At 99 observed admissions, including partial reservations, hold
fresh admissions before the first write. Continue eligible duplicate
lookups and terminal settlement. Concurrent fresh admissions can still
observe the same last space. If they saturate a page, hold the cohort
for reconciliation. Never truncate a page or clear an owner to proceed.

The independent terminal record must carry that seal. For a connected call,
`settle()` requires the original signed decision and every durable owner,
checks that admission completed by connection time and reserves the
conversation. It cannot create a missing admission. Pre-cutoff admissions
can settle late through the same 168-hour and 25-call counter. Intake stays
in `AwaitingAnalysis`. No duration estimate, notification, billing, automatic
retry, report projection or paid transition follows from this evidence.

**Disconnect before connection.** The independent terminal signer must
positively attest `disconnected_before_connection` for the exact admission
digest, seal, session and leg. The existing signed fields and domains stay
unchanged. Require a disconnect time at or after admission commitment and
no later than observation. The conversation reference, connection and
conversation end times and AI duration must all be explicitly null.
Missing telemetry, timeouts, a generic hangup or zero duration cannot
establish that the caller never connected. Hold these cases for review.

On that attestation, `settle()` records one completed receipt using the
same unique terminal key as a connected outcome. This consumes the
admission without creating a conversation, call, request, usage or
notification. Read the exact winner after a lost reply. Reject conflicting
outcomes, a repeated admission and late intake. Preserve both journals
for operator review if the observations disagree. The status is an
internal evidence requirement. The native ability to establish it remains
unverified. Keep the private composition disabled outside approved tests.

**Late intake.** A separate private composition exposes only `recordIntake()`.
Pass the original single-call binding and readers plus `readIntake` and
`readConfirmation`. The [intake verifier](functions/revenue_desk_call_gateway/lib/telnyx-intake.js)
requires two fresh signed observations. The terminal signer attests to the
complete protected request. The admission signer independently verifies
the final corrected callback. Both must identify the same request, callback,
conversation, admission and terminal evidence. Never derive confirmation
from the intake itself. Pass the approved postal snapshot when resolving
coverage. A missing decision cannot qualify a job. Reject coverage
confirmed after admission.

For a new cohort, pin `requestKindRequired: true` in the admission binding.
Both readers must attest the same `requestKind` on the final request.
`new_service_request` can qualify even for a returning caller.
`existing_job_follow_up` and `unknown` cannot contribute a new opportunity.
Do not remove the flag on replay or infer intent from customer history.
Preserve existing signed cohorts under their original scope. The CRM
existing-customer count describes one outcome category, not every returning
caller. Track urgency, requested callbacks and office work separately.
Keep raw intent out of Analytics. These facts cannot prove a booking,
recovered job, completed callback or revenue.

The unique request owner and per-admission receipt select the projection.
One versioned update advances the counted call from version 2 to 3 without
touching its count or terminal timing. The receipt preserves the original
count watermark. Only classifications and keyed commitments survive.
No contact details, street address, ZIP or service text enter these rows.
An incomplete pair holds inventory. On an uncertain result, read the exact
owners and call before any separately authorized recovery. Never delete
the originals to clear a conflict.

If two confirmed request identities compete for one admission, stop the
intake worker for that cohort. Preserve both owners, the original counter
and the two independent source journals. Withhold reporting and have the
operator compare the signed source revisions before approving any repair.
Neither arrival order nor a repeated event resolves contradictory evidence.

For competing signed classifications of one admission, the worker records
one `telnyx_dispute` receipt with keyed commitments. Both inventory reads
reject a disputed deployment. Verify this by racing two final decisions,
dropping the acknowledgment, replaying the winning terminal and checking
that the original count survives while report preparation remains blocked.
If the dispute write itself cannot be verified, stop report processing and
reconcile both source journals manually. A missing row cannot prove agreement.

### Private office review

Use the private terminal reader with the existing signed intake pair,
`requestKindRequired` enabled and a separate `readOfficeRequest` reader.
Keep Mail in dry-run mode. No public route consumes this draft.

1. In an approved synthetic run, retain the final confirmed details in
   the protected source. After disconnect and before signing, use
   `officeReferences` with the actual scope, admission and terminal digests,
   confirmation time and a random 32-byte nonce in lowercase hex. Assign
   it once to the source request. Reuse that nonce across retries, corrections
   and later calls for the same request. Confirm a second call still counts
   as a call and cannot claim the same request as a new opportunity.
   Include the caller name, confirmed E.164 number, short issue and optional
   requested person (null if absent). Keep the three text fields free of
   digits, links and sensitive details. Independently confirm the callback
   and both references. Never retrofit an old request with a new number.
2. Settle and record the request first. The private reader must match
   scope, admission and both references and return exactly one
   `{ challenge, details }` for the fresh challenge. Run
   `prepareOfficeHandoff()` twice, including a lost insert response.
   Read back one `telnyx_office` owner for that admission. Its
   `pending_review` state proves preparation only. Verify that the
   request count stayed fixed and no notification or contact data
   entered the reporting rows.
3. Call `takeOfficeDraft(result)` once in the same private process. Verify
   the approved destination and final number. For internal review, verify
   the number is absent. A copied result, second read, changed approval,
   Stop, dispute or substituted details must withhold the draft. The
   operator can repeat preparation against fresh evidence for the same
   owner. The draft grants no dispatch authority.
4. On a mismatch, disable this reader, preserve the owner and original
   signed evidence, and reconcile privately. Before enabling delivery,
   qualify a separate exclusive send claim, independent inbox receipt
   and human acknowledgment. Keep callback completion separate.

#### One private Development office send

No public handler, routine Job or demo function mounts this sender.
Keep the terminal reader and legacy notification worker in dry-run mode.
Only the separately reviewed office host can consume an approved draft
with `dispatchOfficeDraft(result, settings)`. Send and review compete
for the same local result. For a reviewed draft, repeat preparation
against the original owner and fresh evidence before dispatch.

1. Check the exact immutable draft owner, rendered content, sender and
   controlled recipient against the operator's approval. Review the actual
   project, organization, active SDK, approved build, independent read-only
   auditor, monitored inbox, data handling, cost and rollback. A draft from
   a previous build or a new recipient requires reconciliation.
2. Match the frozen approval fields in the [sender](functions/revenue_desk_call_gateway/lib/telnyx-office-mail.js).
   Use one US Development connection limited to email creation, no retry
   and a window of at most 15 minutes. Require separate sender, domain
   and test recipient verification. Keep the independent approval public
   key distinct from both intake readers. Pin the SHA-256 of the canonical
   object containing `approval` and `signer` in the private host's
   `REVENUE_DESK_OFFICE_APPROVAL_SHA256`. The signer field is the SHA-256
   of the public key's SPKI DER bytes. Leave the setting absent elsewhere.
3. Supply a frozen private host with the approval, public key, independent
   `readApproval`, auditor, scoped Catalyst application and a synchronous
   `ready` check for the approved runtime and deployment. The reviewer
   must independently match the stored approval, verify the original draft
   and check withdrawal at each challenge. Only then sign the draft reference,
   fresh challenge, exact permit digest and `approved_once` status under the
   terminal reader's `office_approval` domain. Never sign by echoing a request.
4. Race two workers. Verify one `telnyx_office_claim` using both storage
   readers. Simulate withdrawal and Stop during lookup. Expect no submission.
   Only the original random attempt can make one
   [Catalyst Mail request](https://docs.catalyst.zoho.com/en/api/code-reference/cloud-scale/mail/send-email/).
   The original call, approval, owner, corrected details, Stop and dispute
   checks must succeed within the same 25-second budget. The connection
   and provider request each have the shorter configured Mail deadline.
   Measure the actual number of reads and elapsed time before activation.
5. Confirm one exact synchronous echo and one `telnyx_office_accepted`
   record. A missing or inconsistent response leaves the claim spent.
   Compare the opaque subject in the authorized destination independently.
   Acceptance cannot establish arrival, acknowledgment or a callback.
   Repeat the lookup after restart and verify no new Mail request.
6. At close, compare both office snapshots with the original admission,
   activation, request and intake. An existing pending review or uncertain
   send holds report preparation. For an office cohort require a matching
   [inbox observation](#reconcile-office-delivery) for every request that
   needs office follow-up. A cohort without an office journal
   retains its existing report contract and proves no delivery. An
   independent inbox observation and operator signoff remain necessary.

On disagreement disable the private sender, withdraw approval, preserve
the claim and inspect the original provider and inbox evidence. Never
reset the key or grant another attempt on a timeout. Independent reads
cannot recall an in-flight message. No hosted worker, sender grant or
customer delivery is established by these source checks.

#### Reconcile office delivery

Use a separate private Development host with no send grant, retries,
request details or message submission method. Keep the existing practice
app and alias listener separate. The reader can reconcile a previously
claimed alert after Stop or expiration without restarting the test.

1. Verify a dedicated, monitored US recipient mailbox, disabled forwarding,
   the actual account, folder, environment, operator and read-only grant.
   Zoho Mail messages read access is broader than a single folder. Only a
   reviewed host may narrow it to this observation. Never attach a personal
   mailbox or treat an alias event as independent contractor receipt.
2. Use the original private terminal binding with signed request kinds,
   admission reference, admission and terminal keys and readers. Supply
   only the additional frozen `officeReceipt` settings defined in the
   [reader](functions/revenue_desk_call_gateway/lib/telnyx-office-receipt.js).
   Bind the physical claim and fingerprint. For a managed Connection,
   supply the strict Development `app` with frozen project configuration
   and the reviewed Connection link name in `access.connectionId`.
   Pin the SHA-256 of canonical JSON containing `access`, `signer` and
   `transport` set to `catalyst-mail-read/1` in
   `REVENUE_DESK_OFFICE_READER_SHA256` for the approved window.
   The signer is null for receipt alone. Keep the send approval absent.
   The independent auditor must read the exact original event keys.
   The private `ready` check verifies the reviewed mailbox, connection,
   runtime and current permission on every request. The SDK response
   alone cannot prove the actual scope. The older, separately reviewed
   host supplies `fetch` instead of `app` and pins only `access` and
   `signer`. Do not interchange approvals or supply both transports.
   For managed reads, verify one SDK credential lookup per observation.
   Withdraw permission or expire the window during that lookup and
   confirm zero Mail requests. The pinned SDK may retry its own
   credential retrieval on network errors. Leave its retry override
   absent and verify host behavior before qualifying a no-retry run.
3. Call `reconcileOfficeReceipt()` with no arguments. Verify two complete
   [folder listings](https://www.zoho.com/mail/help/api/get-emails-list.html)
   including archived arrivals around one
   [original MIME read](https://www.zoho.com/mail/help/api/get-original-message.html).
   If only `originalContent` is returned, also verify the
   [folder-scoped raw headers](https://www.zoho.com/mail/help/api/get-email-header.html)
   for that same mailbox ID. Require exact response URLs where an ID
   is absent. The managed reader checks the actual HTTPS request URL
   and full response for every GET. Keep both scans and credential
   lookup within the original deadline, with at most ten Mail GETs,
   no redirects and no Mail retries. A mismatch requires private review.
   Compare the exact sole visible recipient, sender, claim subject, time,
   and original single-part HTML against the immutable draft. Confirm the
   real Catalyst envelope before enabling. A different MIME structure,
   duplicate, changed folder membership, full final page or expired
   authority holds the observation. Preserve the send claim in every case.
4. For human acknowledgment only, separately pin the approved action
   verifier's public key using the SHA-256 of its SPKI DER bytes as
   `signer`. Require the named recipient's authenticated action on the
   exact arrival. The independent reader must check its own durable
   record before signing the arrival, fresh challenge, original action
   reference, acknowledgment instant and `human_acknowledged` status
   under the terminal reader's `office_ack` domain. A read flag, view
   or callback request cannot establish that action.
5. At the limit, verify all 25 calls including the final handoff. Compare
   the original send journal and the separate arrival and acknowledgment
   group twice. Confirm a lost submission response can have a real
   arrival while provider acceptance remains unknown. Report preparation
   still requires the original inventory and all existing approvals.

On disagreement disable the reader and reconcile the physical rows and
protected message in place. A late correction can invalidate an earlier
observation. Independent reads cannot make a multi-table transaction.
No contact details, raw HTML or mailbox identifiers belong in receipts,
logs or the customer report.

**Connected calls without a request.** Use a separate `recordDisposition()`
composition with the original admission and terminal readers plus
`readDisposition` and `readDispositionConfirmation`. The terminal and admission
signers must independently attest the same fresh challenge, exact connected
call, conversation, admission and terminal evidence. Require both decisions
to say `no_request_final`, outcome `caller_abandoned` or `spam`, requested
action `none` and the same explicit office follow-up (`none` or `review`).
Silence, an empty transcript and missing callback evidence do not qualify.

This decision competes for the same unique intake receipt. It advances
the counted call to version 3 without creating a request or a notification.
A concurrent request owner or contradictory evidence holds reconciliation.
Preserve the original evidence and stop the affected workers. Test one
request, one abandonment requiring review and one spam call together.
Require three captures, one requested callback, one potential new job
and two office follow-ups when the request also needs follow-up.

For a closed test, repeat with delayed intake, two calls claiming the same
request, a lost reply and a changed owner. Require one projection and the
same total calls. A changed inventory invalidates earlier preparation.
Compare the new Analytics and CRM source versions before any report.
Turning off the private composition prevents new intake. Preserve the
versioned records for reconciliation. No hosted signer or intake adapter
has been qualified by these synthetic tests.

During a controlled settlement check, deliver the terminal event while
late intake advances the counted call from version 2 to version 3.
Repeat on a duplicate after expiry. Both paths must verify the original
count window. Require the signed version 3 receipt and, for a service
request, the matching request owner. Require one connected call, one
analysis receipt and no notification from settlement.
Only the acknowledged insert winner reports a new intake. A lost reply
can establish recovery by readback, without a fresh insert. Conflicting
receipts or invalid count times require reconciliation.

For private reconciliation, supply the same binding and public keys with
`readAdmissionInventory` and `readTerminalInventory` instead of the live
readers. This composition exposes only `reconcileInventory()`. Each signer
must independently enumerate its entire closed journal for that activation,
including unresolved admissions. Sign the scope, fresh challenge, cutoff,
observation time, count and ordered entry digest. The two complete journals
must agree with the immutable owners, canonical calls, counter order and stop
evidence before returning `InventoryVerifiedReportHeld`. Zero admissions
requires two signed empty journals. Zero connections with admissions
requires a verified pre-connection disconnect for every admission. Both
journals and the private digest include every admission. Only connections
enter the 25-call count, overshoot and report call rows. Preserve late settlements and disclose
in-flight overshoot. A pending admission, partial read, inconsistent cutoff
or changed deployment holds reconciliation. This check never completes an
intake, establishes a commercial result or releases a report.

After a successful inventory review, construct a separate private reader
with the same binding, signers and inventory readers plus
`prepareForInventoryDigest` from that review. Its sole operation,
`prepareReportSources()`, repeats the two signed reads and requires the
same closed cohort. The result contains immutable v2 Analytics outbox
candidates for one deployment and each connected call. No final result
is created. Keep these candidates private. They carry opaque identifiers
and can include a minimized baseline. The digest identifies the inventory
and grants no permission to write. Preparation never queues a row or
starts a job.

#### Stage a restored test for Analytics

**Private Development code only.** No HTTP route, scheduled worker or
Analytics import mounts this operation. The retained outbox fails the
[physical contract](../revenue-desk-analytics/RUNBOOK.md#check-whether-the-outbox-can-accept-a-new-row).
Keep all imports off. Do not fill legacy fields, drop columns or repoint
one writer. Preserve all existing owners.

1. After automatic cutoff or a verified operator Stop, check restoration and review the signed
   inventory. Require complete intake for every connection. Use the
   private Development runtime with dry-run mail, a fixed project,
   frozen SDK configuration and strict administrator scope. This is a
   privileged host. Restrict who can invoke it and keep it separate
   from the operator application. Verify the import hold independently.
2. Add `enqueueForInventoryDigest` and `authorize` to the original
   inventory inputs with exactly one of `automaticRestoration` or
   `manualRestoration` for the matching closure. The authorizer must
   verify the current permission, scope, project, deployment, source
   revision, inventory and import hold. Honor the cancellation signal.
   Without `reserveBatch` the only operation is `verifyQueuedSources()`.
3. For a separately approved write, supply `reserveBatch`. Atomically
   bind the grant to the supplied random `batchOwner` once, using the
   grant as the unique key. Return true only on definite acquisition.
   When given an owner, `authorize` must independently confirm that
   exact reservation. A mutable flag or process memory cannot do this
   across workers. This host binding still requires native qualification.
4. Invoke `enqueueReportSources()` without arguments. The service
   compares each version and outbox key. It submits only missing
   deployment and call rows in one bounded [multi-row request](https://docs.catalyst.zoho.com/en/sdk/nodejs/v2/cloud-scale/data-store/insert-rows/).
   Do not assume atomic success. A complete readback of unchanged
   Pending rows yields `AnalyticsSourcesPendingReportHeld`. Treat the
   result as a staging check only. Keep final facts and CRM separate.
5. After a timeout or partial batch, keep consumers disabled and use
   a new reader without a reservation capability. Check every owner
   before considering recovery. Never reuse the grant or delete a
   partial batch. On drift, disable the private writer and preserve the
   original evidence for reconciliation.

Test zero, two and 25 connections, duplicate workers, a dropped reply,
a successful response with a partial readback, and an import starting
during verification. Measure the real request size, operation budget
and elapsed time before enabling a hosted run. Confirm both CRM and
the final result table remain unchanged.

Before a separately approved native sync, hold all import triggers while
staging the complete reviewed cohort. Reconcile each outbox key and provider
version against independent readback. A matching existing row keeps its
state, including any outstanding import. Stop on a missing, changed or
ambiguous write. Do not resubmit. The offline tests exercise the Analytics
service with synthetic storage and transport, including a late 25th call,
concurrent settlements, a lost import acknowledgment and duplicate preparation.

With the independently bound Analytics `readCompleteScope` provider, the
private inventory composition instead exposes `reconcileReportSources()`.
It verifies the signed inventory first, projects the deployment and call
facts, checks the CRM source identities and versions, and reads the entire
Analytics partition for each record type. A missing or extra row, different
watermark or hash, premature final result, partial read or changed source
holds the check. Even `AnalyticsSourcesMatchedReportHeld` records only
source agreement. It cannot publish facts, verify a CRM write, infer the
value of unresolved calls, or release a WorkDrive report.

For the stronger check, also supply `readSettledSources` from the Analytics
[source reader](../revenue-desk-analytics/tools/read-reconciled-free-test-input.js).
Use the separate `reconcileSettledSources()` method. It requires all historical
versions in the partition to have reconciled successfully, and the latest keys
and hashes to match the signed cohort. It compares history before and after the
remote reads. A lost import response blocks settlement even if the destination
already contains the expected row. Never clear or resubmit an uncertain import.
Keep the report on hold until final reconciliation, review and delivery approval.

The closed deployment uses the later of Stop and the last verified terminal
completion for its source timestamp. A routine scanner update cannot create
a new business version. Reconcile previously prepared keys individually
before adopting this timestamp. Regenerate the inventory review on a change.

The private result counts explicit callback requests only when every connected
call carries that evidence. An empty verified cohort returns zero. An older
receipt or unresolved intake leaves the count unknown. Office follow-up can
also include urgent or existing customers who never requested a callback.
Neither measure establishes an actual callback, a job or revenue.

After private review of the settled cohort, pass its exact `settlementDigest`
as `prepareForSettlementDigest` with the same independent readers. This
composition exposes only `prepareFinalSources()`. It repeats the signed
inventory, full Analytics comparison and settlement checks. Every counted
call must have signed intake with a known callback choice. An unresolved
classification can still count. A connection starting after the report
cutoff remains counted but blocks preparation. Reconcile the timing rather
than dropping the call. Signed empty journals can support a zero result.

`FinalSourcesPreparedReportHeld` returns a private `final_test_result`
outbox candidate and a versioned CRM summary in memory. The separate
`finalSourceDigest` binds both to the reviewed settlement. Keep both
private, especially the CRM Deal reference. The candidates preserve late
intake and in-flight overshoot. They withhold unsupported duration, booking,
workflow-failure and paid projections. No operation is queued. Recheck a
26-call close, a missing intake and a lost Analytics reply in isolation.
On conflict, disconnect this reader and retain the evidence.

After separately approved imports, use a fresh private composition with
the reviewed `finalSourceDigest` as `reconcileForFinalSourceDigest`. Use
`createTelnyxFinalSourceReader` for `readSettledSources` and
`createTelnyxCrmProjectionReader` for `readCrmProjection` from the same
Analytics source reader module. Only `reconcileFinalSources()` is exposed.
The original preparation path still rejects every existing final.

Pin the verified CRM Account, mutable stage and completed status in the
private host. Supply the CRM operation store's authenticated `readReportGuard`
and a fresh, independent Development Deal reader returning
`{ deal, observedAt, bindingVerified }` with an observation time in epoch
milliseconds. Project only the Deal ID, Account lookup ID, deployment,
configuration, stage, protected fields and report patch fields. Include the
rollback completion time on rollback. Missing fields must stay missing.
Keep CRM values private and preserve explicit nulls.

Verify exactly one successful final import, unchanged source history and
full Analytics partition, and a confirmed, idle CRM guard for the same
completed operation. Repeat with an extra final, a changed historical row
and a superseded guard. All three must hold without any write or retry.
`FinalSourcesReconciledReportHeld` returns only counts, status and digests.
It grants no report or delivery authority. The regular `reporting.js`
snapshot reader still excludes Telnyx. A separate [private Development
reader](../revenue-desk-analytics/LOCAL-REPORTING-V1.md#telnyx-development-preview)
can render a synthetic review draft from a fresh, verified cohort. The
original in-memory result can supply that cohort once. A copied receipt
or a digest alone cannot supply call details. Hosted readers, writers,
report review, restoration and delivery still need independent acceptance.

Before installation, verify separate native signers and a dedicated locked
partition. Verify the host records the seal at connection, blocks a duplicate
connection and holds partial or unanswered admissions for reconciliation.
Run the expiry scan before the first delayed terminal and confirm there is
no empty report, CRM transition or Analytics publication.
Race duplicate and conflicting claims on the actual store, test cutoff and
late settlement, compare the independent call identities and prove no other
effects. On uncertainty keep the adapter disconnected, preserve partial
claims and reconcile the deployment and call counters before any recovery.

The Development route controller requires the [CRM sandbox](https://www.zoho.com/crm/developer/docs/api/v8/access-refresh.html) pinned by both assisted Forms. Verify each managed Connection with a separate [organization read](https://www.zoho.com/crm/developer/docs/api/v8/get-org-data.html) before issuing any test. A previously connected credential or a historical production record cannot establish this binding. Keep the separate report sender diagnostic disabled. Its single-read scope does not cover sandbox qualification. These source checks leave telephone activation and the original Journey on hold.

Status: **the immutable source candidate now contains gateway, worker, and private Development route-control targets. Route control implements separate approval, activation, and rollback operations, provider-bounded version/state CAS with exact readback and audit recovery, CRM Blueprint readback, provider ownership verification, and telephony-disabled installation. It is not yet installed or read back. Historical Development parity for gateway and worker revision 288a93c remains valid only within its recorded scope; it does not prove the new target or current release. Production and live traffic remain dark.**

The complete visible `All Time` Jobs UI result, with `All Status` selected, displayed 15 rows, no pagination controls, and zero references to the canonical pools. Provider-complete all-history Job inventory remains unproven. Both canonical Function Job pools matched exact at 512 MB, while their function-target binding was unavailable from the inspected surfaces. All nine required Connections were Connected with their exact least-privilege scope sets, and the complete Cron inventory contained zero canonical references. A relative prior-24-hour access and application log query ran after the final disabled-Gateway readback and returned zero rows for all six canonical functions; its exact UTC bounds were not retained, and it does not prove exact all-history execution. Direct caller and webhook bindings remain unproven.

The preceding pool, Connection, log, and visible Job-history paragraph is historical 2026-08-27 route-continuation evidence, not a claim that those surfaces were freshly revalidated by either the e1da1bc predecessor packet or the 288a93c reconvergence packet. During these executions, the operator invoked no route, function, Job, or Cron; that statement applies to the historical route continuation and both definition-convergence packets within their separately recorded scopes.

This shared Zoho Catalyst package contains exactly three deployable functions:

- `revenue_desk_call_gateway` — Advanced I/O ingress.
- `revenue_desk_call_worker` — private Function Job target.
- `revenue_desk_route_control` — private Development-only Advanced I/O approval, activation, and rollback target.

The canonical source profile is `free_test/call_gap_monitor_v1`. Registered paid-service profiles `launch_v1`, `growth_v1`, and `scale_v1` remain disabled drafts and fail closed. The Development definition deployment and subsequent reconciliation do not authorize route invocation or further route mutation, a customer test, paid offer, Production traffic, migration, mail send, binding, Retell test, or Retell change.

## Minimized portal call candidates (offline, opt-in)

`queryClientPortalCallCandidates(store, config, clientId, deploymentId, asOfMs)`
in the gateway's `lib/reporting.js` reuses the existing canonical reporting
snapshot validation. It is a server-only preparation seam, not a portal endpoint
or a complete source receipt. The trusted store and server-supplied explicit
clock remain upstream responsibilities. No native adapter or deployment changes.

It checks the same deployment/configuration ownership, canonical integrity,
outcome, handled identities and notification reconciliation as the current report.
Every call, including unhandled attempts, must match the reviewed source revision
and have a valid source version. It bounds the returned population to 1,000 calls,
rejects a future source watermark, and emits frozen minimized rows only:
`callKey`, `clientId`, `deploymentId`, `configurationVersion`, `startedAt`,
`endedAt`, and `outcome`. The key reuses the canonical `callFact` transformation.
`configurationVersion` here means the **immutable configuration-version ID**, not
its display label. A future protected company-to-source binding must use that same
meaning. Null end times remain null. Rows sort by UTC start descending and key
ascending, independently of source order. Caller descriptions, identities,
transcripts, recordings, raw provider IDs and private report details are excluded.

The envelope contains schemaVersion, environment, observedAt, watermark,
sourceRevision, clientId, deploymentId, configurationVersion and items. It has
**no complete, snapshotId, organizationId or authorization fields** and cannot be
passed directly as Calls & Reports projection evidence. An empty result is not
proof of a complete empty source. The current store performs independent reads
without a terminal-page or consistent-snapshot protocol. A successful read, short
page, reconciled handled count or frozen output cannot prove completeness of
unhandled attempts or stability across reads. The array bound is post-read and
does not bound provider transport memory or latency.

Before producing an actual portal receipt, qualify bounded terminal reads and a
consistent source snapshot/watermark for the exact server-derived partition,
including configuration/deployment and notification dependencies. Independently
establish current company identity, operation grants and company-to-source binding.
Do not attach `complete: true` or invent snapshot identity to bypass those gates.
The candidate reader does not reauthorize after awaits and must never be exposed
directly to a client. Existing report/CSV and private draft APIs are unchanged.

Synthetic cases are retained in `test/client-call-details.test.js`, already part
of the gateway unit-test entrypoint. Rollback removes this opt-in export, its
candidate-only branch and tests; no records, permissions or live resources change.

## Noncharging raw usage evidence

Evidence fingerprints include the validated immutable route/correlation binding
without exposing those fields. Compare fingerprints only for the same `CALL_KEY`:
a changed binding is evidence to reconcile, never another call or charge. This
fingerprint format replaces the earlier fact-only digest, so recompute earlier
projections from their original rows before comparing across source revisions.
Schema-v2 rows with missing or malformed number hashes or coverage modes are held;
historical schema-v1 rows still cannot supply duration or billing authority.

`lib/raw-usage-evidence.js` in the gateway exports the pure
`projectRawUsageEvidence({ scope, rows, complete })` helper. Supply durable
`RevenueDeskCalls` rows and an explicit `environment`, `clientId`, `deploymentId`,
`configurationVersionId`, and `configurationVersion` scope. `complete: true` means
the caller proved the scoped read exhausted its pages; it does not prove that
internal accepted calls cover every Retell call. No reader, route, job, table or
ingestion change is installed by this helper.

The projection contains one entry per existing HMAC `CALL_KEY`, raw canonical
start/end and integer `durationMs`, canonical/projection versions, source revisions,
terminal/disconnection/engagement facts, a stable evidence fingerprint and holds.
Analysis changes do not create more duration. Conflicting immutable evidence is
held with no selected duration. Schema v1 remains unchanged with unsupported
duration represented as null; zero remains zero. Missing or malformed evidence is
held. Optional end/disconnection evidence may converge as the runtime already permits.
The allowlist excludes canonical JSON, caller details, transcript and recordings.
The fingerprint is a comparison digest, not an authentication or payment token.

All outputs have `billableMinutes: null`, `chargeMinor: null`, and
`billingAuthority: false`. There is no rounding, cross-period allocation, included
minutes, free/paid eligibility decision or pricing policy. Focused synthetic tests
live in `test/webhook-replay.test.js`, already selected by the offline runner and
canonical verifier. The next wiring step is a separately reviewed, read-only scoped
row adapter plus the orchestrator's [Billing link snapshot contract](../crm-billing-orchestrator/README.md#noncharging-billing-link-reconciliation).
These helpers are not operational Billing synchronization. Deployment, provider
completeness, effective historical mapping and any usage submission remain separate
work; reverting the helper/tests/docs is the containment path before wiring.

## Boundaries

`POST /retell/events` verifies the raw-body signature, validates and minimizes the envelope, durably claims one `provider_event` receipt, and conditionally submits `{ mode: "process_event", event_key }` to `RevenueDeskCallJobs` without business processing. Before the external submit, a compare-and-set transition to `Queued` places a private dispatch token in the existing receipt lease field; only that token owner may submit. This fences a timed-out original request from submitting again after a provider retry has won the race. A submit/readback ambiguity clears the dispatch token but remains `Queued`; HTTP replay never re-submits, and `retry_scan` directly processes the durable receipt. Both Retell ingress routes enforce an eight-second end-to-end response budget, leaving two seconds of margin under Retell's current ten-second webhook timeout; exhaustion returns a sanitized retryable 503 rather than claiming completion. Catalyst SDK operations are not cancellable, so delayed completion and provider retry converge through this dispatch fence, the durable receipt, processing lease, idempotency, and readback controls. The pinned `zcatalyst-sdk-node@3.4.0` adapter uses `app.jobScheduling().JOB.submitJob()` with `target_type=Function` and `target_name=revenue_desk_call_worker`; there is no REST fallback.

`POST /retell/inbound` must return synchronously. It verifies the request, resolves one active immutable configuration version, applies route/capacity gates, returns bounded variables, and durably records the minimized `Resolved` or `ConfigurationUnavailable` decision as an `inbound_resolution` receipt. It does not write calls, notifications, or Analytics facts.

`GET /internal/readiness` is authenticated and Development-only. It reads capped, provider-ordered pages of source-bound deployments and configuration versions, validates local source/environment/status/timestamp/reconciliation relationships, and reports whether either 100-row evidence page was capped. Traffic is reported enabled only when an eligible active row is present, the scan is not capped, and no incomplete terminal reconciliation evidence is visible. Exact approval/activation evidence remains enforced on the call path; level-triggered `retry_scan` owns exact Completed-artifact verification and repair so readiness never performs an unbounded per-deployment report walk. Production has no callable readiness exception.

The worker accepts only exact string parameters:

| Mode | Parameters | Work |
| --- | --- | --- |
| `process_event` | `mode`, `event_key` | Converge one provider receipt. |
| `retry_scan` | `mode` | Retry due provider receipts/notifications, reconcile bounded terminal deployments, and dispatch at most five durable CRM report summaries. |
| `rebuild_report` | `mode`, `deployment_id` | Reconcile a report and sanitized outbox facts. |
| `reconcile_deployment` | `mode`, `deployment_id` | Return deployment reconciliation evidence. |

Unknown modes, extra keys, non-string values, malformed keys, wrong project/pool identity, and Production fail before SDK or durable access.

The existing explicit `rebuild_report` and `reconcile_deployment` Jobs also support an activated free test stopped by the existing rollback control. The source requires the original completed rollback claim, its signed revoke decision, exact activation/Deal/journey/configuration binding, original stop reason/time and unchanged control state. A bare `Stopped` row cannot authorize a closeout. Pending admitted calls, provider receipts or notifications withhold final artifacts. After settlement, the same final-result outbox and exact CRM summary readback must reconcile before the held document callback runs. Catalyst stays `Stopped`/`Revoked` with reconciliation status `NotRequired`; CRM stays `Rolled Back`/`Closed Lost`. No new automatic Stopped scan, schedule, route activation or stop-state rewrite is introduced.

For an independently approved Development manual closeout, run the existing rebuild Job for the exact private deployment, let its existing CRM-summary operation reach authoritative readback, then run the existing reconcile Job. Repeating those Jobs reuses the same source artifacts; an ambiguous CRM write remains readback-only. Fresh source revisions still require a fresh report. Source tests cover zero calls, already-admitted late settlement, missing or altered rollback proof, duplicate reconciliation and preservation of terminal facts. Installation, authenticated invocation, original carrier restoration and any durable document destination remain separate acceptance gates.


## Environment and capability isolation

Development requires `DEPLOYMENT_ENVIRONMENT=development`, `DEPLOYMENT_MODE=active`, reviewed private configuration, exact table names, and an artifact-stamped `SOURCE_REVISION`. Runtime rows must match the active and approved configuration-version IDs, engagement, capability, environment, revision, binding, shared agent/version, coverage, approval receipt, activation receipt, activation time, and handled-call state. Status strings never substitute for durable authorization evidence.

Production uses only:

```text
DEPLOYMENT_ENVIRONMENT=production
DEPLOYMENT_MODE=dark
SOURCE_REVISION=<release-stamped-40-character-sha>
```

Every Production gateway path and worker invocation returns 503 before host parsing, Job Request inspection, SDK initialization, Data Store, Mail, or outbox access. Dark provisioning never authorizes activation.

## Durable contract

Five tables are canonical operational state:

1. `RevenueDeskDeployments` — number ownership, active configuration-version reference, nullable approval/activation receipt references, activation-time/capacity gates, and handled-call convergence. `ACTUAL_START_AT` and `EXPIRES_AT` stay null through approval and are set only after route-activation readback.
2. `RevenueDeskConfigurationVersions` — authoritative immutable configuration with engagement/capability attribution.
3. `RevenueDeskEventReceipts` — append-only `inbound_resolution`, `provider_event`, or `authorization_event` evidence; provider rows use the private lease field first as a dispatch fence and later as the processing lease, authorization rows bind the configuration, route, route readback, and related approval event, and `CALL_KEY` remains optional for non-provider evidence.
4. `RevenueDeskCalls` — canonical calls with immutable `CONFIGURATION_VERSION_ID`, label, `ENGAGEMENT_TYPE`, and `CAPABILITY_PROFILE`, repeated in canonical JSON integrity checks.
5. `RevenueDeskNotifications` — bounded dry-run or authorized Development email state with the same immutable attribution.

The sixth runtime-consumed table, `AnalyticsSyncOutbox`, is shared delivery infrastructure, not transactional authority. Completed calls and deployment/report reconciliation create sanitized additive-v2 facts with deterministic keys, hashes, opaque partitions, immutable `SOURCE_DATE_UTC`, and exact duplicate readback. A `final_test_result` fact is emitted only after the reconciled report has an authoritative terminal timestamp and reason; an in-progress report emits none. The dedicated `ANALYTICS_PARTITION_HMAC_SECRET` produces the same opaque client/deployment partitions across approved package-local producers without sharing the broader runtime event secret. Each v2 fact normalizes every payload timestamp through `Date.toISOString()` before canonical JSON and hashing. Its sole provider-enforced identity is the existing unique `OUTBOX_KEY`, derived as SHA-256 over the NUL-delimited `analytics-provider-version-v1` domain, record type, environment, client key, deployment key, record key, and normalized `SOURCE_MODIFIED_AT`; a same-watermark payload conflict fails closed through exact immutable readback and `PAYLOAD_HASH`. The v2 state column is `SYNC_STATUS` to avoid a case-insensitive collision with the live v1 `Status` column. All additive outbox columns remain physically nullable for legacy-row preservation and are enforced for v2 rows in code. Facts contain no phone, email, name, narrative, transcript, recording, audio, prompt, or raw provider payload. Analytics cannot reverse-write runtime state.

The seventh runtime-consumed table, `CRMBillingOperations`, is shared producer/consumer infrastructure owned by `crm_billing_orchestrator`. A terminal free-test report creates an encrypted, sanitized, revision-specific `sync_report_summary` row. New rows use schema/domain `sylvara.crm-report-summary.v2`, which explicitly permits a null workflow-failure total; the consumer retains read compatibility with v1 only when that legacy count is a non-null integer. The key binds environment, Deal, deployment, configuration, report schema, canonical call set, full canonical report revision, and action. `retry_scan` is the sole automatic caller: it sends the exact Deal ID and operation key to the existing orchestrator route with Catalyst `ZCFKEY` and a separate report-only header credential, applies one end-to-end timeout and bounded JSON response, then requires the row at `STATUS=completed` with `LAST_OUTCOME=report_summary_readback_confirmed`. Pending or ambiguous CRM state keeps deployment reconciliation and readiness pending. Workflow-failure, bookable-opportunity, and office-follow-up totals remain null through the report when privacy minimization or missing provider fields withhold the underlying evidence; erased or absent evidence is never represented as zero. The worker never writes CRM `Stage`, `Results_Review_At`, paid acceptance, or Billing state.

An unmatched `Resolved` inbound receipt is never aged into a no-call conclusion. If Catalyst durably resolves a request after the eight-second response deadline, Retell may have received only the retryable 503 and used its number-bound fallback without the returned correlation metadata. Because the inbound request has no provider call identifier and Retell does not publish an authoritative retry-spacing or failed-call-absence receipt, terminal reporting remains `AwaitingSettlement`; no final Analytics fact or CRM report operation is created. Live ingress therefore remains dark until the separately scoped Retell task supplies and verifies an authoritative provider-readback reconciliation contract. A timer may escalate this state but must not complete it.

[`config/datastore-schema.json`](config/datastore-schema.json) remains an activation contract, not live authorization. Full-table pagination confirms 35 retained tables, 466 aggregate rows, and complete zero/nonzero classification; this does not authorize migration or deletion. On 2026-08-28, the gateway and worker definitions converged at revision `288a93c7773acaf82fab277702e6b4e3d7354564` with Node 24, 256 MB, exact configuration, and Catalyst archive pullback parity by path set and file content. The gateway's exact 31-variable private map read back with deployment mode active while Gateway ingress remained disabled. The worker's complete 28-variable Development map read back with dry-run notification. Neither function nor the worker Job was invoked, so runtime behavior remains unproven.

The earlier API Gateway execution began from zero routes, created and independently read back only `RETELL_INBOUND`, then stopped on provider modal-flow drift and restored Gateway to disabled. That exact one-route state is historical, not current. Under a separate consumed creation approval, `RETELL_EVENTS` was created and immediately contained when exact readback exposed one duplicate separator in its target endpoint. A separate single-use remediation approval corrected only that defect, independently read back the exact route, restored Gateway to disabled, and established the exact two-route prestate; both approvals were exhausted and are not reusable. A fresh ten-route continuation approval then created the remaining routes serially and established exact twelve-route parity without deleting or recreating an existing route. That continuation approval is also consumed.

The operator used the historical route configuration actions without invoking a route or function. API Gateway remains independently confirmed disabled and fail-closed; its latest disabled readback returned no route payload and therefore did not revalidate route parity. The complete visible `All Time` Jobs UI result remains bounded historical evidence, not provider-complete all-history inventory. Both canonical Function Job pools are present, but no inspected surface proves their function-target binding. Earlier readback recorded all nine required Connections with exact least-privilege scopes; the latest release packet did not revalidate them. The complete current Cron inventory contains zero canonical references. Earlier bounded log evidence does not prove exact all-history execution. Direct caller and webhook bindings remain unproven. During the historical e1da1bc convergence, the operator invoked no route, function, Job, or Cron and performed no Retell-provider or agent test, call, simulation, publish, phone-route, other provider-side change, customer action, or Production action; the 288a93c reconvergence preserved the same boundary. Migration, reconciliation, synthetic acceptance, and rollback acceptance remain mandatory, and live ingress stays dark until the separately scoped Retell task. The historical [execution record](../evidence/free-revenue-leak-test-development-packet-a-execution-2026-08-26.json), [ADR 0008](../../../docs/adr/0008-single-key-analytics-outbox-fence.md), sanitized [Packet A resolution evidence](../evidence/free-revenue-leak-test-development-packet-a-resolution-2026-08-26.json), [six-function Development deployment evidence](../evidence/free-revenue-leak-test-development-six-function-deployment-2026-08-27.json), [twelve-route continuation evidence](../evidence/free-revenue-leak-test-development-route-continuation-2026-08-27.json), [historical PR-head convergence evidence](../evidence/free-revenue-leak-test-development-pr-head-convergence-2026-08-28.json), and [current convergence evidence](../evidence/free-revenue-leak-test-development-pr-head-convergence-2026-08-28-288a93c.json) preserve their bounded conclusions.

The 288a93c deployment reconfirmed the required consumer-first six-function upload order. Runtime consumer compatibility remains a separate release gate: the operator did not invoke the Development compatibility probe because no verified private Advanced I/O invocation channel was available. A later scoped synthetic proof must show that the consumer accepts a v2 null workflow-failure total and still validates a retained v1 non-null row; do not use a real Deal or Retell traffic. Keep the gateway and retry trigger dark until compatibility readback passes. This ordering remains mandatory because an older v1-only consumer correctly rejects a v2 payload and would leave terminal reconciliation pending.

[`config/retry-job.json`](config/retry-job.json) is the provider-native Development contract for the disabled `RevenueDeskRetry1m` Cron. It binds only the private `RevenueDeskCallJobs` Function pool and `revenue_desk_call_worker` target, supplies only `{ "mode": "retry_scan" }`, and sets provider retries to zero. Provisioning remains blocked until a fresh pre-defined inventory proves one complete untruncated array, every item exposes a lossless ID/name/execution-type/status, pagination behavior is known, and a separate all-execution-type check excludes same-name collisions. An empty pre-defined list alone never proves absence. Exact comparison then requires the singular get-by-ID call and a lossless Cron-ID projection plus the documented numeric schedule/retry normalization.

The installed Changes connector advertises a full Cron body for status changes, while the official provider operation is status-only. Do not discover the accepted shape by mutation. Exact classification exhaustively buckets every advertised schedule, end, notification, request, header, URL, retry, provider-identity, and metadata field; canonical-absent fields must be literally absent, and nulls, empty values, defaults, unknown keys, or unproven absence fail closed. The current full-body templates are not execution-ready until read-only evidence proves status-only/nonreplacement semantics, and they must never be applied to a drifted or duplicate predecessor. Without a proven safe status-only shape, keep the worker mode dark, preserve those predecessor definitions, mark Cron containment unproven, and stop. A Cron create/resource `data.id`, persisted Job-definition or `cron_detail.jobId`, or pool/target/function identifier is not a submitted execution Job ID. Terminal canary evidence must bind the exact lossless manual-submit `data.job_id` through the get-by-ID request/response and bind `source_type=Cron` plus the exact source Cron ID, name, and `pre-defined` execution type; pool/target/params/time matching is insufficient. The contract does not authorize a live write or activation. Its dark-worker containment canary remains blocked until the provider exposes a lossless Job-to-execution identifier binding and callable execution-scoped log readback; it would not prove `retry_scan` business behavior. Conditional rollback deletion additionally needs fresh exact authority, permanently destroys Cron history, is never retried after ambiguity, and succeeds only after complete name/ID inventory absence plus shape-proven get-by-ID not-found readback.

### Held local draft reconciliation

The existing `Completed` deployment scan can invoke a trusted
`terminalDraftReconcilerFactory` supplied when constructing the worker. Its
default is `null`; no Job parameter or environment switch enables it. The
Analytics-owned [local reporting implementation](../revenue-desk-analytics/LOCAL-REPORTING-V1.md)
validates all three reconciled partitions and canonical call details, then
prepares an owner-review draft. Incomplete evidence waits; a failed generation
retries on the next fair completed-deployment scan without resending completed
CRM or Analytics work. Callback errors are sanitized, and cancellation prevents
a late callback from writing a draft after the bounded worker timeout.

Synthetic tests compose the actual worker, runtime, Analytics service and local
renderer. The provider's complete-partition reader, approved durable destination,
deployment construction and live acceptance remain unbound. This source path
does not authorize upload or customer delivery.

## Private approval, activation, and rollback control

The control Host guard accepts only the configured Development hostname, matched
case-insensitively, with either no port or exactly `:443`. This bounded transport
correction handles Catalyst retaining HTTPS's default port without trusting a
forwarded host or accepting another authority. Header cardinality/type checks,
the protected caller credential, project digest, environment, SDK consistency,
and method/path restrictions remain unchanged and precede business side effects.
The configured hostname and configuration digest do not change. Offline
regressions cover both accepted forms, rejected variants, and pre-provider
Journey-core dispatch; an immutable Development deployment and native approval
readback remain separate acceptance gates. Roll back to the prior artifact to
restore the fail-closed rejection; do not relax configuration or reuse a consumed
diagnostic allocation. No dependency, recurring cost, or Retell scope is added.

The `free-test-journey-core-v1` path validates CRM record reads against the stored
`Entry_Offer` value `Free 7-Day Missed-Call`, not the `7-Day Revenue Leak Test`
display/workflow label. Its synthetic fixture uses that stored value; regression
coverage rejects the display label, unrelated values, and missing values before
any control receipt or CRM write. This changes no CRM picklist, workflow criteria,
or full-automation contract. Approval replay after blocked activation and
idempotent rollback remain separate from provider execution. Passing these local
checks does not prove live Form 2 submission or internal approval acceptance.

`revenue_desk_route_control` exposes exactly three authenticated Development `POST` operations: approve configuration, activate free test, and stop or roll back free test. It uses the shared evaluators in [`lib/approval-control.js`](functions/revenue_desk_call_gateway/lib/approval-control.js), while keeping operator controls off the Retell gateway. Every command binds Deal, journey, deployment, configuration, idempotency identity, and rollback reason where applicable. Prepared receipts recover exact CAS poststate after interruption; command drift conflicts. Approval moves only to `Scheduled`; activation requires the exact approval plus fresh authoritative route readback; rollback stops Catalyst before provider unbinding and preserves all evidence.

`RETELL_ROUTE_MODE=disabled` is the install-safe default. It requires no Retell number or Connection, activation fails with `ISOLATED_RETELL_TEST_NUMBER_REQUIRED`, and rollback returns the approved manual instructions. `isolated_test` additionally requires the exact test number, shared agent/version, Development webhook, and Retell Connection. Rollback performs no PATCH unless fresh readback proves the `ZZZ SYNTHETIC` number belongs to the exact deployment and route. Neither mode publishes an agent, buys a number, calls, sends SMS, or permits Production.

The exact prestate, mutation predicates, readback, ambiguity, invalidation, containment, rollback, and legacy retirement rules are in [`route-approval-control-plane-runbook.md`](route-approval-control-plane-runbook.md). Legacy deletion and activation remain blocked until the legacy source export, dependency map, and live route/Job/webhook/caller binding proof are reconciled. The legacy boundary remains stopped but recoverable; legacy status or receipt rows are historical/quarantine evidence and never authorize a canonical route.

## Release artifact and migration gates

The checkout contains an unbuilt revision sentinel; an environment SHA alone cannot claim parity. Build a separate release tree after selecting final main:

```powershell
node scripts/build-release.js --revision <40-character-final-main-sha> --output <new-release-directory>
```

The builder accepts only the exact clean checked-out Git `HEAD`, reads the deployable allowlist from that commit's blobs, refuses existing or in-repository output, rejects non-regular paths, stamps only an atomic outside-repository artifact, validates the exact three targets and linked local dependencies, and writes deterministic hashes in `release-manifest.json`. Materialize dependencies only in that staged tree. Never deploy the mutable or unstamped checkout.

Build before loading the Controller entrypoint. Its HTTPS bootstrap is packaged under its own `reporting/revenue-desk-analytics` tree and must initialize before application imports; the unbuilt source entrypoint deliberately has no sibling-checkout fallback. The closed reporting library list includes both `report-https-bootstrap` and `report-successor-physical`. Verify the materialized Controller archive with its locked SDK and local gateway dependency, including source stamps, exact member hashes, bootstrap continuity and offline entrypoint loading. Retain deterministic ZIP metadata and compare independently rebuilt archive bytes before release review. Packaging does not establish AdvancedIO runtime or managed-context acceptance.

The worker artifact also contains the allowlisted Analytics report tools, contracts and libraries under `reporting/revenue-desk-analytics`. Both source-revision modules are stamped from the same release commit. Its small runtime import bridges resolve the worker's one materialized `revenue_desk_call_gateway` package; they never copy the reporting trust module or fall back to a sibling checkout. The manifest records the original source path/hash and final artifact hash, including generated bridges. The trusted `lib/terminal-draft-composition.js` export is packaged for later approved application composition; `index.js` still leaves the report factory unbound. The release test extracts a self-contained worker archive outside the checkout and exercises canonical evidence through the actual worker, assembler and renderer.

A reporting-only source revision is not approval to replace a separately installed authentication change. A deployment proposal must identify a separately reviewed composed artifact that preserves that behavior and its exact source provenance. This builder neither imports another branch automatically nor authorizes merging its pull request, installing the artifact, binding the factory, or enabling a schedule.

For a separately reviewed auth-preserving candidate, use `scripts/compose-reporting-artifact.js` with the exact reporting/auth commit SHAs and runtime/CRM artifact roots from the reporting revision. It requires clean reporting `HEAD`, the auth commit's single common-base parent, no reporting edits to the five fixed auth paths, and exact base-artifact source bytes. It preserves the CRM artifact's existing protected proof stamp without reading credentials or recomputing that stamp. No source checkout, input artifact, branch or pull request is changed.

If the reviewed CRM artifact comes from an older revision, first use the helper's `--prepare-crm-base` mode. It verifies every allowlisted source file in that artifact against the explicitly selected proof-source commit, exports fresh reporting Git blobs, and carries forward only the existing opaque Development proof value. It copies no old auth code or dependencies. The new `crm-source-base-manifest.json` records both revisions and source/output hashes without the proof value; retain it in the private packet with the immutable proof-source artifact. This is a held source base, not renewed live binding acceptance. It needs no protected credential input, HMAC recomputation, install or network call, and refuses a dirty reporting checkout.

```text
node scripts/compose-reporting-artifact.js --reporting-revision <reporting-sha> --auth-revision <auth-sha> --runtime-artifact <absolute-runtime-root> --crm-artifact <absolute-crm-root> --output <new-absolute-outside-repository-root>
```

The new `composition-manifest.json` identifies the common base, reporting and auth revisions, exact selected blobs, source hashes and output hashes. The original runtime manifest is retained under `provenance/` and cannot be presented as final composed parity. Source-revision stamps still identify the reporting base; the explicit composition manifest is required to identify all shipped source. The output is a held **source** candidate: materialize reviewed dependencies afterward, with the auth-overlay gateway copied into the worker/control packages, then rehash and independently verify the complete archive. The helper performs no install, provider request, protected-input read, factory binding or deployment. A standard single-revision release approval cannot silently approve this two-revision candidate.

`release-builder.test.js` covers deterministic reporting packaging and synthetic composition drift/rejection. To qualify a specific already available auth revision locally, set the nonsecret `SYLVARA_AUTH_COMPOSITION_TEST_REVISION` to its full SHA and run the extracted-worker test. That mode exercises the selected application's auth configuration and producer against its matching CRM consumer, then executes the actual reporting/durable composition. Ordinary CI does not depend on an unmerged external PR/ref; it does not claim that separate revision was qualified.

From the repository root, the source packaging and qualification commands are:

```powershell
node src/zoho-catalyst/revenue-desk-call-runtime/scripts/build-release.js --revision <reporting-sha> --output <new-absolute-runtime-root>
node src/zoho-catalyst/revenue-desk-call-runtime/scripts/compose-reporting-artifact.js --prepare-crm-base --reporting-revision <reporting-sha> --proof-source-revision <reviewed-crm-source-sha> --proof-artifact <absolute-reviewed-crm-root> --output <new-absolute-reporting-crm-root>
node src/zoho-catalyst/revenue-desk-call-runtime/scripts/compose-reporting-artifact.js --reporting-revision <reporting-sha> --auth-revision <auth-sha> --runtime-artifact <absolute-runtime-root> --crm-artifact <absolute-reporting-crm-root> --output <new-absolute-composed-root>
$env:SYLVARA_AUTH_COMPOSITION_TEST_REVISION = '<auth-sha>'
node --test --test-name-pattern 'extracted worker archive' src/zoho-catalyst/revenue-desk-call-runtime/functions/revenue_desk_call_gateway/test/release-builder.test.js
Remove-Item Env:SYLVARA_AUTH_COMPOSITION_TEST_REVISION
```

For the composed candidate's `runtime` and `crm` projects, materialize dependencies **only from an already verified local dependency directory**. The following bounded Node script checks the exact lockfile versions, refuses existing target `node_modules`, dereferences source junctions into ordinary files, and copies the overlaid gateway into both consumers. It runs no package-manager or lifecycle script and cannot download a missing package. Use explicit absolute reviewed paths; failure leaves an incomplete candidate held for inspection, never permission to overwrite it.

```powershell
$runtimeArtifact = '<absolute-composed-root>\runtime'
$crmArtifact = '<absolute-composed-root>\crm'
$reviewedDependencies = '<absolute-verified-node_modules-root>'
@'
const fs = require('node:fs');
const path = require('node:path');
const [runtime, crm, dependencies] = process.argv.slice(2).map(value => fs.realpathSync(value));
const targets = ['revenue_desk_call_gateway', 'revenue_desk_route_control', 'revenue_desk_call_worker']
  .map(name => path.join(runtime, 'functions', name));
targets.push(path.join(crm, 'functions', 'crm_billing_orchestrator'));
const names = ['agent-base', 'debug', 'https-proxy-agent', 'ms', 'zcatalyst-sdk-node'];
for (const target of targets) {
  if (fs.existsSync(path.join(target, 'node_modules'))) throw new Error('Target dependencies already exist');
  const lock = JSON.parse(fs.readFileSync(path.join(target, 'package-lock.json')));
  for (const name of names) {
    const installed = JSON.parse(fs.readFileSync(path.join(dependencies, name, 'package.json')));
    if (installed.version !== lock.packages[`node_modules/${name}`]?.version) throw new Error('Dependency version mismatch');
  }
}
for (const target of targets) {
  const modules = path.join(target, 'node_modules');
  fs.mkdirSync(modules);
  for (const name of names) fs.cpSync(path.join(dependencies, name), path.join(modules, name),
    { recursive: true, dereference: true, force: false, errorOnExist: true });
  if (['revenue_desk_route_control', 'revenue_desk_call_worker'].includes(path.basename(target))) {
    const core = path.join(modules, 'revenue_desk_call_gateway');
    fs.mkdirSync(core);
    for (const name of ['index.js', 'package.json', 'lib', 'contracts']) {
      fs.cpSync(path.join(runtime, 'functions', 'revenue_desk_call_gateway', name), path.join(core, name),
        { recursive: true, dereference: true, force: false, errorOnExist: true });
    }
  }
}
'@ | node - $runtimeArtifact $crmArtifact $reviewedDependencies
```

After materialization, hash each complete project with the existing strict tree hasher (which rejects links) and preserve the results in the private packet **outside** the hashed projects. Record the compressed archive's separate SHA-256, extract it into a new outside-repository directory, and require exact tree digest/file-count equality before considering provider readback. The composition manifest describes source provenance; these post-materialization digests describe the actual archives. Neither authorizes installation.

```powershell
node -e "const h=require('./src/zoho-catalyst/revenue-desk-release/lib/release-manifest').hashArtifact; console.log(JSON.stringify(h(process.argv[1])))" $runtimeArtifact
node -e "const h=require('./src/zoho-catalyst/revenue-desk-release/lib/release-manifest').hashArtifact; console.log(JSON.stringify(h(process.argv[1])))" $crmArtifact
Get-FileHash -Algorithm SHA256 -LiteralPath '<absolute-final-archive-path>'
```

Observed Development counts require preservation: `FreeTestDeployments=3`, `FreeTestCalls=30`, `FreeTestNotifications=6`, `FreeTestRetellEventReceipts=39`, plus nonempty generic resolver/call/Analytics tables. No deletion, rename, truncate, in-place rewrite, or cutover is safe. A future one-way migration must preserve keys, environment/engagement ownership, configuration-version IDs, receipt kinds/idempotency, call attribution, notifications, authorization chains, handled counts, and outbox lineage, then prove counts, per-partition keyed digests, samples, every conflict, rollback, and a recovery window.

## Verification

```powershell
cd functions/revenue_desk_call_gateway
npm ci --ignore-scripts
npm run ci

cd ../revenue_desk_call_worker
npm ci --ignore-scripts --install-links
npm run ci

cd ../revenue_desk_route_control
npm ci --ignore-scripts --install-links
npm run ci
```

Tests cover the SDK Job payload/readback, fast durable ingress, the exact three gateway routes and four worker modes, replay/reordering, inbound audit, tenant/configuration/capability isolation, approval-versus-activation timing, receipt/readback invalidation, call limits, minimized notifications/outbox facts, report reconciliation, source-stamp mismatch, isolated release building, and no-access Production dark containment.

No live call, route invocation, further Catalyst route mutation, Retell-provider or agent change, provider-side phone or route change, migration, deletion, Production access, real mail, CRM write, Analytics reverse-write, booking, dispatch, transfer, quote, payment, SMS, outbound communication, private ID, or secret is authorized or included.

The auth-preserving composer permits one reviewed overlap: the exact pinned additive report-delivery controller branch. Removing that branch must reproduce merge-base bytes exactly; all selected authentication bytes remain unchanged outside its unique insertion. Altered branches, ambiguous anchors and all other overlaps fail closed. The private composition manifest records both input revisions/hashes, the addition hash and derived output hash; this remains a two-revision held artifact, never single-revision parity.
