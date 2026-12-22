# Inbound GPT-Live session

[The adapter](openai-session.js) is disabled by default. It installs no
listener, credentials or route. Run the following in this directory with
Node 24. Both suites use synthetic data and injected transports.

```sh
node --test openai-session.test.js openai-transport.test.js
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

Run the [split-host tests](conversation-archive.test.js) plus
`conversation-text.test.js`, `development-authority.test.js` and the
ordinary Live suites. Exercise two reviewer identities, a changed deadline,
a late opt-out, an interrupted archive write and an expired read in isolated
Development before seeking native acceptance. On a real qualification,
match the notice, keypad result, final spoken correction and saved request
with an independent participant observation. Keep unconfirmed facts held.
To revert, suspend the release, contain outstanding calls, revoke the
archive grant and use a separately reviewed release without text capture.
Never substitute old media under the new version.

## Provider references

Checked 2026-12-22 against the [SIP guide](https://developers.openai.com/api/docs/guides/voice-sip),
[webhook specification](https://developers.openai.com/api/docs/guides/webhooks),
[server controls](https://developers.openai.com/api/docs/guides/voice-server-controls),
[delegation protocol](https://developers.openai.com/api/docs/guides/live-delegation),
[sideband reference](https://developers.openai.com/api/reference/resources/live/sideband-websocket)
and [data controls](https://developers.openai.com/api/docs/guides/your-data).
Account access, exact snapshots, timing, replay behavior, carrier screening,
privacy settings and native usage reconciliation still need separate proof.
