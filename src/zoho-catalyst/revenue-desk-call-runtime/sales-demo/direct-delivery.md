# Direct demo delivery

[`createDirectDelivery`](./direct-delivery.js) is a disabled-by-default private
Development adapter. A trusted host supplies the selected company plan and
the terminal call's original stored request. A webhook or tablet cannot select
the visit, destination, connection or worker role.

Keep a single release and mailbox mode for the whole visit. Supply a bounded
clock, the pinned sender and QA mailbox, project effects, the binding key and
`confirmCurrent(plan, row, signal)`. That check must read the current operator
assignment, call admission, consent, configuration, final callback and terminal
evidence. It returns true only for the same active visit with no Stop. An
unavailable check closes the operation. Never use a cached positive answer.

| Private role | Dependency and allowed operation |
| --- | --- |
| Sender | Use `createDevelopmentMailSender(...).submit` with `dispatch(plan, row, signal)`. The winning worker rechecks its claim and assignment after managed credential lookup. |
| Alias receiver | Supply `createAliasVerifier(...).authenticate` as `authenticateArrival` and alias receipt effects. Pass the original limited bytes and header list to `receive(plan, row, raw, headers, signal)`. |
| Dedicated inbox reader | Only for a separately approved dedicated mailbox, pin `mode` to `dedicated` across workers. Use the reader-only Mail adapter's `readInbox` and `observeInbox(plan, row, signal)`. Never scan a shared mailbox. |
| Display | Supply read-only alias effects with no sender, listener or Mail grant. Pass the result of `read(plan, row, signal)` to the existing tablet display for that linked visit. Keep controls on the private operator page. |

The request is durable before a notification can be claimed. A missing
checkpoint or an interrupted send requires reconciliation of the original
message. Submission acceptance only records the provider response. An
authenticated alias observation supports “Received by Sylvara” for the demo
mailbox alone. A dedicated receipt requires one matching original message.
Neither path verifies an office acknowledgment or human follow-up.

## Verification and containment

Run `node --test direct-delivery.test.js` here with the repository's pinned
Node runtime. The synthetic checks need no account, network, or mailbox.

For separately approved Development validation, verify the isolated writer
and read-only roles, fixed destination and qualified receiver first. Compare
the stored corrected callback and visit to the frozen message and independent
receipt. Reopen the linked display from a fresh reader, then Stop and confirm
the display clears. If any evidence is missing or conflicting, disable the
host binding, preserve the original records and review them privately.
Never clear a claim, resend, redial or create a replacement visit to repair
an uncertain result. Local checks supply no hosted delivery evidence.
