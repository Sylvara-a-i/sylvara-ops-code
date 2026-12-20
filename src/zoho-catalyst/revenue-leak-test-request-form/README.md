# RevenueLeakTestRequestForm

This Node.js 24 Advanced I/O function provides the bounded record-assisted lane for Form 1 while preserving the ordinary public Zoho Forms lane. An older Development installation has handled assisted traffic. The sandbox-only source here requires separate installation and verified readback. See the [current delivery register](../../../docs/runbooks/revenue-desk-current-state.md).

The exact Development routes are:

1. **Issue** accepts only CRM module and record ID from an Administrator-restricted CRM caller. It reads the record through a CRM Connection and, only when the canonical journey is blank, initializes it with an `If-Unmodified-Since` write and exact readback. A concurrent valid CRM journey wins without a second write. The controller then issues a 256-bit bearer and stores only its HMAC digest.
2. **Access** serves a no-store Catalyst client page. The real journey credential arrives only in the URL fragment, so it is not sent with the `GET` request.
3. **Exchange** accepts that credential once through a same-origin `POST`, removes the fragment immediately, and issues a separate 256-bit Form prefill handle with a default ten-minute lifetime.
4. **Prefill** accepts only the Form prefill handle from Zoho Forms' authenticated Dynamic Prefill-Webhook, consumes it once, resolves the CRM binding server-side, and returns the minimum non-PII assisted constants plus a non-secret `prefillId` and immutable configuration revision.
5. **Submission** accepts Zoho Forms' fixed flat parameter map, derives the public lane only when both server-issued binding fields are blank, or nests the exact allowlisted Form data when both bindings are present. Partial bindings and extra fields fail closed. The canonical public lane is acknowledged without a write; the assisted lane validates `prefillId`, configuration revision, and submission identity server-side, writes only the exact server-resolved CRM record, and consumes the session only after exact CRM readback.

The Catalyst client URL contains the real journey credential only in its fragment. The Zoho Forms URL contains only the separate 43-character prefill handle under its dedicated field alias. Neither URL contains a CRM record ID, journey ID, email, phone, company name, configuration value, or other PII. `RevenueLeakTestRequestFormSessions` binds organization digest, module, record, journey, form, stage, actor digest, release, creation/expiry, one-time prefill, consumption, and submission fingerprint. Reissue preserves the canonical journey while invalidating or replacing unusable short-lived artifacts. Only a structurally clean `issued` row may atomically adopt the current release and assisted-form identity; organization, module, record, journey, stage, environment, and issuing actor remain immutable. Any downstream prefill binding, expired or revoked row, consumed journey, or in-progress submission cannot cross that boundary.

Historically, the local-only `Start Free-Test Request` containment control was retained until replacement Development E2E acceptance. The current `Start Free-Test Request` is the accepted Client Script launcher, formerly labeled `Open Free-Test Setup`; the local-only predecessor and its unused duplicate are retirement-scoped and must not be recreated as rollback. Historical containment evidence remains historical and does not prove the current source is installed.

Catalyst Development permits only two unique Var Char columns on this retained table; those physical constraints remain on `TOKEN_HASH` and `INTAKE_SUBMISSION_ID`. `PREFILL_HANDLE_HASH` and `PREFILL_ID` therefore remain nullable, non-unique, search-indexed private columns. Their values are still generated from high-entropy server-side material, and every application lookup requires exactly one matching row so any duplicate result fails closed. The retained table's physical `SOURCE_REVISION` width remains 80 while runtime validation still accepts only the exact lowercase 40-character immutable Git SHA. These provider accommodations do not expose a credential or relax the one-time binding.

The historical `288a93c` convergence evidence remains preserved in `free-revenue-leak-test-development-pr-head-convergence-2026-08-28-288a93c.json` for the predecessor release; it is not a current source stamp and does not prove this assisted controller is installed.

## Security contract

- Production accepts only `production`/`dark` and rejects before SDK, table, Connection, CRM, token, or form access.
- Development requires exact project/environment/source binding. Issue, Prefill, and Submission require independent server-caller secrets before body or SDK access; Access and Exchange expose only the narrow fragment-exchange boundary.
- Journey credentials and prefill handles are never stored or logged. Route secrets, peppers, Connection authorization, CRM payloads, form data, URLs, identifiers, and private variable values never enter logs.
- Assisted record identity is resolved server-side. Browser-supplied CRM identity is not part of the submission contract.
- The provider envelope contains only `submissionId`, `prefillId`, `configurationRevision`, and the exact Form field allowlist. It never accepts a CRM record ID, journey ID, prefill handle, bearer, or arbitrary nested identity.
- Zoho Forms serializes its Decision Box value as JSON text in the flat webhook map. Only the exact string `"true"` is normalized to boolean `true` at that authenticated transport boundary. The internal form contract still requires boolean consent; labels, arrays, case variants, whitespace, and other truthy values are rejected. Normalization precedes the submission fingerprint so a harmless transport replay cannot create a second CRM write.
- Session transitions use conditional readback, preserve harmless exact replay, reject changed-payload replay, and fail closed on expiry, tampering, stage drift, cross-record input, ambiguous state, or concurrent ownership.
- The two CRM receipt datetime fields use whole-second `+00:00` values, following the [Zoho CRM v8 field contract](https://www.zoho.com/crm/developer/docs/api/v8/insert-records.html) verified on 2026-09-04. Readback compares only these two typed fields as valid timestamps for the same instant; malformed dates fail closed. The stored claim timestamp and fingerprint retain their original values, and the raw CRM `Modified_Time` concurrency fence remains exact.
- The public lane remains owned by the existing native Forms upsert and cannot manufacture an assisted binding with hidden record fields.

## Form 1 length contract

The 2026-10-06 CRM Leads metadata audit supplied for this correction reports
`First_Name` 40, `Last_Name` 80, `Email` 100, `Free_Test_Request_Notes` 2000, and
`Phone_System_Provider` 120. The executable contract and the shared public/assisted
UI schema in [`forms-manifest.json`](../../zoho-forms/free-revenue-leak-test/forms-manifest.json)
use those limits. The source trace found no tighter downstream cap: both ordinary
assisted submission and recovery call `normalizeFormData` / `buildCrmPatch`, and
`completeAssistedSubmission` sends the resulting respondent values unchanged.
Oversized ordinary assisted input now fails with `form_data_invalid`. Both paths
reject it before a CRM read or write or submission-claim mutation; recovery retains
its existing generic public error response. Prefill also rejects oversized source values.

This preserves existing semantics: length counts JavaScript Unicode code points,
not UTF-16 code units, bytes, or grapheme clusters; combining marks count separately.
Input must already be trimmed and control-free. Values are never truncated or
Unicode-normalized; blank optional values remain omitted and required blanks fail.
Metadata length alone does not establish CRM or Forms Unicode counting or email
acceptance. Before enabling a separately approved release, verify exact-limit and
over-limit ASCII, supplementary-character and combining-sequence cases against
both providers, including non-destructive UI rejection and unchanged CRM readback.

The provider picklist's 120 limit is a string-length guard, **not enum validation**.
The desired UI schema still requires `exact_active_choice` and fresh private Forms/
CRM choice parity. This patch neither invents an active-choice list nor activates
legacy options; server-side membership enforcement remains a separate gap pending
an authoritative selection contract.

This is a source correction, not an installed-form or runtime fix. The public lane
uses native Forms CRM upsert and bypasses Catalyst form-data validation. Both Forms
surfaces still require separately approved builder-limit/choice readback and
acceptance; the assisted runtime needs a reviewed immutable artifact installation.
Do not replay an older oversized submission under a new revision: preserve its
entry and claim for reconciliation. Source rollback reverts this change; it does
not change installed Forms or Catalyst behavior or authorize restoring wider limits.

## Development setup

### CRM sandbox migration

This Development source accepts only the [US CRM sandbox API](https://www.zoho.com/crm/developer/docs/api/v8/access-refresh.html) at `https://sandbox.zohoapis.com/crm/v8`. Earlier production URL overrides will fail configuration. The public Form 1 integration is outside this controller and remains on hold.

1. Keep callers disabled. Independently verify the intended sandbox and its synthetic records. After approval, check [GET /org](https://www.zoho.com/crm/developer/docs/api/v8/get-org-data.html) through each managed Connection before issuing a link. Require a single `type=sandbox` result and the same approved `zgid` for the reader and writer. Both require `ZohoCRM.org.READ`. For enabled Lead or Deal paths only, the reader needs `ZohoCRM.modules.leads.READ` or `ZohoCRM.modules.deals.READ` respectively. The separate writer needs the corresponding `ZohoCRM.modules.leads.UPDATE` or `ZohoCRM.modules.deals.UPDATE`.
2. Bind `CRM_ORGANIZATION_ID_SHA256` privately to the lowercase SHA-256 of the exact sandbox `zgid` string. The controller checks each role and rechecks a changed credential before using it. A successful writer preflight verifies organization access only.
3. Verify the separate Form 2 Connections against that same sandbox before exercising the assisted Journey. On mismatch keep the launcher and webhooks disabled, preserve existing sessions and reconcile any prior issue attempts. Never redirect a failed sandbox flow to production.

Use the [private sandbox check](../revenue-leak-test-setup-form/README.md#independent-sandbox-check) to qualify one reviewed Connection without invoking either form. The client’s `preflightReaderOrganization()` and `preflightAssistedWrite()` each make a fresh organization read and recheck the credential. Neither grants later record access.

### Continue from a saved visit

The [private worker](private/saved-lead-handoff.js)
is disabled by default. This is source for a separate Development process.
The Form 1 web artifact excludes the worker and its insert transport. There
is no additional HTTP route. The existing Issue action can rotate an
existing session, so never use it to look up a lost link.

Before installing, qualify the [saved visit](../revenue-desk-call-runtime/sales-demo/README.md#continue-to-form-1-from-the-same-saved-lead)
and the two environments independently. Pin the Form 1 project, artifact,
form, approved access page, issuing actor and sandbox organization. Pin
the separate operator project, browser, visit, Lead version and four
business fields. Require the two missing Lead fields and evidence that
other automation is contained. Keep these checks separate from the prior
desktop trial in live CRM.

The server constructs `createSavedForm1Handoff` with an independent
`readAuthority` reader and a frozen `attempts` store. Read back exactly
one matching permit, active approval and winning visit action. Verify
Stop and withdrawal on every authority read. Use durable unique insertion
and independent readback for the dispatch, first session and original row
proof. The [operator claim adapter](../revenue-desk-call-runtime/sales-demo/lead-claims.js)
supports this contract. A private authenticated bridge and effective
permissions still require hosted qualification. Distinct JavaScript
clients alone do not prove independent identities.

| Mode | Required evidence | Permitted effect |
| --- | --- | --- |
| `issue` | New approved attempt, current unconverted Lead without an intake ID or consent, matching readers and no existing session | One version-conditional update of the intake ID, then one first session after matching CRM acknowledgment and readback |
| `finish` | Fresh approval citing the original attempt, reconciled CRM initialization, identical business data and demonstrably absent session, insert claim and proof | One first session only. No CRM writer |
| `resume` | Fresh approval citing the original attempt, matching owners, stored proof, stable Lead and unchanged unexpired initial session | Return the original link without writing or extending its lifetime |

Keep the managed issuance key separate from the token pepper and the
claim signing key. Both indexed session reads must identify the same row.
The original proof covers its row ID, state, version and expiry. Never
backfill a missing proof, persist the raw credential, or reopen a link
after Exchange. The [initial insert](private/saved-session-insert.js)
uses the pinned SDK stream transport to avoid automatic JSON retries.
After SDK authentication and before releasing the body, the worker reads
both ownership claims and the current visit authorization again. Stop,
withdrawal, a changed owner or insufficient time closes the stream without
session data. An open HTTP request alone does not prove a row was written.
After uncertainty reconcile both indexes. An existing insert claim
prevents a second insert even when the row cannot be found.

For hosted acceptance, use a fresh approved synthetic record. Verify the
reviewed scopes and identities, exact single-field change, two competing
taps, delayed authentication, withdrawal during the final authority read,
loss of each response, cold recovery, expiry and a
second company. Check the same link through Exchange on iPad. Compare the
CRM readback with the [record timeline](https://www.zoho.com/crm/developer/docs/api/v8/timeline-of-a-record.html)
over the complete action window. Follow every page and check the actual
actor, source and field changes without filtering away a competitor.
Missing or unexpected history requires review. Keep raw history private.
To contain a fault, disable the private handoff and withdraw the grant.
Preserve claims and session evidence. Never replay a prior submission.

### Reader-only inspection

Use `createCrmReader` from [the Form 1 client](functions/revenue_leak_test_request_form/lib/crm-client.js)
for separately authorized Lead inspection. Pass only the Development
environment, sandbox API base, organization digest, timeout and response
limit, plus the dedicated read provider and HTTP transport. The reader
exposes only an organization check and exact Lead projections. The trusted
host must pin the approved record. Reject missing fields and a changed
credential. Do not initialize a Journey or use an ordinary Lead read to
prove a conversion. Keep the issue and writer preflights separate.

#### Read the business details for a private demo

`createLeadBusinessReader(settings, providers, approval, now)` uses the
same Development read-only configuration as `createCrmReader`. It returns
one server-side `read(target)` function for a private
[Lead review](../revenue-desk-call-runtime/sales-demo/lead-visit.js).
There is no installed broker, new route or grant. Never give the browser
the target, approval or raw CRM result.

1. The trusted broker must verify the exact synthetic sandbox Lead,
   unconverted state, contained automations and effective field metadata.
   Check Company, Primary Service Area, Normal Business Hours and Services
   Handled against the [four-field mapping](../revenue-desk-call-runtime/sales-demo/lead-business.js).
   Confirm the multiselect choices and conversion mappings in that sandbox.
   A production field snapshot or an organization check alone is insufficient.
2. Bind `approval.target` to the exact `orgHash`, module `Leads` and
   `leadId`. Pin the original `modifiedTime`, `serviceChoices` and a
   window of at most 30 minutes using `issuedAt` and `expiresAt` in
   milliseconds. Set `synthetic`, `unconverted`, `schemaVerified` and
   `automationContained` only from that review. Keep the host's independent
   authorization, review and audit reads separate.
3. Each read checks the sandbox organization and exact Lead again. Require
   the native `Converted__s` boolean to be false, consent false, and offer
   and intake ID explicitly null. Only the four business fields cross into
   the review alongside its private binding and version. Optional nulls
   remain unset.

The original `Modified_Time` pin permits initial inspection and resuming an
unchanged Lead only. After a correction, hold confirmation and resumption
until a separate reader is bound to the independently verified successor
version of the same Lead. Verify the approved field changes and original
action receipt before allowing that reader. Never advance the original
pin from a write response or replay a correction to obtain a new version.

Run `node --test test/crm-client.test.js` from the function directory.
For an approved hosted check, verify only the expected organization and
field-selected Lead GETs. Independently compare the original Lead and
timeline afterward. If a permission, field, approval or result is uncertain,
withhold the review and disconnect this optional reader. Preserve all
existing links and sessions. This reader cannot issue, update or submit.

#### Check one approved synthetic Lead

The [private Job](tools/sandbox-lead-job.js) is source only. It requires its
own reviewed Development installation and one authorized submission. Keep it
closed while the physical grant revision, synthetic record or independent
projection is unavailable. The earlier organization checks cannot authorize
this read. Leave both controllers, identity Jobs and shared Forms untouched.

1. Independently verify the active sandbox, owning project, Function pool
   and exact Form 1 reader. Follow the [private Job controls](../revenue-leak-test-setup-form/README.md#verify-both-assisted-readers-without-issuing-either-form)
   for the project, pool, organization, fresh run ID and 15-minute review
   window. Keep only the full `form1_reader` grant with its exact scopes,
   link, physical Connection, principal and revision hashes. Omit
   `form2_reader`. Consent observations cannot replace grant evidence.
2. Obtain independent approval of one known synthetic, unconverted sandbox
   Lead. Add `syntheticLead` with its exact string `id`, original CRM
   `modifiedTime` including offset, `fixtureEvidenceHash` of the private
   approval and `projectionHash`. Compute the latter using
   `projectionDigest(crmOrganizationHash, approvedLead)` on the independently
   verified image with every [selected field](functions/revenue_leak_test_request_form/lib/crm-client.js),
   including nulls. Keep the image outside the package and all logs.
   Never derive expected values from the response under test.
3. Run `npm run ci` inside the Form 1 function. From the Setup component,
   run `python -B tools/test_build_sandbox_connection_job.py` and build with
   `python -B tools/build-sandbox-connection-job.py --binding <private-json> --lead-review-sha256 <independent-digest> --output <unused-private-zip>`.
   Verify the digest of the exact private JSON bytes against the packaged
   `revenue-leak-test-setup-form/tools/sandbox-binding.json`. Independently
   check the ZIP and current grant again. Restrict the archive as private.
4. Only with fresh authority, deploy just `form1_lead_check`. Submit once
   with `mode` set to `inspect_synthetic_lead`, the exact `runId`, zero
   retries and no notification. Expect three bounded SDK credential lookups,
   one sandbox organization GET and one field-selected Lead GET. Check
   the single Job status and unchanged targets independently, then close
   access under the approved rollback. Hold on ambiguity without replay.
   Success only matches the projected record at that instant. It cannot
   attest a grant revision, prove conversion or permit issuance or updates.

### Installation

Install only from the final immutable release. The complete variable-name and classification registry is [`config/variables.json`](config/variables.json); values remain private Catalyst configuration.

- Deployment/source: `DEPLOYMENT_ENVIRONMENT`, `DEPLOYMENT_MODE`, `EXPECTED_CATALYST_PROJECT_ID_SHA256`, `CRM_ORGANIZATION_ID_SHA256`, `SOURCE_REVISION`, and the exact `ZOHO_CATALYST_ZCQL_PARSER=V2` provider binding required for conditional ZCQL transitions.
- Routes/authentication: `ISSUE_PATH`, `ACCESS_PATH`, `EXCHANGE_PATH`, `PREFILL_PATH`, `SUBMISSION_PATH`, the three matching server-caller `*_HEADER_NAME` and `*_HEADER_SECRET` variables, `TOKEN_PEPPER`, `PREFILL_HANDLE_PEPPER`, and `ISSUING_ACTOR_HASH`. `ACCESS_PATH` is the private Advanced I/O runtime path, not a browser URL.
- Forms/CRM: `FORM1_PUBLIC_URL`, `FORM1_ACCESS_PUBLIC_URL`, `FORM1_PREFILL_HANDLE_FIELD_ALIAS`, `CRM_READ_CONNECTION_LINK_NAME`, `CRM_WRITE_CONNECTION_LINK_NAME`, `SESSION_TABLE_NAME`, `CRM_API_BASE_URL`, and the five `FORM1_*` canonical value/version variables. `FORM1_ACCESS_PUBLIC_URL` is the exact Development API Gateway source URL and is intentionally distinct from `ACCESS_PATH`.
- Bounded operation defaults: `SESSION_TTL_SECONDS`, `PREFILL_HANDLE_TTL_SECONDS`, `MAX_BODY_BYTES`, `INBOUND_BODY_TIMEOUT_MS`, `OUTBOUND_TIMEOUT_MS`, `OUTBOUND_MAX_BYTES`, and `PLATFORM_OPERATION_TIMEOUT_MS`.

For a separately authorized installation, install the five routes, session table, two CRM Connections, dedicated Forms prefill-handle alias and webhooks, and the `Start Free-Test Request` Client Script caller together, then read each back immediately. Preserve all historical session evidence; these installation instructions do not authorize reinstallation or another canary during legacy cleanup. Rollback keeps the failed active launcher disabled and disables its webhooks and five routes; do not recreate the retired local-only control or either retired Function, or restore unsafe pre-containment code.

A Forms thank-you page or redirect proves only that Forms captured the entry. After a failed webhook, reconcile the exact entry, Catalyst session, and CRM record before any re-push. A new release does not authorize replaying an older entry against a changed immutable revision or migrating a downstream session; preserve that entry as failed evidence until an approved recovery path exists.

Dependency diagnostics retain only fixed writer-credential, writer-organization, CRM-write, and CRM-readback stages, allowlisted provider codes, and actual HTTP status. Provider messages, arguments, bodies, credentials, and stacks never enter logs. Logging cannot change write/retry behavior. The CRM client's read-only writer preflight performs only credential validation and the existing organization GET; it adds no route or recovery authority, and local CLI behavior does not prove deployed runtime behavior.

## Assisted submission checks

Before issuing an assisted session, privately verify the exact intended email in the
bound CRM organization, including converted Leads. Recheck before submission if
the address changes. Include any existing intake ID in the identity review. Check
full results and compare exact values using the CRM uniqueness settings. An
unrelated match or an incomplete search puts the visit on hold. Do not send
search results to Forms or reveal another Lead to a respondent. This operator
check cannot prevent races. CRM uniqueness and the conditional update still apply.

Only a fresh, version-matched prefill can claim a CRM write. An ordinary duplicate
callback for a submitting claim may verify the same fingerprint, Journey and full
CRM result using the original receipt time. An exact match can close the session
even after the CRM version advances. A mismatch, expired unfinished attempt or
uncertain result never restores write authority. A reserved recovery belongs to
its separately authorized recovery path. Do not edit a saved entry to work around
a duplicate or re-push an older handler that allowed dispatch on replay.

For isolated acceptance, check a unique synthetic address first. Then use a
synthetic CRM rejection fixture and an interrupted readback after a successful
write. Verify one initial dispatch, no second dispatch on a repeat, and exactly
one consumption only for the complete expected result. Check delayed, changed
and expired callbacks. Preserve the claim if any evidence is missing.

## Source-bound phone representation

The immutable code profile `us-national-e164-v1` emits ten national digits for
assisted native US controls and canonical `+1` values for new phone writes.
`SOURCE_REVISION` remains the exact artifact/session binding; native intake or
consent version labels do not replace that revision. The shared policy, native
public-writer boundary, Form2 raw-fingerprint preservation, migration tests and
rollout gates are documented in
[`phone-policy/README.md`](../../zoho-forms/free-revenue-leak-test/phone-policy/README.md).
No historical CRM/Billing/Books record or routing identity is rewritten.

### Separately approved one-claim recovery

`FORM1_RECOVERY_MANIFEST_JSON` is absent or empty during ordinary operation. A separately approved Development recovery may set one compact, exact JSON object with eight fields: `schemaVersion` (1), `mode` (`inspect` or `complete`), `originalSourceRevision`, `claimBindingSha256`, `assistedConstantsSha256`, `originalSessionVersion`, `originalUpdatedAt`, and `originalLastOutcome`. The initial outcome is `submission_started`; a separately authorized follow-on may instead pin an exact valid reservation marker from a different predecessor artifact. Generate the digests with the recovery module's hash helpers over the complete normalized approved prestate and the five original server-owned constants. Keep the packet and all values outside Git and logs; preserve the original pepper until reconciliation. The deployed artifact retains its honest new source stamp.

Schema 1 remains the exact eight-field legacy protocol and keeps its original
raw normalization and packet bytes. Canonical-profile recovery requires schema 2:
add `phonePolicy` (`us-national-e164-v1`) and `phonePolicySourceRevision` (exactly
`originalSourceRevision`) to those fields. No other profile is accepted. The
original revision/profile pair must also appear in the reviewed immutable
`lib/recovery-phone-policy-revisions.js` registry with exact SHA-256 hashes of the
original `phone-contract.js`, `us-phone-policy.js`, and `handler.js` Git blobs. The manifest alone cannot
establish provenance, and phone formatting is never used to select a policy.

The registry initially has no canonical predecessors because this candidate has
not published any. A failed future canonical claim still requires a distinct,
reviewed recovery artifact, as before. Prepare its sanitized provenance candidate
with `node tools/verify-recovery-phone-policy.js --prepare <original-commit>` from
this component; independently review the original artifact/profile and add only
that exact entry to the new recovery source. Both release builders and the
repository verifier run the source-provenance check. Preserve the original raw
entry, signed/private packet, claim, pepper and timestamps; never edit them to fit
another policy. A synthetic fixture proves schema2 mechanics, not authority to
recover an unregistered real predecessor. Unknown, contradictory or unregistered
bindings fail before dependency access.

Recovery uses only the existing authenticated Submission endpoint. Other assisted access and launch paths temporarily fail before SDK access. Public unbound acknowledgments remain non-writing; the public form, its native CRM integration, and its URL are unchanged. Any other claim, changed payload or consent, changed form/organization/actor, or changed original fingerprint fails closed.

1. Preserve the original failed entry, complete session packet, CRM prestate, original artifact, and private configuration. Confirm the exact one-claim approval, current metadata, and absence of concurrent operator replay.
2. Install the reviewed immutable Development artifact and exact private `inspect` manifest. Independently read back source and configuration before re-pushing only the original Forms entry. Inspection performs only reads, checks the original fingerprint and writer organization, and deliberately returns HTTP 503 with `recoveryReady` so Forms cannot mark an unfinished entry delivered.
3. Only after successful inspection and fresh exact readback may the operator select `complete` and re-push that same entry once. Full intended CRM poststate is checked before the original record-version fence. An already exact poststate needs no CRM write. Otherwise a conditional session reservation changes only operational outcome/version/update time before the sole conditional CRM write attempt.
4. The reservation stores a unique owner and the full recovery artifact revision in the existing bounded outcome column. Only its unambiguous owner may attempt the CRM update. Competing requests, process restarts, or ambiguous reservations are read/reconcile-only, even when the CRM version is unchanged. No retry can restore write authority. Consume uses the original claim only after exact CRM readback and preserves the recovery marker as provenance.
5. Independently verify CRM fields and the original session's terminal status, claim identity, fingerprint, timestamps, original revision, and recovery provenance. Remove or empty the manifest to restore ordinary assisted launching. A terminal replay is not a new recovery authorization; reconcile a lost completion response from authoritative readback.

Before reservation, rollback may restore the exact predecessor only after proving the original claim unchanged and no new write. After reservation, do not restore code that ignores its one-shot lock, reset the session, replace the claim, or rotate its pepper. Keep the reviewed recovery artifact in read-only `inspect` containment until the exact outcome is reconciled; an uncertain attempt never authorizes another CRM write. Recovery does not authorize another record, Production, messaging, routing, or any Retell operation.

A rejected attempt also spends its reservation. A new explicitly approved attempt requires independent reconciliation of the prior CRM outcome, preservation of the prior private packet, and a distinct reviewed artifact whose source revision differs from both the original claim and the spent reservation. Bind the new manifest to the complete unchanged reserved row itself, including its exact marker, version, and update time; never reconstruct the earlier unreserved state. Repeat inspection and fresh readback before completion. Only the new reservation's unambiguous CAS owner may attempt one conditional update. If CRM already matches, consume without a new update and retain the predecessor marker. A further failure is not permission to reinterpret a manifest, clear a lock, or retry.

For a failed, unclaimed submission that needs a new release, the existing issuer can prepare a safe cutover without deleting the session or changing its canonical journey:

1. While the old release remains installed, preserve the exact failed Forms entry and verify one matching `prefilled` session with no submission claim, consumption, fingerprint, or CRM write.
2. Invoke only the existing server-side Issue function once for that record. Do not open or exchange the returned access credential. Read back the same row and journey in `issued` state, with all prior prefill/submission bindings cleared and the session version incremented once.
3. Deploy the reviewed immutable release, then use the ordinary CRM launcher. Its existing clean-`issued` migration adopts the new release using a conditional write and preserves the canonical row and journey.
4. Complete a fresh form entry against the new binding. Retain the old entry as failed evidence; never re-push it or rewrite its revision. Stop on a concurrent submission, changed identity, incomplete clearing, or ambiguous readback.

## Verification

Run from `functions/revenue_leak_test_request_form` with Node.js 24:

```text
npm ci --ignore-scripts
npm run ci
```

The tests cover Development/source/project binding, exact variables, all five routes, fragment exchange, digest-only journey credentials and prefill handles, one-time Dynamic Prefill-Webhook access, conditional CRM journey initialization, immutable assisted submission binding, durable session ownership, exact CRM readback, public/assisted writer separation, Catalyst SDK packaging, and dark Production.

For a separately authorized Catalyst CLI release, build a complete immutable project outside the repository. The output child directory must not already exist:

```powershell
$approvedRevision = git rev-parse HEAD
$artifactParent = New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) ("sylvara-request-cli-artifact-" + [guid]::NewGuid()))
$artifactRoot = Join-Path $artifactParent.FullName "revenue-leak-test-request-form"
node src/zoho-catalyst/revenue-leak-test-request-form/tools/build-release-artifact.js --approved-revision $approvedRevision --output $artifactRoot
```

This build-only command never invokes Catalyst. It exports the exact clean approved commit, runs the function CI before excluding tests and environment templates, installs only locked production dependencies with lifecycle scripts disabled, stamps only the artifact source revision, and writes `artifact-manifest.json` with canonical per-file SHA-256 values and an aggregate digest. The resulting directory is a Catalyst CLI project root; deployment remains a separate approved action.

When Catalyst's console rejects a valid multi-file ZIP, `tools/build-single-file.js` produces a deterministic editor-safe `index.js`. It is a build-and-verify tool only; it never invokes Catalyst or deploys anything. The builder requires a clean checkout whose `HEAD` exactly matches the approved SHA, exports that immutable Git tree into a private temporary directory, stamps only the exported `lib/source-revision.js`, validates module containment, and writes a new artifact outside the checkout without overwriting an existing file.

From the repository root, create a new empty external directory and run:

```powershell
$approvedRevision = git rev-parse HEAD
$artifactDirectory = New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) ("sylvara-revenue-leak-test-request-form-" + [guid]::NewGuid()))
node src/zoho-catalyst/revenue-leak-test-request-form/tools/build-single-file.js --approved-revision $approvedRevision --output (Join-Path $artifactDirectory.FullName "index.js")
```

The command fails closed for dirty or mismatched revisions, linked or special Git entries, dependency escape, linked output directories, in-repository output, or an existing destination. Review and read back the resulting artifact before any separately authorized Development upload. The committed checkout keeps the unstamped sentinel and remains unchanged.

Canonical predecessor verification also requires byte-identical original/current
phone adapter and core modules. Same-profile drift fails closed and needs a new
profile or an explicitly retained implementation. Provenance Git reads use the
builders' sanitized environment with replacement objects disabled; inherited Git
configuration cannot substitute content for a pinned revision.
