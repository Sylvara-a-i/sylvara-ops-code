'use strict';

const { isDeepStrictEqual: same } = require('node:util');
const { canonicalJson, sha256 } = require('./analytics-outbox');
const { reviewedLineReader } = require('./contractor-line-attempt');
const { createRuntimeService } = require('./runtime-service');

const reference = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const instant = value => Number.isSafeInteger(value) && value > 0;
const settings = ['scheduleRef', 'exceptionsRef', 'staffRef', 'closedRef', 'menuRef',
  'voicemailRef', 'onCallRef', 'recordingRef', 'fallbackRef'];
const identities = ['clientRef', 'applicationRef', 'mainRef', 'numberRef', 'ownerRef', 'observerRef', 'testerRef'];
const activeTests = ['staffPickup', 'closedHours', 'noLoop', 'consent', 'callback', 'delivery', 'failure', 'backup'];

function check(ok) {
  if (!ok) throw new Error('CONTRACTOR_LINE_REVIEW_REQUIRED');
}

function exact(record, fields) {
  check(record && Object.getPrototypeOf(record) === Object.prototype
    && same(Object.keys(record).sort(), [...fields].sort()));
}

// Only these retained settings are direct endpoints. Menu and recording
// policy references are pinned separately and do not identify phone lines.
function directDestinations({ staffRef, closedRef, onCallRef, fallbackRef }) {
  return [staffRef, closedRef, onCallRef, fallbackRef];
}

/** Pin the retained private original, approved alternative and independent readers before approval. */
function originalRouteReference(input) {
  const plan = structuredClone(input);
  exact(plan, [...identities, 'advertisingRefs', 'method', 'returnAt', 'alternative', 'original']);
  const { original, advertisingRefs, alternative, mainRef, numberRef, method, returnAt } = plan;
  exact(original, [...settings, 'timeZone', 'ringSeconds']);
  check(identities.every(name => reference(plan[name])) && settings.every(name => reference(original[name]))
    && new Set([plan.ownerRef, plan.observerRef, plan.testerRef]).size === 3
    && typeof original.timeZone === 'string' && /^(?:UTC|[A-Za-z]+(?:\/[A-Za-z0-9_+-]+)+)$/.test(original.timeZone)
    && Number.isSafeInteger(original.ringSeconds) && original.ringSeconds >= 0
    && ['cloud', 'manual', 'temporary'].includes(method)
    && (method === 'temporary' ? instant(returnAt) : returnAt === null));
  try { new Intl.DateTimeFormat('en', { timeZone: original.timeZone }); }
  catch { check(false); }
  // These must all use the same endpoint identity scheme, including every
  // forwarding hop through the independently verified terminal destination.
  check(Array.isArray(advertisingRefs) && Array.isArray(alternative) && alternative.length > 0);
  const incoming = [mainRef, numberRef, ...advertisingRefs];
  const endpoints = [...incoming, ...alternative];
  check(endpoints.every(reference) && new Set(endpoints).size === endpoints.length
    && directDestinations(original).every(destination => !incoming.includes(destination)));
  return sha256('contractor-after-hours/1\0' + canonicalJson({ ...plan, original: canonicalJson(original) }));
}

function verifyTests(report, approval, plan, line, observedAt, restoring, stoppedAt) {
  const { independentLineRef, receipts, testsApprovalRef, revisionRef } = report;
  check(testsApprovalRef === approval.testsApprovalRef && revisionRef === line.revisionRef && reference(independentLineRef)
    && ![plan.mainRef, plan.numberRef, ...plan.advertisingRefs, ...plan.alternative,
      ...directDestinations(plan.original)].includes(independentLineRef));
  const expected = restoring ? ['originalHandling', 'noLoop'] : activeTests;
  exact(receipts, expected);
  const unique = new Set();
  for (const name of expected) {
    const test = receipts[name];
    exact(test, ['receiptRef', 'testedAt', 'passed']);
    check(test.passed === true && reference(test.receiptRef) && !unique.has(test.receiptRef)
      && instant(test.testedAt) && Math.max(line.appliedAt, approval.validFrom) <= test.testedAt
      && (!restoring || (instant(stoppedAt) && test.testedAt > stoppedAt))
      && test.testedAt <= observedAt);
    unique.add(test.receiptRef);
  }
}

// The host supplies authenticated, read-only sources. The gateway supplies
// the challenge, deadline and signature verifier. No reader can sign for it.
function reviewedReader(review, phase, options, clientRef, now) {
  const restoring = phase === 'restoration';
  const active = phase === 'activation';
  const { originalRoute, observerKey } = options;
  const observe = restoring ? options.readRestoration : options.readRoute;
  return reviewedLineReader(async (ref, signal, stoppedAt, attempt) => {
    attempt.assertCurrent?.();
    const { enabled, plan: retained, readPermission, readTests } = review;
    check(enabled === true && !signal.aborted);
    const plan = structuredClone(retained);
    check(originalRouteReference(plan) === originalRoute && plan.clientRef === clientRef
      && plan.observerRef === sha256(observerKey.export({ format: 'der', type: 'spki' })));
    const sources = [observe, readPermission, ...(active || restoring ? [readTests] : [])];
    check(new Set(sources).size === sources.length && sources.every(source => typeof source === 'function'
      && ![options.readAuthorization, options.readStop, options.readIntent].includes(source)));
    const request = Object.freeze({ ...ref, phase });

    async function read(source, actorRef, fields) {
      signal.throwIfAborted();
      const start = now();
      const rows = structuredClone(await source(request, signal));
      signal.throwIfAborted();
      check(Array.isArray(rows) && rows.length === 1);
      const { observedAt, ...facts } = rows[0];
      exact(facts, [...Object.keys(request), 'actorRef', 'originalRoute', ...fields]);
      check(Object.entries(request).every(([key, value]) => facts[key] === value)
        && facts.actorRef === actorRef && facts.originalRoute === originalRoute
        && instant(observedAt) && start <= observedAt && observedAt <= now());
      return { observedAt, facts };
    }

    async function permission() {
      const { facts, observedAt } = await read(readPermission, plan.ownerRef,
        ['validFrom', 'validUntil', 'testsApprovalRef', ...(restoring ? [] :
          ['confirmedApplication', 'ownerDevice', 'chargesApproved', 'capability', 'immediateRestore', 'backupApproved'])]);
      check(instant(facts.validFrom) && instant(facts.validUntil) && facts.validFrom <= observedAt
        && now() < facts.validUntil && reference(facts.testsApprovalRef));
      if (!restoring) check(facts.confirmedApplication === true && facts.ownerDevice === true
        && facts.chargesApproved === true && facts.capability === 'scheduledExternalAfterHoursOnly'
        && facts.immediateRestore === true && facts.backupApproved === true
        && (plan.returnAt === null || (now() < plan.returnAt && plan.returnAt <= facts.validUntil)));
      return facts;
    }

    const approval = await permission();
    const { observedAt, facts: line } = await read(observe, plan.observerRef,
      ['applicationRef', 'mainRef', 'advertisingRefs', 'settings', 'alternative', 'terminal',
        'returnAt', 'appliedAt', 'revisionRef', 'proof']);
    const expected = active ? { ...plan.original, closedRef: plan.numberRef } : plan.original;
    check(line.applicationRef === plan.applicationRef && line.mainRef === plan.mainRef
      && same(line.advertisingRefs, plan.advertisingRefs) && same(line.settings, expected)
      && same(line.alternative, plan.alternative) && line.terminal === true
      && line.returnAt === (active ? plan.returnAt : null)
      && reference(line.revisionRef) && instant(line.appliedAt) && line.appliedAt <= observedAt);
    const signed = line.proof[0].facts;
    check(signed.originalRoute === originalRoute && signed.observedAt === observedAt
      && signed.forwarding === (active ? 'AfterHoursOnly' : 'inactive')
      && (restoring || signed.numberRef === plan.numberRef));
    if (active || restoring) {
      if (active) check(line.appliedAt >= approval.validFrom);
      const tests = await read(readTests, plan.testerRef, ['independentLineRef', 'receipts', 'testsApprovalRef', 'revisionRef']);
      verifyTests(tests.facts, approval, plan, line, observedAt, restoring, stoppedAt);
    }
    check(same(approval, await permission()));
    // A fresh challenge may corroborate the first observation. A different
    // application of the route cannot inherit its start time or approval.
    const pin = { revisionRef: line.revisionRef, appliedAt: line.appliedAt, testsApprovalRef: approval.testsApprovalRef,
      validFrom: approval.validFrom, validUntil: approval.validUntil };
    attempt.pin ??= pin;
    check(same(attempt.pin, pin));
    attempt.assertCurrent ??= () => {
      check(review.enabled === true && review.readPermission === readPermission && review.readTests === readTests
        && originalRouteReference(review.plan) === originalRoute);
      const at = now();
      check(instant(at) && approval.validFrom <= at && at < approval.validUntil
        && (restoring || plan.returnAt === null || at < plan.returnAt));
    };
    attempt.assertCurrent();
    return line.proof;
  });
}

/** Private Development composition. Keep Stop independent of forward-change permission and carrier availability. */
function createReviewedLineService(runtime, review = {}) {
  const { now = Date.now, telnyxTerminal } = runtime;
  const phase = ['staging', 'approval', 'activation', 'cutoffHandling'].find(name => Object.hasOwn(telnyxTerminal, name));
  const restoring = !phase || phase === 'cutoffHandling';
  // Spreading a getter or hidden field could silently weaken the gateway's
  // exact role checks. Take a plain, immutable snapshot before composing.
  function snapshot(record) {
    check(Object.getPrototypeOf(record) === Object.prototype && Reflect.ownKeys(record).every(name => {
      const property = Object.getOwnPropertyDescriptor(record, name);
      return typeof name === 'string' && property.enumerable && Object.hasOwn(property, 'value');
    }));
    return Object.freeze({ ...record });
  }
  const terminal = snapshot(telnyxTerminal);
  const options = phase ? snapshot(terminal[phase]) : terminal;
  const reader = reviewedReader(review, restoring ? 'restoration' : phase, options, sha256(terminal.binding.clientId), now);
  const guarded = { ...options, [restoring ? 'readRestoration' : 'readRoute']: reader };
  const service = createRuntimeService({ ...runtime, now,
    telnyxTerminal: phase ? { ...terminal, [phase]: guarded } : guarded });
  if (!restoring) return service;

  const method = phase ? 'observeCutoffHandling' : 'observeRestoration';
  return Object.freeze({ ...service, async [method](...args) {
    try {
      const result = await service[method](...args);
      check(result.status === 'OriginalHandlingObserved');
      return Object.freeze({ ...result, numberReleaseAllowed: false });
    } catch {
      return Object.freeze({ status: 'Restoration pending', alertOperator: true,
        keepAlternative: true, numberReleaseAllowed: false });
    }
  } });
}

module.exports = { createReviewedLineService, originalRouteReference };
