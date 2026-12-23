'use strict';

const { randomUUID } = require('node:crypto');
const { isDeepStrictEqual: same } = require('node:util');
const { check } = require('../sales-demo/ledger');
const { bindDirectEventReader, reserveDirectOffer } = require('../sales-demo/catalyst-effects');
const { progressCodec } = require('../sales-demo/telnyx-progress');
const { keyedDigest } = require('../functions/revenue_desk_call_gateway/lib/security');

// Reuse the restricted Development effects table, column encryption,
// unique operation key and independent auditor. A new process can recover
// an observation. It cannot inherit the original command owner's rights.
function createJournal({ effects, keySecret, release, visit, now }) {
  // A closed qualification can be checked by a later line owner. Its clock
  // cannot start over on that successor, a new process or a late correction.
  // This is a limit on application access, independent of storage deletion.
  const until = visit?.mode === 'qualification' ? visit.plan.route.opensAt + 30 * 86400000 : null;
  if (until !== null) check(visit.release === release && typeof now === 'function' && Number.isSafeInteger(until));
  let expired = false;
  function requireRecords(observerTime) {
    if (until === null) return;
    const at = now();
    check(Number.isSafeInteger(at) && (observerTime === undefined || Number.isSafeInteger(observerTime)));
    // Either worker can witness expiry. The live guard separately rejects
    // clock regressions. A correction must not disable an active disconnect.
    if (at >= until || observerTime >= until) expired = true;
    check(!expired);
  }

  const stage = 'direct_event';
  const seal = (...fields) => keyedDigest(keySecret, 'direct-voice/1', [JSON.stringify(fields)]);
  const codec = progressCodec({ projectId: effects.projectId, seal, release });
  const readEvents = bindDirectEventReader(effects, keySecret);
  // Global identifiers (session, carrier call) must not be scoped to the
  // current company. A different visit cannot reclaim one of them.
  const address = (kind, id) => 'call_' + seal('journal', kind, id);
  function decode(callKey, row) {
    if (row === null) return null;
    const saved = codec.open(callKey, stage, row);
    check(typeof saved.owner === 'string' && saved.value !== undefined && saved.value !== null);
    return saved.value;
  }

  async function read(kind, id) {
    // Preserve the minimal channel proof and durable veto for a cold Stop.
    // Neither authorizes retrieval of a call or an earlier request.
    const control = kind === 'revoked' || kind === 'line_initial' || kind === 'line_successor';
    if (!control) requireRecords();
    const callKey = address(kind, id);
    const row = await effects.readProgress({ callKey, stage });
    if (!control) requireRecords();
    return decode(callKey, row);
  }

  async function batch(pairs) {
    requireRecords();
    const keys = pairs.map(([kind, id]) => address(kind, id));
    const rows = await readEvents(keys);
    requireRecords();
    return rows.map((row, i) => decode(keys[i], row));
  }

  async function write(kind, id, value, signal) {
    signal?.throwIfAborted();
    if (kind !== 'revoked') requireRecords();
    const callKey = address(kind, id);
    const owner = randomUUID();
    const content = codec.encode(callKey, stage, { owner, value });
    const row = await effects.recordProgress({ callKey, stage, content }, signal);
    if (kind !== 'revoked') requireRecords();
    const saved = codec.open(callKey, stage, row);
    signal?.throwIfAborted();
    return { won: saved.owner === owner, value: saved.value };
  }

  async function record(kind, id, value, signal) {
    const saved = await write(kind, id, value, signal);
    check(same(saved.value, value));
    return saved.won;
  }

  async function claim(kind, id, value, signal) {
    return (await write(kind, id, value, signal)).won;
  }

  function claimOffer(binding, signal) {
    requireRecords();
    const { session, webhook, event, callKey } = binding;
    // Publish the call binding last. A partial reservation remains spent.
    const claims = [['session', session, callKey], ['webhook', webhook, session],
      ['event', event, session], ['accept', callKey, binding]].map(([kind, id, value]) => {
      const key = address(kind, id);
      return { callKey: key, content: codec.encode(key, stage, { owner: randomUUID(), value }) };
    });
    return reserveDirectOffer(effects, keySecret, claims, signal);
  }

  return Object.freeze({ seal, read, batch, record, claim, claimOffer, requireRecords });
}

module.exports = { createJournal };
