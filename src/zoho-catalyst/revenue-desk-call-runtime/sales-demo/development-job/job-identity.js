'use strict';

const { types } = require('node:util');

// Only these private, unscheduled functions share this scheduler contract.
// The installed handler selects its identity, never the scheduler payload.
const modes = Object.freeze({
  demo_mail_connection: 'verify_mail_connection',
  demo_progress_check: 'verify_reader',
  demo_assign_visit: 'assign_visit',
  demo_terminal_check: 'settle_visit',
  demo_direct_settle: 'settle_visit',
  demo_call_watch: 'watch_visit',
});
const validId = id => typeof id === 'string' && /^[1-9][0-9]{0,29}$/.test(id);
const idMatches = (id, expected) => (typeof id === 'string' || Number.isSafeInteger(id)) && String(id) === expected;
const development = value => value === 'Development' || value === 'development';
// REST uses upper case. The pinned SDK enum uses title case.
const running = status => status === 'RUNNING' || status === 'Running';

function check(ok) {
  if (!ok) throw new Error('Development Job identity unconfirmed.');
}

function exact(value, names) {
  check(value && !types.isProxy(value) && Object.getPrototypeOf(value) === Object.prototype
    && Reflect.ownKeys(value).length === names.length && names.every(key => {
      const field = Object.getOwnPropertyDescriptor(value, key);
      return field?.enumerable && Object.hasOwn(field, 'value');
    }));
}

function checkRuntime(version) {
  const runtime = /^24\.(\d+)\.(\d+)$/.exec(version);
  check(runtime && (+runtime[1] > 22 || (+runtime[1] === 22 && +runtime[2] >= 1)));
}

function checkBinding(binding) {
  const { projectId, poolId, opensAt, expiresAt } = binding;
  check(validId(projectId) && validId(poolId) && validId(binding.functionId)
    && typeof binding.jobName === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,19}$/.test(binding.jobName)
    && Number.isSafeInteger(opensAt) && Number.isSafeInteger(expiresAt) && opensAt > 0
    && expiresAt > opensAt && expiresAt - opensAt <= 7_200_000);
}

// SDK 3.4.0 reads exactly one host source. Pin its identity without copying
// credential values or passing the Job and invocation metadata into the SDK.
const sdkHeaders = new Set([
  'x-zc-projectid', 'x-zc-environment', 'x-zc-project-key', 'x-zc-project-domain',
  'x-zc-project-secret-key', 'x-zc-user-type', 'x-zc-user-cred-type', 'x-zc-user-cred-token',
  'x-zc-admin-cred-type', 'x-zc-admin-cred-token', 'x-zc-cookie',
]);

function sdkContext(context, binding, pinned) {
  check(context && !types.isProxy(context));
  const sources = Object.getOwnPropertyNames(context)
    .filter(name => ['headers', 'catalystheaders'].includes(name.toLowerCase()));
  const [source] = sources;
  check(sources.length === 1 && (source === 'headers' || source === 'catalystHeaders')
    && !((source === 'headers' ? 'catalystHeaders' : 'headers') in context));
  const headers = Object.getOwnPropertyDescriptor(context, source).value;
  check(headers && !types.isProxy(headers)
    && [null, Object.prototype].includes(Object.getPrototypeOf(headers)));
  if (pinned) {
    check(Object.hasOwn(pinned, source) && pinned[source] === headers && Object.isFrozen(headers));
    return pinned;
  }
  // Alternate credential properties can override the SDK's canonical fields.
  check(!('adminType' in headers) && !('adminToken' in headers));
  for (const name of Object.getOwnPropertyNames(headers)) {
    if (!sdkHeaders.has(name.toLowerCase())) continue;
    const field = Object.getOwnPropertyDescriptor(headers, name);
    check(name === name.toLowerCase() && field.enumerable && Object.hasOwn(field, 'value')
      && ((typeof field.value === 'string' && field.value.length > 0) || Number.isSafeInteger(field.value)));
  }
  // The SDK can default a missing environment to Development.
  check(Object.hasOwn(headers, 'x-zc-projectid') && idMatches(headers['x-zc-projectid'], binding.projectId)
    && Object.hasOwn(headers, 'x-zc-environment') && development(headers['x-zc-environment']));
  return Object.freeze({ __proto__: null, [source]: Object.freeze(headers) });
}

function checkParams(params, target) {
  exact(params, ['mode']);
  check(params.mode === modes[target]);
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
function checkDetails(details, binding, target) {
  check((details.job_name === undefined || details.job_name === binding.jobName)
    && (details.jobpool_id === undefined || idMatches(details.jobpool_id, binding.poolId))
    && (details.target_id === undefined || details.target_id === binding.functionId)
    && (details.target_name === undefined || details.target_name === target)
    && (details.project_id === undefined || idMatches(details.project_id, binding.projectId)));
  if (Object.hasOwn(details, 'jobpool_details')) checkPool(details.jobpool_details, binding, false);
}

// Require the full scheduler record. Check both invocation surfaces for
// identity and routing conflicts, but never read their transport headers.
function checkMetadata(meta, binding, jobId, pinMeta, mark, source, target) {
  check(source === 'scheduler' || source === 'invocation');
  const required = source === 'scheduler';
  check(meta && !types.isProxy(meta) && Object.getPrototypeOf(meta) === Object.prototype);
  const supplied = key => required || Object.hasOwn(meta, key);
  mark('metadata_params');
  if (supplied('params')) checkParams(meta.params, target);
  if (supplied('id')) pinMeta(meta.id);
  if (supplied('job_name')) check(meta.job_name === binding.jobName);
  // The metadata ID and executing Job ID are distinct. Some invocation
  // objects also carry execution fields, which may never contradict the Job.
  check((meta.job_id === undefined || meta.job_id === jobId)
    && [undefined, null, '', jobId].includes(meta.parent_job_id)
    && [undefined, null, 0].includes(meta.retried_count)
    && (meta.job_status === undefined || running(meta.job_status))
    && (meta.project_id === undefined || idMatches(meta.project_id, binding.projectId)));
  if (required) {
    mark('metadata_headers');
    const field = Object.getOwnPropertyDescriptor(meta, 'headers');
    check(field?.enumerable && Object.hasOwn(field, 'value')
      && Object.getOwnPropertyNames(meta).filter(name => name.toLowerCase() === 'headers').length === 1);
    exact(field.value, []);
  }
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

function checkJob(job, binding, mark, pinMeta, target) {
  mark('params');
  checkParams(job.getAllJobParams(), target);
  mark('job_identity');
  const details = job.getJobDetails();
  const jobId = details.job_id;
  check(validId(jobId) && [undefined, null, '', jobId].includes(details.parent_job_id)
    && [undefined, null, 0].includes(details.retried_count)
    && (details.job_status === undefined || running(details.job_status)));
  checkDetails(details, binding, target);
  mark('project_pool');
  checkProject(job.getProjectDetails(), binding);
  const pool = typeof job.getJobPoolDetails === 'function' ? job.getJobPoolDetails() : job.getJobpoolDetails();
  checkPool(pool, binding, false);
  mark('metadata_params');
  const meta = job.getJobMetaDetails();
  checkMetadata(meta, binding, jobId, pinMeta, mark, 'invocation', target);
  if (Object.hasOwn(details, 'job_meta_details') && details.job_meta_details !== meta) {
    checkMetadata(details.job_meta_details, binding, jobId, pinMeta, mark, 'invocation', target);
  }
  return jobId;
}

function checkScheduled(record, binding, invocation, target, pinMeta, mark) {
  mark('scheduler_identity');
  check(invocation && record.job_id === invocation && record.parent_job_id === invocation
    && running(record.job_status) && record.retried_count === 0);
  checkDetails(record, binding, target);
  checkMetadata(record.job_meta_details, binding, invocation, pinMeta, name => mark('scheduler_' + name), 'scheduler', target);
}

// The admission reader has no invocation credentials. Validate the same
// scheduler record as the running worker, then match its ID to the private
// reservation made by that worker. A matching Job name alone is insufficient.
function directSettlementId(record, binding) {
  const id = record.job_id;
  check(validId(id));
  checkScheduled(record, binding, id, 'demo_direct_settle', meta => check(validId(meta)), () => {});
  return id;
}

function createJobIdentity(target, { job, binding, context, env, ready, mark = () => {} }) {
  check(typeof target === 'string' && Object.hasOwn(modes, target));
  let host;
  let invocation;
  let metadataId;
  function pinMeta(id) {
    check(validId(id));
    metadataId ??= id;
    check(metadataId === id);
  }

  // Each recheck must still describe the original invocation and SDK host.
  // The host contains exactly one pinned, frozen source for SDK initialization.
  function verify(checkpoint) {
    const current = checkJob(job, binding, mark, pinMeta, target);
    mark(checkpoint + '_context');
    host = sdkContext(context, binding, host);
    mark('invocation');
    invocation ??= current;
    check(current === invocation);
    mark('transport');
    check(env.X_ZOHO_CATALYST_ENVIRONMENT === 'Development'
      && (!env.X_ZOHO_CATALYST_CONSOLE_URL || env.X_ZOHO_CATALYST_CONSOLE_URL === 'https://api.catalyst.zoho.com')
      && (!env.X_ZOHO_CATALYST_IS_LOCAL || env.X_ZOHO_CATALYST_IS_LOCAL === 'false')
      && (!env.ZC_LOG_LVL || env.ZC_LOG_LVL === 'NONE') && !env.DEBUG && ready() === true);
  }

  function scheduled(record) {
    checkScheduled(record, binding, invocation, target, pinMeta, mark);
  }
  return Object.freeze({ verify, scheduled, get host() { return host; }, get id() { return invocation; } });
}

module.exports = { createJobIdentity, checkBinding, checkRuntime, development, directSettlementId, exact };
