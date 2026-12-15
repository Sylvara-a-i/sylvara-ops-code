"use strict";

const { createHash } = require("node:crypto");
const { isDeepStrictEqual } = require("node:util");
const { parseStrictIsoTimestamp } = require("../lib/iso-timestamp");

// The isolated fixed-pair exercise starts with one existing account. These are
// the four approved fixture transitions, not a general subscription state machine.
const transitions = new Map([
  ["subscription_created", [null, "Trial"]],
  ["subscription_activation", ["Trial", "Live"]],
  ["subscription_unpaid", ["Live", "Unpaid"]],
  ["subscription_cancelled", ["Unpaid", "Canceled"]],
]);
const id = value => typeof value === "string" && /^[1-9]\d{0,63}$/.test(value);
const digest = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const sha256 = text => createHash("sha256").update(text).digest("hex");
const hold = "reconciliation_required";

/**
 * Compare a pre-approved fixed-pair step with four independent, complete
 * projections. No writer, credentials, network or provider acknowledgments.
 * The caller must bind each read to its actual TEST/Development source and
 * observation window. A matching fixture never grants permission to dispatch.
 */
function reconcileSyncOnly(approved, observations) {
  try {
    const { scope, sourceAlias, event, fields, accountId, subscriptionId } = approved;
    const { before, journal, after, audit } = observations;
    if (!isDeepStrictEqual(observations, { before, journal, after, audit }) ||
        !isDeepStrictEqual(approved, { scope, sourceAlias, event, fields, accountId, subscriptionId }) ||
        !isDeepStrictEqual(scope, { billing: "TEST", creator: "Development", binding: scope.binding }) ||
        !isDeepStrictEqual(event, {
          id: event.id, type: event.type, time: event.time, key: event.key, fingerprint: event.fingerprint,
        })) return hold;
    if (!digest(scope.binding) ||
        typeof sourceAlias !== "string" || !/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(sourceAlias) ||
        !id(event.id) || !digest(event.fingerprint) || parseStrictIsoTimestamp(event.time) === null ||
        event.key !== sha256(["development", sourceAlias, event.id].join("\0")) ||
        !id(accountId) || !id(fields.Customer_ID) || !id(fields.Subscription_ID)) return hold;

    const transition = transitions.get(event.type);
    if (!transition) return hold;
    const [prior, next] = transition;
    if (prior === null ? subscriptionId !== null : !id(subscriptionId)) return hold;
    const keys = { Customer_ID: fields.Customer_ID, Subscription_ID: fields.Subscription_ID };
    const expected = { ...keys, Subscription_Status: next };
    if (next === "Canceled") expected.Cancellation_Date = event.time.slice(0, 10);
    if (!isDeepStrictEqual(fields, expected)) return hold;

    const evidence = { scope, eventKey: event.key, complete: true };
    const accounts = [{ ID: accountId, Customer_ID: keys.Customer_ID }];
    const Account = { ID: accountId };
    const previousRows = prior === null ? [] : [{ ID: subscriptionId, Account, ...keys, Subscription_Status: prior }];
    if (!isDeepStrictEqual(before, { ...evidence, accounts, subscriptions: previousRows })) return hold;

    const rowId = after.subscriptions[0].ID;
    if (!id(rowId) || (prior !== null && rowId !== subscriptionId) ||
        !isDeepStrictEqual(after, { ...evidence, accounts, subscriptions: [{ ID: rowId, Account, ...expected }] })) {
      return hold;
    }

    // The writer seals the planned row identity (null on insert) separately
    // from the observed Creator row ID. Verify both against independent reads.
    const plan = { fields: expected, accountId, subscriptionId };
    const projectionDigest = sha256(JSON.stringify([
      keys.Customer_ID, keys.Subscription_ID, next, expected.Cancellation_Date ?? null, accountId, subscriptionId,
    ]));
    const receipt = { accountId, subscriptionId: rowId, projectionDigest };
    const records = [{ state: "confirmed", event, plan, receipt }];
    if (!isDeepStrictEqual(journal, { ...evidence, records })) return hold;

    // Final rows alone cannot rule out duplicate writes, invitations, or
    // service/access changes that were reversed before the final snapshot.
    const changes = prior === null ? { ...expected, Account: accountId } : { Subscription_Status: next };
    if (next === "Canceled") changes.Cancellation_Date = expected.Cancellation_Date;
    const writes = [{ form: "Subscriptions", action: prior === null ? "insert" : "update", id: rowId, changes }];
    if (!isDeepStrictEqual(audit, {
      ...evidence, writes, invitations: [], accessChanges: [], serviceChanges: [],
    })) return hold;
    return "matched";
  } catch {
    return hold;
  }
}

module.exports = { reconcileSyncOnly };
