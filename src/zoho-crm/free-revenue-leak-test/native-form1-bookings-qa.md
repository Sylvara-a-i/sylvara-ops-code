# Isolated Form 1 to Bookings native QA preparation

Reviewed: **2026-12-10 UTC**. Status: **Setup proposal; no native run authorized or completed.**

This continues the existing Form 1 milestone and draft PR #236. It does not create a new Goal, reopen the public form, or qualify the release. Keep the [booking-lineage contract](booking-lineage-contract.md), [entry-route holds](entry-routes.md), and [current delivery checkpoint](../../../docs/runbooks/revenue-desk-current-state.md#december-10-2026-utc-form-1-to-bookings-readback) intact.

## Decision and prerequisites

Use a **separate QA Zoho identity with independent Forms, Bookings and CRM organizations**, containing synthetic data only. An event type or workspace in the live Bookings organization is insufficient. No existing independent setup was verified in the inspected signed-in account. Do not copy live connections, credentials, customer records, calendar bindings, workflows, or payment/voice destinations.

The minimum entitlement stack for the retained mapping and native redirect is **Forms Basic, Bookings Premium and CRM Professional**. This is a preparation decision, not authority to create accounts, start trials, connect services, buy plans, contact support, or submit anything.

| Product | Requirement and current evidence | Remaining entitlement prerequisite |
| --- | --- | --- |
| Forms Basic | Regular CRM integration exists on Free, but Website URL redirection with submitted-field URL prefill requires a paid plan. Basic is the lowest redirect tier. Preserve the native Random ID generator and repetition restriction. | No existing independent paid entitlement was verified. Zoho's paid-trial FAQ directs users to support; a self-service no-card paid Forms trial is not established. |
| Bookings Premium | Native CRM integration exists across plans, but service custom-field mapping to Meetings requires Premium. This plan carries the original intake key to the native Meeting. | A 15-day Premium no-card trial is advertised. Eligibility for a future QA account is unverified; no trial has started. |
| CRM Professional | The retained 30 mappings use 22 custom Lead fields. Even the required-input/audit subset uses 12. Free has no custom fields; Standard's 10 per module cannot hold either. Professional's documented custom-field capacity covers the Lead map and one proposed Meeting field. | A 15-day chosen-edition no-card trial is advertised. Verify Professional is selected and the effective entitlement before setup. No trial has started. |

Sources: [Forms plan comparison](https://www.zoho.com/forms/plan-comparison.html), [Forms redirection](https://help.zoho.com/portal/en/kb/forms/form-settings/general-settings/articles/thank-you-page-redirection), [Forms paid-trial FAQ](https://help.zoho.com/portal/en/kb/forms/faqs-frequently-asked-questions/subscription-billing/articles/can-i-have-a-trial-period-for-a-paid-plan-to-check-if-it-suits-my-business), [Bookings CRM integration](https://help.zoho.com/portal/en/kb/bookings-2-0/integrations/crm-sales/articles/integrate-zoho-bookings-with-zoho-crm), [Bookings trial](https://www.zoho.com/bookings/), [CRM edition limits](https://www.zoho.com/crm/complete-feature-list.html), and [CRM trial](https://www.zoho.com/crm/).

Basic's unlisted form URL is **not access restriction**. Native Forms Private Sharing starts at Standard. If access-restricted native sharing is required for the approved QA doorway, use a qualified Standard entitlement and verify recipient access without sending unapproved invitations. A local/private CTA page alone does not make its downstream form private. Keep any future QA ingress bounded to the approved access model and disarm it after reconciliation. Current public URLs and closure remain unchanged. A free trial window is not a guarantee of zero total cost or future eligibility; no purchase or renewal is authorized.

Public Forms list prices checked on the review date are **US$12/month** for Basic on monthly billing, or US$10/month equivalent billed annually (US$120/year). Standard, if native Private Sharing is needed, is **US$30/month** on monthly billing, or US$25/month equivalent billed annually (US$300/year). Eligible CRM Professional and Bookings Premium trials advertise no license fee during their 15-day window. These are public list/trial terms, not an account quote, spend approval or private cost model. Taxes, account currency, checkout terms and trial eligibility remain unverified; no renewal or post-trial paid plan is selected. [Forms pricing](https://www.zoho.com/forms/pricing.html), [official pricing data](https://www.zohowebstatic.com/sites/zweb/json/pricing/forms-pricing-val.json)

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

The smallest documented candidate is the native calendar title/description template, not a custom BookingId field or function. Proposed short QA Calendar Invites title: `QA-F1 | A=%appointmentid% | B=%invoiceid%`. Keep both IDs first, within the documented title/description limits, and verify rendered values. The earlier custom-field proposal carries I, not a manually supplied booking ID. [Variables](https://help.zoho.com/portal/en/kb/bookings-2-0/event-types/event-type-settings/articles/bookings-variables), [calendar invite templates](https://help.zoho.com/portal/en/kb/bookings-2-0/event-types/event-type-settings/articles/calendar-invites)

**Unresolved prerequisite:** the documentation supports these variables for calendar templates, including Zoho CRM Calendar, but does not establish that the same title/description reaches the native appointment-to-Meetings record when the optional CRM-calendar exporter is off. This must be proved on exact M. Do not enable another exporter, create a replacement Meeting, manually patch M, or assume a legacy custom BookingId mapping to make the test pass. If the native record lacks B, retain the failed/inconclusive evidence and seek the supported native mapping clarification only under separately authorized outreach.

Use an independent signed-in [Appointment Summary](https://help.zoho.com/portal/en/kb/bookings-2-0/appointments/articles/appointment-summary) read to obtain B, status, service, duration, customer question I and QA marker. Its documented Booking Info exposes Booking ID; do not claim it exposes A unless observed. The [Get Appointment API](https://www.zoho.com/bookings/help/api/v1/get-appointment.html) currently requests zohobookings.data.CREATE. Do not obtain that write-capable OAuth grant merely for readback.

Independently open exact M and capture its native relationship to exact L and its rendered B (plus A if provided). CRM documents a native Events Participants entry with type lead and participant equal to L, but the actual Bookings-generated relationship must be read, not prescribed. Verify actual Events metadata and the linked Lead ID; do not guess Who_Id, What_Id or a BookingId API field. A custom I field alone cannot prove the native relationship. [CRM Events fields and participants](https://www.zoho.com/crm/developer/docs/api/v8/insert-records.html)

## Future setup and bounded acceptance sequence

Every step below is **unexecuted** and requires the appropriate later setup/run authorization. No live configuration changes are proposed.

1. **Reconcile first.** Check retained private receipts and existing QA assets before provisioning or retry. Resolve actual independent organization, service, form, staff and CRM bindings. Record the original public closure and leave it unchanged. Verify plan entitlements, trial expiry and access controls; no account identity or private URL belongs in GitHub.
2. **Prove containment before connecting or submitting.** Review the proposed independent topology, then, only within later authority, configure and independently read back its single Forms-to-CRM and Bookings-to-CRM connections. Reject shared live CRM, external calendars, email/SMS gateways, payments, webhooks, telephony, production middleware or workflows. A separate label/workspace is insufficient. No optional CRM-calendar exporter or second event creator is allowed.
3. **Suppress all customer delivery.** Verify Forms email/SMS/push, Bookings customer status notices and reminders, workspace workflows, CRM automation/cadences/assignment mail, participant invitations and Meeting reminders are off or absent. Inspect connection-level exports separately. If retaining native Meetings cannot coexist with zero customer notices and no external calendar effects, stop. Service alerts alone do not prove containment. Recheck immediately before execution. [Alerts](https://help.zoho.com/portal/en/kb/bookings-2-0/event-types/event-type-settings/articles/email-and-sms-alerts), [workflows](https://help.zoho.com/portal/en/kb/bookings-2-0/workflows/articles/workflows-bookings), [calendar connections](https://help.zoho.com/portal/en/kb/bookings-2-0/integrations/calendars/articles/connect-your-calendars)
4. **Read back the exact configuration.** Verify all 30 destination mappings and source policies, original RandomId generator, the isolated layout difference, primary customer mapping and one intake-to-Meeting mapping. Use a QA-only free 15-minute one-on-one service, one controlled QA staff identity and synthetic contact details. Verify the native ID template and paid redirect/prefill configuration without making a booking. Keep Forms as the sole intake writer, with no duplicate webhook/controller and no customer-triggering automation.
5. **Establish an empty baseline.** Enumerate relevant entries, Leads, Contacts, bookings and Meetings for the QA marker and identity; retain complete scope/pagination evidence. Any prior or uncertain outcome must be reconciled before a new run. Record a private test doorway/CTA pointing to this exact QA form. A copied QA doorway tests the contract; it is not a pass of the published homepage or intentionally closed production form.
6. **Submit once, then hold before booking.** Make exactly one native synthetic form submission. Preserve F and the provider-generated nonempty I. Independently read F and exactly one original Lead L, with I, source journeyId and audit/consent values intact. A redirect arriving before CRM synchronization is not permission to book: wait for authoritative readback, and stop on missing, ambiguous or duplicate records. Do not resubmit or manually create the Lead.
7. **Book once through that native handoff.** Verify the intended QA service and original I in the prefilled question. Make one explicit booking confirmation; retain its native acknowledgment and exact returned reference. No auto-book URL or alternate direct API submission is allowed. An uncertain acknowledgment requires readback, not another attempt.
8. **Read both providers independently.** Reopen Appointment Summary for exact B and confirm status, marker, question I, service, staff, duration and time zone. Search the native CRM Meetings completely for this exact booking identity, then independently open exact M. Require rendered B, I and an actual native edge to L. Preserve A separately if exposed. If B does not reach M, the gate remains failed/inconclusive; do not repair the evidence with another writer.
9. **Verify the original chain and counts.** Re-read original L; its ID, Intake_Submission_ID and derived Journey identity must be unchanged. Confirm exactly one F, one original L, one confirmed B and one native M, no new Contact/duplicate Lead/second Meeting, and no customer notification or external calendar artifact. A related-list label or email/time match alone is insufficient. Check provider delivery/audit evidence and the controlled QA inbox; missing visibility makes the result inconclusive.
10. **Reconcile and contain.** Retain exact IDs, source observations and provider readbacks privately. Disarm only QA ingress after settling all outcomes. Cleanup is separately bounded to test-owned artifacts with notifications still suppressed; inspect cancellation/deletion effects before any cleanup. Never delete unrelated assets or erase evidence of a partial result. No retry follows an unknown outcome without reconciliation.

A successful single run would establish only this isolated native contract under its documented QA layout and access differences. It would not prove public intake safety, customer-write containment in the live organization, durable idempotence, production calendar lifecycle, Form 2, activation, or the full v0.5 release. The offline validator's existing gates remain unchanged.

## Exact remaining decision

Select or authorize access to an **independent paid Forms entitlement** for the chosen QA access model, alongside the proposed no-card Bookings Premium and CRM Professional trials. This continuation stops before provisioning or trial activation. After setup is separately authorized and contained, the exact native Meeting booking-ID propagation remains the first capability gate of the single run; a booking without that same-Lead native Meeting is not acceptance.
