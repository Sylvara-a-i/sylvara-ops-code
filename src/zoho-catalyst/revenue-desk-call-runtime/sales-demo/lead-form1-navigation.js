'use strict';

const { createHash } = require('node:crypto');
const { isDeepStrictEqual: same, types } = require('node:util');
const { requireState } = require('./visit-journal');
const { normalizeApprovedCatalystDevelopmentGatewayUrl } =
  require('../../revenue-leak-test-request-form/functions/revenue_leak_test_request_form/lib/destinations');

// Finish the same-origin POST before navigating to Form 1. A cross-origin
// form redirect may be refused by the tablet's form-action 'self' policy.
const navigate = "location.replace(document.querySelector('a').href);";
const policy = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; script-src 'sha256-"
  + createHash('sha256').update(navigate).digest('base64') + "'";

function form1Navigation(accessPage, target) {
  requireState(normalizeApprovedCatalystDevelopmentGatewayUrl(accessPage)
    && !accessPage.includes(target.leadId), 409);
  const prefix = accessPage + '#journeyToken=';
  return response => {
    // Pin a single immutable string before using it for both the validation
    // and the response. Never forward issuer diagnostics or another grant.
    requireState(response && !types.isProxy(response) && Object.getPrototypeOf(response) === Object.prototype
      && Reflect.ownKeys(response).length === 3 && ['target', 'status', 'accessUrl'].every(name =>
        Object.hasOwn(Object.getOwnPropertyDescriptor(response, name) ?? {}, 'value')), 409);
    const { target: issued, status, accessUrl } = response;
    requireState(same(issued, target) && ['issued', 'resumed'].includes(status)
      && typeof accessUrl === 'string' && accessUrl.length === prefix.length + 43
      && accessUrl.startsWith(prefix) && !accessUrl.includes(target.leadId), 409);
    // Form 1 accepts only canonical 32-byte base64url values. A 43-character
    // alphabet check alone can still admit links the exchange would reject.
    const token = accessUrl.slice(prefix.length);
    const bytes = Buffer.from(token, 'base64url');
    requireState(bytes.length === 32 && bytes.toString('base64url') === token, 409);
    return { policy, html: '<!doctype html><html lang="en"><meta charset="utf-8">'
      + '<meta name="viewport" content="width=device-width,initial-scale=1"><title>Opening Free-Test Request</title>'
      + '<a rel="noreferrer" href="' + accessUrl + '">Open Free-Test Request</a><script>' + navigate + '</script></html>' };
  };
}

module.exports = { form1Navigation };
