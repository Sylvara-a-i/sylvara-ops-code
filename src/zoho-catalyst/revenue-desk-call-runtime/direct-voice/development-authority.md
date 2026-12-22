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
   release. Resolve only the privately recorded execution ID. Do not accept
   an ID from a callback, search for the latest Job or submit a Job on a
   missing read. Return an array with exactly one fresh observation carrying
   `release`, `observedAt` in Unix milliseconds and `record`, the independently
   fetched scheduler response. Keep scheduler data out of logs.

## Start and switch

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

After Link and before opening the line, verify the running settlement Job,
its remaining execution time and its independently readable reservation.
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
approval and effect records. Withdraw both private bindings, restore the
previous verified handling and verify it before reopening the line.
