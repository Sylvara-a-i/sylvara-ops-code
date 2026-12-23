# Sales demo runtime · v0.4

The local composition has a disabled Telnyx candidate and separate historical Retell fixtures. All transports require explicit injection. The [isolated Catalyst job](development-job/README.md) exercises synthetic intake and storage only. It provides no listener, telephone route, login service, outbound delivery or paid or Free Test enrollment. An offline pass supplies no authority to contact a provider or prospect.

## Private Development tablet

[The operator handler](development-operator.js) serves the [tablet views](development-tablet.js) separately from the local rehearsal. Keep public signup off. Each function requires Catalyst authentication on GET and POST and its own check of the confirmed, active App User. A console administrator session alone gives no operator access.

### Discuss a test with the owner

Open Request in the private operator view of a selected business visit.
Expand **Plan the free test** before linking a line or after the confirmed
request appears. Compare the five schedules and nine answering choices.

- During daytime overflow the office always gets the first chance. Leave
  closed hours alone unless the owner also selects after-hours coverage.
- After closing, choose Sylvara first or the on-call team first. Check that
  choice separately from daytime overflow when both windows are selected.
- Around the clock or during custom hours, choose Sylvara first or the team
  first. Discuss the risk of replacing staff answers and reaching the cap
  early. For custom hours verify local time, overnight windows and holidays.
- When staff get the first chance, choose a busy signal, a confirmed timeout
  or either. Verify both paths if selected. Check when voicemail picks up.

Confirm who owns each callback, a different backup, the deadline and whether
to include an approved inbox for private alerts after a verified save. Check
the separate caller fallback for a decline, an incomplete call or a request
for a person. Never use a line or mailbox that sends callers back. The test
cannot book a visit or make a routine transfer.

Clear the choices before changing customers. Leaving the page also clears
them. Check that Stop remains available and Clean display has no picker.
No selection enters the Lead, request, signed scope or navigation proof.
Use assisted setup to record the agreed values and verify each path on
the actual line before any separate activation. If the required fields
or checks are unavailable, leave the line unchanged.

### Rehearse an assisted visit

1. **Before arrival** confirm the installed version and bookmark the [Development landing page](development-client/index.html) at `/app/index.html` in Safari. Opening Prepare directly can return a platform 401. Sign in with the invited operator account in the same browser. With the two-choice client, tap **Practice** for rehearsal or **Direct visit** for an independently approved test line. Always reopen a visit through the same choice. If that option fails, keep the line paused. Check Operations before starting a new visit and keep the iPad under operator control.
2. **During setup** choose a fictional scenario, confirm the business name, hours, services and ZIP codes, then tap Start visit. This starts a 15-minute visit independently of the sign-in session. Telephone routing remains off. A saved setup gives no authority to handle calls or contact anyone.
3. **To present** open Request and choose Clean display. It hides the controls while the operator stays signed in. Keep the device in your hands. The display link requires both the original browser cookie and the same active visit. A hidden display clears its details. Refresh it to recheck that visit. After stopping A and starting B, reopening A's old display must show a closed screen. A generic display bookmark cannot select a company.
4. **To finish** return to Request. Check the business and visit end time and tap **Stop visit** once. Confirm Operations shows no active visit. If the form is stale or the outcome is uncertain, reopen the bookmark and choose the same mode. Check Operations and the stored revisions before doing anything else. Confirm phone restoration separately for a linked line. The sample report and the practice-only Storage proof are examples.

**When switching companies** leave a copy of A's Request screen open in
a separate tab. After stopping A and starting B, try A's Visit, Request,
Operations and View request links. Check Storage proof in Practice only. Include Back and tab
restoration with tab notifications unavailable. The old links must refuse
access without showing B's name, request or Stop control. Only the
deliberately reopened landing bookmark and the same mode should select the current visit.
Test the same links during A to verify they work before Stop. The sample
report remains independent of either visit.

**When the request view expires** choose **Open Prepare** on the operator
screen. A shorter phone window can close while the visit is still active.
The link rechecks that same visit and cannot stop it, open a replacement,
repeat a call or retry a delivery. If the original visit has been replaced,
use the bookmark to check the current state. Clean display never offers
management controls.

Before releasing a tablet build, try Back after hiding a waiting screen,
then again after its deadline. Check an unassigned visit too. Keep an old
tab for A, start B after stopping A and verify A's management link and
Stop form cannot affect B. Restore the previous authenticated operator
package if a screen retains business details after expiry.

**Show the sample.** From an operator screen, tap **Sample report**.
This opens a presentation with fictional figures and no operator controls.
Use the browser Back button to return. If an earlier screen was cleared,
reopen the saved bookmark and check Operations before taking any action.
The sample checks the signed-in operator without requesting administrative
access. It reads no visit, Lead or delivery. Verify that a signed-out
request is denied and the signed-in sample shows four calls, two qualified
new requests and one confirmed callback. Check portrait and landscape.
The example must stay identical with and without an active visit. Expand
**What if the same homeowner calls twice?** to compare all five schedules.
The second example has its own fictional calls. Keep them separate from
the week above. A verified missed ring can be a repeat about the same
issue. A first answer alone cannot prove the office missed the call.

**Expiry and Stop check.** Timed screens start hidden and count page load time
against the deadline. A missing or invalid browser clock clears the details.
If the Stop redirect is lost, open Operations or Request once. A confirmed
Stop clears the previous visit's display in browsers with BroadcastChannel
support. Verify a newer visit stays visible. Without that support, hide or
close the old display yourself. Never repeat Stop to refresh a screen.

**Delayed redirects.** Start, Stop and office checks redirect to a page
bound to that browser, operator, destination and saved visit revision.
Keep the original landing page as the bookmark. A visit-specific link is
temporary. In two authenticated tabs, start A and retain its Request link.
Stop A, retain the confirmation link and start B with a different name.
Reopen both old links. Each should report a changed visit without showing
either business. Open Operations directly to confirm B is unchanged.
On the tablet, verify that **Visit changed** and **State unconfirmed**
direct the operator back to the saved Sylvara bookmark. Check Operations
there before any new action. Never reload a submitted form to check its
outcome. On a failed Clean display read, only the instruction to return
the iPad should appear, without the business or operator navigation.
Repeat with an office return link only during a qualified receipt check.
No return link can repeat a submission or select an earlier visit.

**Setup check.** The [scenario list](visit-scenarios.js) fixes the required
service and offers additional services for that trade. Switch scenarios
before Start and verify the custom company name stays in place. Try a
duplicate ZIP and check that the form keeps your entries. After Start the
operator can expand a fictional practice script for an unassigned visit.
It must disappear on Clean display, on a held or linked visit and on expiry.
The caller example grants no permission and supplies no request evidence.

**Service corrections.** On Slow drain, clear Fixtures and choose Water
heaters. Switch to Water heater leak and back. Drains and Water heaters
must stay checked, with only the scenario service locked. Clear Water
heaters, switch to its scenario and return. Only Drains should remain.
On a fresh Slow drain form, choose Water heaters and then clear it.
Switch to Water heater leak, clear Fixtures and switch back to Slow drain.
Only Drains should remain. Repeat in reverse, expecting only Water heaters.
Temporarily requiring a service must not reverse an earlier correction.
Changing to No cooling must load the cooling and heating defaults.
For a saved visit check the exact selection in Operations, stop once
and confirm the next blank setup uses fresh defaults. When working from
a Lead, verify a scenario switch never overwrites its prefilled services.

**Timing a visit.** Open Prepare again just before each trial. Start a
fictional visit and open Operations. **Prepare to Start · server** measures
from issuing that form to handling its valid Start. It includes time spent
on the form. It excludes login, the final insert, redirect and device render.
The duration belongs to the Start event and cannot change the configuration
or extend the visit. An older visit can have no measurement. Record the
actual iPad time from opening Prepare to seeing the correct Request screen
for three separate trials. Do not substitute server or desktop timings.

For an admitted, linked call, check Request after the signed normal disconnect
and before late intake arrives. The operator can check the same visit again.
After 30 seconds the next check flags the delay for review. Do not call again
or resend. Operations measures **Hang-up to this check** while waiting.
Clean display must remain empty of timing and recovery details. Verify that
late evidence replaces the guidance with exactly one request. A server check
does not measure when the iPad first displayed a request.

For a linked telephone request, **Hang-up to inbox** measures the interval
from the verified normal disconnect to independent receipt. Hold inconsistent
timestamps. A provider response or later refresh cannot start or stop this
clock. Both durations belong only in Operations.

**Binding and recovery.** Service and ZIP order can differ from the approved
catalog. Require exactly the selected values and seal the original order and
revision. Earlier incompatible setups remain stoppable. On a lost Start or
Stop response, the handler reads the journal once more and accepts only its
own new revision and predecessor. An unknown outcome requires a fresh check
of Operations before another action.

Returning to a hidden or restored page can require **Check current visit**.
Finish edits before switching apps. Unsubmitted entries clear for privacy.
On supported browsers a confirmed successor also clears other open tabs
for its exact predecessor in the same browser storage partition. This
one-way message carries no request or authority. Test expiry and Back
without browser messaging too. Only an assigned, waiting visit offers
**Check for request**. With routing off, an empty Clean display is expected.

### Install and verify the Development landing page

Use [Catalyst Hosted Authentication](https://docs.catalyst.zoho.com/en/tutorials/hosted-login-app/nodejs/configure-client/).
The sign-in endpoint can skip the form for an active session. Without a web
client, the resulting default landing page can show “Site Not Found” even
when the protected operator function works.

**Version 1.0.3 is source only.** Verify the isolated Development project,
client history, registered operator and each protected function before any
separately authorized installation. Keep the registered name `SylvaraOperator`,
the hosted endpoint `/__catalyst/auth/login` and the return page `index.html`.
Stage only the two files in `development-client/` for a client-only release.

With the [optional direct Lead workflow](direct-operator.md#optional-run-demo-from-a-saved-lead),
pair the same Safari tab before choosing **Run demo** in CRM. Use **Direct
visit** after returning. If the device opens a different browser, switch
back to the paired tab. The ordinary practice path remains separate.

Opening the bookmark or returning from sign-in waits for a choice.
**Direct visit** checks `/server/demo_direct_operator/sample` and opens
`/server/demo_direct_operator/prepare`. **Practice** checks
`/server/demo_operator/sample` and opens `/server/demo_operator/prepare`.
Each sample must authenticate the operator using only the user client
without reading a visit or CRM record. Only a same-origin HTML success
at the selected URL can open Prepare. The page discards the response
body. It accepts no return URL and never switches modes on failure.

Prepare checks the operator again, reads the journal and establishes the
private visit cookie. A successful access check proves nothing about
storage. On a journal error use the recovery page and confirm Operations
before taking action. Check an empty journal and a returning visit. The
bookmark alone must never create or stop a visit.

On the iPad, check both functions return 401 for signed-out Sample and
Prepare. Confirm Sign in stays available and returns to the two choices.
Test both paths with a fresh login and an existing session. Try a double
tap, Back, switching apps during a check and an expired session. A late
reply must never navigate. Test both buttons by keyboard and in a narrow
Safari window. Record only the final path and stage of any failure. Never
capture query parameters, cookies or password fields.

For an authorized rollback, restore both files from pull request #437 at
version 1.0.2. Use the exact `development-client/client-package.json` and
`development-client/index.html` together.
Verify the previous practice-only behavior and signed-out denial. Keep
direct calls paused. Restoring the client cannot stop a call or restore
phone handling. Preserve the visit journal and function authentication.

### Prepare from an already corrected Lead

When CRM has already saved corrections, use the private
[saved Lead handoff](lead-saved-visit.js). It verifies the saved record
and fills Prepare. Corrections belong in CRM. A change there requires a
new review of the saved version. Edits to the fictional demo scenario
remain local to that visit. By default this host only prepares the visit.
It has no CRM update connection. The optional Form 1 step below delegates
to the existing assisted issuer under separate authority.

The [authenticated host](development-linked-operator.js) exposes
`createDevelopmentSavedLeadOperator(lead, transport, reader)` for synthetic
Development use only. Supply the exact approved saved projection to
`launch.saved`, an independent authorizer, two read-only
`createLeadBusinessReader` clients pinned to that version in the CRM
sandbox, and the separate [claim store](lead-claims.js). The optional
alias result reader must share the operator, project, origin, environment
and clock. Use independent signing and storage keys. The launch broker
and actual reader permissions still require separate qualification.

At each history check, read review, confirmation, visit and Form 1 claims
together. Both unique columns must identify the same action. A duplicate
or inconsistent row stops the handoff. Start and Continue still check
again after reservation. Never carry an earlier result into a later check.

For Development verification, compare an empty launch with one after
Start. Expect one history query per check, then the exact visit claim
after Start. A competing correction must hold Continue. Verify the final
visit and decision independently before displaying the link. Record actual
device timings separately from query counts.

For repeated requests use `createDevelopmentResolvedOperator(host, transport, reader)`
with the approved Development environment, binding, clock and private
`resolve(scope, signal, predecessor)` function. Authenticate first. Resolve
exactly one independently authorized saved Lead for that project, operator,
browser, predecessor, revision and action. Before Start, the predecessor is
the current revision. After Start, it is the previous revision of the active
visit. The server reads both from the journal. Never look up the most recent
Lead or reuse a previous browser's selection. Supply the optional alias-only
reader separately at host startup. Check its keys against each resolved Lead.
Neither the browser nor the selected Lead controls the telephone assignment.
The installed practice entry point does not mount these private capabilities.

#### Verify a saved Lead selection

The steps below cover the linked operator. For the two direct packages
and their independent journal, follow [Run demo](direct-operator.md#optional-run-demo-from-a-saved-lead).
Direct selection always requires its current tablet pairing and excludes
the enrollment grant.

Use the [private selection reader](lead-selection.js) with a separately
reviewed launch. The host keeps the complete original launch, the two CRM
readers and the independent approval check. Never accept that material
from the page or copy a CRM record into a selection row.

1. After verifying the operator, browser and idle visit revision, freeze
   the exact launch and a fresh random review owner. Only the private
   reviewer may submit `savedLeadDecision(review, selectionKey, 'select')`
   to the existing claim store. The owner and sealed decision bind the
   full saved version, browser and optional Form 1 permission request.
   All tabs and browsers compete for the same operator and prior revision.
2. Supply the original review, independent auditor and authorization,
   Development environment, separate storage and selection keys, clock
   and timeout to `createSavedLeadSelection`. Pass its `resolver(lead)` to
   the authenticated host. Confirm that a cold worker can load the exact
   review. Refuse a second Lead, a changed record or a different browser.
   The last idle read checks for a competing Start and withdrawal together.
3. To withdraw, reserve the separate `withdraw` decision for the same
   review and verify the veto. A lost reply requires readback. An unused,
   expired or withdrawn selection cannot be replaced on that revision.
   Hold it for reconciliation until a legitimate visit transition advances
   the journal. Never manufacture a visit, erase a claim or switch browsers
   to recover a selection. Stop remains independent.

Test the private reviewer and independent authorization before mounting
the reader. The selection check does not provide the initial CRM launch,
prove effective permissions or change the practice package.

Use the [Hosted Login](https://docs.catalyst.zoho.com/en/tutorials/hosted-login-app/nodejs/configure-client/)
landing page at `/app/index.html` in the same browser. A cross-site click
can omit the Strict visit cookie. The landing page checks access on its own
origin before opening Prepare. Keep the address fixed. Never pass a customer identifier, login
credential or return URL. This page cannot pair a Lead to a browser by itself.
If the CRM app opens a separate browser, verify the original selection in
that session before continuing. Never recreate a consumed launch.

On Request, delay the CRM lookup beyond its deadline. Verify the request
still appears with Continue hidden. Withdraw telephone approval during
the lookup and verify the result is held. A visit with no assignment
must remain unassigned until a separate binding is verified. Repeat on
a cold worker with a corrected callback, duplicate hangup and one matching
signed alias event. Only the demo mailbox indicator should appear. Clean
display must skip CRM and hide Continue. Stop must close the old display
even during a CRM outage. If any check fails, retain the standalone
practice entry point and reconcile the visit without resending.

1. Sign in first. On an idle resolved operator tap **Review saved Lead**.
   This asks for a review. The button itself does not establish that a
   selection exists. Verify the operator, browser, project and prior visit
   revision before lookup. Only a matching grant and two matching saved
   record reads should redirect to the filled setup. The link must fail
   after Start, after Stop or in a different browser. Opening the landing
   or Prepare bookmark must perform no CRM lookup. The idle review link
   binds the browser and visit revision. It can resolve a newly authorized
   selection before Start. Confirm the company on the filled setup and
   reject a changed selection on its return link. Check on a physical iPad.
2. Compare the business name, supported services, hours and ZIP codes.
   Test a Lead with Drain Cleaning, Sewer Service and Water Heaters. Both
   practice services should appear. Choose the scenario yourself. Sewer
   Service must remain in CRM and appear only in the operator note on
   Prepare. Confirm it never enters a visit, call or Clean display.
   An unexpected label or mixed trades must not be silently discarded.
   Race two Start actions. Verify a single visit and claim, no CRM write
   and no Form 1 issuance. A changed Lead, conversion, browser switch or
   expired approval must hold the handoff without showing another company.
3. Withdraw the launch and verify that Stop still works. Disable the private
   host to contain a fault. Preserve disputed claims and use the standalone
   practice app for rehearsal. Never repoint these readers at a live Lead.

#### Continue to Form 1 from the same saved Lead

For a separately approved synthetic launch, bind `launch.form1` to an
opaque approval ID (`approvalId`) and the SHA-256 digest of the exact
approved access page (`destinationDigest`) **before Start**. The private
host supplies `form1` with `enabled: true`, `accessPage`, `readApproval`
and distinct `issueOrResume` and `verifyIssued` capabilities. Without this
opt-in, leave both settings absent.
Never add Form 1 authority to a running read-only visit.

The independent reader receives the project, operator, active revision,
launch key and approval ID. It must return one current `assisted_form1`
approval with status `verified_active`, the exact original launch,
revision, stored visit claim and a validity window inside the launch.
Only the authenticated Request view can show Continue. Checking eligibility
has no issuance effect. Clean display never includes the control.

Use the [private approval reader](lead-form1-authority.js) on the
trusted side of the bridge. Keep its keys, reviewer and permission data
outside the tablet and standalone application. An independent review
freezes the exact worker permit and visit permission with a fresh owner.
Only that reviewer may reserve the item from `savedForm1Decision` with
`approve` or `withdraw`. Store only the commitment through the existing
claim store. Withdrawal is a separate permanent veto for that launch.
Neither Start nor a request for a link can grant approval.

Pass the original `selectionOwner` and a separate `selectionKey` to
both approval readers. Preserve the independent launch authorization.
The reader queries both unique varchar keys in one observation and
validates the selection, visit, its claim, the decision and, once reserved,
the winning action. A sixth match, Stop, either withdrawal, competing edit, missing owner or
permission change holds the handoff. Query the encrypted content only
as a returned column. Preserve the exact serialized review across
processes. A decision for another worker release cannot be reused.
Recheck the combined view after the last ownership read before a write
and after session verification before returning the link.

For Development qualification verify the [ZCQL parser](https://docs.catalyst.zoho.com/en/cloud-scale/help/zcql/zcql-console/)
and the two [IN lists](https://docs.catalyst.zoho.com/en/cloud-scale/help/zcql/where/).
Exercise the last item of each list, five valid matches and a sixth
conflicting row with an approved synthetic visit. Confirm the same
result from the deployed SDK. Do not split the final read or silently
omit a failed lookup. Check actual access for each process separately.

On POST the operator rechecks both CRM readers and reserves the same
durable Form 1 action slot used by the correction workflow. The issuer
receives only the trusted target and saved modification time. It must
independently verify the exact saved fields, modification time and Journey
and reconcile earlier issuance. The existing Issue endpoint alone cannot
provide that guarantee. Do not map its response by echoing the target.
The [private Form 1 worker](../../revenue-leak-test-request-form/README.md#continue-from-a-saved-visit)
checks the original grant and the two storage owners. It returns only
the same target, `issued` or `resumed` status and the access URL.
After the journal check, repeat the authorization read and require its
read-only verifier to establish the same status and link. Verify the
visit again immediately before disclosure. The [navigation step](lead-form1-navigation.js) shares the Form 1
gateway validator. The token travels only in a fragment after a final
visit, ownership and approval check. A prior intake ID already present at
review needs separate reconciliation. Only an approved recovery of this
worker's original operation can open the same unexchanged link.

The operator caps issuance at 12 seconds, verification at six, and both
within 25 seconds of starting the request. These are ceilings within
the [Advanced I/O limit](https://docs.catalyst.zoho.com/en/serverless/help/functions/advanced-io/).
Measure cold starts, approval reads and both database round trips before
enabling. With two five-second write allowances, the first issue has
under two seconds to complete all checks before the CRM write. Measure
that phase separately. If too slow, hold the handoff and qualify the
timeouts against the observed operations. Keep CRM write access, the issuance key and the worker out of
the operator package. Never forward browser data as a trusted approval.

Test double taps, changed Leads, Stop while the issuer responds and a
lost response. One attempt may reach the issuer. A disputed outcome
requires private reconciliation before another action. Do not use Issue
as a lookup. Keep this feature disabled until the actual broker, issuer,
session recovery and iPad transition have been verified separately.

### Review a selected CRM Lead

For an existing Lead, the proposed operator sequence is **Prepare demo**
on the record, **Save corrections & prepare** with its owner, **Start visit**
for a fictional scenario, then **Continue to Free-Test Request** if the
owner wants the test. Keep the independent Safari bookmark for rehearsal.
The existing direct Form 1 action also remains available. Form 2 stays on
the converted Deal. The operator keeps control of the signed-in device.

The [private review](lead-visit.js) is a Development-only composition.
No connector, issuer or CRM launch is installed by the operator build.
The host must establish a short-lived, independently authorized binding
from that exact CRM detail record to the authenticated operator, browser,
project and predecessor. The first visit to the launcher establishes the
browser context. Never put a Lead ID or customer data in an operator URL.
Only supply `leadVisit` after verifying the broker binding. Recheck it on
every request. Unbound devices have no review route or continuation action.

1. Verify one synthetic, unconverted Lead in the intended sandbox and the
   exact reader, restricted updater, independent auditor and private storage
   permissions. Keep permissions out of the web client. Require the exact
   [field mapping](lead-business.js). Company and primary service area have
   Lead counterparts. Normal hours and services are proposed Lead fields
   using the existing Account names. Verify actual types, lengths, options,
   conversion mapping and automation isolation before connecting a writer.
   Leave setup held while any destination is missing.
2. Open the private review with the current app session. Confirm changes
   once. Only edited business facts may be sent. Blank values cannot erase
   existing answers. A fresh independent read must match the original
   record and modification time. The store must enforce unique insert,
   independent readback and permanent consumption per launch and purpose.
   The [conditional update](https://www.zoho.com/crm/developer/docs/api/v8/update-records.html)
   targets one Lead, requests no workflow triggers and skips cadences.
   Separately verify review processes and every other automation. Require
   exact success and readback of all selected fields. If the CRM reply is
   lost or the data changes, reconcile outside the tablet without replay.
   A confirmed update or verified unchanged record gets a second immutable
   receipt bound to the original attempt, operator, browser, launch window,
   allowed services and verified version. An attempt alone cannot resume.
   Switch apps after saving. Verify the screen clears and **Resume setup**
   rechecks that same record. Reload after a worker restart. If the browser
   lost the redirect, reopen review within the same launch. These reads
   must produce zero new updates. A different launch, an expired grant or a
   consumed visit must block the old link without showing any details.
3. Confirm only supported defaults cross into the demo. A scouting ZIP,
   a street address and a free-text territory are insufficient to infer
   coverage ZIPs. Leave uncertain selections blank. The demo requires a
   compatible display name. Check a company such as “Example (West), LLC”
   and hours of “24/7”. Keep those exact values on the Lead. The demo shows
   “Example West LLC” and “24 hours a day, 7 days a week”. Only complete
   lists of distinct five-digit ZIP codes qualify for automatic coverage.
   Check the exact proposed wording against the approved phone configuration.
   Scenario changes, fictional callbacks, alerts,
   consent and rehearsal data cannot update the Lead.
4. Bind the exact new visit revision. Check the clean screen has no CRM
   controls. Try Stop, swapping Leads, editing in a different tab, double
   taps, withdrawal and an expired visit. Confirm the original Lead only
   can continue. Independently verify the Form 1 destination, issue status
   and existing Journey before handing off. The broker must reuse an
   available valid session or hold for reconciliation. The existing Issue
   path can initialize a Journey or rotate a previous link. Never call it
   blindly. Verify actual iPad navigation and prefill with consent unset.
   No Form 1 submission, conversion, enrollment or route activation is
   authorized by the demonstration.

#### Recover a reviewed Lead action

The optional sandbox broker can use `createLeadVisit` with `settings.claims`.
Provide independent Development administrator clients for writing and
reading, the pinned project and environment, a separate storage key and a
bounded timeout. Never combine the adapter with custom reservation hooks.
The standalone operator build does not install this broker.

The existing operator table separates `lead_claim` rows from visits. Each
launch reserves review, confirmation, visit attachment and Form 1 once.
Both unique columns derive from the launch and action. Changing a signing
key cannot reopen the slot. The sealed row contains only random ownership
values and digests. Keep Lead identifiers, business answers and links out
of the journal.

Before enabling this path, race two workers and interrupt one insert reply.
Check one stored winner through the independent reader. Restart between
steps and verify one correction, one visit and one assisted handoff.
Withdraw access during issuance and check that the tablet gets no URL.
If the result is uncertain, inspect the original CRM record and assisted
session before recovery. Never delete a claim or create a new launch to
bypass a disputed result.

Containment removes the optional binding and disables the new CRM action.
Keep the original assisted launcher, saved corrections, reservations and
disputed results for independent review. Never overwrite a subsequent edit.

### Verify the storage reader

After Stop, Prepare reads the current revision and distinguishes a stopped
visit from an expired one. A first visit carries no previous status. Neither
closure message includes any previous company details. A failed read must
leave the status unconfirmed. The clean display never shows those messages.

Open Operations, then Storage proof. Its fixed synthetic
operation uses the [same bounded lookup](catalyst-effect-records.js) as a request.
Require the original project, row, owner, content and seal. A missing,
duplicate or mismatched result must hold the page without a fallback.
Compare the original row independently and confirm the visit view still
contains no sample request. Keep the expired Job inactive. To roll back,
restore the previous verified operator package only. Retain both tables,
the web client, the authentication rules and the proof receipt.

The separate [read-only Job](development-job/README.md#read-the-existing-request-in-two-isolated-views)
checks the historical unclaimed request twice in one worker. It must leave the
tablet and stored evidence unchanged. A successful check does not link a
visit to a call. Verify the actual assignment separately.

### Assign one telephone result

The [assignment reader](tablet-binding.js) looks up one exact project, operator
and visit revision. It never searches for the newest call. An unassigned visit
has no phone result. A pending call stays empty. Missing or conflicting evidence
leaves the operator a Stop control and blanks the clean display.

In the [private composition](telnyx-tablet.js), supply separate Development
writer and auditor clients and a current, independent `readApproval` through
`telnyx.tablet`. Bind the approved visit before admission. Check the actual
operator revision on both sides of the insert. Two unique columns protect
both directions of the assignment. Reconcile ambiguous inserts by readback.
Never bind from a browser action or derive authority from the setup form.

For a dedicated Development worker, use the [private assignment
factory](development-assignment.js). It is disabled by default. Pin
one server-selected project, operator, revision and visit key, one
reviewed catalog entry, the exact Development origin, Mail policy,
carrier configuration and independent approval and route readers.
The selector and plan never come from tablet parameters. Use
`createAssignmentEffects` with the progress address for this one visit.
Only the preparation and assignment markers are readable. Only preparation
can be written. A full worker, a tablet reader or a copy of either cannot
serve as the assignment store.

For a managed Telnyx account supply `telnyx.readback` with the existing
read-only connection, account reference and independent route approval
reader instead of a custom `readRoute`. Require an assignment-specific
`development_assignment_v04` approval. A tablet display approval cannot
assign a line. The worker needs no conversation lookup or command access.

#### Assign the visit before admitting a call

The [private assignment Job](development-job/assignment-entry.js) uses the
[separate builder](#assemble-separate-development-functions) with
`--worker demo_assign_visit`. It has no HTTP entry and no telephone
command, agent invocation or Mail transport. The tablet cannot submit it.
The private resolver returns one frozen object with `sourceRevision`,
`job`, `settings` and the independent effects `auditor`.

- Bind the exact project, pool, function, Job name and approved opening
  and closing times. Keep the single-use Job separate from the monitor
  and settlement Jobs. The API parameters contain only
  `{"mode":"assign_visit"}` with zero retries configured on the Job.
- Use the frozen assignment settings above with only `enabled`, `origin`,
  `selector`, `visitKey`, `keySecret`, `timeoutMs`, `plans` and `telnyx`.
  For a saved business, replace `plans` with the frozen `reviewedRoute`
  pair containing only `owner` and `route`. Supplying both is an error.
  Omit effects from `telnyx`. Its frozen `tablet` contains only the visit
  auditor and approval reader. Both auditors require separate restricted
  user identities with access to the exact relevant rows. Prove effective
  access to records created by the writer before installation. Never use
  the executing Job's administrator identity as either auditor.
- The entry selects alias-only Mail policy, binds both inserts to the
  authenticated Job writer and derives the progress address internally.
  Verify the running scheduler record before approval and after binding.
  The last remote check before each insert is the current operator visit.
  Include scheduler reads and both inventory passes in the approved cost.
- With separate authority, check a successful assignment on a fresh tablet
  session. Independently confirm one telephone link and one preparation
  marker for that exact visit before starting either call Job. Test Stop
  during approval and a missing scheduler reply between writes. Keep the
  line closed if either record is absent, stale or contradictory. Withdraw
  the assignment host, stop the visit and preserve both journals. Never
  resubmit an uncertain Job to finish a partial assignment.

#### Carry the saved business to the call

1. Read the exact Start revision for the authenticated operator. In the
   private review environment run [proposeVisitPlan](development-visit-plan.js)
   with the frozen project, operator and revision selector, approved origin,
   owner and unbound route, restricted visit auditor, protected key, clock
   and timeout. The route must already be within its review window. Use
   the actual reviewed caller and line. Never select the newest business.
2. Confirm the returned selector and single profile against the saved
   details and the reviewed caller. The preset supplies the explicit trade,
   even for plumbing. A legacy catalog key cannot stand in for this key.
   Preserve this exact selector and plan for the private voice, receipt
   and display settings. Keep them out of links, prompts and logs.
3. Obtain separate approval for that visit key and revision. The proposal
   cannot authorize itself. The assignment Job uses the original three-field
   selector and separate key. It rebuilds the plan, checks the independent
   approval and reads the same revision again before carrier review. Budget
   for these additional reads. Stop, expiry, replacement or a mismatch
   must leave the call unassigned.
4. Give each new visit its own approved Job names, identities and windows.
   A warm instance can accept the next visit. Replaying a prior Job ID,
   revision or key is refused. Local replay tracking is bounded and holds
   at capacity. A restart still requires the original durable claims.
   Before release, check two different businesses on the same installation,
   a late event from the first and a lost response. Verify independent
   storage and actual iPad readback for each.
5. If the linked operator still shows no assignment, tap **Check assignment**
   on Request. This reads the original Start revision in the same browser.
   It cannot start a visit, assign a line or submit a Job. Stop the visit,
   replace it or let it expire and confirm that reopening the old link
   cannot show another business. The practice package has no such control.
6. On the iPad, open Clean display. A signed demo observation should show
   the Sylvara mailbox time separately from office receipt, acknowledgment
   and follow-up. After Back restores a cleared, settled Request, use
   **Open Prepare**. It must not repeat a mailbox check or display cached
   details. Stop the first visit before preparing the second.

The [assignment package](../scripts/build-demo-job.py) builds an isolated
library with `assignment_host_files()`. Its entry point has no HTTP handler,
call command transport or Mail sender. Keep the host disabled until a
reviewer verifies the effective permissions of a separate
[Catalyst connection](https://docs.catalyst.zoho.com/en/cloud-scale/help/connections/establish-custom-connection/).
For [Telnyx scoped keys](https://developers.telnyx.com/docs/iam/credentials/scoped-keys),
verify enforcement for the organization. A scope label alone cannot do this.

For that connection use the [private inventory reader](development-assignment-inventory.js).
Freeze the account reference, approval reader and grant in `telnyx.readback`.
Pin the Development SDK app, connection name, expiry and digest of the
credential bound to this account and project. The independent approval
must identify the same inventory permission, operator, visit and revision.
Never supply a credential through a visit. On rotation, withdraw the
approval and review a fresh binding.

Allow one SDK credential lookup per approved group of reads. The SDK can
repeat its own Catalyst lookup on network loss. The reader never retries a
Telnyx request or follows a redirect. Time spent checking the host and
loading credentials counts against the same deadline as the reads.
Exercise a delayed lookup and confirm zero outgoing Telnyx requests.
If the deadline expires after dispatch, discard the late results.

Verify the dedicated number, voice and voicemail settings, application,
notice, assistant, exact version and traffic distribution before inserting
the link and again before publishing its preparation time. Each pass
requires eight base GETs plus the [default checks](#assistant-defaults)
when explicitly approved. Check the original grant across both
writes and read the operator journal after checking the grant. A completed
replay verifies the route again without creating another link. Test a Stop
during approval, a withdrawn grant, number forwarding and missing evidence
after the first insert. Leave a partial assignment held for review.
Withdraw the private binding to stop new assignments. Preserve all claims.

For a [named WAV or MP3 notice](https://developers.telnyx.com/api-reference/call-commands/play-audio-url),
require the approved media name and an explicit non-overlay flag on both
[playback start](https://developers.telnyx.com/api-reference/callbacks/call-playback-started)
and completion, including after restart. Hold the call if either is absent.
Verify actual playback, rejection of early digits, media isolation and the
effective assistant version separately before enabling telephone access.

Invoke the returned `bind()` with no arguments. A successful result means
the reviewed visit link and preparation time have been independently
read back. Call admission still requires the original approval, verified
route, fresh consent and exclusive call ownership. This source has no
registered endpoint or schedule. It needs no local ledger, telephone
commands, intake tool or Mail submission permission. Do not deploy it
as part of the operator client. Verify the actual host and separate
reader and writer grants before any Development trial.

In the existing full worker with `telnyx.catalyst`, the host calls
`tablet.bind({ projectId, operator, revision }, visitKey)`. Use the exact
approved revision and the key of the reviewed route. Supply two distinct
SDK clients with frozen Development configurations. The host reads the
company from the active operator journal and checks it against the selected
profile, approval and carrier route. No local preparation session is needed.
Only after independent assignment readback can it record the encrypted
preparation time. A completed replay preserves that time. A partial record
or a previously assigned call requires reconciliation.

For an isolated check, start one fictional visit in the authenticated
operator with no local session. Verify the exact link on a fresh worker
after a lost insert reply. Verify that a different revision, a changed
company and a stopped visit cannot bind. Stop the visit and disconnect the
private host on any discrepancy. Keep the original records for review.
The installed standalone operator does not expose or invoke this binder.

The coupled runtime checks the approved assignment before answering, before
assistant admission, on watchdog reviews and before mail dispatch. Stop before
answer prevents the call. Stop after admission permits private settlement of
an existing request without a new send. This requires a coupled host. A browser
cannot terminate a physical call by itself.

For a shared worker, verify the request and reserve notification ownership
before the last assignment decision that can settle the request privately.
If approval is lost or unreadable there, leave the reservation spent. No
local send attempt or shared mail progress is recorded. After recording a
send attempt, recheck tablet approval, final callback, notification owner,
carrier, shared veto and current tablet journal. A stop at that point can
leave an attempt without an outcome. A later stop cannot recall a message
already in flight.

Independent reads cannot prove all of these facts at one instant. A change
after the last read may escape detection. Before native use, qualify a
provider-side immutable final confirmation receipt bound to the admitted
call, corrected number and confirmation time. A current tablet result and
alias arrival each require a fresh match to the stored request. If a later
read disagrees, preserve historical delivery evidence and withhold the
current result. Never resend to resolve a disagreement.

For an isolated test, withdraw the assignment after request storage and
restore access before redelivering the same terminal event to a fresh worker.
Also race a second worker against a denied winner. Verify one request, one
spent reservation and no dispatch, acceptance or receipt. Repeat with
route withdrawal during reservation and an operator stop during the last
shared read. A reservation alone cannot establish delivery. Preserve the
records for review. Do not
clear a reservation to retry. Disable the worker on an unexpected send.

The authenticated operator can consume the private `readResult` function.
It rechecks approval, the call index, consent, terminal facts, the persisted
request and available Mail evidence, then checks the operator revision again.
Ordinary reads verify stored evidence without reserving a Mail check.
The reader cannot send or acknowledge. The original send observation and time
commit together before independent audit so delayed readback cannot reset them.
The standalone Development entry deliberately has no telephone reader. The
integrated path is exercised with synthetic fixtures until a qualified shared
telephone journal, approval source and provider route exist.

On an unassigned visit, Clean display shows **Practice setup only**. No
synthetic proof can populate that visit. With an approved linked reader,
**Check for request** reopens the verified request as soon as it exists.
The inbox can still show **Unverified**. Only **Check inbox receipt** can
reserve a fresh Mail lookup. That button submits a same-origin POST with
a separate proof for the original browser, operator, visit and assignment.
After the check, a 303 redirects to the same visit's stored request.
Reload, Clean display, Operations and a return from a hidden tab check
stored evidence only. There is no automatic polling or resend. A verified receipt
removes the inbox action. The check window ends 60 seconds after the
original notification claim. During the last ten seconds a pending view
reads the sealed reservations to check whether another attempt would fit.
This keeps a spent final slot closed across redirects and restarts.
After that deadline a new worker can still
show a stored receipt. If none exists, the operator sees a manual review
warning and no inbox action. Do not resend. Office acknowledgment remains
independent.

For linked visits the [receipt budget](receipt-budget.js) lives in the
same effects table as the original notification. The private reader defaults
to stored evidence. Only the operator's verified receipt POST can pass
`checkInbox = true` as the fourth argument to `readResult`. Never take that
flag from a browser field. Each check requires one unique, sealed
`inbox_check` row and independent ownership readback. Across workers,
allow at most 12 checks. Leave five seconds after the previous worker's
latest allowed start. The original deadline can therefore allow fewer
checks. Each check can involve multiple Mail API requests. A failed read
uses its reservation. Missing, conflicting or ambiguous evidence never
authorizes a second lookup in the same slot.

Recheck the route, consent, approval, current visit and stop state after
reservation. If a peer already persisted receipt progress, reload it on
the next authenticated view. A receipt digest alone still needs independent
proof. A surviving reservation also blocks a replacement send claim.
The standalone rehearsal keeps its local counter and cannot acquire a
linked check.

### Private linked operator

#### Managed read access for one visit

The [inventory client](development-telnyx-inventory.js) supports a separate
managed Development connection for each of the voice worker, arrival
listener and linked display. Pass a frozen `telnyx.readback` containing
`accountRef`, `selector`, `grant`, `readApproval` and `readAccess`. Freeze
the project, operator, revision and visit key in the selector. The grant
pins the private SDK app, connection name, expiry and credential digest.
Each purpose requires independent review of the effective account scope.
Never use the command credential as a reader.

| Purpose | Authorized evidence beyond the approved route checks |
| --- | --- |
| `development_voice_v04` | Indexed conversation, dedicated application active calls and the verified leg |
| `development_alias_v04` | Indexed conversation for the signed arrival |
| `development_receipt_v04` | Indexed conversation for the authenticated display |

The independent route decision must include the exact inventory binding.
For a single additional GET, `readAccess` must resolve the protected
resource digest against the authorized application or verified call
index. Require one current decision for that purpose, inventory, visit
and resource with a finite expiry. Never issue a decision by copying the
request. Read the same decision before and after credential lookup and
after receiving the complete response. Keep inspection and disconnect
permission available during containment even after route withdrawal.
The practice operator has no inventory client.

At the [assistant start boundary](https://developers.telnyx.com/api-reference/call-commands/start-ai-assistant),
verify that the current and pinned assistant agree on speech, tools,
privacy and telephone behavior. Hold an [asynchronous intake tool](https://developers.telnyx.com/docs/inference/ai-assistants/async-tools).
The matching reads cannot lock a mutable release. Require separate proof
of which version can start before admitting a call.

Test withdrawal during login and response delivery. A partial response,
changed release or elapsed deadline must withhold the request. After a
restart, verify a stopped visit can only end its original leg. Withdraw
the new read bindings on drift and retain the previous practice install.

#### Connecting the display

The [linked entry](development-linked-operator-entry.js) is an optional
Development build of the same authenticated `demo_operator` function.
Keep `--operator` as the independent practice build and retain its verified
archive for rollback. The linked build needs a separately reviewed private
host. No active host, account grant, call or Mail evidence is supplied here.

1. Qualify a dedicated read-only Telnyx connection and independent readers
   for the operator journal and call effects. Verify actual access and
   separation from writers. When SDK credentials are exposed, they must
   be distinct strict-user credentials. Privately confirm the underlying
   principals and effective permissions even for custom readers.
   The SDK uses project admin scope for managed
   connection access. Filtering the response cannot prove restricted access.
2. Stage only the reviewed host source at
   `.codex-tmp/linked-operator/private-display-host.js` under the repository
   root. Keep credentials, plans and other private settings in protected
   runtime storage outside the package. The host exports a frozen object
   with one method, `resolveReader(selector, signal)`. It receives only the
   current project, operator, revision and visit key after authentication
   and a telephone assignment lookup. Honor cancellation. Resolve against
   an independent decision. Never construct an approval from the selector.
3. Return a frozen object containing `enabled`, `timeoutMs`, `keySecret`,
   `eventSecret`, `plans` (one approved catalog entry), `readConfirmation`,
   the reader-only alias `mail` settings, `effectAuditor` and frozen `telnyx`
   settings. Use the managed grant format above with frozen `readback`,
   selector and grant. Omit `grant.app` and `telnyx.effects`. The entry adds
   the SDK connection client and writer-free alias store. The independent
   host must supply the tablet auditor, current tablet and route approvals,
   conversation access decision, consent history, handling version and
   duration evidence, and final callback confirmation. Missing or withdrawn
   evidence must withhold the result.
4. Use `python -B scripts/build-demo-job.py --linked-operator --revision <reviewed-commit> --binding <private-json> --output <private-zip>`
   from the runtime directory. Use the full lowercase commit reviewed for
   the workers. All linked variants check the current checkout, packaged
   source, builder and SDK lock against it. The saved Lead build checks
   the original shared Form 1 validator and the one relocated import.
   Keep this build revision separate from the visit revision. The practice
   `--operator` command is unchanged. For telephone results alone supply exactly
   `operator` (the existing
   operator binding) and `hostSha256` (the independently reviewed lowercase
   SHA-256 of the exact host bytes). Use a new output path in `.codex-tmp`.
   The builder requires the matching file and checks syntax without running
   it. Inspect the full assembly and attest the host separately. A matching
   digest establishes file identity only.
5. Before installation, verify that a missing host, mismatched digest
   or changed source prevents packaging. If any check fails, retain the
   existing practice app and rebuild from the reviewed commit. In isolated
   Development check signed-out denial,
   an unassigned practice visit, a linked call and an expired reader on a
   cold worker. An unavailable reader must hide the clean result and leave
   authenticated **Stop** available. Reopen the old display after Stop and
   confirm that it shows no business details.

#### Optional saved Lead on the same operator

For a synthetic Development visit, add `savedLead` to that private
binding. Put a separately reviewed `private-lead-host.js` beside the
display host. For saved Lead review alone supply three lowercase SHA-256 digests.
`hostSha256` identifies the Lead host bytes. `receiptKeySha256` and
`eventKeySha256` identify the display reader's two high-entropy secrets
encoded as UTF-8. Use separate keys for the Lead, claim and selection.
Keep the binding, hosts, digests and output under the private build root.

The frozen Lead host exports only `resolveSelection(scope, signal, predecessor)`.
Return a frozen data object with `enabled`, `review`, `authorize`, `read`,
`audit`, `auditor`, `keySecret`, `claimKey`, `selectionKey` and `timeoutMs`.
Verify two independent read-only CRM sandbox readers, the earlier signed
browser selection and the independent decision reader before use. The entry
provides the Development claim writer. This saved-only profile cannot issue
a selection, change CRM data or grant Form 1 access. Use the saved corrections
from CRM. Omit both `launch.form1` and `savedLead.form1HostSha256`.

Check Review, Prepare and Start on the same iPad after a cold restart.
A replaced record or expired selection must block linked Start. Disable the
Lead reader after Start and verify that Request and Stop still work without
it. For rollback close the visit and restore the reviewed practice archive.
Retain the original claims and recheck the active deployment.

##### Assisted Form 1 after a saved visit

This separate opt-in uses the [same saved Lead checks](#continue-to-form-1-from-the-same-saved-lead).
It needs a reviewed private bridge and separate Development worker. No bridge,
issuer, hosted approval or CRM write authority ships in this repository's
operator source. Leave the practice installation unchanged during qualification.

1. Stage `private-form1-host.js` alongside the two private hosts. Add its
   distinct lowercase SHA-256 digest as `savedLead.form1HostSha256`. Export a
   frozen data object with only `enabled: true`, `accessPage`, `readApproval`,
   `issueOrResume` and `verifyIssued`. Use the exact previously approved
   Development access page. Keep all three capabilities distinct. The bridge
   must be inert on load. It receives no HTTP request or Catalyst client.
   Only the private worker can issue a session. No SDK or worker imports,
   raw credentials, generic Issue endpoint or browser-selected destination.
2. Before reserving the selection, set the launch's `form1.destinationDigest`
   to the digest of that access page. Set `form1.approvalId` using
   `assistedApprovalId(launch, savedLead.form1HostSha256)` from
   [the linked operator](development-linked-operator.js). This commits the
   original browser, launch and destination to this bridge across restarts.
   It grants no approval. Require the separate signed-off visit decision
   after Start. Changing the bridge requires a new review and selection.
3. For Request and Continue, resolve the same selection by the original
   predecessor. The current revision must match the active visit. Opening
   Request can check eligibility only. Verify Clean display and Stop skip
   the bridge. Test with a fresh synthetic approval, reloading the worker
   between Start and Continue. Check one intake ID, one session and the same
   Lead in the private readback. Confirm a changed bridge, withdrawn approval,
   stale Lead or Stop prevents disclosure. Drop an issue response and verify
   no second write or link on retry. Reconcile the original claims privately.
4. Disable the bridge on any discrepancy. Stop the visit and restore the prior
   package. Never retrofit the saved-only profile or replay a spent attempt.

#### Linked display and Mail readers

With a managed grant bound to one visit, [the private reader](tablet-binding.js)
requests the two newest visit revisions and creation times, the selected
Start and assignment, then the identifiers for any successor or competing
owner. Another business's details never belong in the latest-visit check.
The first Start must point to the original empty journal. Later Starts
must follow the exact previous revision. Hold a tie, a different head,
another column, a missing row or a Stop. Keep the authenticated operator's
own session and Stop checks. Projection limits the data requested by this
code. Verify the reader's effective permissions separately.

Before an assignment exists, restrict the private worker to the selected
Start. Keep the separate assignment lookup and original write checks.
Repeat with a new Start during approval and with access withdrawn between
lookups. Require no new link, progress or read of the next business.

For a signed hangup that arrives before final intake, require the same
call, current consent and an unclaimed request. Check any available
confirmation and conversation evidence. A pending result may be refreshed
without acquiring the request or notifying anyone. Hold conflicting,
revoked or consumed evidence. After a switch to another business, deliver
a delayed arrival for the first visit. Expect no disclosure or new effect.

For the demo alias, a trusted Development host calls
`createDevelopmentLinkedOperator(reader)` from the
[linked operator](development-linked-operator.js). Supply only the reviewed
reader settings described below, including a writer-free
`createAliasEffects` store and the independent auditor. Keep the reader
disabled until its private inputs are qualified. The factory returns no
handler when disabled. Never load settings from a request. Use the default
Catalyst transport on the host. The optional transport argument is for
isolated tests.

For a managed alias display, supply `telnyx.readback` with the approved
`connection`, `accountRef` and independent `readApproval`. Supply the
protected index key and `readEvidence` in `telnyx.callIndex`. Omit
`readRoute`, `callIndex.get`, watchdog and commands. The reader requires
a distinct `development_receipt_v04` approval. It uses the same bounded
GET checks as the worker for the approved route resources and the indexed
conversation. It cannot inspect other calls. Keep independent consent,
tablet approval, version evidence and final confirmation readers.
The signed arrival listener and inbox reconciler cannot use this grant.

The [signed arrival receiver](development-receipt-reader.js) can use its
own managed read-only Telnyx connection with `development_alias_v04`
approval. Supply the same fixed route and conversation lookup interface
as the display, with a separate Mail key reader and the restricted arrival
store. Verify the signed Mail event before any carrier lookup. The listener
rechecks its original grant and the active visit before recording the
arrival and verifies them again after readback. It has no call command,
Mail send or inbox read authority. Keep it uninstalled until the Mail
registration, limited payload and signing key handling are qualified.

The [private arrival host](development-alias-host.js) is packaged by
`alias_host_files()` in the [builder](../scripts/build-demo-job.py).
The library excludes the [separate entry and binding](#assemble-separate-development-functions). Keep enrollment
withdrawn before reusing the same reviewed path. A private host calls
`createDevelopmentAliasHost({ settings, qualification, writer, auditor })`.
Pass the managed receiver settings above without `telnyx.effects`, the
closed challenge qualification, a `writer` containing `app` and `projectId`,
and an independent `auditor` for `DemoVoiceEffectsV1`. The listener's
`settings.telnyx.tablet.auditor` needs both `DemoMailEnrollmentV1` and
`DemoOperatorEventsV1` to read the closed proof and the associated visit.
Keep the enrollment grant off the display. Verify actual permissions and
separate identities in Development before use.

The library creates the arrival-only store. When the SDK first reads
the request body after sign-in, the receiver rechecks the original
deadline, cancellation and locally visible approval. This check makes
no remote request. A concurrent Stop may become visible only during
the independent check after insertion. Hold the observation if that
check fails. Use the default Catalyst transport. To
contain a failure, withdraw the callback, preserve the original arrival
and leave the private operator on its previous approved configuration.

In Development, test one approved arrival followed by a duplicate and a
cold iPad read. Require one arrival record, no additional notification,
and only the **Received by Sylvara** indicator. Test Stop, withdrawal and
grant replacement before storage. If authority changes after insertion,
hold the result and reconcile the original record without another send.
The indicator does not establish independent mailbox delivery or human
acknowledgment.

Operations shows **Hang-up to demo mailbox** from the signed hang-up event
time to the Mail arrival timestamp. A slow handoff can exceed the 60-second
target even when Mail arrives within the window measured from the claim.
Check both provider clocks and timestamp units in the isolated test. A
later page refresh must preserve the original interval. Keep the measurement
off the prospect display and separate from independent inbox timing.

During isolated acceptance, withdraw the route approval while conversation
evidence is loading. The reader compares the original approval again
without repeating the provider reads. Separately revoke the connection
during the last visit lookup. Both tests must hide the request. Test a shorter route
approval and a shorter connection lifetime separately. The earlier limit
must clear both waiting and result views. Test a second visit and a cold
reader, then confirm the operator can still stop the original visit if
the lookup fails. Revert to the practice package to withdraw linked access.

Start and Stop keep their existing visit permissions. The tablet cannot
assign a call, start a conversation, send mail, query an inbox or record a
human action. The separate signed receiver owns the demo arrival record.
Refresh the waiting link after the call and reopen Clean display after
that observation. Verify the final corrected callback and **Received by
Sylvara** label. Stop the visit and verify that both links hide the request.

Run `python -B scripts/test_build_demo_job.py` from the runtime directory.
The package test loads the isolated library and opens a disposable receipt
view from the reviewed schema. The shared replay code also imports
producer modules. Keep the corresponding command and send credentials
out of this host. The library alone has no deployment target. Only the
opt-in build above adds the linked operator entry. Before a linked
deployment, qualify the actual private host, independent evidence sources,
exact package and cold lookup time. Retain the verified practice archive
for rollback.

The [private Development reader](development-receipt-reader.js) supplies
`readResult` only to an authenticated host. Leave it disabled in the
standalone operator package. Require a reviewed Development binding, the
approved plans, original submission timeout, Catalyst effect store and
independent read access to the route, consent, conversation, confirmation
and restricted mailbox. Keep sender credentials, telephone commands,
assignment writes and office actions out of the reader. The host must
enforce these access limits independently of the code.

Each lookup reconstructs a disposable in-memory SQLite view from the
original records, then closes it even on error. Verify Node SQLite support,
include the matching schema and measure cold startup before deployment.
Recover the approved name, hours, service selection and territory from
the current visit before checking its telephone key. One catalog may
support multiple visits. Its default key cannot identify a personalized
visit. Require exactly one matching selection and then verify the original
assignment seal and approval independently.
Only the durable check reservation, verified inbox effect and encrypted
receipt checkpoint may be written. Withdrawing access mid-scan leaves any
issued reservation spent. Stop at the earlier telephone deadline, even if
the visit is still visible. Recheck the same assignment after the lookup
before showing a result or a waiting action.

The private reader returns the verified visit `revision` and the sealed
telephone deadline `linkedUntil` in milliseconds, including when
`request` is `null`. Hold any undated result. Check the deadline again
after journal readback and before an office lookup. The linked Request,
clean display and Operations views deduct page load time from the remaining
window. During Development acceptance, let that shorter window close with
those pages open. Confirm that linked details and refresh actions disappear
and the original setup remains stoppable from Prepare.

The operator limits each linked lookup to 4.5 seconds. For the separate
office lookup, use the shorter remaining telephone lifetime when applicable.
Check the active assignment after the final journal read and before each
office write. If the window closes after a write, preserve it for independent
reconciliation. Measure the whole page separately.
Propagate its signal through any host wrapper. The inbox and office adapters
receive a combined signal for that lookup and the shorter transport timeout.
This deadline never changes the time allowed for the original submission.
An expired lookup cannot start another reservation or save a late observation.
An insert already issued may finish. Read back its outcome and keep its slot
spent. A timeout never confirms delivery or office action.

During hosted acceptance, open the request, Clean display and Operations
while delivery is pending. Reopen the original waiting link. Verify that
the same confirmed request appears without a mailbox call or reservation.
After a missing receipt, reload the redirected page once another slot is
available. Check that no slot was spent. A cross-origin POST must be denied.
Run two authorized **Check inbox receipt** actions together.
Verify one winner, one lookup and no extra message. Check withdrawal
during reservation, a lost insert reply, an incomplete chain, the cutoff
and a new worker reading a previously verified receipt. Check the request
and effect rows independently. Disconnect the reader on discrepancy.
Keep existing rows and review the original message manually.

During acceptance, open one check in a second browser and repeat after
changing the visit. Each must refuse the old link without displaying either
business. Stop during a pending read and confirm the same containment.
Repeat with an alternate approved name and hours and a subset of services
and ZIP codes. Verify the same company in the greeting, notification and
reopened result. A different permitted subset must fail on that same link.
Keep the clean display free of controls. To roll back, restore only the
prior operator package and retain the original visit and storage history.

For a hosted check, open two authenticated Prepare tabs on the same inactive
revision. Start a fictional visit in one. The other must refuse its old form.
Verify one stored successor and an unassigned Request, then stop once and
check the original display closes. This checks stale actions only. Test
simultaneous claims separately on the actual business operation.

### Where onboarding begins

The tablet has no authority to create a CRM record, issue a form, sign a customer up or activate service. For a contractor who chooses to proceed, follow [assisted Route A](../../../zoho-crm/free-revenue-leak-test/entry-routes.md). An operator signs in to the tablet. An authorized representative verifies their own contact and signs Form 2. A future [customer portal](../../../zoho-creator/client-portal/NATIVE-INTEGRATION.md) must independently qualify the external identity and company permissions. Never invite prospects to the operator app.

During Development acceptance, an acknowledged Stop received a larger row identifier than the next Start. The second visit was stored even though the first readback reported an unconfirmed action. Never sort visits by identifier or submit again on that basis. The operator seeds its lookup by creation time and follows the unique predecessor links. A conflict or an incomplete lookup leaves the result on hold. Independently reconcile the original revision before further action.

### Install and recover

1. Verify the isolated Development project, runtime, project domain and the exact historical request. Keep the original proof job closed. Restrict both tables to administrator select and insert with no direct App User rights. On `DemoOperatorEventsV1` require unique varchar(64) columns `OPERATION_KEY` and `REVISION_KEY`, varchar(64) `EVENT_KIND`, and encrypted text `CONTENT` up to 10,000 characters. Require each field and disable search indexing.
2. Build from the runtime with Node 24.22.1 or newer patched 24.x, the pinned offline npm cache and `python -B scripts/build-demo-job.py --operator --binding <private-json> --output <unused-private-zip>`. Store the files in the ignored repository-local private directory. Bind only `origin`, `operatorDigest` (SHA-256 of the lowercase owner email), `requestId`, `requestOwner` and the original `job` binding. The job timestamp identifies previously stored evidence. It never renews the job. Review the manifest and deploy only the operator Advanced I/O function to Development.
3. Verify signed-out denial, then use a confirmed App User on the iPad. Prepare A, refresh, inspect the historical proof, return to the empty current request, stop A, prepare B, submit a stale form from A and check expiry. Read back the winning revisions independently. Record three setup times on the device. Check the signed-out and expired cases again before any supervised demo.
4. For containment, restrict the operator function and suspend operator access. Preserve the journal and both proofs. Restore only a reviewed Development artifact, recheck permissions, and verify signed-out denial before resuming. Never replay a submission to resolve uncertainty.

### Mail and evidence

The [private Mail worker](development-mail.js) is excluded from the tablet package.
Use [Catalyst Mail](https://docs.catalyst.zoho.com/en/cloud-scale/help/mail/introduction/)
for transactional submission. The [Zoho Mail policy](https://www.zoho.com/mail/help/usage-policy.html)
excludes automated and transactional sending. Zoho Mail serves as the independent
inbox reader. Never redirect the transport through a mailbox API or its SMTP server.
The separate historical self-check is spent.

An [email alias](https://www.zoho.com/mail/help/adminconsole/user-settings.html#email-alias)
can be reviewed as a sender address. Two aliases of one mailbox cannot
prove independent receipt. The [shared mailbox detail API](https://www.zoho.com/mail/help/api/v2/get-a-message.html)
documents a preview and message creation time. Neither establishes the
full body and arrival time required by this reader. Do not use a group
identifier as a personal account ID or expose an operator inbox to the app.

#### Demo alias arrival

For an internal demonstration, **Received by Sylvara** means Zoho Mail
reported matching metadata at the designated alias. It cannot establish
the message body, an independent recipient, forwarding controls, office
acknowledgment, follow-up or customer delivery. Keep those proofs separate.
The historical self-check and Form 2 do not use this flow.

1. Verify the Development project, sender grant, approved sole recipient,
   alias ownership, isolation from other workflows and costs. Use a fresh
   visit. The [send-only adapter](zoho-mail.js) requires explicit
   `enabled` and `aliasOnly` with no audit client or inbox IDs. Pass its
   capabilities to the dedicated Telnyx worker without any reader. The
   release binding prevents switching an existing visit between modes.
   The private tablet uses `readerOnly` and `aliasOnly` with the same
   reviewed sender and destination. It reads the stored result only.

   For a private Development worker use the [single-visit sender](development-mail-transport.js)
   with an independently reviewed, frozen approval valid for up to 15 minutes.
   Pin the US project, organization, managed connection, sole email creation
   scope, verified sender and domain, recipient and exact visit. Only the
   winning worker may submit. After resolving the connection, recheck the
   final callback confirmation, winner, current route, sensitive intake status,
   tablet assignment, request and expiry before one
   [Catalyst Mail request](https://docs.catalyst.zoho.com/en/api/code-reference/cloud-scale/mail/send-email/).
   These reads cannot withdraw a request already in flight. Hold an uncertain
   outcome for independent review. Do not retry it. Acceptance proves no
   inbox delivery. Keep the sender out of the tablet and no-send Job.
   No deployed worker uses this transport. A test message requires separate
   authorization and a verified receiving path.

   During isolated acceptance, change the independently confirmed number or
   confirmation time while checking the visit, storing the request and resolving
   the Mail connection. Require the same admission, final number, time and
   confirmation status before dispatch. A missing observation before the claim
   can recover on exact redelivery. A changed observation must hold the request.
   Once a claim exists, a fresh worker may read it but cannot send again.
   Verify these checks within the original deadlines on the installed worker.
2. Keep the [callback](alias-webhook.js) off until there is an isolated
   Development handler and approved one-time enrollment. [Zoho Mail](https://www.zoho.com/mail/help/dev-platform/webhook.html)
   expects HTTP 200 when saving a rule and sends the signing key on the first
   request. The delivery handler rejects that request. Do not point a new
   rule directly at it. Establish key custody separately with a time-limited
   enrollment path, independent operator verification and protected storage.
   Never put the key in logs, source, a URL or the effects table. A setup
   request must never count as a delivery or replace a previously pinned key.
3. In the outgoing rule require **All conditions**. Use exact **Delivered To**
   and **From** aliases plus **Subject begins with** the demo request prefix.
   Require **Limited Data List**. Independently read back the saved rule.
   The exact field types and timestamp semantics are unverified.
   Qualify [the candidate parser](alias-event.js) against a separately approved
   synthetic message before enabling the display. A full event, unrelated
   mail, unsigned data or a conflicting timestamp must leave the request held.
   Compare the raw types and ordering with the independently observed receipt.
   [Folder metadata](https://www.zoho.com/mail/help/api/get-emails-list.html)
   and [webhook data](https://www.zoho.com/mail/help/dev-platform/webhook.html)
   are separate contracts. Never infer a time zone correction from an offset
   or replace a missing receipt with a send time.

   For regular demo sends, a [whole-second date](https://www.rfc-editor.org/rfc/rfc5322#section-3.3)
   could otherwise precede a claim made partway through that second.
   After credential lookup the sender waits only until the first whole
   second at or after the claim, inside the original deadline. It then
   verifies the winner and checks for Stop again. During approved testing,
   compare the original claim with the signed send and arrival times.
   Stop during the wait and confirm zero sends. If the deadline is too
   short or the clock stalls, reconcile the spent claim without retrying.

4. The isolated listener checks the original signed bytes, replays the
   current linked visit and requires the original send winner. Store one
   sealed arrival time under that claim. A fresh operator view may show
   **Received by Sylvara** and **Demo mailbox only**. Confirm a reload,
   competing delivery, lost response and a second business cannot change
   the first observation or cause a new submission. Stop or expiry must
   remove the display. On drift disable the rule and receiver, preserve
   the evidence and reconcile manually. Never replay a send.

   The alias receiver accepts observations through 60 seconds after the
   original notification claim. On a fresh view after that deadline, an
   empty verified lookup shows **Demo mailbox window closed** and removes
   **Check for update**. Review the original message without resending.
   An unreadable record stays on hold. A later view can still show a timely
   stored observation. Independent inbox receipt and office acknowledgment
   remain unverified.

   Pause the sender after the request is stored and before it claims
   the notification. Open **Request** from a fresh session for that visit.
   A confirmed request for internal review should show **On hold** and
   **Check for update**. This reads stored status only. Let the original
   sender finish, then verify one request, one send and the matching
   arrival. Reopen the old link after changing visits. It must show
   neither company's details. Check that Clean display has no controls.

##### One-time Mail enrollment

The [registration handler](alias-enrollment.js) is a separate, disabled
build. The [package tool](../scripts/build-demo-job.py) accepts
`--enrollment` with a private binding. Use the exact Development project
and origin, a new random enrollment identifier, the digest of the reviewed
rule, an absolute window of at most five minutes and a public RSA-3072
wrapping key. Keep the private key outside the function and repository.
Deploy no handler until custody, header forwarding, log redaction,
request limits, callback access and immediate withdrawal have been proven.

For enrollment and the verification message, qualify the
[Catalyst context](development-invocation.js) on the target runtime.
Require the original stream and unambiguous platform headers. Only
the frozen Catalyst header subset goes to SDK initialization. In a
controlled test, verify no Mail header or body reaches the initializer
and no conflicting context opens a session or writes a row. Keep the
rule disabled on any mismatch. A successful SDK check cannot establish
the origin of the first signing key.

Keep signing material out of [function environment variables](https://docs.catalyst.zoho.com/en/getting-started/secure-practices/).
Collaborators can read those values through the console or API. A
send-only connection supplies no authority to retrieve a webhook key.

Require a separate restricted `DemoMailEnrollmentV1` with unique
`OPERATION_KEY` (64 characters), `OWNER` (64 characters) and encrypted
`CONTENT` (text, no search). Verify absence for this slot independently.
Only a single wrapped candidate with matching owner and readback can
acknowledge setup. The first packet can demonstrate internal consistency
only. An unrelated sender could occupy the slot. On a timeout or conflict
close the receiver, inspect the exact slot and hold for reconciliation.
Do not extend the window, overwrite the slot or automatically retry.

Before trusting any candidate, withdraw enrollment, independently verify
the rule in the correct account and prove an unpredictable test message
under separate authorization. Verify the untouched body bytes used for
the signature and the limited event schema without retaining message data.
Keep delivery disabled until these checks and protected key installation
pass. The tablet uses `createAliasEffects` without a writer. The listener
can record only an arrival for the original request. Neither can submit.

#### Verify the enrolled alias

The restricted Development table was verified empty after creation.
All three columns are required. Only the operation key is unique.
App administrators can select and insert. App users have no access.
To contain an uncertain setup, leave the rows intact and withdraw the
handler. Never extend the window or clear a claim for a retry.

1. After the enrollment window closes, verify that the enrollment handler
   is withdrawn. Read back the exact saved Mail rule, aliases and limited
   fields independently. For the manual path query registration and
   proof with room for a third row. For the automated path use the
   [independent reader](alias-readback.js) below. Both paths require
   exactly one wrapped registration before any challenge.
2. Run [the private review](alias-review.js) outside Catalyst. Supply the
   original enrollment binding, complete rows, observed rule digest, pinned
   RSA private key object, two addresses and a fresh disposable copy of an
   independent proof key. Choose a future window of at most 60 seconds.
   The result pins a new random challenge to that registration. Protect the
   binding and subject until the test. The review does not install keys.
   For a separately approved automated test, use `reviewAliasChallengeSend`
   in place of the ordinary review. Align the start to a whole UTC second
   so a second-resolution send time can still fall inside the window.
   Supply a separate sender key and verify the US Development organization,
   connection, sole email creation scope, built-in service, domain, sender
   and zero retries. Pass only the resulting binding to the receiver.
3. The [challenge handler](alias-challenge.js) is source only and disabled
   by default. Its protected reader must honor the abort signal and
   supply fresh signing and proof key buffers and the reviewed addresses. Keep
   private keys out of the package, console settings, logs and browser.
   Only the separate `demo_mail_challenge` build includes the receiver.
   The sender and reviewer stay separate. Do not install
   the callback until key custody, withdrawal and request protection pass.
4. With separate test authority, send once to the controlled alias in that
   window. Use the existing demo subject prefix and the exact result of
   `challengeReference(binding)`. The callback checks the signed bytes,
   address pair, reference, time and stored registration before attempting
   one insert. The proof contains no message, address or signing key.
   The [private challenge sender](alias-challenge-send.js) is excluded from
   every deployment package. A dedicated host can use
   `createDevelopmentChallengeSender` from the [Mail transport](development-mail-transport.js)
   with the frozen approval and binding, sender key, strict Development app,
   separate auditor, clock and timeout. Explicitly enable only the alias
   role. Call the returned function once without arguments. The claim
   belongs to the enrollment, even if someone prepares a different challenge.
   After credential lookup the sender must see that same claim and original
   registration and no proof. A missing reply may still mean the message
   was sent. Keep the claim, disable the sender and reconcile without retry.
   Never send a second message manually.
5. Withdraw the handler and independently read both slots again. Verify
   one inbox copy with the original sender, delivered alias and exact
   challenge subject. Take `challengeReceivedTime` from the independent
   [Mail folder result](https://www.zoho.com/mail/help/api/get-emails-list.html)
   as the original 13-digit `receivedTime` string. Never derive it from
   the callback, sender date or a timezone correction. Keep mailbox
   credentials out of the application.
   Run `verifyChallengeProof` with that string, the original binding,
   complete rows and fresh disposable candidate buffers. The second
   proof format binds the exact millisecond from the signed event.
   A previous proof or a one-millisecond difference holds the check.
   Missing, extra, conflicting or
   unverifiable evidence keeps delivery disabled. Reconcile any uncertainty
   without resending. Even a valid proof only qualifies this test. A demo
   arrival still needs the original visit, request and send claim.
   For the automated path, also run `verifyAliasChallengeArrival` after
   expiry. Independently select only the registration, sender claim and
   signed proof keys with a limit of four. Require three distinct matching
   records, the original approval and binding, sender key, verified rule
   digest, the same independent receipt time and fresh disposable candidate
   keys. Check the proof against
   just its two original records. A signed arrival can resolve whether the
   test reached the alias even if submission status remains uncertain.
   Keep delivery off if the limited payload or timestamp order is unclear.

#### Diagnose a signed Mail challenge

Only a private review process can opt in via
`createAliasChallenge({ ...options, diagnostic: true })`. Read
`handler.readDiagnostic()` once in that same process. The first result
stays in memory. Never return it in the HTTP response, store it with the
event or log the payload. Omit the option to remove the accessor.

An absent result is inconclusive. Unsigned messages, ambiguous JSON and
other subjects cannot set it. For the exact signed challenge, `fields`
or `addresses` requires checking the limited field set or the reviewed
pair. For `time_format`, `time_order`, `time_window` or `before_claim`,
compare provider precision, ordering and clocks independently. Never
round a whole-second event up to a later claim or relax the window.
`matched` only means the signed challenge parsed. Storage can still fail.
Keep independent verification and the original one-send limit in every case.

#### Read the automated challenge independently

Use `readAliasChallengeRows({ enabled: true, reader, approval, now, timeoutMs })`
in a private review process. Freeze a separately approved read window with
`phase`, `projectId`, `enrollmentId`, `readerRef`, `writerRef`, `opensAt` and
`expiresAt`. Identify distinct principals by their verified 64-character
hex digests. Connection names cannot prove separation. Use a millisecond
clock and a timeout of at most five seconds.

Pass a narrow reader with the Development environment, exact project,
`principalRef`, table, verified `readOnly` flag, expiry and bound SDK
`executeZCQLQuery` method. Verify that authority independently before
constructing the reader. The helper cannot inspect a Zoho grant. It
selects only the row ID, operation key, owner and content for the three
derived keys, with room for a fourth result. Never log those rows.

* After withdrawing enrollment, `registration` must return only the
  registration. Pass the frozen rows directly to `reviewAliasChallengeSend`.
* After closing the challenge, `arrival` must return the registration,
  sender claim and signed proof. Supply the rows to
  `verifyAliasChallengeArrival` with the original binding, approval and
  independent `challengeReceivedTime`.
  A missing or conflicting result holds delivery without resending.

The installed roles provide no independent read-only principal. A possible
[table permission](https://docs.catalyst.zoho.com/en/cloud-scale/help/data-store/scopes-and-permissions/)
is Select alone on the enrollment table for an isolated reviewer using
[explicit user scope](https://docs.catalyst.zoho.com/en/sdk/nodejs/v2/overview/).
Before using it, verify actual role membership, visibility of the intended
writer's rows, lack of unrelated access and the encrypted column's returned
format. Reject implicit or administrator scope. Keep the existing tablet
role unchanged. The reviewer is excluded from deployment.

For a private SDK review, call `readAliasChallengeFromUser` with the
strict user app, the same frozen approval, a frozen access record,
`readAccess`, `enabled`, clock and timeout. Use `aliasPrincipalRef` on the
two verified ZUIDs from this application. Verify the individuals and their
independence separately. Pin the physical table ID, organization, user,
role ID and name, reviewed grant revision and expiry in the access record.
The [current user](https://docs.catalyst.zoho.com/en/sdk/nodejs/v2/cloud-scale/authentication/get-user-details/)
and independent permissions are checked before and after one logical
query under a single deadline. The SDK may retry a transport read.

The independent service must fetch complete current Development table,
permission and scope responses for that **same table ID**. The role rows
alone identify only the project. Reject errors, incomplete pages or a
changed binding before returning one snapshot for the exact approval
and access revision. Retain only the following metadata in memory.

* `table` includes `table_id`, `table_name` and `project_id.id`.
* `permissions` and `scopes` include `role_id`, `role_name` and
  `project_details.id` plus `table_permissions` or `table_scope` respectively.
* Require the same role inventory, only `SELECT` and organization scope
  for the approved reviewer. Verify the writer and reader share the
  intended organization and that a real encrypted test row is visible.
  Do not widen access to compensate for a missing row.

If either review fails, withhold the result and preserve the original
rows for reconciliation. Disable this private reader to roll back.

For a separately approved demo, pass the reviewed challenge `binding`,
independently observed `observedRuleDigest`, `challengeReceivedTime` and protected `readCandidate`
function together as the callback's `qualification`. The callback rejects
a bare key. It authenticates the original event, then independently reads
both enrollment slots through the pinned Development auditor and checks
the sealed proof before looking up the visit. The challenge must have
closed before the original notification claim. The reader supplies fresh
disposable buffers for each event and honors cancellation. The tablet
receives no enrollment keys or inbox authority.

This verifies the saved rule digest supplied by the operator. It cannot
observe later Mail rule edits. Withdraw the listener on changes to the
rule, keys or mailbox. Keep it disabled until protected key retrieval,
the actual limited payload and native readback have passed.

#### Independent inbox receipt

1. Before any submission verify the US Development organization and project,
   [verified sender and domain](https://docs.catalyst.zoho.com/en/cloud-scale/help/mail/email-configuration/),
   built-in client, bounded cost, and an independently approved sole recipient.
   Pin the actual inbox account and folder ID by readback. A folder type alone
   can match several folders. Verify a dedicated mailbox, no aliases to the sender,
   no forwarding, including rules, and separate management of both principals.
2. Supply separate short-lived, abortable, no-retry clients. Pin the sender to
   [ZohoCatalyst.email.CREATE](https://docs.catalyst.zoho.com/en/api/code-reference/cloud-scale/mail/send-email/)
   with the Development header, org and project. Verify the deployed grant and
   recipient control independently. A field on an object cannot establish scope.
   Pin the reader to ZohoMail.messages.READ. Neither client belongs in the browser.
3. Read back the winning request and notification before the sole plaintext POST.
   Match the synchronous project and envelope echo. Preserve older operation keys.
   Never transfer authorization to this transport or replay older uncertain sends.
   If any error or ambiguity occurs, disable submission and inspect the original
   claim, envelope, timestamp and inbox independently.
4. For recovery pass `readerOnly: true` without an outbound client. Supply only
   the approved visit reader, signed call readbacks, protected progress store,
   inbox reader and fresh local projection. Omit the tablet writer, carrier
   command client, tool secret, watchdog and submit function. The cold worker
   exposes only `telnyx.tablet.readResult` and close. It can append verified
   receipt evidence. It cannot send or acknowledge. Prove one exact inbox copy,
   independently confirm its time, then verify that human acknowledgment and
   follow-up remain separate. Repeat after a lost POST response without a resend.

**Receipt check.** The [inbox listing](https://www.zoho.com/mail/help/api/get-emails-list.html)
supplies folder membership, message identity and arrival time. Between two
stable scans the reader fetches the matching [original message](https://www.zoho.com/mail/help/api/get-original-message.html)
once with the same read grant. A rendered message can contain HTML even when
the original is plain text. Keep raw mail and routing headers in memory only.

The documented response echoes the numeric mailbox ID with the content.
An observed Mail connector response instead contained only
`originalContent`. For that shape the managed client must preserve
the exact response URL. Require a single Internet Message-ID and one
additional [raw header read](https://www.zoho.com/mail/help/api/get-email-header.html)
using the listed folder and mailbox ID. Match every header byte, allowing
only the final line ending. Require a matching numeric ID or the exact
response URL for that lookup. Never use the Internet Message-ID to
construct a mailbox path. A conflict, stripped identity or changed
grant holds the receipt. Keep both scans, the existing deadline and
no retries. Allow at most ten GETs including the header read.

For the first authorized request, verify the exact original message ID,
single From and To, subject and complete decoded body against the reviewed
envelope. Require a single UTF-8 text/plain part. The reader accepts 7bit,
8bit, canonical base64 or a restricted quoted-printable representation.
An extra recipient, unknown format, stale identity or mismatched body holds
the delivery for independent review. Do not parse a preview, use the Sent
folder or resend. On drift, disable the reader, retain its claim and verify
the original message independently. No inbox observation proves hidden-copy
or forwarding controls.

### Reading the historical request notification

The separate [Development worker](development-mail.js) uses the same pinned
[single-attempt transport](catalyst-effect-insert.js) for claims and observations
as the call runtime. Freeze both SDK configurations. Verify the Development
project, distinct principals and exact approved envelope independently. Leave
SDK diagnostics, local overrides and custom retries off. A lost insert
response requires the full matching winner on readback. A definitive duplicate
never dispatches. Reconcile an ambiguous send without another POST.

The [tablet reader](development-delivery-proof.js) is query-only. The old
owner self-check and this synthetic request have different keys. With no
reviewed delivery evidence, Storage proof shows either **No claim found** or
**On hold**. Neither status authorizes another attempt.

The tablet and private worker look up the historical request and four
possible delivery events in one statement. Only the original job and
winning owner select the request. Reject a repeated row, unexpected key
or more than five records, regardless of order. Check the separate owner
diagnostic only after the stored request verifies. To qualify the hosted
read, open Storage proof twice after sign-in. Compare the example and
delivery label with independent storage readback, confirm the journal
and effects are unchanged and check that Request still excludes the example.

1. After a separately authorized test, independently read the pinned original
   request and all four operation keys from `developmentMailKeys`. Reject
   partial pages. Keep the original request separate from the effect rows.
2. In the private reviewer, run `pinDevelopmentDelivery({ row, binding, rows,
   mail, now })` against the complete result and approved configuration.
   Add only the returned `deliveryDigest` to the private operator binding.
   Do not supply the signing key, receipt bodies, addresses or Mail clients.
3. Rebuild and review the operator package. Check the exact matching receipts,
   then change or omit one in isolated tests. A mismatch must hold the page.
   A later observation requires a fresh independent review of this one-time
   proof. Removing the optional pin restores the unverified view.

Keep this procedure out of the live call path. Linked visits use the active
telephone reader and verify current evidence on each read.

### Checking an office acknowledgment

Keep the historical Storage proof separate. Its example number has no
caller confirmation. After installing the operator, open Operations and
Storage proof, verify the example label and check that neither page
offers an office action without a linked request and verified inbox.

Only a separately authorized private telephone host can supply
`telnyx.tablet.readOffice(operationKey)`. It reads an independent office
record. An empty list means no acknowledgment. Require one record with the
matching operation and inbox, status `office_acknowledged`, a distinct
`officeRef` and the observed time `at` in milliseconds. That time cannot
precede receipt or lie in the future. A button press is only a lookup.

Use a stable project-wide office identifier. The unique `CALL_KEY` column
reserves its digest across workers, even for different requests. Keep the
`mail_` and `inbox_` prefixes for transport evidence. Hold any earlier
office record without the matching binding for independent reconciliation.

Pass the resulting `tablet.reconcileOffice` and the approved `readResult`
to the authenticated operator handler. The current hosted entry supplies
neither. Never put a sender, a telephone client or office credentials in
the tablet. The receipt-only worker exposes just its existing reader.
The rehearsal reconciliation route is unavailable for linked visits.

1. With an approved assigned visit, verify one receipt. In Operations,
   check the office record while it is empty. Confirm that acknowledgment
   and follow-up remain unverified. An ordinary page load must never ask
   the office service to acknowledge anything.
2. After the independent office action, choose **Check office acknowledgment**.
   Verify one matching office effect and its encrypted checkpoint. Repeat
   the read on a fresh worker. The original submission and inbox times must
   remain intact. The acknowledgment cannot establish a completed callback.
3. Submit an old office form after changing visits. Verify rejection before
   any linked inbox read, reservation or office check. For a current form,
   confirm the stored receipt time again before contacting the office source.
4. Exercise Stop during lookup, a stale form, duplicate evidence, a missing
   checkpoint and a lost reply. Hold contradictory results. Reconcile the
   original records without sending again. For containment remove the
   injected office reader and action, retain all claims and recheck access.

| Check | Observed scope | Remaining acceptance |
| --- | --- | --- |
| Storage | Isolated Development request proof available for exact readback | Genuine consented telephone intake |
| Tablet | Development function installed, signed-out access denied, confirmed operator sign-in and synthetic visit controls observed in Chrome | Physical iPad actions, timing and full telephone demonstration |
| Transport | A separate owner mailbox check produced one matching inbox copy and one Sent copy. Its reservation and receipt are stored as `mail_self_check` | Request-triggered delivery to another controlled inbox and independent acknowledgment |
| Release | Routing, business exports and customer effects disabled | Native call, failure recovery, isolation and approval |

Run `python -B scripts/test_build_demo_job.py` and `node --test --test-isolation=none "sales-demo/*.test.js"` from the runtime. These checks do not send mail. Never repeat the owner mailbox check as part of an installation or regression run.

## Telnyx candidate

The trusted host chooses the provider once at construction. With `telnyx` configured, the old Retell methods reject. Without it, the new POST routes are unavailable. Both paths use the same visit, vetted service catalog, normalized request, mail-envelope digest, independent inbox check and locked tablet view.

1. Review the disabled [template](telnyx-template.js) and explicitly select a model. Compare the template digest, private version lock, tool destination, privacy settings, pinned application and operator-approved visit against fresh independent readback. Require no agent at answer, alternate route, recording, retention, cross-call memory or automatic model fallback. Resolve model access and costs separately.
2. Supply exact raw JSON bytes at POST `/admit`. [Wire verification](telnyx-wire.js) checks the timestamp and Ed25519 signature before projecting an allowlist. [Call handling](telnyx-runtime.js) binds the signed connection, session, leg and control handle to the selected visit. It issues one answer, notice playback, separate keypad collection and, only after verified consent, one same-leg assistant start. Each step is immutable. Do not reopen a command on timeout. Explicitly end the physical call when the AI finishes and independently observe hang-up.
3. Require `readRoute`, `readConsent`, `readConversation` and `readConfirmation` to return a single independently authenticated observation. A keypad result alone cannot establish press onset, release, discarded media, full history or withdrawal. An unknown release lock, incomplete history, buffered key, held key or repeated input blocks admission. The host must schedule a monitor to contain incomplete physical calls when callbacks never arrive. No such schedule is installed.
4. Configure the final tool for POST `/final-intake` with a protected header and preset visit reference. Check the [provider signature](https://developers.telnyx.com/docs/edge-compute/guides/ai-assistant-backend) on the unmodified bytes before parsing the exact [intake fields](telnyx-intake.js). Require both credentials. Only the independent final confirmation can provide a durable callback number. An earlier number is removed from narrative text. The tool supplies no tenant, destination, route, permission or charge. Respond with an opaque acknowledgment. Tool responses can be logged even when conversation retention is off.
5. The [conversation reader](telnyx-conversation.js) compares the [conversation](https://developers.telnyx.com/api-reference/conversations/get-a-conversation) to the [private call index](telnyx-call-index.js). Require independent per-call version evidence matching the approved release. Reconcile conversation completion and hang-up in either order. [Usage](telnyx-usage.js) requires positive measured AI duration bounded by the connected window. It never creates a charge.
6. Only a routine in-area request for a callback can trigger the controlled notification. The [Catalyst sender and Zoho Mail reader](zoho-mail.js) require the [separate grants](#mail-and-evidence) above. Read back the exact plaintext content between two complete, stable folder scans. A folder containing 200 or more messages, missing metadata, inconsistent content or multiple matches needs private review. The tablet makes at most twelve automatic checks over a minute. Manual reconciliation never submits mail.

### Verify the receiving number

For each new Development assignment and voice approval, read the
[number inventory](https://developers.telnyx.com/api-reference/phone-number-configurations/list-phone-numbers)
and [voice settings](https://developers.telnyx.com/api-reference/phone-number-configurations/retrieve-a-phone-number-with-voice-settings)
independently. Check the inventory number, resource ID and connection.
The voice response must repeat the ID and connection. Any included
`phone_number` must match. Require `caller_id_name_enabled` to be false
in both reads and `usage_payment_method` to be `pay-per-minute` on
the voice resource. Caller-name lookup and listing are different settings.
These checks do not prove a price, account tier or spending approval.
On drift, keep the route disconnected and recheck the approved setup.
Do not change provider settings to make a review pass.

For a separately approved call with named media, capture independent
evidence of the exact asset on both [start](https://developers.telnyx.com/api-reference/callbacks/call-playback-started)
and [completion](https://developers.telnyx.com/api-reference/callbacks/call-playback-ended).
The [Telnyx event definitions](https://github.com/team-telnyx/telnyx-node/blob/master/src/resources/webhooks.ts#L1718-L1845)
distinguish playback by name from playback by URL. Both fields are
optional in the definitions. For a named notice, require the exact name
on both events. Hold a URL alone or any non-null `media_url` alongside
the name. The receiver retains the signed leg for refusal and hangup
without forwarding the URL. Test a conflicting start, a conflicting end,
delayed evidence and a replay after restart. Verify no keypad collection
or assistant start. These definitions cannot prove the actual carrier
played the full notice, isolated audio or rejected buffered input.

### Prepare and compare the private assistant

**Stop before provisioning.** The [inbound interface](../../../../docs/runbooks/revenue-desk-telnyx-qualification.md#carrier-evidence-before-a-direct-call)
does not supply a separate key release or a per-call assistant version
selector. Matching configuration reads do not establish a lock. Do not
use synthetic approval flags on a hosted route. The [model table](https://developers.telnyx.com/docs/inference/ai-assistants/no-code-voice-assistant)
lists the primary option with a separate provider key. The native
comparison option cannot close either telephone gap. Keep the reviewed
read-only REST boundary. The [AI connector](https://developers.telnyx.com/docs/development/mcp/ai-connector)
requests write scopes.

Use [the operator builder](../scripts/build-demo-assistant.js) in a
private process. It prepares the
[assistant request](https://developers.telnyx.com/api-reference/assistants/create-an-assistant)
in memory. It has no API client. Do not log the input, body, reads or
secret names, or submit the synthetic examples. A prepared body does
not grant permission to create an assistant, attach a number or call.

1. Pass `assistantCreateBody(input)` the reviewed `name`, `model`,
   `greeting`, `instructions`, Development `origin`, tool `description`,
   `integrationSecretName`, native `voice` and English `transcriptionModel`.
   Use a separate `llmSecretName` only for the external model. Use
   [integration references](https://developers.telnyx.com/docs/inference/ai-assistants/no-code-voice-assistant)
   exclusively. Verify access, costs, spoken names and the
   [transcription choice](https://developers.telnyx.com/docs/inference/ai-assistants/transcription-settings)
   before any trial. Keep recording, retention and
   [prompt publication](https://github.com/team-telnyx/telnyx-node/blob/master/src/resources/ai/assistants/assistants.ts#L3163-L3187)
   off. The create request omits provider IDs and response-only
   [tool sharing flags](https://developers.telnyx.com/docs/inference/ai-assistants/tools-library).
2. Include integer `maxCallSeconds`, `assistantSeconds`, `timeoutMs` and
   `intakeReplyBudgetMs`. The local assistant window starts at 30 seconds
   and cannot exceed the approved call limit. Keep the reply budget
   below the tool timeout and the timeout within that window. The
   [assistant timer](https://developers.telnyx.com/docs/voice/programmable-voice/ai-assistant-start)
   does not guarantee a carrier disconnect. Require separate hang-up
   evidence and a working cutoff.
3. For a separately authorized setup, collect the complete route resources
   independently. Await `reviewDevelopmentRoute(keySecret, resources, input, candidate, settings)`
   for a new assignment or voice review. Supply the original private
   input and the proposed route fields including the exact assistant ID,
   version, timing budgets and template digest. The helper compares
   **both** reads with the prepared fields before returning a digest. It
   permits changing tool order, an omitted synchronous default and the
   separately checked generated phone application ID. Inspect additional
   provider settings privately. Never copy a read into the expected input.
4. Leave all three result fields off the candidate. Provide a trusted
   clock (`now` in milliseconds), one deadline (`timeoutMs` up to 10 seconds)
   and a separate, authorized, read-only Development `connection` with
   a fixed account, connection ID, expiry and no retries. Its authenticated
   `fetch` must enforce those limits and expose the actual URL, redirect
   status, headers and raw response stream. In `settings.expected` bind
   `accountRef`, `connectionId`, `noticeVersion`, `noticeMediaName`,
   `contentType`, `updatedAt`, `byteLength` and `sha256` to the independently
   approved release. Calculate length and hash from the reviewed local
   audio, never from the download being checked.
5. The [notice check](../scripts/review-demo-notice.js) compares the
   named media metadata before and after one [binary download](https://github.com/team-telnyx/telnyx-node/blob/master/src/resources/media.ts#L63-L131).
   Compare the returned hash to the approved original. Changing one byte
   in a local test or changing either metadata read must stop review.
   A matching digest only identifies the file at review time. The name
   is mutable. Recheck before use and separately prove full playback,
   fresh consent and the actual assistant version. Never fetch audio in
   the inbound call path. The synchronous digest helper is for synthetic
   fixtures only.
6. Check that changing the same wording, voice or tool reference in both
   reads stops review. Recheck the approved configuration from a new worker,
   including the independent default-resource inventories below. Reject
   unknown settings or missing evidence. Keep the number disconnected,
   withdraw any pending approval and retain prior evidence for reconciliation.

The builder constructs the private tool with `finalIntakeTool` from
[the template](telnyx-template.js). Supply the chosen model, exact origin,
reviewed description, integration secret name and approved `timeoutMs`.
The [Telnyx SDK](https://github.com/team-telnyx/telnyx-node/blob/master/src/resources/ai/assistants/assistants.ts#L2845-L2896)
places `timeout_ms` beside `type` and `webhook`. A nested setting can be
stored without taking effect. Keep the returned
object private. The [Telnyx tool definition](https://github.com/team-telnyx/telnyx-python/blob/master/src/telnyx/types/ai/webhook_tool_param.py)
requires a description as well as a name and URL. Compare both the current
assistant and pinned version with the private review. Reject a missing
description, differing wording or different secret references even when
the two resources were fingerprinted together. Recheck both on a fresh
worker and keep the route disconnected on any difference.

### Reject a misleading keypad summary

Use a separate [gather](https://developers.telnyx.com/api-reference/call-commands/gather)
after completed playback. Leave the terminator empty. Accept every keypad
symbol for observation and allow a second digit to expose a repeat. The only
acceptable result is one fresh, released `1` with complete independent
history. Limiting collection to the first approved digit could hide a
refusal or repeat. Neither the [gather result](https://developers.telnyx.com/api-reference/callbacks/call-gather-ended)
nor a [digit event](https://developers.telnyx.com/api-reference/callbacks/call-dtmf-received)
establishes the complete history.

In isolated tests, present an apparently valid result after `21`, `11`,
`1#` or an incomplete history. Also present `1` with timeout or invalid
status. Restart after a refused digit and deliver a late valid summary.
Expect one hangup command and no assistant, request or notification.
Before any hosted trial, compare the full collection and callback latency
with the admission deadline. Never extend a visit to accept late input.

Each independent read must report the same Gather ID and keypad opening
time. The observation time can advance. In an isolated check, change only
the opening time on the second read, keeping it before the same press.
Expect no assistant start, including after a replay. Repeat the change
on a new worker before settlement. Expect no request or notification.
The `admission/2` binding excludes earlier admissions that lack this
evidence. Reconcile those calls privately without reopening their claims.

### Confirm the configured business before answering

The reviewed assistant and its exact pinned version must both use
[Telnyx dynamic variables](https://developers.telnyx.com/docs/inference/ai-assistants/dynamic-variables).
Include `{{company_name}}` in the greeting. Across that greeting and the
instructions reference all five values from the visit. They are
`company_name`, `trade`, `business_hours`, `services` and `service_area`.
Keep `visit_ref` only in the final tool's preset body. Never include it in
spoken text, instructions, tool descriptions or filler messages.

Refresh the approved template and provider configuration digests together
for a new visit. Never reinterpret an older approval or pending call under
the new schema. Keep the previously approved build for original evidence
review. An existing receipt review cannot assign a new call.

For an authorized internal test, listen for each of two fictional company
names on the same pinned assistant. Check different hours, service and ZIP
answers against each visit. Any audible placeholder, prior company or
missing detail stops the test. Disable new admissions and reconcile the
original call before changing an assistant. Static readback alone cannot
prove what the caller heard.

### Sensitive intake stop

Revision `sales_demo_v04_telnyx_3` uses the separate property list and
required list in the [Telnyx tool schema](https://github.com/team-telnyx/telnyx-node/blob/master/src/resources/ai/assistants/assistants.ts#L2967-L2985).
Only the two safety flags are always required from the model. Test refusal
before a name or phone number and a sensitive disclosure before an address.
Supply no personal details on either stop. A positive submission still needs
all twelve fields and independent callback evidence. Verify both installed
tool definitions, instructions and the new digest before admitting a call.
If Telnyx rewrites the schema or the model invents missing details, withhold
the route and inspect the original attempt.

For a positive request the final service address must end in the same
five digits as the ZIP field, including leading zeros. Never fill in a
missing ZIP from the territory. An exact service match ignores letter
case only and stores the configured spelling. Check a repeated submission
with different capitalization, a near match and conflicting ZIP codes.
Expect one request for the first case, an unsupported service for the
second and no accepted intake for the third.

Repeat the ZIP mismatch **after** a valid intake on a different worker.
Also omit a required answer, interrupt the route lookup and submit a
conflicting correction during the notification claim. A first malformed
submission can be corrected. A signed replacement with an unambiguous
call reference and known fields must prevent use of the superseded intake.
Verify the shared stop independently after restart. No later worker may
send or display the earlier request. If a submission was already in flight,
preserve its claim and reconcile it privately. A stop cannot recall mail.
Repeat with a valid duplicate during a route outage. The temporary read
failure alone must never veto a matching submission.

Repeat with a different valid address in the same ZIP, a new callback
number and a changed service while the route lookup is down. After the
reader recovers, each change must still block the original request and
notification. A capitalization change to a configured service remains
a duplicate. The comparison cannot authorize a new request.

Only a signed tool request with the correct credential, preset reference and
matching admitted assistant start can stop intake. A warning may arrive before
the conversation creation event, during a delayed start reply or while the
tablet approval reader is unavailable. Verify the original answer and paired
admission and start records independently. Pending commands authorize only
containment. A clean intake still needs the acknowledged start and matching
signed conversation creation. An explicit `sensitive_data_detected: true`
or `callback_confirmed: false` takes precedence over all other intake
fields. Correct a number during conversation and confirm the final value
before invoking the tool. A negative final readback also stops a previously
staged positive result even if other answers were omitted. A stop still
requires a unique call reference and a flat body with known fields only.
The worker discards the rejected fields and inhibits
the original leg. A later clean submission cannot clear this decision.
The independent monitor verifies the live leg before its one-shot disconnect.

The ordinary leg stop also occurs on successful calls. To prevent later
settlement, verify the encrypted block separately. If its insert cannot be
confirmed, the worker attempts a distinct session stop and leaves the
original insert untouched. Each worker checks both keys in one read.
If neither can be verified, suspend the route and reconcile the call
privately before allowing any worker to resume. Local state alone cannot
protect a new worker during a shared storage outage.

In isolated Development, repeat each warning before and after a clean tool
submission. Repeat a negative confirmation while Mail obtains its grant.
Verify that the original claim remains consumed with no provider request.
Delay the creation event and withhold current tablet approval
during separate trials. Restart the worker, deliver both terminal events and confirm
no request, notification or tablet result. Repeat while a request or send
claim is being stored. Reconcile any already issued effect independently.
The stop prevents further processing once observed. It cannot recall an
effect already in flight. Confirm unsigned, misbound and wrongly authorized
warnings cannot stop a different call. Use fictional details throughout.

### Catalyst callback qualification

[Advanced I/O](https://docs.catalyst.zoho.com/en/serverless/help/functions/advanced-io/)
uses a function path. On the US Development host the reviewed application
event path is `/server/demo_voice/admit`. The assistant and its pinned version
must both use `/server/demo_voice/final-intake`. Root paths above apply only
to local rehearsal. Do not send either callback to the private operator.
The [adapter](telnyx-callbacks.js) is tested with synthetic events only and
is excluded from the operator archive. No callback function is installed.

For assignment and voice the private route approval requires
`firstCommandBudgetMs`, `eventReplyBudgetMs` and `intakeReplyBudgetMs`.
Use positive integer milliseconds including margin. Each must fit strictly
inside its respective timer for the first command, event callback or
synchronous intake tool. Both assistant versions must agree on the tool
timer. Its duration must fit within the approved call limit.
The demo accepts whole seconds from 1 through 30 for the event timer.
Omitted, null and zero values leave the response window unproven.
Use a fresh approval for the reviewed deployment. Do not patch an old
decision or expose the budgets on the tablet.

Before Answer the Development voice handler checks both the age of the
signed initiation and elapsed processing time, including the body read
and any prior delivery delay. It checks again after credential and permit
lookups. At the cutoff it withholds Answer. Refreshing the approval cannot
restart that clock. A separate containment check may still end the leg.
This local dispatch rule cannot prove when the carrier received a command.
[Measure delivery](../../../../docs/runbooks/revenue-desk-telnyx-qualification.md#verify-response-times)
on the actual route, including the separate synchronous tool deadline.
During isolated qualification, confirm a delayed initiation never answers,
starts the assistant or opens intake. Verify the leg closed independently.
On disagreement, withdraw the route, restore prior handling and reconcile
the original command record before any new test.

1. Bind a dedicated worker to a single Development origin, project, stored
   visit, independent monitor and call index. The synthetic composition
   takes its SDK initializer and environment through `telnyx.catalyst`.
   Pass only its `callback` to the Node request handler. Leave the existing
   offline mode restriction in place until a separate native review.
2. On an approved isolated host, check the raw stream, distinct headers,
   project identity and the exact path Catalyst supplies. Reject a parsed
   body, duplicate credentials, operator cookie, wrong function or changed
   signature. Confirm that no voice or mail effect followed any rejection.
   Never log the body, header values or SDK errors.
3. Test an approved signed sequence across fresh workers and interrupt the
   final reply. Match one request, one notification and independent inbox
   evidence on the assigned visit. A successful
   [webhook response](https://developers.telnyx.com/docs/voice/programmable-voice/receiving-webhooks)
   confirms processing of that event only. Measure the full response time
   against actual provider deadlines. Hold on timeout or missing evidence.
   If callbacks cannot finish in time, require durable acceptance before
   acknowledging and qualify recovery before connecting a line.
4. Contain by closing admission, disconnecting the approved leg under the
   independent monitor and restoring the reviewed route. Preserve claims
   for reconciliation. Never replay a command to recover its response.

#### Recover an early answer or a delayed confirmation

[Telnyx delivery rules](https://developers.telnyx.com/docs/voice/programmable-voice/voice-api-webhooks#response-codes)
allow event redelivery after HTTP 503. A 409 ends automatic delivery.
Only the signed carrier event handler may return 503 in these two cases.

- The answer event beats the saved answer or visit link. Check the signed
  answered state and both numbers, paired call and leg reservations,
  original assignment, live leg, stop markers and time limit. Existing
  playback or disconnect evidence prevents a retry request.
- After normal hang-up the first final-confirmation read returns an empty
  list. Check both terminal observations, the current visit and absence
  of a shared request, notification or surviving Mail evidence. A failed
  lookup, contradictory confirmation or unknown submission stays held.

Exercise both cases across fresh workers. Require one answer, one playback,
one request and at most one submission. Repeat with Stop and a lost send
reply. Neither can authorize another send. The intake tool never asks for
redelivery. Check the actual provider retry interval against the original
call deadline. Do not extend deadlines or assume delivery. If the window
closes, retain the original claims for the monitor or private reconciliation.

For a signed playback start, affirmative digit, valid Gather result or
conversation creation that beats its command receipt, hold the original
response briefly. [Telnyx can deliver events out of order](https://developers.telnyx.com/docs/voice/programmable-voice/receiving-webhooks).
Check the matching
command owner and leg, then read the receipt up to three times with
60 ms and 140 ms pauses. Rebuild the call from storage and verify the
same visit, receipt, live leg and remaining time before continuing.
Never repeat a command. A missing receipt after those reads still returns
409. Measure the actual storage lag in Development before enabling this
route. Test each event with a delayed reply, a stopped visit and a
duplicate delivery. Expect one command and no intake after Stop.

For keypad input, require the original playback and a matching Gather
reservation. A reservation alone cannot admit the caller. The event must
follow the verified command dispatch and fall inside the original keypad
window. Match the result to that exact Gather and verify independent
press, release and full history before starting the assistant. Deliver
the digit and summary in both orders. Reject an early, held, buffered,
wrong or repeated key and a mismatched Gather. Hold the call if the
owner's acknowledgment never arrives. Do not request a second collection.

### Independent inspection and containment

For the full `createDemo` worker, set `telnyx.readback` to
`{ connection, accountRef, readApproval }`, `telnyx.callIndex` to
`{ key, readEvidence }` and `telnyx.watchdog` to `{ maxStepMs, maxCallMs }`.
Omit `readRoute`, `readConversation` and both custom `get` callbacks in this mode.
The same managed reader handles the approved route checks, the dedicated
application's [active calls](https://developers.telnyx.com/api-reference/call-information/list-all-active-calls-for-given-connection),
the owned call's status and the
[indexed conversation](https://developers.telnyx.com/api-reference/conversations/get-a-conversation).
An inventory-only approval for numbers, applications and assistants does
not include these extra reads. Confirm each permission separately and
keep the worker disconnected if the provider cannot restrict the grant.
Keep command submission, approval, consent and version evidence independent.
The [linked operator](#private-linked-operator) uses a separate read
approval without either monitoring endpoint.

Run `node --test sales-demo/telnyx-route.test.js` from the call runtime.
Under a separately approved Development test, verify the authenticated account,
read-only scope and response shapes before connecting the worker. Require
independent consent and observed version proof even when the conversation
contains metadata. Confirm a revoked reader stops new reads and leaves the
monitor on hold. Restore the prior route using the independently verified
carrier procedure if monitoring is unavailable. This wiring remains inside
the synthetic mode gate and installs no connection, listener or timer.

Supply a trusted managed `connection` instead of the test `request` function for authenticated readback. Its verified contract requires `enabled`, `environment` set to Development, `connectionId`, `accountRef`, `expiresAt` in milliseconds, `readOnly`, zero `retries` and an authenticated Fetch-compatible `fetch` that honors abort and denies redirects. Require enforcement at the provider. The reader constructs only the approved fixed-purpose GETs, limits each response to 256 KiB and rejects drift, duplicate JSON members and partial responses. Keep operator credentials and MCP tools outside the application.

Pass `telnyx.callIndex` instead of `readConversation` for the restart-safe local path. Supply a separate persistent 32-byte Buffer as `key`, a scoped conversation client as `get` and an independent `readEvidence({ callKey, conversationId, terminal }, signal)`. Require exactly one authenticated record binding both identities, observed `assistantId` and `assistantVersionId`, and status `observed` or `ended`. Terminal evidence requires measured `aiDurationMs`. The [earlier schema](https://github.com/team-telnyx/openapi/blob/129679f87127486511c62cfc6f3701903605bc9a/openapi/spec3.json) lacked a quality endpoint. The [current guide](https://developers.telnyx.com/docs/inference/ai-insights/call-quality) describes a post-call record that is unavailable with retention off. Never copy the configured version, mutable metadata or carrier duration into a receipt. Keep admission closed until independent conversation lookup and version evidence are qualified under the approved privacy settings.

Only a signed creation event can populate the index. Store encrypted references and the event stamp together. On each lookup verify the original admission and obtain fresh consent including the bound `callKey` and measured `observedAt`. Require the shorter watchdog deadline until the creation event and the assistant start acknowledgment agree.

Use [createTelnyxRouteReader](telnyx-route.js) for `telnyx.readRoute`. Supply a pinned account reference, private digest key, clock, bounded timeout, managed GET-only client and independently authenticated `readApproval`. The client denies redirects and retries and returns the verified account reference with the HTTP status and parsed body. Compare the grant both before and after reading the sole number, voice settings, voicemail, Call Control application, notice media, current assistant, exact assistant version and [traffic routing rules](https://developers.telnyx.com/api-reference/assistants/get-canary-deploy). For new approvals, use the [private comparison](#prepare-and-compare-the-private-assistant) above. When both assistant defaults are absent, the reader checks the version 2 digest of these eight resources. Preserve neither private instructions nor provider secrets in evidence. Missing, contradictory, expired or multiple records stop admission. A live read must establish the actual response shapes before enabling any route.

##### Assistant defaults

Telnyx documents automatic creation of a [TeXML application](https://github.com/team-telnyx/telnyx-node/blob/master/src/resources/ai/assistants/assistants.ts#L3439-L3443)
and a [messaging profile](https://github.com/team-telnyx/telnyx-node/blob/master/src/resources/ai/assistants/assistants.ts#L3110-L3114).
Keep the receiving number exclusively on Call Control. Skip direct number
assignment in the [assistant setup](https://developers.telnyx.com/docs/inference/ai-assistants/no-code-voice-assistant).
Never clear, delete or disable a provider resource as part of a check.

If either ID exists, require both. An independent review must establish
that no alternate path can start the assistant or exchange messages.
Only then may a fresh route approval include `isolatedDefaults` with
`texmlAppId`, `messagingProfileId` and `alternateIngressExcluded: true`.
Pin both assistant responses and the exact TeXML application as `texml`
alongside the eight base resources for a version 3 digest.

Authorize four additional GETs for each applicable reader. Check the
[TeXML application](https://developers.telnyx.com/api-reference/texml-applications/retrieve-a-texml-application)
is inactive, separate from Call Control and has no SIP subdomain,
outbound voice profile or fallback. Require an empty connection number
list and empty [messaging phone and short code lists](https://github.com/team-telnyx/telnyx-node/blob/master/src/resources/messaging-profiles/messaging-profiles.ts#L126-L177).
Do not fetch the profile itself. An empty list alone cannot establish
isolation. Prove account-wide visibility for those exact lists, response
shapes, scope and completion inside the original deadline. Test a changed
assignment with synthetic responses. Withhold the route on uncertainty
and preserve the original configuration. No new grant is implied.

The [Telnyx assistant guide](https://developers.telnyx.com/docs/inference/ai-assistants/no-code-voice-assistant)
describes keypad input as enabled by default. Require
`telephony_settings.disable_dtmf` to be true on both the current and
reviewed assistant. On a separately authorized line, prove that Call
Control can still gather consent before assistant start and that later
digits do not reach the assistant. Keep the line closed if either check
fails. This setting cannot establish a complete pre-consent digit history.

The [conversation version field](https://developers.telnyx.com/api-reference/conversations/list-conversations)
identifies the version resolved at conversation start. Each indexed read
requires `metadata.assistant_version_id` to agree with the independent
per-call observation. A missing or contradictory version holds the result.
Check availability with retention off. This field cannot prevent a version
change before the assistant receives audio. When the signed
[end event](https://developers.telnyx.com/api-reference/callbacks/call-conversation-ended)
reports `llm_model`, reject any mismatch with the approved model. Preserve
the independent duration requirement. Never infer precise usage from the
whole-second conversation duration.

If the [conversation metadata](https://developers.telnyx.com/api-reference/conversations/list-conversations)
includes a call control ID, compare it with the original signed call identity
at creation and on every recovered lookup. Reject a different session, leg
or control ID, including a malformed value. Keep the control handle out of
the index. Missing optional metadata cannot replace the independent evidence
above. During isolated acceptance verify one matching read, then a conflicting
read after restart. Expect no new request or notification on conflict.

Discard any earlier seven-resource approval. Require the same assistant,
an empty rules array and ordered creation and update times within the approved
observation. [Targeted routing](https://developers.telnyx.com/docs/inference/ai-assistants/version-testing-traffic-distribution)
can change which version handles a caller. Hold on any rule, error, missing
response or 404. Qualify the disabled response on the approved account.
This read alone cannot prove per-call version or exclude a concurrent change.

The trusted host may supply `telnyx.watchdog` with an independent account-bound GET client, `maxStepMs` and `maxCallMs`. Invoke `app.telnyx.inspect()` from a separately managed scheduler. There is no timer or HTTP control endpoint here. Compare the [active call listing](https://developers.telnyx.com/api-reference/call-information/list-all-active-calls-for-given-connection) to the saved signed session, leg and control handle and independently read current call status. A retired grant permits only containment of the exact previously authenticated leg. A missed step, revoked authority, visit closure or elapsed duration can take the same one-shot hangup claim as a terminal event. A lost reply never reopens that claim.

Only a complete local journal with no unresolved call can return `idle`
on an empty connection. With shared progress, an empty connection always
returns `hold` until a complete independent journal review is available.
An individual worker cannot see every missing terminal event.
A current verified call yields `watching`. An independently observed
physical disconnect after intervention yields `disconnect_observed`.
Escalate `hold` for manual reconciliation, including a partial list, unknown
call, ambiguous result or missing signed terminal event. A physical status
check cannot settle a request. Qualify provider hard limits and loss of
controller behavior independently.

### Assemble separate Development functions

The [builder](../scripts/build-demo-job.py) can assemble one function at
a time. None of these builds creates a route, Job, permission, mailbox
rule or test allocation. The private host must be supplied separately.
The existing practice operator remains independent.

| Worker argument | Catalyst function | Sole entry | Required private export |
| --- | --- | --- | --- |
| `demo_assign_visit` | `demo_assign_visit` | Private assignment Job | `resolveAssignment` |
| `demo_voice` | `demo_voice` | Signed callback | `resolveVoice` |
| `demo_call_watch` | `demo_call_watch` | Monitor Job | `resolveVoice` |
| `demo_terminal_check` | `demo_terminal_check` | Settlement Job | `resolveVoice` |
| `demo_mail_challenge` | `demo_mail` | Limited verification callback | `currentChallenge` and `readCandidate` |
| `demo_mail_arrival` | `demo_mail` | Signed arrival callback | `resolveArrival` |

From the repository root, use the reviewed merged revision, a supported
Node 24 patch and a populated offline npm cache. For example, after
private review of the monitor host, build to an unused private path.

```powershell
python -B src/zoho-catalyst/revenue-desk-call-runtime/scripts/build-demo-job.py --worker demo_call_watch --binding .codex-tmp/demo_call_watch/binding.json --output .codex-tmp/demo_call_watch/review.zip
```

- Put the reviewed CommonJS adapter at
  `.codex-tmp/<worker>/private-worker.js`. Bind only `target` (worker
  argument), `projectId` (decimal string), `origin` (Development HTTPS
  origin), `sourceRevision` (full Git commit) and `hostSha256` (lowercase
  digest of the adapter bytes). The builder compares each public input,
  builder and lock to the checkout commit before packaging. Pinning
  detects drift. Verify merge, access and costs separately.
- Export a frozen plain object with exactly the listed methods. Resolve
  the single approved configuration synchronously with no arguments.
  Only the protected challenge key reader can be asynchronous. The
  builder checks syntax without running this private code. Never embed
  keys, credentials, event data or signed customer material. Keep the
  adapter, binding, archives and digest record outside Git and CI.
- For assignment, voice, both voice Jobs and Mail arrival, omit all
  prebuilt administrator clients. Return frozen descriptors. A supplied
  writer contains only `projectId`, the voice Mail sender only `approval`,
  and the carrier inventory grant only `connectionId`, `expiresAt` and
  `grantDigest`. Preserve the command approval fields without `app`.
  Rebuild the private adapter and pin its new digest before use. The
  [entry helper](development-invocation.js) uses the current Catalyst
  request or Job to create each client. These clients share project
  administrator authority. Distinct instances do not prove independent
  grants. Keep the separate read identities and verify connection
  privileges, project and environment before any external effect.
- For voice, return the frozen [worker settings](development-voice-settings.js)
  for one signed visit, including both Jobs. The entry owns the SDK,
  environment and clock. Keep separate identities for the receipt,
  permit and visit readers. Verify both Jobs have time for the entire
  call and containment before admission. A second attempt needs fresh
  authority, even after an ambiguous result.
- Reuse the enrolled Mail path in sequence. Withdraw enrollment before
  installing the challenge receiver. Its resolver returns a frozen
  `{ target, sourceRevision, binding }` for the current verification
  window. Withdraw that receiver and verify the closed proof before
  installing the arrival receiver. Its resolver returns a frozen
  `{ sourceRevision, settings, qualification, writer, auditor }` for one
  assignment using the private arrival host described above. Exclude
  `env`, `now` and `telnyx.effects` from settings. A matching arrival
  establishes receipt at the controlled alias only.

Before installation, inspect each manifest and digest independently.
With synthetic inputs, check that each entry refuses stale clients,
the wrong project and an ambiguous host before any effect. At the
first approved hosted check, compare the provider's project, Job and
connection identities independently. Stop on a mismatch.
Qualify the SDK, exact privileges, simultaneous Job capacity and private
readers in Development. Prove the two Mail callbacks never coexist.
To contain a failure, close admission first, preserve monitoring until
the original leg is independently closed, withdraw the affected callback
and restore the last reviewed inactive version. Verify the route and
original claims separately. Never retry an uncertain send or call.

### Private Development voice worker

The [private worker](development-voice-host.js) joins the signed callbacks
to an existing, independently assigned visit. It is disabled by default.
Build its isolated source library with `voice_host_files()` from the
[Development builder](../scripts/build-demo-job.py). The library has no
standalone route, account binding or credentials. The operator, the alias
receiver and the challenge sender remain separate. Never mount the rehearsal
server or pass its synthetic mode to a Development function.

In a reviewed private host, call `createDevelopmentVoiceHost(settings)`
for one fixed operator, revision, project and visit. Bind only `callback`
to the two exact signed paths. Schedule `inspect()` independently of webhook
delivery. Keep `reconcileTerminal()` private for an already assigned call
with delayed final evidence. Neither accepts arguments. No worker can create
an assignment. Every invocation opens a fresh local view and closes it on
exit. The shared store owns the original call, command and delivery claims.

Before installing or spending any test allowance, verify all of these.

1. Match the frozen plan, caller, line and release to the assigned visit.
   Use a dedicated `development_voice_v04` read approval. Keep its managed
   account reader separate from the [command sender](#private-command-connection).
   The sender uses a dedicated managed connection and a fixed provider
   origin. Never follow redirects or repeat a command after a timeout.
2. Bind the [signed permit](#one-signed-internal-voice-visit) to a separate, revocable internal test decision covering
   the selector, account, connections, cost, time bounds, monitor and
   restoration plan. It must return exactly one verified record. Keep
   the monitor able to observe and end the original leg through closeout.
   Verify the independent caller consent, assistant version and final
   confirmation readers. No input from the assistant can grant consent.
3. Verify separate Catalyst write and audit identities and the actual
   operator journal reader. Only the visit-bound alias sender can submit
   the notification. Keep key material, private SDK settings and permit
   receipts out of the library and logs. Verify supported Node SQLite and
   SDK versions on a clean worker before routing.
4. Delay a command lookup and withdraw the permit, stop the visit, change
   consent or end the leg. Require no assistant start. Deny new commands
   while preserving the single independently verified disconnect. Delay
   Mail authorization and repeat the withdrawal. Verify no dispatch.
5. Repeat a terminal event and a signed arrival across fresh workers.
   Verify one matching service request and notification, the corrected
   number on the current tablet and a separately verified alias arrival.
   A lost submission reply stays spent. Check independent delivery and
   acknowledgment separately. Measure cold latency and actual call costs.

On a discrepancy, withdraw new admissions, independently confirm physical
disconnect, restore prior handling and retain every claim for reconciliation.
The prior practice package remains available without carrier or Mail access.

#### One signed internal voice visit

The [private permit reader](development-voice-permit.js) uses the existing
operator journal. The hosted worker requires a managed read grant and
`settings.permit`. A test double for `readPermit` is only accepted with an
offline transport. No endpoint, permission or signed approval ships with
the library.

1. Verify the deployed source, exact operator revision, phone assignment,
   permitted participant, notice, handling, retention, monetary ceiling,
   independent monitor and restoration procedure. Retain that decision
   privately. Freeze a review with its protected `decisionDigest` and the
   deployed `sourceRevision`. A signed approval must cover the complete
   visit. It cannot extend the window or fund another attempt.
2. In the private review environment, call `voicePermitProposal(settings, review)`.
   Compare the returned terms and the complete host configuration with
   the decision before signing the UTF-8 message once with a separate
   Ed25519 approval key. Keep the signing key outside Catalyst. Only after
   separate authorization, append the returned permit fields plus the
   unpadded base64url signature as `CONTENT`. Never update a previous row.
   Retain the independently verified physical row ID, signature and
   withdrawal record. Reconcile lost replies by reading both unique keys.
3. Pass a frozen `{ auditor, publicKey, rowId, review }` as `settings.permit`.
   Pin the reviewer's public key independently of the carrier. Verify the
   actual authenticated user, app organization and Select-only scope
   before supplying the strict user client. Prove the reader can see the
   permit, withdrawal and tablet Stop across their actual authors. An
   issuer-only view could hide revocation. Separate SDK objects backed
   by one administrator do not establish this permission.
4. To withdraw, stop the visit and append the retained withdrawal record
   under the authorized procedure. Confirm both effects independently.
   The final command and Mail checks look for the grant, withdrawal and
   any visit successor in one query. A second row, unreadable decision,
   changed identity or missing result blocks dispatch. Private settlement
   still follows its separate cutoff. A read cannot recall an in-flight
   provider operation. Inspect the original leg and confirm physical
   disconnection independently, even if a worker reported a successful stop.

Run the signed voice tests in `telnyx-runtime.test.js`. Before a physical
call, repeat withdrawal from a second session during authorization, before
request creation and during Mail login. Verify no new affected action,
exactly one applicable disconnect and no resend on a cold worker. Keep
the original tablet package and the private sign-in separate.

#### Independent call monitor

The private Development monitor is source only. No Job is scheduled by
this library. A monitored call requires two distinct prestarted Jobs
and a separate carrier cutoff. A single callback process cannot supply
either of those protections.

**Capacity.** The [monitored path](development-terminal-handoff.js) needs
both Jobs running when the HTTP handler asks them to verify a command.
Before scheduling, read the configured memory for each Job and its
assigned Function pool. Follow [Zoho's sizing guidance](https://docs.catalyst.zoho.com/en/job-scheduling/help/jobpool/key-concepts/)
for every pool. Leave room above the sum of all functions that can run
together, including unrelated work. An idle queue or a Job accepted for
later dispatch cannot confirm concurrent readiness. Check the callback
budget separately. A queued or late worker must leave Answer and agent
start withheld. The current demonstration permits one assigned call.
Never use this sizing check to authorize a second call.

1. Qualify two concurrent Function Jobs and the complete cost and request
   limits before scheduling anything. Add a frozen `monitor` binding to the
   same signed decision as `terminal` below. Use the same project and time
   window but separate function IDs and unique Job names. Previous decisions
   cannot enable the monitor. Use `monitor_job_files()` and bind
   `createMonitorJob(settings, { initialize })` to `demo_call_watch` in a
   separately reviewed private assembly. Set only mode `watch_visit` in
   the Job parameters. Require API invocation with zero retries, no custom
   headers and no notification URL. Disable automatic resubmission.
2. Verify both workers on the original visit before answering. Each
   confirms the same reserved Answer and later assistant start independently
   within the callback deadline. The monitor checks the active leg again
   after seeing the start command. A missing or late reply leaves the
   command held. Replaying the event cannot authorize it again.
3. The monitor inspects at most 600 times with at least 500 ms between
   polls. Budget for storage and scheduler reads, active calls, call status,
   configuration and conversation checks in addition to normal callbacks.
   Measure the combined peak and elapsed time on the approved route.
   Check rate limits and explicit cost limits before admission. A slow or
   missing read can delay containment. Never rely on polling alone.
4. Test a stopped settlement worker, lost Answer, incomplete playback,
   withdrawn permission and a foreign leg. The original encrypted reservation
   permits one disconnect of the verified leg after an unanswered step
   expires. Missing intermediate evidence may require the full call
   deadline. Neither a successful disconnect response nor an empty listing
   proves closure. Require a matching signed hangup and independent absence.
   A separate containment receipt can close the watch on an incomplete or
   blocked call. It cannot qualify a request, notification or charge.
5. On uncertainty, stop admission, restore the prior route, confirm the
   original call's physical closure independently and reconcile both Jobs
   and the command claim. Never replay an uncertain hangup. Preserve the
   practice build and both audit trails. Prove the hard carrier limit with
   both workers unavailable before any prospect demonstration.

#### Private settlement after the call

Use this optional path only for one separately approved internal visit.
The original synchronous path remains the default. A previous signature
does not cover a worker. The signed proposal must include a frozen
`terminal` binding with the same project and authorization window,
the Function pool and target IDs, and a unique Job name. The project
must support the reviewed runtime and two independent storage roles.

1. Collect the callback library with `voice_host_files()` and the separate
   Job library with `terminal_job_files()`. Neither includes installation
   configuration. Review the source revision, the Job runtime and capacity,
   the maximum number of reads, storage, time and all charges before use.
   Never repurpose a diagnostic or submit Jobs from an incoming event.
2. Bind `createTerminalJob(settings, { initialize })` privately to
   `demo_terminal_check`. Pass the approved voice settings and the SDK
   initializer. Use a single API invocation with only the mode
   `settle_visit`, zero retries, no custom headers and no notification URL.
   The runtime must supply its own identity and remaining execution time.
   The Job checks its running record before claiming the visit, when
   confirming each protected command, at pickup and at dispatch.
   Keep its scheduler access separate from the
   callback, tablet, alias and receipt libraries.
3. Start the Job just before the internal call. Allow up to 600 polls,
   spaced at least half a second apart. The worker reserves a single
   encrypted slot. It polls for the answer command, the assigned call,
   the assistant command and then the complete terminal facts, in order.
   The shortest observed window at admission must cover the configured
   maximum call plus 15 seconds.

   For both answer and assistant start the Job verifies the command
   and its matching reservation, then records one encrypted reply tied
   to the worker, visit and command owner. Budget two additional inserts.
   For each command allow at most 12 bounded reply lookups over 1.5 seconds
   and a final independent read. On a transient failure reading back
   its own insert, the Job can read it once more without another write.
   The callback must still hold the original command and both physical
   reservations. It checks the same reply, worker, remaining time and
   current permission before sending. A missing, stale or conflicting
   reply spends the command and blocks dispatch.

   A reply establishes recent execution. The Job can still exit immediately
   afterward. Keep the independent monitor running, verify actual cutoff
   and disconnect timing and hold the visit if worker health is uncertain.
4. After the signed events and confirmed intake arrive, the Job binds its
   pickup to that exact call and four stored facts. The final callback
   checks the receipt before acknowledging the handoff. The private
   function starts its clock before SDK setup and the body read.
   Verifying pickup has at most 1.5 seconds, including its first read,
   and only the time left in the approved event or intake reply budget.
   A route refresh cannot reset either limit. Check again immediately
   before replying. Only a late event awaiting pickup can request
   redelivery for timing. Hold late intake replies and missing or expired
   approvals without vetoing a stored intake. A signed hangup that matches
   the monitor's interrupted Answer can still close that monitor after
   its own receipt is saved. It cannot authorize service or settlement.
   The original worker may have picked up the call. Never repeat its Job,
   request or notification to recover an acknowledgment. Test each
   final input with delayed storage, then verify the original claim on
   a fresh worker. Measure provider receipt separately.

   The Job rechecks
   the original authorization and ownership before creating a request or
   submitting Mail. Disconnect and refusal stay synchronous. Verify the
   request, submission, separate inbox receipt and iPad result individually.
   If the first independent confirmation lookup returns exactly an empty
   list, only the running settlement Job may wait 500 ms and read once
   more. Both reads, the wait, ownership, assignment and approval checks
   share the original timeout of at most five seconds. A late observation
   must still prove confirmation during this conversation. Test an absent
   record, withdrawal during the wait and a conflicting result. Expect no
   further send, new Job or repeated settlement. A model flag cannot
   supply the independent record.
5. On a missing pickup, timeout or lost response, inspect the original
   Job, encrypted progress and delivery claims. Keep the visit closed to
   further calls. Never submit a replacement Job. Private reconciliation
   on the scheduled path requires the original matching pickup. It cannot
   turn a missing or conflicting worker into authority to send.

Before installation run the terminal identity, handoff, callback and
package tests. In an isolated trial measure the entire signed webhook
round trip and Job pickup under load. Stop the worker after reserving
the visit and again after answering on a separate visit. Preserve its
original row in both tests. Verify no answer or assistant start,
respectively, one disconnect and no replay or notification. Include
a lost confirmation readback, a removed reservation, a delayed final
permit, cold start, a stop during
the visit, loss after pickup, the three possible last inputs and revoked
access during Mail login. Confirm no duplicate submission and preserve
the original evidence. Withhold admission if the measured budget is
insufficient. To roll back, withdraw the visit, verify disconnection and
reconcile any claimed operation before removing the private bindings.

#### Private command connection

The [transport](development-voice-commands.js) belongs only in the
isolated voice package. The host accepts a managed Catalyst client in
`telnyx.commands.app` in place of the original test callback. Keep
`environment`, `accountRef`, `connectionId`, `retries` (zero), `expiresAt`
and `grantDigest` pinned. Use a distinct connection link for commands,
separate from both the account reader and Mail. Never extend a read-only
grant to issue commands.

1. Independently review the exact provider account, effective
   [key restrictions](https://developers.telnyx.com/docs/iam/credentials/scoped-keys)
   and coverage of the approved call controls. If enforceable limits or
   account identity are unknown, keep the connection absent. No purchase,
   key creation, call or provider change is authorized by this guide.
2. After separate approval, qualify a Development
   [custom service](https://docs.catalyst.zoho.com/en/cloud-scale/help/connections/establish-custom-connection/)
   with the API Key **Header** option. The default Query String option
   is unsuitable. Require a single Authorization header in the
   [documented bearer format](https://developers.telnyx.com/docs/voice/programmable-voice/sending-commands)
   and no parameters. Verify the actual SDK return shape privately. Never
   record the value. A selectable option proves no effective grant.
3. Have the reviewer bind the preapproved credential using the transport's
   keyed digest over project, account reference, connection link, expiry
   and complete authorization value. Pin that result independently as
   `commandGrant` on the visit permit. Do not learn the binding from a call.
   A replaced credential needs a fresh review. Verify the installed Node 24
   patch against the [Catalyst advisory](https://docs.catalyst.zoho.com/en/announcements/2026/node-security-update/)
   and the SDK lock before any operation.
4. Both grants must last through the admission cutoff plus maximum call
   duration and a command timeout. Measure monitor cadence and allow extra
   time for status confirmation and manual restoration. Start a controlled
   call near cutoff, let Mail expire and run two independent inspections.
   Verify one hangup, actual disconnection and the signed terminal event.
   If any evidence is missing, restore handling independently and withhold
   acceptance. Do not infer disconnection from command acceptance.
5. Keep the original command claim after an unknown reply. The provider's
   [duplicate window](https://developers.telnyx.com/docs/voice/programmable-voice/voice-api-webhooks)
   is finite. Test redelivery after that window and check for zero repeated
   commands. Reconcile against signed call evidence. No general outbound
   dialing, transfer or credential endpoint is included.

### Storage and hosting boundary

[Catalyst effects](catalyst-effects.js) requires separate Development writer and audit SDK clients. The verified Development limit is two unique varchar columns. On `DemoVoiceEffectsV1` enforce uniqueness on `OPERATION_KEY` and `CALL_KEY`. For admission and provider commands reserve the visit and call first, then use a companion row with domain-separated leg and receipt digests in those same two unique columns. The second row binds the first row's seal and owner. Each insert requires independent readback. A missing or mismatched half blocks dispatch and consumes the primary claim pending review. Never complete a partial pair on replay. Requests and notification claims need one row each. Requalify both operations under contention before routing a call.

Reserve answer, playback, gather and assistant start independently by visit, call and leg. The winning row's UUID is the provider command ID. Verify ownership before dispatch, recheck visit and route eligibility and refresh consent before starting AI. A dead worker may leave a claimed but unsent command. Reconcile without retry. The event handler and monitor use a shared local one-shot hangup claim so an unavailable external effect store cannot disable containment.

#### Read progress for one call

The [effect reader](catalyst-effects.js) splits nine call observations into
two parallel reads of five and four keys. Mail requires a separate four-key
read. Each query stays within the [ZCQL limit of five conditions](https://docs.catalyst.zoho.com/en/cloud-scale/help/zcql/where/).
The reader derives every lookup key from one call and fixed stage names.
It rejects a key returned by the wrong query. The order of returned rows
does not matter. Duplicate, foreign, unreadable or invalid rows hold the
group. The reader authenticates each record and still checks the original
command reservations. An explicit absence is valid only for that read.
Never cache a missing result, reuse an old permission check or infer a
new dispatch right from a missing receipt.

Within one result lookup, reuse the verified assignment only for the
matching original answer and revision. Check the route again before
display. Measure both checks and all independent reads on fresh workers.

For a read-only ownership check, request both immutable rows in one lookup
with a limit of three. Authenticate the two distinct records even when they
arrive in reverse order. Reconstruct the reservation or notification from
the original stored winner. Missing, repeated or unrelated records hold the
check. Each claim still requires its own insert and independent readback.

Development queries for two, four and five keys returned the expected
synthetic record types, including partial and empty results. The projection
excluded message and request content. Before connecting the private worker,
test full row decoding and ownership with the actual SDK and separate roles.
Measure complete cold and repeat reads, including approval, consent and
provider calls. Delay a Mail read and an office check past the callback
deadline. Confirm no new effect, then inspect issued reservations and any
in-flight insert independently before resuming.

#### First worker handoff

The disabled [telephone runtime](telnyx-runtime.js) can reconstruct a call
across independent synthetic workers when the private tablet reader, call
index and independent monitor are present. Only the answer winner can store
an acknowledgment. Use the same
Development project and separate writer and reader identities. The immutable
receipt binds both original reservation rows, the command and the visit
revision. It contains keyed references and times. Never store the wire body.

1. Require the original active assignment, approval, pinned release, exact
   live call and an open stop record check. Reconstruct only the matching
   catalog selection and the original preparation time. Never extend expiry.
2. Deliver each signed event on a new worker with an empty local journal.
   Each monitor must recover the latest verified deadline before acting.
   Race two monitors and two listeners. Verify one playback and no
   additional answer. Interrupt the response and deliver a signed hangup
   before the acknowledgment. The reserved leg must stay inhibited.
3. Stop the tablet, replace the visit, change the leg or omit either row.
   Verify zero continued commands and no cross-visit result. An answer
   arriving before acknowledgment needs bounded redelivery of the same
   authenticated event. Never reissue the command to manufacture a receipt.

4. Use [encrypted progress](telnyx-progress.js) to recover the original
   acknowledgment, notice, gather, admission, intake and two terminal
   observations. Never recreate dispatch rights. Match the independently
   verified callback before committing the single request. A tablet GET
   can verify an existing request but cannot claim it or send mail.
5. Interrupt the send and restore [Mail evidence](telnyx-mail-progress.js)
   on another worker. Verify the winning claim time, acceptance and inbox
   evidence independently. A partial result stays pending or held. Confirm
   a conflicting tool submission removes eligibility to show the request.
6. Deliver signed terminal events in both orders on separate workers after
   Stop, expiry and replacement. Preserve the previous assignment. The
   operator and telephone reader both check the original revision and its
   unique successor directly. Prove one private request for the original
   business, no new commands, no send and no result on the replacement tablet.

If confirmation is delayed after both signed terminal events, the private
worker can call `reconcileTerminal({ projectId, operator, revision, visitKey })`
with the original approved selector. The worker reads the assigned call and
its original answer from storage. It accepts no phone number, call ID or
replacement event. Test this on a fresh worker with the confirmation withheld
and then restored. Expect no new call commands, one request and at most one
submission under the original claims. A replay never authorizes a resend.
Verify receipt separately. Treat `waiting` as incomplete terminal evidence and
`hold` as requiring private review. Neither status authorizes further effects.
No timer, HTTP handler or tablet action starts this recovery. To withdraw it,
stop private invocations and preserve all claims for reconciliation.

For a closed assignment the trusted tablet approval reader must independently
authorize private settlement of that one admitted call. The selector adds
`callKey` and `closedAt` to the original four identifiers. The sole matching
decision must include those fields, the original owner, Journey, authorization
and expiry, and status `verified_settlement`. The cutoff is the earlier of
the original route expiry and the verified Stop. Check that the original
call was admitted and completed in that window. Recheck approval, consent,
version and final confirmation before storing a request. An ordinary active
grant, a failed lookup, or an unrelated new visit cannot grant settlement.
Keep physical disconnection under the original independent monitor. Missing
authority or events outside the interval require private reconciliation.

**Hosted use remains closed.** The independent databases in the tests share
an injected store. Qualify durable event delivery, real storage consistency,
bounded read volume, latency, cost, loss of the controller and physical
disconnect during a shared storage outage. After assignment, a worker cannot
claim a second disconnect if the original claim is unreadable.
Disable ingress and restore the prior route on failure. Retain the claims,
signed evidence and stop markers for independent reconciliation.

Start, Stop and private assignment use the [single-attempt transport](catalyst-insert.js).
Require a strict administrator SDK app with its project configuration frozen
after identity verification. The journal stores only an approved visit or
assignment. Read back the precise predecessor and successor after a lost
reply. A matching Start alone cannot authorize a telephone command.
On a failed save, inspect the current visit before any further action.
Restore the previous operator archive if its SDK cannot make a verified
insert. Preserve the journal throughout rollback.

The [effect writer](catalyst-effect-insert.js) belongs only in the private
telephone host. The operator and historical Job packages exclude it.
Pass a writer with the managed SDK app and independently pinned project ID,
and a separate audit client. Freeze each client's configuration at startup.
Verify the actual principals independently. Separate objects alone cannot
prove separate identities. Keep the SDK pinned to the tested version.
Its JSON insert can retry after transport loss. The adapter uses one request
stream and authenticates through the SDK. Run the transport suite against
the installed gateway SDK. A skipped suite cannot qualify a release.

For each notification, verify the exact stored request first. Bind the one
claim to its row ID, seal and full envelope. The winner must reread both
records and confirm the visit immediately before sending. Check that no
submission, inbox or office observation already exists, including after
a partial restore. A losing worker leaves its local claim pending and
cannot record a submission. Bind each subsequent observation to the
winning row. Treat earlier unbound records as held for manual review.

Before connecting a number, prove this sequence with two independent
workers in isolated Development. Preserve their insert outcomes and
independent readbacks. Check one winner, one definitive duplicate and one
downstream effect. Interrupt a response, restart, and check that only
reconciliation remains possible. Also stop the visit during final readback.
Keep delivery disabled if any outcome, caller permission or principal
is uncertain. Preserve spent rows during rollback.

The view, call index, hangup and step journal still require SQLite. Before hosting, independently qualify shared storage, grant issuer, operator identity, consent source, credential separation, failed-webhook disconnect and rollback. No deployment manifest or customer route is enabled.

### Tablet handoff

Use an approved catalog entry for plumbing, HVAC or garage-door rehearsal. A trade scenario gives no authority to route actual customer calls. POST `/present` revokes the operator session and creates a one-visit viewer. Only GET `/present` and `/present/sample` are available to that viewer. A fresh trusted login is required to manage the visit. The sample calculator processes amounts locally. Closing a visit offers manual CRM next steps without creating a record or sending a link.

With no active visit, the operations role can page through its own unresolved receipts. The oldest missing inbox deliveries appear first, followed by deliveries awaiting office acknowledgment. A receipt check only reads existing evidence. If a page changes before submission, reopen the list and select the same visit again.

GET `/operations/analytics` returns a [private snapshot](analytics-projection.js) for the authenticated operations owner's current visit. It counts connected calls, requests, urgency, fit and callback intent separately. Confirmed arrival, human acknowledgment, measured AI milliseconds and hangup-to-receipt latency require their own evidence. Unavailable facts stay null or held. Repeated reads replace the snapshot. They cannot accrue usage. This endpoint contains no caller details or customer keys and never writes to a customer dataset. A regression test submits the snapshot to every customer fact validator and expects rejection.

## Local contract

- [index.js](index.js) exports `createDemo`. Omit configuration for HTTP 503, inbound rejection and terminal hold. Only explicit `offline_synthetic_v04` plus complete injected dependencies enables the local functions. No caller, agent, form or environment flag can select a provider, destination, role or route. Use fictional data only.
- The web adapter accepts Fetch requests via `handle`. A trusted host would provision a short-lived high-entropy `__Host-demo` cookie (Secure, HttpOnly, SameSite=Strict, Path=/), keep only its digest, and supply the operator, role and expiry. No login or reusable token is shipped. GET `/` offers approved company names, services, hours and ZIP codes. POST `/prepare` freezes a single-use selection. The session-bound result URL shows only the current request. GET `/operations` and POST `/reconcile` require the separate operations role for that operator. POST `/close` retires the visit. Same-origin forms carry action-specific proofs. Results never include raw evidence or links to other companies.
- [evidence.js](evidence.js) derives a visit fingerprint from the operator, allowed options, selection, pinned approval and route. Each server-issued permit and journey is single use, at most 15 minutes. A carrier reader must independently attest that exact selection, notice version and call. A display or caller ID cannot mint authorization. The rule set passes structured business variables only after consent. Hours are informational. No appointment or availability promise is made.
- The historical Retell `admit` and `receive` methods take signed webhook bytes and a signature header. They retain their two-leg bridge checks. Both providers resolve delayed inputs through the saved call key. Closed or expired visits can settle privately but cannot start a notification. Conflicting final evidence stops processing.
- Reuse the gateway analysis checks, shared report brand, and Launch intake and mail projection. Ignore auxiliary signed post-call fields. Never persist the raw webhook, transcript, recordings, URLs, provider diagnostics or credentials. Check the final callback against independent confirmation, remove phone-like digits from descriptions and retain only reviewed fields. Coverage is computed from the frozen service and ZIP sets. Urgent unavailable and wrong-fit outcomes have no ordinary notification. No automated follow-up is implemented.
- [schema.sql](schema.sql) and [ledger.js](ledger.js) require a separate file-backed SQLite database ending in `.demo.sqlite` outside Git. Unique indexes, immediate transactions and exact readback own permits, active lines, admissions, paired events, internal requests and notification attempts across independent connections. A crash after request commit but before claim can recover by exact redelivery while active. Once a claim exists, a timeout or missing response never allows another send. There is no automatic retry or claim expiry.
- [notifications.js](notifications.js) requires the pinned internal QA envelope. The injected submission result, independently observed inbox message and time, separate human receipt and actual follow-up are different facts. Reconcile only one exact message with no copies. An unknown submission can have verified inbox arrival. The inbox cannot imply acknowledgment or a callback. Operations may reconcile prior unacknowledged notifications only when no other visit is active. Closing a view does not erase its ledger.

## Reproduce without a provider

Authenticated GET `/sample` and `/scenario` show a fixed illustrative seven-day report and a fictional practice script. Neither reads a visit, creates evidence nor starts a call. The current result displays the final request and sanitized notification, arrival time, acknowledgment and follow-up states. Only an explicit correlated rejection with its own receipt is a failed submission. Ambiguous and failed attempts are both final for sending.

From the parent call runtime with Node 24.19.0 on Windows, run the following offline checks.

```powershell
node --permission --allow-fs-read="*" --allow-fs-write="$env:TEMP" --test --test-isolation=none "sales-demo/*.test.js"
node paid-agent-acceptance/run.js
```

The repository verifier also runs the demo tests with Node network access disabled. The tests use signed synthetic fixtures, disposable databases, real independent database reads and in-process Fetch requests. They contain no provider SDK calls and produce no native receipts. A browser check must use offline test data only. Verify tablet portrait and landscape, company selection and closure, stale links, read-only sample result, operation visibility and expiry. No hosted iPad acceptance is implied.

## Historical Zoho Voice contingency · 2026-12-15

**Hold.** The [repository reference](../../../../docs/zoho/reference/products/zoho-voice.md) establishes no tenant entitlement or receiving line. Zoho documents an [IVR key linked to an external SIP profile](https://www.zoho.com/voice/help/create-ivr-profile.html), [External Voice AI and usage charges](https://www.zoho.com/voice/help/external-voice-ai.html) and [call and bridge identifiers](https://www.zoho.com/voice/api/external-voice-ai-connection.html). Retell documents [lowercase inbound SIP headers and purchased or imported numbers](https://docs.retellai.com/features/inbound-call-webhook). Its per-call dial-to-SIP path omits the required inbound webhook. A generic external SIP address alone does not qualify. The [event lifecycle](https://docs.retellai.com/features/webhook-overview) describes notifications, not consent or bridge evidence.

Before any separately authorized native test, require all of the following.

1. Verify the intended organization, entitlement, exact cost ceiling, dedicated non-public non-Twilio receiving line and actual upstream carrier. Capture prestate privately. No shared number, direct ingress, alternate route, default agent, fallback, off-hours override, recording, monitoring, retention or caller messaging. Qualify the separate audience, tester authorization, privacy, data handling, retention and rollback. Internal QA evidence grants no sales authority.
2. Prove one-way media isolation from the first packet, complete static notice playback, a fresh keypad window, exactly one later 1, no buffered, earlier or repeated input and an authenticated segregated receipt. Prove refusal, withdrawal, wrong input, timeouts, retries and errors terminate without forwarding. Zoho's menu repetition controls alone do not prove this. Stop if any trace is incomplete.
3. Prove Zoho reaches the exact **imported-number trunk** through authenticated ingress, preserving called and calling numbers, signed Retell call ID, both lowercase headers `x-logid` and `x-aibridgeuuid`, carrier parent and distinct answered bridge. The demo uses the bridge ID as its transfer lookup key. Require a single pinned override, no default or competing route, verified disconnection of both legs on failure and independent readback of transfer and hangup. Ending the AI leg alone may leave the caller connected. No office transfer is enabled.
4. Qualify the exact dynamic variables, agent version, approved tools, data settings, signed envelopes, final correction evidence, independently enforced storage constraints, authorized sole mailbox, no forwarding, mailbox readback, role isolation and authenticated deployment. Test refusal and failure first. For one independently approved normal case compare final facts, one request, one claim, one inbox observation and separate human acceptance. Stop on any mismatch. SQLite proof does not qualify a hosted database or relay.
5. Contain by closing admission, stopping submissions and reconciling already-owned effects without retry. Restore only the recorded settings under separate authority, verify no lingering assignment and apply the approved private retention policy. For this offline build close the local composition and keep disposable test files out of Git.
