'use strict';

const { randomUUID } = require('node:crypto');
const { isDeepStrictEqual: same } = require('node:util');
const { bounded } = require('../launch-catch-handoff');
const { keyedDigest } = require('../functions/revenue_desk_call_gateway/lib/security');
const { unwrapRows } = require('../functions/revenue_desk_call_gateway/lib/catalyst-store');
const { boundedInsert } = require('./catalyst-insert');
const { check } = require('./ledger');
const { DIRECT_EVENTS, hash, ID } = require('./visit-journal');

// One operator may take ownership of the original failed QA handoff. This is
// a separate journal observation, never a Mail permission or an office receipt.
function failureReview({ reader, keySecret, now, timeoutMs }, scope, link, original, assertCurrent, confirm) {
  const { projectId, operator, revision } = scope;
  check(original.delivery.status === 'failed' && original.request?.action === 'internal_review'
    && original.request.callbackConfirmed === true && original.revision === revision);
  const operation = keyedDigest(keySecret, 'demo-manual-review/1', [projectId, operator, revision, link.visitKey, link.seal]);
  const proof = keyedDigest(keySecret, 'demo-rejected-request/1', [operation, JSON.stringify(original)]);
  const { config, credential, zcql } = reader;

  function current(signal) {
    signal.throwIfAborted();
    assertCurrent();
    const at = now();
    check(reader.config === config && reader.credential === credential && reader.zcql === zcql
      && credential.strictScope === true && credential.getCurrentUser() === 'user'
      && credential.getCurrentUserType() === 'user' && config.projectId === projectId
      && config.environment?.toLowerCase() === 'development' && Number.isSafeInteger(at)
      && original.hangupAt <= at && at < original.linkedUntil);
    return at;
  }

  function row(id, at) {
    const seal = keyedDigest(keySecret, 'demo-manual-acceptance/1', [proof, id, at]);
    const content = JSON.stringify({ id, at, seal });
    return Object.freeze({ OPERATION_KEY: operation, EVENT_KIND: 'failure_review', CONTENT: content,
      REVISION_KEY: hash(JSON.stringify(['failure-review-v1', operation, content])) });
  }

  async function read(signal) {
    current(signal);
    const sql = "SELECT * FROM " + DIRECT_EVENTS + " WHERE OPERATION_KEY = '" + operation + "' LIMIT 2";
    const rows = unwrapRows(await bounded(() => reader.zcql().executeZCQLQuery(sql), timeoutMs), DIRECT_EVENTS);
    const observed = current(signal);
    if (!rows.length) return null;
    const [stored] = rows;
    check(rows.length === 1 && typeof stored.ROWID === 'string' && ID.test(stored.ROWID));
    const { id, at } = JSON.parse(stored.CONTENT);
    check(typeof id === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)
      && Number.isSafeInteger(at) && at >= original.hangupAt && at <= observed
      && Object.entries(row(id, at)).every(([key, value]) => stored[key] === value));
    return { id, at };
  }

  async function take(app, insert, checkActor, signal) {
    function active() {
      current(signal);
      checkActor();
      check(app !== reader && app.config.projectId === projectId
        && app.config.environment?.toLowerCase() === 'development');
    }
    active();
    check(await read(signal) === null && same(await confirm(signal), original));
    active();
    const id = randomUUID();
    const receipt = row(id, current(signal));
    const outcome = await boundedInsert({ bounded, insert, target: Object.freeze({ app, projectId }),
      row: receipt, timeoutMs, requireCurrent: active });
    active();
    // Read independently even when the response was lost. Never adopt a
    // different operator request, retry a write or consume the send claim.
    const saved = await read(signal);
    check((outcome === 'success' || outcome === 'unknown') && saved?.id === id
      && same(await confirm(signal), original));
    active();
    return true;
  }

  return Object.freeze({ read, take });
}

module.exports = { failureReview };
