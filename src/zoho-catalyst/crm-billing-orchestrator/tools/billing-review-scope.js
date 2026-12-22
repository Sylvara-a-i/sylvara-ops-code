"use strict";

const { isDeepStrictEqual } = require("node:util");
const timestamp = value => Number.isSafeInteger(value) && value > 0 && value <= 8_640_000_000_000_000;
const evidenceKey = value => typeof value === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(value);

// Narrower than the historical read adapter. An offline review must bind the
// location receiving the allowance, even when its subscription is replaced.
const fields = ["clientId", "locationKey", "deploymentId", "configurationVersionId",
  "configurationVersion", "crmAccountId", "crmDealId", "billingOrganizationId"];

function validReviewOwner(scope) {
  if (!scope || Object.getPrototypeOf(scope) !== Object.prototype
    || Reflect.ownKeys(scope).length !== fields.length + 2) return false;
  const values = Object.getOwnPropertyDescriptors(scope);
  return [...fields, "environment", "billingMode"].every(key =>
    values[key]?.enumerable && typeof values[key].value === "string"
    && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(values[key].value))
    && scope.environment === "development" && scope.billingMode === "test";
}

// Both proposal review and historical usage require the same scoped entry
// decision. A path label or an absent test cannot establish an approval.
function validEntry(entry, scope, acceptedAtMs) {
  if (!entry || Object.getPrototypeOf(entry) !== Object.prototype) return false;
  const fields = Object.getOwnPropertyDescriptors(entry);
  const direct = fields.kind?.value === "direct_paid";
  const names = ["kind", "scope", "evidenceKey", ...(direct ? ["approvedAtMs"]
    : ["completedAtMs", "reviewedAtMs", "testStatus"])];
  if (Reflect.ownKeys(fields).length !== names.length || !names.every(key =>
    fields[key]?.enumerable && Object.hasOwn(fields[key], "value"))
    || !validReviewOwner(entry.scope) || !isDeepStrictEqual(entry.scope, scope)
    || !evidenceKey(entry.evidenceKey) || !timestamp(acceptedAtMs)) return false;
  if (direct) return timestamp(entry.approvedAtMs) && entry.approvedAtMs <= acceptedAtMs;
  return entry.kind === "reviewed_free_test" && entry.testStatus === "completed"
    && timestamp(entry.completedAtMs) && timestamp(entry.reviewedAtMs)
    && entry.completedAtMs <= entry.reviewedAtMs && entry.reviewedAtMs <= acceptedAtMs;
}

module.exports = { validReviewOwner, validEntry, timestamp, evidenceKey };
