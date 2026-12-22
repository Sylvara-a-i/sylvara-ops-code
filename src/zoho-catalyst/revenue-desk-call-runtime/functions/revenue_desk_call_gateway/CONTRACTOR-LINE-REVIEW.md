# Private after-hours line review

`lib/contractor-line-review.js` is an opt-in adapter for the isolated Development gateway. There is no HTTP, Job, provider login, route writer, call, alert sender or number release action. The existing signed proof format, gateway checks and separate authority to perform tests still apply.

## Before changing anything

Confirm the actual phone application with the authorized owner. Retain the exact original settings privately, including published and advertising lines, staffed and closed handling, menus, voicemail, on-call forwarding, recording, schedule, time zone, exceptions, fallback and ring timers. Save for later if the administrator, fee approval, external closed-hours branch or immediate restoration path is unavailable. A carrier lookup or an all-hours busy or unanswered rule cannot establish eligibility. Overflow and combined coverage remain outside this path.

Use `originalRouteReference(plan)` before approval to pin the retained plan in the existing `originalRoute` field. Keep the actual records privately retrievable. Use comparable opaque endpoint references for all numbers and every backup hop, including the assigned destination. The original staff, closed-hours, on-call and fallback destinations must each avoid the main, advertising and assigned numbers. Keep menu and recording policy references separate from phone identities. Use the gateway's existing number reference and observer public-key reference. The client reference is the digest of the bound client ID. Represent verified absent features with a stable explicit absence reference. Unknown settings must hold. Temporary flows also require a future, approved return to default.

## Composition and evidence

Use `createReviewedLineService(runtime, review)` in the private host for staging, approval, activation, operator Stop or cutoff handling. Omit `review.enabled` to hold route verification. Never fall back to an unchecked reader. Keep signed setup awaiting connection until the existing activation succeeds.

With review enabled, supply the retained plan and independently authenticated, read-only sources. Each receives the gateway reference plus phase and an abort signal. Return one current row bound to that reference, original route and pinned role. Use epoch milliseconds. Keep all provider data and test artifacts outside the gateway.

- `review.readPermission` reads the current owner decision before and after observation. Restoration requires current authority for verification, independently of any expired setup permission.
- The phase's `readRoute` or `readRestoration` supplies actual settings, the complete approved backup path to a verified terminal destination, and the existing signed gateway proof in `proof`. The proof uses the unmodified gateway reference. The owner changes only the closed-hours destination in their own application. Manual carriers use the same checks.
- `review.readTests` independently reads approved test receipts against the exact applied revision, including manual changes. Originate every test from a separate phone outside the published lines, assigned number, original direct destinations and all backup hops. Verify staffed pickup, closed-hours routing, loop safety, consent, callback, delivery, failure and backup. Verify original handling and loop safety strictly after the stored operator hold or automatic cutoff. Both tests must precede or coincide with the signed observation. A later read can reuse matching post-Stop receipts. Never synthesize results from the requested settings.

## When the review changes

For one operation, pin the owner's approval window, test authorization, original plan, applied time and exact line revision. Keep that selection through the final independent read. If evidence changes or a temporary route expires during setup, keep the line inactive until the operator reconciles its actual state. If the carrier already forwards calls, close admissions and verify restoration independently.

A deadline can pass after a write leaves the gateway. Retain any partial staging rows, Prepared claim, deployment change and completion receipt. Reconcile the original operation before any further action. An `ActivationAlreadyRecorded` result recovers historical evidence only. It cannot confirm today's carrier handling. An expired restoration check leaves **Restoration pending** even when the original Stop is confirmed.

For immediate reviewed Stop or cutoff verification, budget two signed carrier observations with distinct challenges for the same Stop, two reads of the existing test receipts, four permission reads and three local deployment snapshots. Both passes must fit the original freshness window. A changed line revision, application time, approval or local snapshot leaves **Restoration pending**. These checks do not place another test call, write to the carrier or prove the final report is settled.

## Smoke and containment

From this directory with the locked gateway dependencies installed, run `node --test --test-concurrency=2 test/telnyx-activation.test.js test/telnyx-terminal.test.js` with synthetic inputs. Check that a changed exception, stale test revision or unsigned observation holds activation. Verify that the same manual Stop remains held across a failed readback and later exact restoration.

Call `holdAdmissions()` immediately on operator Stop and verify `AdmissionsHeld`. Escalate an unconfirmed hold separately. Have the authorized owner restore the retained settings only if they are safe. If the retained plan contains a loop, preserve the pinned evidence and escalate to the owner for a safe correction. Keep admissions held and restoration pending. Use `observeRestoration()` or, after the existing automatic cutoff, `observeCutoffHandling()`. On **Restoration pending**, the host must alert the operator, keep the approved alternative available and retain the number. Repeat only the independent readback after correction. Even **OriginalHandlingObserved** grants no number release or restart authority.
