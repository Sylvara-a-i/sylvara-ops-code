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
| `launchBuild.checks` | 16 tests execute the actual Launch component from normalized synthetic input through the shared store implementation to a local mock destination. An on-disk SQLite fixture supplies unique constraints, separate connections, restart and storage fault injection. The report records the component SHA-256. |
| `draftReview.checks` | Eight checks cover draft authority, case coverage and the six proposed rules across both profiles. Version 0.1.0 supplies 38 conforming and 92 contradictory synthetic observations across Launch and Growth. The report identifies each rule, its case IDs and its owner decision. |
| `pendingPaidScenarios`, `paidReadiness`, `nativeChecks` | Six HOLDs, paid readiness `HOLD`, native acceptance `NOT_RUN`, zero provider calls and zero provider simulations. |
| `harnessStatus` | A PASS requires containment/shared tests, Launch build tests and draft checks to pass separately. Retain the exit code, Node version, source revision, working-tree dirty state and reported SHA-256 digests. Draft observations are not executions of the Launch component. |

Run the canonical repository verifier separately and record its result against the same revision:

```sh
pwsh -NoProfile -File ./tools/verify.ps1
```

The local Quick attempt for this extension used PowerShell 7.5.4: exit 1, 58/58 webhook tests passed, safety scan and workflow policy passed, then the Python suite ran 393 tests with 11 failures and 15 errors in existing approval-ledger filesystem checks. The Cloud temporary filesystem is unsupported by that ledger's policy. Later local stages did not run. Do not weaken the verifier. Record exact-head hosted results separately in the PR; hosted repository checks do not invoke this standalone harness. The offline harness passed all 28 containment/shared tests, 16 Launch build tests and eight draft-checker tests.

## Launch build boundary and evidence matrix

[Implementation](../launch-catch-handoff.js) · [Executable scenarios](launch-catch-handoff.test.js) · [Local persistence fixture](helpers/launch-store.cjs)

`createLaunchCatchHandoff` accepts a server-owned Development Launch binding, stable key secret, isolated store/table, eligibility resolver and handoff adapter. `process` accepts only a logical request ID, matching observed binding, the `capture_and_handoff` action and bounded service/locality/contact references. These reference already minimized facts; they are not a Retell analysis schema or caller utterances. The default resolver holds every request. The synthetic resolver explicitly qualifies the exact operation, binding and payload digest; implementing real notice, safety, coverage, service and contact rules remains HOLD.

The component reuses the gateway's keyed digests and production Catalyst store methods. It does not use the Free Test worker, counters, reporting, email template or retry scanner. No entrypoint imports it, and its location outside `functions/` excludes it from the existing deployable archive. The synthetic table is isolated: native storage partitioning, source-to-agent binding and adapter wiring require a separate reviewed implementation. No live caller can reach the build path through the shipped gateway.

One key identifies a company and logical request, independently of destination, configuration, intake or rule version. Those mutable values are bound immutably inside the record; a changed replay conflicts. A unique insert persists the invocation token before any effect. Only an exact readback of that claim may invoke the destination. Tests prove that duplicates, concurrent requests through separate SQLite connections in one process, and a fresh runtime with a reopened store never obtain another attempt. A lost reply, expired claim or unverifiable acknowledgment remains uncertain. A crash after claim but before invocation can therefore leave **zero** effects; this intentionally sacrifices automatic recovery rather than risk a duplicate. Keep the secret and logical-request identity stable across restarts; rotation and upstream request-ID derivation have no approved native implementation here.

| Behavior | Offline evidence | Native/customer-facing status |
| --- | --- | --- |
| Capture eligible normalized intake and route once | PASS when the Launch group passes: one durable row, one observed invocation and one mock effect; exact bound destination; accepted replay and independent connection/restart checks | HOLD: approved intake/notice rules, extraction, binding, storage partition and adapter absent |
| No booking, estimate or response-time promise | PASS: only the intake action is executable; unrelated actions and extra input fields hold before capture; result commitments and `callerMessage` are null | HOLD: actual agent speech and prompt enforcement are not exercised |
| Tenant and operation isolation | PASS: mixed/missing bindings hold; two synthetic companies and distinct requests stay separate; changed destination/configuration/intake/rule conflicts | HOLD: private native ownership readback required |
| Ambiguous handoff | PASS: lost acknowledgment, late acceptance, uncertain storage and restart do not resend. Malformed initial claims prevent invocation; invalid receipts withhold confirmed acceptance even if an effect occurred | HOLD: native reconciliation owner and independently verified receipt semantics |
| Service-area decisions, escalation, fallback, transfer, unsupported-request wording | Existing shared regressions and draft observations only; unresolved Launch eligibility produces HOLD with no invocation | HOLD: D1–D6 decisions below, with no invented caller wording |
| Delivery or human response | No such evidence is produced. Adapter acceptance confirms only the exact adapter acknowledgment and durable settlement | NOT RUN / HOLD |

`intakeCaptureConfirmed` and `handoffAcceptanceConfirmed` are evidence flags. A false flag does not prove the absence of a write or external effect after an uncertain operation. `Sending` after restart is permanently held for reconciliation, never a retry queue. An accepted adapter receipt can be recognized on later readback after a lost settlement response; no new invocation occurs. There is no manual resend, alternate destination or independent delivery-receipt ingestion in this build.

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

## Smallest future internal acceptance batch — HOLD

Use five synthetic logical requests: (1) company A normal intake plus exact replay, (2) company B normal intake, (3) A lost acknowledgment plus replay after restart, (4) A with B's binding, and (5) unsupported booking. The first three permit at most one invocation each to an isolated internal sink; the last two permit zero. Replays reuse the original logical IDs. Record durable claims, actual invocations and actual effects separately. Expected caller language is not part of this batch until its rule is approved.

Exact preconditions before that batch can be scheduled:

1. Approve a versioned Launch normal-intake rule covering notice, minimized facts, safety, service/area eligibility and contact disposition, plus D5 binding and D6 uncertainty/receipt handling. Pin the source commit, fixture hashes, resolver version and agent/flow revision. Do not infer approval from the draft oracle.
2. Review and implement native composition: authenticated server-owned request IDs and company/agent/configuration/destination mapping, an isolated durable table with unique insert/readback/CAS, stable key identity, a bounded adapter and no shared Free Test scanner access. Read back two synthetic company mappings privately. Keep paid profiles disabled until a separate authorized activation change.
3. Obtain an explicit internal-only test authorization naming mode, environment, five cases, maximum three sink invocations, operator, reconciliation owner and rollback. Verify that the target sink cannot reach customer contacts, messaging, CRM, calendar, billing or payment destinations. Native provider calls or simulations are not authorized by this runbook.
4. Re-run this offline harness and the repository verifier for the exact candidate; resolve current failures or record the platform limitation with equivalent hosted verification. Prepare empty isolated state and independent effect readback, and prove the route-disable/rollback procedure before any authorized native batch.

A phone test additionally requires an isolated non-public number, authorized testers, applicable notice and assent, media and retention controls, and route rollback/readback. [Product authority](../../../../docs/product/README.md) · [Legal and privacy gates](../../../../docs/legal-compliance/README.md)

Keep real identities, prompts, recordings, transcripts, credentials and private mappings out of fixtures and output. Stop on unexpected outbound access or ambiguity and retain a sanitized failure. Rollback removes the dormant Launch module and its harness extension; no deployed source, route, provider, native schema or paid profile was changed.
