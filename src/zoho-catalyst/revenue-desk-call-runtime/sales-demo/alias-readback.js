'use strict';

const { createHash } = require('node:crypto');
const { types } = require('node:util');

const TABLE = 'DemoMailEnrollmentV1';
const columns = ['ROWID', 'OPERATION_KEY', 'OWNER', 'CONTENT'];
const id = value => typeof value === 'string' && /^[1-9]\d{0,29}$/.test(value);
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const unavailable = () => new Error('Mail challenge readback unavailable.');

function check(ok) {
  if (!ok) throw unavailable();
}

function exact(value, keys) {
  check(value && !types.isProxy(value) && Object.getPrototypeOf(value) === Object.prototype
    && Reflect.ownKeys(value).length === keys.length && keys.every(key => {
      const field = Object.getOwnPropertyDescriptor(value, key);
      return field?.enumerable && Object.hasOwn(field, 'value');
    }));
}

// Only the original project and enrollment identify these slots. No
// challenge, signing key, sender grant or provider-selected key is required.
function aliasReviewSlots(projectId, enrollmentId) {
  check(id(projectId) && digest(enrollmentId));
  const slot = name => createHash('sha256').update(JSON.stringify([name, projectId, enrollmentId])).digest('hex');
  return { registration: slot('demo-mail-registration/1'), claim: slot('demo-mail-challenge-send/1'),
    proof: slot('demo-mail-challenge/1') };
}

function projectRows(result, slots, phase) {
  // SDK 3.4.0 returns one table envelope per row. Never coerce a numeric
  // ROWID, infer a missing table, or copy additional private columns.
  const expected = phase === 'registration' ? [slots.registration] : Object.values(slots);
  check(Array.isArray(result) && !types.isProxy(result) && result.length === expected.length
    && Reflect.ownKeys(result).length === result.length + 1);
  const rows = new Map(), ids = new Set(), owners = new Set();
  for (let index = 0; index < result.length; index++) {
    const entry = Object.getOwnPropertyDescriptor(result, index)?.value;
    exact(entry, [TABLE]);
    const row = entry[TABLE];
    exact(row, columns);
    const { ROWID, OPERATION_KEY, OWNER, CONTENT } = row;
    check(id(ROWID) && !ids.has(ROWID) && expected.includes(OPERATION_KEY) && !rows.has(OPERATION_KEY)
      && typeof OWNER === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(OWNER)
      && !owners.has(OWNER) && typeof CONTENT === 'string'
      && (OPERATION_KEY === slots.registration ? /^[A-Za-z0-9_-]{512}$/.test(CONTENT) : digest(CONTENT)));
    ids.add(ROWID);
    owners.add(OWNER);
    rows.set(OPERATION_KEY, Object.freeze({ ROWID, OPERATION_KEY, OWNER, CONTENT }));
  }
  return Object.freeze(expected.map(key => rows.get(key)));
}

// Private reviewer only. The host must independently qualify the principal
// and effective permissions before exposing this narrow SDK capability.
// Read all slots even before sending so a previous attempt cannot be hidden.
async function readAliasChallengeRows(settings) {
  let timer;
  try {
    const settingsKeys = ['enabled', 'reader', 'approval', 'now', 'timeoutMs'];
    const readerKeys = ['environment', 'projectId', 'principalRef', 'table', 'readOnly', 'expiresAt', 'executeZCQLQuery'];
    exact(settings, settingsKeys);
    const { reader, approval, now, timeoutMs } = settings;
    exact(approval, ['phase', 'projectId', 'enrollmentId', 'readerRef', 'writerRef', 'opensAt', 'expiresAt']);
    exact(reader, readerKeys);
    const { phase, projectId, enrollmentId, readerRef, writerRef, opensAt, expiresAt } = approval;
    const slots = aliasReviewSlots(projectId, enrollmentId);
    check(Object.isFrozen(approval) && ['registration', 'arrival'].includes(phase)
      && digest(readerRef) && digest(writerRef) && readerRef !== writerRef
      && Number.isSafeInteger(opensAt) && opensAt > 0 && Number.isSafeInteger(expiresAt) && expiresAt > opensAt
      && typeof now === 'function' && Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 5000);
    const { executeZCQLQuery, expiresAt: readerExpiry } = reader;
    check(Number.isSafeInteger(readerExpiry) && typeof executeZCQLQuery === 'function');
    const until = Math.min(expiresAt, readerExpiry);
    let previous = opensAt;
    function current() {
      const at = now();
      check(Number.isSafeInteger(at) && at >= previous && at < until && settings.enabled === true
        && settings.reader === reader && settings.approval === approval && settings.now === now
        && settings.timeoutMs === timeoutMs && reader.environment === 'Development' && reader.projectId === projectId
        && reader.principalRef === readerRef && reader.table === TABLE && reader.readOnly === true
        && reader.expiresAt === readerExpiry && reader.executeZCQLQuery === executeZCQLQuery);
      previous = at;
      return at;
    }
    const query = 'SELECT ' + columns.join(', ') + ' FROM ' + TABLE + ' WHERE '
      + Object.values(slots).map(key => "OPERATION_KEY = '" + key + "'").join(' OR ') + ' LIMIT 4';
    const started = current();
    // The SDK has no cancellation argument. A late result must not resume
    // either review or release a replacement query.
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(unavailable()), Math.min(timeoutMs, until - started));
    });
    const result = await Promise.race([reader.executeZCQLQuery(query), deadline]);
    exact(settings, settingsKeys);
    exact(reader, readerKeys);
    check(current() - started < timeoutMs);
    return projectRows(result, slots, phase);
  } catch { throw unavailable(); }
  finally { clearTimeout(timer); }
}

module.exports = { readAliasChallengeRows, aliasReviewSlots };
