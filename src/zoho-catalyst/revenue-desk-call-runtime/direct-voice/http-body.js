'use strict';

const { check } = require('../sales-demo/ledger');

// Enforce the limit on actual bytes, even for chunked delivery. Preserve the
// original form or JSON bytes until the provider-specific verifier runs.
async function readBody(message, maximum, signal) {
  const length = message.headers.get('content-length');
  check(length === null || (/^[1-9]\d{0,5}$/.test(length) && Number(length) <= maximum));
  check(!message.headers.has('content-encoding') && message.body);
  const stream = message.body.getReader();
  const cancel = () => { stream.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  let complete = false;
  try {
    const chunks = [];
    let bytes = 0;
    for (;;) {
      signal.throwIfAborted();
      const { value, done } = await stream.read();
      signal.throwIfAborted();
      if (done) break;
      check(value instanceof Uint8Array && value.byteLength > 0);
      bytes += value.byteLength;
      check(bytes <= maximum);
      chunks.push(Buffer.from(value));
    }
    check(bytes > 0 && (length === null || bytes === Number(length)));
    complete = true;
    return Buffer.concat(chunks, bytes);
  } finally {
    signal.removeEventListener('abort', cancel);
    if (!complete) cancel();
    stream.releaseLock();
  }
}

module.exports = { readBody };
