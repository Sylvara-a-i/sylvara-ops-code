# Monthly carrier voice cost review

[The offline reviewer](lib/carrier-statement-review.js) compares one billing
group's voice usage estimate with one independently verified final supplier
statement. Run it in memory in a private accounting workspace. It cannot
connect to a provider, post an entry, close a period or determine a customer
charge. Keep these business expenses separate from customer usage, revenue,
other suppliers and the total amount payable. Never allocate the group to
one customer, subaccount or call.

The [Twilio Billing Usage API guide](https://www.twilio.com/docs/usage/billing/usage-api-guide)
was checked on 2026-12-22. Use explicit inclusive UTC dates for one calendar
month, the voice filter and monthly aggregation. Results can lag by 24 hours.
Use the response envelope's `updatedOn` and verify coverage through the last
UTC day before marking a page complete. An API estimate can change. Only the
final invoice or usage statement establishes the supplier's billed amount.

## Call evidence before monthly review

Use [`projectTwilioVoice`](lib/twilio-usage-review.js) for an offline
Development and Billing TEST comparison. The [synthetic cases](test/twilio-usage-review.test.js)
demonstrate one inbound call, one screened SIP leg and at most one completed
transfer per session. This code has no provider client or financial writer.

1. Pin the paid company, service activation, subscription, actual allowance
   period, carrier account, currency and maximum evidence age independently.
   The allowance can follow the subscription anniversary. Keep the supplier
   statement on its own calendar. Do not infer an anniversary, time zone or
   proration from the call date.
2. Supply a full voice snapshot plus the matching, independently verified
   call bindings and [Call resource](https://www.twilio.com/docs/voice/api/call-resource)
   fields. Use the original admission and terminal evidence to identify
   each parent, child, duration and AI session. Authenticate the account,
   route, consent and association upstream. Neither a phone number nor
   similar timestamps prove that two calls belong together. Exclude
   telephone numbers, destinations, text, audio and authorization material.
   For a warm transfer, independently verify
   [human acceptance](README.md#human-acceptance-of-a-warm-transfer) on the
   same attempt before supplying the exact handoff time. The completed
   child leg must start strictly before acceptance and span its second.
   A start in that same second is possible only when acceptance falls after
   the second begins. The connected duration must cover the full seconds
   remaining to the reported end. Rounded times cannot prove acceptance
   or extend the AI interval. Hold unsupported conference legs.
3. Call `projectTwilioVoice(pin, voice, evidence)`. Hold mismatched revisions,
   incomplete or foreign rows, unsupported legs and ambiguous handoffs.
   Treat a missing price as pending. Keep the connectivity estimate private.
   It covers only the matched call legs and excludes other fees. An empty
   source needs positive completeness evidence and produces no estimate.
4. On `projected`, supply only `result.voice` as `batch.snapshot.voice` to
   the [monthly ledger](../crm-billing-orchestrator/tools/commercial-terms-v2.md).
   Keep the period, observation time and binding intact. The ledger checks
   each exact AI interval, correction and customer link. Preserve independent
   cancellation evidence even when a call holds. Never fall back to an
   unbound snapshot, repeat a submission or generate a replacement invoice.
   A changed transfer duration under the same revision requires reconciliation.
   Earlier transfer projections omitted that duration. Preserve those records
   for review if replay conflicts. Calls without transfers keep their original
   identity, and later supplier prices do not change usage.

Run `node --test test/twilio-usage-review.test.js`. For any future approved
private test, compare a call with a handoff to both independent terminal
sources. Change a session identity in a local copy and confirm the original
parent cannot be counted twice. Re-read a delayed price and confirm the
usage is unchanged. Follow a single reviewed Billing invoice through the
Books mirror and the actual payment evidence. Hold credit applications,
refunds and split payments for separate review. Roll back by withholding
the projection and preserving the original ledger and evidence.

### Unanswered calls to the office and supplier costs

For the same complete paid cohort, run
`reviewTwilioConnectivity(pin, voice, evidence)` to check supplier costs. Use the
independently verified child call ID to identify the single office leg.
If a handoff cannot be verified, leave `handoffAtMs` null. Keep the office
leg in `transferSid` and the original admission and terminal evidence intact.
Twilio's [completed status](https://www.twilio.com/docs/voice/api/call-resource#notice-about-completed-calls)
can include a voicemail connection. A [Dial result](https://www.twilio.com/docs/voice/twiml/dial#action)
alone cannot establish who answered or when a human accepted.

For a busy, unanswered, failed or canceled child call, require the terminal
Call resource, an observed start in the session, and explicit nulls for
the unavailable duration and end. Verify these fields on the approved
account before relying on this projection. Hold unsupported representations,
unknown starts, live calls, unbound legs, multiple attempts and conflicts.
A missing price remains pending even when no one answered. Never assume zero.

The cost review returns a total and separate inbound, SIP, handoff and
other office leg estimates. They are parts of that same total. Each leg
includes its full reported connectivity cost. Do not allocate a partial
price to the time before or after a bridge. The result contains no session
or billing authority. The usage projection still holds an office leg
without a proven handoff. Reconcile the original record before any retry.

In a private synthetic copy, remove the handoff time but keep a completed
office leg. Confirm the connectivity expense remains separate and the
monthly usage input stays withheld. Then check a busy office leg with
a missing price. Verify a separate read showing zero changes only the cost
comparison. On disagreement discard the estimate and preserve the original
receipts and pending invoice for review.

## Private input

Call `reviewCarrierStatement(scope, { pages, statement })` with plain,
normalized records. The [synthetic tests](test/carrier-statement-review.test.js)
show the exact shape. The optional third argument is a clock for tests.
Supply integer Unix milliseconds for timestamps and UTC dates as `YYYY-MM-DD`.

| Input | Required evidence |
| --- | --- |
| Scope | Pin the intended `groupRef`, `month` (`YYYY-MM`), approved three-letter currency and positive `maxAgeMs` for readback freshness independently of the records. |
| Both sources | Verify the group, `startOn`, `endOn`, `product` (`voice`), currency, `observedAtMs`, `sourceRef`, `complete` and all `items`. Mark complete only after verifying scope, coverage, all detail and any provider counts. |
| Pages | Use a single capture with constant `sourceRef`, `aggregationPeriod` (`MONTHLY`), `updatedOn` and requested `pageSize` (1–1000). Preserve fetch order. Start with `pageRef` null. Map each response's `meta.nextToken` to `nextRef` and the following request's token to its `pageRef`. Only the verified last page has `nextRef` null. |
| Statement | Use a distinct final document's `sourceRef`, `kind` (`final_invoice` or `final_usage_statement`), `issuedAtMs` at or after month close, verified `current` and the independently reported `voiceSubtotal`. Check for replacements and corrections. |
| Items | Preserve the inclusive period, voice product, currency, stable `categoryRef`, canonical `unit`, `quantity` and `amount` for each mutually exclusive leaf category. Use the same reviewed taxonomy on both sides. |

References are opaque 64-character lowercase hexadecimal values. Keep raw
identifiers, tokens, source documents, mappings, inputs and results private.
The caller must establish authenticity, independence, currentness and
completeness from the original sources. A flag or reference alone proves
none of these facts. No native source or access was verified here.

Preserve nonnegative decimal text directly from the source, up to 24 whole
and 12 fractional digits. Reject lossy numeric imports. Use comparable voice
detail and its control subtotal on the same basis. Never mix rollups with
detail, convert units or currencies, round a discrepancy away or silently
drop adjustments. Hold ambiguous credits, tax allocations, missing detail
or unsupported precision for manual review. The local limit is 10,000
categories per source. Empty evidence cannot establish zero usage.

## Verification and recovery

Run `node --test test/carrier-statement-review.test.js` from this directory.
For a private smoke test after authorization, independently read back both
sources, follow the full page chain and verify one category and both totals
by hand. In a synthetic copy, drop a page and then change a quantity to check
the hold and variance paths.

- `matched` requires exact amounts and quantities in every comparable category.
- `variance` reports separate totals, the statement subtotal minus the estimate,
  and difference counts. Offsetting discrepancies still require investigation.
- `held` omits totals. Check the reason and obtain fresh complete evidence.

Retain the original records and any discrepancy for independent review. If
evidence changes, withdraw the comparison and run a new one with both fresh
sources. There are no external writes to reverse. No result authorizes
payment, accounting treatment, customer billing or deployment.
