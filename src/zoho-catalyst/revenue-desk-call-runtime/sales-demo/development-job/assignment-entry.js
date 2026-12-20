'use strict';

const { createAssignmentIdentity } = require('./terminal-identity');
const { exact } = require('./job-identity');
const { loadPrivateSource } = require('../development-private-source');
const { visitAttempts } = require('../development-visit-attempt');
const { prepareVisitPlan } = require('../development-visit-plan');
const { createDevelopmentAssignment } = require('../development-assignment');
const { createAssignmentEffects } = require('../catalyst-effects');
const { TABLE } = require('../catalyst-effect-records');
const { assignmentRelease } = require('../telnyx-tablet');
const { progressCodec } = require('../telnyx-progress');
const { check } = require('../ledger');

function frozen(value, fields) {
  exact(value, fields);
  check(Object.isFrozen(value));
}

// Never forward the scheduler context to the private resolver. Only the
// checked SDK app may write. Both independent readers must see those rows.
async function assign(job, context, consume) {
  const { binding, host } = loadPrivateSource('demo_assign_visit');
  const source = host.resolveAssignment();
  frozen(source, ['sourceRevision', 'job', 'settings', 'auditor']);
  const { settings, auditor } = source;
  const fromVisit = Object.hasOwn(settings, 'reviewedRoute');
  frozen(settings, ['enabled', 'origin', 'selector', 'visitKey', 'keySecret', 'timeoutMs',
    fromVisit ? 'reviewedRoute' : 'plans', 'telnyx']);
  const { selector, visitKey, keySecret, timeoutMs, telnyx } = settings;
  frozen(selector, ['projectId', 'operator', 'revision']);
  frozen(telnyx, ['assistantId', 'assistantVersionId', 'connectionId', 'model', 'noticeMediaName',
    'noticeVersion', 'templateRevision', 'readback', 'tablet']);
  const { tablet, readback } = telnyx;
  frozen(tablet, ['auditor', 'readApproval']);
  const { projectId, revision } = selector;
  check(settings.enabled === true && binding.sourceRevision === source.sourceRevision
    && settings.origin === binding.origin && projectId === binding.projectId && projectId === source.job.projectId
    && readback.grant?.app && typeof tablet.readApproval === 'function'
    && tablet.readApproval !== readback.readApproval);
  const sdk = require('zcatalyst-sdk-node');
  let app;
  const worker = createAssignmentIdentity({ job, context, binding: source.job,
    initialize(headers, options) {
      app = sdk.initialize(headers, options);
      return app;
    } });
  const readers = [tablet.auditor, auditor];
  const clients = [app, readback.grant.app, ...readers];
  const credentials = clients.map(client => client.credential);
  function current() {
    worker.verify();
    check(new Set(clients).size === clients.length && new Set(credentials).size === clients.length
      && clients.every((client, index) => client.credential === credentials[index]
        && Object.isFrozen(client.config) && client.config.projectId === projectId
        && client.config.environment?.toLowerCase() === 'development')
      && readers.every(reader => typeof reader.zcql === 'function' && reader.credential.strictScope === true
        && reader.credential.getCurrentUser() === 'user' && reader.credential.getCurrentUserType() === 'user'));
    return Date.now();
  }
  current();
  await worker.running();
  consume(revision, visitKey, source.job.expiresAt, current());
  const { reviewedRoute, ...approved } = settings;
  if (fromVisit) {
    // The visit owns the business details. The private installation owns
    // the route and the independent pin. Neither can replace the other.
    frozen(reviewedRoute, ['owner', 'route']);
    const projection = await prepareVisitPlan({ ...reviewedRoute, selector, origin: settings.origin,
      auditor: tablet.auditor, readApproval: ref => tablet.readApproval(ref), keySecret, now: current, timeoutMs });
    check(projection.visitKey === visitKey);
    approved.plans = projection.plans;
    await worker.running();
    current();
  }
  const { seal, release } = assignmentRelease({ ...approved, mailAliasOnly: true });
  const callKey = progressCodec({ projectId, seal, release }).address(visitKey, revision);
  const effects = createAssignmentEffects({ environment: 'development', table: TABLE,
    writer: Object.freeze({ app, projectId }), auditor, callKey, keySecret, timeoutMs });
  const assignment = createDevelopmentAssignment({ ...approved, env: process.env, now: current,
    mailAliasOnly: true, telnyx: { ...telnyx, effects, tablet: {
      writer: app, auditor: tablet.auditor,
      async readApproval(ref) {
        // Check the running Job again before each approval. The original
        // visit journal remains the final remote read before each insert.
        await worker.running();
        current();
        return tablet.readApproval(ref);
      },
    } } });
  await assignment.bind();
  await worker.running();
  current();
}

// A missing response is reconciled against the existing link and preparation
// marker. Never complete a partial assignment by repeating a spent Job.
const begin = visitAttempts();
module.exports = async function run(job, context) {
  try {
    await assign(job, context, begin(job));
  } catch {
    return context.closeWithFailure();
  }
  return context.closeWithSuccess();
};
