# RevenueLeakTestSetupForm

Reusable platform policy is centralized in the [Catalyst Standard](../../../docs/zoho/standards/catalyst.md), [workflow-intake standard](../../../docs/zoho/standards/workflow-and-intake.md), and [Zoho knowledge base](../../../docs/zoho/README.md). This file stays beside the package because it governs this exact implementation, Form 2 contract, deployment gates, validation, containment, and rollback.

**Repository status: Development schema and private configuration verified, controller definition converged without an operator invocation, callable-surface inertness unproven, and no caller cut over. On 2026-08-24, the four exact operational targets—`Form2SessionsV3Runtime`, `Form2PrefillsV3`, `Form2SubmissionsV3`, and `Form2VerificationProofsV3`—were independently read back with 81 application columns, five unique columns, 25 audit-consent columns, zero schema mismatches, zero rows, no App User access, and four administrator permissions per table. Three empty probes remain quarantined and unbound. On 2026-08-28, the canonical function converged in Development at revision `288a93c7773acaf82fab277702e6b4e3d7354564` with Node 24, 256 MB, 34 exact approved private variables, stub proof mode, and Catalyst archive pullback parity by path set and file content. Earlier evidence records all six Form 2 routes exact, but the latest packet kept Gateway disabled and did not revalidate route inventory. The operator invoked no route, function, Job, or Cron and performed no provider send, Retell-provider or agent test, call, simulation, publish, phone-route, other provider-side change, customer action, or Production action. Production activation remains code-blocked.**

The current source target is the additive hybrid-prefill schema: 91 application columns and six unique constraints. The 81-column/five-unique observation above is historical pre-installation evidence and is not proof that the new handle and binding columns are installed.

Current sanitized evidence: [Development release-head convergence](../evidence/free-revenue-leak-test-development-pr-head-convergence-2026-08-28-288a93c.json).

Shared-project release readback confirms that the call worker now has its exact complete 28-variable Development map with dry-run notification, but no Job was invoked. Both canonical Function Job pools are present, although their function-target binding remains unproven, and the complete current Cron inventory contains zero canonical references. Earlier nine-Connection and visible Job-history results remain bounded historical evidence and were not revalidated by the latest packet. Provider-complete all-history Job inventory and direct caller and webhook bindings remain unproven.

Historical route-continuation evidence recorded that both canonical Function Job pools match exact at 512 MB. During this execution, the operator invoked no route, function, Job, or Cron; the historical statement is preserved without treating it as fresh current-release pool or caller readback.

This Advanced I/O function issues expiring Form 2 links, serves secure dynamic prefill data, and applies one idempotent Form 2 submission to an existing Zoho CRM Contact, Account, and Deal. It does not create or convert Leads, send a link, change a phone route, approve go-live, sign an authorization, or replace CRM as the record system.

The implementation is based on the canonical [2026-08-14 Form 2 CRM contract](../../zoho-crm/reference/snapshots/2026-08-14/README.md), merged to `main` in PR #22. Older CRM field snapshots directly under `src/zoho-crm/reference/` are immutable historical evidence and are not sufficient implementation evidence.

## Ownership And Data Flow

- Zoho CRM owns Contact, Account, Deal, relationship, approved-route, test-control, and delivery state. The Journey-core profile does not depend on the deferred Form 2 workflow or full Blueprint as a security or persistence authority.
- Zoho Forms owns the respondent experience and an immutable Unique ID generated for each submitted entry.
- Catalyst owns opaque invitation-session state, durable email-OTP proof, prefill-revision binding, durable submission receipts, bounded CRM mediation, and reconciliation state. The proof destination is always the current CRM-bound Contact email. Development provider sending additionally requires its domain-separated destination HMAC in the private recipient allowlist; stub mode never invokes Mail. CAPTCHA is optional bot mitigation, not identity proof. SMS is outside the approved workflow.
- GitHub owns sanitized source, tests, schemas, and runbooks. It does not own live routes, project IDs, form aliases, Connection names, secrets, tokens, endpoints, payloads, logs, or record data.

One Node.js 24 Advanced I/O function accepts six exact private runtime paths. The browser-facing `FORM2_ACCESS_PUBLIC_URL` is the corresponding exact Development API Gateway source URL; it is a distinct provider identifier and must not be replaced with `FORM2_ACCESS_PATH` or a direct `/server/...` target URL.

1. **Issue (`POST`):** an administrator-restricted caller provides one Deal ID and an immutable UUID v4 request ID under the exact machine-readable [`config/issue-caller-contract.json`](config/issue-caller-contract.json). The function requires the authoritative Deal to remain in Pipeline `Revenue Desk Sales`, Stage `Setup and Authorization`, and to contain that exact persisted `Setup_Access_Issue_Request_ID`; it then derives a retry-stable bearer token, binds its HMAC and restricted CRM context to one durable session, conditionally marks setup access issued, and returns the Catalyst access URL with the token only in its URL fragment.
2. **Access (`GET`):** Catalyst serves a self-contained, nonce-CSP, no-store email-verification page. The browser removes the token fragment immediately and sends no token through a query string.
3. **OTP request (`POST`):** the controller resolves the session and current CRM records, atomically consumes the invitation exchange with an owner-fenced session outcome and exact readback, selects only the current Contact email, durably claims one send, and invokes Catalyst Mail only in the explicitly configured Development send mode. Only the exchange winner receives the pre-OTP `verificationId`; later resend requests use that ID. The browser says that a code was sent only after an authoritative provider acceptance; in-flight, retryable, stubbed, ambiguous, and terminal outcomes remain distinct. It stores no email address or raw OTP.
4. **OTP verify (`POST`):** the controller serializes code comparisons with a short durable lease, validates the bound OTP HMAC with bounded attempts and expiry, records a durable verified proof, and returns the exact stamped Zoho Forms destination plus a separate `recoveryToken`. That domain-separated HMAC binds the exact session generation, proof, destination, OTP generation, and verification time. Verified or consumed proof never authorizes an old setup token, a bare pre-OTP ID, or a subsequent code-only request.
5. **Prefill (`POST`):** Zoho Forms supplies only the separate one-time `prefillHandle` through the authenticated Dynamic Prefill-Webhook. The controller consumes one exact verified proof, verifies CRM relationships and versions, marks setup access verified, creates an immutable prefill revision, consumes the handle after successful prefill, and returns only minimum allowlisted fields plus a non-secret `prefillId` and `configurationRevision`.
6. **Submission (`POST`):** Zoho Forms supplies `prefillId`, `configurationRevision`, the server-generated `submissionId`, and allowlisted client fields—never the setup token or prefill handle. The controller claims one durable receipt, rejects a stale or mismatched revision, consumes the prefill once, and sends one ordered rollback-enabled CRM Composite request: Contact, Account, then Deal. The Journey-core write suppresses CRM workflow triggers, persists `Setup_Access_Status = Submitted` directly, and succeeds only after independent CRM readback and a durable succeeded receipt.

Possession of the opaque invitation token alone cannot set setup access to Verified. A fresh email OTP must be delivered to the current CRM-bound Contact email, verified within the configured lifetime and attempt ceiling, and durably consumed for the exact session and CRM binding. Destination changes, replay, provider ambiguity, and state conflicts fail closed or enter reconciliation. Native Forms Email OTP and CAPTCHA are not trusted proof for this controller. Do not configure an SMS provider or SMS OTP.

The verification handoff checks asynchronous proof timestamps against a fresh, non-decreasing trusted clock, not the earlier request-start timestamp. Future verification timestamps, backward or invalid clocks, and sessions that expire during consumption still fail closed. Advancing-clock regression tests cover a first correct code without requiring a second comparison or send.

If setup preparation fails after OTP success, the `verified_setup_pending` response returns the same verified recovery capability. The access page retains it only in memory and offers a manual retry using `{ verificationId, recoveryToken }` on the OTP request route. Recovery consumes the existing prefill-attempt budget and cannot extend the session lifetime, change its binding, or send another email. An already consumed proof can recover past the OTP entry deadline while that session remains eligible. The capability never appears in a URL, Forms payload, browser storage, or logs. Reload, navigation, a lost exchange response, or a lost complete OTP-success response discards browser recovery authority; contact the operator and use the existing expiry/reconciliation and fresh-generation issuance process. Do not reset the exchange marker, proof, or attempt counters. Idempotent Issue retries for an already exchanged or verified generation return `409 setup_conflict` without advertising an unusable link. These changes require no Data Store schema or private-variable additions.

After durable email verification, a failed session/CRM/prefill preparation reports the coarse `verified_setup_pending` state with its verified recovery capability; it is not reported as an incorrect code. The access page distinguishes sending, verifying, opening setup, incorrect-code, and verified-but-pending states. It serializes button actions, provides keyboard focus and reduced-motion feedback, and disables automatic retry/resend after an ambiguous or verified-but-pending outcome. Operator recovery must preserve the original proof, send ceiling, session, and source binding. An immutable release change does not authorize migration or replay of an unfinished earlier generation; reconcile that generation before an explicitly allocated fresh test.

The Deal subrequest is last so the canonical setup state is written only after the related Contact and Account updates succeed. All three Journey-core subrequests use `trigger: []`; the inactive Form 2 workflow and its ancillary internal review task are deferred and cannot affect submission acceptance.

## Development email verification

Catalyst manages [sender enrollment](https://docs.catalyst.zoho.com/en/cloud-scale/help/mail/email-configuration/)
in the console. A confirmation code for the demo project proves control of
that address there. The Setup controller separately issues a code to the
authorized Contact for a specific session. It never uses a console code.

Keep the installed controller held. Before any separately approved test,
verify each of the following in the exact Setup Development project.

1. Qualify the sender and a managed Mail Connection scoped to
   [ZohoCatalyst.email.CREATE](https://docs.catalyst.zoho.com/en/api/code-reference/cloud-scale/mail/send-email/).
   Verify effective project access, the sole Authorization header and no
   Production exposure. If the provider cannot enforce the approved boundary,
   hold. No CRM grant, administrator fallback or demo grant is interchangeable.
2. Set `FORM2_MAIL_CONNECTION_LINK_NAME` and the Catalyst organization
   `FORM2_MAIL_ORG_ID` privately for `send_development`. Verify the project
   digest and independent Development [request headers](https://docs.catalyst.zoho.com/en/api/introduction/request-format/).
   Pin the one approved synthetic Contact digest and the private one-send
   ceiling. The stub needs no Mail Connection and never issues delivery evidence.
3. After approval, exchange one invitation. Match one multipart POST to one
   synchronous success response echoing project, sender, sole recipient,
   subject and exact HTML. Independently observe one message, then verify
   the current code once. Provider acceptance alone cannot demonstrate receipt.
   Keep codes, addresses, headers and response bodies out of evidence and logs.
4. Reconcile an unresolved invocation before further action. The deadline
   spans managed authorization and transport and ends by the earliest lease,
   code or session expiry. The SDK mail method can retry socket failures, so
   the controller opens one HTTPS request per claim. A lost reply, unexpected
   echo or expired invocation stays on hold. Prior receipts cannot be promoted
   to the new project and generation binding. Preserve them for reconciliation.
5. Contain a failed test by closing ingress, keeping all writers held and
   restoring the reviewed disabled configuration. Preserve the proof row.
   Do not generate another code as a recovery check.

## Security Contract

- Production activation is rejected in `loadConfig()`. Only `production`/`dark` is accepted, loads no operational dependencies, and returns unavailable; no variable can activate it.
- Active Development requires the request project ID and SDK project ID to agree and match the private `EXPECTED_CATALYST_PROJECT_ID_SHA256` binding before any Data Store, Mail, Connection, or CRM access.
- Active Development requires the exact `ZOHO_CATALYST_ZCQL_PARSER=V2` provider binding so every conditional durable state transition is parsed under the ZCQL version used by the controller.
- The Catalyst access URL contains one 256-bit opaque bearer token in its fragment and no CRM ID or PII. Its host must be an approved Catalyst Development host. The token is never stored or logged; only a domain-separated HMAC is stored.
- An immutable issuance UUID produces the same token on an exact retry while the pepper is unchanged. A mandatory unique, domain-separated SHA-256 digest of that UUID is the durable issuance identity and remains stable across `TOKEN_PEPPER` rotation. The separately stored token HMAC is the bearer lookup key; a rotated pepper therefore invalidates the prior bearer without allowing the same UUID to mint a new one.
- A mandatory unique, domain-separated SHA-256 digest of the Deal ID is stable across token-pepper rotation and is the atomic active-generation lock. After exact expiry synchronization, the controller salts the released generation digest with the stable issuance-request digest so prior tombstones can coexist. The restricted session row already contains the bound Deal ID; the digests and every payload-derived `submitting_<fingerprint>` outcome are therefore private operational data.
- API Gateway authentication and throttling are required. Issue, prefill, and submission additionally verify independently generated static custom headers in constant time. The same-origin access and OTP browser routes expose no shared secret and remain protected by the high-entropy token, strict schemas, and tighter throttles.
- Query strings are rejected by every function route. The real setup token reaches only the Catalyst access fragment and one-time same-origin exchange. After verified email proof, the redirect assigns only a separate approximately ten-minute prefill handle to the exact Zoho Forms Dynamic Prefill-Webhook field alias.
- `SESSION_TTL_SECONDS` is the invitation lifetime. `FORM2_PROOF_TTL_SECONDS`, send/attempt ceilings, and resend cooldown independently bound email proof. On the first verified prefill transition, the controller replaces `EXPIRES_AT` with exactly 30 minutes from `VERIFIED_AT`; retries cannot extend it.
- Business Email is locked after verification. Mobile changes are rejected until a separate reverification workflow is approved and built.
- Current call handling, requested route, and approved route are display-only snapshots. The assigned test phone number is omitted from Form 2 and preserved as Setup/QA-owned state. Pipeline, Stage, setup issue identity, test duration, call limit, scope version, entry offer, intake provenance, and request notes remain server-owned and are independently preserved during CRM readback.
- The client cannot submit CRM IDs, server timestamps, form versions, scope versions, test limits, or arbitrary fields.
- The canonical two confirmations must be literal `true`. After route/header authentication, bounded JSON parsing, and the exact 36-key check, the submission boundary decodes only exact lowercase `"true"`/`"false"` strings for `authorizedRepresentativeConfirmed` and `testScopeAccepted` in a separate validation copy; native booleans remain unchanged. No trimming, case folding, truthiness, other field coercion, or missing-key repair is permitted. Strict business validation still rejects false or absent affirmations. Fingerprinting retains the original field types: an exact string retry is idempotent, but a string/boolean representation change under the same submission ID remains a conflict. Their timestamps and the form version are generated by the controller. `Authorized_Representative_Confirmed` and `Authority_Confirmed_At` record respondent attestation only; they are not a signature, signed-authorization evidence, or go-live approval.
- Raw bodies, tokens, headers, secrets, CRM responses, PII, routes, endpoints, record IDs, HMACs, and submission IDs are never logged. Logs contain only a random request ID, reviewed source revision, coarse stage/outcome, and elapsed time.
- No CORS header is emitted. Browser calls are same-origin; Issue, Prefill, and Submission are server-to-server.
- The checked-in Catalyst pipeline cannot invoke the deployment script. Its Development job unconditionally exits with failure until Catalyst's native secret-binding contract is independently verified and a separately reviewed source change restores deployment.

`FORM2_PROOF_MAX_SENDS` defaults to two: one normal code and at most one replacement. Omitting this optional override preserves that ceiling while avoiding unnecessary pressure on Catalyst's environment-variable length limit; explicit integer bounds remain 1–5 and require separately approved delivery scope. The proof store freezes the selected ceiling in each row's `MAX_SENDS` at reservation, so changing the default or configuration does not change existing proofs. Before applying this default, independently verify that no older proof can retain a broader ceiling; unresolved proof state remains contained rather than reset. For the bounded Development journey, permit the one replacement only when the first code expires or delivery fails. That reason-for-replacement rule remains an operator gate: cooldown eligibility alone is not permission to resend, and ambiguous delivery requires reconciliation.

`FORM2_PROOF_MAX_ATTEMPTS` defaults to ten code-entry attempts for newly reserved proofs; explicit integer overrides remain bounded to 2–10. Nine incorrect comparisons leave the tenth entry available. A tenth incorrect comparison fails the proof, and later entries cannot reopen it. A correct tenth entry verifies with `ATTEMPT_COUNT = 9`, because that counter records failed comparisons only. The independent `MAX_VERIFICATION_ATTEMPTS` default of three governs post-proof prefill preparation, not OTP guesses. Email sends remain capped at the separately reserved send ceiling, and the OTP lifetime is unchanged.

An immutable Development deployment is required before the new default takes effect. Read back only the nonsecret attempt override to confirm an older explicit value does not mask the default. Existing proof rows retain their reserved `MAX_ATTEMPTS`, counters, and timestamps, including after process restart or exact reservation replay; never rewrite them to obtain more attempts. A deployment/revision change is not a new canary or email-send allocation. Rollback restores the prior reviewed artifact and configuration without resetting proofs, restoring exposed credentials, or removing evidence. This policy change increases bounded code-guess opportunities but does not extend expiry, add delivery, change CRM ownership, or permit provider activation.

## Approved Route Reference Values

The CRM `Approved_Test_Route` read boundary supports only these verified reference-to-form mappings: `After-Hours` to `After Hours Only`, `No-Answer/Overflow` to `No Answer / Overflow Only`, and `Both` to `After Hours + Overflow`. Exact canonical form values remain valid. Unknown values fail closed. This is a field-specific mapping backed by Development record and field metadata; it is not a rule that CRM always returns display values. Zoho exposes distinct display, reference, and actual values in its [picklist metadata contract](https://www.zoho.com/crm/developer/docs/api/v8/picklist-values.html).

Decode only for prefill and comparison with the submitted read-only approved route. Do not rewrite the CRM field, change native picklists or Forms choices, or apply these aliases to the requested route. The form snapshot uses canonical presentation values; raw CRM records remain intact for conditional-write guards and independent preserved-field readback. A changed record revision after prefill still invalidates the binding, and raw protected-field drift during persistence still fails independent readback.

The bounded Development launch that identified this mismatch reached the issue handler and returned `409 setup_conflict` before a session or email proof was created. Its allocation remains consumed; source repair is not another live-test approval. Rebuild and verify an immutable artifact before any separately allocated acceptance attempt. Keep the intentional source-revision hold on uncertainty; no credential restoration, evidence deletion, or approval bypass is a rollback. Full provider activation and its route comparisons remain outside this non-Retell repair.

## Free-Test Preparation Choice Mismatch

Source inspection at revision `54a6cf38d8aae27da57b4a50ad620cec6b2af17b` found that the [Form 2 contract](functions/revenue_leak_test_setup_form/lib/form-contract.js) accepts the choices below and preserves them in CRM, while the [canonical free-test preparation validator](../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/free-test-preparation.js) blocks them. This is source evidence only; it does not establish the current native Forms configuration.

| Form 2 field | Accepted choices blocked by preparation | Preparation result |
| --- | --- | --- |
| `urgentCallHandling` | `Attempt Approved Transfer`; `Capture Callback Only` | `FREE_TEST_HANDLING_POLICY_UNSUPPORTED` |
| `existingCustomerCallHandling` | `Attempt Transfer`; `Capture Callback Only`; `Use Approved Fallback` | `FREE_TEST_HANDLING_POLICY_UNSUPPORTED` |
| `servicesHandled` | Any selection containing `Other`, even with the required `otherServiceDetails` | `SERVICES_REVIEW_REQUIRED` |

Preparation requires both handling fields to equal `Alert + Capture Callback`. The free-test runtime captures and classifies requests, then queues an alert; it has no transfer/fallback or notification-suppression policy variable. The existing [preparation regression test](../revenue-desk-release/test/free-test-preparation.test.js) explicitly checks rejection of every other Form 2 handling choice. A successful Form 2 submission therefore does not establish that its preferences are supported by free-test preparation.

Deferred follow-up: align the free-test Form 2 handling choices with `Alert + Capture Callback` in the source contract and, after separate approval and readback, the native form. Add offline intake-to-preparation parity coverage. Keep `Other` services pending explicit supported-service review before preparation, and retain rejection of incompatible existing submissions without silently replacing their preferences. This follow-up must preserve the bounded free test rather than add transfer, fallback, or notification-suppression capabilities. The v0.5 acceptance-coverage change documents this mismatch only; native Forms and already built phone artifacts remain outside its scope.

## Durable State

[`config/datastore-schema.json`](config/datastore-schema.json) defines four new additive Development version-3 tables. Neither existing version-2 store is renamed, updated, deleted, or backfilled.

- The version 3 session table uses exactly two unique varchar columns: `ISSUE_REQUEST_KEY` for immutable issuance identity and `DEAL_ISSUANCE_KEY` for the active Deal generation. `ACCESS_TOKEN_HASH` is mandatory and private but deliberately non-unique; any non-unique lookup still fails closed if more than one row is returned. The table stores the minimum CRM relationship context, expiry, attempts, and coarse state. A new row begins in a non-live `issuing` phase; the token is returned only after the optimistic CRM write and an exact `issued` row transition. Concurrent exact retries share one row and token, while the unique active Deal digest prevents a distinct generation from being inserted. Every distinct prefill preparation is bounded; concurrent exact requests converge on the same durable attempt and revision, while a later repeat consumes another attempt. Before any receipt claim, submission changes the session atomically to `submitting_<fingerprint>`; an exact succeeded receipt can repair that owner after a crash, while ownership is released only after an exact failed-receipt transition is durably read back. An elapsed `issued` or `verified` session records `crm_expiry_pending`; an elapsed `issuing` session records `issuing_expiry_pending` and conditionally fences CRM to Expired before any release. Only exact CRM convergence permits the active digest to rotate to an issuance-request-key-salted terminal digest with `crm_expiry_synced`. `submitting`, submitted, failed, revoked, pending, and reconciliation rows keep the active digest and block reissue. The configured attempt ceiling is at least two so one post-verification prefill-store failure can still receive one bounded retry.
- The prefill table uses unique `PREFILL_KEY` and `PREFILL_HANDLE_HASH` columns and stores the durable session-attempt number, exact organization/journey/form/stage binding digests, the exact three CRM revision timestamps, and an HMAC of the allowlisted prefill snapshot. Its opaque prefill UUID, handle digest, keys, binding digest, snapshot fingerprint, submission key, and submission fingerprint derive only from the independent `WORKFLOW_HMAC_SECRET`, never from the journey `TOKEN_PEPPER` or a route secret. Journey-credential rotation therefore invalidates old links without silently changing durable workflow identities. Concurrent requests that share one successful attempt converge on one revision instead of multiplying rows. It does not store the prefill handle or prefill values.
- The submission table uses a unique `SUBMISSION_KEY`, a domain-separated HMAC `SUBMISSION_FINGERPRINT` over the canonical submission binding and values, a bounded lease, and a terminal receipt. It does not store the raw Zoho Forms Unique ID or body. A completed replay must match that fingerprint before CRM readback; changed data under the same ID is a conflict, and a new ID cannot create a receipt after the session is terminal. Only an explicitly recorded, unambiguous pre-commit dependency failure can be reclaimed, through a conditional lease rotation and up to the configured attempt ceiling; an expired in-flight lease is never replayed automatically. A lost failed-result response is not assumed to have committed: the exact row identity, lease, binding, attempt, failure outcome, and terminal timestamps must read back before the controller returns an ordinary error or releases the session. Otherwise all related durable state enters reconciliation and the caller receives an ambiguous 503.
- The proof table uses a unique `PROOF_KEY` and stores only domain-separated binding, destination, and OTP HMACs plus bounded send/attempt state and provider-result evidence. It never stores the raw OTP or email. Mail uses a two-phase durable claim: `claimed` proves that no provider invocation began, while `invoking` records the invocation boundary before Catalyst Mail is called. `FORM2_PROOF_SEND_LEASE_SECONDS` bounds either phase. A stale pre-invocation claim can be released for a bounded retry; a stale or interrupted post-invocation claim becomes ambiguous and is never blindly resent. An accepted code that expires at the send ceiling becomes terminal rather than continuing to report sent.

When an unused session expires, the issue, prefill, or submission route first records a recoverable Data Store expiry phase, then conditionally updates and independently reads back the bound Deal's exact private Expired status, and finally rotates the unique active digest while recording the synchronized terminal outcome. A process restart resumes either pending phase. For stale `issuing` with exact CRM Initial state, the conditional Expired write carries the session's issued timestamp and fences a delayed concurrent Issued writer; if that writer wins first, the controller rereads exact Issued and expires it while still holding the active lock. Exact CRM Issued is finalized before expiry. Unknown or competing outcomes retain the active lock and enter reconciliation instead of returning a false terminal success. Only a fresh issuance UUID may create a replacement token after exact Expired convergence and absence of the active digest; the old token is never extended or revived.

The mandatory unique issuance-request digest and active Deal digest inserts are the issuance concurrency boundaries; the non-unique access-token lookup is not. A timeout or duplicate issuance is resolved only by the unique issuance-request key. State transitions use one conditional ZCQL `UPDATE` whose `WHERE` clause includes the current state and lease or attempt value, followed by exact row readback. Catalyst permits at most five `WHERE` conditions, so the adapter reserves one for `ROWID` and rejects more than four explicit concurrency predicates; proof transitions retain status and OTP-generation fences plus the exact attempt or ownership fences within that bound. Cache and process memory are never authoritative.

CRM record IDs, the issuance-request digest, token HMAC, Deal issuance digest, and payload-derived fingerprints are restricted linkable context even though they are not direct form fields. Block client table access, restrict operator reads, and enforce the privacy flags in the schema. Every session row is an issuance tombstone: do not delete or alter it under this controller, including a rotated expired row, because later reuse of the same immutable issuance UUID could otherwise recreate a bearer after key rotation. Session removal requires a separately reviewed migration; prefill and receipt cleanup remains a separate private procedure.

`TOKEN_PEPPER`, `WORKFLOW_HMAC_SECRET`, `FORM2_PROOF_HMAC_SECRET`, and all three route secrets must be independently generated. Rotate route secrets as authentication credentials. Rotate `TOKEN_PEPPER` only after ingress is quiesced and every issued bearer is intentionally invalidated. Rotate `WORKFLOW_HMAC_SECRET` only after every prefill/submission row is terminal or after a separately reviewed keyed migration with exact count, digest, conflict, and readback evidence; changing it creates a new durable namespace. Rotate the proof key only after no proof is pending or in flight, then recompute the approved-recipient digest allowlist under the new proof key. Never keep an exposed prior key as an overlap key at final cutover: if any nonterminal row still needs it, keep the routes dark and stop.

## CRM Contract

This Development source pins `CRM_API_BASE_URL` to the [US CRM sandbox API](https://www.zoho.com/crm/developer/docs/api/v8/access-refresh.html) at `https://sandbox.zohoapis.com/crm/v8`. Older production URL overrides fail configuration. Historical deployment evidence below does not establish a sandbox binding.

Before any approved sandbox issue, OTP or submission, keep callers disabled and independently verify both managed Connections using [GET /org](https://www.zoho.com/crm/developer/docs/api/v8/get-org-data.html). Require one `type=sandbox` result whose `zgid` matches the approved Form 1 sandbox. Privately pin the lowercase SHA-256 of that exact string as `CRM_ORGANIZATION_ID_SHA256`. Each changed authorization must pass the check again before record access or a private writer reservation.

Use only an approved synthetic Deal and Journey in that sandbox. Keep the original production Deal and prior sessions untouched. Any production operation requires its own reviewed path and authority. On a mismatch hold the gateway and all callers, preserve evidence and reconcile before resuming. No deployment, credential changes or writes are authorized by these instructions.

The read Connection needs only:

- `ZohoCRM.modules.contacts.READ`
- `ZohoCRM.modules.accounts.READ`
- `ZohoCRM.modules.deals.READ`
- `ZohoCRM.org.READ`

For the [single-use private reviewer](tools/single-use-review.md), the preferred separate writer has only `ZohoCRM.org.READ` and `ZohoCRM.modules.deals.UPDATE`. Verify effective reach independently. Any broader reach requires a separate, authenticated review and explicit acceptance of the exact operation. Never automatically substitute the Composite connection.

The older Composite submission path has a separate write Connection with these scopes:

- `ZohoCRM.modules.contacts.UPDATE`
- `ZohoCRM.modules.accounts.UPDATE`
- `ZohoCRM.modules.deals.UPDATE`
- `ZohoCRM.composite_requests.CUSTOM`
- `ZohoCRM.org.READ`

Both Connections retain their independent organization-hash checks before record access or mutation. The organization READ scope is an existing runtime prerequisite, not permission to replace module-specific grants with broader scopes. This contract documents required capabilities; it does not assert that a live Connection has them or authorize a new grant.

The Catalyst Connection must expose exactly one OAuth `Authorization` header and no query parameters. Raw OAuth client IDs, client secrets, access tokens, and refresh tokens are prohibited in source and function variables.

Deal reads retain all 54 canonical fields using two sequential projections of 50 and 5 fields, each repeating `Modified_Time`, to respect the [CRM V8 50-field parameter limit](https://www.zoho.com/crm/developer/docs/api/v8/get-records.html) (rechecked 2026-09-05). Each response must contain exactly the requested record, a valid identical revision timestamp, and every requested key; explicit null values remain valid. Only projected fields are merged. Missing fields, identity mismatch, revision drift, or either failed request abort the read without retry or a partial result. This adds one bounded CRM GET per Deal read, not an atomic snapshot guarantee; existing conditional writes and independent readback remain required. Contact and Account projections and all organization, authorization, eligibility, and write guards are unchanged.

The exact Development Issue request, 200 response, idempotency field, and no-blind-retry policy are governed by [`config/issue-caller-contract.json`](config/issue-caller-contract.json). Component CI checks that contract against the route manifest, CRM caller manifest, Deluge request and response guards, and the controller's fail-before-side-effects behavior. This closes repository contract drift only; it does not prove the live UUID minter, Connection injection, button binding, route, or runtime response.

The controller updates Contact and Account respondent fields, then these Deal fields through one rollback Composite request:

- setup details, fallback, rollback, call handling, and alert recipients;
- both literal confirmations and their trusted timestamps;
- trusted Form submission identity, version, and submission timestamp; and
- the exact privately configured submitted setup-access status; and
- the server-owned `Configuration_Version` evidence pointer.

After the durable submission claim exists, the controller derives `Configuration_Version` exactly as `form2cfgv1:<Form2SubmissionsV3 ROWID>:<40-character receipt source revision>`. The revision comes from the durable receipt rather than the currently running artifact, so an exact provider replay remains bound to its original evidence after a later source deployment. This bounded immutable reference points to restricted Form 2 evidence; it is not telephony deployment, configuration approval, or activation evidence. The Deal prestate must be blank or already contain that exact reference. `Deployment_Record_ID` is never written and is independently preserved during readback. Exact duplicate reconciliation accepts only the original submitted state or the explicitly modeled Journey-core approved-inactive and stopped states; unrelated stage, issue-identity, deployment, or control-state drift fails closed.

It deliberately does not update `Pipeline`, `Stage`, `Setup_Access_Issue_Request_ID`, `Deployment_Record_ID`, `Test_Duration_Days`, `Test_Call_Limit`, or `Test_Scope_Version`. The authenticated Journey launcher owns initialization; this controller requires and preserves those authoritative values. The Form 2 workflow remains inactive, and its ancillary internal review task is deferred rather than duplicated in Catalyst.

`Setup_Form_Submission_ID` is case-insensitive unique in the current CRM snapshot. The globally namespaced Forms identity and unique Catalyst receipt remain the primary concurrency and replay boundaries because CRM uniqueness alone cannot atomically bind the full three-record submission. If CRM returns the documented rollback response with the Deal update failing as `DUPLICATE_DATA`, the controller treats it as a replay only after independent Contact, Account, and Deal reads match every intended update, relationship, and protected field. Any different response shape or readback enters normal rejection or reconciliation handling.

### Reader-only inspection

The [Setup client](functions/revenue_leak_test_setup_form/lib/crm-client.js)
provides `createCrmReader` for separately authorized inspection of the
server-selected Contact, Account and Deal. Supply only the Development
environment, sandbox API base, organization digest, timeout and response
limit, plus the dedicated read provider and HTTP transport. Reconcile
every projected key, including explicit nulls. Reject a changed credential
or Deal modification time across the two projections. The result cannot
authorize a setup link, signature decision, update or activation. Leave
the issue path's independent writer preflight in place.

### Independent sandbox check

[The private Job](tools/sandbox-connection-job.js) runs [verifySandboxConnection](tools/verify-sandbox-connection.js) for one reviewed identity, Form 1 or Form 2 Connection. It has no registered target, HTTP endpoint, scheduler or route. The separate package excludes both controllers, record clients, Data Store operations and mail. It shares the Setup client's exact sandbox response check. Verify the grant’s principal and scopes separately. Exclude linked-record writers from the single-Deal path.

Pin `deploymentEnvironment` to `development`, `expectedCatalystProjectIdSha256` to the approved project, `connectionLinkName` to the reviewed grant and `crmOrganizationHash` as described below. The check permits one organization GET and checks the same credential before and after a match. Keep only the role and pass or hold outcome in the restricted review record. Any failure holds that role. A match proves only organization binding at observation time. It grants no record access or issuance approval.

#### Establish the sandbox identity first

1. From a fresh CRM sandbox inventory, identify exactly one active sandbox
   matching the approved name and environment. Use the SHA-256 digest of
   its decimal `org_id` string as the **candidate** `crmOrganizationHash`.
   Hold on ambiguity, missing data or a production match. Never use the
   sandbox resource ID, profile user ID or a value from the response under test.
2. For `sandbox_identity`, use a dedicated [Catalyst Zoho CRM Connection](https://docs.catalyst.zoho.com/en/cloud-scale/help/connections/establish-default-connection/)
   in Development with only `ZohoCRM.org.READ`. Confirm the principal, scope
   and [sandbox organization](https://www.zoho.com/crm/developer/docs/api/v8/auth-request.html)
   before consenting. Leave all Forms grants untouched. Stop on extra scopes
   or a missing environment choice.
3. Follow the smoke check below. Require HTTP 200 from the pinned US sandbox
   [GET /crm/v8/org](https://www.zoho.com/crm/developer/docs/api/v8/get-org-data.html),
   exactly one organization with `type=sandbox` and a `zgid` whose digest
   matches the candidate. A mismatch leaves the sandbox unverified. Never
   change the expected digest to fit a failed run.
4. Only after that independent match, use the verified digest for a separate
   check of each approved Forms Connection. The identity check cannot
   establish which organization those other grants access.

#### Private Job smoke check

1. Run `npm run ci` inside the Setup function. From the component root run
   `python -B tools/test_build_sandbox_connection_job.py` with a patched Node 24
   runtime (24.22.1 or newer), Python 3.12+ and the locked offline npm cache.
   The tests exercise both SDK context shapes, changed credentials, expired
   approvals, malformed replies, project drift and the extracted synthetic ZIP.
2. Before any native check, independently confirm the owning Development
   project, Function pool, grant and applicable candidate or verified digest.
   Review the exact principal, access, target, cost and rollback.
   Do not reuse a consumed run.
3. In the repository's ignored `.codex-tmp` directory, create a private JSON
   file with the four pins above, `expectedPoolIdSha256`, `role`, `runId` and
   `expiresAt`. Use lowercase SHA-256 of each exact decimal ID string.
   Choose one of `sandbox_identity`, `form1_reader`, `form1_writer`, `form2_reader` and
   `form2_deal_writer`. The role records the reviewed grant and cannot
   establish its privileges. Use a fresh random 32-character lowercase hex
   run ID and a UTC ISO timestamp with milliseconds within 15 minutes.
   Keep credentials and personal data out of this file.
4. From a clean, approved revision, run
   `python -B tools/build-sandbox-connection-job.py --binding <private-json> --output <unused-private-zip>`.
   Both paths must be directly under `.codex-tmp`. Compare the reviewed ZIP
   digest before any separately authorized installation of only the
   `forms_sandbox_check` Job. Keep shared manifests and callers unchanged.
5. With separate execution approval, submit one [Function Job](https://docs.catalyst.zoho.com/en/serverless/help/functions/job-functions/)
   with zero retries. Pass only `mode` set to `verify_sandbox` and the matching
   `runId`. The run ID correlates the request to the package. It never selects
   a Connection. Require explicit Development metadata before SDK access.
   Verify the pinned US Catalyst API origin and remote execution. Keep
   SDK and Node debugging off so request details stay out of Job logs.
   Read back the exact Job, one execution, status, unchanged targets and no
   downstream effects. Each lookup and GET requires more than five seconds
   of approval remaining. The SDK may retry or continue grant resolution
   after a local timeout. Do not assume cancellation. A warm-process
   guard does not exclude a fresh worker, so retain the submission record.
   An uncertain or duplicate run stays held. Never resubmit to infer success.
6. Close the execution window and restore the prior target state under the
   reviewed rollback. Verify containment independently. Recheck every changed
   grant before use. No package, test or Job success activates a launcher.

#### Check two fresh consents when provider revisions are unavailable

Use this narrower mode only to identify the sandbox reached by each
Connection at observation time. It cannot qualify a grant revision or
approve record access. Never run both modes under one allocation.

1. Verify the project, principal and fresh sandbox inventory against the
   prior independent organization digest. Check the two separate **New**
   consents, selected sandbox, exact read scopes listed below, unique
   Connection links, creation events and reopened Connected details.
   Hold on a mismatch or additional permission. A creation event does
   not establish the authorization time or current credential version.
2. Use the same short-lived private review file and role names as below.
   For each role keep `connectionLinkName`, `principalHash` and `scopes`.
   Replace both physical grant hashes with one `consentEvidenceHash`, the
   SHA-256 of the separate private observation for that role. Include the
   reviewed display and link names, principal, sandbox, scopes, consent
   observation time, creation event and reopened details. Keep the two
   hashes distinct. Never put a credential in the observations.
3. Build with `--identity-review-sha256` using the independently retained
   digest of the complete file. Verify the archive, one fixed mode
   `verify_reader_identities` and an unused run ID. Follow the same
   Development Job, execution, readback and containment steps below.
   Reconcile one submission, no retries or notifications and unchanged
   other targets. Each reader makes at most one organization GET.
4. Record only observed sandbox identity or hold. If a later operation
   needs physical grant or revision evidence, obtain independent provider
   evidence and separate authority first. Never use consent hashes as
   connection IDs or version hashes.

#### Verify both assisted readers without issuing either form

The [paired Job](tools/sandbox-reader-job.js) is a separate, unregistered
Development target. It checks the two reviewed Connections against the same
previously verified sandbox. It does one CRM `GET /org` per reader, in order,
and rechecks each credential after its response. After both responses,
it resolves both Connections again in order and compares their in-memory
fingerprints with the credentials used for the GETs. A successful check
uses six SDK credential lookups and two CRM GETs. Each operation requires
more than five seconds remaining and has a five-second timeout. SDK retries
or a late provider response can outlive that timeout. A shared or changed
credential, mismatch or missing response holds the pair. These observations
cannot detect a change reversed between samples or a later rotation after
the final lookup for that reader. Recheck both grants before future use.
The only result is Job success or failure. It cannot read a record, verify
module access, issue a link, send mail or use a writer.

1. Obtain separate approval for the two sandbox readers and the bounded
   check. Read back the exact principal, physical Connection, grant revision
   and full scope list independently. SDK 3.4.0 supplies credentials only.
   Hold if the revision or privileges cannot be established, the sandbox
   changed or either Connection has other privileges.
2. Reuse the private Job file format above with the verified organization
   digest, a fresh run ID and a UTC ISO `reviewedAt` with milliseconds. Set
   `expiresAt` no later than 15 minutes after review. Replace `role` and
   `connectionLinkName` with two objects named below. Each contains
   `connectionLinkName`, `connectionHash`, `principalHash`, `versionHash`
   and `scopes`. Use lowercase SHA-256 over the exact private Connection ID,
   principal ID and reviewed grant revision respectively. Require distinct
   links and Connection IDs. Use these exact scope arrays in order.

   | Role | Reviewed scopes |
   | --- | --- |
   | `form1_reader` | `ZohoCRM.org.READ`, `ZohoCRM.modules.leads.READ` |
   | `form2_reader` | `ZohoCRM.org.READ`, `ZohoCRM.modules.contacts.READ`, `ZohoCRM.modules.accounts.READ`, `ZohoCRM.modules.deals.READ` |

3. Retain the independent reviewer's SHA-256 of the exact private JSON file
   bytes separately. The digest detects a changed file and cannot grant
   approval. Run `node --test functions/revenue_leak_test_setup_form/test/sandbox-*.test.js` and the
   preceding package tests. With the same offline build controls, run
   `python -B tools/build-sandbox-connection-job.py --binding <private-json> --reader-review-sha256 <reviewed-digest> --output <unused-private-zip>`.
4. Verify the SHA-256 of the packaged `tools/sandbox-binding.json` against
   the independent review, including the original line endings.
   Confirm the reviewed ZIP and both grant revisions again before any
   separately authorized installation and one execution. Use only
   `forms_reader_check` with `mode` set to `verify_forms_readers` and the
   pinned `runId`. Apply the same zero retries, independent Job readback
   and containment steps above. Reconcile any uncertainty without replay.
   Leave the previous identity Job, both form callers and all records alone.

## Manual Development Setup

The Catalyst MCP catalog cannot create a project, create a function, or upload function source. The existing Retell Development project contains the preserved Form 2 version-2 stores and the four empty operational version-3 targets described above. `Form2SessionsV3` and the two `ZZZ_Quarantined_*` artifacts are empty schema probes only; the controller must bind to `Form2SessionsV3Runtime` and must never bind or remove a probe during migration, cutover, or rollback rehearsal. A later post-cutover removal follows the central Development table-disposition gate. The two target CRM Connections have current console evidence for their private link names, Connected status, and exact grants, but not for the bound CRM organization or runtime behavior. The canonical function definition, approved private-variable map, and six-route configuration now have exact Development readback, but no caller has been cut over. The separately approved Forms containment sequence left the dashboard and submission webhook persistently Disabled with anonymous disabled-message readback, zero visible fields, and zero submit controls; the complete private webhook configuration shape remained unchanged. That containment does not prove the bound CRM organization, Catalyst Mail behavior, Forms caller correctness, Data Store or Connection runtime access, pipeline behavior, or an end-to-end lifecycle. The checked-in pipeline remains containment-only, and every Form 2 reconfiguration and acceptance gate remains blocked.

The canonical [2026-08-14 189-action catalog](../../../docs/zoho/mcp/reference/zoho-catalyst-tool-manual-catalog-2026-08-14.md), merged to `main` in PR #22, confirms that the complete Functions family is limited to Delete, five HTTP executions, Get, List, and runtime-only Update. It has no project creation, function creation, source upload, repository link, or Connection creation action. `Create Pipeline` creates a pipeline definition; it does not provision the first function or authorize GitHub.

If a later audit or recovery requires provider-mediated table work, keep the bounded Catalyst roles limited to:

- read: `List All Tables`, `Get Table By Id`, `List All Columns`, `Get Column By Id`, `Get Table Permissions`, and `Get Table Scopes`;
- schema write: `Update Column`, `Update Table Permissions`, and `Update Table Scopes`; and
- release, only after the console prerequisites exist: `Execute Pipeline Manually`.

Keep table, column, row, pipeline, deployment, route, and function deletion disabled. None of Execute Function via GET, PUT, PATCH, or DELETE is needed. `Update Function` cannot change source and should be used only for a reviewed stack or memory correction. The currently observed Execute Function via POST schema exposes no request-body argument, so it cannot run the required Form 2 smoke payload; use the disabled Development API route or a corrected provider schema instead.

1. Confirm and use the existing **Retell Catalyst project in Development**. Inventory and independently read back its current functions, routes, tables, Connections, variables, Security Rules or API Gateway state, and deployments before any cutover. Keep the copied version-2 tables and legacy Form 2 project live and Production untouched.
2. Do not create, enable, or manually execute a GitHub-sourced Catalyst deployment pipeline from this repository yet. If one already references [`catalyst-pipelines.yaml`](../../../catalyst-pipelines.yaml), keep it disabled. The checked-in Development job exits unconditionally and is containment, not deployment authorization. Before future activation, pin the exact repository and reviewed `main` revision, grant minimum repository permission, prohibit force-push and direct push, and enforce independent pull-request and CODEOWNERS approval for the pipeline and [`scripts/deploy-development.sh`](scripts/deploy-development.sh). The current sole-owner CODEOWNERS configuration is not independent approval.
3. The prior pipeline design interpolated `PROJECT_ID`, `CATALYST_ORG`, `CATALYST_TOKEN`, and `APPROVED_SOURCE_REVISION` directly into shell command text. Shell quoting and masking cannot make pre-script substitution safe. Keep the unconditional failure step until current Catalyst documentation and a harmless isolated Development test independently prove a native secret/config binding that supplies exact process-environment values—including `APPROVED_FORM2_DESTINATION_SHA256` and `APPROVED_CATALYST_PROJECT_ID_SHA256`—without rendering them into command text, validates the reviewed revision, normalized Form URL digest, and deployment project digest outside attacker-controlled shell text, prevents disclosure, and supports a least-privilege deployer. Restoring script invocation requires a separate security review, regression tests, and reviewed source change. Never paste a credential into chat, GitHub, source, command text, or logs.
4. **Connection-console readback current on 2026-08-27:** both Form 2-specific CRM Connections are Connected with exactly the scopes above and are included in the exact nine-Connection project-wide inventory. Re-read their private link names and grants, then prove the intended CRM organization through harmless authenticated reads before binding variables. Do not treat legacy Connections as target evidence or reuse Form 1 or Retell call-processing Connections. If the UI cannot express the composite scope, stop rather than broadening access.
5. **Version 3 targets and configuration verified; runtime access unproven:** the four exact operational targets are empty and match [`config/datastore-schema.json`](config/datastore-schema.json), and the approved private-variable map has exact readback. Re-read both immediately before any acceptance work and abort on row, schema, or configuration drift; no invocation has proven SDK access to the targets. Preserve every version-2 row; do not rename, overwrite, backfill, or promote it. The current sanitized reconciliation remains zero-promotion: two terminal sessions, one reconciliation quarantine, one state conflict, eight missing prefills, 13 retained prefills, and no submissions. Both nonterminal sessions are time-expired. Keep all three probe artifacts quarantined and unbound.
6. Set every private or required variable documented in [`functions/revenue_leak_test_setup_form/.env.example`](functions/revenue_leak_test_setup_form/.env.example) in Catalyst Development. `ZOHO_CATALYST_ZCQL_PARSER=V2` is a required provider binding and cannot be omitted for environment-map pressure. The four canonical table names, the fixed US CRM v8 base, and the `email-otp-v1` template version have reviewed code defaults and may be omitted to stay within Catalyst's environment-map limit; any supplied value must still equal the reviewed constant. The proof recipient allowlist separately defaults to empty only for contained `stub` mode; `send_development` requires an explicit non-empty private digest allowlist. Set `SOURCE_REVISION` to the reviewed commit. Calculate the lowercase SHA-256 of the separately reviewed target project ID and bind it privately as `EXPECTED_CATALYST_PROJECT_ID_SHA256`; the deployment candidate separately requires the same reviewed digest as `APPROVED_CATALYST_PROJECT_ID_SHA256`. Normalize the reviewed `FORM2_PUBLIC_URL`, calculate its lowercase SHA-256, and provide it only to the isolated artifact-stamping step as `APPROVED_FORM2_DESTINATION_SHA256`; a checkout remains unstamped and fails closed. Use independent values for every secret, exact endpoints and statuses, and private identifiers. Never upload a populated environment file.
7. Keep [`scripts/deploy-development.sh`](scripts/deploy-development.sh) unreachable while the native secret-binding contract is unverified. It remains a reviewed Development-only candidate: it rejects a dirty or different checkout, verifies pinned Node and Catalyst CLI versions, runs the safety scanner, proves artifact equivalence, and stamps the reviewed revision and approved Form destination only into isolated temporary exports. A separately reviewed pipeline change plus independent post-deployment readback are still required.
8. The six exact routes in [`config/routes.json`](config/routes.json)—one `GET` Access route and five `POST` routes—are present with exact Development readback. Before any future acceptance work, read them back again and compare every method, target, suffix, authentication mode, and throttle to the contract. Do not recreate or broaden them to `ANY`. Because this shared project contains other workloads, leave API Gateway disabled until every existing route has an equivalent preservation and rollback plan.
9. Record the Development function, deployment, pipeline, routes, table schemas, Connection scope readback, source revision, and smoke-test result in the private deployment log. Do not publish identifiers or screenshots containing values.

The Retell Development project already contains other workloads. Enabling API Gateway can disable Security Rules and make old URLs inaccessible until equivalent APIs exist. Inventory the current project-wide routing mode and all twelve canonical routes before any acceptance work. Do not reset or replace API Gateway for Form 2; preserve and verify every route, avoid recreation or unreviewed mutation, and stop if the platform cannot provide a non-disruptive activation with rollback.

## Zoho Forms Configuration

Use one dedicated Form 2. Disable any native Forms-to-CRM update integration for these same fields so only this controller writes CRM.

1. Add a dedicated Prefill-Webhook field backed by a Single Line value and give it the exact private alias configured in `FORM2_PREFILL_HANDLE_FIELD_ALIAS`. Mark it personal/encrypted and hidden or locked if the current Forms UI supports that combination. The live acceptance test must prove that Field Alias prefill still auto-triggers while the handle is not respondent-editable.
2. Configure the Dynamic Prefill-Webhook as `POST` to the private prefill route with JSON containing only `prefillHandle`. Add `ZCFKEY` and the configured Forms header with the prefill-specific secret. Do not place either secret in the URL. The handle contains no CRM identity or PII, authorizes only one minimum-data prefill, expires after approximately ten minutes, and is consumed only after successful prefill.
3. Map the returned flat keys to the 33 approved Form 2 client fields. Add hidden, locked `prefillId` and `configurationRevision` fields and map both server values. The 35 total mappings remain below Zoho Forms' documented 50-mapping limit. Do not add a respondent-controlled test-number field; Setup/QA owns that assignment. Configure Phone Provider or System as a dropdown whose stored values exactly match `FORM2_PHONE_SYSTEM_PROVIDERS`; the controller rejects unknown values and values longer than its 120-character CRM boundary.
4. Keep Business Email, Mobile, Current Call Handling, Originally Requested Route, and Approved Test Route read-only after prefill. Mobile is intentionally locked until reverification exists.
5. Use the Catalyst access page and email-OTP routes before redirecting to Form 2. The controller selects only the current CRM-bound Contact email, enforces proof expiry, resend and attempt ceilings, consumes the proof once, and rejects replay or tampering. Disable native Forms Email OTP after cutover so there is one proof authority. CAPTCHA may remain optional bot mitigation only. SMS is outside this workflow.
6. Add Zoho Forms' server-generated **Unique ID** field for immutable submission identity. Configure a numeric counter only, with no field-derived prefix or suffix, and keep the emitted value to 30 decimal digits or fewer. Do not use respondent-controlled hidden text as the submission ID; the controller rejects decorated identifiers.
7. Configure the submission webhook as JSON `POST` to the private submission route. Send `prefillId`, `configurationRevision`, `submissionId`, and every approved camelCase field listed in `lib/form-contract.js`. Never send the setup token or prefill handle. Keep the exact `requestedStartDate` key in the body; null or blank normalizes to null, while a nonblank value must be a valid `YYYY-MM-DD` date. Add `ZCFKEY` and the submission-specific Forms secret header.
8. Configure `servicesHandled` as a JSON array. If the current Forms merge engine emits a delimited string instead, stop and capture a private synthetic fixture; do not loosen parsing based on a guess.
9. Keep all CRM IDs and original request provenance out of the Form URL, fields, rules, and webhook body.

## Development Acceptance Gates

Activation requires current synthetic evidence for every item below:

- both version-2 stores are independently re-read and preserved without rename, update, deletion, backfill, or promotion;
- all four additive runtime tables are independently read back against the full 91-column/six-unique desired contract, including privacy, uniqueness, permissions, and client-access denial; the historical 81/5 observation is not sufficient;
- the read-only reconciliation output matches the approved zero-promotion counts and contains no row, CRM ID, token, email, or platform identifier;
- the Development pipeline job still exits unconditionally, or a separately reviewed replacement uses an independently verified native binding that never renders credentials, secrets, or release identifiers into shell command text;
- the hosted runtime injects or overwrites `x-zc-environment` and `x-zc-projectid`, the SDK reports the same Development environment and project ID, and the project ID matches the private reviewed digest;
- both Connections return exactly one approved Authorization header and the composite scope succeeds;
- the Catalyst access page proves one CRM-destination email OTP before Prefill can mark setup access Verified; wrong, expired, replayed, changed-destination, unexpected, or bypassed proofs fail closed without CRM disclosure;
- the first successful verification sets an exact 30-minute deadline and later retries do not extend it; post-deadline Prefill and submission both fail closed;
- the stable issuance-request and active-Deal unique conflicts, duplicate access-token lookup failure, prefill and submission unique conflicts, and conditional ZCQL behaviors match the pinned SDK under concurrent requests;
- the Dynamic Prefill-Webhook auto-search fires from the Field Alias link while the limited prefill handle cannot be edited, and neither the journey credential nor CRM identity reaches Zoho Forms;
- the Unique ID exists before the submission webhook, is a 1–30 digit server counter with no prefix or suffix, is immutable, and remains stable across both permitted failed-entry re-pushes;
- Forms sends the exact flat JSON types, especially the multi-select array and literal booleans;
- valid prefill returns no CRM IDs, stale prefill fails with no write, and an old browser tab cannot overwrite a newer snapshot;
- an exact duplicate submission produces one CRM outcome and a successful duplicate acknowledgment;
- changed data under a completed submission ID and a new ID after session completion both fail before a receipt claim or CRM call;
- invalid, expired, revoked, conflicting, oversized, malformed, unknown-field, wrong-header, and wrong-route requests fail closed;
- issue-route recovery converges unused `issued`, unused `verified`, restarted pending, and stale `issuing` generations in both durable session state and the bound Deal before releasing the active digest; a fresh issuance UUID can safely reissue from exact Expired state, and an old token cannot revive;
- every Journey-core CRM write carries an empty trigger list, and a failed middle subrequest rolls back all three writes without invoking a workflow or Blueprint;
- a successful Composite directly persists Submitted state, and independent readback matches every updated and preserved field, including Pipeline, Stage, and setup issue identity;
- timeout-before-commit and timeout-after-possible-commit paths enter reconciliation without blind replay, and no ordinary submission error or ownership release occurs until the exact failed receipt is independently proven;
- logs and platform traces contain no bearer token, custom header, route, endpoint, ID, form data, CRM response, or secret; and
- route disablement, Connection revocation, immutable redeploy/rollback, and reconciliation procedures work as documented.

Activation blockers: the function definition, approved private-variable map, four empty version-3 operational targets, and six exact routes now have independent Development readback, but route parity is not runtime acceptance. The bound CRM organization, Data Store and Connection runtime access, Catalyst Mail sender, exact Forms mappings and callers, full synthetic lifecycle, and rollback behavior remain unproven. The Journey-core controller preserves post-submission `Setup_Access_Status = Submitted` without requiring the inactive Form 2 workflow or full Blueprint; those automations remain deferred. Keep API Gateway disabled until the configuration blockers are cleared and every project route and target has exact preservation and rollback readback. Then enable only the Development gateway under the separate fresh-prestate, scoped-approval, and authoritative-readback gate so the bounded synthetic bypass, expiry, transition, and rollback tests can run; disable it immediately on any failed or ambiguous acceptance result. Do not add SMS, treat native UI controls as server proof, force irrelevant placeholder values, or weaken approved conditions.

The full Blueprint and inactive Form 2 workflow remain outside this Journey-core controller. Form 2 completion is not go-live approval, cannot change Deal Stage or `Test_Status`, and must not advance phone routing automatically.

## Containment And Rollback

If Development misbehaves:

1. Disable the six API Gateway routes first.
2. Revoke the write Connection if CRM mutation must stop independently.
3. Preserve session, proof, prefill, receipt, deployment, and CRM readback evidence; do not delete rows or blindly re-push uncertain submissions.
4. Reconcile every `processing`, `failed`, or `reconciliation_required` receipt against the exact CRM records and Forms entry in a private operator workflow.
5. Redeploy only the last separately reviewed immutable Development artifact. If none exists, leave the routes disabled.
6. Re-enable only after the full synthetic issue, prefill, submit, readback, and duplicate sequence passes.

Production activation requires a separate source change that removes the hard block, a new security review, isolated Production tables/routes/secrets/Connections, Development evidence, an immutable artifact, explicit approval, monitoring, containment, and independent post-deploy readback. The current dark artifact is installation evidence only.

## Owner-Only Offline Proof Allowlist Preparation

[`scripts/prepare-proof-allowlist.js`](scripts/prepare-proof-allowlist.js) prepares
the private value for `FORM2_PROOF_ALLOWED_RECIPIENT_DIGESTS` for **one already
approved Development QA recipient**. It imports the controller's canonical
`proofDestinationDigest` helper; it does not invent another HMAC or email
normalization rule. Domain case is normalized; email local-part case is preserved.

This is a local operator utility, not a Catalyst endpoint or a credential reader.
It makes no network requests, imports no Catalyst SDK, retrieves no configuration,
writes no private values, changes no clipboard, and does not generate or rotate a key.
Do not deploy it, open a held route, or treat its output as live acceptance.

On Windows, build the small local console-mode adapter once from the same reviewed
checkout **before** owner entry:

```powershell
node ./src/zoho-catalyst/revenue-leak-test-setup-form/scripts/build-windows-console-mode.js
```

The build uses Windows' existing .NET Framework C# compiler; it installs no package
and writes only the ignored `scripts/.local/windows-console-mode.exe`. Rebuild
after an adapter-source change. The provisioner fails before protected prompts if
the adapter is missing or unavailable. The executable is local operator support,
not a Catalyst artifact, and must never be committed or included in a deployment.

The adapter only gets/sets this console's input-mode flags. It never reads input
or the clipboard. Only bounded numeric mode metadata uses a child-process output
pipe; no secret, address or derived output crosses that pipe or command arguments.
It does not change registry defaults, persistent shortcut preferences, access
permissions or other applications. Native Windows handles the owner's Paste action.

Before use, verify the approved recipient and the disposition of existing sessions,
proofs, submissions and approval evidence through secret-safe metadata. Do not
replace a multi-recipient allowlist or rekey active state using this single-recipient
utility. Preserve the intentional `SOURCE_REVISION` hold and every consumed claim.

1. Use the reviewed checkout and the repository's pinned Node.js 24 runtime. Open
   your **own private terminal outside Codex**, recording, logging and screen sharing.
   From the repository root, run the following command with **no extra arguments**:

   ```powershell
   node ./src/zoho-catalyst/revenue-leak-test-setup-form/scripts/prepare-proof-allowlist.js
   ```

2. Enter the **existing newly saved** `FORM2_PROOF_HMAC_SECRET` twice, then the
   exact approved CRM-bound QA email twice. Each received character appears as
   `*`, never as the entered character. On Windows use **Ctrl+V** or **Shift+Insert**
   to paste the copied single value. Do not include a newline in the copied value;
   press Enter separately after the masks appear. Backspace corrects input;
   Ctrl+C/Ctrl+D cancels. Each prompt times out after two minutes. Do not pass
   values through command arguments, environment variables, files, pipes or chat.
   If the terminal sends Ctrl+V as a control key instead of pasted text, the
   `PASTE_SHORTCUT` hint appears once and the current input/deadline are retained.
   The utility does not read the clipboard or change persistent shortcut settings.
   A deliberately disabled host shortcut can still require the host's menu Paste.
3. Copy the resulting private JSON array into the **existing Development**
   `FORM2_PROOF_ALLOWED_RECIPIENT_DIGESTS` variable of `revenue_leak_test_setup_form`
   using the protected owner-controlled Catalyst configuration surface. Save once.
   Leave `SOURCE_REVISION`, `WORKFLOW_HMAC_SECRET` and the route-control workflow
   copy unchanged. Close the private terminal and clear the copied value after use;
   do not send output or screenshots to chat or commit them.
4. Report only that the setting was saved. The separate approved configuration
   readback and bounded live acceptance still have to pass before reopening.

To add one approved Development recipient without modifying the existing list,
use the optional `FORM2_PROOF_ADDITIONAL_RECIPIENT_DIGEST` on a reviewed artifact
that supports it. Set it to the new raw lowercase 64-character digest (no JSON
brackets, quotes, or whitespace). Keep the original JSON list non-empty and
unchanged. Both settings share the existing 16-recipient and no-duplicate rules.
Remove the optional variable (do not set it blank) to undo the addition. Verify
the resulting allowlist without displaying its contents before any send. Recompute
both configured parts if the proof HMAC key is rotated.

If adding a variable exceeds Catalyst's available space, a supporting artifact
also accepts the existing allowlist setting in compact form: the `b64:` prefix
followed by unpadded base64url of the concatenated full 32-byte digests.
Two recipients use 90 characters. Compare the decoded list against the
existing list plus the separately approved addition in private before saving.
Restore the legacy JSON value before rolling back to code without this format.

The utility refuses non-interactive or redirected input/output, extra arguments,
unsupported Node major versions, and invalid/mismatched input. Empty input fails
at its own prompt, rather than advancing through empty confirmations. Errors
contain only a fixed stage, reason code and help text, such as
`PROOF_SECRET / EMPTY_INPUT`; never an input value or dependency exception.
Exact [bracketed-paste markers](https://invisible-island.net/xterm/ctlseqs/ctlseqs.html#h2-Bracketed-Paste-Mode)
are recognized across input chunks. Multiline paste, nested/unmatched markers,
unrelated escapes, and bytes after a closing marker in the same chunk fail closed;
Enter must follow a bracketed paste in a separate input event. Ordinary unbracketed
input cannot distinguish every paced paste from typing, so the one-field-at-a-time
instruction remains required.

The Windows failure was at the host boundary, not the HMAC or credential layer:
[Node 24's raw mode](https://github.com/nodejs/node/blob/v24.19.0/deps/uv/src/win/tty.c)
turns on VT input and turns off processed input, while
[classic conhost's paste shortcuts](https://github.com/microsoft/terminal/blob/main/src/interactivity/win32/windowio.cpp)
require VT input off and processed input on. Merely accepting shortcut bytes does
not paste clipboard text. The adapter captures the exact native mode before Node
changes it, clears VT/echo/line input, enables processed input, and verifies those
flags before any protected prompt. Libuv continues reading character events.
SIGINT (processed Ctrl+C) cancels just like the existing raw Ctrl+C path. Cleanup
restores Node's state and then the exact captured native flags on every exit; a
restoration failure withholds the derived result and tells the owner to close the
window. Console-mode metadata checks and synthetic stream tests do not establish
that an owner's physical clipboard gesture has succeeded.

Output contains only fixed instructions/reasons, local asterisk masks and the
derived JSON array, never entered secret/email characters. The masks reveal input
length locally. [Node raw terminal mode](https://nodejs.org/api/tty.html) suppresses
the terminal's own input echo. A TTY is **not** proof that the terminal is private: terminal
recorders, an agent-owned terminal, clipboard history, OS memory and screen sharing
remain operator-controlled risks. JavaScript cannot guarantee memory erasure.

This tool verifies only its local inputs. It cannot prove the saved Catalyst value,
the authorized CRM recipient, equality of the two installed workflow keys, or an
email/session outcome. A wrong local key still produces a well-formed digest and
must fail closed in the unchanged runtime. On any uncertainty, preserve the hold;
do not restore an exposed key, reset a proof, send a test email or clear evidence.

The masked-input correction follows an owner-reported first-prompt paste failure.
Synthetic regressions reproduce the former raw Ctrl+V rejection, then prove prompt
retention, masked feedback and bounded paste parsing. The exact owner terminal's
original input bytes were not captured. This source-only change does not validate
saved configuration, generate/rotate a secret, install a digest or reopen Form 2.

## Local Validation

From `functions/revenue_leak_test_setup_form` with Node.js 24:

```powershell
npm ci --ignore-scripts
npm run ci
```

Then run the repository verifier from the repository root:

```powershell
pwsh -NoProfile -File ./tools/verify.ps1
```

To prepare a complete immutable Catalyst CLI project without deploying it, provide the separately reviewed normalized Form 2 destination digest only through the process environment. Create only the parent directory; the output child must not already exist:

```powershell
$approvedRevision = git rev-parse HEAD
$artifactParent = New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) ("sylvara-setup-cli-artifact-" + [guid]::NewGuid()))
$artifactRoot = Join-Path $artifactParent.FullName "revenue-leak-test-setup-form"
$env:APPROVED_FORM2_DESTINATION_SHA256 = "<reviewed-lowercase-sha256>"
try {
  node src/zoho-catalyst/revenue-leak-test-setup-form/tools/build-release-artifact.js --approved-revision $approvedRevision --output $artifactRoot
} finally {
  Remove-Item Env:APPROVED_FORM2_DESTINATION_SHA256 -ErrorAction SilentlyContinue
}
```

The build-only command never invokes Catalyst and never prints the destination digest. It exports the exact clean approved commit, runs the function CI before pruning, installs only locked production dependencies with lifecycle scripts disabled, stamps the source revision and destination digest only in the artifact, and writes `artifact-manifest.json` with canonical per-file SHA-256 values and an aggregate digest. The 2026-08-27 Development definition deployment has exact source-stamp/runtime readback and archive-pullback byte parity to the exact upload; subsequent readback established the approved private-variable map and all six exact routes. Those facts still do not prove caller binding, CRM-organization binding, Data Store or Connection access, provider behavior, or runtime acceptance. Every future deployment, configuration or route mutation, binding change, invocation, activation, or acceptance readback remains a separate approval-gated action.

Tests use synthetic records only. Passing tests prove local policy behavior, not a live Forms, CRM, Connection, Data Store, API Gateway, pipeline, or deployment contract.

The eight deploy-artifact integration cases intentionally skip on non-Linux hosts. GitHub's `repo-checks` job runs on `ubuntu-24.04` and executes this same component `npm run ci`, so those cases must run—not skip—on every pull request before deployment evidence is accepted.

## Official References

- [Zoho Forms Prefill-Webhook](https://help.zoho.com/portal/en/kb/forms/field-types/form-fields/prefill/articles/prefill-webhook)
- [Zoho Forms webhook configuration](https://help.zoho.com/portal/en/kb/forms/integrations/webhooks/articles/webhook-configuration)
- [Catalyst Advanced I/O](https://docs.catalyst.zoho.com/en/serverless/help/functions/advanced-io/)
- [Catalyst API Gateway key concepts](https://docs.catalyst.zoho.com/en/cloud-scale/help/api-gateway/key-concepts/)
- [Catalyst Connections](https://docs.catalyst.zoho.com/en/cloud-scale/help/connections/introduction/)
- [Catalyst ZCQL execution](https://docs.catalyst.zoho.com/en/sdk/nodejs/v2/cloud-scale/zcql/execute-zcql-query/)
- [Catalyst Pipelines](https://docs.catalyst.zoho.com/en/pipelines/help/catalyst-pipelines.yaml/introduction/)
- [Catalyst pipeline images](https://docs.catalyst.zoho.com/en/pipelines/help/catalyst-pipelines.yaml/build-the-pipeline/images/)
- [Catalyst deployment pipeline](https://docs.catalyst.zoho.com/en/pipelines/help/deployments/deploy-to-catalyst/)
- [Catalyst CLI deployment scope](https://docs.catalyst.zoho.com/en/cli/v1/deploy-resources/introduction/)
- [Catalyst CLI deploy options](https://docs.catalyst.zoho.com/en/cli/v1/deploy-resources/deploy-options/)
- [Catalyst CLI release notes](https://docs.catalyst.zoho.com/en/release-notes/cli/)
- [Zoho CRM V8 get records](https://www.zoho.com/crm/developer/docs/api/v8/get-records.html)
- [Zoho CRM V8 update records](https://www.zoho.com/crm/developer/docs/api/v8/update-records.html)
- [Zoho CRM V8 Composite API](https://www.zoho.com/crm/developer/docs/api/v8/composite-api.html)
