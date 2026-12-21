# Revenue Desk · Telnyx and Zoho qualification sequence

**Scope as of December 21, 2026.** This is an engineering candidate. The
[release contract](../product/free-revenue-leak-test-release-contract.md)
controls release acceptance. No resource removal, provider action, customer
traffic or financial effect is enabled by this document.

## v0.4 · Independent demonstration

**Keep the telephone route off.** The current inbound interface cannot
establish two required facts on its own. Review the [carrier evidence](#carrier-evidence-before-a-direct-call)
before ordering a number, authorizing credentials or deploying a listener.
The isolated tablet can still prepare and stop a practice visit.

Use a dedicated inbound Call Control application and one isolated demo
assistant derived from the shared receptionist template. Pass the approved
business details at the start of each conversation. Keep demo identities,
storage, routing, recipients and evidence separate from free and paid service.
The historical provider implementation is available for independent review.
Automatic provider fallback is disabled.

| Step | Required observation | Stop or recovery |
| --- | --- | --- |
| Prepare | Authenticated operator, approved caller and line, one expiring visit and frozen company selection | Reject stale or competing assignments. Revoke the prior tablet session on handoff. |
| Response times | [Independent timing review](#verify-response-times) of the first command, each event response and the intake tool on the pinned route | Withhold the visit on an unknown deadline, inadequate margin or changed approval. Preserve spent commands. |
| Answer | Independent route and version readback, no default agent, complete static notice, fresh positive keypad input, media isolation and current consent | Refuse early, repeated, ambiguous or absent consent. End the call and verify the physical leg closed. |
| Caller hangs up before notice | After the answer command is verified, record one signed hangup on the exact reserved leg. Restart and replay the same event. Confirm a delayed answer cannot start playback. | A stop flag alone cannot prove a hangup. Hold missing answer evidence and conflicting observations. Expect no AI, request or message. |
| Converse | One session, leg, control identity and approved conversation. The tool records only reviewed fields after a final readback. | Stop on drift or withdrawal. Suppress incomplete or conflicting requests. |
| Settle | Independently confirmed callback, normal terminal evidence, measured duration and one durable service request | Join delayed evidence to the original visit. Hold unknown results for reconciliation. |
| Notify | One exclusive claim for an eligible request, controlled submission and matching independent inbox evidence | Never automatically resend. Keep acceptance, delivery, office acknowledgment and follow-up separate. |
| Present | One protected tablet result and separate illustrative report | No prior visits, provider references or administrative actions in the viewer. Expire access. |

Before installation, resolve account eligibility, direct inbound use, conditional
forwarding and transfer terms separately. Obtain written answers on media
handling, press history, release locking, independent callback evidence,
model access, retention, costs and hard limits. Keep commercial and provider
records outside Git. Direct demonstration approval covers only the approved
tester and route.

The [demo source](../../src/zoho-catalyst/revenue-desk-call-runtime/sales-demo/README.md)
accepts injected clients and uses a local telephone journal. The Development
tablet has private Hosted Authentication and durable operator visits.
The telephone host still needs raw webhook ingress, shared durable call and
event state, revocation, an independent call index, an
authorized confirmation path and a scheduled disconnect monitor.
The [independent monitor](../../src/zoho-catalyst/revenue-desk-call-runtime/sales-demo/README.md#independent-call-monitor)
and [linked display](../../src/zoho-catalyst/revenue-desk-call-runtime/sales-demo/README.md#connecting-the-display)
have optional Development source. Neither is evidence of installation.
Verify simultaneous Job capacity, peak request rates, total costs and a
carrier cutoff independent of both Jobs before connecting a call. Qualify
the unique inserts with independent contenders, readback and one observed
business effect. Exercise a lost reply, worker restart, delayed callbacks,
missed webhooks and immediate containment on the actual host. Do not promote
the local SQLite journal or sample clients. A sealed association selects one
approved telephone visit for the exact operator revision. The installed
operator alone cannot grant permission, process webhooks or send a message.
Keep the [release register](revenue-desk-current-state.md) current after each verified change.

Run the repository verifier and the paid-agent acceptance harness separately.
For device acceptance, time preparation, hang-up to visible request and
hang-up to inbox arrival. Repeat with distinct fictional companies on the
same deployment. Verify all negative cases and restore prestate. A separate
review must cover the actual prospect setting before any prospect call.

### Verify response times

Read the dedicated [Call Control application](https://developers.telnyx.com/api-reference/call-control-applications/retrieve-a-call-control-application)
under the same account and revision as the rest of the route. Keep the
following clocks separate.

| Clock | Evidence to retain privately |
| --- | --- |
| First command | Enabled timer and explicit `first_command_timeout_secs`. Confirm when the inbound countdown starts and ends on this route. Measure delivery through carrier acceptance of the answer. |
| Voice events | Explicit `webhook_timeout_secs` and the actual delivery and redelivery policy. Measure from each event delivery through the provider observing the HTTP reply, including worker pickup when required. |
| Assistant tool | Verify [tool-level `timeout_ms`](https://github.com/team-telnyx/telnyx-python/blob/master/src/telnyx/types/ai/webhook_tool_param.py#L116-L126) on the current and pinned assistant. Check the effective synchronous reply deadline independently. Do not assume the tool follows Voice event retries. |
| Physical call | Verify the independent monitor, actual disconnect and hard carrier cutoff separately. A callback timer cannot establish any of these. |

Before a first isolated call, review conservative end-to-end budgets
with margin for startup, network, storage, scheduling and response transit.
Require explicit positive timers. A [nullable setting](https://developers.telnyx.com/api-reference/call-control-applications/create-a-call-control-application)
or an example from the API cannot establish the effective window. Record
the approved budgets in the private [route review](../../src/zoho-catalyst/revenue-desk-call-runtime/sales-demo/README.md#catalyst-callback-qualification).
Never derive a timing approval from a local fixture.

During separately approved qualification compare cold, warm and concurrent
delivery on the same release. Record elapsed times and outcomes without
retaining payloads, headers or caller details. Confirm a delayed reply
cannot create another command, request or send. Hold on a missed budget
or unknown timing. Do not lengthen a call, acknowledge unfinished work
or enable fallback to make a test pass.

### Carrier evidence before a direct call

Two requirements in the [release contract](../product/free-revenue-leak-test-release-contract.json)
remain open after reviewing the public interface on December 21.

1. **Key release.** A [digit event](https://developers.telnyx.com/api-reference/callbacks/call-dtmf-received)
   reports an occurrence. Neither the [streaming event](https://developers.telnyx.com/docs/voice/programmable-voice/media-streaming)
   nor the end of a [Gather](https://developers.telnyx.com/api-reference/callbacks/call-gather-ended)
   proves the physical key was released. [Canceling a collection](https://developers.telnyx.com/api-reference/call-commands/gather-stop)
   can itself end it. Never use the event time, the next event or a
   timer to supply the missing release. A carrier can also relay a
   [fixed-duration tone](https://developer.vonage.com/en/voice/voice-api/concepts/websockets).
2. **Release lock.** [Call Control start](https://developers.telnyx.com/api-reference/call-commands/start-ai-assistant)
   selects an assistant by ID. The version parameter for an
   [outbound AI call](https://developers.telnyx.com/api-reference/texml-rest-commands/initiate-an-outbound-ai-call)
   does not apply to the original inbound leg. [Conversation metadata](https://developers.telnyx.com/api-reference/conversations/list-conversations)
   can corroborate the served version after startup. A live
   configuration read or a matching version after startup cannot
   exclude changes between inspection and the first audio.

Hold both admission and the later free-test readiness decision. A revised
control needs a separate review and decision. Preserve the existing
defaults, disabled fallback and original telephone handling.

For an authorized internal test, compare the signed callbacks with the
[carrier event history](https://github.com/team-telnyx/telnyx-node/blob/master/src/resources/call-events.ts)
for exactly the same call session and leg. Check each command and event
in carrier time. Reject any early media command, gap, conflict or
unfinished page. Raw metadata can include private data. Retain only the
reviewed, minimized result. A quiet timeline cannot attest to internal
carrier processing. Verify those controls independently before testing.

| Control | What the public interface supports | What must be proved on the approved route |
| --- | --- | --- |
| Account | [Trial](https://developers.telnyx.com/docs/account-setup/levels-and-capabilities/trial) restricts incoming callers and call length. [Paid](https://developers.telnyx.com/docs/account-setup/levels-and-capabilities/paid) still lists an automatic announcement for playback. [Verified](https://developers.telnyx.com/docs/account-setup/account-upgrade) removes the announcement. | Check the exact account, eligibility, announcement order and final audio. A pricing plan alone cannot establish access. Do not upgrade for diagnostics. |
| Media | [Attach an assistant](https://developers.telnyx.com/docs/voice/programmable-voice/ai-assistant-start) supports a separate start on an active call. Supplying an assistant on Answer can begin preparation before pickup. | Answer without any assistant, transcription, streaming or recording. Require an approved notice asset and matching [completed playback](https://developers.telnyx.com/api-reference/callbacks/call-playback-ended). Verify what is sampled, buffered or forwarded before and after consent. |
| Consent | [Gather](https://developers.telnyx.com/api-reference/call-commands/gather) documents a caller-specified gather reference. The [callback example](https://developers.telnyx.com/api-reference/callbacks/call-gather-ended) omits it. [Digit events](https://developers.telnyx.com/api-reference/callbacks/call-dtmf-received) show one digit. | Collect all valid symbols, disable the terminator and allow room for a repeat. Verify a single fresh affirmative press, release, no earlier or buffered input, complete history and exact reference. Test timeout, repeat and out-of-order events. Missing evidence holds. No timestamp inferred from webhook arrival. |
| Release | [Assistant start](https://developers.telnyx.com/api-reference/call-commands/start-ai-assistant) selects an ID plus variables. [Traffic splits](https://developers.telnyx.com/api-reference/assistants/get-canary-deploy) and [editable versions](https://developers.telnyx.com/api-reference/assistants/update-a-specific-assistant-version) require separate checks. | Require a pinned deployment and independent change exclusion throughout the call. Reconcile the start reply with the [created event](https://developers.telnyx.com/api-reference/callbacks/call-conversation-created). Require observed model and revision. Never inject an undocumented version selector. |
| Intake | [Signed tool calls](https://developers.telnyx.com/docs/edge-compute/guides/ai-assistant-backend) and [preset fields](https://developers.telnyx.com/docs/inference/ai-assistants/preset-webhook-parameters) bind raw bytes and an opaque call reference. | Require both signature and managed authorization. A model response cannot confirm the corrected number. A separate same-leg readback and fresh keypad confirmation is a design candidate only. It requires a bounded phase, a distinct gather and a receipt bound to the final number before hangup. Current code ends the call when the assistant ends. |
| Privacy | [Retention controls](https://developers.telnyx.com/docs/inference/data-residency) leave live webhook data unredacted and can retain tool responses. [Quality records](https://developers.telnyx.com/docs/inference/ai-insights/call-quality) require conversation retention. | Disable retention, recording and history delivery separately. Require stored response redaction and return an opaque result. Test the independent call lookup, release and measured duration with retention off. Never enable retention to obtain a missing receipt. |
| Disconnect | [Application limits](https://developers.telnyx.com/api-reference/call-control-applications/retrieve-a-call-control-application) support one inbound channel. The assistant timer can leave a billable call connected. | Require one claimed [hangup](https://developers.telnyx.com/api-reference/call-commands/hangup-call), signed terminal event, independent status and active-list reconciliation. Prove a provider-enforced cutoff when the controller and monitor are both down. Neither concurrency nor an outbound spending limit bounds this duration. |

**Before allocating a trial number.** Resolve the two open requirements
first. The [trial limits](https://developers.telnyx.com/docs/account-setup/levels-and-capabilities/trial)
allow one local number over the trial lifetime. It cannot be ported out and
can be reclaimed within 30 days. Check inbound eligibility for the one
verified caller before ordering. An empty outbound Caller ID list alone
cannot establish that eligibility. Include the automatic announcement in
the timing and cost review. On separate authorized calls press a digit
during that announcement and during the Sylvara notice. Neither can count
as consent, even if a later gather reports success. A published ten-minute
limit does not prove the shorter cutoff required by an approved call.
Do not reserve a number, spend trial credit or upgrade for discovery.

**Alternatives reviewed.** A final [TeXML assistant](https://developers.telnyx.com/docs/voice/programmable-voice/texml-verbs/aiassistant)
with no continuation can end the call when the assistant stops. Its
[Gather](https://developers.telnyx.com/docs/voice/programmable-voice/texml-verbs/gather)
does not document the required key history or a release selector. A separate
SIP media service would introduce another pre-consent media handler. Keep
both off. A revised consent design requires explicit approval and review.

Before any test check the applicable [terms](https://telnyx.com/terms-and-conditions-of-service)
for security processing, traffic eligibility and deliberately short calls.
Classify direct inbound, contractor-forwarded terminating calls and onward
transfers separately. Obtain a signed exception if required. Use the existing
explicit model allowlist and [voice verification list](https://developers.telnyx.com/docs/voice/conversational-ai/quickstart)
to select a reviewed native candidate. Keep account terms and costs private.
Any remaining ambiguity stops only the affected route.

## v0.5 · One continuous assisted journey

Continue the existing CRM and Forms flow. Resolve the original converted
Deal directly and reconcile prior link issuance before any new effect.
Bind the signed entry, signer, approved scope, consumed OTP and native audit
to a revocable authorization. Require separate approval of the residual CRM
permissions for the private single-use writer. Verify the frozen preimage,
exact allowed changes, conditional update, automation suppression and full
readback. Keep staging inactive until the separate activation decision.

Start with After Hours Only. Verify the originating provider and immediate
restoration independently. Enforce the existing test clock and connected-call
cutoff, settle in-flight calls and reconcile any overshoot. Verify each
additional forwarding mode independently. A test may close without a paid
subscription.

### Catalyst to Analytics

Catalyst is the operational source. CRM supplies relationship, lifecycle and
verified business outcomes. The [reporting model](../../src/zoho-catalyst/revenue-desk-analytics/config/analytics-model-contract.json)
and [validated fact fields](../../src/zoho-catalyst/revenue-desk-analytics/functions/analytics_sync/lib/facts.js)
govern the reporting copy.

1. Keep synthetic demo snapshots local to the operator. Never map a demo to
   a commercial engagement or count it toward a contractor's results.
2. Before a customer sync, pin the environment, exact workspace, tables,
   matching keys, approved schema revision and access. Compare every field
   and type with the contract. Reconcile each query, report, filter, dashboard,
   shared audience and refresh owner. A matching display title is insufficient.
3. For a separately authorized commercial journey, reuse the existing outbox,
   checkpoint and reconciliation code. Validate sanitized deployment, call,
   daily metric, final test result and conversion records. Trace each fact to
   its own environment, company, configuration revision, deployment and
   immutable record key. A test transition never implies a conversion.
4. Compare settled call identities and terminal states across Catalyst, CRM
   and Analytics. Check event time, coverage, deduplication, delivery exceptions,
   excluded inquiries and independently confirmed outcomes. Quarantine stale
   watermarks, missing revisions and mismatched totals. Never convert missing
   data to a zero or turn estimated opportunity value into confirmed revenue.
5. Require a successful import and independent target readback before
   rendering. Reuse the reviewed renderer. Separate the customer summary
   from private evidence. Verify WorkDrive version and audience, delivery
   and the correct CRM results transition. Preserve the original report
   claim through a lost acknowledgment. Reconcile before further effects.

Production requires its own model and readback. Preserve any earlier
operational dashboards and scheduled imports until their replacement has
been reconciled and each consumer has migrated. Do not redirect Development
writers into Production.

## v1.0 · Paid Launch

Use a shared deployed version and company-specific configuration, receiving
identity, authorized destination, service period, subscription and usage
partition. Prove concurrent two-company isolation, support recovery, pause,
cancellation and offboarding. Independently verify eligibility for direct
paid launch or a reviewed completed test. Keep service changes under operator
control. Contain the legacy Billing webhook before any matching subscription
event. Verify entitlements, customer usage rules, first invoice, renewals,
credits, corrections and Books reconciliation. A carrier cost event never
creates an invoice. Creator access, public booking and calendars remain
separately gated.

## Catalyst retirement review

Use Revenue Desk as the operational name for the shared project. Keep its
native ID, endpoints and installations intact. Scope demo resources separately
from free and paid operation. Do not recreate a project to change its display
name. Review each vendor adapter independently of the shared data stores.

Billing HMAC checks and Telnyx webhook verification have different trust
boundaries. Keep the Billing receiver isolated and verify its sender, event
selection and Creator effects before cutover. An idle usage panel cannot
establish that a webhook has been disconnected.

Keep each live inventory and the exact candidate list private. A project
named for a former provider can still host shared business services. A
table can protect a single earlier effect for its entire lifetime.

**At each replacement** the workstream owner checks dependencies and
removes the obsolete component as soon as the verified replacement,
retention rules, recovery path and environment authority permit. Record
the result and the specific reason for each remaining hold. Keep the
current operator workflow separate from the historical approval record.

The Development storage proof is an example. The operator uses the
original row and the immutable job binding. It does not invoke the expired
Job. Evaluate the installed executable separately from its table. Verify
all queued and active jobs, schedules, submitters and job-history retention
before removal. Preserve the original package for evidence, without
renewing its authority. After removal verify the same proof and unchanged
visit history, plus the absence of any reporting or mail effect.

| Resource family | Treatment before deletion |
| --- | --- |
| Shared intake, routing and call storage | Keep the common runtime. Prove the individual legacy route, job, webhook, internal caller and external origin have been retired. |
| Standalone form projects and probes | Verify the exact successor, signed-entry evidence, migration, remaining sessions, rollback and the applicable cutover sequence. Same names and equal columns do not establish equal data. |
| Reporting and delivery | Protect report roots and successors, source call identities, outcome links, outbox, checkpoints, report artifacts and access evidence. Preserve approved retention controls. |
| Qualification jobs, tables and temporary storage | Check active and queued jobs, schedules, evidence holds, downstream readers and whether a replacement acceptance still depends on the resource. |
| Billing and portal gateway | Keep any live ingress until the replacement is contained, verified and explicitly cut over, even if the customer portal is deferred. |

Follow the [function inventory](../../src/zoho-catalyst/development-function-inventory.json),
[table disposition](../../src/zoho-catalyst/development-table-disposition.json)
and the release contract's staged cleanup gates. Recorded historical counts
are evidence for their original dates only. The
[report successor protocol](../../src/zoho-catalyst/revenue-desk-analytics/REPORT-SUCCESSOR-STORAGE-V1.md)
requires the retained report table. Verify readers, writers, recent activity,
retention authority, export integrity and restoration before proposing an
exact removal. Remove approved leaf dependencies first. Independently verify
absence and rerun the affected workflow and Analytics reconciliation after
each bounded change. Stop on any drift or uncertain provider response.
