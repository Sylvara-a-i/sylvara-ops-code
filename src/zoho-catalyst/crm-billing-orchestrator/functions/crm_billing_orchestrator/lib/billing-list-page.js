"use strict";

// Share only the native page contract. Each reader owns its filters,
// duplicate checks, limits and the consequence of a missing record.
function matchesBillingPage(response, collection, page, perPage) {
  const context = response?.page_context;
  return response?.code === 0 && context !== null && typeof context === "object"
    && [Object.prototype, null].includes(Object.getPrototypeOf(context))
    && context.page === page && context.per_page === perPage
    && typeof context.has_more_page === "boolean"
    && Array.isArray(response[collection]) && response[collection].length <= perPage;
}

module.exports = { matchesBillingPage };
