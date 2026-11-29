# Paid Revenue Desk Offline Acceptance Harness

This harness verifies the current paid-profile containment boundary with synthetic
fixtures and reuses the shared runtime's existing offline regressions. It does
**not** certify paid conversation behavior or any native provider execution.

## Authority and scope

The baseline is main commit
`4890a0f2dc8be6d825d2ff1d4ebd714768171c1a`. The ownership check found no competing
paid-harness owner in the inspected recent and local chat history, open pull
requests, or available branches. The sole open pull request at that check was
calendar-readiness work, outside this harness's scope. Recheck ownership and main
before starting a later extension; this observation is not a permanent lock.

The retained approval establishes a shared backend and a separate paid agent per
company. It does not approve answer/intake, service-area conversation decisions,
escalation, unsupported-request responses, or outbound action rules. The retained
paid-agent snapshots explicitly report no approved public dynamic-variable or
function contract:

- [Paid dynamic-variable contract status](../../../retell/agents/revenue-desk-master-template/snapshots/2026-08-20-audit-01/draft/dynamic-variable-contract.json)
- [Paid function contract status](../../../retell/agents/revenue-desk-master-template/snapshots/2026-08-20-audit-01/draft/function-definitions.json)
- [Capability profiles](../functions/revenue_desk_call_gateway/contracts/capability-profiles.json)

`launch_v1`, `growth_v1`, and `scale_v1` remain disabled drafts with no traffic
environment. A coherent paid configuration is not authority to admit a call or
perform an action. Tests must exercise the disabled-profile gate with internally
consistent synthetic bindings, rather than obtain rejection from an unrelated
configuration mismatch.

All additions stay in this directory: the harness, synthetic fixtures, and this
runbook. Shared runtime source and regressions, Retell snapshots, v0.5 release
artifacts, booking/calendar, billing, and portal code remain outside the change.
The harness lives beside its runtime dependency because the Retell snapshot
workspace has an exact retained file inventory; adding a test must not rewrite
historical snapshots or weaken that inventory check.

## Run offline

Use the repository-pinned Node **24.19.0**. This harness has no additional package
dependencies. From the repository root:

```sh
node --version
node src/zoho-catalyst/revenue-desk-call-runtime/paid-agent-acceptance/run.js
```

The entry point runs the paid containment tests and selected existing shared
regressions under an offline guard. It reuses the repository's existing offline
guard and synthetic runtime fixtures. Provider capabilities are mocked; the run
requires no credentials, provider connection, telephone route, native simulation,
CRM/calendar write, deployment, charge, or customer contact. Do not provide a
populated environment file or attach a real provider adapter to this harness.

Treat a nonzero exit as failed offline verification. Preserve the command, Node
version, tested source identity, exit code, and test totals in the handoff. A zero
exit establishes only the assertions actually exercised. The pending paid
behavior scenarios remain **HOLD**, even when every executable test passes.

The runner prints a JSON evidence matrix to stdout: source revision and dirty
state, each selected test name and result, separate pending scenarios, and native
checks marked `NOT_RUN`. Redirect stdout to a local evidence file if needed. It
rejects renamed/missing selectors, skipped tests, test failures, and unexpected
outbound access. It accepts no provider or fixture-override arguments.

The canonical repository verifier remains a separate check:

```sh
pwsh -NoProfile -File ./tools/verify.ps1
```

Report a missing prerequisite or verifier failure explicitly; a focused harness
pass does not substitute for a canonical verifier result.

## Evidence matrix

The first column identifies the evidence class. A paid containment PASS, a
supporting shared-runtime PASS, and an unexecuted native check are different facts.
Read test counts and outcomes from the current run; this matrix supplies no
inferred historical pass or native result.

Observed on the baseline plus this test-only change with Node 24.19.0: **28
offline tests passed**, exit **0** (11 paid containment, 17 reused shared
regressions); **six paid scenario groups HOLD**. Provider calls and simulations:
**0**. Native acceptance: **not run**.

Canonical Quick was attempted with portable PowerShell 7.5.4 and the existing
locked dependencies: exit **1**. Safety scan and workflow policy passed, and all
**58 webhook replay tests passed**. The Python suite ran **393 tests** and
reported **11 failures and 15 errors** in existing approval-ledger filesystem
checks (the failures include concurrency subtests). The environment's default
`/tmp` is unsupported `tmpfs` and has a `.git` marker; `/workspace` also has Git
ancestry. The otherwise suitable `/var/tmp` is read-only. Later canonical stages
did not run. Canonical verification remains **HOLD** until a writable supported
private temp directory with no `.git` ancestor is available; do not remove Git
markers or weaken the verifier to obtain a pass.

| Evidence class | Scenario or invariant | Executable evidence | What remains held |
| --- | --- | --- | --- |
| Paid containment: offline PASS | Coherently bound Launch, Growth, and Scale fixtures remain rejected while profiles are disabled | Paid harness fixtures against the shipped runtime gates | Admitted paid calls and all paid caller-facing behavior |
| Paid containment: offline PASS | Wrong or missing deployment binding fails immutable paid configuration validation | Paid negative binding scenarios; shared end-to-end tenant tests below | A successful authorized paid tenant path, which the disabled profiles cannot exercise |
| Paid containment: offline PASS | Caller-supplied action and capability overrides cannot enable booking, transfer, dispatch, or payment | Paid negative inbound scenarios; no business-state change or outbound access | Approved paid action semantics and provider-native enforcement |
| Shared supporting evidence only | Service-area eligibility, exclusion, clarification, and missing evidence remain distinct under explicit synthetic policy | Existing `service-area-resolution.test.js` regressions | Paid agent's approved questions, decisions, and native tool mapping |
| Shared supporting evidence only | Shipped service-area route is disabled before SDK access | Existing `service-area-tool.test.js` regression | Any activation or paid tool invocation |
| Shared supporting evidence only | Tenant metadata/number contamination and immutable ownership changes fail closed | Existing `acceptance.test.js` and `runtime.test.js` regressions | Successful isolation across admitted paid-agent sessions |
| Shared supporting evidence only | Replayed events converge without duplicate calls or notifications | Existing shared acceptance replay regression | Paid workflow effect identity and provider readback |
| Shared supporting evidence only | Stale or late handoff acknowledgment stays ambiguous and cannot trigger a resend | Existing shared runtime ambiguity regressions with mock Mail | Paid handoff contract, native destination, delivery, and reconciliation |
| Paid behavior: HOLD | Answer/intake, service-area conversation, escalation/fallback, unsupported requests, and truthful closing | Separate pending scenario list in `fixtures/scenarios.json`; no approved expected conversation behavior | A versioned approved paid behavior contract and executable implementation |
| Native acceptance: HOLD / not run | Agent mapping, actual voice behavior, provider tool handling, and isolated internal execution | No native evidence produced by this harness | Exact separately approved internal batch and its preconditions below |

The reused tests remain shared/free-test evidence. Their passing expectations must
never be copied into the pending paid list as though architecture approval had
approved paid behavior. Likewise, a test that verifies a HOLD marker proves only
the marker's integrity, not the missing behavior.

## Smallest future internal acceptance batch

The six pending scenario groups are retained separately from passing containment
tests in `fixtures/scenarios.json`. They are **HOLD**, not silently skipped paid
successes. This is a future internal batch proposal, not authority to execute
calls, provider simulations, writes, or outbound actions now.

| Group | Synthetic case | Required acceptance oracle before execution |
| --- | --- | --- |
| 1. Answer and intake | Company A, supported request, explicitly eligible service area | Approved greeting/intake fields, confirmation rules, completion and closing behavior |
| 2. Out-of-area and unsupported request | Company A, explicitly out-of-area location and an unsupported requested action | Approved area and unsupported-action rules, including what may be offered or promised |
| 3. Uncertain service area | Company A, incomplete or conflicting location evidence | Approved clarification limit and unresolved/fallback rule; uncertainty must not be silently converted to eligibility or exclusion |
| 4. Escalation or fallback | Company A, approved escalation trigger and unavailable synthetic destination | Approved trigger, destination authority, fallback, and truthful unresolved outcome |
| 5. Company binding | Company A session with Company B data, then a missing binding | Approved immutable binding and rejection contract; no cross-company disclosure or action |
| 6. Uncertain handoff | Mock accepts an approved handoff but acknowledgment is lost; repeat delivery and retry | Approved operation identity and reconciliation rules; no duplicate effect or unsupported success claim |

These are six scenario **groups**, not a claim that six provider invocations can
cover every branch. The contract review must pin each group's exact vectors and
count before a future batch is authorized. Group 5 includes both unrelated and
missing bindings; group 6 includes the original attempt and subsequent replay.

Every prerequisite below must be evidenced for that exact batch:

1. **Behavior authority:** retain a versioned, owner-approved paid conversation
   and action contract. Bind every expected outcome to a specific rule. Keep
   unresolved rules on HOLD; architecture, historical commercial tables, and
   free-test behavior are not substitutes.
2. **Source and company identity:** pin the reviewed source revision, paid agent
   and flow revision, company/configuration binding, and approved capability
   profile. Record the mapping privately without publishing runtime identifiers,
   prompts, endpoints, or customer data. Current disabled profiles cannot satisfy
   an admitted paid-call precondition.
3. **Company rules:** approve the exact synthetic service-area declaration and
   interpretation, supported services, urgency triggers, escalation destination,
   fallback, intake, confirmation, and truthful-closing rules.
4. **Isolation and effects:** verify the isolated Development target and two
   synthetic company identities. Keep all outbound effects mocked and block
   unapproved network/provider access. Prove no real CRM, calendar, billing,
   payment, customer, or production destination is reachable. A mock result is
   not delivery evidence.
5. **Observation and recovery:** capture clean initial state, operation identity,
   expected effect counts, artifact retention, independent readback, and rollback
   or containment. For lost acknowledgment, retain uncertainty and the same
   operation identity; do not reset it to obtain a passing retry.
6. **Native authorization, only if later requested:** obtain separate approval
   for the exact native test mode, agent, environment, cases, attempt count, and
   data-handling posture. A phone test additionally needs a verified isolated
   non-public number, authorized internal testers, applicable notice/assent and
   media/retention controls, and route rollback/readback. No customer traffic,
   forwarding, live transfer, message, booking, or charge follows from this
   offline harness or from a native simulation approval.

Stop the future batch on a failed precondition, ambiguous ownership, unexpected
outbound capability, unexpected destination, or unapproved rule. Preserve the
failed/uncertain result; do not broaden authority or repeat a consumed attempt.

## Security and rollback

Fixtures use synthetic identities and content only. Keep provider credentials,
real caller data, transcripts, recordings, raw agent prompts, private mappings,
and live identifiers out of source, test output, and review artifacts. The offline
guard and mocks are test boundaries, not evidence of native provider enforcement.

Rollback is removal or reversion of this test-only directory. There is no runtime
deployment, provider setting, route, customer record, or billing state to roll
back. If an offline guard reports an unexpected access, fail the run, retain a
sanitized diagnostic, and fix the harness before rerunning; do not disable the
guard to obtain a pass.
