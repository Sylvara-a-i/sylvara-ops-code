'use strict';

const { randomUUID } = require('node:crypto');
const { check } = require('./ledger');
const { TABLE } = require('./catalyst-effect-records');
const { sqlValue } = require('../functions/revenue_desk_call_gateway/lib/catalyst-store');

const checkInterval = 5000;
const checkLimit = 12;
const windowMs = checkInterval * checkLimit;

function receiptWindowClosed(claimed, at) {
  return !Number.isSafeInteger(claimed) || !Number.isSafeInteger(at)
    || at < claimed || at - claimed > windowMs;
}

// One immutable chain per original notification. Changing a winner, mailbox,
// claim time or worker cannot create a second namespace for the same request.
function createReceiptBudget({ projectId, timeoutMs, digest, seal, callOperation, queryRows, insertAndRead }) {
  const bindingFor = key => digest('inbox-budget/1', projectId, key);
  const selector = key => 'BINDING = ' + sqlValue(bindingFor(key));

  async function nextCheck({ operationKey, messageKey, callKey, claimed }, winner, now, signal, inspectOnly) {
    signal?.throwIfAborted();
    check(typeof operationKey === 'string' && /^(?:demo_)?[a-f0-9]{64}$/.test(operationKey)
      && [winner, messageKey].every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)));
    // The window may have closed since readInboxClosed sampled the clock.
    // Preserve the verified result when only its check button has expired.
    if (receiptWindowClosed(claimed, now())) {
      check(inspectOnly);
      return { closed: true };
    }
    const binding = bindingFor(operationKey);
    // A peer may have saved a recoverable receipt since this worker rebuilt
    // its cache. Leave that evidence to the normal authenticated restore.
    // A digest alone is insufficient and can still need a bounded reread.
    const settled = ['mail_inbox', 'mail_office'].map(stage => callOperation('progress/' + stage, callKey));
    const where = [selector(operationKey), ...settled.map(key => 'OPERATION_KEY = ' + sqlValue(key))];
    const history = await queryRows('SELECT * FROM ' + TABLE + ' WHERE ' + where.join(' OR ')
      + ' LIMIT ' + (checkLimit + 1));
    signal?.throwIfAborted();
    if (history.some(row => settled.includes(row.OPERATION_KEY))) return { closed: true };
    check(history.length <= checkLimit);
    const byKey = new Map(history.map(row => [row.OPERATION_KEY, row]));
    check(byKey.size === history.length && new Set(history.map(row => row.ROWID)).size === history.length);

    let previous = digest('inbox-origin/1', winner, messageKey, claimed);
    let earliest = claimed;
    const key = index => digest('inbox-check/1', binding, index);
    const record = (operation, owner, at, until) => seal({
      kind: 'inbox_check', binding, operation, owner,
      content: JSON.stringify({ at, until, previous }),
      call: digest('other-call', operation), leg: digest('other-leg', operation),
      receipt: digest('other-receipt', operation),
    });
    for (let i = 0; i < history.length; i++) {
      const row = byKey.get(key(i));
      check(row && typeof row.ROWID === 'string' && /^[1-9]\d{0,29}$/.test(row.ROWID)
        && typeof row.OWNER === 'string' && typeof row.CONTENT === 'string');
      const { at, until } = JSON.parse(row.CONTENT);
      check(Number.isSafeInteger(at) && at >= earliest && at <= now()
        && Number.isSafeInteger(until) && until >= at && until <= claimed + windowMs);
      const expected = record(key(i), row.OWNER, at, until);
      check(Object.keys(expected).every(field => row[field] === expected[field]));
      previous = digest('inbox-predecessor/1', row.ROWID, row.SEAL);
      earliest = until + checkInterval;
    }

    const at = now();
    if (history.length === checkLimit || earliest > claimed + windowMs || receiptWindowClosed(claimed, at)) {
      return { closed: true };
    }
    if (inspectOnly || at < earliest) return null;
    // Space reads from the prior winner's latest permitted start. A slow
    // insert or a suspended worker must not compress two checks into one burst.
    const until = Math.min(at + timeoutMs, claimed + windowMs);
    const candidate = record(key(history.length), randomUUID(), at, until);
    const observed = await insertAndRead(candidate, signal);
    // A reservation can commit during cancellation. It remains spent.
    signal?.throwIfAborted();
    if (observed.OWNER !== candidate.OWNER) return null;
    check(Object.keys(candidate).every(field => observed[field] === candidate[field]));
    return { at, until, closed: history.length + 1 === checkLimit || until + checkInterval > claimed + windowMs };
  }

  async function readInboxClosed(row, winner, now, signal) {
    signal?.throwIfAborted();
    const at = now();
    if (receiptWindowClosed(row.claimed, at)) return true;
    // The effect reader caps every worker's start allowance at five seconds.
    // Earlier than that plus one interval, even a new slot cannot be final.
    if (at - row.claimed <= windowMs - checkInterval - 5000) return false;
    return (await nextCheck(row, winner, now, signal, true))?.closed === true;
  }

  return { selector, readInboxClosed,
    reserveInboxCheck: (row, winner, now, signal) => nextCheck(row, winner, now, signal, false) };
}

module.exports = { checkInterval, checkLimit, receiptWindowClosed, createReceiptBudget };
