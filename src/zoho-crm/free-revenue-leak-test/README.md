# Free Revenue Leak Test CRM Controls

This directory is the sanitized, version-controlled desired state for the Free Revenue Leak Test lifecycle in Zoho CRM. CRM remains the relationship, qualification, commercial-acceptance, and summary system. Catalyst owns call events, deployment ownership, notification processing, counters, and detailed reports.

The [entry-route map](entry-routes.md) keeps both mandatory paths explicit:
CRM-assisted Form 1 bypasses scheduling; public website Form 1 uses the existing
setup-appointment flow. Both continue the original relationship into Form 2.
Source checks and retained intake acceptance do not establish iPad or booking
acceptance, and neither path authorizes a second intake or competing CRM writer.

## Prepare demo in CRM

The [Lead review button](client-scripts/prepare_demo_leads.js) checks four
business facts before a demonstration. It does not launch a call, issue
Form 1 or transfer any details to Catalyst. Keep the existing assisted
request button and converted Deal setup action unchanged. The protected
cross-application handoff requires separate verification.

1. Check live organization, Standard layout, unconverted fictional Lead,
   service choices and workflow containment. Keep contact details, offer
   and submission identity empty and consent unset. Pin only the approved
   record in the private installation by replacing `{{DEMO_LEAD_ID}}`.
   Never commit the rendered script. The published source refuses to run
   without the pin. The fixture surname is a second guard.
2. Restrict **Prepare demo** to Administrator on the Leads detail page.
   Use [ZRC](https://developer.zoho.com/crm/explore/client-libraries/zdk/zrc)
   for same-organization requests with the current user's own permissions.
   The script limits its operations. The administrator retains normal CRM
   access. No persistent external update grant is needed for this review.
3. Verify the saved script, button scope and exact target. Test Cancel,
   unchanged selections and changed details. **Save to Lead** in the
   review dialog is the confirmation. There is no second prompt. Only
   changed fields may reach the [conditional update](https://www.zoho.com/crm/developer/docs/api/v8/update-records.html).
   Preserve picklist values and legal spelling. Limit demo hours to a single
   line of up to 120 characters. Hold longer CRM schedules for review.
4. Compare the exact record, timeline and automated actions independently.
   On a lost response, conflict or unexplained difference, stop and reconcile
   before any further save. For containment restore the reviewed source
   with the unbound placeholder on this button only. Preserve the
   synthetic record and prior action evidence. Repeat on iPad
   before relying on the native action during a visit.

## Run demo from a saved Sandbox Lead

[Run demo](functions/run_demo.deluge) is an unbound selection template.
It leaves **Prepare demo**, both existing form actions and telephone
assignment unchanged. Installation and each native test need separate
approval for the exact CRM Sandbox and Catalyst Development project.

1. Configure a separate, Administrator-only [Button Function](https://help.zoho.com/portal/en/kb/crm/customize-crm-account/custom-links-and-buttons/articles/custom-buttons)
   on the Leads detail page with a string return type. Map the string
   arguments `record_id`, `user_id` and `organization_id` to the saved Lead
   ID, clicking CRM user's ID and CRM organization ID respectively. Verify
   the actual actor mapping independently of the owner, Connection and
   Catalyst identity. Preserve every digit.
2. Render privately using the approved Development origin without a
   trailing slash and a dedicated [Connection](https://www.zoho.com/crm/developer/docs/functions/security.html)
   for the selection POST. Verify the target, access, saved function,
   mappings and profile restrictions. Keep the button disabled until
   the private reviewer, independent CRM readers and
   [browser-bound selection](../../zoho-catalyst/revenue-desk-call-runtime/sales-demo/direct-operator.md#optional-run-demo-from-a-saved-lead)
   are verified. Never store a rendered copy here.
3. On an approved synthetic Lead, pair one idle Safari operator first.
   Check one click on iPad against one independently verified selection.
   Only HTTP 200 with the exact plain text `selected` permits
   [openUrl](https://www.zoho.com/deluge/help/openurl.html) to the fixed
   `/app/index.html`. Verify the same saved version and no other effects.
   Check stale, foreign, competing and signed-out cases remain blocked.
   An exact replay can confirm the same selection only. Verify the
   original claim remains the only one.
4. A new window may open outside the paired session. If navigation fails
   or the result is unclear, use the original Safari bookmark to verify
   the selection. Never repeat the POST. Disable this button and preserve
   the original claims for independent reconciliation on any mismatch.

## Verify an assisted Form 1 launch

**Live CRM trial.** Use the approved fictional Lead on the Standard
layout. Verify the live organization independently. The existing launcher
uses a Development issuer. Verify its destination and the organization
reached by the installed writer before issuing anything. Do not redirect a
sandbox Connection, relax an organization check or change a shared webhook.
Keep routing, conversion and billing off.

For a new trial, confirm the fixture has no previous intake, offer or
consent. Check active create and edit rules, including scheduled actions.
Record any expected internal tasks before submission. If a different trial
is held, retain both its CRM and Forms evidence. Never clear its intake
identifier or edit its email to make another test pass.

After a launcher change, reopen the saved source and compare it to the
reviewed revision with the existing private destination. Verify both
button profiles, layouts and script associations, then compare the Lead
and timeline to the pre-change read. This check needs no button execution.
On a mismatch, stop using the action and restore only the previously
verified script with its original binding. Never replay an uncertain issue.

**Private operator check.** Before issuing a link, check the intended email
in the correct CRM organization, including converted Leads. Verify any
exact match belongs to the selected Lead. If another Lead matches, search
coverage is uncertain or a prior submission remains unresolved, stop and
reconcile privately. Repeat the check before submission if the address
changes in Forms. Keep email addresses, search results and unrelated
records off the shared display and out of logs. The launcher does no
email lookup.

1. Before an approved test, check the exact Lead, administrator profile,
   saved script, issuer revision, CRM organization and destination. Record
   the current Journey and session state privately. The **Start Free-Test
   Request** button can initialize a Journey even if navigation fails.
2. Launch once. Match the CRM timeline to the same Lead and the session's
   Journey, record version, prefill count and consumed handle. If the page
   fails to open, reconcile these records before taking any recovery action.
   The launcher checks navigation and the selected Lead before issuance,
   on return and immediately before opening the form. A detected change
   discards the result. The launcher never retries or asks to reopen a link.
   Keep credential URLs and form values out of logs and screenshots.
3. Compare spelling and capitalization on the form with the confirmed CRM
   values. The [Zoho Forms Input Text Case setting](https://help.zoho.com/portal/en/kb/forms/field-types/field-properties/articles/field-properties)
   can change names during prefill. The submission handler includes names
   in the CRM update. Resolve any unwanted conversion before submission.
   For assisted intake, inspect the saved Name component and record
   `name_input_text_case` as `no_conversion` only when the setting explicitly
   preserves the entered text. A matching example alone cannot establish
   the setting. The release check rejects missing or conflicting evidence.
   It cannot change a saved form or intercept a submission.
4. Check the service area on page two only in an approved full test.
   Hours and services stay on the Lead. Do not invent contact information,
   grant consent or submit to finish a prefill check. Confirm the same
   behavior on the physical iPad before relying on this handoff in a visit.

### If Start Free-Test Request does not open the form

| Message | Meaning and next step |
| --- | --- |
| No link was requested | The launcher stopped before calling the issuer. Check the intended Lead, administrator access and CRM navigation. |
| A link may have been issued | The launcher called the issuer but could not validate the response for the original Lead. Treat the request as unresolved. |
| Link issued | The launcher validated the link but could not confirm that the form opened. A tab may already exist. |

After either issuance outcome, check open tabs privately. Match the
original Lead's CRM timeline to its Catalyst Journey and session before
using any existing form. Do not request another link. If the original
Lead or session cannot be verified, stop and leave the case for review.
Apply the same steps if no tab appears and CRM shows no error.

## Current Journey-Core Profile

`free-test-journey-core-v1` keeps Catalyst as the authoritative security and state controller while CRM remains the operator surface and operational record. The Deal-side `Open Free-Test Setup` function accepts only the current Deal ID, fresh-reads the exact eligible Free-Test Deal, initializes only missing approved defaults plus the deterministic setup-issue identity, suppresses CRM automation triggers, and requires exact post-write readback before issuing Form 2 access. Conflicting nonblank state fails closed without overwrite. Form 2 is mandatory and its authenticated Catalyst controller persists the canonical `Submitted` state directly with exact CRM readback.

The Journey-core approval, activation, and rollback callers fresh-read only the exact Deal-owned journey and immutable Form 2 configuration reference (`form2cfgv1:<Catalyst ROWID>:<40-character source SHA>`). `Deployment_Record_ID` must remain blank and is never included in a core command. Separate deterministic identities bind approval and activation; exact approval remains `Scheduled` and inactive, and only the expected isolated-number activation precondition failure is reported as approved/inactive. Any unexpected activation response fails closed and is never labeled Live. Rollback is a separate direct, idempotent never-active operation that requires exact `Stopped`, revoked, route-inactive readback. All three operations use one privately rendered existing Development route-control Connection; its live name and credentials remain outside Git. The deployment-bound provider/full-automation caller contracts remain preserved for future review and are not enabled by this profile.

The current profile does not depend on the create-time initializer workflows, the defective Form 2 workflow, or the full Blueprint. Both Form 2 workflow candidates remain inactive (`FORM2_WORKFLOW_DEFERRED_INACTIVE`), the three Blueprint actions remain inert and unassociated, the full Blueprint is `FULL_BLUEPRINT_DEFERRED`, and internal Form 2 review-task automation is deferred. Their contracts remain below as preserved future/full-automation reference; they are not Journey-core installation acceptance gates.

[`config/automation-contract.json`](config/automation-contract.json) preserves the sanitized count-only 2026-08-24 audit of 17 Deal fields and now references a separate field-by-field 2026-08-28 read-only preflight for the exact 25-field gap derived from the immutable 2026-08-14 snapshots. The fresh evidence proves that every gap field is currently present, visible, writable, API-create/update enabled, active-layout associated, transition-available, and compatible with the required data type and immutable picklist API values. It does not rewrite the historical snapshots or substitute a self-authored field union. The contract also records four logical workflows, the single Revenue Desk Blueprint, distinct version-specific approval and post-route-readback activation invariants, paid-acceptance gates, and the disposable `ZZZ SYNTHETIC` acceptance path. The control-field Deal initializer remains an explicit provider-safe 5+3 split: Controls owns five field updates and Limits owns three. A separate create-only function owns only `Setup_Access_Issue_Request_ID`, persists one UUID-v4-shaped non-secret idempotency identifier, suppresses recursive CRM automation, and requires exact readback before the Form 2 button may use it. The access capability itself remains HMAC-derived inside Catalyst. Approval leaves the Deal's test status `Scheduled` and its actual timing empty; activation alone may set `Live` after Catalyst validates the chained receipt. For migration safety, the CRM display value remains `7-Day Revenue Leak Test` while its actual/reference value and the mapped Zoho Forms choice remain `Free 7-Day Missed-Call`; independently read-back workflow and Blueprint criteria use the display value, and every customer-facing label uses **Free Revenue Leak Test**.

The Blueprint topology separates controller/provider evidence that must already exist from operator inputs collected during a manual transition. Form 2 proof is controller-owned: the one-time proof must be consumed and the exact controller receipt plus CRM submission evidence must read back. No standalone CRM proof Boolean exists, and that proof is neither a signature nor go-live approval; **Confirm Authorization** also reads and requires `Go_Live_Approval_Status` not to equal `Approved`. **Record Internal Approval** requires fresh one-time keyed evidence of the exact cryptographically authenticated runtime intent and independently read-back immutable approval receipt, bound to the current Deal, deployment, configuration, route fingerprint, source revision, signed prestate row version, and independently read current poststate version equal to prestate plus one. **Activate Test Route** requires the same prestate/poststate version relation plus a separate fresh one-time keyed receipt proving the exact approval-to-activation event/hash chain, authoritative provider-route readback, active route registry and provider state, one shared route/prestate observation instant, timestamp ordering, and the exact CRM start/seven-day timing. Both signed intent schemas include the exact private CRM Deal ID, enforce the CRM record-ID grammar, and require it to equal the current transition context; activation also verifies that the referenced internal-approval consumption's keyed durable scope binds that same Deal and approval event. Mutable CRM fields alone satisfy neither gate. Only domain-separated keyed digests cross those boundaries; raw private identifiers and receipt/provider values remain outside CRM and Git. HMAC intent authentication is an engineering control, not a legal or electronic signature. Route timestamps, terminal report fields, and Billing evidence are preexisting readback gates, never operator-entered substitutes. Every Closed Lost transition requires `Rollback_Completed_At` and fresh machine-readable external route-inactive evidence. That evidence uses no raw private identifier: domain-separated keyed digests bind the current Deal, deployment, configuration, and authoritative route fingerprint to the rollback and observation timestamps. Nullable deployment/configuration values are HMAC-bound as tagged arrays (`["null"]` versus `["value", value]`) so a literal string can never collide with null. Both route-registry and provider-route state must read inactive after the latest route mutation, the receipt may be at most five minutes old at transition time, and the runtime consumes each nonce once through durable compare-and-set before the transition. Terminal report fields plus fresh current `Deployment_Record_ID` and `Configuration_Version` are all required in authoritative CRM readback; the two current bindings must exactly match the completed summary, while the report contract's nullable fields may remain exactly null. Terminal identity uses authoritative JavaScript canonical-summary bytes with a semantic cross-check, so Python number rendering cannot change the operation identity. Every integer claim is a non-Boolean JavaScript-safe integer, and report/Billing deployment and configuration values use the exact authoritative producer grammars rather than a generic opaque-ID allowance. The non-creating Billing evidence carries an independent keyed receipt over the request action, zero-created-resource claim, complete durable operation, exact CRM/Billing readbacks, and observation time. Its Closed Won readback must carry the private Billing organization identifier, bind it inside the keyed receipt, and match the immutable TEST organization in the catalog context; it is also fixed to `USD`, usage unit `minute`, raw provider status `live`, mapped CRM status `Active`, and the immutable provider-to-CRM map `future` to `Scheduled` and `live` to `Active`. Caller-supplied alternate organization or status semantics fail closed without echoing private identifiers. The bounded source candidate now provides the authenticated CRM callers plus the Catalyst durable receipt/CAS operations for approval, activation, and rollback. Live Blueprint installation, provider save/readback, and ZZZ SYNTHETIC runtime acceptance remain deployment gates rather than source gaps.

The private route-activation validator keeps three separately named, pairwise-distinct keys: `evidence_secret` authenticates only the activation receipt and activation bindings, `approval_evidence_secret` authenticates only the referenced internal-approval durable scope, and `operator_verification_secret` authenticates only the signed activation intent. A wrong approval key fails the approval chain even when the activation receipt is valid. The route-inactive context applies the same CRM Deal record-ID grammar before deriving its private Deal binding.

Closed-Won reconciliation now includes the current Deal `Account_Name` lookup ID and `Results_Review_At` in the keyed exact CRM readback. The validator normalizes the lookup to its CRM record ID and the review datetime to a UTC millisecond instant for private-context comparison, but preserves the exact validated current CRM datetime string in the operation fingerprint to match the JavaScript producer. A reparented Deal, stale review timestamp, or stale operation fingerprint therefore fails closed without exposing the private ID or timestamp.

The historical active-layout gap is computed from every Blueprint criteria, preexisting, operator, and conditional field against the immutable checked-in 2026-08-14 active Deals layout snapshot only; no self-authored release-field union may fill it. The [fresh sanitized preflight](evidence/live-topology-layout-preflight-2026-08-28.json) resolves exactly those 25 API names, including `Billing_Subscription_ID`, `Subscription_Status`, and `Subscription_Start_Date`. The current metadata/layout gate is therefore satisfied, but the readback must be repeated immediately before deployment because live metadata can drift. `Subscription_Start_Date` remains the operator-requested commercial date and is now metadata/layout eligible, while overall operator-input deployment remains blocked with the Blueprint. Billing owns the external subscription start readback, which must exactly match the requested CRM value. Paid activation still requires a fresh non-creating reconciliation, a recomputed exact durable operation fingerprint, and authoritative Billing and CRM readback. The durable operation must predate the provider readback, which may be at most five minutes old when the evidence is assembled. `Subscription_Status = Active`, `Billing_Automation_Status = Paid Verified`, populated customer/subscription/sync evidence, and a read-back empty `Billing_Automation_Error` remain mandatory. The acceptance version is an exact `terms-v1` content address of the private commercial contract.

The last live Blueprint readback remains historical and inactive: all eight states existed, only 11 of 13 required transitions were present, `Record Internal Approval` and `Activate Test Route` were missing, and the legacy combined `Approve Go Live` transition remained. The bounded workflow-repair packet produced a contained partial success: the old-name Form 2 candidate and superseded Form 2 rule were both inactive, while Lead Intake, Controls, and Limits remained active with create-or-edit triggers and Lead Intake still retained one uncontracted scheduled task. Sanitized evidence is recorded in [`evidence/development-workflow-repair-partial-execution-2026-08-29.json`](evidence/development-workflow-repair-partial-execution-2026-08-29.json). The bounded source candidate now includes typed CRM callers plus a private Catalyst durable receipt/CAS controller for separate approval, activation, and rollback. Live Blueprint installation, exact source/configuration readback, and ZZZ SYNTHETIC runtime acceptance remain pending; source completeness is not deployed-state proof.

This contract is desired state, not deployment authorization. The repository topology now respects the five-associated-field-update limit reported by the 2026-08-25 Sylvara workflow-configuration readback. The post-create repair matrix is policy and synthetic test logic only: this repository adds no repair Deluge, callable CRM function, scheduler, or live write. A typed integration writer contract or exact reviewed first-party UI action contract, fresh pre-write read, one bounded group-only write, ambiguous-write containment, exact eight-field readback, and a disposable `ZZZ SYNTHETIC` canary remain mandatory before deployment. The connected workflow writer exposes no reviewed typed payload contract; governed browser fallback is therefore usable only after the exact UI target, controls, save behavior, triggers, rollback, and independent readback are verified. `Type = Initial Sale` must also be supplied before Deal creation because a create-only workflow cannot satisfy the active pre-save validation rule; the repair classifier therefore permits a present exact `Type` while the other Limits defaults are absent, but any non-default value blocks.

## CRM Button Caller Templates

[`config/caller-manifest.json`](config/caller-manifest.json) and [`functions/`](functions/) define four bounded Development callers. The legacy retirement below is an approved desired-state cleanup requiring independent provider readback; it does not change any existing source-revision hold.

- `Legacy Free-Test - Contained` is retired from the active inventory; its exact dedicated local-only Function and one separately approved unused duplicate are deletion-scoped by the retirement checklist below.
- `Start Free-Test Request` is the current Lead Client Script button, formerly labeled `Open Free-Test Setup`. The Deal `Open Free-Test Setup` label is unchanged. Both module-specific scripts invoke their existing Standalone Functions, independently validate the versioned response, and only then call Zoho's supported `$Client.openURL` API. External destinations open in a new tab/window; same-tab external navigation is not supported. No CRM identity or PII enters either URL.
- The Lead button passes a JavaScript `Map` as the second argument to `ZDK.Apps.CRM.Functions.execute`. A synthetic CRM preview found both named inputs empty with a plain object even when Zoho reported success. Verify the full string `record_id` and fixed `crm_module` value `Leads` with a separately authorized read-only diagnostic before testing issuance. Keep the Deal button on its own verification path. If issuance is uncertain, reconcile the Lead and Catalyst session before any further attempt.
- The historical initial replacement-installation gates remain in the manifest, including disabling both former `Open Free-Test Setup` controls before replacing direct Function bindings, exact Standalone metadata/source readback, and a separately allocated ZZZ SYNTHETIC ZDK canary for each module. They are not instructions to recreate or rebind the current controls during retirement. A new runtime opening or binding change still requires its own valid prerequisites and approval; consumed canaries are never reused.
- `Approve And Start Free Test` performs approval and activation as two separate backend requests and returns approved/inactive when activation fails.
- `Stop Or Roll Back Free Test` invokes the exact durable stop/unbind/CRM rollback path and displays approved manual provider instructions when automatic restoration is unavailable.

Templates contain placeholders only, never rendered URLs, Connection names, credentials, private identifiers, email addresses, or production values. Rendering occurs privately against one verified Development environment and is never committed or logged. Every caller is Administrator-restricted, performs no automatic remote retry, and emits only constant coarse outcomes. Installation still requires exact compiler/source/button/Blueprint/Connection readback and ZZZ SYNTHETIC canaries; retirement uses existing accepted replacement evidence without reusing consumed canaries.

### Legacy Lead Control Retirement

The approved desired state permanently removes `Legacy Free-Test - Contained`, its dedicated local-only Function, and one separately approved unused duplicate of that local-only body, after independent identity and dependency readback. The exact deletion ceiling is one button and two Functions, not a search-based cleanup of similarly named Functions. `Start Free-Test Request` remains the existing Administrator-only Lead Client Script action, made prominent through supported ordering or operator pinning. Prominence is independent preparation and may be completed before deletion. Record which visibility scope changes; pinning one operator's action is not proof of an organization-wide order change.

The executable retirement checklist is `config/caller-manifest.json` → `lead_legacy_retirement`. It requires accepted native replacement evidence, exact legacy button/Function binding, executable-body parity against retained private or Git history, and no other Function associations. The unused duplicate needs its own exact identity, explicit approval, matching local-only body, and complete empty association readback. A canonical source filename is never either provider API identity. Delete the exact button first; independently confirm its absence and zero remaining Function associations before deleting the exact dedicated Function. Confirm that absence, then freshly require zero associations before deleting the exact unused duplicate and independently confirming its absence. An ambiguous result requires readback, not a second delete. Independently verify all three absences and the unchanged replacement identity, Client Script, Standalone Function, layout, profile, enabled state and visible label without clicking the launcher.

The obsolete local-only source and active release inventory entry are removed; historical source and acceptance packets remain evidence. The completed two-label migration remains in Git/private history, but its reverse-rename plan must not be executed after permanent retirement. [Zoho's custom-button documentation](https://help.zoho.com/portal/en/kb/crm/customize-crm-account/custom-links-and-buttons/articles/custom-buttons), verified 2026-09-09, limits button labels to 30 characters; the remaining labels preserve that boundary.

Rollback is containment, not an assumed undelete: disable the exact failed replacement launcher under existing containment authority, preserve an active source-revision hold, and retain every session, claim, receipt and approval. Do not recreate the retired control or either local-only Function, restore exposed credentials, rebind direct URL navigation, or replay consumed QA. Reintroduction requires a separate reviewed change. Existing Client Script filenames and comments stay unchanged to preserve installed-byte parity.

Owner: Sylvara operator. Affected systems: CRM configuration and repository inventories only; public Form 1 retains its native writer and assisted Form 1 retains its server-bound Catalyst writer. No Catalyst redeployment, source-revision rebinding, new session, email, customer traffic, or Retell operation is authorized by this cleanup. Cost and existing failure monitoring are unchanged. Record the exact provider delete/readback and prominence outcomes privately; this source contract is not a claim that live deletion has passed.

The Deal setup issuer compares `Entry_Offer` from CRM record reads against the stored actual/reference value `Free 7-Day Missed-Call`, using the same value for initial eligibility and final pre-Catalyst readback. Its display label `7-Day Revenue Leak Test` remains the separately governed workflow/Blueprint criterion; this caller repair does not change those criteria, the Client Scripts, or Catalyst configuration. Verify the privately rendered Standalone Function in CRM's compiler and then run one bounded Administrator-only synthetic Deal canary before enabling its replacement control.

### Expired Form 2 Renewal

The CRM-owned issuer preserves `Expired`, `Setup_Access_Issued_At`, and `Setup_Access_Verified_At` while preparing a replacement. Resetting status to `Not Issued` with retained history contradicts Catalyst's existing new-generation guard. The renewal UUID instead uses the v2 domain-separated digest of the exact Deal and validated prior issued-timestamp text; the prior mutable UUID is not a digest input. Once that candidate is stored, a retry derives the same candidate and makes no repeat identity write. A missing or invalid digest cannot fall back to the old UUID.

Both historical timestamps are projected and fenced in prewrite and final readback. Expired state requires an issued timestamp; a verified timestamp is optional. Nonempty values must have a bounded ISO shape and valid Gregorian date, time, and offset. Validation uses string components and documented Deluge [arithmetic operators](https://www.zoho.com/deluge/help/operators/arithmetic-operators.html), not locale-dependent parsing. Exact provider timestamp spelling is preserved, not normalized across equivalent offsets. Representation or history drift between reads fails closed; a later changed representation requires reconciliation, not an inferred renewal approval.

For a separately approved synthetic smoke test, first reconcile the elapsed active generation through the existing Issue expiry path and verify its retained tombstone plus CRM `Expired` history. That operation can reject the old identity without issuing a replacement. Then use the actual Deal launcher under one fresh replacement-session allocation. Verify one new session, unchanged old evidence, exact CRM issuance readback, and only the approved email budget. Do not delete rows, clear history, reset counters, or replay a consumed approval. An ambiguous write or response requires readback before any retry. Containment disables the replacement launcher and preserves all generations; it must not re-enable the known defective renewal path. This caller-only repair does not change Catalyst guards, runtime artifacts, source holds, deferred workflows, or Retell authority.

## Offline Route B Booking Lineage

The [booking lineage consistency contract](booking-lineage-contract.md) provides
a dependency-free validator and synthetic regressions for the original
intake-to-booking-to-Event join. It grants no live or setup authority, performs no
storage or provider operations, and leaves the existing native-writer
qualification and public-intake holds unchanged.

## Private Development Workflow Repair Guard

[`validators/workflow_repair_packet.py`](validators/workflow_repair_packet.py) validates the version-3 single-use private packet for the bounded Development workflow repair without calling CRM or performing a mutation. It binds the committed source revision; the private organization, rule, condition, field, action, task-owner, and task-description identifiers or digests; fresh evidence windows no longer than 15 minutes; the exact Sylvara CRM Audit and CRM Changes V2 tools; 11 ordered main operations; five main mutation calls; an independent by-ID rule readback after every write; independent field-update-definition reads; a complete unfiltered Deals workflow-task inventory; and three failure-containment operations with at most one conditional deactivation. The reviewed desired criterion trees apply to Lead Intake, Controls, Limits, and the Form 2 candidate. The Form 2 criterion uses only controller-owned persisted submission, representative-authority, scope-acceptance, version, and approval-status fields; it deliberately excludes a standalone CRM proof Boolean and `Authorization_Signed_At`. The distinct `crm-workflow-trigger-repair-v3` claim namespace and v3 digest domains prevent either consumed predecessor contract from being reused as this repair authority.

Both JSON inputs must resolve outside every attached Git worktree. Form 2 must independently read back disabled with its submission webhook disabled and zero submissions; the latest sanitized navigation-only observation is [`../../zoho-forms/free-revenue-leak-test/evidence/form2-containment-readback-2026-08-29.json`](../../zoho-forms/free-revenue-leak-test/evidence/form2-containment-readback-2026-08-29.json), but every mutation packet still requires a fresh bounded private prestate. The candidate and superseded rules must both begin inactive. Immediately before the candidate edit, the packet independently reads all three field-update definitions by private action ID and enumerates the complete unfiltered Deals workflow-task inventory; exactly one task must match the retained private task ID and its normalized subject, due offset, priority, status, internal owner, notification, association, and description digest. The inactive post-edit gate, activation pre-mutation gate, and final post-activation acceptance each repeat independent reads of the retained Submitted update and exact QA task; workflow-rule action references or names alone never satisfy these gates. The packet then edits the candidate while inactive with the exact provider-shaped criterion, preserves the independently verified Submitted field update and internal task by omission, deletes only the authorization-Signed and Test-Status-Setup-Pending field updates, reads the cleaned candidate and unchanged superseded rule back exactly, and activates the candidate in a separate status-only write. Failure containment classifies six exact bounded states and deactivates the candidate only when the activation write may have succeeded; its terminal gate accepts only five states with both Form 2 rules inactive. It never modifies or reactivates the superseded rule and never mutates scheduled actions.

The known Lead Intake scheduled follow-up remains outside the v3 connector authority because the installed workflow writer exposes an untyped workflow body and does not prove the exact scheduled-group deletion shape or preservation behavior. The automation contract therefore defines a separate post-v3, governed-signed-in-browser removal boundary. It requires fresh private binding of the rule, condition, scheduled group, both task definitions and owners, complete semantics, one-business-day timing, zero pending executions, the exact remove control, one save, and authoritative postreadback showing the immediate review task unchanged and zero scheduled actions. It never deletes a global task definition, permits no automatic retry, and is deliberately absent from the local claim executor's supported namespaces.

The validator rejects any Production, record/customer, Billing, Analytics, Catalyst, Retell, call-routing, Form 2 enablement/submission, or customer-communication action. The validation-only CLI declares but does not enforce single use. The shared local execution boundary revalidates both private files, keeps the validator-returned authority/digest pair internal, and durably claims that exact pair before returning only a coarse receipt. The approved CRM Changes V2 connector supplies the provider writer; no new repository-side live writer is required. That executor must claim the exact v3 authority immediately before its first write, stop on every nonzero status or failed authoritative readback, run the bounded containment sequence after an ambiguous partial failure, and never retry without a fresh packet and approval.

After committing the reviewed validator source, run it only against private files outside Git:

```powershell
python src/zoho-crm/free-revenue-leak-test/tools/validate_private_workflow_repair_packet.py C:\private\workflow-packet.json C:\private\workflow-approval.json
```

The success output is sanitized and reports `mutationPerformed: false`. A valid result authorizes no action by itself; the exact packet digest still requires its separately recorded single-use approval.

The approved provider executor's immediate pre-write command is:

```powershell
$env:SYLVARA_APPROVAL_LEDGER_DIRECTORY = 'C:\private\approval-ledger'
python tools/safety/claim_approval_consumption.py crm-workflow-trigger-repair-v3 C:\private\workflow-packet.json C:\private\workflow-approval.json
```

The ledger binding is trusted private executor configuration, not an operation argument, and must remain fixed and access-controlled for the host/account. That command emits only `claimed`, `already-consumed`, or `error`; it accepts no caller-supplied ledger path, authority ID, or digest. Do not run it as a validation substitute because a successful claim permanently consumes the approval even if no provider write follows.

Terminal reports use an automatic, durable handoff without another function or worker mode. The existing `revenue_desk_call_worker` `retry_scan` reads a revision-specific `sync_report_summary` row from `CRMBillingOperations`, sends only its Deal ID and exact operation key to the existing `crm_billing_orchestrator` route using Catalyst `ZCFKEY` plus a distinct report-only credential, and waits for exact CRM and operation-row readback. A scan dispatches at most five report operations. A crashed `report_claim_*` pre-write owner can be safely version-fenced and replaced; after exact `report_write_started_*` readback, ambiguous or conflicting state never repeats the CRM write and converges only through exact Deal readback. Report completion and containment are compare-and-set transitions over the observed status, outcome, and version, so neither stale path can overwrite the other. After observing the operation cursor, every completion transition and completed replay revalidates the authoritative Deal account, deployment/configuration binding, and exact patch. Mismatch or unavailable readback CAS-keeps or demotes reconciliation, and a stale containment loser gets one fresh read plus at most one repair CAS when completion won but the conflict remains.

The summary write maps the authoritative report counts to `Test_Calls_Reaching_Route`, `Test_Qualified_Opportunities`, and `Test_Existing_Customer_Calls`. It does not infer `Test_New_Service_Inquiries`, because the current report has no separate metric with that exact semantic. The orchestrator never writes `Stage` or `Results_Review_At`. After exact summary readback, a human operator owns the valid **Complete Free Test** Blueprint transition only after a fresh current Deal readback reconfirms that `Deployment_Record_ID` and `Configuration_Version` still exactly match the completed summary; the operator later records Results Review, and a normal Deal update is not treated as a Blueprint transition.

The CRM organization is production-type, so acceptance work is restricted to clearly labeled synthetic records. The contract does not authorize Production traffic, real customer/prospect mutation, Zoho Sign, SMS, phone routing, Billing before paid acceptance, or automatic Closed Won.

Live configuration is authoritative only after independent readback. The immutable 2026-08-14 snapshot remains historical evidence and must not be edited to imply a later deployment.

## Local Verification

Run the package-owned contract and Client Script VM tests from the repository root with the required Node.js 24.19.0 runtime on `PATH`:

```powershell
node --version
python -m unittest discover -s src/zoho-crm/free-revenue-leak-test/tests -p 'test_*.py' -v
```

Passing tests prove only the checked-in JSON, sanitized Deluge templates, Client Script behavior against the mocked ZDK boundary, and pure packet-validator behavior. Zoho CRM save/syntax validation, private rendering, Connection behavior, live Client Script and Function metadata/readback, separate Lead and Deal ZDK execution canaries, route execution, and synthetic acceptance remain separate Development gates.
