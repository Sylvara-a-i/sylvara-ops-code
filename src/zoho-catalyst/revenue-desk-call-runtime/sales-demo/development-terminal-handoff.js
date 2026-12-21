'use strict';

const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { isDeepStrictEqual: same } = require('node:util');
const { check } = require('./ledger');
const { EffectPending } = require('./catalyst-effects');
const { exact } = require('./evidence');
const { bounded } = require('../launch-catch-handoff');
const { keyedDigest } = require('../functions/revenue_desk_call_gateway/lib/security');

const MAX_POLLS = 600;
const INTERVAL_MS = 500;
const RESERVE_MS = 15_000;
const CONFIRM_MS = 1500;
const PICKUP_MS = 1500;
class WorkerWindowClosed extends Error {}
const COMMAND_STAGES = new Map([['answer', 'terminal_answer'], ['ai_assistant_start', 'terminal_start']]);
const MONITOR_STAGES = new Map([['answer', 'monitor_answer'], ['ai_assistant_start', 'monitor_start']]);

// The signed decision binds one prestarted Function Job. This protocol
// never submits a Job from a webhook. It only transfers a complete set of
// immutable observations to a separately verified, already running worker.
function terminalHandoff(settings, requirePermit, worker, replyDeadline) {
  const terminal = jobHandoff(settings, requirePermit, worker, false, replyDeadline);
  if (worker || !settings.monitor) return terminal;
  // A monitored visit needs two independent live replies to the same
  // command. Neither Job may acknowledge for its peer or extend its clock.
  const monitor = jobHandoff(settings, requirePermit, undefined, true);
  return Object.freeze({
    observe: terminal.observe,
    requirePickup: terminal.requirePickup,
    bindAnswer(progress, target) {
      const { visitKey, revision } = settings.selector;
      return progress.save(progress.address(visitKey, revision), 'monitor_leg', target);
    },
    async recordContainment(progress, key, identity, stamp) {
      const { visitKey, revision } = settings.selector;
      const address = progress.address(visitKey, revision);
      const target = await progress.load(address, 'monitor_leg');
      check(target?.key === key && target.identity === identity && stamp.at >= target.initiatedAt);
      const approval = await progress.load(address, 'monitor_answer');
      check(approval?.action === 'answer' && approval.owner === target.owner && approval.binding === target.binding);
      const assigned = await progress.load(address, 'assigned');
      check(assigned === null || assigned === key);
      // A normal conversation end also requests disconnect. The monitor
      // may close, but that marker cannot stand in for a business hangup.
      const containmentOnly = assigned === null || Boolean(await progress.load(key, 'blocked'));
      check(containmentOnly || await progress.load(key, 'disconnect'));
      // This separate fact can stop polling. It cannot supply a missing
      // business outcome or make an incomplete call eligible for settlement.
      await progress.save(key, 'monitor_hangup', { ...stamp, identity, owner: target.owner });
      return containmentOnly;
    },
    async confirmCommand(...args) {
      const [settle, watch] = await Promise.all([terminal.confirmCommand(...args), monitor.confirmCommand(...args)]);
      check(settle.proof.job !== watch.proof.job);
      return Object.freeze({ settle, watch });
    },
    async requireReady(progress, proof) {
      const checks = await Promise.all([terminal.requireReady(progress, proof?.settle),
        monitor.requireReady(progress, proof?.watch)]);
      return () => checks.forEach(current => current());
    },
  });
}

function monitorHandoff(settings, requirePermit, supervisor) {
  return jobHandoff(settings, requirePermit, supervisor, true);
}

function jobHandoff(settings, requirePermit, worker, monitoring, replyDeadline) {
  const { selector, permit, terminal, now } = settings;
  const { projectId, operator, visitKey, revision } = selector;
  const { poolId, functionId, jobName, opensAt, expiresAt } = monitoring ? settings.monitor : terminal;
  const stages = monitoring ? MONITOR_STAGES : COMMAND_STAGES;
  const workerStage = monitoring ? 'monitor_worker' : 'terminal_worker';
  let pickup;
  const { maxCallMs } = settings.telnyx.watchdog;
  const decision = keyedDigest(settings.keySecret, monitoring ? 'demo-monitor/1' : 'demo-terminal/1', [
    projectId, operator, visitKey, revision, poolId, functionId, jobName, opensAt, expiresAt,
    permit.rowId, permit.review.sourceRevision, permit.review.decisionDigest,
  ]);
  function windowOpen(at) {
    return Number.isSafeInteger(at) && at >= opensAt && at < expiresAt;
  }
  function current() {
    const at = now();
    if (!windowOpen(at)) throw new WorkerWindowClosed('Worker outside the approved window.');
    return at;
  }

  async function owner(progress, address) {
    const saved = await progress.load(address, workerStage);
    exact(saved, ['decision', 'job', 'nonce', 'startedAt', 'until']);
    check(Number.isSafeInteger(saved.startedAt) && saved.startedAt >= opensAt && saved.startedAt <= current()
      && Number.isSafeInteger(saved.until) && saved.until > saved.startedAt && saved.until <= expiresAt
      && saved.until - saved.startedAt <= (MAX_POLLS - 1) * INTERVAL_MS);
    check(saved.decision === decision && typeof saved.job === 'string' && /^[1-9][0-9]{0,29}$/.test(saved.job)
      && typeof saved.nonce === 'string'
      && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(saved.nonce));
    return saved;
  }

  // An approval alone cannot prove that a worker actually started. The
  // shortest of the host, visit and polling windows must cover the whole
  // permitted call plus time to pick it up and settle it.
  async function requireReady(progress, confirmation) {
    const address = progress.address(visitKey, revision);
    const [claim, readback] = await Promise.all([
      owner(progress, address), confirmation && progress.load(address, confirmation.stage),
    ]);
    if (confirmation) check(same(readback, confirmation.proof)
      && Object.keys(claim).every(key => claim[key] === readback[key]));
    const fresh = () => {
      const at = current();
      check(at + maxCallMs + RESERVE_MS < claim.until);
      if (confirmation) check(performance.now() < confirmation.deadline && at >= readback.observedAt
        && at - readback.observedAt < CONFIRM_MS && at + maxCallMs + RESERVE_MS < readback.availableUntil);
    };
    fresh();
    return fresh;
  }

  // Only the process that just won this command knows it can dispatch.
  // The worker observes that fresh UUID in a sealed pair. A previous visit
  // reservation, a previous command or a cold replay cannot answer for it.
  async function confirmCommand(progress, action, id, binding, signal, withinDeadline) {
    const stage = stages.get(action);
    check(stage && !worker);
    const address = progress.address(visitKey, revision);
    const end = performance.now() + CONFIRM_MS;
    const remaining = () => {
      signal.throwIfAborted();
      withinDeadline();
      const left = Math.floor(end - performance.now());
      check(left > 0);
      return left;
    };
    for (let attempt = 0; attempt < 12; attempt++) {
      const proof = await bounded(() => progress.load(address, stage), remaining());
      const left = remaining();
      if (proof === null) {
        check(attempt < 11 && left > 125);
        await delay(125, undefined, { signal });
        continue;
      }
      exact(proof, ['decision', 'job', 'nonce', 'startedAt', 'until', 'action', 'owner',
        'binding', 'observedAt', 'availableUntil']);
      check(proof.action === action && proof.owner === id && proof.binding === binding
        && Number.isSafeInteger(proof.observedAt) && proof.observedAt >= proof.startedAt
        && Number.isSafeInteger(proof.availableUntil) && proof.availableUntil <= proof.until);
      // Keep the earliest deadline through all remaining leg, tablet and
      // permit reads. A paused device clock must never extend this reply.
      const age = current() - proof.observedAt;
      check(age >= 0 && age < CONFIRM_MS);
      return Object.freeze({ stage, proof: Object.freeze(proof),
        deadline: Math.min(end, performance.now() + CONFIRM_MS - age) });
    }
    check(false);
  }

  async function pickedUp(progress, key, cohort, read = operation => operation()) {
    current();
    const receipt = await read(() => progress.load(key, 'terminal_pickup'));
    if (receipt === null) return false;
    exact(receipt, ['decision', 'job', 'nonce', 'startedAt', 'until', 'cohort']);
    const address = progress.address(visitKey, revision);
    const winner = await read(() => owner(progress, address));
    check(receipt.decision === decision && receipt.cohort === cohort
      && receipt.job === winner.job && receipt.nonce === winner.nonce
      && receipt.startedAt === winner.startedAt && receipt.until === winner.until
      && (!worker || (worker.id === winner.job && same(pickup, receipt))));
    check(await read(() => progress.load(address, 'assigned')) === key);
    await read(() => progress.requireClear(key));
    current();
    return true;
  }

  // A private recovery can finish an observed pickup. It cannot replace
  // a missing worker, a changed assignment or even one changed fact.
  async function requirePickup(progress, key, state, dispatch = false) {
    if (worker && dispatch) await worker.running();
    const cohort = await progress.terminal(key, state);
    check(cohort && await pickedUp(progress, key, cohort));
  }

  // A missing pickup permits only a fresh read of the same signed event.
  // Never fall back to inline dispatch. The worker may have won already.
  async function observe(progress, key, tool = false) {
    const until = performance.now() + PICKUP_MS;
    const reply = replyDeadline(tool, until);
    if (!Number.isFinite(reply)) return 'hold';
    const deadline = Math.min(reply, until);
    const elapsed = Symbol('pickup deadline');
    // Bound each read so a late result cannot schedule another one. A
    // blocked event loop may settle a promise before a waiting timer runs.
    async function read(operation) {
      current();
      const left = deadline - performance.now();
      if (left <= 0) throw elapsed;
      let timer;
      try {
        const timeout = new Promise(resolve => { timer = setTimeout(resolve, Math.ceil(left), elapsed); });
        const value = await Promise.race([timeout, operation()]);
        current();
        if (value === elapsed || performance.now() >= deadline) throw elapsed;
        return value;
      } catch (error) {
        // A late transient lookup is still a timeout. Preserve a genuine conflict.
        if (error instanceof EffectPending && performance.now() >= deadline) throw elapsed;
        throw error;
      } finally { clearTimeout(timer); }
    }
    try {
      const cohort = await read(() => progress.terminal(key));
      if (performance.now() >= deadline) throw elapsed;
      if (!cohort) return 'waiting';
      for (let attempt = 0; attempt < 6; attempt++) {
        const observed = await pickedUp(progress, key, cohort, read);
        if (performance.now() >= deadline) break;
        if (observed) return tool ? 'waiting' : 'observed';
        if (attempt === 5 || performance.now() + 200 >= deadline) break;
        await delay(200);
      }
    } catch (error) {
      // Closing a read window is not evidence against the stored intake.
      if (error instanceof WorkerWindowClosed) return 'hold';
      if (error !== elapsed) throw error;
    }
    return tool || !windowOpen(now()) ? 'hold' : 'retry_pickup';
  }
  if (!worker) return Object.freeze({ observe, requirePickup, requireReady, confirmCommand });

  async function acknowledge(progress, address, claim, action, onAttempt, observation) {
    const command = observation?.command ?? await progress.command(visitKey, action);
    if (command === null) return false;
    const winner = await owner(progress, address);
    check(Object.keys(claim).every(key => claim[key] === winner[key]));
    await requirePermit(undefined, true);
    const observedAt = observation?.at ?? current();
    const remaining = await worker.running();
    const availableUntil = Math.min(claim.until, observedAt + remaining);
    const at = current();
    check(at >= observedAt && at - observedAt < CONFIRM_MS && at + maxCallMs + RESERVE_MS < availableUntil
      && (!observation || performance.now() < observation.deadline));
    const proof = {
      ...claim, action, owner: command.owner, binding: command.binding, observedAt, availableUntil,
    };
    onAttempt?.(proof);
    await progress.save(address, stages.get(action), proof);
    return true;
  }

  async function start(progress) {
    const address = progress.address(visitKey, revision);
    // A second invocation, even with identical scheduler metadata, cannot
    // inherit the right to poll or settle a previous execution.
    check(await worker.running() > RESERVE_MS);
    await requirePermit(undefined, true);
    const startedAt = current();
    const until = Math.min(expiresAt, startedAt + worker.verify(), startedAt + (MAX_POLLS - 1) * INTERVAL_MS);
    check(startedAt + maxCallMs + RESERVE_MS < until);
    const claim = { decision, job: worker.id, nonce: randomUUID(), startedAt, until };
    await progress.save(address, workerStage, claim);
    return { address, claim, until };
  }

  // The observer owns no intake, notification or settlement. Once Answer
  // can have run, a lost approval must withhold Start but leave containment
  // available. Each tick inspects a fresh view of the same assigned leg.
  async function watch(progress, inspect) {
    const { address, claim, until } = await start(progress);
    let answerProof, startPending = true, target;
    for (let poll = 0; poll < MAX_POLLS; poll++) {
      if (poll) await delay(INTERVAL_MS);
      check(worker.verify() > 0 && current() < until);
      if (!answerProof) {
        if (poll && poll % 10 === 0) await requirePermit();
        const command = await progress.command(visitKey, 'answer');
        if (!command) continue;
        target = await progress.load(address, 'monitor_leg');
        if (!target) continue;
        exact(target, ['key', 'identity', 'eventId', 'initiatedAt', 'owner', 'binding']);
        check(typeof target.key === 'string' && /^call_[a-f0-9]{64}$/.test(target.key)
          && target.binding === command.binding && target.owner === command.owner);
        try {
          await acknowledge(progress, address, claim, 'answer', proof => {
            check(target.binding === proof.binding && target.owner === proof.owner);
            answerProof = proof;
          });
        } catch (error) {
          // The callback may see a committed reply even if our readback
          // failed. Continue containment, never insert the reply twice.
          if (!answerProof) throw error;
        }
        continue;
      }
      const { key } = target;
      try {
        const assigned = await progress.load(address, 'assigned');
        check(assigned === null || assigned === key);
        const ended = await progress.load(key, 'hangup');
        const contained = !ended && await progress.load(key, 'monitor_hangup');
        if (contained) check(contained.identity === target.identity && contained.owner === target.owner
          && contained.at >= target.initiatedAt && contained.at <= current());
        // Start requires an inspection that began after this reservation.
        // A slow earlier poll must never approve a newly arrived command.
        const command = assigned && !ended && !contained && startPending && await progress.command(visitKey, 'ai_assistant_start');
        const observation = command && { command, at: current(), deadline: performance.now() + CONFIRM_MS };
        const state = await inspect(Object.freeze({ ...target, visitKey, revision,
          assigned: assigned === key, ended: ended !== null, contained: Boolean(contained) }));
        if (((assigned && ended) || contained) && state === 'idle') {
          check(await worker.running() > 0 && current() < until && same(await owner(progress, address), claim)
            && await progress.load(address, 'assigned') === assigned && same(await progress.load(address, 'monitor_leg'), target)
            && (contained ? same(await progress.load(key, 'monitor_hangup'), contained)
              : same(await progress.load(key, 'hangup'), ended)));
          return 'closed';
        }
        if (observation && state === 'watching') {
          check(same(await progress.load(address, 'monitor_answer'), answerProof));
          await acknowledge(progress, address, claim, 'ai_assistant_start', () => { startPending = false; }, observation);
        }
      } catch {
        // A failed observation cannot establish health or closure. Stay on
        // the bounded watch even when a storage read temporarily fails.
        startPending = false;
      }
    }
    return 'hold';
  }
  if (monitoring) return Object.freeze({ watch });

  // The callback has already acknowledged pickup. Only this executing Job
  // gets one extra read on an explicitly empty first observation. Both reads
  // and the authority checks share the original confirmation timeout.
  async function readConfirmation(progress, key, state, read, checkAssignment) {
    const { timeoutMs } = settings;
    const deadline = performance.now() + timeoutMs;
    const end = current() + timeoutMs;
    const signal = AbortSignal.timeout(timeoutMs);
    const rows = await read(key);
    if (!same(rows, [])) return rows;
    function fresh(extra = 0) {
      signal.throwIfAborted();
      const at = current();
      check(at + extra < end && performance.now() + extra < deadline
        && at + RESERVE_MS + extra < pickup.until && worker.verify() > RESERVE_MS + extra);
    }
    fresh(INTERVAL_MS);
    await delay(INTERVAL_MS, undefined, { signal });
    fresh();
    await requirePickup(progress, key, state, true);
    fresh();
    await checkAssignment();
    fresh();
    await requirePermit(signal, true);
    fresh();
    const confirmed = await read(key);
    fresh();
    return confirmed;
  }

  async function run(progress, reconcile) {
    const { address, claim, until } = await start(progress);
    let key;
    let answered = false, started = false;
    for (let poll = 0; poll < MAX_POLLS; poll++) {
      if (poll) await delay(INTERVAL_MS);
      check(worker.verify() > RESERVE_MS && current() < until);
      if (poll && poll % 10 === 0) await requirePermit();
      // Poll only the next expected operation. A readback may reconcile
      // a lost response, but the worker never repeats an insertion.
      if (!answered) {
        answered = await acknowledge(progress, address, claim, 'answer');
        if (!answered) continue;
      }
      if (!key) {
        const assigned = await progress.load(address, 'assigned');
        if (assigned === null) continue;
        check(typeof assigned === 'string' && /^call_[a-f0-9]{64}$/.test(assigned));
        key = assigned;
      }
      if (!started) {
        started = await acknowledge(progress, address, claim, 'ai_assistant_start');
        if (!started) continue;
      }
      const cohort = await progress.terminal(key);
      if (!cohort) continue;
      check(await worker.running() > RESERVE_MS);
      const winner = await owner(progress, address);
      check(winner.job === claim.job && winner.nonce === claim.nonce);
      check(await progress.load(address, 'assigned') === key);
      await progress.requireClear(key);
      await requirePermit();
      check(worker.verify() > RESERVE_MS);
      pickup = Object.freeze({ ...claim, cohort });
      await progress.save(key, 'terminal_pickup', pickup);
      // This acknowledges responsibility only. The existing reconciler
      // still verifies consent, the original leg, confirmation and send claims.
      check(worker.verify() > 0);
      return reconcile({ projectId, operator, visitKey, revision });
    }
    return 'hold';
  }
  return Object.freeze({ run, requirePickup, readConfirmation });
}

module.exports = { terminalHandoff, monitorHandoff };
