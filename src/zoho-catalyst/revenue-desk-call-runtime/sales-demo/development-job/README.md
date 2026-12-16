# Development request storage proof

This private Node 24 Job has no HTTP trigger. It exercises the same [intake](../telnyx-intake.js) and [row construction](../catalyst-effect-records.js) as the demo. Only a built-in fictional request is eligible. No authorization or billing event is created. Do not treat the synthetic callback flag as caller consent.

## Prepare

1. Select a dedicated Development-only project. Require no Production deployment, other writers, external listeners, cron, customer data or shared business workflows. Confirm remaining included usage.
2. Create `DemoVoiceEffectsV1`. Make all nine columns mandatory and audit-sensitive with no search index. Use varchar length 64 for `OPERATION_KEY`, `CALL_KEY`, `LEG_KEY`, `RECEIPT_KEY`, `KIND`, `OWNER`, `BINDING` and `SEAL`. Only the first two are unique. Use Encrypted Text length 10000 for `CONTENT`. App User has no rights and user scope. The dedicated administrator has SELECT and INSERT only. Verify the empty table and permissions before installing.
3. Confirm a Function job pool with more memory than the function. Build from a reviewed tree using a patched Node 24 toolchain and the pinned SDK. In a private ignored JSON file set only `projectId`, `poolId` (exact string identifiers) and `expiresAt` (UTC ISO instant within the next two hours). Never check the file, archive or job receipt into source control.

```powershell
python src/zoho-catalyst/revenue-desk-call-runtime/scripts/build-demo-job.py --binding .codex-tmp/binding.json --output .codex-tmp/request-proof.zip
```

## Execute once

Verify the archive and exact Development target. Install only the Job function. No retry settings, diagnostic overrides or additional credentials belong in its environment. Check the function type, runtime, memory, version and lack of any HTTP route. Submit one immediate Function job to the pinned pool with zero retries, no notification URL and only `{"mode":"request_proof"}` as parameters.

Read back job status and independently inspect Data Store. Require exactly one matching sealed request with the corrected number, redacted summary, in-area service fit and internal review action. Check that no additional effects appeared. The SDK may retry a transport error internally. The deterministic unique keys restrict the package to one persisted request. An incomplete job or unreadable result requires reconciliation. Do not resubmit or regenerate a package to resolve uncertainty.

## Contain and extend

The private binding expires automatically. Keep the function unscheduled and retain the sterile evidence for review. Stop submissions on any mismatch. Preserve incomplete reservations for reconciliation. No deletion or permission expansion is required for rollback.

A native request insert does not prove carrier consent, the two-row admission and command protocol, principal isolation, email receipt or tablet delivery. Use an independently authenticated auditor for effect verification before allowing dispatch. Prove contention, loss of an acknowledgment, restart and company isolation against deployed code before connecting a number.

The [Development fact health query](../../../revenue-desk-analytics/tools/development-fact-health.sql) checks the five customer feeds in the Development workspace only. Keep the synthetic demo out of those feeds. Compare raw counts and bindings with the source ledger. Empty tables provide no synchronization evidence. Display rounding and distinct record-key counts alone cannot establish identity or delivery.
