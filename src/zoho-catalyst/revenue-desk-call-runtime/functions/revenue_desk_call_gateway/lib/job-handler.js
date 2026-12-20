'use strict';

const { loadJobConfig: loadStandardJobConfig, loadCutoffJobConfig } = require('./config');
const { RevenueDeskError, invariant } = require('./errors');
const { createSafeConsoleLogger } = require('./logging');
const { createCatalystStore } = require('./catalyst-store');
const { CatalystMailAdapter } = require('./catalyst-mail');
const { createCrmReportDispatcher } = require('./crm-report-dispatch');
const { createRuntimeService, durableErrorCode } = require('./runtime-service');

const JOB_MODES = Object.freeze({
  process_event: Object.freeze(['event_key', 'mode']),
  retry_scan: Object.freeze(['mode']),
  rebuild_report: Object.freeze(['deployment_id', 'mode']),
  reconcile_deployment: Object.freeze(['deployment_id', 'mode']),
});

function assertDevelopmentJob(jobRequest, environment, config) {
  const environmentName = environment && environment.X_ZOHO_CATALYST_ENVIRONMENT;
  invariant(config.environment === 'development' && environmentName === 'Development',
    'PRODUCTION_BLOCKED', 'Revenue Desk worker is Development-only.', { httpStatus: 503 });
  invariant(jobRequest && typeof jobRequest.getProjectDetails === 'function',
    'PRODUCTION_BLOCKED', 'Catalyst Job project identity is unavailable.', { httpStatus: 503 });
  const project = jobRequest.getProjectDetails();
  invariant(project && String(project.id) === config.projectId,
    'PRODUCTION_BLOCKED', 'Catalyst Job is not running in the approved Development project.',
    { httpStatus: 503 });
  const getJobPoolDetails = typeof jobRequest.getJobPoolDetails === 'function'
    ? jobRequest.getJobPoolDetails.bind(jobRequest)
    : typeof jobRequest.getJobpoolDetails === 'function'
      ? jobRequest.getJobpoolDetails.bind(jobRequest)
      : null;
  invariant(getJobPoolDetails,
    'PRODUCTION_BLOCKED', 'Catalyst Job pool identity is unavailable.', { httpStatus: 503 });
  const pool = getJobPoolDetails();
  invariant(pool && String(pool.id) === config.workerJobPoolId
    && pool.type === 'Function'
    && (pool.name === undefined || pool.name === config.workerJobPoolName),
  'PRODUCTION_BLOCKED', 'Catalyst Job is not running in the approved Function Job pool.',
  { httpStatus: 503 });
}

function readJobParams(jobRequest) {
  invariant(jobRequest && typeof jobRequest.getAllJobParams === 'function',
    'INVALID_JOB_PARAMETER', 'Catalyst Job parameters are unavailable.', { httpStatus: 400 });
  const params = jobRequest.getAllJobParams();
  invariant(params && typeof params === 'object' && !Array.isArray(params)
    && Object.getPrototypeOf(params) === Object.prototype,
  'INVALID_JOB_PARAMETER', 'Catalyst Job parameters must be a plain object.',
  { httpStatus: 400 });
  invariant(Object.values(params).every((value) => typeof value === 'string'),
    'INVALID_JOB_PARAMETER', 'Catalyst Job parameters must contain string values only.',
    { httpStatus: 400 });
  const allowed = JOB_MODES[params.mode];
  invariant(allowed, 'INVALID_JOB_PARAMETER', 'Catalyst Job mode is unsupported.',
    { httpStatus: 400 });
  const keys = Object.keys(params).sort();
  invariant(keys.length === allowed.length
    && keys.every((key, index) => key === allowed[index]),
  'INVALID_JOB_PARAMETER', 'Catalyst Job parameters do not match the selected mode.',
  { httpStatus: 400 });
  if (params.mode === 'process_event') {
    invariant(/^evt_[a-f0-9]{64}$/.test(params.event_key),
      'INVALID_JOB_PARAMETER', 'process_event requires one valid event_key.',
      { httpStatus: 400 });
  }
  if (params.mode === 'rebuild_report' || params.mode === 'reconcile_deployment') {
    invariant(/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(params.deployment_id),
      'INVALID_JOB_PARAMETER', 'Deployment identifier is invalid.', { httpStatus: 400 });
  }
  return Object.freeze({ ...params });
}

function resultFailed(mode, result) {
  return mode === 'retry_scan'
    && [...result.events.results, ...result.notifications.results, ...result.deployments.results,
      ...result.reportSummaries.results]
      .some((item) => item.status === 'Failed');
}

function createWorkerJobHandler(options = {}) {
  return jobHandler(options, null);
}

// Only a private bootstrap may bind this single activation. It is a separate
// entry point, not a fifth mode of the installed worker or its retry scan.
function createAutomaticCutoffJobHandler({ telnyxTerminal, ...options } = {}) {
  const handoff = telnyxTerminal && Object.getOwnPropertyDescriptor(telnyxTerminal, 'includeManualRestoration');
  invariant(telnyxTerminal?.binding && telnyxTerminal.automaticCutoff
    && (!handoff || (handoff.enumerable && handoff.value === true))
    && !options.terminalDraftReconcilerFactory, 'INVALID_RUNTIME_CONFIGURATION',
  'The private cutoff requires one isolated activation.', { httpStatus: 503 });
  return jobHandler(options, Object.freeze({ ...telnyxTerminal,
    binding: Object.freeze({ ...telnyxTerminal.binding }),
    automaticCutoff: Object.freeze({ ...telnyxTerminal.automaticCutoff }),
  }));
}

function readCutoffParams(jobRequest) {
  const params = jobRequest.getAllJobParams?.();
  invariant(params && Object.getPrototypeOf(params) === Object.prototype && Reflect.ownKeys(params).length === 1
    && Object.getOwnPropertyDescriptor(params, 'mode')?.value === 'automatic_cutoff',
  'INVALID_JOB_PARAMETER', 'Only the private cutoff mode is accepted.', { httpStatus: 400 });
  return { mode: 'automatic_cutoff' };
}

function jobHandler(options, cutoff) {
  // The private bootstrap chooses the loader once. No Job parameter can
  // select a different set of credentials or initialize the SDK first.
  const loadJobConfig = cutoff ? loadCutoffJobConfig : loadStandardJobConfig;
  const {
    catalystSdk = null,
    environment = process.env,
    now = Date.now,
    logger = cutoff?.includeManualRestoration ? createSafeConsoleLogger() : { info() {}, warn() {}, error() {} },
    storeFactory = createCatalystStore,
    serviceFactory = createRuntimeService,
    mailFactory = (app, config) => new CatalystMailAdapter({ app, config }),
    dispatcherFactory = (app, config) => createCrmReportDispatcher(config, globalThis.fetch, app),
    terminalDraftReconcilerFactory = null,
    artifactSourceRevision,
  } = options;
  return async function revenueDeskCallWorker(jobRequest, context) {
    let mode = 'unvalidated';
    try {
      const config = loadJobConfig(environment, { artifactSourceRevision });
      invariant(config.deploymentMode === 'active' && config.environment === 'development',
        'PRODUCTION_DARK', 'Revenue Desk Production worker is dark.', { httpStatus: 503 });
      assertDevelopmentJob(jobRequest, environment, config);
      const params = cutoff ? readCutoffParams(jobRequest) : readJobParams(jobRequest);
      mode = params.mode;
      if (cutoff) invariant(cutoff.binding.projectId === config.projectId
        && cutoff.binding.sourceRevision === config.sourceRevision,
      'INVALID_RUNTIME_CONFIGURATION', 'Cutoff activation does not match this worker.', { httpStatus: 503 });
      const runtimeCatalystSdk = catalystSdk || require('zcatalyst-sdk-node');
      invariant(typeof runtimeCatalystSdk.initialize === 'function',
        'INVALID_RUNTIME_CONFIGURATION', 'Catalyst SDK is unavailable.', { httpStatus: 503 });
      const app = runtimeCatalystSdk.initialize(context);
      if (cutoff) {
        invariant(app?.config?.projectId === config.projectId
          && app.config.environment?.toLowerCase() === 'development',
        'PRODUCTION_BLOCKED', 'Cutoff storage target does not match this worker.', { httpStatus: 503 });
        Object.freeze(app.config);
        const service = createRuntimeService({ config, now, store: storeFactory(app, config), telnyxTerminal: cutoff });
        const result = await service.checkAutomaticCutoff();
        logger.info(result.manualRestoration
          ? { event: 'manual_restoration_required', state: result.manualRestoration.status }
          : { event: 'revenue_desk_worker_completed', mode, state: result.status });
        if (context && typeof context.closeWithSuccess === 'function') context.closeWithSuccess();
        return result;
      }
      const store = storeFactory(app, config);
      invariant(terminalDraftReconcilerFactory === null || typeof terminalDraftReconcilerFactory === 'function',
        'INVALID_RUNTIME_CONFIGURATION', 'Terminal draft factory is invalid.', { httpStatus: 503 });
      // Production construction leaves this unbound. Only a trusted composition
      // can supply the reconciler; Job parameters and environment cannot enable it.
      let onTerminalReportReconciled = null;
      if (terminalDraftReconcilerFactory !== null) {
        try {
          onTerminalReportReconciled = terminalDraftReconcilerFactory(app, config, store);
          invariant(typeof onTerminalReportReconciled === 'function',
            'INVALID_RUNTIME_CONFIGURATION', 'Terminal draft factory returned an invalid reconciler.');
        } catch {
          throw new RevenueDeskError('REPORT_DRAFT_RECONCILIATION_REQUIRED',
            'Terminal draft reconciler is unavailable.', { httpStatus: 503, retryable: true });
        }
      }
      const service = serviceFactory({
        store,
        mailAdapter: mailFactory(app, config),
        crmSummaryDispatcher: dispatcherFactory(app, config, store),
        onTerminalReportReconciled,
        config,
        now,
        logger,
      });
      let result;
      if (mode === 'process_event') {
        result = await service.processEventReceipt(params.event_key);
      } else if (mode === 'retry_scan') {
        result = await service.runRetryJob(25);
      } else if (mode === 'rebuild_report') {
        result = await service.rebuildReport(params.deployment_id);
      } else {
        result = await service.reconcileDeployment(params.deployment_id);
      }
      invariant(!resultFailed(mode, result),
        'WORKER_MODE_FAILED', 'Worker mode contains an uncontained durable-state failure.',
        { httpStatus: 503 });
      logger.info({ event: 'revenue_desk_worker_completed', mode, state: result.status || 'Completed' });
      if (context && typeof context.closeWithSuccess === 'function') context.closeWithSuccess();
      return result;
    } catch (error) {
      const errorCode = durableErrorCode(error);
      logger.error({
        event: 'revenue_desk_worker_failed',
        mode,
        errorCode,
      });
      if (context && typeof context.closeWithFailure === 'function') {
        context.closeWithFailure();
        return Object.freeze({
          status: 'Failed',
          errorCode,
        });
      }
      // The host may log an escaping exception. Keep diagnostic content and
      // nested provider causes private without changing trusted failure semantics.
      throw new RevenueDeskError(errorCode, 'Revenue Desk worker failed.', {
        httpStatus: error instanceof RevenueDeskError ? error.httpStatus : 503,
        retryable: error instanceof RevenueDeskError && error.retryable,
        ambiguous: error instanceof RevenueDeskError && error.ambiguous,
      });
    }
  };
}

module.exports = {
  JOB_MODES,
  createWorkerJobHandler,
  createAutomaticCutoffJobHandler,
  assertDevelopmentJob,
  readJobParams,
};
