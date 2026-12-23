'use strict';

const { isDeepStrictEqual } = require('node:util');
const { bounded, launchOperationKey } = require('../../revenue-desk-call-runtime/launch-catch-handoff');
const { exact, records } = require('./carrier-evidence');
const { inWindow } = require('./launch-coverage');
const { isVerifiedSetup, currentSetupExpiry } = require('./launch-setup');

const receipts = new WeakMap();
const id = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/.test(value);
const time = value => Number.isSafeInteger(value) && value >= 0;
const identity = ['requestId', 'callId', 'transferAttemptId'];
const envelope = ['key', 'observedAt', 'validUntil'];
const route = ['permission', 'consentVerified', 'destinationApproved', 'parentLeg', 'officeLeg', 'callerType',
  'destinationId', 'dialedAt', 'connectedAt', 'status'];
const response = ['officeLeg', 'destinationId', 'connectedAt', 'acceptedAt', 'answeredBy', 'status'];
const bridge = ['parentLeg', 'officeLeg', 'destinationId', 'connectedAt', 'bridgedAt', 'endedAt', 'status'];

function check(pass) {
  if (!pass) throw new Error('Transfer evidence unavailable.');
}

// A live human response and a subsequent carrier bridge are separate facts.
// This reader verifies the completed transfer for the office. It can never
// dial, release a callback or extend the billable AI interval.
function createTransferReview({ setup, keySecret, readAttempt, readAcceptance, readBridge,
  now = Date.now, timeoutMs = 5000, ...extra } = {}) {
  check(isVerifiedSetup(setup) && setup.transfer && exact(extra, []));
  const { binding: pin, locationId, ruleVersion, transferHours: hours } = setup.transfer;
  const readers = [readAttempt, readAcceptance, readBridge];
  check(id(locationId) && id(ruleVersion) && typeof keySecret === 'string' && keySecret.length >= 32
    && readers.every(fn => typeof fn === 'function') && new Set(readers).size === readers.length
    && typeof now === 'function' && Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 60000);
  const scope = Object.freeze({ companyId: pin.companyId, locationId, profile: pin.profile, environment: pin.environment });

  async function review(input) {
    const stop = new AbortController();
    try {
      check(exact(input, identity) && identity.every(field => id(input[field])));
      const attempt = Object.freeze({ ...input });
      const operationKey = launchOperationKey(keySecret, pin, attempt.requestId);
      const key = Object.freeze({ binding: pin, locationId, ruleVersion, operationKey, ...attempt });
      let last = now(), validUntil = setup.validUntil;
      const deadline = last + timeoutMs;
      function clock() {
        const at = now();
        check(time(at) && time(last) && time(deadline) && at >= last && at < deadline && at < validUntil);
        last = at;
        return at;
      }
      async function read(reader, keys) {
        const start = clock();
        const rows = await bounded(() => reader(key, stop.signal), Math.min(validUntil, deadline) - start);
        const [row] = records(rows, 1);
        check(exact(row, [...envelope, ...keys]) && exact(row.key, Object.keys(key))
          && exact(row.key.binding, Object.keys(pin)) && isDeepStrictEqual(row.key, key)
          && time(row.observedAt) && time(row.validUntil) && row.observedAt >= start && row.observedAt <= clock());
        validUntil = Math.min(validUntil, row.validUntil);
        clock();
        // Readers receive identities only. Do not send expected timestamps or
        // transport results for another source to echo as its observation.
        return Object.freeze(Object.fromEntries(keys.map(name => [name, row[name]])));
      }
      async function release() {
        const at = clock();
        check(at >= setup.observedAt);
        const expiry = await bounded(() => currentSetupExpiry(setup), Math.min(deadline, validUntil) - at);
        check(time(expiry));
        validUntil = Math.min(validUntil, expiry);
        clock();
      }
      await release();
      const original = await read(readAttempt, route);
      const { parentLeg, officeLeg, destinationId, dialedAt, connectedAt } = original;
      check(original.permission === 'current' && original.consentVerified === true && original.destinationApproved === true
        && original.status === 'completed' && destinationId === pin.destinationId
        && id(parentLeg) && id(officeLeg) && parentLeg !== officeLeg
        && ['new', 'existing'].includes(original.callerType)
        && setup.transfer[original.callerType + 'Caller'] === 'warm_transfer'
        && time(dialedAt) && setup.effectiveAt <= dialedAt && time(connectedAt) && dialedAt <= connectedAt && connectedAt <= last
        && inWindow(hours, dialedAt) && inWindow(hours, connectedAt));
      const human = await read(readAcceptance, response);
      const { acceptedAt } = human;
      check(human.officeLeg === officeLeg && human.destinationId === destinationId
        && human.connectedAt === connectedAt && human.answeredBy === 'human' && human.status === 'accepted'
        && time(acceptedAt) && connectedAt < acceptedAt && acceptedAt <= last && inWindow(hours, acceptedAt));
      const carrier = await read(readBridge, bridge);
      const { bridgedAt, endedAt } = carrier;
      check(carrier.parentLeg === parentLeg && carrier.officeLeg === officeLeg
        && carrier.destinationId === destinationId && carrier.connectedAt === connectedAt
        && carrier.status === 'bridged' && time(bridgedAt) && time(endedAt)
        && acceptedAt <= bridgedAt && bridgedAt < endedAt && endedAt <= last && inWindow(hours, bridgedAt));
      // A changed response, permission, destination or attempt invalidates the join.
      check(isDeepStrictEqual(await read(readAcceptance, response), human));
      check(isDeepStrictEqual(await read(readAttempt, route), original));
      await release();
      const proof = Object.freeze({ ...scope, ...attempt, acceptedAt, bridgedAt,
        transferResult: 'accepted', observedAt: clock(), validUntil });
      receipts.set(proof, { ownerId: setup.ownerId, backupOwnerId: setup.backupOwnerId,
        lineRef: setup.coverage.mainRef, scheduleRef: setup.coverage.routeRef, callerType: original.callerType });
      return proof;
    } catch { return null; }
    finally { stop.abort(); }
  }
  return Object.freeze({ review });
}

function isVerifiedTransfer(value, request, source) {
  const facts = receipts.get(value);
  if (!facts) return false;
  if (arguments.length === 1) return true;
  return request?.ownerId === facts.ownerId && request.backupOwnerId === facts.backupOwnerId
    && source?.lineRef === facts.lineRef && source.scheduleRef === facts.scheduleRef
    && (request.category !== 'existing_job' || facts.callerType === 'existing');
}

module.exports = { createTransferReview, isVerifiedTransfer };
