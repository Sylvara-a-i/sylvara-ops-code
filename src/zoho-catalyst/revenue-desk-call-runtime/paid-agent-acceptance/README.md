# Paid Revenue Desk offline acceptance

**Paid readiness is HOLD for all six scenario groups.** Draft contract `0.1.0` proposes a common answer and handoff policy for owner review for Launch and Growth. The retained architecture approval covers a shared backend and a separate paid agent per company. Company-specific behavior, plan entitlements and native execution still require approval. Scale is deferred. The registry keeps all three paid profiles disabled, with billing disabled and no traffic environments. [Capability profiles](../functions/revenue_desk_call_gateway/contracts/capability-profiles.json)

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
| `draftReview.checks` | Eight checks cover draft authority, case coverage and the six proposed rules across both profiles. Version 0.1.0 supplies 38 conforming and 92 contradictory synthetic observations across Launch and Growth. The report identifies each rule, its case IDs and its owner decision. |
| `pendingPaidScenarios`, `paidReadiness`, `nativeChecks` | Six HOLDs, paid readiness `HOLD`, native acceptance `NOT_RUN`, zero provider calls and zero provider simulations. |
| `harnessStatus` | A PASS requires both the containment/shared groups and the draft checks to pass. For review, retain the exit code, Node version, source revision, working-tree dirty state, draft version and SHA-256 digests of both JSON fixtures. |

Run the canonical repository verifier separately and record its result against the same revision:

```sh
pwsh -NoProfile -File ./tools/verify.ps1
```

The updated local Quick attempt used PowerShell 7.5.4: exit 1, 58/58 webhook tests passed, safety scan and workflow policy passed, then the Python suite ran 393 tests with 11 failures and 15 errors in existing approval-ledger filesystem checks. `/tmp` is unsupported `tmpfs` and has a `.git` marker; `/workspace` has Git ancestry. Later local stages did not run. Do not remove markers or weaken the verifier. Hosted verification passed for the earlier PR head `2b05b43`; that observation does not verify this extension. Keep current-head hosted results separate from the local limitation.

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
- **D6. Handoff reconciliation.** Approve one channel, a stable per-logical-request key, tenant/configuration/destination binding, the rule against resending after ambiguity, the reconciliation owner and caller-facing uncertainty language. Supply the recovery procedure, exact-operation receipt semantics and fault-injection evidence for lost acknowledgment, replay, conflicting identity and separate requests.

## Evidence required before native acceptance

A later internal batch requires an approved versioned behavior contract and a separately authorized test mode, environment, agent/flow revisions, cases and maximum attempts. Verify the two synthetic company mappings privately, bind each expected outcome to an approved rule, and record initial state, mock effect counts, independent readback and rollback. Verify isolation from real contacts, messaging, CRM, calendar, billing and payment destinations. A phone test also requires an isolated non-public number, authorized testers, applicable notice and assent, media and retention controls, and route rollback/readback. [Product authority](../../../../docs/product/README.md) · [Legal and privacy gates](../../../../docs/legal-compliance/README.md)

Keep real identities, prompts, recordings, transcripts, credentials and private mappings out of fixtures and output. Stop a run on unexpected outbound access or an ambiguous destination and retain a sanitized failure. To roll back this draft, revert its harness changes. Shared runtime, routes and providers require no rollback.
