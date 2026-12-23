'use strict';

const { createHash, randomBytes } = require('node:crypto');
const { isDeepStrictEqual: same } = require('node:util');
const { bounded } = require('../../revenue-desk-call-runtime/launch-catch-handoff');
const { exact, reference } = require('./carrier-evidence');
const { currentShiftExpiry } = require('./managed-office-review');

const response = status => Object.freeze({ status });
const time = value => Number.isSafeInteger(value) && value >= 0;
const id = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/.test(value);
const assigned = (record, actor) => [record.ownerId, record.backupOwnerId].includes(actor);
const digest = fields => createHash('sha256').update(JSON.stringify(fields)).digest('hex');

function check(value) {
  if (!value) throw new Error('Private office action unavailable.');
}

function choices(request, actorId) {
  if (!request || !assigned(request, actorId) || request.state === 'booked'
      || (request.claimedBy && request.claimedBy !== actorId)) return [];
  const ordinary = request.bookingStatus === 'unconfirmed' && request.saveStatus === 'none'
    && request.transferResult === 'none' && request.contactStatus === 'confirmed'
    && ['service_request', 'existing_job'].includes(request.category);
  if (request.state === 'closed') return ordinary ? ['reopen'] : [];
  if (!request.claimedBy) return ['claim'];
  // A human can own an exception without being able to clear it as an
  // ordinary callback. Its original source must settle the conflicting facts.
  if (!ordinary) return [];
  return request.state === 'unknown' ? ['reopen', 'close'] : ['close', 'unknown'];
}

/**
 * Bound to a single record selected by the authenticated host. The browser
 * supplies an action, an opaque revision and the host's anti-forgery token.
 * Never accept an actor, company, result, destination or call details from it.
 */
function bindOfficeActions({ scope, inspect, validate, intake, ownsView, now, timeoutMs },
  { periodId, kind, id: selected, authorize, append, readRestoration }) {
  const restoring = kind === 'flagged_call';
  check(scope.environment === 'development' && ['free_test', 'launch_v1'].includes(scope.profile)
    && id(scope.companyId) && id(scope.locationId) && id(periodId) && id(selected) && (restoring || kind === 'request')
    && (restoring ? typeof readRestoration === 'function' : readRestoration === undefined));
  const target = Object.freeze({ scope, periodId, kind, id: selected });

  async function handle(input, displayed, shift) {
    let attempted = false;
    const controller = new AbortController();
    try {
      let last = now(), deadline = last + timeoutMs;
      if (displayed !== undefined) {
        // Never put fresh controls beside facts from an older or foreign view.
        check(ownsView(displayed) && displayed.asOf <= last);
        deadline = Math.min(deadline, displayed.validUntil);
      }
      function clock() {
        const at = now();
        check(time(last) && time(at) && time(deadline) && last <= at && at < deadline);
        return last = at;
      }
      async function run(operation) {
        const result = await bounded(() => {
          clock();
          return operation(controller.signal);
        }, deadline - clock());
        clock();
        return result;
      }
      async function read(reader, fields, access) {
        const start = clock();
        const row = await run(signal => reader(target, signal));
        check(exact(row, ['target', 'access', 'observedAt', 'validUntil', ...fields])
          && same(row.target, target) && row.access === access && time(row.observedAt)
          && start <= row.observedAt && row.observedAt <= clock() && time(row.validUntil));
        deadline = Math.min(deadline, row.validUntil);
        clock();
        return row;
      }
      async function permission(prior) {
        const row = await read(authorize, ['actorId', 'formToken'], 'office_update');
        check(id(row.actorId) && reference(row.formToken)
          && (!prior || (row.actorId === prior.actorId && row.formToken === prior.formToken)));
        return Object.freeze({ actorId: row.actorId, formToken: row.formToken });
      }
      async function inspectPeriod() {
        const start = clock();
        const state = await run(signal => inspect(signal, deadline));
        check(state.view.periodId === periodId && state.view.observedAt >= start && state.view.asOf <= clock());
        deadline = Math.min(deadline, state.view.validUntil);
        clock();
        return state;
      }

      if (input !== null) {
        check(exact(input, ['formToken', 'version', 'action']) && reference(input.formToken)
          && reference(input.version) && typeof input.action === 'string');
        input = Object.freeze({ ...input });
      }
      const session = await permission();
      const { actorId, formToken } = session;
      check(!input || input.formToken === formToken);
      const before = await inspectPeriod();
      const { view } = before;
      if (displayed !== undefined) check(displayed.version === view.version);
      const record = restoring ? view.flagged.find(c => c.callId === selected)
        : view.requests.find(r => r.requestId === selected);
      if (!record) return response(input ? 'stale' : 'denied');
      if (!restoring) {
        check(assigned(record, actorId));
        // Two owners may have opened the same claim before one won. A
        // disposition, however, belongs only to the current claimant.
        if (record.claimedBy && input?.action !== 'claim') check(record.claimedBy === actorId);
      }

      async function restoration() {
        const row = await read(readRestoration, ['reviewId', 'evidenceId', 'category', 'details'], 'approved');
        check(row.evidenceId === record.evidenceId && id(row.reviewId) && row.details);
        intake(row.category, row.details, scope.profile);
        const details = Object.freeze({ ...row.details });
        check(assigned(details, actorId));
        return { reviewId: row.reviewId, category: row.category, details };
      }
      const correction = restoring ? await restoration() : null;
      const actions = restoring ? ['restore'] : choices(record, actorId);
      // The revision detects a stale screen. The grant is always read afresh.
      const version = digest(['office-action/1', target, actorId, view.version, correction]);
      if (input && input.version !== version) return response('stale');
      check(actions.length && (!input || actions.includes(input.action)));
      const event = { scope, periodId, previous: record.evidenceId, actorId, source: 'office',
        evidenceId: randomBytes(32).toString('hex') };
      const change = at => Object.freeze({ ...event, at, ...(restoring
        ? { action: 'reclassify', callId: selected, reviewId: correction.reviewId,
          category: correction.category, details: correction.details }
        : { action: input.action, requestId: selected }) });
      if (restoring) validate(before.source, before.changes, change(clock()));
      if (!input) {
        // A notice is a private prompt, never an extra permission or proof
        // of receipt. Resolve the actor from the same grant as the claim.
        let notice;
        if (shift !== undefined) {
          check(displayed && !restoring && scope.profile === 'launch_v1');
          const until = await run(() => currentShiftExpiry(shift, displayed));
          deadline = Math.min(deadline, until);
          const item = shift.attention.find(row => row.requestId === selected);
          if (actions.includes('claim') && actorId === record.backupOwnerId && item?.reviewer === actorId) {
            if (item.flags.includes('overdue')) notice = 'overdue';
            else if (item.flags.includes('unclaimed')) notice = 'unclaimed';
            else if (item.flags.includes('unassigned')) notice = 'unassigned';
          }
        }
        await permission(session);
        return Object.freeze({ status: 'ready', actions: Object.freeze(actions), formToken, version,
          ...(notice ? { notice } : {}) });
      }

      if (restoring) check(same(correction, await restoration()));
      await permission(session);
      const next = change(clock());
      validate(before.source, before.changes, next);
      const proposal = Object.freeze({ target, expectedVersion: view.version, next, deadline,
        reviewId: correction?.reviewId ?? null });
      // The receiver must check the current version, predecessor, permission,
      // any correction review and the exclusive deadline in one atomic append.
      // Only independent readback of the exact event can resolve a lost reply.
      try {
        await run(signal => {
          attempted = true;
          return append(proposal, signal);
        });
      } catch { /* Reconcile once without another append. */ }
      check(attempted);
      await permission(session);
      const after = await inspectPeriod();
      check(same(after.changes, [...before.changes, next]) && same(after.source.calls, before.source.calls)
        && ['lineRef', 'scheduleRef', 'startAt', 'endAt'].every(key => after.view[key] === view[key]));
      await permission(session);
      return response('saved');
    } catch { return response(attempted ? 'unconfirmed' : 'denied'); }
    finally { controller.abort(); }
  }

  return Object.freeze({ open: (displayed, shift) => handle(null, displayed, shift),
    save: async input => input ? handle(input) : response('denied') });
}

module.exports = { bindOfficeActions };
