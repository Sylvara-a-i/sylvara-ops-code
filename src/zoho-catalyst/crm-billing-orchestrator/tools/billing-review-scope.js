"use strict";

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

module.exports = { validReviewOwner };
