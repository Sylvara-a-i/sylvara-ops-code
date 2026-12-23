'use strict';

const { renderLocationView, styleHash } = require('./location-view');

const headers = Object.freeze({
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'private, no-store',
  'Content-Security-Policy': "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; "
    + "style-src 'sha256-" + styleHash + "'",
  // A no-referrer form POST can send Origin: null. Keep the same-origin
  // check usable without sending a referrer to another site.
  'Referrer-Policy': 'same-origin',
  'X-Content-Type-Options': 'nosniff',
  'X-Robots-Tag': 'noindex, nofollow',
});

const reply = (status, body) => Object.freeze({ status, headers, body });
const unavailable = reply(403, 'Location settings unavailable. Reopen the location from the private operator page.');
const uncertain = reply(409, 'Save unconfirmed. Check the current version and history before making another change.');

// A single trusted route must select the location, authenticate the operator
// and provide the original Origin and raw form bytes. No URL parameters.
function createLocationPage({ origin, editor }) {
  const url = new URL(origin);
  if (url.protocol !== 'https:' || url.origin !== origin || typeof editor?.open !== 'function'
      || typeof editor?.save !== 'function') throw new Error('Private location host required.');

  return async function page(request) {
    let saving = false;
    try {
      const { method, origin: source, contentType, body } = request;
      let result;
      if (method === 'GET' && (body === undefined || (Buffer.isBuffer(body) && body.length === 0))) {
        result = await editor.open();
      } else if (method === 'POST' && source === origin && contentType === 'application/x-www-form-urlencoded'
        && Buffer.isBuffer(body) && body.length <= 256) {
        const fields = new URLSearchParams(body.toString('utf8'));
        if (fields.size !== 3 || !['formToken', 'ruleVersion', 'option'].every(name => fields.has(name))) {
          return unavailable;
        }
        saving = true;
        result = await editor.save(Object.fromEntries(fields));
      } else return unavailable;

      if (result.status === 'unconfirmed') return uncertain;
      if (!result.view) return unavailable;
      return reply(result.view.message === 'stale' ? 409 : 200, renderLocationView(result.view, result.formToken));
    } catch {
      return saving ? uncertain : unavailable;
    }
  };
}

module.exports = { createLocationPage };
