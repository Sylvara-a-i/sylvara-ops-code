'use strict';

const { types } = require('node:util');

const fields = ['projectId', 'poolId', 'functionId', 'jobName', 'connectionLinkName', 'opensAt', 'expiresAt'];
const target = 'demo_mail_connection';
const validId = id => typeof id === 'string' && /^[1-9][0-9]{0,29}$/.test(id);
const idMatches = (id, expected) => (typeof id === 'string' || Number.isSafeInteger(id)) && String(id) === expected;
const development = value => value === 'Development' || value === 'development';
// REST uses upper case. The pinned SDK enum uses title case.
const running = status => status === 'RUNNING' || status === 'Running';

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
  check(validId(projectId) && validId(poolId) && validId(binding.functionId)
    && typeof binding.jobName === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,19}$/.test(binding.jobName)
    && typeof connectionLinkName === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,99}$/.test(connectionLinkName)
    && Number.isSafeInteger(opensAt) && Number.isSafeInteger(expiresAt) && opensAt > 0
    && expiresAt > opensAt && expiresAt - opensAt <= 7_200_000);
}

// The scheduler reports custom headers separately. A runtime can place
// SDK headers on the invocation itself. Never accept a caller-supplied
// header, inspect a getter or forward any of these values to the SDK.
const sdkHeaders = new Set([
  'x-zc-projectid', 'x-zc-environment', 'x-zc-project-key', 'x-zc-project-domain',
  'x-zc-project-secret-key', 'x-zc-user-type', 'x-zc-user-cred-type', 'x-zc-user-cred-token',
  'x-zc-admin-cred-type', 'x-zc-admin-cred-token',
]);

function checkHeaders(meta, host, mark) {
  // The scheduler describes custom headers. The invocation may additionally
  // mirror SDK transport fields. Never evaluate a metadata accessor to tell
  // them apart, and never put a header name or value in a failure label.
  const value = Object.getOwnPropertyDescriptor(meta, 'headers')?.value;
  check(value && !types.isProxy(value));
  const keys = Reflect.ownKeys(value);
  exact(value, keys);
  if (!keys.length) return;
  check(host);
  // Compare ASCII field names only. The SDK receives the unmodified host
  // context, never this map. Even identical aliases make the mirror ambiguous.
  const names = new Map();
  for (const key of keys) {
    mark('header_unknown');
    check(typeof key === 'string' && /^[A-Za-z0-9-]+$/.test(key));
    const name = key.toLowerCase();
    check(sdkHeaders.has(name));
    mark('header_duplicate');
    check(!names.has(name));
    names.set(name, key);
  }
  mark('header_binding');
  check(names.has('x-zc-projectid') && names.has('x-zc-environment'));
  const hostKeys = Reflect.ownKeys(host);
  for (const [name, key] of names) {
    mark('header_missing');
    const matches = hostKeys.filter(key => typeof key === 'string' && key.toLowerCase() === name);
    check(matches.length);
    mark('header_case');
    check(matches.length === 1 && matches[0] === name);
    mark('header_type');
    const expected = Object.getOwnPropertyDescriptor(host, name).value;
    check((typeof expected === 'string' && expected.length > 0 || Number.isSafeInteger(expected))
      && typeof value[key] === typeof expected);
    mark('header_mismatch');
    check(value[key] === expected);
  }
}

function checkParams(params) {
  exact(params, ['mode']);
  check(params.mode === 'verify_mail_connection');
}

function checkProject(project, binding) {
  check(idMatches(project.id, binding.projectId)
    && (!Object.hasOwn(project, 'environment') || development(project.environment)));
}

function checkPool(pool, binding, required) {
  check(pool.type === 'Function' && idMatches(pool.id, binding.poolId));
  if (required || Object.hasOwn(pool, 'project_details')) checkProject(pool.project_details, binding);
}

// Some runtimes also surface the Job name and pool on the Job details.
// Reject conflicts there even if the nested metadata is complete.
function checkDetails(details, binding) {
  check((details.job_name === undefined || details.job_name === binding.jobName)
    && (details.jobpool_id === undefined || idMatches(details.jobpool_id, binding.poolId))
    && (details.target_id === undefined || details.target_id === binding.functionId)
    && (details.target_name === undefined || details.target_name === target)
    && (details.project_id === undefined || idMatches(details.project_id, binding.projectId)));
  if (Object.hasOwn(details, 'jobpool_details')) checkPool(details.jobpool_details, binding, false);
}

// The local adapter can supply just params, headers and pool details.
// Require *all* scheduler evidence on the independent read, and reject any
// contradictory identity or policy on either invocation metadata surface.
function checkMetadata(meta, binding, jobId, pinMeta, mark, host) {
  const required = host === undefined;
  check(meta && !types.isProxy(meta) && Object.getPrototypeOf(meta) === Object.prototype);
  const supplied = key => required || Object.hasOwn(meta, key);
  mark('metadata_params');
  if (supplied('params')) checkParams(meta.params);
  if (supplied('id')) pinMeta(meta.id);
  if (supplied('job_name')) check(meta.job_name === binding.jobName);
  // The metadata ID and executing Job ID are distinct. Some invocation
  // objects also carry execution fields, which may never contradict the Job.
  check((meta.job_id === undefined || meta.job_id === jobId)
    && [undefined, null, '', jobId].includes(meta.parent_job_id)
    && [undefined, null, 0].includes(meta.retried_count)
    && (meta.job_status === undefined || running(meta.job_status))
    && (meta.project_id === undefined || idMatches(meta.project_id, binding.projectId)));
  mark('metadata_headers');
  if (supplied('headers')) checkHeaders(meta, host, mark);
  mark('metadata_route');
  if (supplied('source_type')) check(meta.source_type === 'API');
  if (Object.hasOwn(meta, 'source_details')) check(meta.source_details.source_name === 'API');
  if (supplied('target_type')) check(meta.target_type === 'Function');
  check([meta.url, meta.notify_url, meta.request_body, meta.request_method]
    .every(value => value === undefined || value === ''));
  mark('metadata_target');
  if (supplied('target_details')) {
    check(meta.target_details.target_name === target && meta.target_details.id === binding.functionId);
  }
  check((meta.target_name === undefined || meta.target_name === target)
    && (meta.target_id === undefined || meta.target_id === binding.functionId));
  mark('metadata_policy');
  if (supplied('jobpool_id')) check(idMatches(meta.jobpool_id, binding.poolId));
  if (supplied('jobpool_details')) checkPool(meta.jobpool_details, binding, required);
  if (supplied('job_config')) {
    const config = meta.job_config;
    const hasInterval = Object.hasOwn(config, 'retry_interval');
    exact(config, hasInterval ? ['number_of_retries', 'retry_interval'] : ['number_of_retries']);
    check(config.number_of_retries === 0 && (!hasInterval || config.retry_interval === 0));
  }
}

function checkJob(job, context, binding, mark, pinMeta) {
  mark('params');
  checkParams(job.getAllJobParams());
  mark('job_identity');
  const details = job.getJobDetails();
  const jobId = details.job_id;
  check(validId(jobId) && [undefined, null, '', jobId].includes(details.parent_job_id)
    && [undefined, null, 0].includes(details.retried_count)
    && (details.job_status === undefined || running(details.job_status)));
  checkDetails(details, binding);
  mark('project_pool');
  checkProject(job.getProjectDetails(), binding);
  const pool = typeof job.getJobPoolDetails === 'function' ? job.getJobPoolDetails() : job.getJobpoolDetails();
  checkPool(pool, binding, false);
  // The SDK can default a missing environment to Development.
  mark('context');
  const sources = [context.headers, context.catalystHeaders].filter(value => value !== undefined);
  check(sources.length === 1);
  const [headers] = sources;
  check(headers && !types.isProxy(headers));
  for (const name of ['x-zc-projectid', 'x-zc-environment']) {
    check(Object.getOwnPropertyDescriptor(headers, name)?.value !== undefined
      && Object.getOwnPropertyNames(headers).filter(key => key.toLowerCase() === name).length === 1);
  }
  check(idMatches(headers['x-zc-projectid'], binding.projectId) && development(headers['x-zc-environment']));
  mark('metadata_params');
  const meta = job.getJobMetaDetails();
  checkMetadata(meta, binding, jobId, pinMeta, mark, headers);
  if (Object.hasOwn(details, 'job_meta_details') && details.job_meta_details !== meta) {
    checkMetadata(details.job_meta_details, binding, jobId, pinMeta, mark, headers);
  }
  return jobId;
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
      const runtime = /^24\.(\d+)\.(\d+)$/.exec(version);
      check(runtime && (+runtime[1] > 22 || (+runtime[1] === 22 && +runtime[2] >= 1)));
      mark('binding');
      validateBinding(binding);
      const start = now();
      let previous = start;
      let invocation;
      let metadataId;
      function pinMeta(id) {
        check(validId(id));
        metadataId ??= id;
        check(metadataId === id);
      }
      function budget() {
        const current = checkJob(job, context, binding, name => {
          mark(name === 'metadata_headers' || name.startsWith('header_') ? checkpoint + '_' + name : name);
        }, pinMeta);
        mark('invocation');
        invocation ??= current;
        check(current === invocation);
        mark('transport');
        check(env.X_ZOHO_CATALYST_ENVIRONMENT === 'Development'
          && (!env.X_ZOHO_CATALYST_CONSOLE_URL || env.X_ZOHO_CATALYST_CONSOLE_URL === 'https://api.catalyst.zoho.com')
          && (!env.X_ZOHO_CATALYST_IS_LOCAL || env.X_ZOHO_CATALYST_IS_LOCAL === 'false')
          && (!env.ZC_LOG_LVL || env.ZC_LOG_LVL === 'NONE') && !env.DEBUG && ready() === true);
        mark('window');
        const at = now();
        check(Number.isSafeInteger(start) && start >= binding.opensAt && Number.isSafeInteger(at)
          && at >= previous && at < binding.expiresAt && at - start < 4500);
        previous = at;
        return Math.min(binding.expiresAt - at, 4500 - (at - start));
      }
      budget();
      mark('initialize');
      const app = initialize(context, { scope: 'admin' });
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
      const record = await Promise.race([app.jobScheduling().job().getJob(invocation), deadline]);
      mark('scheduler_identity');
      check(record.job_id === invocation && record.parent_job_id === invocation
        && running(record.job_status) && record.retried_count === 0);
      checkDetails(record, binding);
      checkMetadata(record.job_meta_details, binding, invocation, pinMeta, name => mark('scheduler_' + name));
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
