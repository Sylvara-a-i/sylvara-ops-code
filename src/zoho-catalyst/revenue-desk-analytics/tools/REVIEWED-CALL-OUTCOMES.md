# Private call outcome review

`reviewCallOutcomes` in [opportunity-value.js](./opportunity-value.js) is an
optional Development calculation for a settled free test. It returns private
aggregates only. It can also check a private draft's opportunity groups.

Use the current reconciled report input, its original in-process private call
details and an active report attempt budget. The existing report gate must
accept the complete cohort before either source is queried. The review pins
the deployment, call and final-result rowset digests, including calls excluded
from opportunity counts. Supply a separately approved digest computed with
`sha256(canonicalJson({ purpose: 'private-call-outcomes-v1', review }))`.
Nested review field order is significant. Never create the expected digest
from the response being verified.

## Private canonical report pair

For an ordinary reconciled test, a trusted `createReportingFactory` binding
can supply `readOpportunityReview`, `readOutcomes` and the separately approved
`acceptance.outcomeReviewDigest`. Supply a distinct `readFinancialPermission`
for any ledger history, including reversals. The lower-level
`createDurableReportComposition` receives that same `outcomeReviewDigest`.
This mode requires both PDFs and rejects a delivery factory.

Every qualified estimate group must match one reviewed request and all its
repeat calls, with identical group and call keys. Unknown classifications
hold the pair. Only the original call snapshot can reclassify a historical
potential job as an existing job update in the draft. Review evidence for
callbacks, bookings and collections stays private.

The pair commits to both reviews. Recheck them during rendering, after the
last upload and during exhausted inspection. A corrected history needs a new
approved pin and manifest. Unchanged PDF bytes can be reused. Existing
estimate-only callers retain their original identity and cannot verify a
private outcome manifest. No source, disclosure approval or delivery is
installed by this code.

## Signed pilot review

For a pilot with signed request kinds, use `createTelnyxOutcomeReader` in
[read-reconciled-free-test-input.js](./read-reconciled-free-test-input.js).
Supply the restored inventory and the independently reviewed final source,
readback and outcome digests. The reader checks the signed call inventory,
CRM summary and Analytics checkpoints before reading outcomes. It keeps
each request kind and callback choice with the original call in memory.
An unknown signed choice stays unknown. Earlier pilots without signed
intent remain on their original review path. The `PrivateOutcomesHeld`
result contains aggregate totals only and cannot release a report.

## Evidence and checks

The host must authenticate the independent sources. Each receives only an
abort signal. The outcome reader verifies the current complete review and
history, including original caller intent, callback choice and source
versions. A known request kind stays bound to the original private snapshot.
Correct conflicting intent at its source and review the corrected cohort.
An explicit callback can be completed outside service coverage without
counting a job or attributing revenue. Use one stable opaque record key per
contractor record and a fresh evidence reference per version. Corrections
must name the previous version.
A reversal cancels that record, including any earlier corrections.

Any invoice or payment history also requires a distinct permission reader
and authorizer for the exact review digest and private financial purpose.
The worker reads that history again after authorization, then rechecks
the same permission, authorizer and expiry before returning any totals.
Report amounts in integer minor units by currency. Missing confirmations
remain unknown. An estimate, alert or acknowledged message cannot establish
a booking, completed job or collection. No result grants permission to share.

Run `node --test test/reviewed-call-outcomes.test.js test/report-pair.test.js test/reporting-factory.test.js` from
`functions/analytics_sync`. From the call gateway, also run
`node --test --test-name-pattern="restored pilot outcomes" test/telnyx-terminal.test.js`.
Before any separately approved integration,
exercise revoked access, stale history, corrected records and reversals with
synthetic data. On a hold, retain the original history and reconcile it
privately. Keep the review requirement in place while resolving the hold.
