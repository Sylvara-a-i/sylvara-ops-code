# Inbound GPT-Live session

[The adapter](openai-session.js) is disabled by default. It installs no
listener, credentials or route. Run the following in this directory with
Node 24. These suites use synthetic data and injected transports.

```sh
node --test openai-session.test.js openai-transport.test.js handset.test.js
```

## Before allowing a call

- Verify the same isolated project supports inbound SIP, the approved model,
  the selected Responses backend, authenticated call controls and sideband.
  Include the backend and any mirrored data in the cost and privacy review.
  Require TLS signaling and SRTP media. Keep other incoming handlers off.
- Both hosts require the [signed Live incoming event](https://developers.openai.com/api/reference/resources/webhooks)
  to report `data.sip_media_security` as `srtp` on the original SIP session.
  A carrier request for encryption or a SIP header cannot replace this
  observation. Unknown, absent or clear media blocks acceptance. This proves
  negotiation on that leg only. Verify signaling and actual audio timing
  separately. Drain previous workers and review a fresh visit fingerprint
  on both hosts before enabling. Never backfill old acceptance records.
- Deliver the complete approved notice and collect fresh permission at the
  carrier. Independently match the provider leg and original, active visit.
  The two SIP headers only locate candidate evidence. Even a signed webhook
  with matching headers cannot grant permission or choose a company.
- **Keep playback held until verified.** Accept initializes the session
  before the sideband attaches. The sideband cannot gate playback. Prove the
  carrier can withhold conversation until the verified start or qualify a
  screened connection. Keep the route off if this cannot be demonstrated.
- Use one immutable, server-selected policy for the original visit. Bind its
  exact version, instructions, voice, backend model, backend instructions
  and the two allowed tools to that authorization. Review the live response
  shape before enabling. Always send `store: false` and
  `delegation.responses.include_input_audio: false`. The [sideband schema](https://developers.openai.com/api/reference/resources/live/sideband-websocket.md)
  permits both false defaults to be omitted in start and close snapshots.
  An explicit conflicting or null value blocks verification. Neither the
  settings nor their omission establishes zero retention.
  The sideband receives reflected media and text even when the application
  discards them. Disable payload logging and tracing throughout the host.

## Host boundary

Pass the original bytes, Web Headers, endpoint signing secret and trusted
clock to `verifyIncoming`. Only its in-process result can open the adapter.
Reverify every delivery. Reserve the webhook, original call and session
under one durable decision with independent readback before any POST.
A repeated or uncertain decision requires reconciliation. Never retry an
accept, reject, tool result or hangup to discover what happened.

Inject [`createOpenAITransport({ apiKey })`](openai-transport.js) using
the protected project key. HTTPS controls and the WSS attachment are
restricted to OpenAI's Live session paths. The transport uses the
[Node 24 bundled Undici upgrade](https://github.com/nodejs/undici/blob/v7.16.0/lib/web/websocket/connection.js)
with an authorization header and redirect rejection. Verify the runtime
image supports this extension, uses standard TLS verification and has no
custom dispatcher, retry layer or request logging. Test the private host
with a separately approved isolated call before any route release.
Attachment installs both handlers before returning and never issues a
second start. Missing the initial snapshot stops the call.

The host's `authorize` must return exactly `true` for each action on the
pinned session. Independently recheck the active visit and consent before
acceptance, attachment, start, tools, replies and settlement. The `start`
action follows the checked `session.started` snapshot. Only a durable,
independently confirmed decision at that boundary may release carrier
screening. HTTP success and WSS attachment alone are insufficient. After Stop
only scoped containment and unverified usage readback may remain. Maintain
a separate carrier watchdog for revocation, expiry, lost connectivity and
host failure. A successful hangup response is insufficient to prove that
the caller disconnected.

- `onTool` receives only the allowed function name, validated field set
  and identifiers. Check business values, callback version and permission
  against the original call. Persist withdrawal immediately. Return true
  only after confirming ownership and readback. Reserve tool calls durably.
  The local replay check cannot protect a second worker or a restart.
- `onTerminal` receives the close reason, supplier seconds, backend token
  counts observed and a verification flag. Persist a hold on missing or
  conflicting evidence. Only a normal verified close may advance to
  independent carrier and intake reconciliation. Supplier seconds count
  cumulative billable time. Keep exact conversation duration separate.
  A socket loss without the final event leaves no confirmed terminal record.
- On any hold stop new effects, contain both legs, reconcile the original
  private evidence and verify restoration. Retain the prior operator build
  and disable this adapter before reverting its source.

## Reconciling the supplier charge

Use the final [Live duration and delegated response usage](https://developers.openai.com/api/docs/guides/voice-latency-cost?voice-api=live).
Each response contributes once. The private terminal and request evidence
carry input and output totals. Where every response supplies them, keep
cached reads, total writes and the write counts by lifetime. A missing
category is unknown. A contradictory cache breakdown leaves the base
totals available for investigation without discarding the service request.

Count [announced work](https://developers.openai.com/api/docs/guides/live-delegation#handle-responses-delegation)
as pending immediately. Match the outer delegation and any announced response
ID before accepting a tool. When a tool result actually requests a
continuation, require the next distinct response on that delegation.
Check that association against the provider before any release. The
preceding completion alone cannot confirm the continuation ran.
Until the work completes, withhold keypad confirmation and
settlement. A held terminal may retain the subtotal from completed responses.
With no observed subtotal its token count is unknown. Neither case establishes
a complete cost. Never replay work to recover missing usage.

Before a private run, verify both hosts use the same reviewed revision.
An older worker must fail admission. Check an interrupted delegation after a
correction, then inspect the original terminal through the independent reader.
Expect a hold with no request release, review copy or notification. Separately
verify one matching completed response and an unchanged count after replay.
On mismatch suspend the visit, reconcile both legs and restore both builds
together while the line remains disabled. Do not replace historical receipts.

Match the approved backend model, service tier and actual rates to the
supplier statement. Check the [context pricing rule](https://developers.openai.com/api/docs/pricing)
per response. A session total above the short-context threshold does
not establish which requests crossed it. Hold mixed or unknown rates
for separate reconciliation.

[Cached reads and writes](https://developers.openai.com/api/docs/guides/prompt-caching)
are part of input. Subtract them before pricing ordinary input. Use either
the split or the applicable total for writes, never both. Hold unresolved
costs, including a missing split where write rates differ. A supplier
counter cannot release customer minutes or lift a usage hold.

Before enabling, verify both hosts accept the reviewed counters. Recheck
one corrected request after restart, including an explicit zero, a missing
category and a duplicate completion. Confirm the original request remains
single and no counter or raw provider event appears on the tablet. On a
mismatch drain the visit and restore both prior builds together. Do not
replace an existing terminal receipt.

## Optional backend check for a fictional qualification

Leave both policy fields absent for the original protocol. A new owner-approved
qualification may specify `backendServiceTier` as `default` (standard) and
`backendMaxOutputTokens` as a safe integer of at least 16. There is no
selected maximum. Verify the particular backend supports the chosen value.
Both private hosts bind the pair to the approved configuration. The
[accept request](https://developers.openai.com/api/reference/resources/live/subresources/sessions/methods/accept)
sets `service_tier` and `max_output_tokens` under `delegation.responses`.
Require the model and both settings in the initial `session.started`
snapshot before releasing screening.

Read `backendCost` only on the original private terminal. Its `responseCount`
counts distinct correlated responses with usable token totals, including
continuations and any measured interrupted work. Its `peakOutputTokens` is
null when none were measured. A `matched` status requires a verified close,
at least one response and matching model, tier and limit on each final
response and the closing snapshot. Any reported creation-time conflict or
output over the maximum also leaves the status `held`. Missing new cost
fields after startup keep costs under review without invalidating a correct
request. The original safety checks, withdrawal and Stop still apply.

Before relying on this check, verify the [sideband events](https://developers.openai.com/api/reference/resources/live/sideband-websocket)
on an authorized qualification. Compare the independent terminal read with
the approved release and supplier records. A match cannot prove the invoice
or cap a call. Input, additional responses and active Live time including
silence still need a separate budget. On drift withhold further tests and
restore the prior pair of builds with the line disabled.

## Reviewed text for a fictional qualification

Saved audio stays off. Use consented redacted text for quality review only
when a separate privacy decision covers that purpose. The historical
temporary-processing approval grants no storage. Keep the route off without
approved notice, choice, withdrawal, alternative, access and deletion evidence.
A qualification copy is never a company-facing transcript.

1. In the private carrier settings, an optional `conversation` decision is
   limited to `qualification`. It pins the `fictional_qa` purpose, reviewed
   [notice and alternative](../scripts/review-direct-media.js) version, opaque
   archive and reviewer references and absolute deletion deadline. A change
   requires a new release. Match the exact decision in every fresh grant and
   require transcription approval and tested deletion. Match the separately
   compiled capture policy on the Live worker. Never send that policy or
   storage material in the Live session configuration.
2. Provision the private archive only on the control role. Use a dedicated
   secret key, expiry enforced independently by storage, one insert per key
   and a separate exact read. Withhold this capability from the operator,
   carrier, session host, settlement Job and reporting. The package includes
   no store provisioning, automatic activation or deletion privileges.
   Keep payloads out of access logs, traces, exceptions, journals and backups
   without equivalent protection. Verify provider and delegated retention
   separately. Prove actual removal on expiry and withdrawal before use.
3. After verified start, wait for the existing host monitor to see the
   carrier screening receipt for this session. An early fragment, a conflicting
   replay, missing speaker, malformed timing or overflow withholds the text.
   Slow screening can therefore leave no usable transcript. Discard audio.
   Append [caption fragments](https://developers.openai.com/api/docs/guides/live-conversations#transcript-deltas)
   in arrival order. Keep repeated words but skip the same event ID.
   Adjacent fragments from the same speaker form display groups with
   approximate time ranges. They cannot prove exact turns, completeness or
   [what a caller heard](https://developers.openai.com/api/docs/guides/voice-server-controls?voice-api=live#receive-reflected-audio).
4. On verified closure, independently commit usage first. Before sending
   any masked text, require fresh consent, owner, screen and terminal checks.
   Check again at the archive. The [fictional test filter](conversation-text.js)
   favors masking, can hide useful details and cannot guarantee anonymity or
   detect every withdrawal. It never approves access or issues a call command.
   Keep confirmed contact data in the restricted request. Stop, withdrawal,
   uncertain approval or missing closure prevents a new review copy.
5. Store only the encrypted, screened projection in the private archive.
   Require independent readback before acknowledging the digest in the
   journal. A withheld or incomplete result records only a disposition.
   Reconcile spent keys and missing confirmations without retrying a write.
   A failed review copy cannot reverse a verified call close. Revoke review
   and quarantine any uncertain copy pending removal. Keep the archive
   expiry process in force during rollback.
6. The [separate reviewer](../scripts/review-direct-conversation.js) needs
   authenticated, current permission for that exact receipt, reviewer and
   key both before and after its read. Check the digest, authenticated
   envelope, time limit and minimized text again. Return nothing on a
   mismatch. A denied read alone cannot prove deletion. Verify the caller's
   actual readback independently of captions and office acknowledgment.
   Do not attach the review copy to the tablet, Mail, CRM, billing, reports
   or customer portal.

For the isolated qualification use the [private review host helper](../scripts/qualified-conversation-review.js).
Pin the original selection, release and clock on the server. Supply a
read-only effects reader and separate permission and archive readers.
The permission reader must authenticate the one reviewer, match the
original consent receipt and check for withdrawal. Never let the browser
choose the call, purpose, identity, key or archive. The helper checks the
original call and closing records around one archive read. It needs
no live voice access and remains outside the worker packages.

Treat a missing or disputed result as unavailable. Resolve the original
receipt privately without repeating the call or the archive write.
Keep access off until the independent reads, storage, removal and backup
controls have been verified separately. Removing this reader leaves the
original removal deadlines in force.

For removal checks include every reserved review key, even if an archive
write lost its acknowledgment. The reservation records the deadline and
digest before the insert. Only a separate, confirmed readback can support
review. Never repeat the write to try to obtain that confirmation.

At the original deadline use the [presence check](../scripts/qualified-conversation-retention.js)
with the same pinned qualification, restricted effects reader and a
separate metadata-only reader. Provide no archive key or content access.
Check once more after the agreed recovery interval, before the original
journal expires. Record the two observation times privately. A missing,
denied, late or incomplete response is unknown. A copy that remains or
reappears needs containment and reconciliation. A withdrawal keeps
content closed and the removal obligation in force. Verify storage and
backup removal separately even when both reads observe absence.

Run the [split-host tests](conversation-archive.test.js) plus
[`qualified-conversation-review.test.js`](qualified-conversation-review.test.js),
`conversation-text.test.js`, `development-authority.test.js` and the
ordinary Live suites. Exercise two reviewer identities, a changed deadline,
a late opt-out, an interrupted archive write and an expired read in isolated
Development before seeking native acceptance. On a real qualification,
match the notice, keypad result, final spoken correction and saved request
with an independent participant observation. Keep unconfirmed facts held.
To revert, suspend the release, contain outstanding calls, revoke the
archive grant and use a separately reviewed release without text capture.
Never substitute old media under the new version.

## Optional handset check for one fictional call

Use the split host in `qualification` only. Keep ordinary calls and the
opening consent choice unchanged. The second key supplies independent
evidence of an action on the phone. Neither a key nor a completed AI
response proves that words reached the speaker.

1. Before linking, privately prepare two reserved fictional callbacks with
   one of the last two digits different. Use [prepareHandsetCheck](handset.js) with the
   protected key, selection revision and both numbers in order. The fifth
   argument defaults to `independent`. Choose `hold` only for a separately
   approved phone check with unmeasured, nonbillable usage. Bind the two
   commitments and timing decision as `carrier.handset` and the matching review.
   Require the same `handset` and `handsetApproved: true` on the current
   grant. Pin the two host policies together. Keep both answers out of the
   model instructions, operational receipts and logs.
2. Confirm the approved notice, affirmative choice, signed carrier screen,
   Live start and current owner. Review both instruction sets for a complete
   unconfirmed intake at revision one and an unconfirmed correction at
   revision two. After the corrected draft is accepted, read the corrected
   callback, service address and action back to the participant.
3. Only after hearing the full correct readback, the participant presses
   **2** once and then **says** they agree. The
   [inbound SIP event](https://developers.openai.com/api/reference/resources/live/sideband-websocket.md#transport.dtmf.received)
   goes only to the sideband. It does not prompt the model to continue.
   Require the spoken answer before the terminal third revision. Keep the
   entire corrected intake identical except for the confirmation flag.
   End on withdrawal, ambiguity or a mismatch. No office action follows.
4. Supply the same reviewed `readConfirmation(target, signal)` in the
   private authority, probe and operator display. Return no rows for
   missing evidence and at most one row with the original target fields,
   the independently chosen `callbackNumber` and the following evidence.
   For independent timing the target names the call, session and admission.
   Require `status` of `media_observed` and independently observed
   `connectedAtMs` and `closedAtMs`. For a timing hold the target contains
   only `release` and the selection `revision`. Return `status` of
   `callback_preselected` from a private record fixed before linking.
   Never fill in future call keys or times. The worker verifies the
   original call, session and admission separately. Never switch modes
   on a missed read. Both require the draft chain, acknowledgment, unchanged final,
   verified Live close and both original carrier records.
   A hold requires the final before either carrier end second. The request
   can be checked privately. Usage stays held and nonbillable, with no AI
   duration. Keep rounded supplier totals for cost reconciliation only.
5. Record the participant's observation before showing the tablet. Compare
   the corrected request and independently confirm the outcome of any text
   review. A premature caption can suppress the whole review. A stored
   request cannot clear a missing, incomplete or disputed observation.

Run `node --test handset.test.js conversation-archive.test.js direct-settle-entry.test.js`.
Before use, verify [SIP keypad transport](https://www.twilio.com/docs/voice/api/sip-interface),
the approved timing mode, scripts, available time and containment on the
actual route within separate authority. On failure, stop admissions, verify
both disconnects and reconcile the original visit. Revert both hosts to the
previous reviewed release. Never carry an acknowledgment into another call.

## Provider references

Checked 2026-12-22 against the [SIP guide](https://developers.openai.com/api/docs/guides/voice-sip),
[webhook specification](https://developers.openai.com/api/docs/guides/webhooks),
[server controls](https://developers.openai.com/api/docs/guides/voice-server-controls),
[delegation protocol](https://developers.openai.com/api/docs/guides/live-delegation),
[sideband reference](https://developers.openai.com/api/reference/resources/live/sideband-websocket)
and [data controls](https://developers.openai.com/api/docs/guides/your-data).
Account access, exact snapshots, timing, replay behavior, carrier screening,
privacy settings and native usage reconciliation still need separate proof.
