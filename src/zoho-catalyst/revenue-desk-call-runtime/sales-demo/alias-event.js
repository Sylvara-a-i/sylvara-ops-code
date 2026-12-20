'use strict';

const { createHmac, timingSafeEqual } = require('node:crypto');

function check(condition) {
  if (!condition) throw new Error('Alias event rejected.');
}

// Registration is a separate operation. A live event cannot introduce or
// replace its own signing key. Use the original headers before Node joins them.
function authenticate(raw, rawHeaders, secret, allowEmpty = false) {
  check(Buffer.isBuffer(raw) && (allowEmpty || raw.length > 0) && raw.length <= 8192
    && Buffer.isBuffer(secret) && secret.length >= 32 && secret.length <= 256
    && Array.isArray(rawHeaders) && rawHeaders.length % 2 === 0);
  const headers = new Map();
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const name = rawHeaders[i], value = rawHeaders[i + 1];
    check(typeof name === 'string' && /^[!#$%&'*+.^_\x60|~a-z0-9-]+$/i.test(name)
      && typeof value === 'string' && !/[\0-\x08\x0a-\x1f\x7f]/.test(value));
    const key = name.toLowerCase();
    check(!headers.has(key) && key !== 'x-hook-secret' && key !== 'content-encoding');
    headers.set(key, value);
  }
  if (headers.has('content-type')) {
    check(/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(headers.get('content-type')));
  }
  if (headers.has('content-length')) check(headers.get('content-length') === String(raw.length));
  if (headers.has('transfer-encoding')) {
    check(!headers.has('content-length') && /^chunked$/i.test(headers.get('transfer-encoding')));
  }
  const signature = headers.get('x-hook-signature');
  check(typeof signature === 'string' && /^[A-Za-z0-9+/]{43}=$/.test(signature));
  const body = Buffer.from(raw);
  const expected = createHmac('sha256', secret).update(body).digest('base64');
  check(timingSafeEqual(Buffer.from(expected), Buffer.from(signature)));
  return body;
}

// At registration a key supplied by the caller can prove consistency only.
// It is never a credential for a delivery. Keep this separate from the
// signed limited-event parser and never expose the candidate to its caller.
function wrapRegistration(raw, rawHeaders, wrappingKey, label) {
  const headers = [];
  let value;
  check(Array.isArray(rawHeaders) && rawHeaders.length % 2 === 0);
  for (let i = 0; i < rawHeaders.length; i += 2) {
    if (rawHeaders[i].toLowerCase() === 'x-hook-secret') {
      check(value === undefined && typeof rawHeaders[i + 1] === 'string' && /^[!-~]{32,256}$/.test(rawHeaders[i + 1]));
      value = rawHeaders[i + 1];
    } else headers.push(rawHeaders[i], rawHeaders[i + 1]);
  }
  check(value && wrappingKey?.type === 'public' && wrappingKey.asymmetricKeyType === 'rsa'
    && wrappingKey.asymmetricKeyDetails.modulusLength === 3072 && Buffer.isBuffer(label) && label.length === 32);
  const candidate = Buffer.from(value, 'ascii');
  try {
    authenticate(raw, headers, candidate, true);
    const { publicEncrypt, constants } = require('node:crypto');
    return publicEncrypt({ key: wrappingKey, padding: constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: 'sha256', oaepLabel: label }, candidate).toString('base64url');
  } finally { candidate.fill(0); }
}

// Candidate limited-data contract. A full Mail event or an unrecognized
// timestamp format must stay on hold until a native sample is qualified.
function limitedEvent(body) {
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body);
  let canonicalNumbers = true;
  const event = JSON.parse(text, (key, value, context) => {
    if (typeof value === 'number' && !/^[1-9][0-9]{12}$/.test(context.source)) canonicalNumbers = false;
    return value;
  });
  check(event && typeof event === 'object' && !Array.isArray(event));
  // JSON.parse collapses duplicate names, including escaped equivalents.
  // The accepted object is flat, with exactly one colon per member.
  check(text.replace(/"(?:[^"\\]|\\.)*"/g, '').split(':').length === Object.keys(event).length + 1);
  return { event, canonicalNumbers };
}

function matchesAddress(value, expected) {
  if (typeof expected !== 'string' || expected.length > 254 || expected.indexOf('@') > 64
    || !/^[a-z0-9_+-]+(?:\.[a-z0-9_+-]+)*@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(expected)
    || typeof value !== 'string') return false;
  if (value === expected) return true;
  const named = /^"([a-z0-9]+(?:[ '-][a-z0-9]+)*)" ?<([^<>]+)>$/i.exec(value);
  return !!named && named[1].length <= 128 && named[2] === expected;
}

// This observation supports only the separate demo alias indicator.
// The host owns replay protection and the original notification claim.
function authenticateAliasEvent(input, challenge) {
  try {
    const { raw, rawHeaders, secret, from, to, now } = input;
    const { event, canonicalNumbers } = limitedEvent(authenticate(raw, rawHeaders, secret));
    // Only the private challenge supplies this local slot. Never classify
    // unauthenticated bytes, ambiguous JSON or another message on the rule.
    const bound = challenge && Object.hasOwn(event, 'subject') && event.subject === challenge.subject;
    function requireMatch(ok, reason) {
      if (!ok && bound) challenge.result ??= reason;
      check(ok);
    }
    const required = ['fromAddress', 'toAddress', 'subject', 'receivedTime'];
    const count = required.length + Number(Object.hasOwn(event, 'sentDateInGMT'));
    requireMatch(required.every(key => Object.hasOwn(event, key)) && Object.keys(event).length === count, 'fields');
    requireMatch(typeof event.subject === 'string' && /^Demo internal QA request demo_[a-f0-9]{64}$/.test(event.subject)
      && matchesAddress(event.fromAddress, from) && matchesAddress(event.toAddress, to)
      && from.toLowerCase() !== to.toLowerCase(), 'addresses');
    const { subject, receivedTime, sentDateInGMT = receivedTime } = event;
    requireMatch(canonicalNumbers && [sentDateInGMT, receivedTime, now].every(Number.isSafeInteger), 'time_format');
    requireMatch(sentDateInGMT <= receivedTime, 'time_order');
    requireMatch(receivedTime <= now && now - sentDateInGMT <= 60000, 'time_window');
    // Verify the bytes before any project lookup. Never use a field in the
    // event to select an operator, visit, request, or destination.
    return ({ claimed, operationKey, expiresAt }) => {
      check(typeof operationKey === 'string' && subject === 'Demo internal QA request ' + operationKey
        && Number.isSafeInteger(claimed) && claimed > 0
        && Number.isSafeInteger(expiresAt) && now < expiresAt && now - claimed <= 60000);
      requireMatch(claimed <= sentDateInGMT, 'before_claim');
      return Object.freeze({ observedAt: receivedTime });
    };
  } catch {
    // Parser errors can quote raw addresses or message fragments.
    throw new Error('Alias event rejected.');
  }
}

module.exports = { authenticateAliasEvent, wrapRegistration, matchesAddress };
