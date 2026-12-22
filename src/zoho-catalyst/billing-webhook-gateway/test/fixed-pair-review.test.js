"use strict";

const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const test = require("node:test");
const { installOfflineGuard } = require("../../revenue-desk-release/test/helpers/offline-guard");
const guard = installOfflineGuard();
test.after(() => { guard.restore(); assert.deepEqual(guard.blocked, []); });

const { fixedPair } = require("./fixtures/fixed-pair");
const { reviewPaidEligibility } = require("../../crm-billing-orchestrator/tools/paid-eligibility");
const { paidProposal } = require("../../crm-billing-orchestrator/functions/crm_billing_orchestrator/test/helpers-billing-review");

// The proposed subscription stays absent during the separate receiver exercise.
function exercise() {
  const { data, ports } = paidProposal("direct_paid");
  const { sender, audit } = ports.receiver;
  const { billingOrganizationId, subscriptionReference } = sender.binding;
  const binding = createHash("sha256").update(JSON.stringify([
    billingOrganizationId, subscriptionReference, sender.routeRevision,
  ])).digest("hex");
  const pair = fixedPair(binding, ports.nowMs);
  Object.assign(sender, { enabled: true, eventTypes: pair.eventTypes });
  function review() {
    Object.assign(audit, pair.observe());
    return reviewPaidEligibility(data, ports);
  }
  return { ...pair, review };
}

test("four signed transitions produce one verified review with no charging authority", async () => {
  const pair = exercise();
  for (let index = 0; index < 4; index++) {
    assert.equal(pair.review().status, "held");
    assert.equal((await pair.send(index)).outcome, "completed");
    assert.equal((await pair.send(index)).body.duplicate, true);
  }
  assert.equal((await pair.send(0)).body.duplicate, true);
  assert.deepEqual(pair.state.writes.map(write => write.action), ["insert", "update", "update", "update"]);
  assert.equal(pair.state.subscriptions[0].Subscription_Status, "Canceled");
  const result = pair.review();
  assert.equal(result.status, "eligible_for_review");
  assert.equal(result.receiver, "sync_only");
  assert.equal(result.billingAuthority, false);
  assert.equal(result.chargeMinor, null);
  assert.ok(result.holds.includes("operator_review_required"));

  // A conflicting delivery cannot inherit the original completed receipt.
  assert.equal((await pair.send(0, { data: { status: "Live" } })).outcome, "reconciliation_required");
  assert.equal(pair.state.writes.length, 4);
  assert.deepEqual(pair.review().holds, ["receiver_unverified"]);
});

test("a completed inbox duplicate cannot replace a missing journal receipt at review", async () => {
  const pair = exercise();
  for (let index = 0; index < 4; index++) assert.equal((await pair.send(index)).status, 200);
  assert.equal(pair.review().status, "eligible_for_review");
  pair.state.journal.delete(pair.state.steps[0].approved.event.key);
  assert.equal((await pair.send(0)).body.duplicate, true);
  assert.deepEqual(pair.review().holds, ["receiver_unverified"]);
  assert.equal(pair.state.writes.length, 4);
});

test("no account creation or progression past an unresolved signed event", async () => {
  const empty = exercise();
  empty.state.accounts.length = 0;
  assert.equal((await empty.send(0)).status, 503);
  assert.equal(empty.state.accounts.length, 0);
  assert.equal(empty.state.writes.length, 0);

  const pair = exercise();
  assert.equal((await pair.send(0)).status, 200);
  assert.equal((await pair.send(0, { data: { status: "Live" } })).status, 503);
  assert.equal((await pair.send(1)).status, 503);
  assert.equal(pair.state.writes.length, 1);
});

test("an old target identity or an already-advanced row blocks the next signed transition", async () => {
  for (const edit of [row => { row.ID = "303"; }, row => { row.Subscription_Status = "Live"; }]) {
    const pair = exercise();
    assert.equal((await pair.send(0)).status, 200);
    edit(pair.state.subscriptions[0]);
    assert.equal((await pair.send(1)).status, 503);
    assert.equal((await pair.send(1)).status, 503);
    assert.equal(pair.state.writes.length, 1);
    assert.equal(pair.review().status, "held");
  }
});

test("a partial final read or lost acknowledgment cannot be repaired by replay", async () => {
  for (const fault of [{ afterComplete: false }, { loseAck: true }]) {
    const pair = exercise();
    for (let index = 0; index < 3; index++) assert.equal((await pair.send(index)).status, 200);
    Object.assign(pair.state, fault);
    const copies = await Promise.all([pair.send(3), pair.send(3)]);
    assert.deepEqual(copies.map(result => result.status), [503, 503]);
    Object.assign(pair.state, { afterComplete: true, loseAck: false });
    assert.equal((await pair.send(3)).status, 503);
    assert.equal(pair.state.writes.length, 4);
    assert.equal(pair.state.steps.length, fault.loseAck ? 4 : 3);
    assert.deepEqual(pair.review().holds, ["receiver_unverified"]);
  }
});
