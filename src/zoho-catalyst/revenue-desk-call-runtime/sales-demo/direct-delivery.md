# Direct demo delivery

Use the [private direct visit operator](direct-operator.md) for the separate
fictional visit journal, signed Link, manual review and Stop procedure.

[`createDirectDelivery`](./direct-delivery.js) is a disabled-by-default private
Development adapter. A trusted host supplies the selected company plan and
the terminal call's original stored request. A webhook or tablet cannot select
the visit, destination, connection or worker role.

Keep a single release and mailbox mode for the whole visit. Supply a trusted
clock, a bounded timeout, the pinned sender and QA mailbox, project effects, the binding key and
`confirmCurrent(plan, row, signal)`. That check must read the current operator
assignment, call admission, consent, configuration, final callback and terminal
evidence. It returns true only for the same active visit with no Stop. An
unavailable check closes the operation. Never use a cached positive answer.

The worker constructs its own managed client. Supply exactly one of these
private role settings, or omit all three for the display.

| Private role | Settings and allowed operation |
| --- | --- |
| Sender | Set `submit` to the trusted Development `app` and frozen one-visit `approval` object. Use `dispatch(plan, row, signal)`. The winning worker rechecks its claim and assignment after managed credential lookup. |
| Alias receiver | Supply the Development `origin`, alias receipt effects and `authenticateArrival` with `qualification`, `auditor` and `separateKeys` for additional independent key buffers. Use the existing arrival wire checks. Pass original limited bytes and headers to `receive(plan, loadRow, raw, headers, signal)`. The worker authenticates the audience and enrollment before calling `loadRow(signal)`. |
| Dedicated inbox reader | Only for a separately approved dedicated mailbox, pin `mode` to `dedicated` across workers. Set `readInbox` with the approved `projectId`, `orgId`, `mailFrom`, `qaMailbox`, `inboxAccountId`, `inboxFolderId` and read-only `audit` client. Use `observeInbox(plan, row, signal)`. Never scan a shared mailbox. |
| Display | Supply read-only alias effects with no sender, listener or Mail grant. Pass the result of `read(plan, row, signal)` to the existing tablet display for that linked visit. Keep controls on the private operator page. |

The request is durable before a notification can be claimed. A missing
checkpoint or an interrupted send requires reconciliation of the original
message. A sealed submission whose result classification is missing stays
on hold. Submission acceptance only records the provider response. An
authenticated alias observation supports “Received by Sylvara” for the demo
mailbox alone. A dedicated receipt requires one matching original message.
Neither path verifies an office acknowledgment or human follow-up.

## Private Development packages

Choose one reviewed Job for the separately approved internal visit.
Only a delivery visit uses an arrival receiver. No package schedules a Job.
Keep the historical call packages off this visit. Use the same reviewed
source as the [operator](direct-operator.md) and [authority](../direct-voice/development-authority.md).

| Build choice | Deployment target | Allowed capability |
| --- | --- | --- |
| [demo_direct_probe](development-job/direct-probe-entry.js) | `demo_direct_settle` | Check both carrier Calls, verify closure and preserve one request without a Mail client. |
| [demo_direct_settle](development-job/direct-settle-entry.js) | Dedicated Function Job of that name | Read the original two carrier Calls, verify closure, preserve one request and attempt one approved alias submission. |
| [demo_direct_arrival](development-direct-arrival-entry.js) | `demo_mail` on its enrolled arrival path | Authenticate the narrow signed event and read back the matching receipt. No send, registration, mailbox or carrier client. |

The two alternative Job builds share **one** mount and the same single-use
settlement ledger. Never install both or replace an active Job. The arrival
package replaces a receiver at
the **same** mount. It must never run alongside registration, the challenge
or the older receiver. Identify the installed archive, route, signing
enrollment, all consumers and a verified restoration path first. If the
mount still serves another workflow, withhold installation. Keep the
approved sender and alias destination fixed throughout the visit.

Run the [isolated builder](../scripts/build-demo-job.py) from the runtime
root, using the reviewed commit and offline dependency cache. Keep each
binding, reviewed private module and unused output under the checkout's
ignored `.codex-tmp`. No private settings belong in the command line.

```powershell
# Phone qualification only
python -B scripts/build-demo-job.py --worker demo_direct_probe --binding $probeBinding --output $probeZip

# Separate delivery visit only
python -B scripts/build-demo-job.py --worker demo_direct_settle --binding $jobBinding --output $jobZip
python -B scripts/build-demo-job.py --worker demo_direct_arrival --binding $arrivalBinding --output $arrivalZip
```

Each binding names its own build choice as `target`, the exact Development
`origin` and `projectId`, reviewed `sourceRevision` and the `hostSha256`
of `.codex-tmp/<target>/private-worker.js`. Check each private implementation
and its provider permissions separately. The builder verifies the public
inputs against the commit, checks the private file and smoke-tests the
public package before adding private material. It cannot establish
provider permissions or verify native delivery.

All private modules resolve one exact release, selector, approved business and
policy fingerprints. They must supply the original visit and effect
readers with separate restricted identities, plus independent current
approval, spoken correction and connected-time evidence. Never hand the
resolver invocation credentials or select a visit using incoming fields,
a timestamp, the current screen or a fallback company.

### Phone qualification without Mail

Prove the call path with a separately approved synthetic call. Keep the
same operator, carrier, supervisor, consent, screening, independent evidence,
running Job checks and Stop procedure. This build does not grant authority
to place a call, incur usage, install a function or contact anyone.

1. Bind `mode: 'qualification'` in the private authority's `initial` and
   operator's `resolveDisplay` result. Omit both `mailFrom` and `qaMailbox`
   on that display. The release seal includes the mode. Pin that exact
   release to the operator control, Live supervisor, approval and Job.
2. Select only the probe archive. Its private module exports a synchronous
   `resolveProbe()`. Return the frozen settings of the
   [shared Job](development-job/direct-settle-worker.js) without `mail` or a
   mode field. Keep the sender, receiver, Mail grants and connection out of
   this release. Inspect the installed archive and the actual permissions.
3. Leave both Job switches unset by default. With separate approval, set
   only `SYLVARA_DIRECT_PROBE` to `enabled`. Confirm Link, then one immediate
   `settle_visit` execution on `demo_direct_settle`. Use zero retries and
   no callback. Include the original reservation, bounded polling, effect
   reads and inserts, four authority checks, four executing Job reads and
   two terminal Call reads in the approved budget.
4. Verify one independently confirmed corrected request and no notification,
   submission, inbox, receipt or office activity. The display must show
   **Not sent**. Treat conflicting or unavailable evidence as a hold.
   Neither a successful Job nor this view proves mailbox delivery.
5. Stop, independently confirm both legs ended and verify restoration.
   Reconcile the original execution and stored effects before withdrawing
   the private settings. A later delivery test requires a fresh, separately
   approved visit, Link, release, Job and call. Never add Mail to this one.

### One settlement

For delivery, leave `SYLVARA_DIRECT_PROBE` unset. Require the frozen
`resolveSettlement()` result described by the Job
entry. Bind the scheduler pool, function ID, unique Job name, visit window,
read-only carrier role and original Mail approval. The Job creates its
own scheduler, effect writer and managed Mail clients from the verified
invocation. These distinct SDK objects can share provider authority.
Qualify the underlying rights independently. Never give this Job a
disconnect key, inbound signing secret, Live role or inbox access.

Leave `SYLVARA_DIRECT_SETTLE` unset. Only after separate approval of the
Job, one submission and its downstream effects may it equal `enabled`.
Confirm the Link and approval first. Allow one immediate `settle_visit`
invocation with zero retries and no callback. Reserve the whole window
for the original Job. Include polling, evidence checks, effect inserts,
two Call GETs and five executing-Job reads in the approved budget.
Verify the original settlement owner before authorizing the inbound test.
The [call authority](../direct-voice/development-authority.md) also needs
its own restricted scheduler reader and the identical approved Job binding.
Count its four normal reservation and scheduler checks separately. Keep
the line closed if the authority and worker cannot verify the same execution.

The first owner spends the settlement slot before polling. The Job checks
its running state again after terminal evidence arrives, at the request
write, before notification and after managed credential lookup. A cold
process cannot retry a spent slot. If a read, claim, acknowledgment or
submission is uncertain, inspect the original rows independently. Do not
submit a replacement Job or infer receipt from a successful return.

### One alias receipt

Leave `SYLVARA_DIRECT_ARRIVAL` unset outside the approved receipt window.
The separate `resolveDirectArrival()` must bind the original release, the
qualified enrollment and a third restricted enrollment reader. Verify
the actual [outgoing webhook](https://www.zoho.com/mail/help/dev-platform/webhook.html)
uses all approved recipient, sender and subject filters together and the
limited data option. Confirm the exact signed bytes and field types in an
authorized challenge before enabling the arrival role with `enabled`.
Never broaden the rule to diagnose missing evidence. The receiving
function has no authority to register a rule or send a challenge.

Check the signed event against the original envelope and observation
time. Read back the single stored arrival through the independent reader.
Refresh the original tablet. Test a late receipt during a different visit,
a repeated event, a changed reader and withdrawal during insert. Keep
provider acceptance, receipt, human acknowledgment and follow-up separate.

To contain either role, block new invocations, withdraw the private
enablement and verify pending effects independently. Contain the line
and confirm phone handling separately. Restore the previous reviewed
receiver only after checking the enrollment and authorization again.
Keep all claimed operations, unresolved results and original evidence.

## Verification and containment

Run `node --test direct-delivery.test.js` here with the repository's pinned
Node runtime. Only the explicit second argument `{ offline: true }` permits
synthetic functions with fixture effects and reserved `.invalid` addresses.
The synthetic checks need no account, network or mailbox.

For separately approved Development validation, verify the isolated writer
and read-only roles, fixed destination and qualified receiver first. Compare
the stored corrected callback and visit to the frozen message and independent
receipt. Reopen the linked display from a fresh reader, then Stop and confirm
the display clears. If any evidence is missing or conflicting, disable the
host binding, preserve the original records and review them privately.
Never clear a claim, resend, redial or create a replacement visit to repair
an uncertain result. Local checks supply no hosted delivery evidence.
