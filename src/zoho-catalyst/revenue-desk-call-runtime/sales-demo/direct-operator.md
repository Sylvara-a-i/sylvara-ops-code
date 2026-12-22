# Private direct visit operator

The [entry](development-direct-operator-entry.js) is a disabled Development
candidate for one internal fictional visit at a time. Use the same hosted
sign-in and [bookmark](development-client/index.html). The previous
`demo_operator` and its journal stay available for practice. This package
cannot select Leads, continue enrollment, issue carrier commands, read
mailboxes or send messages. A private adapter needs separate source review.
A matching digest alone does not qualify its behavior.

## Installation prerequisites

Obtain separate installation and test authorization. Identify the exact
Development project, installed client and function versions and restoration
path. Require hosted authentication for both GET and POST and public signup
off. Confirm the exact signed-in App User, approved project and origin.
Verify that the installed Node 24 runtime meets the
[minimum patch](development-job/job-identity.js) and that the pinned SDK
still enforces strict roles. Leave `SYLVARA_DIRECT_OPERATOR` unset unless the
isolated function has been approved for enablement. It accepts only `enabled`.

Use a separate empty `DemoDirectVisitsV1` journal in that project. Follow the
practice schema for its required unique 64-character operation and revision
keys, required event kind and encrypted content. Disable search indexing.
Preserve `DemoOperatorEventsV1` and all old rows. Never clear an existing
journal to prepare a visit. Verify the actual permissions and constraints
before use.

- Restrict journal inserts to the authenticated operator's server-side
  Start, Stop and manual review, plus the independent assignment worker's
  single Link. No direct access for the operator's browser identity.
- Require two separate restricted read identities, one for the direct
  journal and another for the approved demo effects. Verify SELECT only,
  project and environment, query shape, original source and denied writes
  independently. A JavaScript client declaring user scope is insufficient.
- Keep both host roles and the binding outside Git. Supply no secrets in
  source, client assets, arguments, logs, receipts or shared build output.
  Restrict access to the resulting private archive.

## Build from the reviewed revision

Run from the call runtime with the approved offline dependency cache and
a patched Node 24 runtime. Use a matching clean checkout. The Python builder
checks the public dependency list and blobs, lock, hashes and role imports.
It loads the public package before adding the private files. It does not
execute or install a private adapter.

```powershell
python -B scripts/build-demo-job.py --direct-operator --revision $reviewedCommit --binding $approvedBindingFile --output $unusedPrivateZip
```

Use an unused output under the checkout's ignored `.codex-tmp`. The private
binding contains `operator`, `displaySha256` and `controlSha256`. The operator
contains the target `demo_direct_operator`, project ID string, Development
origin and two separate digests. Bind `operatorDigest` to the lowercase
invited email and `operatorSubjectDigest` to the JSON array of
`catalyst-operator/1`, the project ID and the exact App User ID string.
Use UTF-8, compact JSON and lowercase SHA-256 hex. A replacement user with
the same email needs a separate review.

Place the two individually reviewed modules in `.codex-tmp/direct-operator`.
Each exports a frozen object with only the indicated method.

| Role | Responsibility |
| --- | --- |
| `private-visit-display.js` | `resolveDisplay(selector, signal)` verifies the exact project, operator, revision and link. Return the frozen display inputs specified in [displayFor](development-direct-operator-entry.js). The embedded approval selector excludes the visit key. Keep the two strict read clients separate. Supply independent correction and connection evidence and no writer. |
| `private-visit-control.js` | `resolveControl(selector, signal)` resolves the exact original three-field selector even after tablet closure. Return the frozen selector, fixed private URL, release and credential required by the [private client](../direct-voice/operator-link.js). Never select a successor by time. |

## Test and contain

1. Verify signed-out denial and confirmed App User sign-in. Use **Direct
   visit**, prepare the approved fictional plumbing example and read the
   Start back. Confirm practice can neither see nor close it.
2. Follow the [split call procedure](../direct-voice/README.md). On the
   private authority use `createDemoLine` with `operatorLink` on each entry
   and mount its `operatorHandle` separately from `controlHandle`. The two
   channels have distinct fixed URLs and independent credentials. Rotate
   both across releases. The standalone `createVisitControl` permits the
   first Start only. Never mount a successor independently to repair Link.
   If that Start closes or expires before Link, keep the line on hold.
   Do not delete its history, issue a second Start as the first, or use
   the practice journal to resume. Reconcile the original before reuse.
3. Verify a signed **Link approved test line** once. Read the private
   purpose on Request. A phone-only visit cannot send a notification.
   A delivery test can attempt the original authorized notification.
   Both use the same scheduler target. Confirm the approved
   [Job build](direct-delivery.md#private-development-packages), the single
   execution and time remaining. Keep the call paused on any mismatch.
   When the phone link ends before the visit, Request and Operations
   show the earlier time under **Link expires**. If the link has expired,
   use **Manage visit** to check whether you still need to stop the visit.
   Allow enough time on both the link and the Job for notice, connection,
   conversation and settlement. Checking the service extends neither window.
   On Request, select **Check request service**.
   This explicit check asks for the original reservation and one fresh
   scheduler observation. It cannot launch, retry or extend a Job. Verify
   the selected release, both hosts and the actual line independently
   before any authorized call. Keep calls paused on an unconfirmed result.
   A call can end before the greeting without leaving a parent record.
   Never redial or restart the Job to recover a missing result.
   Test rejection of stale controls, ambiguous Link, interrupted display,
   lost replies, operator replacement and a cold host. Keep the original
   visit for reconciliation. Never repeat a submission to recover a result.
4. Compare the confirmed callback number and customer type on Request and
   Clean display with the original visit. The private visit purpose and
   service checks must stay off Clean display. Check the separate
   [delivery evidence](direct-delivery.md) for the approved mode.
   A manual review records responsibility for a
   verified failure. Verify the same review receipt survives refresh. A
   missing, changed or duplicate receipt holds the display and preserves
   Stop. Review never resends. Present the separate fictional sample.
5. Stop the original visit even if its display is unavailable. Verify that
   old views clear. A closed journal, a transport response and carrier
   restoration are separate facts. If Stop is unconfirmed, suspend access
   and verify the original line independently. Withhold further calls.
6. To roll back, contain calls and pending effects, withdraw the direct
   binding and restore the last independently verified practice client.
   Retain the journal, original claims and provider evidence. Never change
   authentication rules to recover access.

### Delayed iPad screens

Within one browser storage partition, a confirmed Stop or replacement
still broadcasts a clear for its exact predecessor. A direct screen also
checks for a missed clear before revealing details. The local marker holds
only the one-way channel label and a 15-minute expiry. Direct views prune
expired markers on later checks. A temporary write test on that channel
detects read-only storage. These markers can hide an old view and cannot
open one, confirm a phone Stop or establish delivery.

For an offline rehearsal, delay the first display response, stop A, open
B, then release the delayed response. A must stay blank and B must remain
visible. Block storage and confirm private details hide while **Stop visit**
still works on the original operator screen. Check Back and app switching.
Close any older screens in other browser partitions yourself. A pending
demo mailbox time shows when the server checked. Use **Check for update**
on the original Request for fresh evidence. Never resend to refresh it.

For consecutive visits, verify the first Link reserved both private channels.
Keep the preceding release identity with each successor. To advance from
the second visit to the third after a cold restart, reconstruct the second
as `initial` with the first release in `previousRelease` on `createDemoLine`.
Pass the second voice worker and the new third entry to `advance`. The
previous identity alone gives no assignment permission. Verify the original
channel decision, immediate signed predecessor, closed outcome and the new
Link. Do not replay the first transition through a now-closed second visit.

Local regression includes the standalone entry, both mounts, strict SDK
paths, independent journal closure, successive line ownership, confirmation,
receipt and Stop. Run from the runtime directory with the pinned SDK present.

```powershell
node --test "direct-voice/*.test.js" "sales-demo/development-direct-operator-entry.test.js" "sales-demo/direct-operator.test.js" "sales-demo/development-operator.test.js" "sales-demo/development-tablet.test.js" "sales-demo/catalyst-effect-insert.test.js"
```
