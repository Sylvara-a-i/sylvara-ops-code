# Single-use Form 2 reviewer for inactive Voice preparation

**Offline source only. No registration or execution authority.** This is a new private Development composition for one approved CRM-assisted After-Hours Journey. No HTTP handler, queue, production switch, credential, provider adapter or automatic fallback selects it. The existing controller and ordinary reviewer retain their Composite requirement. Keep issuance closed.

## Who can decide and what can change

**Installation hold.** The single-use flow stores `STATUS=private_committed` and `LAST_OUTCOME=signed_receipt_required` before appending the signed receipt. The pair is terminal even after signing. Ordinary Journey staging, approval, activation and preparation reject it. Only the [private reader](private-voice-evidence.js) may use the row for inactive preparation, after fresh signature, revocation, history and CRM checks. Its fingerprint binds the seal. Quarantine and independently reconcile any historical single-use rows recorded as ordinary `succeeded` before enabling a reader. Never rewrite a status to permit staging.

Before any hosted writer is selected, verify the installed readers against the same four V3 rows. Interrupt signing after the private commit, then independently verify no staging or control effects. On separate approved fixtures check valid, mismatched, expired, duplicate and revoked receipts. Only the valid case can return an unapproved inactive candidate. Keep private submissions isolated from ordinary writers and maintain independent carrier restoration even when signature evidence is unavailable.

The local four-identity reservation requires its own atomic storage proof. The demo's two-row reservation can leave a spent partial claim and cannot substitute for an atomic four-identity CRM boundary. Verify the real lease budget, automation suppression, residual connection permissions and downstream environment separately before any execution.

Use [createSingleUseReviewer](private-reviewer.js) with independently authenticated, pre-bound host dependencies. The operator can inspect and decide. Only the private writer can dispatch. Bind the exact project, organization, build, revision, Lead, intake Journey, Deal, Contact, Account, form identity and version, Issue key, full CRM preimage digest, storage identities, connection versions, principals, verifier key and authority epoch. A changed pin requires a new review. The inspector returns no writing capability.

Before Issue, have the independent reviewer [capture the assisted conversion](#capture-the-original-conversion-before-issue) in the approved Development project. Bind the resulting `form1ReceiptDigest` and `convertedAt` in canonical UTC in the private scope. The digest covers the destination, row, submission claim owner, fingerprint, revisions and timestamps. Never accept these pins from a form, the staging query or a client. Older scopes and approvals cannot be reused. Reconcile any existing effects before considering a fresh decision.

Supply `form1DestinationSha256`, the restricted `queryAssistedForm1` and the independent sandbox `conversionReader` to the private reviewer through `singleUseBackend`. Keep the Deal writer's grant unchanged. A sandbox organization check alone cannot establish Lead access. Before Issue, before claiming the submission and after the permanent reservation, verify the consumed Form 1 on both sides of a fresh native Lead read. Require the same original Lead, Journey, Account, Contact, Deal and conversion time. Conversion must follow or coincide with Form 1 consumption and precede or coincide with Issue. Each later `observedAt` must fall within its own fresh read. On an approved synthetic fixture, change the conversion or revoke the receipt during reservation. Verify no PUT, an unreusable reservation and a held submission.

The [grant policy](single-use-policy.js) requires an independent inventory for the exact writer. The protected review includes scopes, record counts, target fields, all writable fields across each module and an inventory digest. Keep the complete membership, roles, sharing, layouts, field rights, scope renewal and binding evidence privately available to the reviewer. The host must authenticate the source of these facts. A checksum or a self-declared flag cannot establish actual reach.

| Pinned mode | Required evidence |
| --- | --- |
| Minimum, preferred | Only `ZohoCRM.org.READ` and `ZohoCRM.modules.deals.UPDATE`. Effective reach is the one Deal and exactly [23 setup fields](crm-writer-permissions.js). Zero Contact and Account writes. |
| Residual, separately reviewed | Either the same scopes with additional effective Deal reach, or the explicitly enumerated five-scope grant including Composite and Contact and Account UPDATE. The authenticated decision must explicitly accept that exact broader grant and the bound operation. Its underlying permissions remain broader than the code. |

Neither mode admits a shared or administrative writer, an unexplained privilege, an incomplete inventory, an unauthenticated reviewer or a writer supplying its own audit. Independently bind and verify the separate read-only CRM connection. Never fall back to another credential or switch modes after a denial.

## Required setup before a native attempt

Supply `singleUseBackend.journalStorage` from the private host before Issue.
It must contain the two distinct physical table digests `claimTableHash` and
`commitTableHash`, plus `reader` and `inserter` bindings with `principalHash`,
`connectionHash` and `versionHash`. The lifetime journal requires six distinct
principals across its reader and inserter, the CRM reader and writer, the
reviewer and the auditor. The four Connections must be distinct. An auditor
who also reads CRM can pass the general grant check but cannot use this journal.

The private reviewer checks this structure before CRM reads and checks for
changes again before issuing the link. It cannot establish actual permissions
or table isolation. Independently verify those controls and preserve the same
manifest for the separate post-entry review below. Any change requires a new
review. The signed decision and the journal's final binding remain mandatory.

1. Reconcile the exact original Journey and all prior effects. Preserve the private preimage for all [required CRM fields](../functions/revenue_leak_test_setup_form/lib/crm-client.js) including both Deal projections and their common version. Match all relationships. Check the original submission, session, OTP, prefill, quarantine, canonical receipt, journal, approval and deployment state before any new activity.
2. The seven linked answers identified as missing in the retained handoff require separate owner-confirmed preparation before Prefill. Contact needs `Decision_Authority`. Account needs `Legal_Business_Name`, `Phone_System_Provider`, `Primary_Service_Area`, `Normal_Business_Hours`, `Field_Team_Size_Band` and `Services_Handled`. Verify the supported choices, exclude Other services and freeze both complete projections. The writer cannot fill or correct either record.
3. Require **Alert + Capture Callback** for both urgent and existing-customer handling. Verify email-only alert routing, an approved monitored recipient, time zone, monitoring acknowledgment, callback expectations and normalized phone values. No mobile alert, transfer, suppressed alert or promised callback. No delivery or call is part of this review.
4. Prove private access and physical identity of `Form2SessionsV3Runtime`, `Form2PrefillsV3`, `Form2SubmissionsV3` and `Form2VerificationProofsV3`, separate quarantine, a durable append-only journal and an independent signer and revocation authority. Exclude the non-runtime session table, probes and retired copies. Prove that old ingress, delayed deliveries, unsigned V3 consumers and other writers cannot act on this Journey. Independently check automation, queued actions, Cadences, review dispatch, subscriptions and callback isolation. An empty failed-entry view cannot do this.
5. Verify a named eligible host, effective access after renewal, continuous exclusivity, actual latency, zero incremental cost including any minimums and tax, and exact separate approvals. Reconcile the protected preimage and shutdown plan before opening any window. No timer, submission or live operation is authorized here.

## One acceptance sequence after separate approval

On every owner read, search the [Forms Records API](https://www.zoho.com/forms/help/restapi/v1/records/) by prefill with `status` set to `submitted`. Require exactly one entry and the same status in `data.info.status`. This check leaves independent signature verification in place. In a synthetic check, return `partially_saved` or omit the response status while leaving the entry unchanged. Both cases must hold the existing claim for reconciliation. Never resubmit to resolve an uncertain read.

For the single-use review, compare the same selected fields as the
independent reader. A single CRM read can include an unrequested top-level
`Owner` on a Contact or Account. Exclude only that extra field. Require
the record ID, revision, every selected field including explicit nulls,
and complete nested lookups. Hold on any other extra linked field or
changed selected value. Verify this through Issue, commit and private
Voice preparation. Do not issue from a partial snapshot.

**Before Issue** the single-use reviewer authenticates the request and rejects prior sessions. It checks both Connections against the pinned CRM sandbox, reads the linked Contact, Account and both Deal projections, and compares the complete current image with the approved snapshot. It rechecks session ownership, the grant and active authority before creating a session. A mismatch or timeout holds the attempt. The writer gets only an organization lookup during this check and must independently pass verification again at dispatch. This source adds no callable endpoint.

Verify every frozen [Form 2 field](../functions/revenue_leak_test_setup_form/lib/form-contract.js) even when the review digest matches. Include the first and last names, decision maker role, company name, canonical US business phone and approved team size. Check that the final linked values can round-trip without trimming or clearing a stale Other service detail. Preserve the Contact mobile as stored. The [Voice preparation](../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/free-test-preparation.js) requires single-line service area and hours text of at most 2,000 and 500 characters respectively. Correct unusable CRM source data only through a separate approved operation before pinning a new image.

The [Voice configuration](../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/validation.js) limits the company, alert recipient, forwarding administrator and rollback contact names to 120 characters each. The reviewer checks the frozen company name before Issue and the signed Deal names before taking a submission claim. On an approved synthetic fixture, verify a 121-character company blocks Issue without a session, and a 121-character submitted name leaves the signed evidence intact with no claim or CRM update. Check 120-character names through inactive preparation. Never truncate signed values or retry a held submission.

1. Follow the original CRM button through the bound one-use Issue, consumed email OTP, Prefill revision and native signed entry. Keep the existing 300-second maximum. Quarantine the exact 36-field submission independently. Close all ingress and drain in-flight work. Reject edits, duplicate entries, inherited deliveries or a missing owner-authenticated creation event. Require the exact form, native entry, Unique ID, signature field and matching creation-time attachment reference digest. A current attachment, timestamps or checkbox alone cannot prove creation-time presence. Reference evidence cannot establish signature image integrity or signer identity.
2. Inspect the closed comparison. Match the separate authenticated decision to the review and authority digests, grant, source, identities and expiry. Keep the canonical Deal lock, unique submission, consumed prefill and unchanged OTP lineage. Generate the configuration reference from the actual canonical submission row. Never write a preliminary submission marker.
3. [Reserve atomically](deal-entry-receipt.js) across the Deal, Journey, form-scoped entry and form-scoped Unique ID. No TTL or reclaim. Re-read the claim, native evidence, full preimage, exclusive fence, permission inventory, decision, closure and lease. Issue one conditional Deal PUT with the original `If-Unmodified-Since`, `trigger: []` and Cadence exclusion. Require explicit acknowledgment, a later CRM second inside the decision window, all 23 exact changes and unchanged protected and linked fields on independent reads. No Composite or Blueprint action is sent on this path.
4. Finish the session before recording the private commitment. Its existing `SUCCEEDED_AT` column records the commitment time. Compare the canonical V3 rows and conditionally append one Ed25519-sealed evidence record. Bind the original decision, grant, creation digest, immutable claim, complete CRM readback, canonical projection and write deadline. Verify the append and close the private writer. Preserve the decision, historical grant, committed time, closure and redacted receipt under independent controls. Keep raw form data, signature references and credentials out of the journal and logs.
5. Later, [readSingleUseStaging](private-voice-evidence.js) requires separate, current, revocable read-only authority bound to the committed seal, original grant archive, writer shutdown and exact reader. Verify fresh authenticated observations, independent CRM and canonical rereads and the existing Voice Journey verifier. The original write deadline still applies to the append. A later read neither renews the writer nor requires its credentials. Revoke review authority on drift or transition.
6. [prepareSingleUseInactive](private-voice-evidence.js) requires the original assisted Form 1 submission. Supply the approved `form1DestinationSha256`, a bounded `platformTimeoutMs` and a private `queryAssistedForm1` limited to the [source reader](../../revenue-desk-call-runtime/functions/revenue_desk_route_control/lib/configuration-source-reader.js) SELECT on `RevenueLeakTestRequestFormSessions`. Require one consumed, unrevoked session with the same Lead and Journey. Compare its complete selected projection to the preapproved digest before and after the native conversion read. Verify consumption before or at native conversion and conversion by V3 verification. Repeat the signed evidence read under the same authority. Stop on any mismatch, missing source or ambiguity. No public fallback is allowed.

   The [local validator](../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/free-test-preparation.js) preserves the older, unchanged related versions and actual V3 chronology. The ordinary validator retains all three Composite version checks and its original ordering. The candidate remains unapproved and inactive. Do not invoke the ordinary staging writer, which can change CRM state. Only a later separately approved manual [Confirm Authorization](../../../zoho-crm/free-revenue-leak-test/config/automation-contract.json) can change the business state. No route, go-live or report authority follows.

   The private `createSingleUseStagingReader` adapter requires the same assisted readers and pins as `prepareSingleUseInactive`. Before returning a restricted bundle it repeats the full check on every read, even after a successful read on the same adapter. On a disposable synthetic fixture, revoke the original Form 1 receipt or change the native conversion and verify that no bundle is returned. The step 5 diagnostic exposes only a fingerprint and status. It cannot substitute for this check.

## Capture the original conversion before Issue

After one approved synthetic conversion, call
[`captureAssistedConversion(host)`](private-assisted-readers.js) in the private
Development host. Supply the [same two restricted readers](#read-the-converted-lead-and-the-inactive-deal),
complete grant review, clock, runtime check and private configuration.
Set `host.pinned` from the reviewed project, organization, original Lead,
Journey, Contact, Account, Deal and reader, writer and reviewer identities.
Omit both `form1ReceiptDigest` and `convertedAt`. A previously reviewed pair
must go through the ordinary pinned checks. Never replace it by recapturing.

The host reads all 27 [Form 1 fields](../../revenue-desk-call-runtime/functions/revenue_desk_route_control/lib/configuration-source-reader.js),
including an explicit empty revocation field. It checks the
[native Lead conversion](../../revenue-desk-call-runtime/functions/revenue_desk_route_control/lib/configuration-conversion-reader.js)
after consumption, confirms the same inactive After-Hours Deal before
Issue and compares a second complete session read. The synthetic path
used two session queries, four CRM organization checks, two CRM record
requests and twelve managed credential lookups. Measure the actual
Development budget before use.

Keep the frozen two-value result private. Compare it independently and
include it in the separately reviewed scope only after confirmation.
The host cannot issue a link, sign a decision or update a record.
Issue still checks the full Contact, Account and Deal preimage and reads
the original receipt and conversion again. On a missing field, changed
record, expired grant or uncertain read, withhold the pair and reconcile
the original evidence. Leave the Lead, session and Deal unchanged.

## Read the converted Lead and the inactive Deal

Use [createForm2VoiceReaders](../../revenue-desk-call-runtime/functions/revenue_desk_route_control/lib/crm-client.js)
only in the private Development host. Supply the verified test organization
and digest, the sandbox v8 endpoint, a bounded operation timeout and the
Lead, Deal and Journey from the signed scope. Construct two separate
managed readers. Each supplies its reviewed `connectionLinkName` and
`authorization` resolver. Check the effective users and scopes independently.
Two different link names and credentials do not establish independent users.

Pass the returned `crm` and `conversionReader` alongside the original
private staging inputs. Each read verifies both current grants with
[Get Organization](https://www.zoho.com/crm/developer/docs/api/v8/get-org-data.html)
and checks that they stay unchanged through the response. The original
converted Lead and the selected Deal use separate
[record reads](https://www.zoho.com/crm/developer/docs/api/v8/get-records.html).
Check the field projections and actual API budget before a hosted trial.
Do not point this adapter at a live Deal or give it a writer.

For the combined private path, use
[`createPrivateAssistedReaders`](private-assisted-readers.js) with two
trusted Development app instances, frozen SDK configurations, the original signed scope,
the complete reviewed connection identities and a fresh runtime check.
The host must verify the same project, function pool, invocation and
withdrawal status every time and supply the remaining authorized time
in milliseconds. Identity-only checks do not establish physical grant
versions or the effective users. Fail closed without these proofs.

SDK 3.4.0 uses user scope for ZCQL and admin scope for managed Connection
lookups. Supply a strict user `app` for the table reads. Bind a separate
strict admin `connectionApp` to the same project inside the protected
connection host for the two reviewed CRM lookups only. The admin SDK
identity may have wider access than these two operations. Independently
verify that reach and the isolation of the private host before use. Never
grant the table reviewer admin access or reuse an implicit default app.

SDK 3.4.0 initializes a mutable project configuration. Before binding any
of these clients, independently verify the Development project, service
origin, effective identity and permitted operations for each. Then freeze
each verified client’s `config` object in the host, including the separate
receipt writer if present. Leave the SDK service cache mutable. A frozen
configuration alone proves neither identity nor permission.

Pass the three returned readers to `prepareSingleUseInactive` with the
independent staging inputs. They can read only the original consumed
Form 1 projection, conversion and inactive Deal. The query must match
the fixed Journey statement. Compare the [original receipt](assisted-receipt.js)
before and after the conversion read. Preserve the existing independent
V3 and related-record checks. No ordinary staging handler is registered.

Budget both Deal reads and the intervening conversion. The synthetic
success path used two session queries, six CRM organization checks,
three CRM record requests and eighteen managed credential lookups.
Additional staging and authority checks are separate. Verify actual
latency and cost before a hosted run. The earlier identity check cannot
authorize these operations. On a timeout or withdrawal, close the reader
and reconcile the original run. Never repeat the submission.

On synthetic data, first verify a committed V3 receipt leads only to an
unapproved candidate. Then change the conversion target, rotate a grant
during readback or remove a required field. Each should withhold the
candidate. On any discrepancy stop the private reader and preserve the
original decision for reconciliation. No new submission or update is needed.

## Review the inactive Telnyx handoff

Use [createTelnyxInactiveReader](private-telnyx-inactive.js) only inside
the private Development host. Supply the original signed staging options
and a separate `{ app, connectionApp, grants, checkRuntime, fetchImpl, review }`. The
host verifies the runtime revision, project, read-only access and expiry.
Pin the three existing Voice tables, the original Form 2 evidence revision
and the current Voice revision separately. Use the After Hours Only
interpretation above without a deployment ID. The reader constructs the
paired CRM readers itself. It cannot issue a form or invoke a writer.

The paired connections target isolated CRM. The original test Deal is
in live CRM. Keep that handoff on hold until a separately reviewed reader
can verify the original organization and Deal. Do not substitute a copy,
change the host on an existing grant, or infer a carrier release from a
configuration version. Keep the reporting partition separate from the
provider deployment ID.

Call `read()` for a private proposal. Keep the complete result in the
restricted host. Never log or display it. Bind its fingerprint to a separate
review decision. Before any later use, call `read(expectedFingerprint)`
on a fresh reader and use only the returned proposal. Every read checks
the assisted evidence again and makes six additional bounded ownership
queries across receipts, configurations and deployments. A match under
either provider, withdrawal, an ambiguous read or any changed fingerprint
holds the handoff. Reconcile the original records before continuing.

The proposal uses the original Journey's claim and deployment keys, reserves
no row and grants no route, notification or CRM authority. Negative reads
cannot exclude a concurrent writer. Require the separately reviewed claim
below before storing any configuration. Preserve the existing Retell restrictions.
Require separate carrier assignment, restoration and activation evidence.
This module has no registered endpoint and is outside the ordinary Form 2
package. Check the packaged private host and actual read budget before use.

## Claim the inactive Journey

The [private claim](private-telnyx-claim.js) has no installed handler. An
insert consumes the original Journey's shared provider key permanently.
Never use the original key to test the transport. A verified claim grants
no configuration write, CRM transition, notification, billing or routing.

1. In a private host bind the same verified Development project and
   reviewed revision. Require two distinct strict users for the receipt
   table, an independent Select reviewer and an Insert-only writer.
   Confirm the unique mandatory event key, absence of competing writers,
   no update or deletion, and the reviewer's visibility of the writer's
   encrypted row. Verify the SDK build, expected origin, disabled debug
   logging and zero automatic retries, including the job and transport.
2. Bind `access` outside the request. Pin a separate owner verification
   key and `storage` with its public key hash, both effective principal
   hashes and the inventory hash covering grants, schema and runtime.
   `readAccess` must independently authenticate the current role, attempt,
   review scope, withdrawal state and observation time on each challenge.
   A matching caller-supplied object cannot establish access.
3. Call `openTelnyxClaim(options, host, access, writer, proposal.fingerprint)`.
   Independently review the exact configuration and operation. Sign only
   `claimMessage(ticket)` for this fresh random attempt. Archive that
   ticket and signature privately before invoking `claim(signature)` once.
   Never log these inputs. The worker checks the assisted evidence again,
   verifies the physical key and rechecks authority before releasing the
   single streamed insert. JSON insert helpers can retry on socket errors.
4. On a missing or uncertain reply, use only `reconcileTelnyxClaim(options,
   host, access, ticket, signature)` with fresh read access to the original
   row. Recovery requires no writer or managed CRM connection. A missing,
   changed or ambiguous row stays on hold. Do not re-sign or repeat.
   For containment withdraw the writer and preserve all evidence.

Before installation, test two independently authorized contenders in
isolated Development with a disposable synthetic Journey. Require a
single winner, one rejection, exact independent readback, lost-response
recovery after restart and no downstream action. Verify the actual
permission split and body timing. SQLite coverage alone is insufficient.

## Recheck an existing claim before configuration review

Keep the signed ticket, signature and first independently reconciled row ID
in the restricted archive. Use [readClaimedTelnyxConfiguration](private-telnyx-inactive.js)
with the original options, host, access and that exact `{ ticket, signature, rowId }`.
There is no writer argument. The ordinary proposal reader still rejects a
claimed Journey. A fresh read can outlive the insert window only after
shutdown. Verify the signed V3 journal, independent current staging ticket,
paired CRM read grants, consumed Form 1, native conversion and unchanged
inactive Deal. Never substitute an isolated copy for the original live Deal.

For each fresh `review` challenge, `readAccess` must independently supply
`archivedRowId` from the original decision and verify `writerDisabled`.
The original insert-only permission inventory remains pinned. The reviewer
must see exactly that one physical receipt across both providers and no
configuration or deployment. Each side of the conversion check reads the
receipt identifiers, the exact original receipt, configurations and
deployments. A duplicate, changed key, missing grant or revoked permission
holds review. Preserve the evidence. Never insert again.

The private result contains a proposed row and the runtime snapshot
fingerprint. Keep both private. The creation time is the signed proposal
time. The number remains unassigned, activation time is null and the
configuration and recipient remain unapproved. The projection checks the
repository schema only. Verify installed metadata, actual access, ownership
queries and recovery on a disposable Journey before any separate storage
decision. No insert, deployment, CRM transition, routing, message or charge
is authorized. Disable the reader and preserve the original claim on drift.

## Bind the two column readers

Use [createTelnyxMetadataReader](private-telnyx-metadata.js) in the private
Development host. Bind a separate function per table using the existing
reviewed Select identity, inventory and runtime check. Pin each physical
table ID digest as `tableHash` on its own access object first.

```js
original.readMetadata = createTelnyxMetadataReader(options, host, original, "RevenueDeskEventReceipts");
access.readMetadata = createTelnyxMetadataReader(options, host, access, "RevenueDeskConfigurationVersions");
```

The host must verify the active principal, inventory and remaining time
on every `checkRuntime()` call. Keep the managed CRM connection app and
both writers outside these readers. The challenge fixes the project,
table and inventory. Each reader only issues a column GET. A strict SDK
scope cannot switch to a different identity during a request, so the
reader refuses implicit and admin apps before login.

Run `node --test private-telnyx-metadata.test.js` in this directory.
It compares both requests with SDK 3.4.0 using synthetic HTTP responses.
This verifies the request format only. Check the actual Select user's
access to column metadata independently before using the result. On a
denial, stale grant, missing audit flag, timeout or schema change, stop
that reader and preserve the original record. Never escalate to admin,
fall back to a row query or retry the insert.

## Store the reviewed inactive configuration once

The [private operation](private-telnyx-claim.js) has no installed endpoint.
Only a separately approved disposable Development Journey is eligible for
qualification. The original live CRM Deal remains outside the paired grants.
Never use that Journey, a copy or a prior approval to test this transport.

1. Confirm the same strict Select user can read all 19 application values
   including the encrypted payload. Disable the claim writer. Bind another
   strict user exclusively to Insert on the original configuration table.
   Require independent proof of no alternative writer, update, delete,
   automatic retry or table replacement. Verify runtime patch, SDK version,
   project, origin, disabled debug logging and actual grant lifetimes.
2. Keep the original claim access and archive. Bind separate configuration
   access with the owner verification key, the Select and Insert identities,
   the new inventory digest and `tableHash` over the physical table ID.
   A private `readMetadata` observer must independently verify each fresh
   challenge, table name, project and inventory digest. Return the matching
   metadata-only observation and all columns. Require the Boolean
   `audit_consent` flag to be true on the encrypted `CONFIGURATION_JSON`
   column. Never pass an administrative
   credential to either row principal. Existing strict-user claim checks
   can still read their event key directly. A denial permits no fallback.
3. Call `openTelnyxConfiguration(options, host, original, archive, access, writer)`.
   Review the reconstructed row privately. Independently verify the entire
   row digest and sign `configurationMessage(ticket)` once. Keep the signed
   attempt in a private immutable archive. For each `readAccess` challenge,
   resolve that one attempt and signature digest independently by scope.
   Never replace it or sign a second ticket for the same claim. Refuse
   installation if the host cannot enforce exclusive archival and access.
4. Invoke `store(signature)` once, with no scheduler retries. After login
   the worker checks ownership, metadata, staging and grant status before
   releasing the body. The unique version ID prevents duplicate rows.
   [Independent verification](private-telnyx-configuration.js) requires the
   same physical row on both ownership reads, every mandatory value and an
   explicit `ACTIVATED_AT IS NULL` match. Repeat that full query after
   rechecking ownership and permissions. An exact match proves stored state
   only. The table does not record which process inserted the row.
5. Disable the writer on completion, timeout or uncertainty. Retain the
   first verified version row ID alongside the original decision. A null
   `archivedVersionRowId` is valid only before any successful verification,
   including an interrupted first read. After the first success, the
   independent archive must always supply that exact physical row ID.
   Stop if it is lost. Never reset the archive to null.
   With fresh read-only authority and evidence of shutdown, call
   `reconcileTelnyxConfiguration(options, host, original, archive, access, ticket, signature)`.
   Preserve both receipts and hold a missing, conflicting or replaced row.
   Never retry the insert, alter the version or use a new signature.

Before acceptance, test two contenders, lost responses, delayed login,
withdrawal during dispatch, a second provider row, a changed table and
cold verification on disposable targets. Compare whole-row readback and
check for zero CRM, deployment, notification, routing and billing effects.
Storage grants no approval or activation. The number stays unassigned.

## Single-use Development storage candidate

[The private journal](catalyst-single-use-journal.js) is unregistered and has no provider transport. Only the original controlled Journey is eligible. Each of two dedicated private tables would permit one insert over its entire lifetime. A mandatory unique constant `SLOT` in the first row spends all four pinned hashes together. The second table's constant slot binds the sealed receipt to that exact claim row and MAC. No new slot can be generated by changing a Deal, decision, build, epoch or signing key. **The uniqueness constraint alone cannot prevent another writer using a different slot.** Require independent proof of one exclusive insert path, no alternate principals, no update, reset, deletion, TTL, table replacement or future reuse. Reject the design if those controls cannot be maintained.

1. After the native entry exists, separately authenticate the operator's approval of the full pinned policy, exact reviewed intent including both entry identities, and storage manifest. Retain the approved `journalScopeDigest` independently. The manifest binds both physical table identities and separate managed insert and read principals, connections and versions. Verify these independently of the CRM writer, CRM reader, reviewer and auditor. A locally generated digest or claimed privilege cannot authorize a write.
2. Supply bounded authenticated readers for the approval and both tables. Require challenge freshness and an exact, complete read of each private table with a two-row limit. Reject pagination, extra rows, unexpected fields and drift. Independently verify the target, binding and deadline before each single insert. Require one explicit insert acknowledgment and a matching independent read. Never infer ownership from a preexisting row. Shut down the writer before constructing the separate read-only history. Bind its `readCommit` time and seal digest into the independent staging ticket. Preserve all other staging checks.
3. Each reservation or append has one cumulative five-second budget, cut short by the earliest lease, intent, session, prefill or review expiry. The reviewer aborts its signal on timeout. Require the managed transport to honor that signal and invoke `beforeDispatch` synchronously after identity resolution and immediately before I/O. An already sent request remains uncertain on timeout. The signed evidence deadline applies independently of this shorter dispatch budget.
4. Prove the signed projection fits the private receipt column and round-trips exactly. The 8,192-byte UTF-8 limit is a local ceiling. Verify actual provider capacity separately. Require authoritative commit times with millisecond precision on a qualified clock. The receipt must commit at or after signing and strictly before expiry. A coarse, inferred, late or uncertain time blocks staging. Independently measure every audit and read within the actual lease and costs.
5. Use separately approved disposable synthetic targets for qualification. Race two independent contenders, force a lost response and a late append on separate targets, then verify each preserved row through the independent reader after restart. Prove zero CRM or routing effects. Never consume the original slots for a test. On failure, disable both insert capabilities, revoke staging and preserve all claims, receipts, physical table identities and authorization evidence for reconciliation.

## Recheck the saved version before a manual transition

Use [reviewStoredTelnyxConfiguration](private-telnyx-inactive.js) only
in the private Development host, on the original disposable Journey.
Keep both insert users disabled. Storage recovery can establish the first
physical version ID without CRM. This separate review requires that ID
to be archived already, along with the original claim ID, both signed
attempts and their independent permission records.

1. Bind fresh paired CRM read grants, the current read-only staging
   authority and the same monitored After Hours Only interpretation.
   Require both independent storage authorities to attest `review`
   mode and disabled writers. Resolve `archivedVersionRowId` from the
   version authority without sending it a proposed row ID.
2. Call `reviewStoredTelnyxConfiguration(options, host, original, archive,
   access, ticket, signature)` with the archived configuration ticket
   and signature. No writer, row payload or selected record ID is accepted.
   The original insertion windows may have expired. The current review
   grants must stay valid throughout.
3. Require `inactive_configuration_revalidated` only after the signed V3
   history, current CRM records, consumed Form 1 and conversion agree with
   the original claim and exact stored version. Check both provider
   namespaces and the full inactive row before and after the assisted
   reads. Keep the result private. It grants no transition, approval,
   deployment, telephone assignment or notification.

Budget two assisted passes. The last one starts after the final storage
permission checks and repeats the signed evidence and CRM comparison
under the same staging ticket. It checks the exact physical claim on
both sides of conversion without requesting another storage grant.
The synthetic success case used four Form 1 reads and 18 paired CRM
requests, in addition to the private evidence and storage reads.
Measure the hosted total and hold on any expired grant or deadline.

For isolated acceptance, withdraw the staging decision during the last
permission check, advance the Deal, revoke Form 1, replace the claim,
add an older provider's conflicting record and test expired grants.
Each case must hold without another insert or CRM update. On drift, keep
routing disabled and reconcile the original evidence. Do not reissue
either operation.

## Reconciliation and checks

Stop on a 412, timeout, unknown reservation, partial read, changed permission, wrong clock or uncertain append. Disable the writer, revoke review authority as appropriate, retain claims and independently read the original records, journal and V3 state. Never replay a PUT or infer success from a matching marker or a succeeded V3 row alone. Require separate review for any conditional repair against a verified postimage. Never delete anti-replay evidence. Offline rollback is removal of this unregistered composition without changing provider state.

The synthetic success trace counts six Setup CRM GETs before Issue and 44 more Setup CRM GETs and 15 native Forms evidence reads from closed inspection through final readback. The three assisted checks add six Form 1 reads and three native Lead reads. The 30-second lease includes 27 Setup GETs, nine Forms evidence reads, two Form 1 reads, one native Lead read, one PUT and additional store, grant, authority, proof, journal and signer operations. Measure provider cost and latency separately. Reservation and rechecks precede the independent HTTP timer. At dispatch the full PUT budget must still fit inside the earliest deadline. Writer review ends no later than 60 seconds after closure.

From the checkout root on Node 24, run the focused synthetic checks.

```powershell
node --test src/zoho-catalyst/revenue-leak-test-setup-form/tools/private-assisted-readers.test.js
node --test --test-reporter=spec --test-name-pattern="^single-use |lifetime (journal|insert)" src/zoho-catalyst/revenue-leak-test-setup-form/tools/evidence-first.test.js
```

The [fixtures](evidence-first.test.js) exercise the existing reviewer and signed reader through the lifetime journal with a synthetic storage transport. Separate SQLite checks model four unique claims in one insert, conditional evidence append and a fresh connection per operation. Hosted atomicity, credentials, native signature history and actual delivery remain unverified.
