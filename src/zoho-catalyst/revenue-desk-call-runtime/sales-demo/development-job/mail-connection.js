'use strict';

const { types } = require('node:util');

const fields = ['projectId', 'poolId', 'connectionLinkName', 'opensAt', 'expiresAt'];
const target = 'demo_mail_connection';
const validId = id => typeof id === 'string' && /^[1-9][0-9]{0,29}$/.test(id);
const idMatches = (id, expected) => (typeof id === 'string' || Number.isSafeInteger(id)) && String(id) === expected;
const development = value => value === 'Development' || value === 'development';

function check(ok) {
  if (!ok) throw new Error('Development connection check held.');
}

function exact(value, names) {
  check(value && !types.isProxy(value) && Object.getPrototypeOf(value) === Object.prototype
    && Reflect.ownKeys(value).length === names.length && names.every(key => {
      const field = Object.getOwnPropertyDescriptor(value, key);
      return field?.enumerable && Object.hasOwn(field, 'value');
    }));
}

function validateBinding(binding) {
  exact(binding, fields);
  const { projectId, poolId, connectionLinkName, opensAt, expiresAt } = binding;
  check(validId(projectId) && validId(poolId)
    && typeof connectionLinkName === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,99}$/.test(connectionLinkName)
    && Number.isSafeInteger(opensAt) && Number.isSafeInteger(expiresAt) && opensAt > 0
    && expiresAt > opensAt && expiresAt - opensAt <= 7_200_000);
}

// Require the host's explicit environment. The SDK can default a missing one to Development.
function checkJob(job, context, binding) {
  const params = job.getAllJobParams();
  exact(params, ['mode']);
  const details = job.getJobDetails();
  // Direct Development Jobs can carry their own ID as the parent.
  // A different parent or any retry still disqualifies the invocation.
  check(validId(details.job_id) && [undefined, null, '', details.job_id].includes(details.parent_job_id)
    && [undefined, null, 0].includes(details.retried_count));
  const meta = job.getJobMetaDetails();
  exact(meta.params, ['mode']);
  if (meta.headers !== undefined) exact(meta.headers, []);
  check(meta.source_type === 'API' && meta.target_type === 'Function'
    && [meta.url, meta.notify_url, meta.request_body].every(value => value === undefined || value === '')
    && (meta.target_name === undefined || meta.target_name === target)
    && meta.target_details.target_name === target && validId(meta.target_details.id)
    && (meta.target_id === undefined || meta.target_id === meta.target_details.id)
    && idMatches(meta.jobpool_id, binding.poolId) && meta.params.mode === params.mode
    && meta.job_config.number_of_retries === 0
    && (meta.job_config.retry_interval === undefined || meta.job_config.retry_interval === 0));
  const project = job.getProjectDetails();
  const pool = typeof job.getJobPoolDetails === 'function' ? job.getJobPoolDetails() : job.getJobpoolDetails();
  check(params.mode === 'verify_mail_connection' && idMatches(project.id, binding.projectId)
    && (!Object.hasOwn(project, 'environment') || development(project.environment))
    && pool.type === 'Function' && idMatches(pool.id, binding.poolId));
  const sources = [context.headers, context.catalystHeaders].filter(value => value !== undefined);
  check(sources.length === 1);
  const [headers] = sources;
  for (const name of ['x-zc-projectid', 'x-zc-environment']) {
    check(Object.hasOwn(headers, name) && Object.keys(headers).filter(key => key.toLowerCase() === name).length === 1);
  }
  check(idMatches(headers['x-zc-projectid'], binding.projectId) && development(headers['x-zc-environment']));
  return details.job_id + ':' + meta.target_details.id;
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

function createMailConnectionJob({ binding, initialize, env = process.env, now = Date.now,
  version = process.versions.node, ready = () => require('../catalyst-insert').developmentSdkReady() }) {
  Object.freeze(binding);
  let spent = false;
  return async function verify(job, context) {
    let timer;
    try {
      // The private package and submission must pin demo_mail_connection with
      // zero Job retries. A worker-local latch cannot exclude another worker.
      check(!spent);
      spent = true;
      const runtime = /^24\.(\d+)\.(\d+)$/.exec(version);
      check(runtime && (+runtime[1] > 22 || (+runtime[1] === 22 && +runtime[2] >= 1)));
      validateBinding(binding);
      const start = now();
      let previous = start;
      let invocation;
      function budget() {
        const current = checkJob(job, context, binding);
        invocation ??= current;
        check(current === invocation);
        check(env.X_ZOHO_CATALYST_ENVIRONMENT === 'Development'
          && (!env.X_ZOHO_CATALYST_CONSOLE_URL || env.X_ZOHO_CATALYST_CONSOLE_URL === 'https://api.catalyst.zoho.com')
          && (!env.X_ZOHO_CATALYST_IS_LOCAL || env.X_ZOHO_CATALYST_IS_LOCAL === 'false')
          && (!env.ZC_LOG_LVL || env.ZC_LOG_LVL === 'NONE') && !env.DEBUG && ready() === true);
        const at = now();
        check(Number.isSafeInteger(start) && start >= binding.opensAt && Number.isSafeInteger(at)
          && at >= previous && at < binding.expiresAt && at - start < 4500);
        previous = at;
        return Math.min(binding.expiresAt - at, 4500 - (at - start));
      }
      budget();
      const app = initialize(context, { scope: 'admin' });
      const config = Object.freeze(app.config);
      const credential = app.credential;
      function checkApp() {
        check(app.config === config && config.projectId === binding.projectId && development(config.environment)
          && app.credential === credential && credential.strictScope === true && credential.getCurrentUser() === 'admin');
        return budget();
      }
      const remaining = checkApp();
      // One SDK lookup. Its internal transport can retry reads. This deadline
      // fences late results without claiming to cancel a pending SDK request.
      const deadline = new Promise((_, reject) => { timer = setTimeout(reject, remaining); });
      checkShape(await Promise.race([app.connections().getConnectionCredentials(binding.connectionLinkName), deadline]));
      checkApp();
    } catch {
      return context.closeWithFailure();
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
    return context.closeWithFailure();
  }
  return run(job, context);
};
module.exports.createMailConnectionJob = createMailConnectionJob;
