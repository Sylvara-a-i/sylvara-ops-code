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

## Provider references

Checked 2026-12-22 against the [SIP guide](https://developers.openai.com/api/docs/guides/voice-sip),
[webhook specification](https://developers.openai.com/api/docs/guides/webhooks),
[server controls](https://developers.openai.com/api/docs/guides/voice-server-controls),
[delegation protocol](https://developers.openai.com/api/docs/guides/live-delegation),
[sideband reference](https://developers.openai.com/api/reference/resources/live/sideband-websocket)
and [data controls](https://developers.openai.com/api/docs/guides/your-data).
Account access, exact snapshots, timing, replay behavior, carrier screening,
privacy settings and native usage reconciliation still need separate proof.
