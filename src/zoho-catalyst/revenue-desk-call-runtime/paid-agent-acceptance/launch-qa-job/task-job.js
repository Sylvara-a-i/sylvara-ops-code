'use strict';

const { createLaunchQaTaskRuntime } = require('../../launch-qa-crm-task');
const { createLaunchQaOperationStore } = require('../../functions/revenue_desk_call_gateway/lib/catalyst-store');

const mode = 'synthetic_task_replay';
const timeoutMs = 12_000;
const idPattern = /^[1-9][0-9]{0,29}$/;

function exactId(value) {
  return typeof value === 'string' && value === value.trim() && idPattern.test(value);
}

// Only a private, time-limited enrollment can arm the fixed synthetic fixture.
// No caller/model fields or job parameters supply eligibility, routing or intake.
function readEnrollment(env, job, now) {
  const params = job.getAllJobParams();
  if (!params || Object.getPrototypeOf(params) !== Object.prototype ||
    Object.keys(params).length !== 1 || params.mode !== mode ||
    env.X_ZOHO_CATALYST_ENVIRONMENT !== 'Development') throw new Error('Disabled');
  const target = JSON.parse(env.LAUNCH_QA_TASK_ENROLLMENT);
  const remaining = Date.parse(target.until) - now();
  const pool = typeof job.getJobPoolDetails === 'function' ? job.getJobPoolDetails() : job.getJobpoolDetails();
  if (!Number.isFinite(remaining) || remaining < 60_000 || remaining > 15 * 60_000 ||
    ![target.projectId, target.poolId, target.sandboxOrgId, target.ownerId].every(exactId) ||
    String(job.getProjectDetails()?.id) !== target.projectId || String(pool?.id) !== target.poolId ||
    pool?.type !== 'Function' || !/^[a-z][a-z0-9_]{0,90}$/.test(target.connectionName || '') ||
    !/^[a-f0-9]{64}$/.test(target.runKey || '') || !/^qa_[a-f0-9]{64}$/.test(target.destinationId || '')) {
    throw new Error('Invalid enrollment');
  }
  return target;
}

async function getAuthorization(app, linkName) {
  let timer;
  try {
    const credentials = await Promise.race([app.connections().getConnectionCredentials(linkName),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Timed out')), timeoutMs); })]);
    const headers = Object.entries(credentials?.headers || {});
    if (headers.length !== 1 || headers[0][0].toLowerCase() !== 'authorization' ||
      !credentials.parameters || Object.keys(credentials.parameters).length) throw new Error('Invalid credentials');
    const match = /^Zoho-oauthtoken ([A-Za-z0-9._~-]{1,4096})$/.exec(headers[0][1]);
    if (!match) throw new Error('Invalid authorization');
    return match[1];
  } finally { clearTimeout(timer); }
}

function createTaskJob(env, initialize, now = Date.now) {
  return async function run(job, context) {
    try {
      const target = readEnrollment(env, job, now);
      const app = initialize(context);
      const auth = await getAuthorization(app, target.connectionName);
      const binding = { environment: 'development', profile: 'launch_v1', companyId: 'internal-qa',
        agentId: 'synthetic-task-job', configurationVersion: 'task-test-v1', destinationId: target.destinationId };
      const intake = { issue: 'Synthetic plumbing intake for internal verification',
        serviceAddress: '1 Example Lane', callbackNumber: '+12025550107' };
      const runtime = createLaunchQaTaskRuntime({ projectId: target.projectId, sandboxOrgId: target.sandboxOrgId,
        ownerId: target.ownerId, jobIdentity: { projectId: target.projectId, environment: 'Development', dataCenter: 'US' },
        credential: { orgId: target.sandboxOrgId, userId: target.ownerId, environment: 'Sandbox',
          scope: 'ZohoCRM.modules.tasks.CREATE', apiDomain: 'https://sandbox.zohoapis.com', accessToken: auth },
        binding, keySecret: target.runKey, timeoutMs,
        store: createLaunchQaOperationStore(app, { environment: 'development', table: 'LaunchQaHandoffs', platformTimeoutMs: 5000 }),
        // This qualification is strictly the fixed synthetic case. It supplies no evidence about a live caller.
        resolveEligibility: async r => ({ status: now() + timeoutMs < Date.parse(target.until)
          ? 'eligible_normal_intake' : 'closed', binding: r.binding, operationKey: r.operationKey,
          payloadDigest: r.payloadDigest, ruleVersion: 'synthetic-only-v1', confirmedCallbackNumber: intake.callbackNumber }),
      });
      const request = { binding, logicalRequestId: 'single-internal-task', action: 'capture_and_handoff', intake };
      const first = await runtime.process(request);
      if (first.handoffStatus !== 'sent') throw new Error('Reconcile before replay');
      const second = await runtime.process(request);
      if (second.handoffStatus !== 'sent' || first.operationKey !== second.operationKey) throw new Error('Replay unconfirmed');
    } catch {
      // Provider errors and credentials must not reach Catalyst job history.
      context.closeWithFailure();
      return;
    }
    context.closeWithSuccess();
  };
}

module.exports = { createTaskJob };
