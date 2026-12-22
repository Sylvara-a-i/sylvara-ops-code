'use strict';

// Only the reviewed adapter receives an attempt. Keep it off the signed
// request and never share state between concurrent calls to one service.
const reviewed = new WeakMap();

function reviewedLineReader(read) {
  const reader = (ref, signal, stoppedAt) => read(ref, signal, stoppedAt, {});
  reviewed.set(reader, read);
  return reader;
}

function beginLineAttempt(reader) {
  const read = reviewed.get(reader);
  if (!read) return { read: reader };
  const attempt = {};
  return {
    read: (ref, signal, stoppedAt) => read(ref, signal, stoppedAt, attempt),
    assertCurrent: () => attempt.assertCurrent(),
  };
}

module.exports = { reviewedLineReader, beginLineAttempt };
