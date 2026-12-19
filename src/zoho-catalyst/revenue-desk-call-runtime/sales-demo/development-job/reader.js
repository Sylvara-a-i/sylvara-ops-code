'use strict';

const { isDeepStrictEqual } = require('node:util');
const { bounded } = require('../../launch-catch-handoff');
const { developmentSdkReady } = require('../catalyst-insert');
const { developmentSnapshot, readDevelopmentProof } = require('../development-delivery-proof');
const { createDevelopmentLinkedOperator } = require('../development-linked-operator');
const { createDevelopmentReceiptReader } = require('../development-receipt-reader');
const { check, withReceiptView } = require('../ledger');
const { createJobIdentity, checkBinding, checkRuntime, development, exact } = require('./job-identity');

function validateBinding(binding) {
  exact(binding, ['projectId', 'poolId', 'functionId', 'jobName', 'opensAt', 'expiresAt', 'job', 'requestId', 'requestOwner']);
  checkBinding(binding);
  const { projectId, poolId, opensAt, job } = binding;
  exact(job, ['projectId', 'poolId', 'expiresAt']);
  // The old namespace identifies exactly one historical request. Only the
  // outer window can authorize this read, never another request or send.
  check(job.projectId === projectId && job.poolId === poolId && Date.parse(job.expiresAt) < opensAt);
  developmentSnapshot(binding);
}

function createReaderJob({ binding, initialize, env = process.env, now = Date.now, report = message => console.log(message),
  version = process.versions.node, ready = developmentSdkReady }) {
  let spent = false;
  return async function verify(job, context) {
    let stage = 'binding';
    try {
      check(!spent);
      spent = true;
      const start = now();
      let previous = start;
      checkRuntime(version);
      Object.freeze(binding);
      Object.freeze(binding.job);
      validateBinding(binding);
      check(createDevelopmentLinkedOperator() === undefined && createDevelopmentReceiptReader() === undefined);
      const identity = createJobIdentity('demo_progress_check', { job, binding, context, env, ready });
      function remaining() {
        const at = now();
        check(Number.isSafeInteger(start) && start >= binding.opensAt && Number.isSafeInteger(at) && at >= previous
          && at < binding.expiresAt && at - start < 4500);
        previous = at;
        return Math.min(binding.expiresAt - at, 4500 - (at - start));
      }
      stage = 'host';
      identity.verify('initial');
      remaining();
      const app = initialize(identity.host, { scope: 'admin' });
      const config = Object.freeze(app.config);
      const credential = app.credential;
      function budget() {
        check(app.config === config && config.projectId === binding.projectId && development(config.environment)
          && app.credential === credential && credential.strictScope === true && credential.getCurrentUser() === 'admin');
        identity.verify('active');
        return remaining();
      }
      stage = 'scheduler';
      const record = await bounded(() => app.jobScheduling().job().getJob(identity.id), budget());
      identity.scheduled(record);
      // No call, assignment or delivery is reconstructed from the storage
      // proof. Each lookup opens the real reader schema in disposable memory.
      let previousView;
      async function lookup() {
        budget();
        stage = 'schema';
        const proof = await withReceiptView(now, undefined, async view => {
          check(view !== previousView && !view.voice.unresolved());
          stage = previousView ? 'repeat' : 'first';
          previousView = view;
          const result = await bounded(() => readDevelopmentProof(app, binding, now), budget());
          check(result.delivery.status === 'unclaimed' && !view.voice.unresolved());
          stage = 'close';
          return result;
        });
        let closed = false;
        try { previousView.voice.unresolved(); }
        catch (error) { closed = error.code === 'ERR_INVALID_STATE'; }
        check(closed);
        return proof;
      }
      const cold = await lookup();
      const repeat = await lookup();
      stage = 'compare';
      check(isDeepStrictEqual(cold, repeat));
      budget();
    } catch {
      // A fixed local stage can diagnose a held check without another
      // invocation. Never emit SDK errors, rows or the private binding.
      try { report('READER_CHECK_HELD/' + stage); } catch { /* Still close the Job. */ }
      return context.closeWithFailure();
    }
    return context.closeWithSuccess();
  };
}

let run;
module.exports = function checkReader(job, context) {
  try {
    run ??= createReaderJob({ binding: require('./reader-binding.json'),
      initialize: (ctx, options) => require('zcatalyst-sdk-node').initialize(ctx, options) });
  } catch {
    return context.closeWithFailure();
  }
  return run(job, context);
};
module.exports.createReaderJob = createReaderJob;
