# Private Development call

This module is off by default. It binds one authorized fictional plumbing visit
to an inbound Twilio call, one GPT-Live session, the existing Catalyst request
and a single approved demo notification. No server starts on import. There is
no public activation, settlement, signing, Mail or administrative endpoint.
The existing practice operator and earlier carrier adapters remain independent.

## Private assembly

1. Start in the authenticated [operator](../sales-demo/direct-operator.js).
   Review the stored Start row by its exact project, operator and revision.
   Select an approved configuration for that visit from the private registry.
   Use the same [business settings](business-policy.js) for Live and its
   delegated tools. A saved Lead is optional. Filing a correction requires a
   separate conditional writer and fresh approval of the read-back version.
   An isolated visit performs no Lead selection or continuation.
2. Bind the independent Development reader, protected effect store and
   `readApproval` to this assignment. The authorization must already establish
   disclosure, caller isolation, recording state, alternative handling and
   expiry. Fingerprint the exact approved account, session configuration,
   media and call duration. Keep the policy, secrets and destinations private.
   An operator click cannot create an authorization.
3. For the signed direct operator, follow the [Development authority
   procedure](development-authority.md). For a cold function host use
   [one fixed Advanced I/O entry per listener](development-authority.md#separate-advanced-io-entries).
   The authority assembles the following host
   and assignment internally, pins the two readers and keeps the private
   controls on separate listeners. Do not assemble a second owner.
   For a separately composed worker use `createDirectHost(options, keys, link)` with
   distinct Twilio read and disconnect credentials. Keep the signing
   credentials separate. Register this same worker with `createVisitOwner`
   and the assignment writer. The operator's signed **Link approved test line**
   action consumes a unique owner and verifies both sides of the link.
   A partial reservation needs investigation. Never rebuild it from a new
   Start or a caller-supplied choice.
4. Give the carrier ingress only the `handle` returned by
   `createDirectService({ enabled: true, workers })`. The immutable table pins
   exact HTTPS callback URLs, including the parent completion callback.
   Preserve the original body, method and public URL. Disable body logging,
   redirects, caching, automatic command retries and request inspection.
   Use the same durable effects namespace across workers. Concurrent assignments
   require distinct routing scopes. A later visit cannot take over an old one.
5. Use the [separate hosts](#separate-hosts) and the private Job below.
   A wake-up confers no permission. The worker rereads both terminals,
   original ownership, current consent, final corrected intake, independent
   confirmation and media timing before persistence. It checks the stored
   request again before attempting the original notification claim.
   Observe the result privately. Never block the HTTP response on this task.
   The trusted `readConfirmation` must return one independently observed
   row for the exact `callKey`, `sessionKey` and `admissionKey`. Require
   `status` of `final_confirmed`, the original `revision`, `callbackNumber`,
   `confirmedAt`, `connectedAtMs` and `closedAtMs`. All three times are Unix
   milliseconds. A late final tool result also requires the matching
   `finalIntake` projection. Never return raw provider data. Missing or
   additional evidence fields hold the operation.
6. On worker loss or a delayed event, inspect the original records. With
   separate authority, `createVisitReconciler(voice, sender)` can run once
   on a cold host. Its `afterDisconnect()`
   variant waits briefly for missing evidence only. Neither operation may
   repeat an attempted submission. A missing command result stays uncertain.
   Never use the tablet as a delivery trigger.
7. Supply only the read role to the operator. Alias arrival and dedicated
   mailbox observation are distinct, separately qualified alternatives.
   Show **Received by Sylvara** only after independent alias verification.
   Keep office acknowledgment, follow-up and the fictional seven-day sample
   separate. The [analytics projection](../sales-demo/analytics-projection.js)
   contains demo timing only and cannot authorize paid usage.

### Incomplete delegated responses

Collect a validated intake item in memory. A [finished function item](https://developers.openai.com/api/docs/guides/live-delegation)
can arrive before the backend finishes its response. Require the matching
response completion, consistent usage and fresh permission before saving or
acknowledging intake. Withdrawal takes effect immediately. A continuation
needs its own completion.

Exercise a cutoff after the correction and another after the final intake
item. Check the original journal, handset, outbound commands and settlement.
Expect no new intake effect from the interrupted response. Keep any valid
usage subtotal under review. A missing close leaves final usage unknown.
An interruption after an earlier successful save cannot undo that save.
Reconcile the original entry without repeating the action. Replace both
hosts together and verify their policy match with admission off. If either
host differs, keep the route closed and restore the prior disabled pair.

## Separate hosts

Use [the raw Node adapter](node-handler.js) before parsing a request or
rewriting its path. Pin one public origin per ingress. Never reconstruct it
from proxy headers. Test raw bytes, the public path, initial receipt time,
cancellation, header preservation and the response timeout on each host.
If the platform cannot preserve these, leave the route disabled.

- Catalyst owns the assignment, both carrier legs and the durable veto.
  Mount the returned `controlHandle` separately from carrier and tablet
  routes. Bind one new service credential and an exact HTTPS URL to the
  release on both hosts. Prevent logging or caching at every proxy.
- Render owns [the Live session](live-host.js). Give it the selected
  configuration, project credential, incoming signature verifier and private
  link. Mount only its `handle` for the signed incoming event. Give it no
  Catalyst SDK, storage, carrier or Mail credentials. Both hosts verify the
  incoming signature. They must use the same release of the private protocol
  and a fresh independent random link key. The policy proof covers the
  selected release, control URL and media settings. Mixed host revisions
  stay on hold. Never roll back one host while the other is accepting calls.
  A worker must win durable admission, recheck permission
  within the original ring window and prove the selected policy before
  screening can release the caller. Connection loss requires containment.
  A replacement process cannot take over an existing session.
  The final offer reservation now contains the worker identity. Its
  independent readback precedes the last Stop check. A separate owner is
  valid only for an earlier binding without an embedded owner. Hold a
  partial or mixed pair. Settlement and delivery also require the original
  accept and attach receipts for that same worker. Drain and reconcile the
  original visit before changing versions. Never add a missing owner to
  recover a call.
- Use the [dedicated direct Job](../sales-demo/direct-delivery.md#private-development-packages)
  for a separately approved Development test. It shares the
  [settlement logic](terminal-job.js) with the existing library adapter.
  The older `demo_terminal_check` package remains separate. Bind the Job
  window, release, restricted assignment, read-only carrier client and
  [original sender](../sales-demo/direct-delivery.md) together. Authorize
  one immediate invocation with zero retries, no callback and only the
  existing `settle_visit` mode. Verify the durable settlement reservation
  and running Job before permitting a call. The [Development authority](development-authority.md)
  independently checks both at the greeting, affirmative keypad decision,
  acceptance and release of the screened call. Budget those reads separately
  from the worker's own scheduler checks. Account for the bounded
  three-second reads of the original visit and call in the approved budget.
  Count the parent call from the first trusted inbound timestamp, including
  admission reads. Start the minimum playback interval only after those reads.
  Check elapsed time from answer through the final hangup, including the
  notice, keypad, [ringing buffer](https://www.twilio.com/docs/voice/twiml/dial#timeout),
  screening and fallback. A Dial time limit alone cannot establish an
  end-to-end ceiling. Keep a run with a hard ceiling on hold until the
  parent disconnect has been independently verified against that ceiling.
  Match both signed completions to two independent completed Call reads
  under the original approval. The Job checks the SIP destination against
  the fingerprints from the original Dial. It needs no signing settings.
  [Callback time](https://www.twilio.com/docs/voice/twiml/sip#statuscallback)
  can trail the Call end. It cannot extend media or confirmation time.
  A [Dial action can be absent after caller hangup](https://help.twilio.com/articles/55048623661851).
  Only the independent end times can establish the required order in that
  case. Wait for the original signed child answer during the initial closure
  checks, before either terminal Call read. A matching successful Dial action
  arriving during those reads can corroborate an independently verified
  caller-first close. It cannot reverse an unverified order or override Stop.
  If the parent instead waits for a [Dial action response](https://www.twilio.com/docs/voice/twiml/dial#action),
  verify the original action and bound that wait separately. If only the
  parent is missing the Job may check again during that original window.
  On a phone qualification with a parent budget, a completed parent,
  verified Live close, final intake, signed answer and successful Dial
  action can instead leave just the child completion outstanding. Verify
  it within the same bounded closure wait. Rehearse late delivery and
  permanent absence. The latter must hold without a request or resend.
  Budget up to ten extra read-only checks in total. Neither a replay nor a new
  worker's timeout can lengthen the first response window. Both paths
  require screening, final session evidence and a separately witnessed media
  interval and confirmation. A bridge denial vetoes new effects.
  A previous claim, failed read, missing receipt or unknown response requires
  private review. The Job cannot start a call, change routing or hang up.

The existing single-process adapter without a link still supports the
offline integration cases. Only that adapter supports `arm()` for an
in-memory closure signal. Never run two settlement triggers for one visit.
Approval of this source does not install a Job, change a scheduler, issue a
credential or authorize a send.

## Reusing the internal test line

One demo number and one Live project can serve consecutive, separately
approved visits. Keep concurrent lines separate. Mount only the public
`handle` functions. The private provisioning host keeps both `advance`
methods, the Catalyst control receiver and the original worker references.

1. In Catalyst, build `createDemoLine` with an initial assignment and split
   voice worker. The [private operator](../sales-demo/direct-operator.md)
   also requires `operatorLink` on every entry. Mount its `operatorHandle`
   separately from `controlHandle` on the private host link. Keep the
   in-process `owner` private. On a multi-visit Render worker mount
   `createLiveLine({ enabled: true, initial: live })` with the matching Live
   worker. Use the normal, independently approved Link for the first visit.
2. Confirm the first call ended and reconcile its original outcome. Stop
   the visit or let its window expire. Check the prior handling and any
   pending delivery independently. Never use a tablet redirect as proof of
   disconnection. Missing closure evidence requires manual containment.
   A signed contradiction or consent withdrawal holds reuse independently
   of the operator's Stop. Preserve older ambiguous stop records for review.
   Never infer that one was an administrative close.
3. For the new signed Start, privately prepare the new workers and a new
   credential for each private link. Keep the same operator, effects namespace, project,
   number, account and URLs. Call Catalyst `advance(previousVoice, entry, signal)`.
   It reserves a single successor without linking the line or making a call.
   An ambiguous result permits readback of that exact choice only.
4. After **Link approved test line**, call Render `advance(previousLive, nextLive, signal)`.
   The private link checks the new policy and stored assignment. Require both
   selections and verify both hosts and the independent stop path before a
   call. Keep readers, terminal Jobs and delivery workers bound to their
   own release. The listener selection is local to each process. Drain
   every older replica and verify the same selection on every serving
   instance, including the private receiver. After a restart reload the
   approved pair and confirm the recorded successor before serving traffic.
   Do not derive it from a webhook, the newest visit or an earlier Job.

If a step fails, withhold the call, isolate the affected release and reconcile
the recorded selection. Never reset a consumed worker or reissue its effects.

### Phone-only request access

Run `node --test direct-voice/handset.test.js` from the runtime root.
Interrupt the fictional final answer during each reservation. Recheck the
original visit, worker ownership, permission and Stop before saving final
facts. A veto leaves the reservations spent and the contact details unsaved.
Also check the original conditions at the storage boundary. A separate read
cannot prevent a Stop during the insert. If the outcome is uncertain, hold
the call for restricted reconciliation and do not replay the write.

The qualification has two sensitive copies in the effect store. Include
the final intake event, the confirmed request, and all linked operational
events in the approved disposal process. Keep the separate
[review copy](openai-session.md#reviewed-text-for-a-fictional-qualification)
on its own shorter schedule. Confirm application access, actual removal
and backup handling independently before enabling storage. A missing row
or a denied read cannot prove erasure.

From the runtime root, run `node --test direct-voice/demo-line.test.js`.
With fictional records revoke approval before Analytics and again before a
tablet recheck. Neither should fetch the final intake or request. Confirm
the original veto also blocks line reuse. Try a cold replacement immediately
before the original record deadline and at the deadline. A new visit cannot
extend the old window. When access expires during a read, keep the successor
on hold and preserve the spent keys. The operator can still revoke the line.

On an unexpected read, stop the qualification and isolate both workers.
Verify disconnection separately. Keep the storage deadlines in force when
restoring an earlier build. Never restore expired data to resume a visit.

## Single-release Live server

The [standalone Node entry](live-server.js) is for one separately authorized
internal call on the split hosts. It has no deployment hook, public control
route or automatic recovery. Importing the module opens no port. Keep the
existing practice app separate. Do not provision a service or traffic to
test the source.

- From the runtime root the entry is `node direct-voice/live-server.js`.
  Export the [reviewed file list](live-sources.txt) with the relative
  directory tree intact. Use a reviewed, patched Node 24
  release at least 24.22.1. No framework, provider SDK or npm install is
  required for this process. The repository verifier uses its own pin.
- For an approved deployment only, require `SYLVARA_DEMO_LIVE` equal to
  `enabled` and the host's decimal `PORT`. The
  [Render listener](https://render.com/docs/web-services#port-binding)
  binds that single port on all interfaces. Expose only the pinned HTTPS
  base path followed by `/live` for the signed POST. Use a transport-level
  port check. Never add an unauthenticated application health or Stop route.
- Provision two [private files](https://render.com/docs/configure-environment-variables#secret-files).
  In `/etc/secrets/sylvara-demo-live.json` supply exactly `base`, `project`,
   the already compiled `policy`, `release`, `previousRelease`, `expiresAt`, `maxCallSeconds`,
  `webhookSecret`, `link` and `timeoutMs` from the reviewed Live host settings.
  Use a separate authority origin and a dedicated release credential in
  `link`. Supply only the `apiKey` field of the project command role in
  `/etc/secrets/sylvara-demo-command.json`. Keep these files off the checkout,
  command line, build image and logs. The process supplies its own clock.
- Use `null` for `previousRelease` on the first signed Start only. For a
  successor, supply its immediate predecessor's release digest. The first
  operator Link pins the two channels. Each subsequent private selection
  reserves its own pair. No predecessor credential belongs on the new host.
- Start the process **after** Link. The listener requires one read-only
  confirmation of the exact release, policy, private channel, approved
  assignment and unused visit. A missing, late or ambiguous response leaves
  the port closed with `start_unconfirmed`. Hold calls, verify the decision
  independently and contain the affected line. Never repeat Link. A cold
  start cannot recover an in-progress call. Check the original owner and
  both legs separately. Every incoming event still needs full admission.
- A disabled or invalid configuration must exit without listening. In a
  separately approved isolated rehearsal, verify an exact signed event,
  a repeated event, a wrong path, an idle replica and termination during
  admission and after the final event. Inspect the original effect owner,
  leg states and send claim independently. Replace a fixed release only
  after confirming the previous outcome. The private line adapter above
  supports explicit successor selection outside this standalone process.

### Prepare a public-only Live archive

From the runtime root in a clean checkout, use the exact reviewed commit
and an unused output path in the checkout's ignored `.codex-tmp`. Include
both JSON contracts. The shared validators with historical carrier names
are still required. Exclude the rest of the checkout and every private
setting. No command below installs or starts a service.

```powershell
if ($reviewedCommit -cnotmatch '^[a-f0-9]{40}$' -or (Test-Path -LiteralPath $unusedZip)) { throw 'Check revision and output' }
$prefix = git --no-replace-objects rev-parse --show-prefix
$files = git --no-replace-objects show "$reviewedCommit`:${prefix}direct-voice/live-sources.txt"
if ($LASTEXITCODE -or !$files) { throw 'Missing reviewed list' }
git --no-replace-objects --literal-pathspecs archive --format=zip --output=$unusedZip $reviewedCommit -- $files
if ($LASTEXITCODE) { throw 'Archive failed' }
Get-FileHash -Algorithm SHA256 -LiteralPath $unusedZip
```

Verify the unpacked names and bytes against the reviewed blobs. From the
unpacked root run `node --no-global-search-paths --permission --allow-fs-read=. -e "require('./direct-voice/live-server')"`
in isolation. Importing the entry loads its dependencies without opening
a listener. The disabled command-line entry deliberately exits nonzero.
Record the hash privately and keep the service disabled pending native
approval of this exact build.

## Live worker shutdown

The standalone entry handles SIGTERM and SIGINT, refuses new requests and
awaits both listener close and worker shutdown. It stops waiting after
25 seconds and reports `stop_unconfirmed` on a timeout or listener error.
Confirm the [host shutdown delay](https://render.com/docs/deploys#graceful-shutdown)
leaves time to finish before approving any call. For a private multi-visit
server, close ingress and await `line.shutdown()` for each serving Live line.
Keep these methods off every route. Do not force an early process exit.

Shutdown closes local admission and replacement immediately. A worker that
owns an unfinished call attempts containment once. An idle replica reports
`no_local_session` and cannot speak for the owner. When the authority has
already confirmed both ends, `reconciliation_pending` leaves the original
request available to its approved Job. The operator's intentional Stop
still vetoes new effects. Verify both legs, restoration and any pending
request separately. Keep independent carrier controls for an abrupt loss
of the host, a missed termination signal or an uncertain result.

## Qualification before activation

### Check the local recordings

For a new WAV review, use the private
[media comparison](../scripts/review-direct-media.js) before approving
the line. Keep the independent review, audio and populated settings
outside the repository. Earlier releases keep their existing identifiers.

1. Obtain independent lowercase SHA-256 digests for the approved disclosure
   and alternative as `expected = { noticeSha256, alternativeSha256 }`.
   Set `source.route.noticeVersion = directNoticeVersion(expected)` before
   preparing the new visit. The order of the two recordings matters.
   Bind the optional cue separately as described below.
2. Use the exact private inputs to `directVisit` plus the independently
   pinned `release` as `binding`. Supply `media.notice`, `media.alternative`
   and, only when configured, `media.keypadCue`. Each has exactly `url`,
   `contentType` and `bytes` as a Node Buffer. Use approved local copies
   with the observed URLs and content types.
3. Run `reviewDirectMedia(binding, expected, media)`. The local check
   accepts uncompressed PCM16 WAV, mono or stereo at 8–48 kHz, up to
   8 MiB per file. It verifies the exact frame duration of the disclosure
   and optional cue and reports the alternative's duration. Allow time for
   that full alternative and disconnect during refusal tests.

Run `node --test direct-voice/media-review.test.js` from the runtime root.
Change one file at the same URL and confirm review stops. Recheck the
content and prepare a new release after any change. A local match makes
no network request and grants no approval. Confirm the hosted bytes,
meaning and actual playback independently, including cold and cached
requests. If they differ, leave the route disabled.

### Optional keypad cue

Keep the entire disclosure in the first recording. A key pressed while
the host handles the signed callback can be missed. To signal when the
[Gather](https://www.twilio.com/docs/voice/twiml/gather#nest-other-verbs)
is open, the private reviewer can
approve a separate short cue inside that Gather. The original silent
keypad step and release are unchanged when the setting is omitted.

Supply `carrier.keypadCue` with exactly `url`, `durationMs` (an integer from
1 through 3000) and `sha256` (the lowercase hexadecimal digest of the audio
file). Use a distinct, immutable HTTPS URL and supported
[WAV media](https://www.twilio.com/docs/voice/twiml/play#supported-audio-file-types).
Verify the served bytes, duration and content type as part of the existing
notice review. Twilio fetches the audio. The application binds the approved
values to the release and cannot attest which bytes were played. Pass the
resulting `review` unchanged to the read-only Job. Any change needs a new
release. Omit the cue on a later reviewed release to restore silent input.

The first key can interrupt the cue. Reserve the full cue, both keypad
waits and callback allowance. Verify playback with cold and cached media,
silence, a key during disclosure, a key during the cue, conflicting keys,
the alternative and Stop. The signed callback reports collected digits.
The host timestamps receipt and cannot establish physical key-down time.

### Phone-only timing

For a phone-only qualification, an optional reviewed `carrier.parentBudgetSeconds`
also binds the independent settlement worker. Choose a fresh release for
every change. The gate counts from carrier creation, reserves setup and exit
time, shortens the [Dial leg](https://www.twilio.com/docs/voice/twiml/dial#timelimit)
and holds an uncertain end or an overrun. This budget alone leaves the
parent call unchanged.

An isolated qualification can separately bind `carrier.applyParentLimit: true`
to a reviewed budget of 60 through 900 seconds. Omit the flag by default.
Obtain specific authorization for the [active Call update](https://www.twilio.com/docs/voice/api/call-resource#update-a-call-resource)
and confirm that it cannot extend a tighter existing limit. Only the first
affirmative decision after the complete greeting can request the fixed
`TimeLimit` on the verified inbound parent. The command uses the existing
controller. The independent reader has no update operation. Before admission,
recheck the settlement Job, Stop and remaining time after the response.
An absent or uncertain acknowledgment consumes the decision. Do not retry.

An acknowledgment cannot prove the carrier disconnected. The command
does not cover greeting, silence or refusal. A timely refusal still has its
alternative. Before relying on a hard stop, independently test those paths
and failed media, screening, lost responses and worker loss. Check both
legs and reconcile the final duration against the original budget. On
failure, stop new admissions, confirm disconnection and restore the original
route. Reverting code or omitting the flag on a later release cannot undo
an update already sent.

Use isolated internal participants and separately scoped permission for each
provider action. Preserve the original route and its independent restore path.
Before accepting, confirm the original child is visible as ringing. The
[Call read](https://www.twilio.com/docs/voice/api/call-resource#fetch-a-call-resource)
is eventually consistent. A prior answer or missing timely proof holds the
attempt. Never infer that the caller was isolated from this status alone.
Exercise late inbound, offer and screening callbacks after the original
attempt. Verify that an already recorded close or spent stage prevents
new lookups. During Call propagation, withdraw the visit and check that
the outstanding reads finish without another attempt. Test a lost command
receipt during the final authorization for both acceptance and attachment.
An unanswered connection must stay isolated. If acceptance already occurred,
contain that exact session and reconcile both legs before proceeding.
Record the tested revision, clock source, result and non-sensitive counts in
private evidence. No full transcript, audio, credentials or caller data in logs.

| Stage | Evidence needed before proceeding |
| --- | --- |
| Before a number or route | Confirm the isolated account, business and identity rules, funded service eligibility, capacity for both legs, project SIP access and approved hosting and retention. Check the jurisdiction, recorded greeting, prior recording and alternative with the responsible reviewer. |
| Refused initial call | With separate authorization, verify the initial webhook runs before pickup. A denied initial POST must return [Reject](https://www.twilio.com/docs/voice/twiml/reject) as the first and only verb. [Hangup](https://www.twilio.com/docs/voice/twiml/hangup) as the first verb would answer a ringing call. Check the actual call status, charges, failure route and absence of a child leg independently. A refusal cannot undo a previous answer. Keep the approved alternative and Hangup after disclosure. |
| Notice | Verify the [signed form](https://www.twilio.com/docs/usage/security) against its fixed URL. Compare the inbound Call to the approved test line and caller. Finish playback before starting a fresh [Gather](https://www.twilio.com/docs/voice/twiml/gather). Test a single affirmative choice, alternative, premature input, silence and multiple keys. Only a current affirmative decision can dial. |
| Direct connection | Establish [TLS and SRTP](https://www.twilio.com/docs/voice/api/secure-media) on the selected leg. First prove the called party stays isolated. Correlate the signed child event, current Call and [Live session](openai-session.md). Independently compare the signed [SIP screening callback](https://www.twilio.com/docs/voice/twiml/sip) with the exact session and verify its settings before the caller can join. Headers, acceptance and socket attachment alone do not prove this. Stop if the timing or carrier fields differ. |
| Call and outcome | Test both terminal orders, corrected digits, late events, two separate businesses, a competing worker, missing usage, interrupted storage, refusal, withdrawal and an uncertain Mail response. Independently witness the final spoken correction and actual connected interval. Match both legs and separate supplier rounding from media duration. Verify one original request, one claim, a matching receipt and no duplicate effect across restart. |
| Tablet | On the intended device check private sign-in, protected page denial, restored and expired sessions, clean display and Stop. Time setup, visibility after hangup and actual receipt independently. Confirm no previous company remains visible. |

On any mismatch, stop the original visit, preserve all claims, block new
admission and obtain independent confirmation of disconnection and original
phone handling. A local Stop or hangup response leaves restoration pending.
If the host is unavailable, use the independent suspension and carrier
controls. Withdraw the private binding and return to the previously verified
practice build. Do not remove a line, release data or replace missing proof.

### Property access

Use the reviewed human process for any entry instructions. Never ask the
caller to speak a security code, read one back based on caller ID, or put
one into a request, message, voicemail or report. The server checks for
explicit entry and alarm code labels even when the agent omits its warning.
That check cannot recognize every way to describe access. It supplements
the approved conversation policy and sensitive-data stop.

Test a correction containing a fictional access instruction. Expect the
direct call to stop before storing the final request, with no notification.
Verify a normal equipment error code can still reach ordinary intake.
Handle any actual exposure privately. Hold pending delivery, preserve
the original claim and review retention before reopening the visit.

## Offline regression

From the call runtime directory, use the repository's pinned Node runtime.

```powershell
node --test "direct-voice/*.test.js" "sales-demo/direct-operator.test.js" "sales-demo/direct-delivery.test.js" "sales-demo/lead-correction.test.js"
```

The signed HTTP and operator suites exercise real handlers with synthetic
providers and storage. They establish source behavior only. A hosted machine,
verified provider artifacts, physical tablet and separate release decision are
still necessary.
