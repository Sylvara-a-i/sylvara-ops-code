'use strict';

const { createHash } = require('node:crypto');
const { check } = require('../sales-demo/ledger');
const { token } = require('./openai-protocol');
const { minimizeConversation } = require('./conversation-text');

const speakers = new Map([
  ['session.input_transcript.delta', 'caller'],
  ['session.output_transcript.delta', 'assistant'],
]);

// Keep the raw fragments in this one session only. A replay has its original
// event ID. Repeated words and overlapping provider intervals are legitimate.
// Even a clean close cannot certify that every word was heard or transcribed.
function createCapture() {
  const events = new Map();
  const rows = [];
  let size = 0;
  let discarded = false;

  function discard() {
    discarded = true;
    rows.length = 0;
    events.clear();
  }

  function append(frame, controlEvents) {
    if (discarded) return;
    try {
      const { type, event_id: id, delta, start_ms: startMs, end_ms: endMs } = frame;
      const speaker = speakers.get(type);
      check(speaker && !controlEvents.has(token(id)) && typeof delta === 'string' && delta.length > 0
        && Number.isSafeInteger(startMs) && startMs >= 0 && Number.isSafeInteger(endMs)
        && endMs >= startMs && endMs <= 901000);
      const fingerprint = createHash('sha256').update(JSON.stringify([type, delta, startMs, endMs])).digest('hex');
      if (events.has(id)) {
        check(events.get(id) === fingerprint);
        return;
      }
      size += Buffer.byteLength(delta);
      check(size <= 24000 && events.size < 4096);
      events.set(id, fingerprint);
      const prior = rows.at(-1);
      if (prior?.speaker === speaker) {
        prior.text += delta;
        prior.startMs = Math.min(prior.startMs, startMs);
        prior.endMs = Math.max(prior.endMs, endMs);
      } else {
        check(rows.length < 256);
        rows.push({ speaker, startMs, endMs, text: delta });
      }
    } catch { discard(); }
  }

  function finish(seconds) {
    try {
      if (discarded || rows.length < 2 || rows.some(row => row.endMs > (seconds + 1) * 1000)) {
        return Object.freeze({ status: 'incomplete' });
      }
      const safe = minimizeConversation(rows.map(({ speaker, text }) => ({ speaker, text })));
      if (!safe) return Object.freeze({ status: 'withheld' });
      return Object.freeze({ status: 'review_required',
        rows: Object.freeze(rows.map((row, i) => Object.freeze({ ...row, text: safe[i] }))) });
    } catch { return Object.freeze({ status: 'withheld' }); }
    finally { discard(); }
  }

  return Object.freeze({ append, finish, discard, has: id => events.has(id),
    awaitingCaller: () => !discarded && rows.every(row => row.speaker === 'assistant') });
}

module.exports = { createCapture };
