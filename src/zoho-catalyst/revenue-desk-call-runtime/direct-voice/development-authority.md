# Direct demo call authority

The [private host](development-authority.js) assembles one internal
Development line before traffic arrives. It is disabled by default. No
provider setup, automatic deployment, account permission or route is included.
Keep the practice client and its journal independent.

## Prepare privately

1. Confirm the signed [direct operator](../sales-demo/direct-operator.md)
   Start, project, original operator, business and active assignment.
   Verify permissions independently. A frozen SDK object alone cannot
   establish table rights or a separate provider identity.
2. Supply two distinct restricted user readers for the visit journal and
   effect records. Use separate strict admin SDK clients for assignment
   and effect inserts. Pin all four to the same approved Development project
   with immutable SDK configurations. Neither reader may inherit an admin
   grant. Recheck each source through its own reader after writing.
3. Prepare the exact frozen binding described by `entry` in the host. Use
   independent random credentials for operator and Live control, separate
   Twilio read and disconnect roles, the approved policy and signed media.
   Keep credentials, prompts, destinations and populated settings out of
   the checkout, incoming operator requests, browser storage and logs.
4. Bind the original approval reader, the independent final correction and
   media reader, and a suspension operation scoped to this release. Verify
   that a lost suspension response can be reconciled without repeating the
   command. These private capabilities cannot be supplied by an HTTP client.
5. Supply the frozen `settlementJob` binding used by the
   [direct Job](../sales-demo/direct-delivery.md#one-settlement). Match its
   project, Function, pool, unique Job name and visit window. Provide a
   separate read-only `readSettlement(selection, signal)` for that one
   release or the [restricted scheduler reader](#restricted-scheduler-reader).
   Resolve only the privately recorded execution ID. Do not accept
   an ID from a callback, search for the latest Job or submit a Job on a
   missing read. Return an array with exactly one fresh observation carrying
   `release`, `observedAt` in Unix milliseconds and `record`, the independently
   fetched scheduler response. Keep scheduler data out of logs.

### Pin the carrier signature

For an isolated phone-only qualification, the private carrier binding can
use `webhookKey` with exactly `id` and `secret`. Omit `authToken` in that
binding. Keep the [Twilio signing key](https://www.twilio.com/docs/usage/webhooks/webhook-shared-keys)
separate from both call API roles. Use the original secret string and
`HMAC_SHA256`. The release binds the key identifier and algorithm. The
existing account-token binding remains separate and accepts no shared-key
header. Neither mode falls back to another credential.

Before routing, independently check that the intended subaccount and Voice
events support this setting. Under separate approval, test the setting on
a private receiver with no effects. Confirm delivery and local signature
validation independently. Verify exact URL coverage for the inbound path
and all six child callbacks using the [rule configuration](https://www.twilio.com/docs/usage/webhooks/webhook-rules).
Avoid account defaults. Wait for the operation to complete and read back
the effective configuration. Confirm that the installed host preserves
both signature headers, the public path and the original form fields.
Suspend and drain the visit before changing keys or rules. Require a new
review and Link after rotation. On missing or mixed signatures keep the
line closed and reconcile the configuration before retrying.

### Verify the direct effect reader

Use the restricted effects auditor against the existing unique varchar
`OPERATION_KEY`. For a direct decision with more than five keys the reader
uses a single [ZCQL list condition](https://docs.catalyst.zoho.com/en/cloud-scale/help/zcql/where/).
This requires compatible [column and parser behavior](https://docs.catalyst.zoho.com/en/cloud-scale/help/zcql/syntax-exceptions/).
Encrypted `CONTENT` stays out of the predicate. Other progress groups
keep their existing reads.

The Live monitor reads the original call, worker and closure records
together. Both local and remote monitors must stop on a final record
from another session. A continuing call still requires a fresh tablet
approval and an independent check for withdrawal and Stop.

Before enabling a line, use an authorized isolated fixture to read six,
seven and fifteen operation keys with known present and absent events.
Verify the exact matching keys, row identities, seals and missing results
against the independent record. Reject a partial or failed query. Never
retry with a different filter or infer success from response order.
Confirm that Stop and withdrawal still prevent later effects. If the
provider cannot prove these reads, keep admission disabled and retain the
previous package. Local tests do not establish provider behavior or cost.

### Restricted scheduler reader

For a US Development project, use `settlementAccess` in place of
`readSettlement` on the private authority binding. Supply a frozen object
with just the pinned `organizationId`, `resolveExecution(selection, signal)`
and a separate `getAccessToken(signal)`. Link and Stop do not resolve a credential.
For a reserved visit the resolver must return exactly one row containing
`organizationId`, `projectId`, `release`, `jobId` and `expiresAt` (receipt
expiry in Unix milliseconds). Resolve the execution from
its original private scheduler receipt. Use strings for IDs. Hold any
uncertain submission and never look up the most recent execution.

Independently confirm a separate credential limited to
[`ZohoCatalyst.job.READ`](https://docs.catalyst.zoho.com/en/api/code-reference/job-scheduling/job/get-job/)
and the intended organization and project. A response cannot prove the
credential's permissions. Keep it in protected configuration. Never put it
in a build, Job parameter, callback, operator response or log. The
[reader](settlement-reader.js) compares the execution with the stored
reservation before asking for a current access token and making one
Development GET. Only the verified ID returns to
the call service. It cannot create, list or retry Jobs or refresh credentials.

With separate authorization, compare the original scheduler receipt, one
operator observation and the running worker's identity. Check the account,
environment, project, pool, target, request settings and zero retries. Test
a mismatch offline before opening the line. If the lookup fails, keep calls
paused, retain the original receipt and verify Stop and restoration. Roll
back the matched authority bindings together after containment. Do not
switch to an admin credential or repeat a submission.

## Separate Advanced I/O entries

For a host that starts afresh on each request, build three independent
functions from the same reviewed commit. The [entry](../sales-demo/development-direct-authority-entry.js)
binds exactly one listener at build time. Do not run the long-lived owner
below alongside these functions. Keep the existing practice application,
Live worker, settlement Job and Mail listener separate.

| Build target | Exact public POST path | Authentication |
| --- | --- | --- |
| `demo_direct_carrier` | `/server/demo_direct_carrier/admit` and its signed carrier steps | Twilio signature for the exact public URL and form |
| `demo_direct_control` | `/server/demo_direct_control/call` | Live supervisor and original release |
| `demo_direct_link` | `/server/demo_direct_link/visit` | Operator host and original visit |

Use the [same private build procedure](../sales-demo/direct-delivery.md#private-development-packages)
and the offline SDK cache. Keep the three bindings, private modules and
unused outputs under the ignored `.codex-tmp`. From the call runtime run
only the approved build for each target.

```powershell
python -B scripts/build-demo-job.py --worker demo_direct_carrier --binding $carrierBinding --output $carrierZip
python -B scripts/build-demo-job.py --worker demo_direct_control --binding $controlBinding --output $controlZip
python -B scripts/build-demo-job.py --worker demo_direct_link --binding $linkBinding --output $linkZip
```

Each private module exports only a synchronous `resolveAuthority()`. It
returns a frozen selection with `origin`, `sourceRevision`, `pathMode`,
`previousRelease` and `initial`. Match the project, Development origin,
source, operator and visit across all three. Supply the same frozen
`initial` described above, omitting both admin writers. Bind settings
privately before traffic. Never resolve a release from the request.
Use `previousRelease: null` only for the original Start.

Pin `pathMode` to `public` if the platform passes the whole path, or
`mounted` if it removes exactly the selected function prefix. Prove the
choice with approved non-calling fixtures before opening any route.
Withhold service if the platform rewrites headers or bodies, hides
duplicates, accepts client-supplied platform credentials, changes paths
or starts the observed clock too late. The keypad clock starts when the
handler receives the request, before reading bytes or opening SDK clients.
Verify actual greeting playback and input timing independently.

After authentication, initialize two fresh strict admin clients from
platform context only. They share the same project grant. Verify SDK
initialization independently on each mount, including the platform user
context required by the pinned SDK. Never synthesize missing credentials
or forward operator cookies to a carrier callback. Each restricted reader
exposes only its frozen original `config`, strict user `credential` and
bound `zcql` function. Verify separate identities and SELECT-only grants.
Check encrypted storage, application permissions and logging before use.
Verify cold latency under the shared deadline of at most five seconds.
Keep `SYLVARA_DEMO_AUTHORITY` off until each check and separate approval.

### Link the next visit after a cold start

1. Contain the line and verify the previous call, request, delivery and
   Stop or expiry. Keep the old channel decision and journal intact.
2. Pin the new selection to the previous release. Only the operator
   selection may also include a frozen `predecessor` with that old
   `initial` (without writers) and its own `previousRelease`. Keep the
   same operator and rotate both channel credentials. Check the chain
   against the signed Start and Link, including the original Stop.
3. Use **Link approved test line** once. The authenticated action repeats
   the original closure and approval checks on both sides of the channel
   reservation. A partial reservation grants no Link. Reconcile a lost
   response using the exact original pair before any further action.
4. After independent Link readback, remove the optional predecessor from
   the operator selection. Keep the immediate digest on every target.
   Confirm all three cold entries and Live can verify the same decision.
   Verify the dedicated running Job as described below before opening the
   line. No command from the previous visit may affect its successor.

Stop for the current visit does not require its predecessor's reader.
An unconfirmed cold replica cannot prove it owns the active channel if
the current effect reader fails. Treat that Stop as unconfirmed and use
independent containment immediately. A warm instance's fallback does not
prove the cold path works.

## Long-lived host

Only after separate approval, enable `SYLVARA_DEMO_AUTHORITY` with value
`enabled` on the reviewed Development runtime. Await
`openDevelopmentAuthority({ enabled: true, projectId, initial, previousRelease }, signal)`
before exposing a listener. Use `null` for the first release or the immediate
predecessor's digest for an already selected successor. Startup only reads.
It never claims a Link. Keep the host's `advance` private.

Mount `endpoints.carrier` for signed carrier requests. Restrict
`endpoints.control` to the Live worker and `endpoints.operator` to the
operator host. Each receives native Node request and response objects.
Do not combine them on a caller-selected route. The [platform's Node
interface](https://docs.catalyst.zoho.com/en/serverless/help/functions/advanced-io/)
must separately pass the [raw request checks](README.md#separate-hosts)
on every ingress. Withhold traffic if the host parses a body, changes a
signed path, loses duplicate headers or starts timing after a lookup.

Verify one **Link approved test line** and read it back independently.
Of competing cold hosts, only the recorded channel pair can serve this visit.
Drain other replicas. Reload the same reviewed binding on every serving
instance. Verify both hosts before permitting a call. For a replacement
follow the [reuse procedure](README.md#reusing-the-internal-test-line) and
call the private host's `advance(currentRelease, nextBinding, signal)`.
Keep the same listener budgets and paths. A cold successor can confirm
an existing Link. An incomplete selection needs independent reconciliation
from the original pair. Never repair an ambiguous write with a second Link.

## Check readiness after Link

For a [phone-only qualification](../sales-demo/direct-delivery.md#phone-qualification-without-mail),
pin `mode: 'qualification'` on the original private binding and preserve
it on any predecessor. Omit that field on an alias delivery visit. Changing
the purpose requires a new signed visit. Verify which Job build is installed
independently of scheduler status.

After Link and before opening the line, verify the running settlement Job,
its remaining execution time and its independently readable reservation.
The operator can use **Check request service** for the running observation.
Budget one additional scheduler read per explicit check of a reserved Job.
The operator channel checks its existing Link, reservation, original release
and absence of a caller. It also withholds confirmation when the link cannot
fit the notice, keypad step, Dial setup and even one whole second of audio.
The timestamp marks the operator server's response observation. A passed
check cannot establish the installed build, remaining Job time, voice
service, actual route or permission to call. The display and normal request
refresh never start this lookup.

For a phone qualification with an explicit parent budget, the worker
reserves that whole call plus the bounded work after disconnect. The
reservation binds one exclusive pickup deadline to the original Job and
release. It uses the earlier of link expiry and the worker's remaining
execution time. A poll in progress, the poll gap, the closing poll, the
closure wait, two scheduler reads, storage and the final no-send check
must all fit. This is a conservative check at reservation. A later
shutdown, slower provider or reduced execution budget can still interrupt
settlement. Verify the installed worker and the observed timing separately.

Rehearse a short link and a scheduler or carrier read that crosses the
cutoff. Expect an unconfirmed tablet check and refusal before pickup.
An older reservation without the cutoff cannot start this budgeted call.
Keep the signed original for reconciliation. Roll back the authority and
worker together with the line closed. Never replace a spent Job. A call
admitted in time can finish under its existing limits. Verify the
alternative after a decline and confirm Stop separately. Preserve any
earlier claims and reconcile the original visit without redialing.

The authority checks the same reservation, execution and scheduler policy
before playing the greeting, admitting an affirmative keypad choice,
authorizing Live acceptance and releasing the screened call. Include these
four additional read pairs in the normal one-call budget. Repeated signed
events can require additional reads. Test timing and actual permissions
before enabling the line. If the Job is unavailable, keep the alternative,
Stop and original terminal readback working. A running observation cannot
guarantee completion. Reconcile missing evidence without reissuing the Job.

## Contain and withdraw

Exercise Stop after closing the tablet and after disabling a reader. Prove
the original veto or independently observed suspension and check both legs.
Never infer restored phone handling from an HTTP reply. For an unconfirmed
host or missing channel decision, isolate ingress and contain the original
line through the independent provider controls. Preserve the assignment,
approval and effect records. Withdraw the matched private bindings, restore the
previous verified handling and verify it before reopening the line.
