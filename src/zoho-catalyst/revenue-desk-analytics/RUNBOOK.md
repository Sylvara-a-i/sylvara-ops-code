# Revenue Desk Analytics Sync Runbook

## Authority And Current State

This runbook is repository guidance. It does not authorize a Catalyst deployment, Analytics import, Connection change, schedule, table mutation, dashboard publication, Production change, or deletion.

Keep `ANALYTICS_SYNC_MODE=disabled` except for a separately authorized readiness check or the bounded controlled-call import below. Normal or scheduled operation requires complete two-phase migration acceptance and separate activation approval. The 2026-08-24 readback established the retained row counts: `AnalyticsSyncOutbox=307`, `AnalyticsSyncCheckpoints=10`, `ClientDailyMetrics=10`, `ReportRuns=1`, `Calls=13`, and `FreeTestCalls=30`. Packet A then proved the exact required checkpoint application columns, the outbox's 71-column count, and the nullable-unique `OUTBOX_KEY` contract without rewriting a retained row; that historical packet did not prove the full outbox application schema. A later 2026-08-28 connector-first read-only preflight proved that the current repository-required application-schema projections for both tables match exactly while preserving the documented additive legacy columns. Fresh pre-import drift readback, retained-row semantics, producer/consumer lineage, normalized keys and target prestate remain mandatory; actual import/readback counts and watermarks are post-import acceptance evidence, never assumed prerequisites already satisfied by an empty table.

## Blocking Live-Source Parity Gate

Before replacing the current function:

1. Export its source into an approved private location without printing it into a task, terminal log, CI log, or public Git object.
2. Sanitize only structure and original Sylvara decisions that are safe for Git.
3. Complete every row in [`config/live-source-parity.json`](config/live-source-parity.json).
4. Preserve or explicitly rehome the live daily-rollup, mapping, checkpoint, synthetic-guard, confirmation, reconciliation, watermark, CSV/hash/time, and safe-log behavior.
5. Run old-versus-new differential fixtures. A thinner candidate is not an acceptable replacement merely because its isolated tests pass.

If the live source cannot be exported or a behavior cannot be classified, stop with the current function disabled or unchanged. Do not infer behavior from module names.

### Check whether the outbox can accept a new row

Before any controlled import, compare the exact Development table with
[the v2 contract](config/datastore-schema.json). Selecting the modeled
columns can succeed even when an insert would fail or start a legacy sync.
The current outbox adapters require all 39 v2 fields, physically nullable,
with only `OUTBOX_KEY` unique. They allow the four Catalyst system fields.
An extra column, a duplicate or differently cased name, missing metadata,
or an unverified constraint blocks new work. All three writers check
the 39 data types and lengths on the same metadata read. Expect `bigint`
width 19, each declared `varchar` width and `PAYLOAD_JSON` as
`encrypted text` width 10000 with audit consent and search indexing off.
Lengths may be numbers or their exact decimal strings. Additional key
audit consent is permitted. Application columns must have no defaults.
Verify data classification and effective grants separately. A column
check cannot prove ownership, freeze the schema or qualify the hosted insert.

The Development readiness Job reads outbox column metadata before its two
projection queries. Include that extra read in the approved allocation.
The active Job also checks before claiming a new import, and rechecks before
a new daily-metric insert. The call and conversion adapters check before
their own physical outbox inserts. Each separately deployed function must
be verified on the same target. Retain exact-owner recovery and polling
of existing operations. A schema refusal means that insert was never
attempted. It says nothing about earlier CRM, Billing or import effects.
When a schema hold blocks a due import, allow one additional due lookup
for an existing provider operation, followed by its normal batch checks.
Verify with a one-row limit and an older pending row ahead of an issued
Job. Only the issued Job may progress. Its disappearance during a claim
requires reconciliation. Include this extra read in the active Job budget.

On `OUTBOX_SCHEMA_UNVERIFIED`, keep producers and schedules disabled.
Review the older required fields, pending defaults, existing keys and
consumers together. Do not populate dummy values, redirect one writer to a
second table, relax a constraint, or remove old columns or rows. Before a
change, require a reviewed data-preserving migration or a proved inert
mapping and independent evidence of a single owner for each logical key.
After resolution verify a fresh read, a controlled insert, exact replay,
lost-response recovery and absence of work in any older queue.

### Isolated Development successor queue

Use `development-outbox-v2` only for a coordinated synthetic Development
candidate. The default profiles still use `AnalyticsSyncOutbox`. Preserve
that table, all existing keys, the checkpoint table and previous manifests.
The candidate uses `AnalyticsSyncOutboxV2` for new facts. It never copies,
drains, retries or deletes anything from the predecessor.

1. Keep producers, import jobs, private report hooks and schedules disabled.
   Independently inventory outstanding work on both queues, imports and
   checkpoints. Include older provider identities and watermarks even where
   an older row used a different key. Reconcile pending and ambiguous work
   under its original owner. Prove the new synthetic partition is disjoint
   before enabling any effect. Per-table uniqueness cannot enforce this.
2. From a clean approved revision, follow the CRM builder's protected input
   procedure for the Development identity and proof. Set
   `APPROVED_SOURCE_REVISION` to that revision. From `revenue-desk-release`
   run `node scripts/build-development-outbox.js --runtime-output <absolute-unused-path-outside-Git>`.
   This creates private artifacts only. Discard partial results on failure.
   Keep the identity proof private. Never combine these artifacts with
   older two-revision authentication overlays.
3. Use the [seven-function manifest command](../revenue-desk-release/README.md)
   with `--profile development-outbox-v2 --environment Development`, both
   same-revision form artifacts and the five returned artifact assignments.
   The gateway, worker and route controller share one export. Both embedded
   reporting packages must match the standalone Analytics queue. Bind the
   private reporting configuration's `analyticsConfig.tables.outbox` to the
   successor, renew acceptance and verify its exact transport digest, size
   and expiry. Never reuse an earlier private binding or permission.
4. Before any separately approved installation, review the derived
   `installation_scope.columns` against the 39 application columns of
   [the schema](config/datastore-schema.json). Require encrypted
   `PAYLOAD_JSON`, its audit consent, disabled payload search indexing,
   the unique `OUTBOX_KEY`, no legacy
   defaults or additional application fields, no app-user access, and
   verified restricted grants. Preserve the four provider system columns.
5. After a separately approved coordinated installation, run
   `node scripts/verify-release-readback.js --profile development-outbox-v2 --manifest <manifest> --readback <private-observations>`.
   Extend normal independent readback with `outbox.table`, `outbox.bindings`
   mapping all five participating function names to their observed
   `ANALYTICS_OUTBOX_TABLE`, and `outbox.columns`. Normalize each observed
   application column to `api_name`, `type`, numeric `max_length` (19 for
   `bigint`), `mandatory`, `unique`, `audit_consent` and `default_value`
   (null for verified absence). Include `search_index_enabled` for
   `PAYLOAD_JSON`. Older observations without these fields are incomplete.
   Hold on unknown values. Never
   substitute intended settings for observations. Also verify private hooks
   and inactive state independently. A match proves only release parity.
6. Require a separately authorized controlled insert, replay and lost-response
   test with one downstream effect, no predecessor change and independent
   readback. On drift keep all sides stopped, preserve both queues and
   reconcile outstanding effects before restoring the complete prior artifact
   and configuration set. Never switch individual functions back in isolation.

#### Reserve one restored test before staging

The [private Development adapter](tools/create-restored-batch-reservation.js)
supplies the reservation callbacks for [staging a restored test](../revenue-desk-call-runtime/README.md#stage-a-restored-test-for-analytics).
It has no route or schedule. Keep imports disabled and the original queue
untouched until the complete installation and independent access checks pass.

1. Bind the frozen Development runtime with dry-run Mail. Confirm the
   reviewed Node patch, SDK 3.4.0, disabled debug logging and exact project.
   Keep the privileged outbox host separate. Supply distinct strict-user
   Catalyst apps for receipt Select and Insert. Validate and freeze each
   app's own `config` separately from the gateway runtime and table map.
   Independently verify their
   effective identities, permissions and the physical table. Require the
   existing unique mandatory `EVENT_KEY`, encrypted `EVENT_DATA_JSON` with
   audit consent, and the [receipt schema](../revenue-desk-call-runtime/config/datastore-schema.json).
   Denial or uncertain role separation stops staging.
2. In the private host, bind one reviewed grant to the original signed
   scope, project, deployment, source revision, inventory digest, chosen
   outbox, physical receipt table and both principals. Use one opaque
   `grantDigest` for that authorization, fixed across workers and restarts.
   The independent `readAccess(request, signal)` must resolve that exact
   grant, the challenge and mode, fresh observation and expiry times in
   epoch milliseconds, effective permissions, schema and import hold.
   Use the outbox named by the same gateway artifact. Later permission
   checks cannot extend the original expiry.
   Never derive permission from the requested operation or test fixtures.
3. Add the result of `createRestoredBatchReservation({ config, grant,
   reader, writer, readAccess })` to the restored inventory input. Invoke
   `enqueueReportSources()` once. The SDK sends one reservation per
   contender with retries disabled. Only the worker whose exact receipt
   is independently read back can submit missing rows. Recheck the same
   physical row on both sides of the final permission read. A lost response
   never authorizes another attempt. A reservation establishes ownership
   only. It cannot establish that any facts reached Analytics.
4. Disable the writer. Independently read back and archive the exact
   winning receipt, including its physical `ROWID` and `PAYLOAD_FINGERPRINT`.
   Preserve both under the original grant before any recovery. A losing
   contender can also have a valid payload fingerprint. For cold recovery
   omit the writer and attest its shutdown. Each fresh verification must
   return `archivedRowId` and `archivedFingerprint` from that same archive.
   Never infer them from the row being checked or a submitted candidate.
   Use `verifyQueuedSources()` only. Require the original receipt and
   complete unchanged Pending cohort. Hold mismatches or partial results
   for reconciliation. Preserve all rows and grants. Never recreate a
   lost owner or activate an import to resolve an ambiguous write.

Before installation, qualify two simultaneous contenders, an interrupted
reply, late login and withdrawal on isolated disposable data. Verify one
reservation, one complete staging effect and no change to the previous
queue, checkpoints, CRM or route. Measure the full authorization and
readback time against the gateway operation budget.

#### Stage the reviewed final result

The [private final handoff](tools/create-restored-final-handoff.js)
has no route, Job or scheduled caller. Keep the installation checks
above. Complete the separately authorized deployment and call imports
first. Stop imports again and verify settlement and original telephone
handling. Keep CRM operations and report delivery disabled.

1. Review the original signed inventory, its `settlementDigest` and the
   `finalSourceDigest` from `prepareFinalSources()`. Require a separate,
   unused grant with those two additional digest fields. Use the same
   reservation key namespace, independent role and schema checks as for
   the first batch. The first batch grant cannot authorize a final.
2. Bind `createRestoredFinalHandoff` in a private host using `config`,
   the separate strict administrator `outboxApp` with frozen configuration,
   the independently verified `runtimeStore` and `analyticsStore` readers,
   `readCompleteScope`, and the original `inventory` with its signed
   automatic or manual restoration reader. Verify all three stores use
   the same installed queue, project and revision. Add `grant`, `reader`,
   `writer` and `readAccess` as above. Require the independent authorizer
   to recognize `stage_final`, check the effective roles and verify that
   imports remain disabled. Never expose the privileged host to the app.
3. Call `stageFinal()` once. The receipt time fixes the Pending row's
   creation time. The independent review repeats after SDK login and
   after the write. A complete readback returns
   `FinalResultPendingReportHeld`. This confirms only local staging.
   Preserve the receipt and row after any uncertain outcome. Never retry
   the write. Stop if an import, changed source or conflicting owner appears.
4. Disable the writer. Independently archive the winning receipt's ID and
   fingerprint and the final row's physical ID. On a fresh host omit
   `writer`. Require `verify_final` with the original archive fields and
   `archivedFinalRowId`. Invoke only `verifyPendingFinal()`. An absent
   or unconfirmed archive requires reconciliation. After a lost reply or
   restart, allow an additional read of original call handling within the
   final permission window. If forwarding resumed, keep the existing row
   on hold and reconcile it without repeating the write. The original pre-final
   reader still rejects a Pending final. The post-import reader still
   requires a successful import and independent CRM confirmation.

Before accepting this step in Development, measure the bounded reads
and SDK login checks on an isolated Journey. Cover zero calls, operator
Stop, a stale grant, two contenders, a lost reply and a cold restart.
Require one Pending final on success,
unchanged predecessor and checkpoints, and no import, CRM or Mail effect.
On a timeout or mismatch keep the queue held and preserve the evidence.

#### Stage the first CRM report summary after the final import

The [private summary handoff](tools/create-restored-crm-handoff.js)
is source-only. No route, Job or schedule invokes it. It stages one
`sync_report_summary` operation in Development. A pending operation is
eligible for pickup by `retry_scan`. Keep every dispatcher, competing
writer and import worker stopped, including queued executions. Hold
report publication, Mail and paid operations throughout.

1. Separately authorize and complete the existing final import and
   independent Analytics readback. Retain the original physical final
   row ID. With the same signed inventory and restoration reader, set
   `inspectForFinalSourceDigest` to the reviewed digest and supply
   `createTelnyxFinalSourceReader` and the complete Analytics reader.
   Call `inspectImportedFinal()` privately. Retain the three reviewed
   digests and `fullHistoryDigest`. Never log or export the operation.
2. Require a new grant using the final-stage fields, a fresh grant
   digest, `archivedFinalRowId`, `fullHistoryDigest` and
   `operationTableHash` over independently checked [operation metadata](../crm-billing-orchestrator/config/datastore-schema.json)
   and access. Verify effective user roles, unique operation keys, the
   encrypted payload, column types, sizes and defaults. Verify the
   original Account, Deal, deployment and configuration binding. A
   stopped test needs confirmed CRM rollback before consumer execution.
3. Bind `createRestoredCrmHandoff` like the final host, using a separate
   strict Development administrator `summaryApp` in place of `outboxApp`.
   Require independent `stage_summary` proof including `dispatchHeld`,
   `uniqueOperationKey` and `encryptedSummary`. Run `stageSummary()` once.
   A prior guard or summary, changed import, incomplete read or expired
   authority stops the operation. Never retry an uncertain write.
4. Disable the writer and independently archive the winning receipt ID,
   fingerprint and `archivedOperationRowId`. Omit `writer` on a fresh host
   and require `verify_summary` with those archive fields. Only
   `verifyPendingSummary()` is available. `CrmSummaryPendingReportHeld`
   confirms staging alone. Preserve the queue and receipt on any mismatch.
5. Require separate approval for the exact report-only CRM operation.
   Keep the general retry scan off. Confirm the versioned processor's
   Deal readback and guard with `reconcileFinalSources()` before a
   private draft. WorkDrive delivery and the results transition remain
   separate. Measure the full source recheck within the SDK deadline
   before hosted acceptance, including zero calls, a stopped test,
   a full cohort, lost acknowledgments and concurrent contenders.

#### Inspect the final import before authorizing an archive

After the report-only CRM processor confirms the original operation, use
`createManagedTelnyxFinalInspection` in the [stamped reporting package](tools/create-reporting-factory.js).
This private Development operation has no installed caller. Keep triggers
off and obtain separate approval before reading any provider.

1. Bind the Development app, frozen dry-run `runtimeConfig`, exact
   `analyticsConfig` with its read connection, signed `inventory` including
   automatic or manual restoration, and independent `crm` Deal and guard
   readers. Verify project, schema, installed revision, Analytics targets,
   release composition and the access window. In the accepted installation
   set `acceptance.finalInspection` to just `scopeSha256` for the canonical
   inventory binding and the original reviewed `finalSourceDigest`.
   Leave out archive and owner pickup permissions.
2. Call the returned function with no arguments. Allow the full 120-second
   window, at most 240 source reads and six Analytics reads. Expect
   `FinalSourcesReconciledReportHeld`, connected and overshoot counts,
   `finalSourceDigest` and `finalReadbackDigest`. The inspection cannot
   generate a document, reserve a report run, update CRM or upload a file.
3. Review these results independently. A later archive needs its own
   accepted binding and signed decisions. Omit `finalInspection` from that
   binding. The packet reader repeats the full reconciliation against the
   approved digests before releasing either document. If the guard,
   import, restoration or checkpoints changed, retain the evidence and
   reconcile before proceeding.

For a separately approved synthetic check, compare zero and 25 connections
and an operator Stop. Confirm that a superseded guard prevents inspection
and an altered import after inspection blocks the packet. Check for zero
writes throughout the inspection.

#### Prepare a held Telnyx summary and supporting packet

The private [packet reader](tools/read-reconciled-free-test-input.js)
reuses the final CRM, signed call, Analytics and checkpoint checks. This is
an in-memory Development rehearsal. No installed caller, PDF dispatch,
upload, publication or customer receipt is implied.

1. Require the exact reviewed `finalSourceDigest` and
   `finalReadbackDigest`, original Journey binding, distinct signed
   inventory readers, independent CRM Deal and guard readers, full
   Analytics readback and fresh checkpoints. Include the original
   `automaticRestoration` or `manualRestoration` observer. If using a
   grouping review, supply its independent reader and approved digest.
2. Construct `createTelnyxPrivatePacketReader` privately with those
   dependencies. Leave `pdfRenderer` unset for source inspection. For an
   offline PDF rehearsal, bind the [native Development renderer](functions/analytics_sync/lib/native-pdf-renderer.js)
   for the same project at construction, using the synthetic transport.
   Verify the exact private organization, Connection and renderer
   qualification independently before considering any hosted test.
   Pass only a fresh read-only report attempt budget to the reader.
   `PrivatePacketSourcesHeld` includes a digest binding the two sources.
   Keep the original receipt in memory.
3. Choose one release within that same active attempt. For HTML, call
   `takeTelnyxPacketSources(receipt)`. For an offline PDF pair, call
   [`prepareTelnyxPacketPdfs(receipt)`](tools/prepare-free-test-draft.js).
   Both consume the same receipt before releasing documents. The PDF
   path renders the original summary and supporting pages in order and
   accepts no supplied bytes, replacement renderer, role or budget.
   An expired attempt, failed conversion or duplicate output withholds
   both PDFs. Preserve the hold and reconcile any uncertain outcome.
   A new source read cannot authorize another provider attempt.
4. Both synthetic documents use the reviewed date or final source time,
   distinct role identities, and native conversion input checks including
   inert content, packaged fonts and byte limits. The summary groups
   reviewed opportunities. The supporting document preserves individual
   calls and callback choices. When the original inventory includes
   [office receipts](../revenue-desk-call-runtime/README.md#reconcile-office-delivery),
   compare both documents with the counts from that inventory. Every
   request requiring an alert must have a verified arrival. A signed
   disposition without a request may still flag the call for internal
   review. Keep it visible without attributing an arrival to it.
   Neither document proves completed callbacks or recovered revenue.
   Never log the documents, private source or review.

   Rehearse one lost submission reply with a confirmed arrival and one
   missing acknowledgment. Expect Unknown wherever no positive evidence
   exists. Reorder the inventory and verify the same facts on each
   supporting call. Check that the owner summary has only totals. A new
   action invalidates an earlier review. Withhold the packet on mismatch,
   retain the immutable history and reconcile before any further action.
   Do not send another alert or edit Analytics to clear a hold.
   A valid PDF envelope still requires independent content and layout
   checks. The ordinary WorkDrive writer rejects these held sources and
   any PDF derived from them.

The Development reader counts all admissions before choosing a query.
Through 33 admissions it reads three fixed receipt groups per snapshot
using one deployment condition and up to four receipt kinds. Keep the
independent stop checks, signed challenges and complete rereads. Reject
a full page, unknown kind, wrong deployment or changed inventory. Do
not retry a failed group with a different query. For 34–99 admissions
choose individual receipt queries from the outset. Early hangups consume
receipt capacity even when the connected-call count is small.

For signed request kinds, include separate dispatch and arrival groups.
For a manually stopped test, the Development report reader may also
read the exact approval and activation in one query, then the separate
rollback decision and activation in another. The completed control
claim determines the rollback key. Keep the intervening independent
activation lookup. All physical activation rows must agree, including
their row IDs. Each pair must have exactly two distinct owners for the
same deployment, configuration and source. A missing, duplicate or
changed row ends the attempt. Never retry with a weaker query.

| Offline fixture | Source reads for one pair | Three full passes and one deployment lookup |
| --- | ---: | ---: |
| Automatic restoration, zero or 25 calls | 67 | 202 |
| Automatic restoration with opportunity review | 68 | 205 |
| Operator stop, two calls | 74 | 223 |
| Automatic restoration, 25 verified office arrivals | 73 | 220 |
| Operator stop, 24 verified office arrivals, paired reads | 74 | 223 |
| Same operator stop with one opportunity review per pass | 75 | 226 |
| 99 admissions with 98 early disconnects | 91 | Exceeds 240 so delivery stays held |

The shared budget also counted six Analytics reads per pass. These
measure local read operations only. No storage, checkpoint or delivery
write ran. The source ceiling remains 240. Reserve the full worst case
before any future dispatch. A single successful read cannot approve
both uploads. Keep the durable WorkDrive workflow disconnected.

In separate synthetic archive rehearsals the approval checks added 14
reads. The 24-call operator stop used 237 including these checks, or
exactly 240 with opportunity review. The original unpaired path needed
80 reads for one pass and held before any archive attempt. Check the
paired query, row types, deadlines, consumed budget and unchanged
activation after each read against the authorized Development project.
If the host cannot honor the complete budget, retain the original Stop,
withdraw archive access and reconcile the stored claims. A stopped
test cannot use the completed-test publication path.

Development metadata included the deployment, receipt kind, event key
and ordering columns. This does not prove the grouped query runs. Check
the exact [conditions](https://docs.catalyst.zoho.com/en/cloud-scale/help/zcql/where/)
and [ordering](https://docs.catalyst.zoho.com/en/cloud-scale/help/zcql/groupby-orderby/)
against isolated provider rows, including ties, saturation and a foreign
deployment. Compare complete identities with the individual reads.
Measure actual response time, page limits, cost and effective read-only
access. Separately qualify the renderer, storage, delivery and independent
receipt before any publication. If evidence is uncertain, keep dispatch
closed and reconcile the original attempt.

#### Archive both PDFs for private Development review

The separate [archive operation](tools/create-durable-report-composition.js)
has no installed caller. It accepts no documents, rehearsal receipts, Deal
parameters, recipients or delivery actions. Keep the synthetic labels.
Use a separately approved, isolated Development destination only. This
operation never moves a Deal, shares a file or grants customer access.

Verify the exact folder and file through [WorkDrive metadata](https://www.zoho.com/workdrive/developer/docs/api/v1/get-file-folder-info.html).
Require numeric [active status 1](https://www.zoho.com/workdrive/developer/docs/api/v1/restore-file-folder.html)
on every exact read. In an isolated check with synthetic responses,
return [trash status 51](https://www.zoho.com/workdrive/developer/docs/api/v1/move-file-folder-to-trash.html)
for the parent before download, then separately for the file or parent
on the final read. Verify no download in the first case and no released
bytes in any case. Active status alone cannot establish sharing permissions.

1. Qualify the exact project, runtime revision, successor storage,
   renderer, WorkDrive writer, private parent and independent access
   readback first. Verify retention, effective permissions, expected cost
   and rollback. Inspect both source roles and their PDF identities
   independently. Resolve a missing or stale authority before invocation.
2. Use `createManagedTelnyxReviewArchive` in the stamped worker's
   `tools/create-reporting-factory.js` through a separately approved
   private installation. Keep the worker entrypoint disabled. The factory
   builds the gateway and Analytics readers, successor store, managed
   PDF renderer and WorkDrive adapters. The packaged CRM dependency is
   the read-only summary contract. The host must independently supply
   the Deal and confirmed-operation guard readers, signed closed journals,
   signed restoration and a separate Ed25519 review verifier.
   Its key must differ from the four journal
   and restoration keys. The trusted review reader must independently
   establish current authority for the exact pair and destination on
   every challenge. It receives only the stage and a fresh nonce. Never
   sign values supplied by the caller. No signing key belongs in this
   worker. Keep proof and destination metadata private.
3. The returned operation takes no arguments. It checks the actual
   deployment, then rebuilds the pair before any claim. Reserve three
   full source passes plus 14 signed checks within one 120-second attempt.
   The offline first-write cases used 216 source reads for automatic
   closure, 219 with a grouping review, and 237 for an operator stop.
   Each used 18 Analytics reads, 20 simulated WorkDrive reads, two
   simulated uploads and 14 immutable storage inserts. The 99-admission
   case stopped before any mutation or PDF generation. Provider timings,
   charges and effective access remain unverified.
4. Verify both exact version IDs, downloaded bytes, distinct roles and
   receipt hashes. Test a changed grant, duplicate invocation, delayed
   sign-off, corrupted download and lost acknowledgment in isolation.
   On uncertainty, stop the caller and retain all claims and versions.
   A later authorized read can recover an exact stored version. Never
   rerender or repeat a consumed upload to repair a missing response.
   Reconcile any partial pair privately. Do not delete an uncertain file.

`private_review_archive_verified_not_for_delivery` reports only the
archive evidence digest. Its attempt and bundle keys are separate.
Both receipt statuses are explicitly ineligible for customer delivery.
The ordinary writer remains closed to held rehearsal documents.
Before any hosted use, independently confirm both private PDFs are
readable and the customer selection path rejects each archive receipt.

**Private construction checklist**

- Supply the Development SDK app, frozen dry-run worker configuration,
  Analytics and native PDF bindings, WorkDrive binding and the accepted
  installation snapshot from protected configuration. Check both source
  stamps, the exact outbox and the installed table map. Reserve at least
  120 seconds of unexpired authority at invocation. No job input, runtime
  switch or HTTP endpoint can supply these values.
- Independently qualify four distinct Connections. Use Analytics read,
  PDF rendering, WorkDrive upload (`connectionReference`) and WorkDrive
  readback (`readConnectionReference`). Verify actual scopes, membership
  and folder access, including a negative cross-company check. Distinct
  names alone give no evidence of independent permissions.
- Pin `acceptance.archive.scopeSha256` to the canonical JSON of the
  activated inventory binding and `reviewKeySha256` to the review
  public key's SPKI DER bytes. Require both `finalSourceDigest` and
  `finalReadbackDigest` from the exact reconciled cohort. Include
  `opportunityReviewDigest` only with its independent review reader.
  Match the signed destination against the qualified WorkDrive contract
  on each challenge. A policy snapshot cannot authorize an upload alone.
- The offline package checks cover construction and early refusal.
  They do not qualify managed grants, the independent readers, actual
  storage, native rendering or an upload. Keep hosted invocation withheld
  until those prerequisites and a bounded attempt are approved.

#### Reopen the archived summary for private owner review

Use `createManagedTelnyxOwnerSummary` in the same stamped package only
after independent authorization of a private Development owner session.
No installed endpoint exposes this operation. The trusted host must
authenticate the owner and verify current access on every challenge.
Never put a signing key, request-provided selector or expected answer
in that host's review request.

1. Pin the approved archive's exact attempt identity in
   `acceptance.ownerSummary.identity` with its environment, client ID,
   deployment ID, configuration version ID, source revision and period
   start and end. Pin `projectId`, `ownerSha256`, `manifestSha256` (the
   independently reviewed archive evidence digest) and `ownerKeySha256`
   in the same owner policy. The Ed25519 public key's SPKI DER digest
   must differ from `acceptance.archive.reviewKeySha256`. Reconfirm
   contract, private folder access, retention and grant expiry. Only the
   separate WorkDrive read connection is resolved.
2. Provide the trusted `readOwnerReview` and public `ownerKey` alongside
   the app, accepted installation and WorkDrive binding. Sign fresh
   challenge, stage, observation time and approval facts with the
   `telnyx-development-owner-summary-v1` purpose prefix, a NUL and
   canonical facts JSON. Approval binds that purpose, project, owner,
   canonical identity digest, manifest digest, `summary` role and exact
   current destination. Recheck at `begin`, `download` and `return`.
   After the last signed reply, reread the verified attempt. A new
   archive run or a changed or expired decision withholds all bytes.
3. Call the returned function with no arguments. Budget 15 seconds,
   three signed decisions, 12 successor queries and seven WorkDrive reads.
   Match the unique version ID and version number again after the download.
   It returns only the verified PDF bytes. Keep them in the authenticated
   review session. Never log, cache or forward them. A failed read
   leaves the archive intact. Check the same manifest after a cold start,
   revoked access, a missing version and a substituted supporting file.
   No render, upload, share, email or CRM operation is authorized.
   Customer delivery remains closed to both archive receipts.

#### Private owner PDF response (source only)

`createManagedTelnyxOwnerSummaryResponse` wraps the reader above for a
private Catalyst Advanced I/O host. No function or route is installed.
Before any hosted test, independently approve the patched runtime, SDK
3.4.0, private Hosted Authentication, exact Development project and origin,
read-only storage access, review source and the bounded read allocation.
Keep the host disconnected until those checks pass.

- Bind `origin` to the exact HTTPS Development app origin. Supply the same
  accepted installation, WorkDrive binding, public owner key and review
  reader as above. For this host, `ownerSha256` is SHA-256 of UTF-8
  canonical JSON with `email` (lowercase confirmed Catalyst email) and
  `userId` (exact Catalyst user ID string). Pin this digest independently
  in both the installation and owner approval. Replacing an account while
  retaining its email requires new review.
- Use an empty same-origin POST to the host-relative root with zero
  content length. No query string, report link, body selector or byte
  range is supported. Check that the actual Catalyst transport preserves
  the origin and passes the relative path and length intact.
- Budget four user-scoped current-user lookups. Each uses one cancellable
  raw GET with a three-second deadline and no automatic retries. Verify the
  confirmed active App User before creating the administrative storage
  client. Repeat inside the signed `begin` and `download` decisions' existing
  five-second limits. After the signed `return` and final archive attempt
  reread, verify the session once more before releasing any bytes. All
  three follow-up checks share the reader's 15-second limit. The opening
  check can take up to three seconds in addition to that limit.
- With synthetic evidence, verify an inline PDF with the approved summary
  digest and private no-store headers. A direct link, wrong account,
  session loss during download or the final attempt read, and a superseding
  archive must yield no PDF. Disconnect during the download and check that
  no further reads or response writes occur. A connected client receives
  an empty 403 on refusal. Check that
  retries, browser back navigation and intermediary caches cannot recover
  the report after sign-out. Keep the device attended because an authorized
  viewer can still save a copy. To contain a failure, disconnect the private
  host and preserve the original archive.

#### Publish one reviewed summary for internal Development QA

`createManagedTelnyxSummaryPublication` in `tools/create-reporting-factory.js`
builds a private, no-argument operation for an automatically completed
test with verified restoration. Manual Stop remains ineligible. Keep this
operation disconnected until the installation, grants, folder and one
bounded attempt have been independently approved.

1. Reuse the managed archive inputs and exact `acceptance.ownerSummary`,
   `ownerKey` and `readOwnerReview` above. Replace the archive review
   callback and key with `readPublicationReview` and `publicationKey`.
   Pin the separate Ed25519 public key's SPKI DER digest in
   `acceptance.summaryPublication.keySha256`. The archive reviewer and
   owner cannot grant this approval.
2. After reviewing the actual summary, sign fresh challenge facts as
   above with purpose `telnyx-development-publish-summary-v1`. The approval
   binds that purpose, `projectId`, role `summary`, `identitySha256` of
   the canonical archive identity, original `manifestSha256`, the owner's
   digest as `recipientSha256`, original PDF digest as
   `reviewedSummarySha256`, original summary source generation key as
   `summarySourceKey` and exact `destination`. Independently qualify a
   different private folder in the same organization under the same
   WorkDrive contract. Its authority must expire by the owner's deadline.
   Recheck the current decision at `begin`, `render_summary`, every
   `destination` check, `upload`, `accept_summary` and `return`.
3. Verify the newly rendered summary retains the synthetic warning and
   internal QA label. Check a single new file, independent immutable
   version download and distinct PDF digest. Confirm the supporting file
   stays in the original archive. The 25-call offline case used 218 source
   reads, 18 Analytics reads, 16 WorkDrive reads, one upload and seven
   successor writes. The current reader needs one additional version lookup.
   Preserve the 40-query and 120-second ceilings.
4. Repeat offline with revoked approval, a superseded archive, a moved
   folder and a lost upload reply. On uncertainty disconnect the caller,
   preserve both folders and claims, then reconcile the exact version
   after the persisted backoff. Never repeat an uncertain render or upload.

Success returns `internal_qa_summary_verified_not_for_delivery` with only
generation, document and receipt digests. The stored
`telnyx_internal_qa_summary_only` receipt cannot prove customer delivery.
No recipient access change, customer link, email or CRM transition occurs.

#### Open the published edition in the private owner viewer

Use the same authenticated `createManagedTelnyxOwnerSummaryResponse`
and empty same-origin POST described above. Keep the host disconnected
until the Development session, reviewers and managed read access are
qualified. The browser has no document selector.

- For the original archive viewer, omit `summaryPublication` from its
  protected settings. For the published edition, supply the original
  `acceptance.summaryPublication.keySha256` and pin `output` beside it
  to the **complete successful return** from the publication operation.
  Preserve its status, `generationKey`, `documentSha256` and
  `receiptSha256`. Never reconstruct that return from ReportRuns. The
  verified attempt precedes final approval. A missing reply, an older
  attempt without the publication digest or incomplete settings withhold
  access. Keep the viewer disabled on uncertainty.
- Retain the original owner, three signing identities, manifest and archive
  destination approval. Supply `publicationKey` and a distinct
  `readPublicationReview` alongside the existing owner reader. For
  `begin`, `download` and `return`, use fresh signed challenge facts with
  purpose `telnyx-development-published-summary-pickup-v1`. Approval binds
  the purpose, `projectId`, `identitySha256`, `manifestSha256`, role
  `summary`, the same owner's `recipientSha256`, exact `output` and the
  independently approved publication `destination`. Recheck original
  owner access on each stage. The 15-second reader window allows six
  signed decisions, 16 successor queries and seven WorkDrive reads.
- After a cold restart, compare the PDF digest with the published output.
  Confirm that only its immutable version was downloaded. Verify an empty
  403 for a withdrawn decision, moved folder, superseded attempt or
  changed user. Check that disconnect cancels retrieval. Never fall back
  to the archive, rerender, send, share or mark a customer receipt.
  Disconnect the viewer and preserve both attempts on failure.

#### Shared checkpoint ownership during a successor import

Budget two additional bounded reads of `AnalyticsSyncCheckpoints` and
one bounded batch reread per new or retryable import. Both queues derive
the same checkpoint key. The first checkpoint read precedes the claim.
After the target and credential checks, verify the entire claimed batch
again, then its checkpoint, before the final lease check and import POST.
Both checkpoint reads look up `CHECKPOINT_KEY`
and the retained `CheckpointKey` together. Require either two empty results
or the same physical owner with complete, inactive compatibility fields,
the successor source and the exact destination. A table without those
retained keys needs separate qualification. These checks cannot establish
absence of pending predecessor work. Keep the disjoint-partition gate above.

Require the installed `SOURCE_REVISION` on every new import row and its
checkpoint. On `ANALYTICS_SOURCE_REVISION_MISMATCH`, reconcile the original
producer and release before resuming. Never restamp a row. A preclaim hold
still allows one bounded lookup for issued work. Verify an existing Job can
finish polling without a repeat POST. Stale results cannot advance the
checkpoint or generate daily metrics. Keep superseded calls in the history
and require the latest version of each contributing call to match.
For a retained successor checkpoint, verify the update binds `ROWID`,
`CHECKPOINT_KEY`, `VERSION`, `SOURCE_REVISION` and `SourceTableName`.
Revision drift alone must leave the watermark and version unchanged.

Only unissued pending work, bounded pre-dispatch retries and expired claims
with no submission attempt may start an import. An absent Job ID cannot
clear earlier submission evidence. Verify that a submitted or polling batch
with a missing ID enters reconciliation, that a subsequent known Job can
still be polled and that drift during either claim write prevents a POST.

On `CHECKPOINT_OWNERSHIP_UNVERIFIED` before claim, leave the candidate
untouched. As on a schema hold, allow one bounded lookup for previously
issued work. After claim, conflicting or missing evidence stops dispatch
and requires reconciliation. Never clear an existing owner or resubmit an
unknown operation. For an approved Development check, verify a blocked
predecessor partition leaves claims and import counts unchanged. Then
verify an isolated eligible partition imports once, including polling and
independent readback. Preserve existing rows and configuration on rollback.

## Additive v2 Migration Gate

1. Read the exact Development project and environment identity through the least-sensitive path.
2. Read both Analytics table schemas, constraints, encrypted-text audit consent, permissions, counts, and current producer/consumer references.
3. Record source counts by environment and a deterministic normalized-key digest. The private evidence must state the normalization algorithm and stable key set.
4. Add only compatible physically nullable columns required by [`config/datastore-schema.json`](config/datastore-schema.json). Never recreate, truncate, rename, or delete a nonempty table. Use `SYNC_STATUS` for v2 outbox state; do not add `STATUS`, which collides case-insensitively with live v1 `Status`. Add provider-enforced nullable unique constraints on `CHECKPOINT_KEY` and `OUTBOX_KEY`; application-side preflight queries are not a concurrency boundary.
5. Prove Catalyst permits those unique nullable columns while preserving multiple legacy nulls. For every retained v2 row, normalize all accepted UTC timestamps with `new Date(value).toISOString()`, recompute the reviewed single-key `OUTBOX_KEY` and `PAYLOAD_HASH`, and compare counts/digests before activation. Block on more than one row for an `OUTBOX_KEY`, one provider identity mapped to a different key, or one key and identity bound to a different payload hash or immutable ownership. Confirm legacy rows retain a null or non-v2 `ROW_SCHEMA_VERSION` and that the Job query selects only version 2.
6. Use worker-produced v2 evidence from the separately approved controlled-call acceptance in the existing [free-test operator runbook](../revenue-desk-release/free-test-operator-runbook.md#settled-sequencing-decision--2026-09-23). Read its immutable payload hash and ownership columns back before invoking this Job. Do not seed success rows or create a cloud simulator, synthetic ingestion mode or replacement rehearsal. No call or Job is authorized in the current preparation phase.
7. Complete and privately hash the **pre-import migration-preflight envelope** below. It records actual source/legacy evidence and target prestate; it does not claim an import occurred. Bind its reviewed digest to `ANALYTICS_MIGRATION_EVIDENCE_DIGEST` only under an exact configuration approval.
8. Execute the separately approved bounded import within that same controlled-call packet. Then collect **post-import acceptance**: reconcile source count, normalized-key count/digest, immutable fact hashes, Analytics accepted/rejected counts, exact target readback rows, normalized UTC values and watermarks. Preserve the pre-import envelope and reference its digest from the result; do not overwrite it with a success claim.
9. Rehearse containment and rollback while the old source and rows remain recoverable. Both evidence phases together must satisfy every `required_migration_evidence` item in the schema. Only then may a separate approval permit normal or scheduled operation.

Any mismatch blocks activation. Do not “fix” an ambiguous legacy row in place.

### First-import sequencing in controlled-call acceptance

Owner: the authorized Development release operator; business/release approval
remains with the owner. The previous ordering required import acceptance before
the first import. This two-phase sequence corrects that circular dependency
without dropping an acceptance requirement or adding a second importer.

Call-derived import/readback stays in the later controlled-call phase. The first
normal call must pass its alert/inbox, Analytics, reconciled results/CRM-summary
and safe-completion path before any further call. This is preparation for that
existing path, not a new synthetic cloud acceptance mode or permission to run it.

Use the existing `analytics_sync` Job with empty parameters. `disabled` performs
no I/O, `readiness` checks Catalyst tables only, and only `active` constructs the
Analytics client. There is **no runtime canary mode or caller-selected partition**.
The digest is format-checked by the runtime; it does not authenticate or validate
the private evidence. These are operator release gates, not newly implemented
runtime isolation or authority. If their preconditions cannot be proved, stop.

Before a first import:

- Complete steps 1–6 above, live-source parity, exact artifact/binding/readback,
  independent reader/writer access and target schema/access/count prestate. An
  empty target is not proof of empty Catalyst source or migration completion.
- Inventory **all** Development v2 rows, including future-due, claimed,
  unresolved and terminal rows that can contribute to the controlled test's rollup.
  Enumerate their normalized identities, ownership and hashes privately. Every
  possible selected or derived row must belong to the approved synthetic
  client/deployment and finite record-type set. Existing unrelated v2 work blocks
  this initial import; do not delete, reclassify or reset it to obtain clearance.
- Prove schedules disabled, exact Job/execution correlation, no competing
  execution and no producer able to add unapproved work during the allocation.
  Before **each** manual Job, independently read back disabled mode and disabled
  Cron, an empty pending/running execution inventory, frozen producers, the full
  v2/batch/rollup-source inventory, exact pinned identities/hashes/watermarks and
  fixed batch/rollup/poll settings. Build a fresh per-phase packet within the
  still-valid finite allocation. Serialize submissions; never admit a second Job
  while the first is pending or running.
  An unavailable complete inventory is a blocker, not permission to assume zero.
- The separate packet must pin the release, private targets, source identities,
  preflight digest, exact temporary revision/mode changes, rollback and maximum
  rows, manual Jobs, imports, exports, polls, elapsed time and incremental cost.
  Include the daily-metric row generated when a call checkpoint settles. Confirm
  the applicable non-charging Analytics/Catalyst allowance before execution;
  unknown cost blocks it. Any provider call has its own separate later spending
  approval; this import contract neither authorizes it nor describes it as free.
  A generic “continue,” table-creation approval or consumed installation allocation
  does not supply these limits.

Hash the complete reviewed preflight envelope, not just the target map or schema.
Retain legacy evidence, immutable source readback and the allocation reference in
that envelope. Do not invent a digest, result count, timestamp or watermark.
Only an exact approved cutover may bind the immutable installed revision and
temporarily select `active`; Cron remains disabled. This document does not change
any live hold, grant, schedule, import, report visibility or customer access.

Drive the existing durable submit → import-status → independent export/readback
→ checkpoint sequence only within the packet's limits. Each temporary active
window admits **exactly one manual Job**. Correlate and reconcile its bounded
terminal outcome, then restore and independently read back `disabled` before
preparing the next phase. Do not assume a queued Job has captured its environment
at submission: changing mode while it is queued may correctly produce a disabled
no-op, not import evidence. An unknown submit outcome, elapsed-time limit, state
or readback failure triggers immediate containment and no retry. If the single
execution window cannot be bounded and independently verified, do not open it.
After an ambiguous submission or deadline, preserve and drain/reconcile the
possibly running Job before considering another window. `DisabledNoOp` still
consumes its Job allocation and proves no import phase; another submission is
permitted only if the exact packet already budgets it and fresh prestate passes.
Queued/running status alone never proves which configuration the handler read.

Provider acceptance is not completion. Stop on drift, contention, unrelated work,
ambiguous delivery, unknown cost or exhausted limits. Preserve all rows, claims
and job identities; reconcile before any separately approved continuation.
Never reset state or blindly resubmit. A per-Job return to disabled is required,
not merely containment after an entire multi-Job acceptance batch.

The post-import envelope must bind the preflight digest and actual consumed
allocation; include terminal provider counts, exact independent key/hash/owner/
UTC/watermark agreement, checkpoint and derived-metric reconciliation, unchanged
legacy evidence and containment readback. Missing, failed or ambiguous evidence
leaves migration acceptance pending. Normal or scheduled execution needs both
phases plus separate activation approval. No result here authorizes Retell,
Production, customer traffic, financial actions or report publication.

This sequencing correction changes repository policy/tests only, not deployed
handler bytes or schema columns. It requires no unchanged-function redeployment.
Existing disabled mode, revision holds, outbox/checkpoint failures and the private
acceptance record remain the monitoring and rollback surfaces; no new service or
ongoing cost is introduced.

## Development Configuration

1. Select the exact final reviewed `main` commit. From a clean checkout, set `APPROVED_SOURCE_REVISION` to that lowercase 40-character revision and run `node tools/build-release-artifact.js`. The builder must return an isolated temporary `projectRoot` and manifest; it never deploys or stamps the checkout.
2. In the exported `projectRoot/functions/analytics_sync`, explicitly set `APPROVED_SOURCE_REVISION` again to that exact lowercase 40-character revision, run `npm ci --omit=dev --ignore-scripts`, and then run `npm run artifact:verify`. The release-only check requires that explicit approval input, compares it to the stamped source exactly, and validates the target descriptor, deployable JavaScript, package/lock binding, artifact boundaries, and installed production dependency tree without requiring the intentionally excluded source tests or builder. Verify the manifest and stamped source readback, and deploy only from that isolated export. Remove the temporary artifact after independent deployment readback.
3. Create or verify one private Function Job target named `analytics_sync` in the shared Revenue Desk project.
4. Create or verify the `RevenueDeskAnalyticsJobs` Function Job pool. Disable platform retries; the package owns durable retries.
5. Classify Development Cron prestate as absent, exact, drifted, or duplicate only after satisfying the complete-inventory gates in [`config/analytics-sync.json`](config/analytics-sync.json). An empty list is never absence until fresh proof establishes the response as one complete untruncated array, validates every item ID/name/execution-type/status, resolves pagination behavior, and excludes same-name collisions across execution types outside the documented pre-defined-only inventory. Before any create, also prove the fresh `Sylvara Catalyst Audit` singular Cron response shape: provider readback uses nested `cron_detail` with numeric schedule values, `target_details`, `jobpool_details`, and a numeric retry count rather than the create-request strings and flat request fields. Normalize only the documented fields through the tested projection and stop if any path, type, or lossless private ID is unavailable. For absent prestate only after those proofs, use the named `Sylvara Catalyst Changes` `create_cron_job` tool with the exact materialized argument template: `cron_execution_type=pre-defined`, `cron_type=Periodic`, `cron_status=false`, string schedule values `hour=0`, `minute=1`, `second=0`, `repetition_type=every`, and Job `RevenueAnalyticsSync` from source type `Cron` to target `analytics_sync` through `RevenueDeskAnalyticsJobs`, with `{}` parameters and `number_of_retries="0"`. Resolve organization, project, pool, and function IDs only from fresh private readback. Require the normalized exact disabled projection after create. Do not activate it in the provisioning packet.
6. Bind separate least-privilege Analytics read and write Connections. Each Connection must expose exactly one OAuth `Authorization` header and no query parameters.
7. Render [`config/analytics-model-contract.json`](config/analytics-model-contract.json) with `node tools/render-analytics-model-contract.js`. Build a schema-v3 `asset_creation` packet from complete fresh existing/missing inventory and a separate approval. Create or uniquely verify only the exact root folders `Revenue Desk - Data Model`, `Revenue Desk - Operations`, and `Revenue Desk - Customer Results`; keep `makeDefaultFolder=false` and omit `parentFolderId`. Stop on duplicate exact names, a non-root same-name folder, access ambiguity, or unexpected existing membership. The Changes connector has no folder-delete operation, so a partial empty folder is containment evidence rather than implicit cleanup authority.
8. In the exact Development workspace, create only the five absent fixed target names and their complete connector-compatible schemas. The connected `createTable` contract accepts only column name and type; `MANDATORY` and `PII` remain source-validation and classification rules and must not be sent or claimed as provider-enforced metadata. Stop on a same-name asset, unexpected column, type mismatch, existing share, or nonzero target row count. Independently read back and privately bind each returned view ID; never commit an organization, workspace, folder, table, query-view, report, or dashboard ID.
9. Create the four exact derived query views from the rendered SQL, then create every exact report payload still listed by the same `asset_creation` packet. Read back names, base views, report types, chart types, axes/operations, filters, user filters, and dependencies after every operation. A success response is not sufficient. The optional-evidence view must preserve `available` versus `not_available` state so a verified numeric zero cannot collapse into missing evidence. Any partial or ambiguous result stops the phase; build a new packet from fresh exact inventory so already created assets are omitted. A post-ambiguity packet must bind the prior packet digest, exact operation fingerprint, and its current authoritative evidence; it may classify the target only as proven absent or exact existing. Do not place any view until both dashboards exist and the separate placement phase has fresh concrete IDs.
10. Prepare every variable in [`functions/analytics_sync/.env.example`](functions/analytics_sync/.env.example) privately. Use lowercase `DEPLOYMENT_ENVIRONMENT`, replace every placeholder, preserve the five fixed public table names inside `ANALYTICS_TARGETS_JSON`, and insert only independently read-back private view IDs. The migration digest covers the reviewed **pre-import** envelope above. Keep an intentional `SOURCE_REVISION` hold until its exact cutover is approved; then bind the actual immutable installed revision, never only a parity label. Preparation is not a save or execution grant.
11. Leave the mode `disabled`, deploy only the exact `analytics_sync` target, and independently read the deployed source identity back.
12. Before requesting a canary approval, prove the exact Audit Job response shape and a lossless Job-to-execution-ID correlation. The documented Job response provides `job_id`, `job_status`, and `job_meta_details`, but no execution-ID field; a time-window or unscoped log search is not an acceptable substitute. If exact correlation is unavailable, the canary remains blocked. Under a separate exact canary approval only after that gate, manually submit the disabled Cron once with the exact headers, Cron/project path IDs, and same Job metadata. Require terminal `job_status=SUCCESS`, normalized exact Job metadata, and the `analytics_sync_disabled` event from an application-log query scoped to the proven exact execution ID. Keep the mode and Cron disabled. Treat no SDK, Data Store, Connection, or Analytics I/O as an inference from exact deployed-archive parity plus the reviewed disabled code path, not as direct provider I/O telemetry.
13. Move to `readiness`; run once and verify exactly two additive v2 Catalyst table contracts with zero Analytics calls.
14. After live-source parity, readiness and the complete pre-import envelope pass, temporarily select `active` only under the later controlled-call import packet above. Drive the one approved isolated test scope across its finite serialized Job executions, then restore `disabled`/containment. Complete post-import acceptance before any normal operation; activate Cron only through a separate exact packet after both migration phases pass. No first-import success is required before its own authorized first import, and no post-import requirement is waived.

## Report And Dashboard Assembly Gate

The Changes connector may create tables, query views, formulas, folders, and reports, but it does not assemble dashboards. Use the browser only after those connector operations and Audit readbacks are exhausted.

1. Verify all three folder IDs and all 20 rendered report IDs exist once and match [`config/analytics-model-contract.json`](config/analytics-model-contract.json) exactly. Build and separately approve a fresh schema-v3 `dashboard_assembly` packet that binds those concrete dependencies and current authoritative evidence plus an approval-bound operator attestation to the prior asset-creation operation-authorization ID and packet digest. The validator does not independently prove that history; verify the referenced private record before execution. List only dashboards still missing.
2. Assemble the exact titles `Free-Test Operations Dashboard` and `Customer Results Dashboard` in the signed-in Analytics console. Do not create a workspace or duplicate a report. Stop after each operation for independent readback; a partial or ambiguous result requires a new packet from fresh exact inventory.
3. After both dashboards pass readback, build and separately approve a fresh schema-v3 `folder_placement` packet. It must bind current authoritative evidence, all three destination folder IDs, all 31 canonical view IDs including both dashboards, every view's exact current/prior folder ID, and an approval-bound operator attestation to the prior dashboard-assembly authority ID and packet digest. Verify that private prior record independently. Use `moveViewsToFolder` for one canonical view per operation, omit views already in the correct folder, and verify membership after each move. An ambiguous move requires a new authority ID plus a fresh resolution binding and matching approval attestation to the prior authority and packet that proves the view is at its exact prior or target folder. Do not move a dashboard through the browser when the connector operation is available.
4. On the operations dashboard, lock hidden `ENVIRONMENT=development` and `ENGAGEMENT_TYPE=free_test`, keep optional client/deployment selectors, and assemble the required fixed `Tests Ending Soon` report filter from rendered `report_native_assembly`: Filters shelf / `EXPIRES_AT` / Relative / Hour / `Next48Hours` / Include Items. The createReport payload does not install this criterion. Save and independently reload the exact report; verify these four fixed criteria (Development, free test, live status, and expiry) and the seven axes. The optional Expiry Window selector may remain unset and may only narrow the fixed window. Do not substitute two calendar days or a selector default. Empty-table reload proves persistence only; rolling boundary and timezone behavior require separately authorized populated synthetic validation. Rebuild the private packet and obtain fresh exact-revision approval after source changes; prior approvals do not transfer.
5. Before any customer-result render, bind exactly one opaque `CLIENT_KEY` and one opaque `DEPLOYMENT_KEY`; keep both controls hidden and locked.
6. With an independent Audit identity, read back dashboard dependencies, access, shares, public/private links, embeds, export schedules, direct-user access, and exact folder membership. Require administrator-only workspace access, no public link, no embed, no scheduled export, and no direct customer access.
7. Build the private pre-render evidence envelope from fresh Catalyst checkpoint/outbox reads and independent Analytics reads for the complete included scope inventory. Keep both JSON files outside every Git working tree and run `node tools/evaluate-dashboard-pre-render-gate.js --evidence <absolute-private-evidence.json> --approval <absolute-private-approval.json>` from this component root. The command emits only the coarse verdict and reason codes, exits nonzero when blocked or invalid, and never prints a private payload or path. Require `ready`; missing evidence, timestamp-only evidence, a non-`Healthy` checkpoint, any checkpoint error/rejection, any unresolved v2 outbox row, a stale checkpoint deadline, scope omission/duplication, unverified binding/isolation, a duplicate key, a payload-hash mismatch, or a revision/watermark mismatch blocks operator acceptance. The evaluator does not change Analytics visibility. Until the verdict is `ready` and access readback passes, keep both dashboards unshared, unpublished, and unavailable to non-administrators. The Data Freshness report may show observed watermarks but must never emit or imply `Healthy` itself.
8. Run a synthetic two-client isolation test. Each fixed-client render must contain one client and one deployment; a missing/stale record type, unresolved checkpoint, incomplete evidence flag, null mandatory measure, or cross-partition row blocks operator acceptance and publication authorization.
9. Exercise both nullable customer widgets with two fixtures: analysis evidence complete plus explicit numeric zero must render `available` and `0`; missing/incomplete evidence must render `not_available` and **Not Available**. The state group must remain visible and unfiltered.

Browser assembly and visual inspection do not prove the data model. Preserve screenshots and returned IDs only in the approved private evidence package; commit only sanitized pass/fail readback.

## Synthetic Acceptance

Acceptance must cover:

- concurrent exact duplicate outbox creation converges on one provider-version-fenced `OUTBOX_KEY`, while a changed payload at the same provider identity and normalized source watermark is rejected before provider submission;
- a duplicate or swapped private target view ID, wrong table name/type, wrong workspace, wrong organization, or incomplete Get View Details response is rejected before write authorization or an import POST;
- raw names, phone/email fields, transcripts, audio/recording references, URLs, tokens, secrets, arbitrary nested JSON, and unknown fields are rejected;
- no cross-environment, cross-client, cross-deployment, or mixed-record-type batch;
- concurrent claim loses cleanly and fencing prevents a stale claimant from updating;
- a process loss after `Submitting` with no provider Job ID enters reconciliation rather than resubmission;
- bounded retry delays and terminal exhaustion;
- import pending, error, missing/expired, complete, rejected-row, and count-mismatch behavior;
- readback pending, error, missing/expired, duplicate, missing, extra, cross-partition, hash, and watermark mismatch behavior;
- an older unresolved row prevents checkpoint advancement;
- checkpoint update is monotonic and resumes safely after partial completion;
- timestamp-only dashboard evidence is blocked, and only a complete authoritative checkpoint/outbox plus exact Analytics readback envelope can return a ready pre-render verdict;
- optional bookable and office-follow-up evidence distinguishes a verified zero from missing evidence after report aggregation;
- Development readiness never calls Analytics;
- Production `disabled` and `readiness` never initialize the SDK or touch Data Store, Connections, or Analytics;
- caller-selected Job params are rejected; and
- logs contain only coarse state/count/revision fields.

## Readback And Completion

An import is not complete when the HTTP request succeeds. Keep every row nonterminal until:

1. an async import Job ID is durably stored;
2. official Job status is `1004` complete;
3. total and accepted rows equal the claimed batch and rejected rows equal zero;
4. a separate read Connection exports the exact record/client/deployment/environment keys, payload hashes, and source watermarks;
5. the returned set equals the expected set exactly;
6. no older unresolved row exists in the partition; and
7. the version-fenced checkpoint advances monotonically.

Official Job codes `1001` and `1002` remain pending; `1003` is an import failure; `1005`, an unknown code, an expired summary, or an ambiguous response requires reconciliation. Import summaries are short-lived, so polling is bounded and durable rather than an unbounded in-process wait.

Check the exact original string job ID in every [import status](https://www.zoho.com/analytics/api/v2/bulk-api/import-data-async/get-import-job.html)
and [export status](https://www.zoho.com/analytics/api/v2/bulk-api/export-data-async/get-export.html) response.
An export creation GET allocates a new job. A timeout after dispatch, an
interrupted `ReadbackStarting` transition or mismatched job IDs across a batch
requires reconciliation. Retain the original import ID and every recorded
export ID. Compare provider history and all batch members independently.
Do not reset the batch or reissue the export to discover whether it ran.
Only a transient failure of authorization or metadata lookup before export
dispatch can resume import polling
within the existing poll budget. After a confirmed export, poll only its
stored ID. Any manual invocation still requires a valid allocation.

The [Analytics client](functions/analytics_sync/lib/analytics-client.js)
requests `withInvolvedMetaInfo` on the view identity read before import,
before creating a readback export, and before reading a report partition.
Include one additional read and authorization in the export budget.
Check the exact organization, workspace, view ID, table name, and complete
set of visible non-personal columns. Unknown fields, changed types, new
defaults, hidden fields, or ambiguous metadata hold the operation. Confirm
the metadata fits the configured byte and time limits. Imports and export
creation also require the current service claim after authorization.
Expired claims require reconciliation. Leave already issued jobs intact.

Zoho returns `DATE_AS_DATE` for the Development date fields created as
`DATE`. This observation establishes metadata only. In a separately
approved populated test, verify nonzero UTC milliseconds, actual numeric
zeroes, optional nulls, booleans and a corrected fact through the exact
export path. Do not round or assume a timezone to pass the comparison.

Verify `CHECKPOINT_KEY` itself is nullable, unique and varchar(64).
The retained `CheckpointKey` has separate ownership. For a mixed table,
check the old source, inactive sync flag, destination and match fields
on insertion, replay, updates and report verification. Keep a clean v2
layout free of older fields. Race an ownership change against an advance
and a report refresh. A refresh may have committed before readback detects
drift. Withhold the report, preserve the row and reconcile before any
further operation. The local SQL tests cannot establish hosted atomicity.

Before an approved populated test, exercise the timeout and restart cases in
`test/service.test.js` and `test/analytics-client.test.js` under `functions/analytics_sync`.
During that test, compare the submitted and returned IDs at each phase and
confirm a single export per batch before accepting the readback watermark.
If an interrupted batch cannot be accounted for, leave sync disabled.

## Containment And Rollback

Containment:

1. Set `ANALYTICS_SYNC_MODE=disabled` and independently read back the exact function configuration before changing a Cron.
2. Disable a `RevenueAnalytics1m` match and independently read back `cron_status=false` only when the safe status shape is proven. Otherwise retain mode disabled, record Cron containment unproven, and stop before another mutation.
3. Accept a Job execution ID only from a shape-proven manual-submit `data.job_id` or a separately proven provider-complete Cron execution-history field. Cron create/resource `data.id`, `cron_detail.jobId`, and Job metadata/pool/target/function IDs are not execution IDs. Read every proven Job ID to a terminal state. If the surface cannot prove complete execution inventory, keep containment in place and treat the drain as unproven.
4. Preserve outbox, checkpoint, daily metric, report-run, legacy call, and canonical call rows.
5. Revoke or disconnect the write Connection only after confirming no other approved dependency uses it.
6. Record the last source count, normalized-key digest, provider Job IDs, target count, watermark, and unresolved state privately.

The Changes connector currently advertises a complete Cron body for `update_cron_job_status`, while the provider status-only operation is narrower. Prove the connector's accepted status shape without a mutation before using it. The full-body templates are not execution-ready until read-only evidence proves status-only/nonreplacement semantics and the closed-world policy accounts for every advertised schedule, end, notify, request, header, URL, retry, identity, and metadata field. Canonical-absent fields must be literally absent; nulls, empty values, defaults, unknown fields, and unproven absence fail closed. Never apply a full-body template to a drifted or duplicate Cron. If a safe status-only shape is unavailable, retain `ANALYTICS_SYNC_MODE=disabled`, mark disabled-Cron containment unproven, and stop; do not substitute browser control or an untyped write.

Prestate handling is exact and fail closed:

- **Absent:** create the exact disabled contract once, then independently read back every provider field.
- **Exact:** perform no write; preserve the one exact Cron disabled and repeat the readback.
- **Drifted:** contain mode first; disable and read back the one match only with a proven safe status shape. Otherwise record Cron containment unproven. Drain only proven Job IDs, preserve the predecessor definition privately, and stop for a fresh remediation packet.
- **Duplicate:** contain mode first; disable and read back every match only with a proven safe status shape. Otherwise record Cron containment unproven. Drain only proven Job IDs, preserve every definition privately, and stop without selecting or deleting a winner.

Rollback begins with mode-first containment, disabled-Cron readback only when the safe status shape is proven, and drain of only proven Job IDs. Preserve a preexisting exact Cron. A Cron created from absent prestate may be deleted only when a fresh live packet explicitly authorizes conditional rollback deletion of that exact created Cron ID; otherwise preserve it disabled. Deletion permanently destroys the Cron and associated execution history, so first preserve required sanitized private evidence and prove provider-complete terminal drain. After a delete, prove both complete name/ID inventory absence and the shape-proven get-by-ID not-found result. An ambiguous delete is never retried: retain mode containment, repeat both readbacks, and stop for fresh authority. Drifted, duplicate, and ambiguous-create states authorize no update, consolidation, retry, or deletion. Repository instructions alone never authorize deletion.

Source rollback is a reviewed redeploy of the previously proven source plus independent source/runtime and table readback. Do not roll back by truncating Analytics, deleting Catalyst rows, decrementing a checkpoint, or replaying an ambiguous submission.

Production remains dark regardless of a configured `readiness` label. A dark Production artifact requires only the lowercase environment, mode, exact stamped source revision, project ID, Job-pool ID, and the native title-case Catalyst environment identity. It requires no table, Connection, SDK initialization, or provider setup. Production enablement requires a separate reviewed code change, independent credentials and target tables, a fresh parity/migration package, and explicit approval.
