# Private Form 2 evidence and Voice staging

**Offline only. Leave the original Deal untouched.** The existing [controller](../functions/revenue_leak_test_setup_form/lib/handler.js) rejects a nonempty setup submission ID. The [Voice staging reader](../../revenue-desk-call-runtime/functions/revenue_desk_route_control/lib/journey-core-service.js) requires matching successful V3 evidence. Writing a marker today would block the original path without satisfying Voice. Resolve the single authoritative evidence contract first. Never add an OR condition for CRM status, the marker or a second receipt type.

The [single-use Development reviewer](single-use-review.md) has a separate versioned contract for a pinned Deal, canonical V3 evidence and a later revocable read. It cannot be selected by this fixture or used as its fallback.

## Isolated offline fixture

Use only [createIsolatedReviewer](private-reviewer.js) and [readPrivateStaging](private-voice-evidence.js) together. The marker experiment below is excluded. No listener, job, installed controller, canonical V3 table, Voice route or live binding selects this composition. A missing or ambiguous private result stops the Journey. The installed stack still requires its existing V3 records.

1. Pin the original organization, Deal, Account, Contact, intake Journey, Issue, form identity, version, field map, revision, preimage and closed-window policy. Preserve the original intake and conversion evidence separately. A private workflow consumes the single verified proof and prefill handle. The independent quarantine must have exactly one held entry captured **before** the 300-second limit. No CRM mutation occurs on this ingress.
2. Verify that the original receiver, Issue, Prefill and Submit are denied and drained. Only then compare the owner entry and creation evidence. Require the respondent's signature reference at submission. Closure precedes verification of that signature. Recompare against the authenticated reviewer decision, immediately before dispatch and again before signing the backend evidence. A reference digest proves the observed attachment reference only. It supplies neither signer identity nor image-content integrity.
3. Use the private session lock, unique submission claim, prefill consumption and submitted/succeeded transitions from the existing stores. The configuration reference uses this actual submission row and pinned revision. Require an unambiguous namespace and no canonical collision. Never derive it from the quarantine ID. The isolated writer must prove that the submitted Contact and Account already match, including the existing phone policy. Any required related-record change ends this variant.
4. Reserve the four immutable keys and read back the claim. Make one conditional Deal update containing the **complete** setup projection, including the submission ID and configuration reference together. No earlier marker write. Require the original CRM version, continuous exclusive access, disabled triggers and Cadences, exact acknowledgment, a later CRM second within the decision interval, and full independent record reads. The issued and verified times come from the session. The authority and scope times come from the held submission. None is a signature timestamp.
5. After verified CRM success and the final isolated store readbacks, append one Ed25519-authenticated projection conditional on the claim. The signature covers the exact decision and native review digest, claim, CRM context, restricted bundle, authority epoch, writer, key and lifetime. Retain the private event and authenticated decision under restricted access. No raw form, image, bearer or delivery result belongs in that event.
6. The private consumer reads the current authority, separate decision, journal and CRM. It verifies the pinned public key and the existing workflow binding material. It gives only the authenticated projection to the unchanged Voice `readStagingSource` from `22bed6e`. Voice checks the succeeded receipt, submitted session and prefill, consumed proof, source, namespaced Unique ID, Journey digest, configuration reference, Deal and empty control history. The consumer rechecks authority, history and CRM before returning the staging fingerprint. Repeated reads confer no new rights. No approval, call or deployment operation is exposed.

This verifies the initial staging source only. The [manual Confirm Authorization transition](../../../zoho-crm/free-revenue-leak-test/config/automation-contract.json) remains separate. The producer must also finish within the submission lease, 30 seconds from the claim in this fixture. The proof expires at the earliest of session, handle and reviewer expiry, capped at 60 seconds after closure. Do not extend it or reuse this one-shot reader for subsequent deployment or reporting. Hosted acceptance requires an approved durable lifecycle for later reads, revocation and legitimate CRM state transitions.

## Installation decision

**Stop before installation.** No eligible named execution principal has been established. Qualify one existing, named, non-HTTP Development backend in an isolated project before considering this design. Record the effective principal and immutable project, environment and code identity privately. A project name, system role or connected OAuth account alone is insufficient. The permission dependency moves to that backend. The following are requirements, not observed grants.

| Boundary | Minimum evidence |
| --- | --- |
| Ingress and owner reader | Ingress can only quarantine. Independent owner form details and exact-prefill record search, plus complete creation history for the exact mandatory Signature. No file download or new scope assumed. |
| Human reviewer | Decision only, bound to this single authenticated review digest and scope. No store writes, CRM update capability or access to the signing key. |
| Private backend | Isolated session, prefill and submission read, insert and conditional update. Proof metadata read and guarded consumption through the verification service. Quarantine read only. Atomic first reservation across all four keys, conditional evidence append and exact history read. No delete, replacement, lock expiry or canonical access. Protected claim key and signing operation restricted to this workflow. |
| CRM | Independent `ZohoCRM.org.READ` on both connections. Reader needs `ZohoCRM.modules.contacts.READ`, `ZohoCRM.modules.accounts.READ` and `ZohoCRM.modules.deals.READ` for the three bound records. Writer needs `ZohoCRM.modules.deals.UPDATE` restricted to this Deal and the 23 fields below. No composite, related-record update, Blueprint or approval privilege. Verify effective restrictions, metadata and automation isolation independently. |
| Voice consumer | Read the exact claim and signed event, authenticated decision, live authority, CRM context and configuration-scoped control history. Pin the verification key independently. No general Data Store access, private signing key, write capability or secondary source. |

The exact write set is the existing [Form 2 Deal allowlist](../functions/revenue_leak_test_setup_form/lib/crm-client.js). The test checks the following fields independently.

~~~text
Target_Start_Date, No_Answer_Delay, Forwarding_Administrator_Name, Forwarding_Administrator_Mobile,
Approved_Fallback_Destination, Approved_Fallback_Number, Rollback_Contact_Name, Rollback_Contact_Mobile,
Urgent_Call_Handling, Existing_Customer_Call_Handling, Alert_Recipient_Name, Alert_Recipient_Email,
Authorized_Representative_Confirmed, Test_Scope_Accepted, Authority_Confirmed_At, Test_Scope_Accepted_At,
Setup_Form_Submission_ID, Setup_Form_Version, Setup_Form_Submitted_At, Setup_Access_Status,
Setup_Access_Issued_At, Setup_Access_Verified_At, Configuration_Version
~~~

### Excluding ineligible CRM writers

Direct [CRM Function operations](https://www.zoho.com/crm/developer/docs/functions/security.html) run with administrative access regardless of the caller's profile. An explicit connection uses its authorizer's permissions. [Sharing](https://help.zoho.com/portal/en/kb/crm/security-control/manage-data-sharing/articles/share-records) and [lock exceptions](https://help.zoho.com/portal/en/kb/crm/troubleshooting/articles/troubleshooting-customization-in-zoho-crm) cannot supply a missing profile write. Do not omit a setup field or substitute a privileged connection.

Use the offline [permission check](crm-writer-permissions.js) to reject a proposed writer before any record access. For an explicit connection, pin its authorizer's profile, administrative status and Deals Edit and Edit All flags independently. Match the same profile ID across the complete [Deals field metadata](https://www.zoho.com/crm/developer/docs/api/v8/field-meta.html). Include fields outside the projection. Even an exact match returns `authorized: false`. It cannot establish metadata completeness, effective access to just one Deal, isolation from other writers, or the connection's continuing identity.

### Request budget for the isolated producer

The [measured success path](evidence-first.test.js) starts at closed review after capture. One independent CRM context uses a Contact GET, an Account GET and two Deal GETs with matching Modified_Time. The [CRM client](../functions/revenue_leak_test_setup_form/lib/crm-client.js) splits 54 required Deal fields across two requests because [Get Records](https://www.zoho.com/crm/developer/docs/api/v8/get-records.html) limits the fields parameter to 50. Keep both projections. [Composite](https://www.zoho.com/crm/developer/docs/api/v8/composite-api.html) would require composite permission and module READ on the same connection. Neither the documented reader nor the proposed restricted writer carries that combination.

| Phase | CRM GETs | CRM PUTs | Native reader operations |
| --- | ---: | ---: | ---: |
| Inspection including reader organization | 9 | 0 | 3 |
| Repeat comparison including authenticated decision before claim | 8 | 0 | 3 |
| Lease through dispatch, including writer organization and reads both sides of reservation | 9 | 1 | 3 |
| Lease after dispatch, including split independent Deal readback and three full contexts | 14 | 0 | 3 |
| Producer total | 40 | 1 | 12 |

At `6503c0e` the lease included one more complete context. The isolated reviewer now checks the final pre-claim context after reading the decision and still compares fresh records before and after reservation. Any same-second drift in a compared field stops the attempt. Do not cache the schema, exact-prefill search or creation audit across boundaries. Each triplet needs all three. The four creation lookups are contract operations with no qualified hosted reader yet.

The 30-second lease includes **23 GETs, one PUT and six native operations**. Each CRM request also resolves its connection authorization. The test counts 101 additional private operations during the lease. These comprise 44 store reads, four store writes, 11 proof reads, nine quarantine reads, nine closure checks, nine decision reads, seven isolation checks, five journal reads, one reservation, one append and one evidence signature. These are logical calls. Their provider request counts and credit charges remain unknown.

The PUT timer in [requestJson](../functions/revenue_leak_test_setup_form/lib/http.js) starts before the guarded transport runs. The two final contexts, reservation, fresh native triplet, intervening checks and actual PUT must fit that **nested five-second fixture timeout**. The independent readback then runs under the remaining lease. Never retry the dispatch or extend a deadline. The 60-second post-close review cap still applies.

The [CRM Function limit](https://www.zoho.com/crm/developer/docs/functions/limits-quotas.html) of ten seconds for a REST API or button function cannot extend the caller's shorter timeout. The synthetic clock tests spend five seconds across two checks inside the PUT and verify that no write follows. With 4,999 ms inside the PUT, a simulated update and independent comparisons can reach the disabled signer at 29,999 ms. A final journal read that takes the clock to 30,000 ms must prevent entry. The reviewer checks the original lease again before each private journal or signer operation. A hosted store would still need to enforce the deadline atomically on append. An in-flight operation can outlive a local timeout.

One consumer comparison adds two complete CRM contexts, one independent Voice Deal read, one bounded control query and two reads each of authority, decision and journal. Require current measured headroom for setup, provider credits, storage, verification, signing, compute, other usage and bounded reconciliation, with zero incremental cost including minimums and tax. The temporary SQLite test verifies uniqueness and persistence across database closes only. It establishes no hosted identity, isolation, durability, price or latency.

**Containment.** Before installation require a private preimage of permissions, bindings, all affected fields and the sole consumer selection. Before dispatch, disarm the private composition and verify the original closed state. After possible dispatch, revoke consumption and freeze further writes. Reconcile the exact CRM trio, native entry, private rows, claim, signed event and control history. A missing final event holds even with a successful private row. A lost final acknowledgment permits independent verification only. No automatic reversal, deletion, replay, switch to canonical reads or clearing the submission ID. Any repair needs a separately reviewed conditional plan. If no eligible host can enforce these controls, retain the closed installed path.

## Earlier marker-only experiment at 108900a

- Reuse the original Issue, one consumed proof, immutable Journey binding and pre-close quarantine capture from [evidence-first.js](evidence-first.js). No new access window. Only private isolated staging is eligible. Reject canonical store names and probes. The host must independently verify physical isolation because table names cannot establish it.
- The owner reader must find exactly one entry by prefill, preserve native record ID and leading zeros in Unique ID, match the full 36-field fingerprint, and verify the mandatory Signature reference on the sole creation event. Repeat the comparison after the reviewer decision. The [Records API](https://www.zoho.com/forms/help/restapi/v1/records/) alone does not establish original signature presence. A current image, checkbox, email proof or timestamp is insufficient. No signature bytes are retrieved. If immutable signature content is required, obtain a provider-attested creation digest or separately qualify content access and integrity before release.
- The reviewer can decide only. A distinct private backend must authenticate the decision and writer, recheck the original CRM preimage, prove no competing writer or delivery path, and keep the old ingress and V3 commit disabled. A V3 decision cannot be used here. The in-process capture cannot be exported or resumed.
- Reserve the Deal, Journey, native entry and form-scoped Unique ID atomically in one protected append-only journal. Require stable uniqueness across restarts, current authoritative reads, no expiry, no overwrite, no deletion and no direct user access. Independently read the exact dispatch claim before sending. The only other permitted append is a single verified event conditional on the exact claim. Retain the independent decision, writer evidence and verification key version privately. The test journal is a fake.
- At most one [conditional Deal PUT](https://www.zoho.com/crm/developer/docs/api/v8/update-records.html) may set only the empty Setup_Form_Submission_ID to the version-prefixed Unique ID. Require the original Modified_Time, an empty trigger array and explicit Cadence suppression. Never modify Contact, Account, status, signature time, Blueprint, configuration pointer or go-live fields. Require an exact acknowledgment, an independent read-connection GET, strictly newer CRM second and complete postimage comparison. Verify the authenticated journal again against a fresh CRM projection.
- A 412, timeout, lost response, expired authority, duplicate, drift or partial read leaves the attempt spent. If a dispatch may have occurred, reconcile via exact record reads and journal history only. No retry, marker clearing, claim release or compensating edit. An intact receipt still returns authorized and voiceReady as false.

### Marker-only prerequisites

1. Establish the one evidence authority and how the original Journey can complete without a conflicting V3 writer. Keep the reviewer out of both Data Store and CRM write roles.
2. Verify current module, layout, case-insensitive uniqueness, text length 100 and field-level permissions against the [historical dictionary](../../../zoho-crm/reference/snapshots/2026-08-14/crm-field-dictionary.csv). Require Deals UPDATE restricted to that field and Deal, independent Deals, Accounts and Contacts READ, and own-organization READ on both connections. The broader composite writer is unsuitable.
3. Prove uninterrupted exclusive write access through reconciliation. Verify workflow, pending actions, Cadence, review processing and outbound record subscriptions independently. [Record locks](https://help.zoho.com/portal/en/kb/crm/customize-crm-account/record-level-customization/articles/record-locking-configuration-and-usage) can leave automation active. If-Unmodified-Since alone cannot establish same-second exclusion.
4. Qualify the authenticated host, isolated preparation, native creation evidence, non-retrying transport and durable journal. The successful synthetic review and record path uses 36 CRM GETs, one PUT and six native reader operations. Budget actual provider credits, storage, control reads, reconciliation, latency and shared billing separately. No hosted cost or usable review interval is established.

Run the focused synthetic checks in this directory with Node 24.

~~~powershell
node --test --test-name-pattern="writer permissions|isolated staging|Deal receipt|private reviewer" evidence-first.test.js
~~~
