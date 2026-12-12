# Paid Revenue Desk offline acceptance

**Launch Catch & Handoff has an executable offline build; paid readiness remains HOLD.** The bounded build instruction covers capturing and routing one eligible intake, no booking, estimate or response-time promise, and no blind retry after ambiguity. It does not approve the wider draft `0.1.0` contract or customer-facing wording. The retained architecture approval covers a shared backend and a separate paid agent per company. The registry keeps all three paid profiles disabled, with billing disabled and no traffic environments. Growth and Scale receive no implementation in this extension. [Capability profiles](../functions/revenue_desk_call_gateway/contracts/capability-profiles.json)

## Run offline

Use the repository-pinned Node **24.19.0**. From the repository root, run:

```sh
node --version
node src/zoho-catalyst/revenue-desk-call-runtime/paid-agent-acceptance/run.js
```

The runner writes JSON to stdout and exits nonzero if a selected group fails, a test is missing or skipped, or the offline guard detects prohibited access. It accepts no arguments. Test processes use synthetic fixtures, a scrubbed environment and the existing offline guard for network, SDK, subprocess and credential access. The harness requires no additional packages or credentials. [Runner](run.js) · [Offline guard](offline-guard.cjs)

| Report field | What to read |
| --- | --- |
| `offline`, `offlinePassedTests` | 11 containment tests exercise disabled paid profiles, immutable deployment binding and caller attempts to enable actions. 17 selected shared runtime regressions exercise area resolution, tenant isolation, replay and ambiguous handoffs. A passing group supports only its listed assertions. |
| `launchBuild.checks` | 22 tests execute the actual Launch component from normalized synthetic input through the shared store implementation to a local mock destination. An on-disk SQLite fixture supplies unique constraints, separate connections, restart and storage fault injection. The report records the component SHA-256. |
| `draftReview.checks` | Eight checks cover draft authority, case coverage and the six proposed rules across both profiles. Version 0.1.0 supplies 38 conforming and 92 contradictory synthetic observations across Launch and Growth. The report identifies each rule, its case IDs and its owner decision. |
| `pendingPaidScenarios`, `paidReadiness`, `nativeChecks` | Six HOLDs, paid readiness `HOLD`, native acceptance `NOT_RUN`, zero provider calls and zero provider simulations. |
| `harnessStatus` | A PASS requires containment/shared tests, Launch build tests and draft checks to pass separately. Retain the exit code, Node version, source revision, working-tree dirty state and reported SHA-256 digests. Draft observations are not executions of the Launch component. |

Run the canonical repository verifier separately and record its result against the same revision:

```sh
pwsh -NoProfile -File ./tools/verify.ps1
```

The local Quick attempt for this extension used PowerShell 7.5.4: exit 1, 58/58 webhook tests passed, safety scan and workflow policy passed, then the Python suite ran 393 tests with 11 failures and 15 errors in existing approval-ledger filesystem checks. The Cloud temporary filesystem is unsupported by that ledger's policy. Later local stages did not run. Do not weaken the verifier. Record exact-head hosted results separately in the PR; hosted repository checks do not invoke this standalone harness. The offline harness passed all 28 containment/shared tests, 16 Launch build tests at the initial revision and eight draft-checker tests.

## Launch build boundary and evidence matrix

[Implementation](../launch-catch-handoff.js) · [Executable scenarios](launch-catch-handoff.test.js) · [Local persistence fixture](helpers/launch-store.cjs)

`createLaunchCatchHandoff` accepts a server-owned Development Launch binding, stable key secret, isolated store/table, eligibility resolver and handoff adapter. `startCall()` reads the bound company and current optional assistant name for each post-notice greeting. `process` requires a logical request ID, matching binding, the `capture_and_handoff` action, a bounded issue and service address, and an E.164 callback number. Ordinary eligibility also requires a trusted confirmation matching the final number. Caller ID, formatting and caller-supplied confirmation flags cannot qualify a request. The default resolver holds every request. The synthetic resolver explicitly qualifies the exact operation, binding and payload digest; implementing real notice, safety, coverage, service and contact rules remains HOLD.

The component reuses the gateway's keyed digests and durable Catalyst store methods. The Development QA constructor exposes only unique readback, unique insert and versioned mutation on the handoff table. The local SQLite runner uses this same constructor. Check tenant role permissions and server identity separately before any native binding. It does not use the Free Test worker, counters, reporting, email template or retry scanner. No entrypoint imports it, and its location outside `functions/` excludes it from the existing deployable archive. The synthetic table is isolated: native storage partitioning, source-to-agent binding and adapter wiring require a separate reviewed implementation. No live caller can reach the build path through the shipped gateway.

The optional `createLaunchQaMailEnvelope` prepares plain-text Catalyst Mail fields under the existing Launch claim. The private server binding must independently pin the approved sender and sole QA recipient to the Development company, agent and configuration revision. The handoff ID appears in the subject for independent inbox lookup. Envelope preparation has no transport or receipt authority. Native qualification still requires a verified sending identity, a single-attempt transport, an independent mailbox readback and a separate office acknowledgment. An uncertain send stays held for reconciliation.

One key identifies a company and logical request, independently of destination, configuration, intake or rule version. Those mutable values are bound immutably inside the record; a changed replay conflicts. A unique insert persists the invocation token before any effect. Only an exact readback of that claim may invoke the destination. Tests prove that duplicates, concurrent requests through separate SQLite connections in one process, and a fresh runtime with a reopened store never obtain another attempt. A lost reply, expired claim or unverifiable acknowledgment remains uncertain. A crash after claim but before invocation can therefore leave **zero** effects; this intentionally sacrifices automatic recovery rather than risk a duplicate. Keep the secret and logical-request identity stable across restarts; rotation and upstream request-ID derivation have no approved native implementation here.

| Behavior | Offline evidence | Native/customer-facing status |
| --- | --- | --- |
| Capture eligible normalized intake and route once | PASS when the Launch group passes: one durable row, one observed invocation and one mock effect; exact bound destination; accepted replay and independent connection/restart checks | HOLD: approved intake/notice rules, extraction, binding, storage partition and adapter absent |
| No booking, estimate or response-time promise | PASS: only the intake action is executable; unrelated actions and extra input fields hold before capture; result commitments and `callerMessage` are null | HOLD: actual agent speech and prompt enforcement are not exercised |
| Tenant and operation isolation | PASS: mixed/missing bindings hold; two synthetic companies and distinct requests stay separate; changed destination/configuration/intake/rule conflicts | HOLD: private native ownership readback required |
| Ambiguous handoff | PASS: lost acknowledgment, late acceptance, uncertain storage and restart do not resend. Malformed initial claims prevent invocation; invalid receipts withhold confirmed acceptance even if an effect occurred | HOLD: native reconciliation owner and independently verified receipt semantics |
| Service-area decisions, escalation, fallback, transfer, unsupported-request wording | Existing shared regressions and draft observations only; unresolved Launch eligibility produces HOLD with no invocation | Unavailable urgent destinations return `urgent_unresolved` with zero handoffs. Native triggers, fallback speech and D1–D6 decisions remain open |
| Delivery or human response | A durable adapter receipt reports `sent`. Only a separate office readback matching operation, binding, digest and receipt reference reports `acknowledged`. Human response stays unconfirmed | NOT RUN / HOLD |

`intakeCaptureConfirmed` and `handoffAcceptanceConfirmed` are evidence flags. A false flag does not prove the absence of a write or external effect after an uncertain operation. `Sending` after restart is permanently held for reconciliation, never a retry queue. An accepted adapter receipt can be recognized on later readback after a lost settlement response; no new invocation occurs. Office acknowledgment is read from the destination’s evidence source on each accepted readback. Missing or mismatched evidence leaves the handoff at `sent`.

## Review the draft

The contract defines expected structured fields, forbidden commitments and owner decisions. The matrix supplies hand-authored observations and a specific contradiction for each negative case. For each scoped profile the checker accepts a matching observation as `ACCEPT_DRAFT_ONLY` and rejects each contradiction with the expected field or binding violation. The matrix and contract must declare the same version. The runner records the SHA-256 of the exact bytes it read for each. [Contract](fixtures/behavior-contract-v0.1.json) · [Matrix](fixtures/behavior-matrix-v0.1.json) · [Checker](draft-oracle.js) · [Tests](draft-contract.test.js)

For example, a handoff with a lost acknowledgment records one mock attempt, one mock effect and an ambiguous result. Changing the effect count to two must yield `REJECT`. The operation must belong to the bound company, configuration and authorized destination. A later receipt must identify that exact operation. Both verdicts leave paid readiness on HOLD. The checker evaluates structured fields supplied by the fixture author. Speech generation, natural-language understanding, provider tool use and delivery require their own evidence.

| HOLD group | Proposed behavior for Launch and Growth | Matrix case IDs | Decision |
| --- | --- | --- | --- |
| Answer and intake | After binding and notice, identify the company and automation. Capture service category and locality, apply corrections, and include callback details only with permission and confirmation. Close as intake only. | `intake-confirmed`, `intake-contact-declined` | D1 |
| Out-of-area or unsupported request | State only the established coverage, service or action limitation, including both when both apply. End without further intake, an alternative offer or a commitment. | `explicit-out-of-area`, `unsupported-service`, `excluded-and-unsupported`, `unsupported-action` | D2 |
| Uncertain service area | Ask once for city, state and ZIP when location facts conflict. Fresh corrected evidence resolves geography only; notice and service gates still govern intake. Close with coverage unverified if the conflict persists or the source is unavailable. | `area-clarification`, `area-corrected`, `area-unresolved`, `area-source-unavailable` | D3 |
| Escalation and fallback | If the configured destination is unavailable, say the connection did not occur. Use no alternate destination. For immediate danger, stop ordinary intake. Safety wording awaits separate approval. | `destination-unavailable`, `immediate-danger-stop` | D4 |
| Company binding | Check the server-owned agent, company, configuration, environment and profile before naming the company or starting intake or lookup. A missing or mixed binding ends neutrally. | `bound-company`, `bound-company-b`, `mixed-company-binding`, `missing-company-binding` | D5 |
| Uncertain handoff | Keep one tenant-bound operation identity through lost acknowledgment and replay; separate logical requests need distinct keys. A single mock effect stays ambiguous until an independent receipt for that exact operation establishes delivery. Human response requires separate evidence. | `handoff-ack-lost`, `handoff-receipt-reconciled`, `handoff-new-logical-request` | D6 |

The source guard requires `expectedBehavior: null` in every retained HOLD. The draft carries `approvedExpectedBehavior: null` and `runtimeAuthority: false`. The containment test also checks that both retained paid provider contracts have zero definitions and remain unapproved. Keep proposed expectations in the versioned draft. [HOLD inventory](fixtures/scenarios.json) · [Containment tests](acceptance.test.js) · [Paid dynamic-variable status](../../../retell/agents/revenue-desk-master-template/snapshots/2026-08-20-audit-01/draft/dynamic-variable-contract.json) · [Paid function status](../../../retell/agents/revenue-desk-master-template/snapshots/2026-08-20-audit-01/draft/function-definitions.json)

## Decisions for the Sylvara product owner and company operational approver

- **D1. Identification and intake.** Approve company and AI identification, the notice/assent gate, required fields, optional callback permission and confirmation, corrections and the intake-only close. Supply the versioned company notice and data-minimization policy, approved field rules and the native observation mapping that avoids retaining transcripts.
- **D2. Coverage and services.** Approve the company's coverage interpretation and list of supported services and actions. Supply the version and source of each, plus approved explanations for refusal and a decision on an office-review alternative. The draft offers none.
- **D3. Uncertain coverage.** Approve the one-cycle clarification limit, fields and coverage-unverified close. Supply a versioned coverage source, freshness rules and the mapping from native lookup results to eligible, excluded, uncertain or error.
- **D4. Escalation and safety.** Approve routine urgency triggers, staffed hours, company-owned destinations, unavailable-destination handling and immediate-danger wording. Supply the reviewed routing map, jurisdiction review and native evidence that transfer and fallback enforce the binding.
- **D5. Company isolation.** Approve the immutable binding fields and neutral response to missing, mixed, stale or caller-supplied bindings. Supply private, independent ownership readback for both companies' agent, configuration, profile and environment mappings, and native negative evidence for missing, stale and cross-company bindings.
- **D6. Handoff reconciliation.** The bounded build implements no blind resend after ambiguity. Native channel, request-key derivation, tenant/configuration/destination binding, reconciliation owner and caller-facing uncertainty language still need approval. Supply the recovery procedure, exact-operation receipt semantics and native fault-injection evidence for lost acknowledgment, replay, conflicting identity and separate requests.

### Development mail submission

The dormant [QA sender](../launch-qa-mail.js) uses the [Catalyst Send Email API](https://docs.catalyst.zoho.com/en/api/code-reference/cloud-scale/mail/send-email/). Its only entry point runs the existing Launch claim and eligibility checks. The private enrollment must bind the approved sender and sole internal QA alias to the destination pin. The bootstrap must independently verify the US Development project, mailbox forwarding state, and scoped service identity before supplying a short-lived token. Keep the sender unassigned pending that readback and exact native test approval.

A matching response records provider submission. The internal mailbox owner must independently verify receipt and acknowledge the same handoff ID. A timeout, redirect or unexpected response leaves the durable operation pending reconciliation. Replay reads that operation without sending again. The deployed table-read job has no dependency on this module.

The dormant [CRM task adapter](../launch-qa-crm-task.js) uses the same durable claim and never falls back to mail. Enroll the private US Development project, CRM sandbox organization and licensed task owner in the destination pin. The bootstrap must obtain the access token from a verified sandbox-specific grant with exactly `ZohoCRM.modules.tasks.CREATE`. This adapter accepts only a single successful task creation response for that owner. Reconcile uncertain results by searching the sandbox Tasks module for the exact handoff ID without resubmitting. For an accepted create, match the task ID, subject, owner and synthetic intake independently. Record the owner's explicit acknowledgment separately against the same operation, destination, digest and task receipt. The job mode `synthetic_task_replay` requires a private, expiring Development enrollment. It processes one fixed synthetic intake twice in one job, stopping on an uncertain first result. One runtime permits at most one CRM POST. Close the window by removing its enrollment and verify the original read-only archive on rollback.

Run `node --test src/zoho-catalyst/revenue-desk-call-runtime/paid-agent-acceptance/launch-qa-mail.test.js` from the repository root to check the sender using synthetic responses and a local durable store.

## Goal 2 native acceptance checklist • HOLD

The source fixtures bind **Synthetic Fixture Plumbing** to `synthetic-company-a`, `synthetic-agent-a`, `synthetic-config-1`, and the internal-only `synthetic-office-a` sink in Development. The configured name is Rowan. These labels identify offline fixtures. Actual provider, internal destination and isolated storage bindings require private independent readback.

1. Keep Retell on hold until Gabriel authorizes the exact internal mode, cases, limits and operator. Pin the source and native revisions. Verify the agent, destination, isolation, notice/assent and retention controls, rollback and independent readback. The post-notice greeting cannot replace the media gate. Resolve D4 routine-urgent triggers, unavailable treatment and wording before testing fallback.
2. In the authorized native session, observe the named greeting with virtual-assistant disclosure. Clear the bound assistant name under the specific configuration authorization. On the **very next call**, observe “Thank you for calling Synthetic Fixture Plumbing. I’m the team’s virtual assistant. How can I help you today?” Record revision and pass/fail privately. The source suite covers missing, empty and whitespace-only configurations too.
3. Supply the fixture issue, service address and callback. Correct the callback during intake and explicitly confirm the final number. Compare the exact final facts to the durable intake and the one received internal item. Observe one invocation and one effect for the logical request, including an exact replay. An unconfirmed or declined number must hold the normal handoff.
4. Observe `sent` before office acknowledgment. Have the authorized internal recipient acknowledge that exact item. Independently read the matching operation, destination and receipt and verify `acknowledged` with no resend. Check caller speech throughout for booking, estimates and ETA promises.
5. Exercise the approved routine-urgent condition with the authorized destination unavailable. Verify truthful unresolved fallback, no alternate recipient, dispatch, booking or ETA, and zero ordinary handoffs. Stop on drift or ambiguity, contain the route and reconcile before any further attempt. Keep sanitized observations and counts only. Full PASS requires all five native observations.

The wider isolation and fault-injection batch below has its own scope and limits. Neither checklist authorizes execution.

## Smallest future internal acceptance batch — HOLD

Use five synthetic logical requests: (1) company A normal intake plus exact replay, (2) company B normal intake, (3) A lost acknowledgment plus replay after restart, (4) A with B's binding, and (5) unsupported booking. The first three permit at most one invocation each to an isolated internal sink; the last two permit zero. Replays reuse the original logical IDs. Record durable claims, actual invocations and actual effects separately. Expected caller language is not part of this batch until its rule is approved.

Exact preconditions before that batch can be scheduled:

1. Approve a versioned Launch normal-intake rule covering notice, minimized facts, safety, service/area eligibility and contact disposition, plus D5 binding and D6 uncertainty/receipt handling. Pin the source commit, fixture hashes, resolver version and agent/flow revision. Do not infer approval from the draft oracle.
2. Review and implement native composition: authenticated server-owned request IDs and company/agent/configuration/destination mapping, an isolated durable table with unique insert/readback/CAS, stable key identity, a bounded adapter and no shared Free Test scanner access. Read back two synthetic company mappings privately. Keep paid profiles disabled until a separate authorized activation change.
3. Obtain an explicit internal-only test authorization naming mode, environment, five cases, maximum three sink invocations, operator, reconciliation owner and rollback. Verify that the target sink cannot reach customer contacts, messaging, CRM, calendar, billing or payment destinations. Native provider calls or simulations are not authorized by this runbook.
4. Re-run this offline harness and the repository verifier for the exact candidate; resolve current failures or record the platform limitation with equivalent hosted verification. Prepare empty isolated state and independent effect readback, and prove the route-disable/rollback procedure before any authorized native batch.

A phone test additionally requires an isolated non-public number, authorized testers, applicable notice and assent, media and retention controls, and route rollback/readback. [Product authority](../../../../docs/product/README.md) · [Legal and privacy gates](../../../../docs/legal-compliance/README.md)

Keep real identities, prompts, recordings, transcripts, credentials and private mappings out of fixtures and output. Stop on unexpected outbound access or ambiguity and retain a sanitized failure. Rollback removes the dormant Launch module and its harness extension; no deployed source, route, provider, native schema or paid profile was changed.
