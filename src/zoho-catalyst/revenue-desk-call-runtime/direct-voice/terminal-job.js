'use strict';

const { setTimeout: pause } = require('node:timers/promises');
const { check } = require('../sales-demo/ledger');
const { exact } = require('../sales-demo/development-job/job-identity');
const { createTerminalIdentity } = require('../sales-demo/development-job/terminal-identity');
const { keyedDigest } = require('../functions/revenue_desk_call_gateway/lib/security');
const { deliveryVisit } = require('./visit');
const { createTwilioReader } = require('./twilio-transport');

// One private Function Job for a preselected visit. The scheduler supplies
// only its own identity. The carrier and the Live process have no way to
// invoke the Job or pass it a destination. No timer submits another Job.
function terminalJob(options, keys, offline, context, sender) {
  exact(options, ['enabled', 'binding', 'assignment', 'accountSid', 'release', 'notification']);
  exact(keys, ['initialize', 'reader']);
  const { accountSid, assignment, binding, release, notification } = options;
  const { initialize, reader } = keys;
  const { keySecret, now, timeoutMs } = assignment;
  const fields = ['source', 'selected', 'selector', 'keySecret', 'review', 'mode', 'reader',
    'now', 'timeoutMs', 'readApproval', 'readConfirmation', 'effects'];
  exact(assignment, fields);
  const visit = deliveryVisit(assignment);
  check(sender?.role === 'notification' && sender.release === release && visit.release === release
    && binding.projectId === visit.selection.projectId && Object.isFrozen(binding)
    && typeof initialize === 'function'
    && visit.review.account === keyedDigest(keySecret, 'direct-demo-account/1', [accountSid]));

  let identity = {};
  if (offline !== undefined) {
    exact(offline, ['offline', 'env', 'ready', 'version', 'fetchImpl']);
    const { env, ready, version, fetchImpl } = offline;
    check(offline.offline === true && !process.env.X_ZOHO_CATALYST_ENVIRONMENT
      && new URL(visit.plan.route.inboundWebhookUrl).hostname.endsWith('.invalid')
      && typeof ready === 'function' && typeof fetchImpl === 'function');
    identity = { env, ready, version };
  }
  const { readCall } = createTwilioReader({ reader, accountSid, ...(offline && { fetchImpl: offline.fetchImpl }) });
  const runtime = context({ ...assignment, readCall }, Object.freeze({ ...visit, accountSid }));
  const { within, journal, guard, carrier, intake } = runtime;

  // Watch only the sealed visit and its original call. Wait for missing
  // evidence, never for recovery from a failed read or a changed owner.
  async function waitForEnd(worker) {
    const deadline = AbortSignal.timeout(worker.verify());
    check(await within(guard.verify, null, deadline));
    let callKey;
    while (!deadline.aborted) {
      const left = worker.verify();
      check(left > timeoutMs);
      const status = await within(async signal => {
        guard.current(signal);
        // One bounded lookup per tick after the call is known. The
        // independent assignment and sender checks run again at closure.
        const keys = [['revoked', guard.permit]];
        if (!callKey) {
          callKey = (await carrier.original(true))?.callKey;
          if (!callKey) {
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
      await pause(3000, undefined, { signal: deadline });
    }
    check(false);
  }

  let spent = false;
  return async function settle(job, host) {
    try {
      check(!spent && arguments.length === 2);
      spent = true;
      const worker = createTerminalIdentity({ job, context: host, binding, initialize, now, ...identity });
      await worker.running();
      await waitForEnd(worker);
      const expected = await within(intake.awaitClosure, null, AbortSignal.timeout(worker.verify()));
      check(expected && await worker.running() > timeoutMs);
      // Recheck the executing Job independently before each new effect.
      // A lost result is never a reason to repeat an attempted submission.
      const stored = await within(signal => intake.stored(signal, true, expected), null,
        AbortSignal.timeout(worker.verify()));
      check(stored && await worker.running() > timeoutMs);
      const result = await notification.dispatch(AbortSignal.timeout(worker.verify()));
      worker.verify();
      // A prior claim alone does not prove acceptance.
      check(result === 'accepted');
    } catch {
      return host.closeWithFailure();
    }
    return host.closeWithSuccess();
  };
}

module.exports = { terminalJob };
