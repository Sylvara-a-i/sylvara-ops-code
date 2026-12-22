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
