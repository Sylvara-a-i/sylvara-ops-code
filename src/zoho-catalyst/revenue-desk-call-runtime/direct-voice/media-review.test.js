'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { installOfflineGuard } = require('../../revenue-desk-release/test/helpers/offline-guard');
const { directNoticeVersion, reviewDirectMedia } = require('../scripts/review-direct-media');
const { directVisit } = require('./visit');
const { fixture } = require('./test-fixture');

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const unavailable = { message: 'Local direct media review unavailable.' };

function chunk(name, bytes) {
  const header = Buffer.alloc(8);
  header.write(name);
  header.writeUInt32LE(bytes.length, 4);
  return Buffer.concat([header, bytes, Buffer.alloc(bytes.length % 2)]);
}

// Generated frames only. No files, recorded speech or provider requests.
function wav(ms, channels = 1, extras = []) {
  const fmt = Buffer.alloc(16);
  fmt.writeUInt16LE(1);
  fmt.writeUInt16LE(channels, 2);
  fmt.writeUInt32LE(8000, 4);
  fmt.writeUInt32LE(16000 * channels, 8);
  fmt.writeUInt16LE(2 * channels, 12);
  fmt.writeUInt16LE(16, 14);
  return chunk('RIFF', Buffer.concat([Buffer.from('WAVE'), chunk('fmt ', fmt),
    ...extras, chunk('data', Buffer.alloc(ms * 16 * channels))]));
}

function local(cued = true) {
  const { source, selected, selector, keySecret, policy, carrier } = fixture().options;
  const binding = { source, selected, selector, keySecret, policy, carrier, mode: 'qualification' };
  const media = {
    notice: { url: carrier.notice, contentType: 'audio/wav', bytes: wav(5000) },
    alternative: { url: carrier.alternative, contentType: 'audio/x-wav', bytes: wav(1700, 2,
      [chunk('JUNK', Buffer.alloc(3)), chunk('LIST', Buffer.from('INFO'))]) },
  };
  if (cued) {
    const url = 'https://media.example.invalid/ready.wav';
    media.keypadCue = { url, contentType: 'audio/wave', bytes: wav(800) };
    carrier.keypadCue = { url, durationMs: 800, sha256: digest(media.keypadCue.bytes) };
  }
  const expected = { noticeSha256: digest(media.notice.bytes), alternativeSha256: digest(media.alternative.bytes) };
  function prepare() {
    source.route.noticeVersion = directNoticeVersion(expected);
    binding.release = directVisit(binding).release;
  }
  prepare();
  return { media, expected, binding, prepare, review: () => reviewDirectMedia(binding, expected, media) };
}

test('the operator can compare a pinned direct release locally with or without the optional cue', t => {
  const guard = installOfflineGuard();
  t.after(() => { guard.restore(); assert.deepEqual(guard.blocked, []); });
  for (const cued of [false, true]) {
    const f = local(cued);
    const result = f.review();
    assert.deepEqual(result, { status: 'local_bytes_match', noticeMs: 5000, alternativeMs: 1700,
      ...(cued && { keypadCueMs: 800 }) });
    assert.ok(Object.isFrozen(result));
    assert.deepEqual(f.review(), result);
  }
});

test('changing the local bytes and manifest at the same URLs cannot reuse either review or release', () => {
  for (const role of ['notice', 'alternative']) {
    const f = local(), original = f.binding.release;
    f.media[role].bytes[100] = 1;
    assert.throws(f.review, unavailable);
    f.expected[role + 'Sha256'] = digest(f.media[role].bytes);
    assert.throws(f.review, unavailable);
    f.binding.source.route.noticeVersion = directNoticeVersion(f.expected);
    assert.throws(f.review, unavailable);
    f.prepare();
    assert.notEqual(f.binding.release, original);
    assert.equal(f.review().status, 'local_bytes_match');
  }
});

test('the release fixes role order, exact media set, URL, measured notice length and cue identity', () => {
  const { noticeSha256, alternativeSha256 } = local().expected;
  assert.equal(directNoticeVersion({ alternativeSha256, noticeSha256 }),
    'direct-wav-v1-' + digest(JSON.stringify([noticeSha256, alternativeSha256])));
  assert.throws(() => directNoticeVersion({ alternativeSha256 }),
    { message: 'Reviewed direct media digests unavailable.' });
  assert.notEqual(directNoticeVersion({ noticeSha256, alternativeSha256 }),
    directNoticeVersion({ noticeSha256: alternativeSha256, alternativeSha256: noticeSha256 }));
  for (const change of [
    f => { f.binding.release = 'a'.repeat(64); },
    f => { f.binding.mode = 'alias'; },
    f => { f.binding.source.route.noticeVersion = 'legacy'; f.binding.release = directVisit(f.binding).release; },
    f => { f.expected.noticeSha256 = f.expected.alternativeSha256; },
    f => { f.expected.noticeSha256 = 'unknown'; },
    f => { f.expected.noticeVerified = true; },
    f => { delete f.media.alternative; },
    f => { delete f.media.keypadCue; },
    f => { delete f.binding.carrier.keypadCue; f.prepare(); },
    f => { f.media.alternative.url = f.media.notice.url; },
    f => { f.media.notice.contentType = 'audio/mpeg'; },
    f => { f.media.notice.bytes = 'not audio'; },
    f => { f.binding.source.route.noticeDurationMs--; f.prepare(); },
    f => { f.binding.carrier.keypadCue.durationMs--; f.prepare(); },
    f => { f.media.keypadCue.bytes[48]++; },
    f => { f.media.keypadCue.bytes[48]++; f.binding.carrier.keypadCue.sha256 = digest(f.media.keypadCue.bytes); },
    f => { f.binding.carrier.keypadCue.sha256 = 'd'.repeat(64); f.prepare(); },
    f => { f.media.keypadCue.url = f.media.notice.url; },
  ]) {
    const f = local();
    change(f);
    assert.throws(f.review, unavailable);
  }
});

test('the ready cue cannot replay a refusal message from a different URL', () => {
  const f = local();
  f.media.keypadCue.bytes = Buffer.from(f.media.alternative.bytes);
  Object.assign(f.binding.carrier.keypadCue, { durationMs: 1700, sha256: f.expected.alternativeSha256 });
  f.prepare();
  assert.notEqual(f.media.keypadCue.url, f.media.alternative.url);
  assert.throws(f.review, unavailable);
});

test('even matching hashes cannot admit malformed WAVs or an ambiguous duration', () => {
  for (const mutate of [
    b => b.subarray(0, 40),
    b => b.subarray(0, -1),
    b => { b.write('RIFX'); return b; },
    b => { b.writeUInt16LE(3, 20); return b; },
    b => { b.writeUInt32LE(0, 24); return b; },
    b => { b.writeUInt32LE(8000, 28); return b; },
    b => { b.writeUInt16LE(4, 32); return b; },
    b => { b.writeUInt32LE(0xffffffff, 40); return b; },
    b => { b.writeUInt32LE(b.length - 45, 40); return b; },
    () => wav(0),
    () => wav(5000.125),
    () => wav(5000, 1, [chunk('data', Buffer.alloc(2))]),
    () => wav(5000, 1, [chunk('fmt ', Buffer.alloc(16))]),
    () => wav(5000, 1, [chunk('LIST', Buffer.from('wavl'))]),
    () => wav(5000, 1, Array(63).fill(chunk('JUNK', Buffer.alloc(0)))),
    () => wav(5000, 1, [chunk('JUNK', Buffer.alloc(8 * 1024 * 1024))]),
  ]) {
    const f = local(false);
    f.media.notice.bytes = mutate(f.media.notice.bytes);
    f.expected.noticeSha256 = digest(f.media.notice.bytes);
    f.prepare();
    assert.throws(f.review, unavailable);
  }
});
