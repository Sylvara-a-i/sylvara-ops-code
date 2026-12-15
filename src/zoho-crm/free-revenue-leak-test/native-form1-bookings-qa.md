# Isolated Form 1 to Bookings native QA preparation

Reviewed: **2026-12-10 UTC**. Status: **Native run held pending demonstrated isolation and zero additional cost; no run completed.**

This continues the existing Form 1 milestone and draft PR #236. It does not create a new Goal, reopen the public form, or qualify the release. Keep the [booking-lineage contract](booking-lineage-contract.md), [entry-route holds](entry-routes.md), and [current delivery checkpoint](../../../docs/runbooks/revenue-desk-current-state.md#december-10-2026-utc-form-1-to-bookings-readback) intact.

## Existing entitlement and zero-additional-cost route

The owner has ruled out another Forms subscription. The coordinating owner read back **Zoho One Subscription plan** in the existing Forms tenant and Website redirection without an upgrade prompt, then reverted the unsaved selection. This continuation independently confirmed the Zoho One label. This is evidence of redirect availability in the existing tenant, **not entitlement in a second organization**. The earlier paid Forms prerequisite and proposed trial route are superseded. Do not buy, start trials, add seats, contact support or modify live connections.

The cheapest candidate is a new, test-owned Form 1 copy **inside the existing entitled Forms tenant**, using only an independently isolated CRM destination and Bookings organization. A separate Forms subscription is not required as a design assumption. Reusing a tenant does not prove isolation: qualify the copy's access, integrations, automation, notifications, data retention and quotas independently before creation or submission. Do not rebind the original form or its live integration.

| Leg | Evidence | Remaining gate |
| --- | --- | --- |
| Forms entitlement | Existing tenant shows Zoho One; owner verified Website redirect availability without saving. | Read back effective copy entitlement and remaining quota without upgrade, seat, trial or spend. |
| Private access | This continuation opened Specific Users read-only: the current account shows an upgrade prompt. Public Form 1 remains Disabled. | Do not infer private sharing from the plan label. The existing owner's Access Form link rendered the form while public sharing remained Disabled, with no upgrade or invitation. No fields were filled. Qualify this path on the exact QA copy and verify its post-submit handoff; do not assume Specific Users sharing is necessary. |
| Forms to isolated CRM | Official Forms documentation supports selecting an existing CRM Sandbox as an organization. Saved production mapping still displays only the live organization without an alternate selector. | An exact eligible isolated destination must be available to the new form without changing the original binding. Retained inventory found no existing Sandbox. |
| Bookings to isolated CRM | Bookings 2.0 documents choosing a CRM organization during authorization and creating native Meetings. | No existing independent Bookings organization was qualified. Sandbox targeting is not established by the published support list; its omission is not proof of incompatibility. Do not test by reconnecting the live organization. |
| Exact native identity | Appointment Summary exposes Booking ID; Calendar Invites has distinct Appointment Id and Booking Id variables. | B must be independently read on the same native Meeting M joined to original Lead L and intake/Journey I. Template availability alone does not prove propagation. |

Sources: [Forms Sandbox integration](https://help.zoho.com/portal/en/kb/crm/data-administration/sandbox/articles/forms-integration-support-in-sandbox-11-5-2026), [Bookings CRM integration](https://help.zoho.com/portal/en/kb/bookings-2-0/integrations/crm-sales/articles/integrate-zoho-bookings-with-zoho-crm), and [private sharing and owner permissions](https://help.zoho.com/portal/en/kb/forms/sharing-forms/articles/sharing-a-form-within-your-organization).

Zoho documents duplication of fields **and settings**. It does not establish that duplication strips live integrations or disables ingress. Do not clone a connected form as an isolation experiment. Read back copy behavior and establish safe creation/containment first; alternatively prepare a clean schema-only recreation from the retained map after its destination/access gates pass. Neither action was performed. [Duplicating a form](https://help.zoho.com/portal/en/kb/forms/manage-forms-folders/manage-forms/articles/duplicating-a-form)

The field-capability requirements remain: the 30 mappings use 22 custom Lead fields (12 even in the required/audit subset), which excludes CRM Free and Standard's 10-field capacity; Bookings service custom-field mapping requires Premium capability. Verify those capabilities on an **already entitled isolated target**, not through a new trial or purchase. The existing tenant's entitlement cannot be transferred by assumption. [CRM edition limits](https://www.zoho.com/crm/complete-feature-list.html)

The existing owner's Access Form link was opened read-only and rendered the original form with public sharing still Disabled. This establishes owner access without purchasing private sharing; no fields were filled, page advanced or submission made. The exact QA copy's access and complete redirect flow still need readback. No sharing permission, invitation or notification was changed.

## Exact intake field map

Reuse the [saved Forms manifest](../../zoho-forms/free-revenue-leak-test/forms-manifest.json), its [mapping receipt](../../zoho-forms/free-revenue-leak-test/evidence/form1-crm-mapping-readback-2026-08-28.json), and the [CRM field dictionary](../reference/snapshots/2026-08-14/crm-field-dictionary.csv). They supply source requirements and dated metadata, not installed QA fields. The existing mapping was rechecked without saving. Optional values do not permit removal of their retained destinations.

The table gives **CRM destination types/capacities**, not new Forms limits. Preserve the narrower form-side limits and validation in the manifest: for example Source Page is 200 characters, and Phone System Provider is a choice input mapped to CRM text. Read back actual QA API names, types, layouts, uniqueness and permissions before binding integrations.

| Form input or generated value | CRM Lead API name in retained source | CRM type / capacity | Input policy | Custom |
| --- | --- | --- | --- | --- |
| Name — First Name | First_Name | text / 40 | Required | No |
| Name — Last Name | Last_Name | text / 80 | Required | No |
| Company | Company | text / 200 | Required | No |
| Title | Decision_Maker_Role | picklist / 120 | Required | Yes |
| Exact Job Title | Designation | text / 100 | Optional | No |
| Email | Email | email / 100 | Required | No |
| Mobile Phone | Mobile | phone / 30 | Required | No |
| Company Phone | Main_Business_Phone | phone / 30 | Required | Yes |
| Current Call Handling | Current_Call_Handling | picklist / 120 | Required | Yes |
| Preferred Test Route | Requested_Test_Route | picklist / 120 | Required | Yes |
| Phone System Provider | Phone_System_Provider | text / 150 | Optional | Yes |
| Primary Service Area | Primary_Service_Area | textarea / 2000 | Optional | Yes |
| Approximate Field Team Size | Field_Team_Size_Band | picklist / 120 | Optional | Yes |
| Additional Notes | Free_Test_Request_Notes | textarea / 2000 | Optional retained extra | Yes |
| Lead Source | Lead_Source | picklist / 120 | Trusted native-writer attribution | No |
| Source Page | Source_Page | text / 255 | Trusted native-writer attribution | Yes |
| utm_source | UTM_Source | text / 255 | Optional attribution | Yes |
| utm_medium | UTM_Medium | text / 255 | Optional attribution | Yes |
| utm_campaign | UTM_Campaign | text / 255 | Optional attribution | Yes |
| utm_term | UTM_Term | text / 255 | Optional attribution | Yes |
| utm_content | UTM_Content | text / 255 | Optional attribution | Yes |
| Free Test Contact Consent | Free_Test_Contact_Consent | boolean | Required affirmative; default false; no prefill | Yes |
| Entry Offer | Entry_Offer | picklist / 120 | Trusted audit value | Yes |
| Submission Channel | Submission_Channel | picklist / 120 | Trusted audit value | Yes |
| Intake Submission ID / native RandomId | Intake_Submission_ID | text / 100 | Nonempty, immutable, provider generated | Yes |
| Free Test Contact Consent Version | Free_Test_Contact_Consent_Version | text / 100 | Trusted audit value | Yes |
| Free Test Contact Consent At | Free_Test_Contact_Consent_At | datetime | Trusted audit value | Yes |
| Free Test Request Submitted At | Free_Test_Request_Submitted_At | datetime | Trusted audit value | Yes |
| Intake Form Version | Intake_Form_Version | text / 100 | Trusted audit value | Yes |
| Lead Status | Lead_Status | picklist / 120 | Trusted audit value | No |

The 12-custom-field lower bound comprises the four required business/role fields, consent, and seven custom audit/identity fields. The complete retained map requires 22; do not remove audit fields to fit a cheaper edition. Preserve Email and Intake_Submission_ID case-insensitive uniqueness from the source metadata. Keep Entry_Offer = Free 7-Day Missed-Call, Lead_Status = Free Test Requested, Intake_Form_Version = revenue-leak-test-request-v1 and Free_Test_Contact_Consent_Version = form1-contact-consent-v1 from the manifest. Read back actual native Submission_Channel and trusted Lead_Source rather than inferring them from a picklist. Consent has its own timestamp no later than submission; do not manufacture it from submission time. Preserve picklist display/stored values from the [picklist snapshot](../reference/snapshots/2026-08-14/crm-picklist-options.csv); do not invent values or use labels as API names.

The manifest records missing UTM builder inputs despite retained CRM mappings, plus unresolved respondent-editability and retention behavior. Resolve these explicitly in the QA configuration/readback; cloning or a count of 30 mappings does not prove runtime parity. Preserve the provider-generated Random ID mechanism (observed length 10 with repetition restriction), not a substituted Unique ID or hand-entered constant. If the native generated field cannot populate the paid redirect, stop before booking; do not replace it to manufacture continuity.

The isolated CRM layout proposal keeps only the system-mandatory Last_Name requirement, while Forms retains its complete input requirements and trusted audit policy. Bookings documents a maximum of three mandatory customer-module fields. This is a deliberate **QA validation difference**, not production layout parity or a live relaxation. Verify every effective layout rule before enabling the test. No live schema is changed. [CRM system-mandatory fields](https://help.zoho.com/portal/en/community/topic/kaizen-40-system-defined-fields-and-their-default-values-in-leads-api)

## Identity and native relationship map

| Symbol | Authoritative identity | Required relationship |
| --- | --- | --- |
| F | Exact provider Forms entry ID | The single source submission containing I |
| I | Native RandomId mapped into Lead.Intake_Submission_ID | Original immutable intake key; source journeyId derives from I |
| L | Original CRM Lead record ID | Created once by Forms, independently resolved from F and I before booking |
| B | Bookings Booking ID from Appointment Summary | Exact confirmed booking for the qualified QA service and original submission |
| A | Bookings Appointment Id variable, where exposed | Retain separately; do not assume it equals B |
| M | Native CRM Meeting record ID; API module Events | Exactly one native Meeting containing the booking identity and joined to L |

There is no new Journey module or Journey_ID field in this proposal. The source Journey identity derives from Intake_Submission_ID; preserve I and L before and after booking. The existing callback submissionId is not presumed equal to F or I. Existing converted-Lead readers are not proof of an installed adapter for this unconverted QA Lead.

Forms remains the sole intake creator. Configure the future isolated Bookings customer integration to check existing Leads and update the match, with native appointment-to-Meetings creation. Zoho's email/phone/name matching is only a routing behavior. Independently prove the selected record is L; matching email, name, phone, time or a copied marker is insufficient. Read back the exact primary customer mapping, including Name versus First/Last Name and Phone versus Mobile. Resolve those destinations against actual QA metadata; reject a customer update that overwrites original values incorrectly. Do not map a blank booking value over the original intake/audit fields. Any second Lead, Contact, or changed original identity fails the run.

The only proposed extra CRM field is:

| Field label — type | API status | Required / unique | Help text | Default / choices | Owner and dependencies |
| --- | --- | --- | --- | --- | --- |
| QA Intake Submission ID — Single Line, 100 characters | TBD_FROM_ZOHO_METADATA; proposed_api_name: QA_Intake_Submission_ID | Required as an acceptance value; not CRM layout-mandatory; not unique or external ID | Original Forms-generated intake identifier for this synthetic booking. Preserve it exactly. | None / none | Forms owns I; one QA service custom input maps only to native Meetings through Bookings Premium |

Target: Meetings — standard module (retained API name Events); use a QA-only layout section and existing QA administrator/integration profiles after metadata readback. The field is synthetic linkage data, not authentication. Do not expose it as proof of requester authority. No lookup, formula, migration, backfill, workflow, reporting dependency, production field, or new Meeting writer is proposed. Retain values only in the private test receipt under the existing evidence policy; prevent public logging. Before any later creation, capture exact target layout/profile permissions, collisions and dependencies under the [CRM schema standard](../../../docs/zoho/standards/crm-schema.md). Containment is to disable QA ingress/integration after reconciling owned IDs; no live field deletion or mutation is part of rollback.

Configure the QA service's single intake custom input and CRM field mapping only after their actual names are read back. Use Forms paid Website URL redirect and its submitted-field prefill selector to pass I into that exact Bookings question. Do not guess private aliases or build a static link with a different ID. Bookings URL-prefilled values remain editable; the controlled observer must preserve the original native navigation/acknowledgment and independently reconcile the provider records. Never use directBookNow=true. [Booking-page prefill](https://help.zoho.com/portal/en/kb/bookings/booking-page/articles/bookings-booking-page)

## Supported booking-ID carrier and unresolved propagation

The current signed-in read-only check found no custom booking-ID field in the Meetings field inventory and no service custom fields in the selected appointment mapping. The service's saved calendar-description template already contains a Booking ID variable. The Insert Variable menu exposes **Appointment Id** and **Booking Id** separately. Nothing was inserted or saved; there is no resulting Meeting receipt from this continuation.

Zoho documents these native tokens:

- Appointment Id: `%appointmentid%`
- Booking Id: `%invoiceid%`

Zoho's [Bookings-to-CRM recipe](https://help.zoho.com/portal/en/community/topic/bidirectional-sync-between-zoho-bookings-and-zoho-crm-21-9-2023) describes Booking ID being passed by the integration in that configuration and selects `BookingId` in its Meetings workflow example. This is evidence of a supported candidate mapping, not a universal CRM V8 field or proof that it is installed. A read-only Events metadata query including all fields returned no Booking ID or Appointment ID field in the currently inspected CRM configuration. Do not assume the old recipe installs it automatically or configure reverse-sync actions. On the exact isolated target, first verify whether Bookings exposes its native Booking ID as a source for Meetings and read the actual destination field API name and queryability. If supported there, prefer this native mapping and verify it independently on the resulting Meeting. If absent, the native calendar title/description template is a secondary candidate only. Proposed short QA Calendar Invites title: `QA-F1 | A=%appointmentid% | B=%invoiceid%`. Keep both IDs first, within the documented title/description limits, and verify rendered values. The earlier custom-field proposal carries I, not a manually supplied booking ID. [Variables](https://help.zoho.com/portal/en/kb/bookings-2-0/event-types/event-type-settings/articles/bookings-variables), [calendar invite templates](https://help.zoho.com/portal/en/kb/bookings-2-0/event-types/event-type-settings/articles/calendar-invites)

**Unresolved prerequisite:** the documentation supports these variables for calendar templates, including Zoho CRM Calendar, but does not establish that the same title/description reaches the native appointment-to-Meetings record when the optional CRM-calendar exporter is off. This must be proved on exact M. Do not enable another exporter, create a replacement Meeting, manually patch M, or assume a legacy custom BookingId mapping to make the test pass. If the native record lacks B, retain the failed/inconclusive evidence and seek the supported native mapping clarification only under separately authorized outreach.

Use an independent signed-in [Appointment Summary](https://help.zoho.com/portal/en/kb/bookings-2-0/appointments/articles/appointment-summary) read to obtain B, status, service, duration, customer question I and QA marker. Its documented Booking Info exposes Booking ID; do not claim it exposes A unless observed. The [Get Appointment API](https://www.zoho.com/bookings/help/api/v1/get-appointment.html) currently requests zohobookings.data.CREATE. Do not obtain that write-capable OAuth grant merely for readback.

Independently open exact M and capture its native relationship to exact L and its rendered B (plus A if provided). CRM documents a native Events Participants entry with type lead and participant equal to L, but the actual Bookings-generated relationship must be read, not prescribed. Verify actual Events metadata and the linked Lead ID; do not guess Who_Id, What_Id or a BookingId API field. A custom I field alone cannot prove the native relationship. [CRM Events fields and participants](https://www.zoho.com/crm/developer/docs/api/v8/insert-records.html)

## Future setup and bounded acceptance sequence

Every step below is **unexecuted**. The owner conditionally authorizes zero-cost isolated setup and synthetic proof only after containment is demonstrated. Purchases, trials, new seats, live CRM/calendar writes, public Form 1 changes, notifications and support contact remain excluded.

1. **Reconcile first.** Check retained private receipts and existing QA assets before provisioning or retry. Resolve actual independent organization, service, form, staff and CRM bindings. Record the original public closure and leave it unchanged. Verify existing entitlements, remaining quotas and access controls; no account identity or private URL belongs in GitHub.
2. **Prove containment before connecting or submitting.** Review the proposed independent topology, then, only within later authority, configure and independently read back its single Forms-to-CRM and Bookings-to-CRM connections. Reject shared live CRM, external calendars, email/SMS gateways, payments, webhooks, telephony, production middleware or workflows. A separate label/workspace is insufficient. No optional CRM-calendar exporter or second event creator is allowed.
3. **Suppress all customer delivery.** Verify Forms email/SMS/push, Bookings customer status notices and reminders, workspace workflows, CRM automation/cadences/assignment mail, participant invitations and Meeting reminders are off or absent. Inspect connection-level exports separately. If retaining native Meetings cannot coexist with zero customer notices and no external calendar effects, stop. Service alerts alone do not prove containment. Recheck immediately before execution. [Alerts](https://help.zoho.com/portal/en/kb/bookings-2-0/event-types/event-type-settings/articles/email-and-sms-alerts), [workflows](https://help.zoho.com/portal/en/kb/bookings-2-0/workflows/articles/workflows-bookings), [calendar connections](https://help.zoho.com/portal/en/kb/bookings-2-0/integrations/calendars/articles/connect-your-calendars)
4. **Read back the exact configuration.** Verify all 30 destination mappings and source policies, original RandomId generator, the isolated layout difference, primary customer mapping and one intake-to-Meeting mapping. Use a QA-only free 15-minute one-on-one service, one controlled QA staff identity and synthetic contact details. Verify the native ID template and paid redirect/prefill configuration without making a booking. Keep Forms as the sole intake writer, with no duplicate webhook/controller and no customer-triggering automation.
5. **Establish an empty baseline.** Enumerate relevant entries, Leads, Contacts, bookings and Meetings for the QA marker and identity; retain complete scope/pagination evidence. Any prior or uncertain outcome must be reconciled before a new run. Record a private test doorway/CTA pointing to this exact QA form. A copied QA doorway tests the contract; it is not a pass of the published homepage or intentionally closed production form.
6. **Submit once, then hold before booking.** Make exactly one native synthetic form submission. Preserve F and the provider-generated nonempty I. Independently read F and exactly one original Lead L, with I, source journeyId and audit/consent values intact. A redirect arriving before CRM synchronization is not permission to book: wait for authoritative readback, and stop on missing, ambiguous or duplicate records. Do not resubmit or manually create the Lead.
7. **Book once through that native handoff.** Verify the intended QA service and original I in the prefilled question. Make one explicit booking confirmation; retain its native acknowledgment and exact returned reference. No auto-book URL or alternate direct API submission is allowed. An uncertain acknowledgment requires readback, not another attempt.
8. **Read both providers independently.** Reopen Appointment Summary for exact B and confirm status, marker, question I, service, staff, duration and time zone. Search the native CRM Meetings completely for this exact booking identity, then independently open exact M. Require rendered B, I and an actual native edge to L. Preserve A separately if exposed. Prefer an exact Booking ID field match and a bounded, exhaustive uniqueness check when the field is queryable. If B does not reach M, or the actual native Lead relationship cannot be verified on that exact record, the gate remains failed/inconclusive; do not repair the evidence with another writer.
9. **Verify the original chain and counts.** Re-read original L; its ID, Intake_Submission_ID and derived Journey identity must be unchanged. Confirm exactly one F, one original L, one confirmed B and one native M, no new Contact/duplicate Lead/second Meeting, and no customer notification or external calendar artifact. A related-list label or email/time match alone is insufficient. Check provider delivery/audit evidence and the controlled QA inbox; missing visibility makes the result inconclusive.
10. **Reconcile and contain.** Retain exact IDs, source observations and provider readbacks privately. Disarm only QA ingress after settling all outcomes. Cleanup is separately bounded to test-owned artifacts with notifications still suppressed; inspect cancellation/deletion effects before any cleanup. Never delete unrelated assets or erase evidence of a partial result. No retry follows an unknown outcome without reconciliation.

A successful single run would establish only this isolated native contract under its documented QA layout and access differences. It would not prove public intake safety, customer-write containment in the live organization, durable idempotence, production calendar lifecycle, Form 2, activation, or the full v0.5 release. The offline validator's existing gates remain unchanged.

## Exact remaining prerequisite and no-cost fallback

Qualify an already entitled **isolated Bookings-to-nonproduction-CRM binding** plus an authenticated, nonpublic Forms submission path in the existing tenant. Neither is established by retained evidence. The private-sharing upgrade prompt is a separate observed ingress constraint; do not purchase an upgrade to clear it. Creating only a private form cannot fix missing downstream isolation.

The immediate no-cost fallback is the retained offline field/lineage harness and exact acceptance checklist, with all provider ingress disarmed. The next qualification should identify an existing independent Bookings destination capable of native Meetings in isolated CRM, without live reauthorization. Reuse the now-observed owner Access Form route and verify it on the exact QA copy before submission. Until then, preserve the original closure and mappings and perform no native submission. If the qualified setup becomes available under existing permissions, execute the one-run sequence above, reconcile before retry, and require exact B/M/L/I readback. No end-to-end pass is claimed.
