'use strict';

const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const tick = value => Number.isSafeInteger(value) && value >= 0;
const matches = (a, b) => digest(a) && a === b;

/**
 * Compare minimized receipts from one controlled operation. The private collector
 * authenticates the sources and pins the expected digests independently of the run.
 * All ticks are observations on ONE coordinator clock, including the time each
 * independent read was requested. They cannot establish database execution order.
 * This offline check never decides release authority or invokes a provider.
 */
function assessExclusiveEffect(expected, evidence) {
  const held = reason => Object.freeze({ consistent: false, reason });
  if (!digest(expected?.scope) || !digest(expected.operation) || !digest(expected.baseline)
      || !digest(expected.effect) || !digest(expected.reader)
      || !['unique_insert', 'conditional_item'].includes(expected.primitive)
      || !matches(evidence?.scope, expected.scope) || evidence.primitive !== expected.primitive
      || !digest(evidence.clock) || !Array.isArray(evidence.attempts)
      || evidence.attempts.length !== 2) return held('unbound_operation');

  const [left, right] = evidence.attempts;
  for (const attempt of [left, right]) {
    if (attempt?.scope !== expected.scope || attempt.operation !== expected.operation
        || attempt.clock !== evidence.clock || attempt.effect !== expected.effect
        || !digest(attempt.owner) || !digest(attempt.worker) || attempt.worker === expected.reader
        || !tick(attempt.dispatched) || !tick(attempt.firstResponse)
        || attempt.firstResponse <= attempt.dispatched || attempt.dispatchCount !== 1) {
      return held('invalid_contender');
    }
  }
  if (left.owner === right.owner || left.worker === right.worker
      || Math.max(left.dispatched, right.dispatched) >= Math.min(left.firstResponse, right.firstResponse)) {
    return held('independent_overlap_missing');
  }

  // The collector must classify a duplicate against the exact constrained
  // column, or extract the per-item conditional result. HTTP status alone
  // cannot distinguish a provider refusal from an ambiguous response.
  const positive = expected.primitive === 'unique_insert' ? 'inserted' : 'Success';
  const negatives = expected.primitive === 'unique_insert'
    ? ['duplicate_operation_key'] : ['ConditionMismatch', 'CriteriaMismatch'];
  const winner = evidence.attempts.find(item => item.outcome === positive);
  const loser = evidence.attempts.find(item => negatives.includes(item.outcome));
  if (!winner || !loser || !digest(winner.row) || loser.effectsDispatched !== 0
      || winner.effectsDispatched !== 1 || winner.effectAcknowledgment !== 'lost'
      || loser.effectDispatchedAt !== undefined || loser.effectAcknowledgment !== undefined) {
    return held('ambiguous_ownership_or_dispatch');
  }

  const bound = item => item?.scope === expected.scope && item.operation === expected.operation
    && item.clock === evidence.clock && item.owner === winner.owner && item.row === winner.row;
  const ownership = evidence.ownership;
  if (!bound(ownership) || ownership.reader !== expected.reader || ownership.claimCount !== 1
      || ownership.effect !== expected.effect
      || !tick(ownership.started) || ownership.started <= winner.firstResponse
      || !tick(ownership.finished) || ownership.finished <= ownership.started
      || !tick(winner.effectDispatchedAt) || winner.effectDispatchedAt <= ownership.finished
      || !tick(winner.ackLostAt) || winner.ackLostAt <= winner.effectDispatchedAt) {
    return held('pre_dispatch_readback_missing');
  }

  // Recovery must reopen the same operation from durable state. A second
  // successful send with the same body would still be a duplicate.
  const recovery = evidence.recovery;
  if (!bound(recovery) || recovery.effect !== expected.effect
      || !digest(recovery.worker) || [left.worker, right.worker, expected.reader].includes(recovery.worker)
      || !tick(recovery.started) || recovery.started <= Math.max(winner.ackLostAt, loser.firstResponse)
      || !tick(recovery.finished) || recovery.finished <= recovery.started
      || recovery.effectsDispatched !== 0 || recovery.reconciled !== true) {
    return held('recovery_unproven');
  }

  const read = evidence.readback;
  if (!bound(read) || read.durableStatus !== 'reconciled'
      || !tick(read.started) || read.started <= recovery.finished
      || read.reader !== expected.reader || read.complete !== true
      || read.claimCount !== 1 || !tick(read.finished) || read.finished <= read.started
      || read.effectCount !== 1 || read.effect !== expected.effect) {
    return held('independent_readback_missing');
  }
  const restoration = evidence.restoration;
  if (!bound(restoration) || restoration.baseline !== expected.baseline || restoration.reader !== expected.reader
      || !tick(restoration.started) || restoration.started <= read.finished
      || !tick(restoration.finished) || restoration.finished <= restoration.started
      || restoration.inert !== true || restoration.claimPreserved !== true) {
    return held('restoration_unverified');
  }
  return Object.freeze({ consistent: true, claimsStorageEngineOverlap: false });
}

module.exports = { assessExclusiveEffect };
