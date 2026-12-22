'use strict';

const { directVisit } = require('../direct-voice/visit');
const { check } = require('../sales-demo/ledger');
const { exact } = require('../sales-demo/development-job/job-identity');
const { hash, HEX } = require('../sales-demo/visit-journal');

/** Set source.route.noticeVersion from the independent review before preparing
 * a new visit. Role order matters even when both URLs remain unchanged. */
function directNoticeVersion(expected) {
  try {
    exact(expected, ['noticeSha256', 'alternativeSha256']);
    const { noticeSha256, alternativeSha256 } = expected;
    check([noticeSha256, alternativeSha256].every(value => typeof value === 'string' && HEX.test(value))
      && noticeSha256 !== alternativeSha256);
    return 'direct-wav-v1-' + hash(JSON.stringify([noticeSha256, alternativeSha256]));
  } catch {
    throw new Error('Reviewed direct media digests unavailable.');
  }
}

// A narrow local format: one uncompressed PCM16 stream. Count complete
// frames, not total file length or a caller-supplied duration. Permit common
// RIFF padding and descriptive metadata without interpreting their contents.
function durationMs(wav) {
  const tag = at => wav.toString('latin1', at, at + 4);
  check(wav.length >= 44 && tag(0) === 'RIFF' && tag(8) === 'WAVE'
    && wav.readUInt32LE(4) === wav.length - 8);
  let frameBytes, rate, frames, chunks = 0;
  for (let offset = 12; offset < wav.length;) {
    const start = offset + 8;
    check(++chunks <= 64 && start <= wav.length);
    const name = tag(offset), size = wav.readUInt32LE(offset + 4);
    offset = start + size + (size % 2);
    check(offset <= wav.length);
    if (name === 'fmt ') {
      check(!frameBytes && size === 16 && wav.readUInt16LE(start) === 1);
      const channels = wav.readUInt16LE(start + 2);
      rate = wav.readUInt32LE(start + 4);
      frameBytes = wav.readUInt16LE(start + 12);
      check([1, 2].includes(channels) && rate >= 8000 && rate <= 48000
        && wav.readUInt16LE(start + 14) === 16 && frameBytes === 2 * channels
        && wav.readUInt32LE(start + 8) === rate * frameBytes);
    } else if (name === 'data') {
      check(frameBytes && !frames && size > 0 && size % frameBytes === 0);
      frames = size / frameBytes;
    } else {
      check(name === 'JUNK' || (name === 'LIST' && size >= 4 && tag(start) === 'INFO'));
    }
  }
  check(frames);
  return frames * 1000 / rate;
}

function compare(file, url, sha256) {
  exact(file, ['url', 'contentType', 'bytes']);
  check(file.url === url && typeof file.contentType === 'string'
    && ['audio/wav', 'audio/wave', 'audio/x-wav'].includes(file.contentType.toLowerCase())
    && Buffer.isBuffer(file.bytes) && file.bytes.length <= 8 * 1024 * 1024);
  const bytes = Buffer.copyBytesFrom(file.bytes);
  check(hash(bytes) === sha256);
  return durationMs(bytes);
}

/** Compare local WAV copies with a separately pinned direct release.
 * No provider reads, media playback, or authorization decisions. */
function reviewDirectMedia(binding, expected, media) {
  try {
    const { source, selected, selector, keySecret, policy, mode, release } = binding;
    const carrier = { ...binding.carrier };
    const visit = directVisit({ source, selected, selector, keySecret, policy, mode, carrier });
    const { route } = visit.plan;
    check(visit.release === release && route.noticeVersion === directNoticeVersion(expected));
    const { keypadCue } = carrier;
    exact(media, ['notice', 'alternative', ...(keypadCue ? ['keypadCue'] : [])]);
    const noticeMs = compare(media.notice, carrier.notice, expected.noticeSha256);
    const alternativeMs = compare(media.alternative, carrier.alternative, expected.alternativeSha256);
    check(noticeMs === route.noticeDurationMs);
    if (keypadCue) {
      // Distinct URLs can serve identical content. Neither spoken decision
      // path belongs in the interruptible ready cue.
      check(keypadCue.sha256 !== expected.noticeSha256 && keypadCue.sha256 !== expected.alternativeSha256);
      check(compare(media.keypadCue, keypadCue.url, keypadCue.sha256) === visit.review.keypadCueMs);
    }
    return Object.freeze({ status: 'local_bytes_match', noticeMs, alternativeMs,
      ...(keypadCue && { keypadCueMs: visit.review.keypadCueMs }) });
  } catch {
    throw new Error('Local direct media review unavailable.');
  }
}

module.exports = { directNoticeVersion, reviewDirectMedia };
