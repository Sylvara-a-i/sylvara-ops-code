# Development request storage proof

## Check the existing Mail connection without sending

The [private Job](mail-connection.js) checks whether the pinned SDK can
resolve the one reviewed Development connection into the expected
authorization header. The Job returns only success or failure. On a
handled failure it attempts to record one fixed stage label in Development
Application Logs. The Job has no email request, inbox query, HTTP handler
or data store operation.
Successful resolution alone cannot prove the account, actual grant,
approved sender, delivery or receipt.

1. Verify the operator, sole expected scope, existing connection link,
   project, Development environment, Function pool and remaining allowance
   privately. Use a reviewed revision, the pinned SDK and a patched Node 24
   runtime. Do not enable debugging or change a Connection to pass a test.
2. Use the existing [builder](../../scripts/build-demo-job.py) with only
   `--mail-connection`, `--binding` and `--output`. Keep the JSON and ZIP
   outside Git. Pin the existing `projectId`, `poolId` and `functionId`
   as decimal strings, the `connectionLinkName` and a fresh `jobName`
   starting with a letter and containing at most 20 letters, digits or
   underscores. Use a unique random suffix. Set `opensAt` and `expiresAt`
   in integer UTC milliseconds. The interval and remaining lifetime
   are at most two hours.
   Compare the two builds and confirm the only application files are this
   entry, its private binding, the [Job identity checks](job-identity.js)
   and the existing SDK transport guard. Keep the reader out of this ZIP.
3. Verify the installed `demo_mail_connection` Job, exact function ID,
   pool and lack of a public route. A fresh approval must cover one
   immediate Function Job with that exact name, zero retries, no custom
   headers, no callback and only `{"mode":"verify_mail_connection"}`.
   This includes a scheduler read of the executing Job and then a
   connection lookup. The SDK can retry transport reads internally.
   A name is a correlation check, not a uniqueness guarantee. The
   in-memory latch protects a single worker only.
4. Check completion by the original Job ID and confirm project, pool,
   target, retries and no notification. Development reports the original
   Job as its own parent. Reject a different parent or any retry count
   above zero. Verify the other functions, data
   and schedules are unchanged. Keep only sanitized metadata. Never copy
   an authorization header into the console, a log or a receipt.
5. On a timeout, discrepancy or unknown submission, hold and reconcile
   that Job. Leave it unscheduled and let the private interval expire.
   Do not resubmit, enable mail delivery or treat the result as evidence
   of receipt.

### Verify the running Job

The host supplies the Job ID. The pinned SDK uses
`app.jobScheduling().job().getJob(id)` for
[Get Job By ID](https://docs.catalyst.zoho.com/en/api/code-reference/job-scheduling/job/get-job/).
The REST operation lists `ZohoCatalyst.job.READ`. The Job uses its
existing SDK identity. Do not expand the Mail connection or grant
additional permissions. Whether the deployed worker can read its own
record while running is unverified.

The authoritative record must show the same running original Job, zero
retries, the pinned project, pool, Function ID, target name and Job name,
the exact mode, API origin, no custom headers and no external destination.
The [Function submission contract](https://docs.catalyst.zoho.com/en/api/code-reference/job-scheduling/job/submit-job/submit-function-job/)
provides parameters for a Function Job. Require an explicit own, empty
custom header map on the running scheduler record. Missing, aliased,
inaccessible or nonempty maps hold the check before connection lookup.

Validate the mode, identities, target, pool and retry policy on both
invocation metadata surfaces wherever supplied. Do not read either
invocation transport header map. Neither can supply credentials or satisfy
the independent scheduler check. Use only the [host context](https://docs.catalyst.zoho.com/en/tutorials/birthday-greetings/nodejs/code-job-func/)
for SDK initialization. Require one canonical host source with explicit
project and Development identity. Freeze its map in place and pass only
that reference under its original key. Recheck the same source and key
at each checkpoint. Never merge or log headers or credential values.

Both reads share the existing deadline. A failed scheduler read, timeout,
unexpected status or incomplete binding holds the check before the
connection lookup. Reconcile the final result independently even when
the in-process check succeeded.

### Diagnose a held check

[Job Functions](https://docs.catalyst.zoho.com/en/serverless/help/functions/job-functions/)
support [application logging](https://docs.catalyst.zoho.com/en/devops/help/logs/pushing-to-logs/).
For an approved check on this revision, filter the existing private
Development Application Logs by function, execution window and
`MAIL_CHECK_HELD/`. Keep only the constant label if the match is unique.
Do not enable debugging, inspect secrets or export raw logs. If the label
is absent or ambiguous the cause remains unknown.

The label identifies the failed check. The CLI's local Job adapter constructs
its own metadata. An empty custom header map on the [scheduler record](https://docs.catalyst.zoho.com/en/api/code-reference/job-scheduling/job/get-job/)
does not establish the shape of the invocation headers.

The earlier `initial_header_unknown` label identified an unsupported
invocation field before SDK initialization. It established neither
scheduler access nor a failed Mail grant. On this revision, a `context`
hold identifies a failed host check at the indicated checkpoint.

| Prefix | Evidence at the time of the hold |
| --- | --- |
| `initial_` | Before SDK initialization |
| `initialized_` | Before scheduler lookup |
| `scheduled_` | Running scheduler record verified, before connection lookup |
| `resolved_` | Connection response shape checked, before final success |

The `scheduler_metadata_headers` hold means the scheduler did not supply
an unambiguous empty custom header map. Never inspect or publish the
underlying headers. Keep prior checks closed.

`scheduler` and `scheduler_timeout` identify issues during the read.
`scheduler_identity` and `scheduler_metadata_*` indicate failed checks
on the returned record. `lookup` and `timeout` cannot establish
whether the SDK reached the service. `response` indicates an unexpected
result shape. Preserve the hold and investigate without resubmitting.

## Read the existing request in two isolated views

[The reader check](reader.js) is a separate private build for an idle
`demo_progress_check` Development Job. It checks that the linked modules
load with no active handler, the worker opens and closes two independent
in-memory SQLite views and the same stored fictional request still has
no send claim. It cannot establish a call, a linked assignment, a mailbox
receipt, a tablet response time or permission to activate the reader.

1. Verify included usage, one authenticated Development Job, its larger
   Function pool, no scheduled or in-flight work, no active visit, the
   original unclaimed request and unchanged tables. Preserve the installed
   ZIP and compare every file against the reviewed rollback archive.
   Keep the original progress action closed.
2. Use a new private JSON binding with only `projectId`, `poolId`,
   `functionId` (decimal strings), `jobName` (unique, starting with a
   letter, up to 20 letters, digits or underscores), `opensAt` and
   `expiresAt` (UTC milliseconds, at most two hours apart), and the
   historical `job`, `requestId` and `requestOwner` from the reviewed
   operator. The nested Job must have expired on the same project and pool.
   Run the [builder](../../scripts/build-demo-job.py) with only
   `--reader`, `--binding` and `--output`. Compare two clean builds.
3. For an approved test, replace only the idle Job code. Verify every
   installed file, target, runtime and unchanged permissions before one
   immediate Job with exactly `{"mode":"verify_reader"}`, no retries, no
   extra headers and no callback. The scheduler read and two SELECTs share
   4.5 seconds from the handler start. A transport retry or in-flight read
   may outlive a timeout. The process latch is local to one worker.
4. Independently verify the original Job result, zero retries and identical
   history. An error or lost response ends the attempt. Reconcile the Job
   and any fixed `READER_CHECK_HELD` stage privately. Do not resubmit.
   Restore the verified prior package after the Job finishes. Confirm
   file equality, authentication, settings, peer functions, records and
   schedules. An expired package never authorizes another run.

## Separate encrypted stop check

[Progress check](progress.js) is a separate private Function Job. It verifies
one operator-confirmed Stop on the fictional Harbor Plumbing drain preset.
There must be no telephone assignment. The Job uses the same visit reader,
encrypted progress format and single-attempt insert as the telephone worker.
It records only a boolean block in a separate rehearsal namespace. That
namespace is derived from the review packet and is unsuitable for private
data. The marker cannot represent a telephone call, consent, request or send.

1. Verify included usage, isolated project, pool, table permissions and
   complete prior journal and effect rows. Pin one exact stopped Start/Stop
   pair. Keep the original request Job and all earlier effects untouched.
2. Build with `--progress` and a new private binding with only `projectId`,
   `poolId`, `operatorDigest`, `revision`, `stopRevision` and `expiresAt`.
   IDs are decimal strings. The three hashes must be distinct. The UTC
   deadline is at most two hours away. Require a clean merged rebuild
   identical to the reviewed package. Keep the archive private.
3. Install only `demo_progress_check` on Development, with no endpoint,
   schedule, new credentials or notifications. Verify the host identity,
   patched Node 24 runtime, role and untouched peer functions. Submit once
   with zero retries and only `{"mode":"verify_stopped_visit"}`.
4. Check Job completion and independently read both tables. Require unchanged
   visit history, all original effects, and exactly one new `call_progress`
   row. Verify it using `verifyStoredStop(binding, row)` on a fresh process.
   Record its identity privately. Require no other effects. This proves
   storage and cold readback only. Separate contention and dispatch checks
   remain required before a call.
5. On any mismatch, ambiguous response or failure, stop submissions. A timed
   out request can still commit. The local attempt guard resets on restart.
   Never submit again to resolve uncertainty. Retain the full delta, compare
   both unique keys and let the binding expire. Changing the build deadline
   cannot change the operation key. Preserve these records on rollback.

## Original synthetic request

This private Node 24 Job has no HTTP trigger. It exercises the same [intake](../telnyx-intake.js) and [row construction](../catalyst-effect-records.js) as the demo. Only a built-in fictional request is eligible. No authorization or billing event is created. Do not treat the synthetic callback flag as caller consent.

## Prepare

1. Select a dedicated Development-only project. Require no Production deployment, other writers, external listeners, cron, customer data or shared business workflows. Confirm remaining included usage.
2. Create `DemoVoiceEffectsV1`. Make all nine columns mandatory and audit-sensitive with no search index. Use varchar length 64 for `OPERATION_KEY`, `CALL_KEY`, `LEG_KEY`, `RECEIPT_KEY`, `KIND`, `OWNER`, `BINDING` and `SEAL`. Only the first two are unique. Use Encrypted Text length 10000 for `CONTENT`. App User has no rights and user scope. The dedicated administrator has SELECT and INSERT only. Verify the empty table and permissions before installing.
3. Confirm a Function job pool with more memory than the function. Build from a reviewed tree using a patched Node 24 toolchain and the pinned SDK. In a private ignored JSON file set only `projectId`, `poolId` (exact string identifiers) and `expiresAt` (UTC ISO instant within the next two hours). Never check the file, archive or job receipt into source control.

```powershell
python src/zoho-catalyst/revenue-desk-call-runtime/scripts/build-demo-job.py --binding .codex-tmp/binding.json --output .codex-tmp/request-proof.zip
```

## Execute once

Verify the archive and exact Development target. Install only the Job function. No retry settings, diagnostic overrides or additional credentials belong in its environment. Check the function type, runtime, memory, version and lack of any HTTP route. Submit one immediate Function job to the pinned pool with zero retries, no notification URL and only `{"mode":"request_proof"}` as parameters.

Read back job status and independently inspect Data Store. Require exactly one matching sealed request with the corrected number, redacted summary, in-area service fit and internal review action. Check that no additional effects appeared. The SDK may retry a transport error internally. The deterministic unique keys restrict the package to one persisted request. An incomplete job or unreadable result requires reconciliation. Do not resubmit or regenerate a package to resolve uncertainty.

## Contain and extend

The private binding expires automatically. Keep the function unscheduled and retain the sterile evidence for review. Stop submissions on any mismatch. Preserve incomplete reservations for reconciliation. No deletion or permission expansion is required for rollback.

A native request insert does not prove carrier consent, the two-row admission and command protocol, principal isolation, email receipt or tablet delivery. Use an independently authenticated auditor for effect verification before allowing dispatch. Prove contention, loss of an acknowledgment, restart and company isolation against deployed code before connecting a number.

The [Development fact health query](../../../revenue-desk-analytics/tools/development-fact-health.sql) checks the five customer feeds in the Development workspace only. Keep the synthetic demo out of those feeds. Compare raw counts and bindings with the source ledger. Empty tables provide no synchronization evidence. Display rounding and distinct record-key counts alone cannot establish identity or delivery.
