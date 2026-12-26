'use strict';

const { setTimeout: pause } = require('node:timers/promises');
const { isDeepStrictEqual: same } = require('node:util');
const { check } = require('../sales-demo/ledger');
const { exact } = require('../sales-demo/development-job/job-identity');
const { createTerminalIdentity, MAX_READ_MS } = require('../sales-demo/development-job/terminal-identity');
const { bindDeliveryAudit } = require('../sales-demo/catalyst-effects');
const { keyedDigest } = require('../functions/revenue_desk_call_gateway/lib/security');
const { deliveryVisit } = require('./visit');
const { createTwilioReader } = require('./twilio-transport');
const { context, closureBudgetMs } = require('./visit-context');

const pollMs = 3000;

// One private Function Job for a preselected visit. The scheduler supplies
// only its own identity. The carrier and the Live process have no way to
// invoke the Job or pass it a destination. No timer submits another Job.
function prepareSettlement({ accountSid, assignment, binding, release }, reader, sender, fetchImpl) {
  const { keySecret, timeoutMs } = assignment;
  const fields = ['source', 'selected', 'selector', 'keySecret', 'review', 'mode', 'reader',
    'now', 'timeoutMs', 'readApproval', 'readConfirmation', 'effects'];
  exact(assignment, fields);
  const visit = deliveryVisit(assignment);
  const qualification = visit.mode === 'qualification';
  check(qualification ? sender === undefined : sender?.release === release && typeof sender.dispatch === 'function');
  const noSubmission = qualification && bindDeliveryAudit(assignment.effects, keySecret, false);
  check(visit.release === release && binding.projectId === visit.selection.projectId && Object.isFrozen(binding)
    && visit.review.account === keyedDigest(keySecret, 'direct-demo-account/1', [accountSid]));
  if (fetchImpl) check(!process.env.X_ZOHO_CATALYST_ENVIRONMENT
    && new URL(visit.plan.route.inboundWebhookUrl).hostname.endsWith('.invalid'));
  const { readCall } = createTwilioReader({ reader, accountSid, ...(fetchImpl && { fetchImpl }) });
  const runtime = context({ ...assignment, readCall }, Object.freeze({ ...visit, accountSid }));
  const { within, journal, guard, carrier, intake } = runtime;

  // Watch only the sealed visit and its original call. Wait for missing
  // evidence, never for recovery from a failed read or a changed owner.
  async function waitForEnd(worker) {
    const deadline = AbortSignal.timeout(worker.verify());
    check(await within(guard.verify, null, deadline));
    // Reserve once before polling. A cold process has no memory of a lost
    // Job response and may not spend another pair of carrier reads.
    const { parentBudgetSeconds } = visit.review;
    let admitBefore;
    check(await within(async signal => {
      const at = guard.current(signal);
      const left = worker.verify();
      let attempt;
      if (parentBudgetSeconds) {
        // Allow a poll already in progress, a sleep, a closing poll, the
        // closure wait, two scheduler checks, storage and the no-send audit.
        // Sample wall time first so the scheduler read cannot extend it.
        const afterCallMs = 4 * timeoutMs + pollMs + closureBudgetMs(timeoutMs) + 2 * MAX_READ_MS;
        const end = Math.min(binding.expiresAt, at + left);
        admitBefore = end - parentBudgetSeconds * 1000 - afterCallMs;
        attempt = { owner: journal.seal('settlement', release, worker.id, admitBefore), admitBefore };
      } else {
        attempt = journal.seal('settlement', release, worker.id);
      }
      check(await journal.claim('settlement', guard.permit, attempt, signal));
      check(same(await journal.read('settlement', guard.permit), attempt));
      return guard.verify(signal);
    }, null, deadline));
    let callKey;
    while (!deadline.aborted) {
      const left = worker.verify();
      check(left > timeoutMs);
      const status = await within(async signal => {
        const lookupStartedAt = guard.current(signal);
        // One bounded lookup per tick after the call is known. The
        // independent assignment and sender checks run again at closure.
        const keys = [['revoked', guard.permit]];
        if (!callKey) {
          callKey = (await carrier.original(true))?.callKey;
          if (!callKey) {
            // Admission can commit while an earlier empty lookup is in flight.
            // Only an empty read begun after pickup closed can retire this Job.
            guard.current(signal);
            if (admitBefore !== undefined) check(lookupStartedAt < admitBefore);
            check(await journal.read('revoked', guard.permit) === null);
            return 'waiting';
          }
        }
        keys.push(...['stop', 'control_stop', 'terminal', 'hangup', 'ended', 'bridged'].map(name => [name, callKey]));
        const [revoked, stopped, controlStop, ...rows] = await journal.batch(keys);
        check(revoked === null && stopped === null && controlStop === null);
        return rows.some(Boolean) ? 'closing' : 'waiting';
      }, 'held', deadline);
      if (status === 'closing') return;
      check(status === 'waiting');
      await pause(pollMs, undefined, { signal: deadline });
    }
    check(false);
  }

  return async function run(worker) {
    await worker.running();
    await waitForEnd(worker);
    const expected = await within(intake.awaitClosure, null, AbortSignal.timeout(worker.verify()));
    check(expected && await worker.running() > timeoutMs);
    const stored = await within(signal => intake.stored(signal, true, expected, worker), null,
      AbortSignal.timeout(worker.verify()));
    check(stored && await worker.running() > timeoutMs);
    // A phone-only Job ends at the independently verified request. A
    // missing sender on an ordinary visit never takes this branch.
    if (qualification) {
      const verified = await within(async signal => {
        await noSubmission(stored.row.operationKey, true);
        return guard.verify(signal);
      }, null, AbortSignal.timeout(worker.verify()));
      check(verified);
      worker.verify();
      return;
    }
    // The separately mounted legacy sender has only the cold dispatch path.
    const dispatch = sender.dispatchJob ?? sender.dispatch;
    const result = await dispatch(AbortSignal.timeout(worker.verify()), worker);
    worker.verify();
    // A prior claim alone does not prove acceptance.
    check(result === 'accepted');
  };
}

function terminalJob(options, keys, offline, sender) {
  exact(options, ['enabled', 'binding', 'assignment', 'accountSid', 'release', 'notification']);
  exact(keys, ['initialize', 'reader']);
  const { binding, assignment: { now }, notification } = options;
  const { initialize, reader } = keys;
  check(sender?.role === 'notification' && typeof initialize === 'function');
  let identity = {};
  if (offline !== undefined) {
    exact(offline, ['offline', 'env', 'ready', 'version', 'fetchImpl']);
    const { env, ready, version, fetchImpl } = offline;
    check(offline.offline === true && typeof ready === 'function' && typeof fetchImpl === 'function');
    identity = { env, ready, version };
  }
  const run = prepareSettlement(options, reader,
    { release: sender.release, dispatch: notification.dispatch }, offline?.fetchImpl);
  let spent = false;
  return async function settle(job, host) {
    try {
      check(!spent && arguments.length === 2);
      spent = true;
      const worker = createTerminalIdentity({ job, context: host, binding, initialize, now, ...identity });
      await run(worker);
    } catch {
      return host.closeWithFailure();
    }
    return host.closeWithSuccess();
  };
}

module.exports = { terminalJob, prepareSettlement };
