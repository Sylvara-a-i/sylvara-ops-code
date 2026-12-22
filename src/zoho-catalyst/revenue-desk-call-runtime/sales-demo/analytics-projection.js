'use strict';

const { isDeepStrictEqual } = require('node:util');
const { check } = require('./ledger');
const { evidenceDigest, selectProfile } = require('./evidence');
const { projectTelnyxUsage } = require('./telnyx-usage');
const { launchOperationKey } = require('../launch-catch-handoff');
const { keyedDigest } = require('../functions/revenue_desk_call_gateway/lib/security');
const { unixMillis, identifier } = require('../functions/revenue_desk_call_gateway/lib/validation');

// This is a current-visit QA snapshot. It has no client, deployment, call or
// report keys and must never enter the customer Analytics outbox. Null denotes
// unavailable evidence. A repeated read replaces the prior snapshot.
const base = Object.freeze({ scope: 'offline_synthetic_v04', visitCount: 1, billable: false,
  customerSyncAllowed: false, followUpStatus: 'unverified' });
const held = Object.freeze({ ...base, callStatus: 'held', connectedCalls: null, serviceRequests: null,
  callbackRequests: null, urgentRequests: null, wrongFitCalls: null, existingCustomerCalls: null,
  notificationStatus: 'held', inboxVerified: null, officeAcknowledged: null,
  aiDurationMs: null, hangupToInboxMs: null });

function callFacts(ledger, plan, row, keySecret, now) {
  if (!row) return { callStatus: 'waiting', connectedCalls: 0 };
  const key = row.callKey;
  const { route } = plan;
  const voice = ledger.voice.find(key);
  if (!row.admissionKey) {
    check(voice?.snapshot === JSON.stringify(plan) && !ledger.voice.step(key, 'blocked'));
    return { callStatus: 'pre_admission', connectedCalls: 0 };
  }
  const { mapping } = ledger.admissions(plan).find(key);
  check(mapping.admissionKey === row.admissionKey && mapping.operationKey === row.operationKey
    && mapping.operationKey === launchOperationKey(keySecret, route.binding, route.journeyId)
    && mapping.journeyId === route.journeyId && mapping.authorizationId === route.authorizationId);
  // The older bridge only retains a verified joined report. It has no
  // independently measured AI duration or explicit requested-action field.
  if (!voice) {
    check(mapping.provider === undefined && mapping.routeId === route.routeId);
    return row.report ? { callStatus: 'completed', connectedCalls: 1 }
      : { callStatus: 'admitted', connectedCalls: null };
  }

  const seal = (...parts) => keyedDigest(keySecret, 'telnyx-demo-v1', parts);
  function step(stage) {
    const record = ledger.voice.step(key, stage);
    if (!record) return null;
    check(record.seal === seal(key, stage, record.observation));
    return JSON.parse(record.observation);
  }
  check(mapping.provider === 'telnyx' && voice.snapshot === JSON.stringify(plan) && !step('blocked'));
  const started = step('started');
  const created = step('call.conversation.created');
  const ended = step('call.conversation.ended');
  const hangup = step('call.hangup');
  if (!started || !created) {
    check(!row.report && !ended && !hangup);
    return { callStatus: 'admitted', connectedCalls: null };
  }
  check(started.admissionKey === mapping.admissionKey && started.conversation === created.conversation
    && unixMillis(created.at, 'connected') <= now && (!hangup || hangup.normal === true)
    && (!ended || ended.conversation === created.conversation));
  if (!row.report) return { callStatus: ended || hangup ? 'settling' : 'connected', connectedCalls: 1 };

  const usage = step('usage');
  check(unixMillis(ended.at, 'conversation end') <= now && unixMillis(hangup.at, 'disconnect') <= now);
  const expected = projectTelnyxUsage({ callKey: key, visitKey: route.visitKey, conversationRef: created.conversation,
    configurationVersion: route.binding.configurationVersion, aiDurationMs: usage.aiDurationMs,
    connectedWindowMs: Math.min(ended.at, hangup.at) - created.at });
  check(isDeepStrictEqual(usage, expected));
  // Bind the measured duration to the very same two events that sealed the
  // request. A second valid usage observation cannot replace this call's.
  const common = seal('terminal', started.admissionKey, created.conversation, created.id, ended.id,
    hangup.id, created.at, ended.at, hangup.at, usage.aiDurationMs);
  const event = (kind, facts) => evidenceDigest(keySecret, { kind, common, facts });
  check(row.evidenceKey === keyedDigest(keySecret, 'demo-phone/1', [mapping.admissionKey,
    event('call_ended', null), event('call_analyzed', row.report)]));
  return { callStatus: 'completed', connectedCalls: 1, aiDurationMs: usage.aiDurationMs, endedAt: hangup.at };
}

function requestFacts(request, notified) {
  if (!request) return { serviceRequests: 0, callbackRequests: 0, urgentRequests: 0,
    wrongFitCalls: 0, existingCustomerCalls: 0 };
  const r = request;
  check(r.callbackConfirmed === true && ['urgent', 'routine'].includes(r.urgency)
    && ['in_area', 'unsupported_service', 'out_of_area'].includes(r.fit)
    && [undefined, 'callback', 'information', 'none'].includes(r.requestedAction)
    && [undefined, 'new', 'existing'].includes(r.customerType)
    && (!notified || r.action === 'internal_review'));
  return { serviceRequests: 1, urgentRequests: Number(r.urgency === 'urgent'), wrongFitCalls: Number(r.fit !== 'in_area'),
    existingCustomerCalls: r.customerType === undefined ? null : Number(r.customerType === 'existing'),
    callbackRequests: r.requestedAction === undefined ? null : Number(r.requestedAction === 'callback') };
}

function deliveryFacts(row, endedAt, now) {
  if (!row?.status) {
    check(!row?.inboxRef && !row?.officeRef);
    return { notificationStatus: 'not_attempted', inboxVerified: false, officeAcknowledged: false, hangupToInboxMs: null };
  }
  const { status, inboxRef, receivedAt, officeRef, acknowledgedAt, claimed } = row;
  check(row.report && ['pending', 'uncertain', 'failed', 'accepted'].includes(status)
    && unixMillis(claimed, 'claim') <= now && (!endedAt || claimed >= endedAt)
    && (status === 'accepted') === Boolean(row.providerRef) && (status === 'failed') === Boolean(row.rejectionRef)
    && Boolean(inboxRef) === (receivedAt !== null) && Boolean(officeRef) === (acknowledgedAt !== null));
  if (inboxRef) check(status !== 'failed' && identifier(inboxRef, 'receipt')
    && unixMillis(receivedAt, 'receipt time') >= claimed && receivedAt <= now);
  if (officeRef) check(inboxRef && identifier(officeRef, 'acknowledgment') && officeRef !== inboxRef
    && officeRef !== row.providerRef && unixMillis(acknowledgedAt, 'office time') >= receivedAt && acknowledgedAt <= now);
  // Dedicated inbox evidence can survive a lost provider response. Neither
  // inbox arrival nor a human acknowledgment establishes actual follow-up.
  return { notificationStatus: status, inboxVerified: Boolean(inboxRef), officeAcknowledged: Boolean(officeRef),
    hangupToInboxMs: inboxRef && endedAt !== undefined ? receivedAt - endedAt : null };
}

/** The host first authenticates the operations role and resolves its own active visit. */
function projectDemoAnalytics({ ledger, plan, keySecret, now }) {
  check(plan?.route?.purpose === 'synthetic_demo_qa' && plan.route.binding.profile === 'sales_demo_v04'
    && plan.route.binding.environment === 'development'
    && isDeepStrictEqual(selectProfile(plan, keySecret, plan), plan));
  ledger.active(plan);
  let snapshot;
  try {
    const row = ledger.current(plan);
    check(!row?.conflict);
    const at = unixMillis(now(), 'projection time');
    const { callStatus, connectedCalls, aiDurationMs = null, endedAt } = callFacts(ledger, plan, row, keySecret, at);
    check(!row?.report || row.events === 2);
    snapshot = Object.freeze({ ...base, callStatus, connectedCalls, aiDurationMs,
      ...requestFacts(row?.report ? JSON.parse(row.report) : null, row?.status),
      ...deliveryFacts(row, endedAt, at) });
    check(isDeepStrictEqual(row, ledger.current(plan)));
  } catch {
    // Parsing failure or a concurrent transition must not reveal private input
    // or make an unavailable observation look like a verified zero.
    snapshot = held;
  }
  ledger.active(plan);
  return snapshot;
}

// Only the private reader calls this after verifying one complete request.
// The QA alias is never a contractor inbox or evidence of human follow-up.
function projectDirectDemo({ request, delivery, hangupAt }, usage, now) {
  const { connectedAtMs, closedAtMs, durationMs, supplierSeconds, carrierSeconds, sipSeconds } = usage;
  const { status, aliasOnly, sylvaraObservedAt, receivedAt } = delivery;
  check(request && ['accepted', 'pending', 'uncertain', 'failed', 'not_sent', 'held'].includes(status)
    && [connectedAtMs, closedAtMs, durationMs, supplierSeconds, carrierSeconds, sipSeconds, hangupAt, now]
      .every(value => Number.isSafeInteger(value) && value > 0)
    && closedAtMs - connectedAtMs === durationMs && closedAtMs <= hangupAt && hangupAt <= now);
  const receipt = aliasOnly ? sylvaraObservedAt : receivedAt;
  check((aliasOnly ? receivedAt : sylvaraObservedAt) === undefined
    && (receipt === undefined || (['accepted', 'pending', 'uncertain'].includes(status)
      && Number.isSafeInteger(receipt) && receipt >= hangupAt && receipt <= now)));
  const observed = receipt !== undefined;
  const elapsed = observed ? receipt - hangupAt : null;
  return Object.freeze({ ...base, callStatus: 'completed', connectedCalls: 1, aiDurationMs: durationMs,
    supplierSeconds, carrierSeconds, sipSeconds, ...requestFacts(request, !['not_sent', 'held'].includes(status)),
    notificationStatus: status, officeAcknowledged: false,
    inboxVerified: !aliasOnly && observed, hangupToInboxMs: aliasOnly ? null : elapsed,
    demoMailboxVerified: Boolean(aliasOnly && observed), hangupToDemoMailboxMs: aliasOnly ? elapsed : null });
}

module.exports = { projectDemoAnalytics, projectDirectDemo };
