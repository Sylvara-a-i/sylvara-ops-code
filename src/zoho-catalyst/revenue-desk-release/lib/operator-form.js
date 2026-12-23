'use strict';

// The host authenticates the staff member, selects the record and preserves
// the browser's original Origin and body. Reject duplicate or extra fields.
function createFormReader(origin, names) {
  const url = new URL(origin);
  if (url.protocol !== 'https:' || url.origin !== origin) throw new Error('Private HTTPS origin required.');
  return function readForm({ method, origin: source, contentType, body }) {
    if (method !== 'POST' || source !== origin || contentType !== 'application/x-www-form-urlencoded'
        || !Buffer.isBuffer(body) || body.length > 256) return null;
    const fields = new URLSearchParams(body.toString('utf8'));
    if (fields.size !== names.length || !names.every(name => fields.has(name))) return null;
    return Object.fromEntries(fields);
  };
}

module.exports = { createFormReader };
