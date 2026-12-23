'use strict';

const { createHash } = require('node:crypto');
const { isDeepStrictEqual: same } = require('node:util');
const { progressTime } = require('../../revenue-desk-call-runtime/direct-voice/twilio');
const { validReviewOwner, evidenceKey, timestamp } = require('../../crm-billing-orchestrator/tools/billing-review-scope');
const { disabled, reference, Hold, requireEvidence, exact, records, decimal, format } = require('./carrier-evidence');

const voiceFields = ['scope', 'activationReference', 'subscriptionKey', 'revision', 'complete', 'sessions'];
const evidenceFields = ['scope', 'activationReference', 'subscriptionKey', 'revision', 'complete',
  'period', 'accountSid', 'observedAtMs', 'bindings', 'calls'];
const callFields = ['sid', 'account_sid', 'parent_call_sid', 'status', 'direction', 'start_time',
  'end_time', 'duration', 'price', 'price_unit'];
const bindingFields = ['callKey', 'sessionKey', 'version', 'parentSid', 'sipSid', 'transferSid',
  'parentSeconds', 'sipSeconds'];
const sessionFields = ['callKey', 'sessionKey', 'version', 'scope', 'engagementType', 'activationReference',
  'subscriptionKey', 'carrierConnectedAtMs', 'carrierEndedAtMs', 'noticeCompletedAtMs', 'consentAtMs',
  'connectedAtMs', 'closedAtMs', 'handoffAtMs', 'finalUsageVerified', 'supplierSeconds'];
const account = value => typeof value === 'string' && /^AC[a-fA-F0-9]{32}$/.test(value);
const call = value => typeof value === 'string' && /^CA[a-fA-F0-9]{32}$/.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;
const second = value => Math.floor(value / 1000) * 1000;
const opaque = (kind, sid) => createHash('sha256').update('twilio-' + kind + '-v1:' + sid.toLowerCase()).digest('hex');

function remember(index, key, row) {
  requireEvidence(!index.has(key) || same(index.get(key), row), 'conflict');
  index.set(key, row);
}

function indexCalls(pin, evidence, costsOnly) {
  const calls = new Map();
  for (const item of records(evidence.calls, 30000, 0)) {
    requireEvidence(exact(item, callFields) && account(item.account_sid)
      && item.account_sid.toLowerCase() === pin.accountSid.toLowerCase() && call(item.sid)
      && (item.parent_call_sid === null || call(item.parent_call_sid))
      && ((item.status === 'completed' && typeof item.duration === 'string' && /^[1-9]\d{0,4}$/.test(item.duration))
        || (costsOnly && ['busy', 'failed', 'no-answer', 'canceled'].includes(item.status)
          && item.duration === null && item.end_time === null)), 'call');
    const sid = item.sid.toLowerCase();
    remember(calls, sid, { ...item, sid, account_sid: item.account_sid.toLowerCase(),
      parent_call_sid: item.parent_call_sid?.toLowerCase() ?? null });
  }
  return calls;
}

function timestamps(item) {
  try {
    return [progressTime(item.start_time), item.end_time === null ? null : progressTime(item.end_time)];
  } catch {
    throw new Hold('timing');
  }
}

// Twilio's UTC timestamps have second precision. Use them for corroboration
// only. Dial setup and whole carrier seconds never extend the AI interval.
function takeLeg(calls, sid, parent, observedAtMs, allowUnanswered = false) {
  const key = sid.toLowerCase();
  const item = calls.get(key);
  requireEvidence(item && item.direction === (parent ? 'outbound-dial' : 'inbound')
    && item.parent_call_sid === (parent?.toLowerCase() ?? null), 'leg');
  const [start, end] = timestamps(item);
  if (item.status === 'completed') {
    requireEvidence(end !== null && start <= end && end <= observedAtMs
      && (Number(item.duration) - 1) * 1000 <= end - start, 'timing');
  } else {
    // Only a separately bound office attempt can lack a connected duration.
    requireEvidence(allowUnanswered && start <= observedAtMs, 'call');
  }
  calls.delete(key);
  return { item, start, end };
}

function covers(leg, seconds, first, last) {
  return leg.start <= second(first) && leg.end >= second(last)
    && leg.item.duration === String(seconds) && seconds >= Math.floor((last - first) / 1000);
}

function connectivity(legs, currency) {
  let sum = 0n, pending = 0;
  for (const { price, price_unit } of legs) {
    requireEvidence(price_unit === currency || (price === null && price_unit === null), 'currency');
    if (price === null) {
      pending++;
      continue;
    }
    // Call debits are signed decimal strings. A credit or a new price
    // convention needs reconciliation before treating it as an expense.
    requireEvidence(typeof price === 'string' && /^(?:-(?:0|[1-9]\d{0,23})(?:\.\d{1,12})?|0(?:\.0{1,12})?)$/.test(price),
      'price');
    sum += decimal(price.replace(/^-/, ''));
  }
  return Object.freeze({ legs: legs.length, currency, pending, estimate: pending || !legs.length ? null : format(sum) });
}

// The binding comes from the independent admission and settlement records.
// A shared account, telephone number or similar start time cannot select it.
function bindSession(session, binding, calls, legs, observedAtMs, costsOnly) {
  requireEvidence(binding && session.sessionKey === binding.sessionKey && session.version === binding.version,
    'binding');
  const { parentSid, sipSid, transferSid, parentSeconds, sipSeconds } = binding;
  const { carrierConnectedAtMs, carrierEndedAtMs, consentAtMs, connectedAtMs, closedAtMs, handoffAtMs } = session;
  const otherAttempt = transferSid !== null && handoffAtMs === null;
  requireEvidence((transferSid === null) === (handoffAtMs === null) || (costsOnly && otherAttempt), 'binding');
  const parent = takeLeg(calls, parentSid, null, observedAtMs);
  const end = Math.min(closedAtMs, handoffAtMs ?? closedAtMs);
  const sip = takeLeg(calls, sipSid, parentSid, observedAtMs);
  requireEvidence(covers(parent, parentSeconds, carrierConnectedAtMs, carrierEndedAtMs)
    && covers(sip, sipSeconds, connectedAtMs, end)
    && parent.end === second(carrierEndedAtMs) && sip.start >= second(consentAtMs)
    && sip.end <= parent.end, 'timing');
  legs.inbound.push(parent.item);
  legs.sip.push(sip.item);
  if (otherAttempt) {
    // Voicemail or screening can incur a connectivity cost. Neither proves
    // human acceptance. Never manufacture a handoff time or ledger session.
    const attempt = takeLeg(calls, transferSid, parentSid, observedAtMs, true);
    requireEvidence(attempt.start >= second(connectedAtMs) && attempt.start <= second(closedAtMs)
      && (attempt.end === null || attempt.end <= parent.end), 'timing');
    legs.otherOfficeAttempts.push(attempt.item);
    return;
  }
  // Preserve the original identity for sessions without a transfer.
  const legEvidence = [sipSid, sipSeconds, transferSid, parentSeconds];
  if (transferSid) {
    const transfer = takeLeg(calls, transferSid, parentSid, observedAtMs);
    // Human acceptance must follow connection. A start in the same carrier
    // second is possible only if acceptance is later than its first instant.
    requireEvidence(transfer.start >= second(connectedAtMs) && transfer.start < handoffAtMs
      && transfer.end >= second(handoffAtMs) && transfer.end <= parent.end
      && Number(transfer.item.duration) >= Math.floor((transfer.end - handoffAtMs) / 1000), 'timing');
    legEvidence.push(transfer.item.duration);
    legs.officeHandoffs.push(transfer.item);
  }
  if (costsOnly) return;
  // Prices can arrive late. Freeze leg identity and the confirmed durations
  // for this revision without making a price change a customer correction.
  const carrierLegsKey = opaque('legs', legEvidence.join(':'));
  return Object.freeze({ ...session, scope: Object.freeze({ ...session.scope }),
    carrierParentKey: opaque('parent', parentSid), carrierLegsKey });
}

function checkedSessions(pin, voice, observedAtMs) {
  const sessions = new Map();
  for (const row of records(voice.sessions, 10000, 0)) {
    requireEvidence(exact(row, sessionFields) && evidenceKey(row.callKey) && evidenceKey(row.sessionKey)
      && positive(row.version) && validReviewOwner(row.scope) && same(row.scope, pin.scope)
      && row.activationReference === pin.activationReference && row.subscriptionKey === pin.subscriptionKey
      && row.engagementType === 'paid_service' && row.finalUsageVerified === true && positive(row.supplierSeconds)
      && [row.carrierConnectedAtMs, row.noticeCompletedAtMs, row.consentAtMs, row.connectedAtMs,
        row.closedAtMs, row.carrierEndedAtMs].every(timestamp)
      && row.carrierConnectedAtMs < row.noticeCompletedAtMs && row.noticeCompletedAtMs <= row.consentAtMs
      && row.consentAtMs <= row.connectedAtMs && row.connectedAtMs < row.closedAtMs
      && row.closedAtMs <= row.carrierEndedAtMs && row.carrierEndedAtMs <= observedAtMs
      && pin.period.startMs <= row.connectedAtMs && row.connectedAtMs < pin.period.endMs
      && (row.handoffAtMs === null || (timestamp(row.handoffAtMs) && row.connectedAtMs < row.handoffAtMs
        && row.handoffAtMs <= row.carrierEndedAtMs))
      && Math.min(row.closedAtMs, row.handoffAtMs ?? row.closedAtMs) <= pin.period.endMs, 'session');
    remember(sessions, row.callKey, row);
  }
  return sessions;
}

function compareCalls(pin, voice, evidence, now, costsOnly) {
  try {
    requireEvidence(exact(pin, ['scope', 'activationReference', 'subscriptionKey', 'accountSid',
      'currency', 'maxAgeMs', 'period']) && validReviewOwner(pin.scope) && account(pin.accountSid)
      && evidenceKey(pin.activationReference) && evidenceKey(pin.subscriptionKey)
      && typeof pin.currency === 'string' && /^[A-Z]{3}$/.test(pin.currency) && positive(pin.maxAgeMs)
      && exact(pin.period, ['startMs', 'endMs']) && timestamp(pin.period.startMs) && timestamp(pin.period.endMs)
      && pin.period.startMs < pin.period.endMs, 'scope');
    requireEvidence(exact(voice, voiceFields) && exact(evidence, evidenceFields)
      && [voice, evidence].every(source => source.complete === true && validReviewOwner(source.scope)
        && same(source.scope, pin.scope) && source.subscriptionKey === pin.subscriptionKey
        && source.activationReference === pin.activationReference)
      && reference(voice.revision) && voice.revision === evidence.revision && same(evidence.period, pin.period)
      && account(evidence.accountSid) && evidence.accountSid.toLowerCase() === pin.accountSid.toLowerCase(), 'coverage');
    const at = now(), { observedAtMs } = evidence;
    requireEvidence(timestamp(at) && timestamp(observedAtMs) && observedAtMs <= at
      && at - observedAtMs <= pin.maxAgeMs, 'stale');

    const sessions = checkedSessions(pin, voice, observedAtMs);
    const calls = indexCalls(pin, evidence, costsOnly);
    const bindings = new Map();
    for (const row of records(evidence.bindings, 10000, 0)) {
      requireEvidence(exact(row, bindingFields) && evidenceKey(row.callKey) && evidenceKey(row.sessionKey)
        && positive(row.version) && call(row.parentSid) && call(row.sipSid)
        && (row.transferSid === null || call(row.transferSid)) && positive(row.parentSeconds)
        && positive(row.sipSeconds), 'binding');
      remember(bindings, row.callKey, row);
    }
    const legs = { inbound: [], sip: [], officeHandoffs: [], otherOfficeAttempts: [] };
    const linked = [], used = new Set();
    for (const [key, session] of sessions) {
      requireEvidence(!used.has(session.sessionKey), 'conflict');
      used.add(session.sessionKey);
      const bound = bindSession(session, bindings.get(key), calls, legs, observedAtMs, costsOnly);
      if (!costsOnly) linked.push(bound);
      bindings.delete(key);
    }
    requireEvidence(!calls.size && !bindings.size, 'unmatched');
    const total = connectivity(Object.values(legs).flat(), pin.currency);
    if (costsOnly) {
      const byLeg = Object.fromEntries(Object.entries(legs).map(([name, items]) =>
        [name, connectivity(items, pin.currency)]));
      return Object.freeze({ ...disabled, evidenceStatus: 'cost_review', connectivity: total, byLeg: Object.freeze(byLeg) });
    }
    return Object.freeze({ ...disabled, evidenceStatus: 'projected', connectivity: total,
      voice: Object.freeze({ ...voice, scope: Object.freeze({ ...voice.scope }),
        carrierRead: Object.freeze({ ...pin.period, observedAtMs }),
        carrierAccountKey: opaque('account', pin.accountSid), sessions: Object.freeze(linked) }) });
  } catch (error) {
    return Object.freeze({ ...disabled, evidenceStatus: 'held', reason: error instanceof Hold ? error.message : 'unavailable' });
  }
}

/** Project one complete, independently scoped set of paid calls in memory.
 * Only the voice member goes into the noncharging monthly ledger. The
 * separate estimate omits non-connectivity fees and cannot prove settlement.
 */
function projectTwilioVoice(pin, voice, evidence, now = Date.now) {
  return compareCalls(pin, voice, evidence, now, false);
}

// Review complete supplier records even when an office attempt did not
// produce a confirmed handoff. This path returns no usage or call identity.
function reviewTwilioConnectivity(pin, voice, evidence, now = Date.now) {
  return compareCalls(pin, voice, evidence, now, true);
}

module.exports = { projectTwilioVoice, reviewTwilioConnectivity };
