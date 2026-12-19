'use strict';

const { createJobIdentity, checkBinding, checkRuntime, development, exact } = require('./job-identity');

const fields = ['projectId', 'poolId', 'functionId', 'jobName', 'connectionLinkName', 'opensAt', 'expiresAt'];

function check(ok) {
  if (!ok) throw new Error('Development connection check held.');
}

// The stage is chosen only by local control flow. Never forward caught
// exceptions, invocation headers, SDK data or configuration to Application Logs.
function hold(context, stage, report = message => console.log(message)) {
  try {
    report('MAIL_CHECK_HELD/' + stage);
  } catch {
    // Unavailable logging must not prevent a failed Job from closing.
  }
  return context.closeWithFailure();
}

function validateBinding(binding) {
  exact(binding, fields);
  checkBinding(binding);
  check(typeof binding.connectionLinkName === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,99}$/.test(binding.connectionLinkName));
}

// The SDK returns header and parameter maps only. This cannot attest to the
// account, scope or sender. Never export, log or use the returned authorization.
function checkShape(response) {
  exact(response, ['headers', 'parameters']);
  exact(response.parameters, []);
  const [name] = Reflect.ownKeys(response.headers);
  check(typeof name === 'string' && name.toLowerCase() === 'authorization');
  exact(response.headers, [name]);
  const value = response.headers[name];
  check(typeof value === 'string' && /^Zoho-oauthtoken [A-Za-z0-9._-]{16,4096}$/.test(value));
}

function createMailConnectionJob({ binding, initialize, env = process.env, now = Date.now, report,
  version = process.versions.node, ready = () => require('../catalyst-insert').developmentSdkReady() }) {
  Object.freeze(binding);
  let spent = false;
  return async function verify(job, context) {
    let timer;
    let stage = 'attempt';
    // Invocation validation repeats after each read. Distinguish these
    // checkpoints without logging any information from the provider.
    let checkpoint = 'initial';
    const mark = name => { stage = name; };
    try {
      // The private package and submission must pin demo_mail_connection with
      // zero Job retries. A worker-local latch cannot exclude another worker.
      check(!spent);
      spent = true;
      mark('runtime');
      checkRuntime(version);
      mark('binding');
      validateBinding(binding);
      const start = now();
      let previous = start;
      const identity = createJobIdentity('demo_mail_connection', { job, binding, context, env, ready, mark });
      function budget() {
        identity.verify(checkpoint);
        mark('window');
        const at = now();
        check(Number.isSafeInteger(start) && start >= binding.opensAt && Number.isSafeInteger(at)
          && at >= previous && at < binding.expiresAt && at - start < 4500);
        previous = at;
        return Math.min(binding.expiresAt - at, 4500 - (at - start));
      }
      budget();
      mark('initialize');
      const app = initialize(identity.host, { scope: 'admin' });
      checkpoint = 'initialized';
      const config = Object.freeze(app.config);
      const credential = app.credential;
      function checkApp() {
        mark('app');
        check(app.config === config && config.projectId === binding.projectId && development(config.environment)
          && app.credential === credential && credential.strictScope === true && credential.getCurrentUser() === 'admin');
        return budget();
      }
      const remaining = checkApp();
      // Both SDK reads share one deadline. The SDK can retry transport
      // errors. A timeout rejects late results without cancelling its I/O.
      mark('scheduler');
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => { mark(stage === 'scheduler' ? 'scheduler_timeout' : 'timeout'); reject(); }, remaining);
      });
      const record = await Promise.race([app.jobScheduling().job().getJob(identity.id), deadline]);
      identity.scheduled(record);
      checkpoint = 'scheduled';
      checkApp();
      mark('lookup');
      const result = await Promise.race([app.connections().getConnectionCredentials(binding.connectionLinkName), deadline]);
      mark('response');
      checkShape(result);
      checkpoint = 'resolved';
      checkApp();
    } catch {
      return hold(context, stage, report);
    } finally {
      clearTimeout(timer);
    }
    return context.closeWithSuccess();
  };
}

let run;
module.exports = function mailConnection(job, context) {
  try {
    run ??= createMailConnectionJob({ binding: require('./mail-connection-binding.json'),
      initialize: (ctx, options) => require('zcatalyst-sdk-node').initialize(ctx, options) });
  } catch {
    return hold(context, 'package');
  }
  return run(job, context);
};
module.exports.createMailConnectionJob = createMailConnectionJob;
