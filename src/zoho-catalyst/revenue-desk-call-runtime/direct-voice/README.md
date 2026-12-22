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
3. Construct `createDirectHost(options, keys)` with the private project key
   and distinct Twilio read and disconnect credentials. Keep the signing
   credentials separate. Register this same worker with `createVisitOwner`
   and the assignment writer. The operator's signed **Link approved test line**
   action consumes a unique owner and verifies both sides of the link.
   A partial reservation needs investigation. Never rebuild it from a new
   Start or a caller-supplied choice.
4. Give the trusted HTTP server only `createDirectService({ enabled: true,
   workers }).handle`. The immutable table pins exact HTTPS callback URLs,
   including the parent completion callback and the project's incoming event.
   Preserve the original body, method and public URL. Disable body logging,
   redirects, caching, automatic command retries and request inspection.
   Use the same durable effects namespace across workers. Concurrent assignments
   require distinct routing scopes. A later visit cannot take over an old one.
5. Before the first webhook, a separately authorized private host may pair
   the worker with the [notification role](../sales-demo/direct-delivery.md)
   using `createVisitReconciler(voice, sender)`. Retain the promise returned
   by one explicit `arm()` call. Supervision wakes it at verified closure.
   The wake-up confers no permission. The worker rereads both terminals,
   original ownership, current consent, final corrected intake, independent
   confirmation and media timing before persistence. It checks the stored
   request again before attempting the original notification claim.
   Observe the result privately. Never block the HTTP response on this task.
6. On worker loss or a delayed event, inspect the original records. The same
   private reconciler can run once on a cold host. Its `afterDisconnect()`
   variant waits briefly for missing evidence only. Neither operation may
   repeat an attempted submission. A missing command result stays uncertain.
   Never use the tablet as a delivery trigger.
7. Supply only the read role to the operator. Alias arrival and dedicated
   mailbox observation are distinct, separately qualified alternatives.
   Show **Received by Sylvara** only after independent alias verification.
   Keep office acknowledgment, follow-up and the fictional seven-day sample
   separate. The [analytics projection](../sales-demo/analytics-projection.js)
   contains demo timing only and cannot authorize paid usage.

## Qualification before activation

Use isolated internal participants and separately scoped permission for each
provider action. Preserve the original route and its independent restore path.
Record the tested revision, clock source, result and non-sensitive counts in
private evidence. No full transcript, audio, credentials or caller data in logs.

| Stage | Evidence needed before proceeding |
| --- | --- |
| Before a number or route | Confirm the isolated account, business and identity rules, funded service eligibility, capacity for both legs, project SIP access and approved hosting and retention. Check the jurisdiction, recorded greeting, prior recording and alternative with the responsible reviewer. |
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

## Offline regression

From the call runtime directory, use the repository's pinned Node runtime.

```powershell
node --test "direct-voice/*.test.js" "sales-demo/direct-operator.test.js" "sales-demo/direct-delivery.test.js" "sales-demo/lead-correction.test.js"
```

The signed HTTP and operator suites exercise real handlers with synthetic
providers and storage. They establish source behavior only. A hosted machine,
verified provider artifacts, physical tablet and separate release decision are
still necessary.
