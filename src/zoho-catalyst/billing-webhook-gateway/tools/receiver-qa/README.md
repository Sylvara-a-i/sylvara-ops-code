# Billing receiver qualification

Use this tool to qualify the signed ingress of the retained private Node 24 Portal Sync QA export. The public successor gateway has a separate delivery contract. This receiver can only emit a synthetic diagnostic. It cannot take over Billing delivery.

## Reproduce the local check

Run from this directory using Python 3 and Node 24. Supply the original private QA archive and its previously retained independent archive receipt. Choose a fresh output file outside version control.

```powershell
python build.py $candidateZip $archiveReceipt $outputZip
if ($LASTEXITCODE -ne 0) { throw 'QA build failed' }
python -c "import sys,zipfile,subprocess; z=zipfile.ZipFile(sys.argv[1]); subprocess.run(['node','verify.cjs'],input=z.read('index.js'),check=True)" $outputZip
```

The builder copies the bounded body reader, strict decoding, canonicalization and signature comparison from the hash-matched input. The three-member ZIP omits every dependency and all forwarding and storage code. Keep both ZIP hashes, the archive and the sanitized local result in private evidence.

## One hosted request

1. Confirm the intended Development project, existing live route and function binding through provider metadata. Preserve the live configuration privately. Check the complete account cost of the install, one bounded invocation, log readback and disarm, including any project minimums and tax.
2. Install only the separate QA function with its default empty configuration. Independently verify the deployed archive or complete members, managed stack and function ID. Require a private authenticated POST route with the exact target suffix `/qa/billing-receiver` and provider-enforced isolation of the direct function URL. A client-supplied environment header cannot prove isolation. Keep the Billing sender disconnected.
3. Configure only the QA function with a new random 32-byte hex `BILLING_QA_KEY`, a `BILLING_QA_EVENT_ID` of `qa-` plus 16 random bytes in lowercase hex, and `BILLING_QA_START_MS` as epoch milliseconds. The window lasts five minutes. Use protected entry. Send one raw UTF-8 JSON object in exactly this order and compact encoding: `{"event":"receiver_qa","event_id":"<approved synthetic ID>"}`. Use the candidate’s HMAC-SHA256 signature over the exact bytes in the Billing signature header. The configured gateway target must pass the expected Development identity and path. Keep keys and signatures out of evidence.
4. Expect HTTP 204 and independently read exactly one provider log for the new function ID and event ID with a verified signature and Node 24 runtime. Tie absence of downstream effects to the independently verified installed bytes and import boundary. On a timeout, inspect provider logs before considering any retry. The warm-instance duplicate check cannot coordinate multiple instances.
5. Disarm the QA configuration and remove the QA route. Read back route absence, direct-path isolation and the live route’s original binding. Retain the sanitized result and both hashes. A missing provider log leaves hosted acceptance open.

## Separate cutover and recovery

The QA archive cannot forward real events. Before seeking cutover approval, qualify the full delivery build and an independently deployable recovery build on supported Node 24 targets. Pin both archives and destination configuration. Verify provider identity, authenticated sender binding, replay handling, downstream acknowledgment and reconciliation using an approved synthetic destination. Keep the QA archive out of both delivery slots.

Under separate authorization, capture the live route and sender prestate, switch only the intended binding, independently read it back and observe the first authorized delivery through durable downstream acknowledgment. If qualification or recovery fails, close or suspend intake through a separately approved containment action that preserves pending deliveries. Reconcile received and undelivered event IDs against Billing and the downstream ledger before any redelivery. Restore only the prequalified supported-runtime target and verify the binding and first reconciled outcome. Node 18 is outside the recovery plan.
