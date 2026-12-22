# Deal-bound test report delivery

The delivery path remains disabled. The owner-side connector verified
the five optional Deal fields on September 30, 2026. A metadata check on
December 20 confirmed all five field types and all six delivery statuses
on the same layout in the live organization. This establishes neither
Development schema parity nor the delivery worker's permissions.

The Free-Test Deal owns each report pair and send history. Existing Account_Name,
Contact_Name, Deployment_Record_ID and Configuration_Version remain authoritative
join fields. Lead conversion uses verified native lineage, not email matching or
the mutable Account lookup alone. Repeated tests retain separate deployment and
report histories; correcting an artifact does not repeat its initial send.

## CRM fields and proposed buttons

Before enabling the projection, recheck the target layout, dependencies
and effective profile access. Confirm the URL supports 450 characters,
the revision supports 64 and the recipient supports 100. Hold longer
addresses before claiming the update. Never shorten or substitute one.

| Deal field | Type | Purpose |
|---|---|---|
| Test_Report_PDF_URL | URL, optional | Authenticated private exact summary revision. Populate only after actual WorkDrive version-link semantics and permissions pass. Never public-share a report. |
| Test_Report_Revision | Text64, optional | Exact canonical manifest digest, never an HTML generation key or latest-file guess. |
| Test_Report_Recipient_Email | Email, sensitive, optional | Explicit selected report recipient bound to this test and verified native Contact relationship. No alert/signer/Account-email fallback. |
| Test_Report_Recipient_Verified_At | DateTime, optional | Display verification time; encrypted canonical evidence digest and recipient revision remain in ReportRuns. The timestamp alone confers no authority. |
| Test_Report_Delivery_Status | Picklist, optional | Held, Pending, Provider Accepted, Inbox Receipt Verified, Failed, Unknown. Never label provider acceptance as delivered or read. Verify the target picklist before use. |

View Test Results opens this Deal's exact stored summary, after authorized scope,
immutable bytes and revision verification. The iPad handoff must prove readable
private access, exact revision, and safe failure for missing permission or stale
links. Account related Deals provide company context; Leads receive no report
ownership or automatic send action.

Send Test Results shows a confirmation containing the exact PDF revision and
verified recipient. It resends only after a provider-accepted initial send. The
UI retains the same confirmation ID while busy, disables the confirmation button
after submission, and does not create a fresh confirmation on double tap. Server
CAS still prevents duplicate dispatch when the same confirmation arrives twice.
The confirmation expires after 15 minutes or at recipient expiry, whichever
comes first. Before displaying the address, recheck the operator's permission
and the recipient's validity after saving the confirmation. Check the deadline
again when returning the address to the operator. A changed report or
recipient requires a new confirmation. No live button endpoint is assumed.

## Protected construction and standing initial workflow

report-delivery-control.js accepts trusted adapters, never browser-supplied email,
PDF, sender or eligibility. Its default autoDeliveryEnabled=false contains the
workflow until installed acceptance. After acceptance, the existing terminal
report workflow calls initial using the authenticated system principal and
canonical Deal. Only the summary is attached; the supporting packet stays private.

readSnapshot must derive completed/fresh/validated from the complete canonical
report checkpoint and partitions, independent safe stop/restoration, immutable
accepted two-artifact manifest, exact Deal/test/configuration and verified native
Contact relationship. It must also verify explicit recipient selection, current
eligibility/suppression and nonexpired recipient attestation. Raw lookup/email
matching, completed forms and storage success are insufficient. A partial report
or uncertain recipient remains held. Owner review remains available separately;
the specific standing initial-summary authorization does not fabricate review.

Existing encrypted ReportRuns stores exact recipient/PDF snapshots, durable
initial/resend claims and accepted provider proof through report-run-store. No new
table, queue, cron, storage platform or folder restructure. Initial identity is
deployment-wide, excluding report revision and email so corrections cannot send
again. A conflicting client/Deal binding holds. Unknown or failed dispatch never
expires or automatically retries. Exact independently correlated provider
acceptance may reconcile a lost response without another send.

Keep the exact number from the [WorkDrive versions response](https://www.zoho.com/workdrive/developer/docs/api/v1/get-file-versions.html),
including a trailing decimal. For example, if the raw value is `3.0`,
[download](https://www.zoho.com/workdrive/developer/docs/api/v1/download-file.html)
using `version=3.0`. A numeric conversion may produce `3` and fail to find
that revision. Do not fall back to the latest file or try alternate selectors.
Require a unique matching resource, version ID, exact number, size and
approved digest. If the current file size has changed since approval, hold
the original receipt for reconciliation even if an older revision exists.

The original WorkDrive destination approval must remain current through version
selection, download and the final ledger checks before returning bytes. Recipient
verification must still be current after final authorization and before each
CRM request for a new send, including Contact and email history reads,
attachment upload and email dispatch. Each deadline is exclusive.

If only recipient verification expires in transit, current execution authority
permits recording an upload receipt or send response. Block any further send.
If execution authority also expires, preserve the last durable state. An upload
may have only an `upload_started` claim. An `uploaded` receipt cannot establish
whether CRM accepted a message. Hold either case for separate review.

Two holds need operator review. A consumed claim never authorizes replay.

- **Lost send response.** The terminal worker returns
  `delivery_reconciliation_required`. Before recipient expiry, an authorized
  repeat may reconcile exact CRM evidence without sending again. At expiry,
  the worker returns `held` before the email lookup. The original
  `dispatch_started` row remains `ReconciliationRequired`. The sender's
  read-only lookup capability grants no independent access. Preserve the
  operation and seek separately authorized evidence review.
- **Expired CRM update.** If the private link expires after the CRM projection
  claim and before the queued PUT, the writer reports
  `REPORT_CRM_PROJECTION_HELD` with `ambiguous: false` for that attempt.
  The `dispatch_claimed` row persists. Renewing the link alone cannot authorize
  another PUT. A repeat without an exact independent CRM readback stays held.
  Preserve the claim and review the five CRM fields against the original patch.

authorize must validate actual authenticated owner/system identity and per-Deal
view/initial/resend permission. readSummary must retrieve the immutable accepted
WorkDrive version privately. sender must be a fixed qualified sender/reply path,
single request with no implicit retries, bounded payload/response/deadline and
cancellable transport. lookupAcceptance must prove exact operation identity,
recipient attestation and PDF bytes; subject/date-only matching is insufficient.
No existing Mail send grant or provider idempotency contract is assumed.

Deadline cancellation bounds local admission, not the provider's remote outcome.
Claims consumed before dispatch preparation may require operator reconciliation
if a subsequent read fails; they never grant a retry. Disable auto admission for
containment; retain receipts and reconcile any in-flight send. Email cannot be
retracted by rolling back source. Inbox/read/follow-up remain Unknown until their
separate authenticated evidence contracts are qualified; no unsupported receipt
or read tracking is installed.

## Remaining installed acceptance

Verify actual schema/encryption/CAS, protected runtime construction, CRM button
authorization and native lineage, exact version link/iPad behavior, qualified
sender connection/scopes and no-cost allowance, suppression/recipient selection,
automatic terminal hook, provider correlation and separate inbox evidence.
Source tests use synthetic bytes and example.com mailboxes; no emails are sent.
Package/extracted and installed-state verification are separate from source.

## Qualified configuration handoff

Fresh read-only metadata confirms Sylvara.ai, one existing Deals Standard layout,
and independent creation/readback of these five exact API names. They are optional;
no required flag, default recipient, public URL or initial-delivery trigger.
URL uses website type with maximum450 characters, revision uses text length64,
recipient uses email length100, verification uses datetime, and delivery status
uses picklist with identical display/actual values listed above. Never truncate
an address or URL; an unsupported value holds configuration/delivery.
Use the existing Standard layout explicitly. Preserve existing protected-field
profile permissions: owner/admin read_write, ordinary profile read_only; do not
accept the API default granting every profile access. Verify supported field
creation/encryption and exact returned API names before attaching any reader.
No compliance setting, profile expansion or new access group is required here.

Configuration order: retain the verified optional fields; bind authenticated
Deal-scoped view and resend handlers; create View Test Results and Send Test
Results using actual verified handler function IDs; bind recipient selection to
native Contact lineage and private canonical attestation; wire terminal report
completion to initial delivery with auto admission disabled until installed
acceptance. No placeholder endpoint/function ID or generic CRM email action.

CRM projection maps canonical provider acceptance to Provider Accepted, uncertain
consumed dispatch to Unknown, pre-admission eligibility failure to Held, and
known rejection to Failed. Pending does not mean sent. Inbox Receipt Verified is
reserved for a separately qualified receipt contract and is never synthesized.
The canonical encrypted delivery ledger remains authoritative over these display
fields. CRM verification time alone cannot authorize delivery.

With CRM projection enabled, a lost attachment or send response can add one
conditional update to show Unknown. Verify the exact operation, private
summary revision and recipient against the encrypted ledger. A replay of
an accepted initial send cannot clear an unresolved or rejected resend.
Keep the last resend confirmation for the same revision and recipient
even if CRM already shows the expected status. An earlier or tied
confirmation cannot supersede it. Reconcile the original operation
under current authority. If CRM also lost the update
response, independently match all five fields before advancing the status.
Never repeat an uncertain update, upload or send.

During controlled Development acceptance, check the initial delivery and a
separately confirmed resend. Verify Unknown while the outcome is unresolved,
then Provider Accepted only after exact provider evidence. Confirm there was
one attachment and one send per successful operation. Leave an uncertain
upload unresolved if no exact receipt exists. Keep the private Telnyx QA
summary outside these delivery operations.

Ordinary optional schema/layout/button and existing configuration work is within
the authorized no-cost milestone. New persistent Mail, WorkDrive or PDF OAuth
Connections/scopes, runtime-principal permission expansions, provider conversion
quota uncertainty and actual recipient emails are separate gates. Read-only
metadata and injected transport tests do not dispatch mail or provider requests.

## Implemented runtime wiring checkpoint

The controller recognizes report_delivery_v1 on its existing authenticated
approval-control route, before CRM control writers or any Retell construction.
Only view, prepare_resend and confirm_resend commands are admitted. The actor is
the authenticated controller principal digest, never a JSON actor or recipient.
The protected reportDelivery factory remains unbound in the default entrypoint.

The reporting factory can attach the delivery factory to its existing terminal
pair hook. The runtime accepts the verified pair state and projects only safe
report/delivery statuses. Stopped reports remain held for initial delivery.
Corrections reuse the original initial-send claim and cannot inherit acceptance
for different PDF bytes or recipient verification; manual resend is separate.
The exact expected manifest is checked before the initial claim.

create-report-delivery-factory constructs the real encrypted ReportRuns adapter,
managed runtime-only Mail authorization, canonical scope-to-Deal resolution and
control/handlers. Its protected createReaders installation dependency must bind
actual complete canonical/Analytics selection, explicit private recipient
attestation, native conversion, immutable WorkDrive byte retrieval, qualified
private version link and per-Deal/action authorization. No request/environment
switch supplies these readers or makes them qualified. This dependency is still
unbound; factory/source tests are not operational acceptance.

The CRM reader selects only the exact installed report APIs and Contact Email,
with native cancellation across authorization, headers and body. The snapshot
join requires completed canonical report evidence, immutable native conversion,
matching deployment/configuration/manifest and exact explicit recipient evidence;
alert/signer/Account emails are not alternatives. CRM fields and timestamps alone
cannot synthesize the private attestation. Filling the revision/link index from
the accepted manifest still needs its qualified CRM projection binding.

The US Zoho Mail transport uses one raw-PDF attachment POST and at most one
message POST, both natively cancellable, bounded and without redirects/retries.
Only the summary is attached. It does not schedule mail, add CC/BCC or ask for
read receipts. A malformed/unknown response retains an ambiguous consumed claim.
The proposed messageId acceptance envelope must be qualified against the real
provider; the docs do not establish this installed response contract. Default
lookup returns Unknown, with no assumed broad mailbox read/search grant.

Minimum Mail grant for both documented POSTs is ZohoMail.messages.CREATE,
restricted to the verified sending account and approved From/reply path. No Mail
runtime Connection has been demonstrated. Existing Catalyst alert mail and the
read-only Mail Audit connector are not substitute grants for this adapter.
Existing CRM/Analytics Connections may be reused only where their observed
organization, module/scopes and runtime principal already cover the exact read.
Do not expand grants or repurpose Billing access. WorkDrive and PDF runtime
Connections, exact destinations/access/retention and remaining free allowance
remain unverified; no provider request has been made here.

Publication proposal: reviewed source/tests/docs, licensed embedded Inter and
approved logo derivative only; exclude private exports, PDF samples, identity
receipts, populated bindings, live IDs and acceptance evidence. Preserve prior
A2 packages. After a reviewed source commit, build/extract exact-revision artifacts
and verify isolated controller/worker imports and source/protected-auth parity;
installed-state readback and provider acceptance remain separate. Disable the
trusted delivery binding for containment; retain consumed claims and receipts.


### Bounded read/projection adapter source qualification

The default managed factory now composes the existing canonical complete-partition
reader, native Lead conversion reader, original intake lineage reader and encrypted
ReportRuns directly. Selection recomputes the existing source identity and requires
the accepted pair and current reviewed-source digest. It performs no imports,
checkpoint re-attestation, rendering or uploads. Stale evidence holds delivery.

Protected recipient/actor attestations are keyed by Deal and deployment, preserving
repeat-test history. Explicit recipient selection precedes operation; no final
call-derived dates are required to attest a recipient. Mandatory ledger period
columns record the attestation capture date; actual report dates come exclusively
from canonical terminal/report evidence. Attestation authoring still requires its
qualified setup/internal-approval binding; there is no public authoring endpoint.

The projection writer updates only Test_Report_PDF_URL, Test_Report_Revision,
Test_Report_Recipient_Email, Test_Report_Recipient_Verified_At and
Test_Report_Delivery_Status. One per-Deal/test durable CAS slot serializes corrections
and status updates. Unknown writes hold later updates until exact independent
readback; no PUT is replayed. Conditional CRM modification time, empty workflow
triggers and cadence suppression fence the sole PUT. Actor, recipient and link
freshness are checked again immediately before dispatch. Provider Accepted requires
the exact immutable delivery receipt; it does not mean inbox receipt or reading.

Deployment switches deliveryEnabled, autoDeliveryEnabled and projectionEnabled
default false. The existing narrow Deals UPDATE Connection can be reused only after
fixed runtime principal and field/schema qualification; its token is never used for
org.READ. Read Connections independently own cohort/lineage corroboration. Managed
Mail CREATE approval alone does not establish connected runtime authorization.
Private exact-version WorkDrive URL templates require independent qualification;
no share link or guessed version URL is a fallback. Keep all bindings disabled until
destination, permissions, retention, principal and provider contracts are accepted.


## Protected bootstrap and setup-time recipient authoring

Server-only `REPORT_RUNTIME_BINDING_JSON` and its exact-byte SHA-256 pin
`REPORT_RUNTIME_BINDING_SHA256` supply the sealed Development bootstrap. Missing
both preserves the old worker null hook; malformed or partial bindings hold.
The local loader caps JSON at 65,536 bytes; this is not a verified Catalyst
environment-variable capacity. Installation must qualify capacity and exact
function placement without exposing values. No populated binding belongs in Git.

Controller report commands retain the existing authenticated approval route.
`attest_recipient` accepts only profile, action, Deal ID, recipient email and
explicit confirmation. Actor, configuration, native relationships and recipient
eligibility cannot be supplied by HTTP. Setup reads reuse existing Form2 consent,
HMAC/core approval and staging provenance, plus original intake/native conversion.
They do not require terminal records, calls, a generated report or live routing.

The writer inserts one immutable attestation per Deal/deployment using the
existing unique ReportRuns key and encrypted ReportPayloadJson (9,500-byte bound).
Identical accepted selection replays; conflicting, expired or mismatched selection
holds without overwriting history. There is no CAS in this authoring path. Unknown
insertion outcomes require exact readback; no repeated insertion within a request.
The fixed worker actor derives from protected Development project/function IDs,
not Job data. Installation must independently verify that fixed placement.

Conditional ZCQL UPDATE documentation is not atomic-CAS evidence. Effectful
report-generation/delivery bootstrap requires separately qualified, unexpired
CAS evidence, and access/cost acceptance remains independent. Sending, automatic
sending and CRM projection are explicitly disabled in this bootstrap. A pin or
mock test does not establish provider concurrency guarantees.

Contacts.Email_Opt_Out must be explicitly false at delivery selection; missing,
null, malformed or true holds. False alone is not comprehensive unsubscribe,
bounce or consent clearance. The actual managed setup reader returns suppression
status `unqualified`, so it cannot mint an approved recipient attestation. A
qualified current suppression authority for standalone Mail remains an unresolved
live contract; do not change CRM fields or assume Mail inherits CRM suppression.



### CRM-native delivery (supersedes Mail transport)

Report automation uses only the CRM-native Contact send-mail API. The historical
report-mail-sender.js filename is retained for package closure, but contains no
Zoho Mail transport or SMTP fallback. The Connected Mail CREATE grant is not used
for automated report delivery; https://www.zoho.com/mail/help/usage-policy.html
excludes automated/transactional usage. Historical Mail binding instructions
above are superseded and must not be installed.

#### Development sandbox requirements

Before enabling report delivery, verify the CRM read Connection against
[GET /org](https://www.zoho.com/crm/developer/docs/api/v8/get-org-data.html)
on the [US CRM sandbox](https://www.zoho.com/crm/developer/docs/api/v8/access-refresh.html).
The managed reader requires a single `type=sandbox` result and the exact
approved `zgid`. Set `readers.crm.crmApiBaseUrl` to
`https://sandbox.zohoapis.com/crm/v8` and bind the lowercase SHA-256 of
that exact string identifier as `readers.crm.crmOrganizationSha256`.

Independently verify the organization and effective principal of each
narrow Connection. Pin that evidence to its existing qualification and set
`crmEmail.crmOrganizationSha256` and, when projecting,
`crmProjection.crmOrganizationSha256` from those independent results.
The factory requires both to match the reader. Copying the reader digest
cannot qualify a Connection. The writer and sender do not gain org.READ.
Keep dispatch disabled if either qualification is missing, stale or has
changed. Preserve claimed effects and reconcile before any further action.
WorkDrive retains its existing separate origin and destination requirements.

Both CRM roles require the fixed US `apiOrigin` of `https://sandbox.zohoapis.com`.
The protected delivery binding requires crmEmail with provider
crm_native, Development environment,
existing managed connectionReference, qualified organization fromAddress/fromName,
contractQualificationDigest, senderQualificationDigest, verifiedAt/expiresAt,
timeoutMs (1–15000), maxReconciliationPages (1–20). No populated binding or grant
is supplied by source. Five candidate archives require exact rebuilt qualification.

Minimum proposed permission contract:
- ZohoCRM.send_mail.contacts.CREATE: one Contact recipient, org_email=true.
- ZohoCRM.Files.CREATE: multipart upload of verified immutable summary PDF.
- ZohoCRM.modules.contacts.READ plus ZohoCRM.modules.emails.READ: Contact email
  list/detail recovery; both scopes must be present on the effective read token.
- ZohoCRM.settings.emails.READ: allowed From qualification, specifically org_email.

Existing CRM READ/UPDATE grants do not establish these additional capabilities.
New persistent authorization is held for owner action-time approval. Effective
principal/organization sender, edition/daily limits, quota/API credits and no-cost
conditions require live qualification before any invocation. No new subscription,
Mail fallback or consent_email bypass is part of this change.

The existing exact WorkDrive version reader verifies PDF hash/type/size before
transport; the current stricter 2 MiB local cap remains below CRM's 10 MB combined
attachment send limit. Single multipart POST /crm/v8/files follows a unique durable
upload claim. The accepted ZFS ID is independently stored in an immutable receipt
row before the sole POST /crm/v8/Contacts/{contact_id}/actions/send_mail. Unknown
upload/write outcomes consume the claim and never upload/send again. ReportRuns
projection supports these two encrypted attachment states; no new storage system
or live schema change is performed. The outer Deal ledger preserves initial/resend
intent and exact revision, including repeat-test history.

Recovery uses GET Contact Emails?type=sent_from_crm, ten per page and opaque
next_index, then GET the exact message. Match unique opaque operation reference,
exact body containing PDF hash, recipient, sender and accepted ZFS attachment ID,
name/size. The finite page bound, incomplete scan, transformed body/attachment ID,
multiple matches or absence remains Unknown without replay. ZFS-ID equivalence
and response/body behavior need provider proof; source does not assume it.
message_id proves only provider acceptance, never inbox receipt/read/follow-up.

CRM opt-out, consent and bounce enforcement must be independently qualified.
Email_Opt_Out=false remains only a negative field check, not clearance. Managed
recipient authoring still fails closed until a protected current suppression
contract is qualified. No live sends, grants, deployment or auto-delivery activation
are authorized by this source milestone. All switches remain disabled.

Official contracts: [send mail](https://www.zoho.com/crm/developer/docs/api/v8/send-mail.html),
[ZFS upload](https://www.zoho.com/crm/developer/docs/api/v8/upload-files-to-zfs.html),
[Contact email list](https://www.zoho.com/crm/developer/docs/api/v8/get-email-rel-list.html),
[exact email](https://www.zoho.com/crm/developer/docs/api/v8/view-email.html),
[allowed senders](https://www.zoho.com/crm/developer/docs/api/v8/get-from-addresses-list.html).


### Disabled read-only sender qualification

The existing controller approval route accepts only the exact diagnostic body
`{"profile":"report_sender_qualification_v1","action":"qualify_sender"}` after
its existing host, Development, project and shared-header authentication. It
constructs no Data Store, CRM writer, report factory or Retell provider. There is
no new public route or arbitrary URL/record/sender input.

The diagnostic stays disabled until separate approval and private installation
of REPORT_SENDER_QUALIFICATION_JSON and its byte-exact
REPORT_SENDER_QUALIFICATION_SHA256 pin. The exact
binding keys are schemaVersion (2), enabled (true for separately authorized proof),
environment (development), sourceRevision, projectId, controlHost,
crmOrganizationSha256, connectionReference, fromAddress, fromName, verifiedAt,
expiresAt, timeoutMs and costQualificationDigest. Maximum validity is 15 minutes.
Timeout is at most 10 seconds. Require independent cost and grant evidence before
installation or invocation.

The diagnostic keeps its original single-read limit. Independently qualify the
exact managed Connection and bind its sandbox organization digest to the route
controller. A prior production diagnostic or a version 1 binding is ineligible.
The settings response cannot independently identify the organization.

One fixed GET to the US CRM sandbox v8 settings/emails/actions/from_addresses endpoint
uses server-only SDK-managed authentication. Responses are capped at 64 KiB, 128
chunks and 1,000 entries; redirects, compression, retries and token/raw-body output
are prohibited. A unique exact organization sender must match the protected
address and display name. Only that intended sender, observation time, evidence
digest and deliveryAuthority=false return to the authenticated owner. Missing,
ambiguous, malformed or late evidence fails generically. Cancellation prevents a
late SDK credential result from dispatching HTTP; an already-running SDK lookup
is not claimed to be cancelled. Every native HTTP read is cancellable.

Only the existing revenue_desk_route_control function needs a future exact
source/auth-preserving candidate install for this diagnostic. Do not install a
new function or switch on reporting/delivery/admission. Preserve prior A2 and
other candidates. The sender read establishes allowed-From evidence for the
managed principal; it does not prove Contact send scope, suppression, inbox
receipt, cost allowance or overall Journey acceptance.


## Request-email preflight and provider enforcement pending

The approved automatic initial summary delivery checks the exact current Contact/address, immutable native Lead conversion and the original Form 1 request consent (form1-contact-consent-v1: request, setup and follow-up emails). It requires explicit false opt-out on both original Lead and current Contact, rejects known unsubscribe evidence, and rechecks the original request/CRM cohort before dispatch. Changed addresses do not inherit consent. Internal Form 2 approval is not substitute email consent.

Recipient preflight binds the validated six-field native relationship (original Lead, journey, Account, Contact, Deal and conversion time). Fresh read observation time is excluded from identity; native-reader chronology, bounded read duration, staging freshness and recipient expiry checks remain independent. A later read of the same relationship can revalidate the same proof. Changed lineage, address, consent or opt-out evidence still holds. Existing attestations made with an observation-dependent digest remain held; there is no silent migration, overwrite or delivery-history replay. Any replacement requires separately controlled revision authority. Rollback is a source revert with delivery contained; it does not authorize rewriting stored evidence.

Protected recipient attestations retain consent and preflight digests and explicitly state suppressionStatus=provider_enforcement_pending, suppressed=null. eligible=true means eligibility for this bounded provider-enforced send attempt only. Old comprehensive-clear attestations do not satisfy this contract and are not overwritten or silently migrated. Prior report drafts and delivery histories remain immutable; ambiguous historic operations are never replayed to adopt this policy.

Immediately before attachment upload/send, the existing CRM-native Connection rereads the exact Contact opt-out/unsubscribe fields and the latest ten related-email status summaries. Observed bounce/block/unsubscribe contradictions hold. This bounded read does not establish complete historical or provider-wide suppression clearance; unavailable/malformed reads hold, while remaining provider enforcement is explicitly pending. It uses existing Contacts.READ and emails.READ capabilities, never an unblock/UPDATE operation or Zoho Mail fallback.

Only a bounded HTTP 400/403 send_mail rejection with one documented allowlisted error (NOT_ALLOWED, NO_PERMISSION, INVALID_DATA, MANDATORY_NOT_FOUND, FILE_SIZE_EXCEEDS, LIMIT_EXCEEDED or RECORD_LOCKED) becomes a durable provider_rejected terminal successor and Failed CRM projection. The receipt binds operation, exact PDF hash and recipient verification digest and retains no raw provider details. CUSTOM_ERROR/SMTP failure, timeout, cancellation, 5xx, malformed/mixed response and lost failure persistence remain reconciliation-required. No automatic retry follows either rejection or ambiguity. A rejected initial attempt does not enable manual resend; changing eligibility requires a separately controlled operation, not resetting the consumed initial claim.

ProviderAccepted never means inbox receipt, read or completed follow-up. No new access grant, installed-state claim, customer email or automatic-delivery activation follows from this source change. Current private bootstrap bindings must select the exact new source and existing read Connections before a separately scoped live qualification.

Official contracts: https://www.zoho.com/crm/developer/docs/api/v8/send-mail.html and https://www.zoho.com/crm/developer/docs/api/v8/get-email-rel-list.html .

## Independent review of the initial inbox receipt

[reviewInitialReportReceipt](tools/review-report-receipt.js) is a private
Development tool outside the deployed package. The delivery record continues
to show provider acceptance. Only a separate, authorized recipient observation
can verify arrival. Nothing here sends mail, searches a mailbox, changes CRM,
opens a link, grants access or starts billing.

Use the protected operator process with two independently pinned Ed25519
public keys. Obtain permission for one specific delivery and a narrowly
selected, independent recipient-side observation before any native read.
Deployment and reader qualification remain outstanding.

1. Pin the Development Deal, initial operation, digest of the canonical
   validated snapshot, exact sender address digest, accepted provider
   reference digest and receipt key fingerprint with an active time window.
   Recheck the same signed selection on open and close. The fingerprint is
   SHA-256 of the public key in SPKI DER format. Text digests use UTF-8.
2. Supply the existing current snapshot, insert-only successor store and
   immutable summary readers. Reconcile the accepted initial delivery and
   original upload claim and receipt before and after inspection. Request
   the original dispatch with `includeOrigin` and match its owner, recipient,
   report and creation time. This read-only result uses the same two queries
   and cannot be used to append a successor. Do not
   substitute a later edition, a resend, a private packet or legacy rows.
3. Answer each fresh challenge with the existing signed review envelope.
   Use `report-receipt-access-v1` at `open` and `close`, and
   `report-inbox-observation-v1` at `inbox`. The latter returns a signed
   array for just this operation. Require a single matching receipt, one
   recipient, the exact sender, the original subject reference, the hash
   of the one received attachment, an independent receipt digest and the
   observed arrival time. Check the stored PDF again. A recovered CRM
   acknowledgment can legitimately arrive later.
4. A signed empty result means unknown. Conflicting, missing, expired or
   incomplete proof places review on hold. Keep human reading and follow-up
   unknown in either case. No report transition is authorized.

Exercise `test/report-delivery-readers.test.js` in the Analytics function.
The synthetic transport loses the send acknowledgment, reconciles it once
and compares the original summary without another send or CRM update.
Check conflicting copies, stale access, changed rows and withdrawal before
any native use. For containment, withdraw the read grant, cancel the private
review, retain original evidence and verify that the next check stops
before protected reads. Reverting the tool never reopens a send claim.

## Independent review after a confirmed resend

Use [reviewConfirmedResendReceipt](tools/review-report-receipt.js) for a
separately approved resend, including a corrected report. A corrected
edition cannot inherit the original delivery status. Never send again to
resolve an unknown receipt.

1. Apply the same Development restrictions as for the initial review. Pin
   the new operation, current validated snapshot and new provider reference.
   Use `report-resend-receipt-access-v1` at `open` and `close`.
2. Verify the accepted initial delivery for the same binding, then the
   linked confirmation, dispatch and acceptance for this resend. Match its
   own upload and exact summary bytes. Compare the four records before and
   after inspection. This costs 16 direct ledger queries. The snapshot and
   immutable file readers have separate limits.
3. Use `report-resend-inbox-observation-v1` at `inbox` and `inbox-recheck`.
   Both signed answers must agree. The observation adds `inboxMessageDigest`
   for the independently identified recipient message and
   `messageReferenceDigest` for the accepted resend. Compute `receiptDigest`
   as SHA-256 of the UTF-8 canonical observation without that field. The
   recipient reader must establish that the exact message belongs to the
   selected send. Matching the PDF, subject or address alone is insufficient.
   Keep native use on hold until that correlation is qualified.

The delivery reader and successor store tests cover unchanged attachments,
corrected reports, lost acknowledgments, conflicting histories and a
withdrawn review. An empty result leaves arrival unknown. Neither result
authorizes a CRM change or a subscription. To stop review, revoke its
read grant and keep both delivery histories intact.
