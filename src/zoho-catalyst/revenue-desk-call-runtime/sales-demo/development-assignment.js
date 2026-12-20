'use strict';

const { isDeepStrictEqual } = require('node:util');
const { bounded } = require('../launch-catch-handoff');
const { check } = require('./ledger');
const { exact, preparePlan } = require('./evidence');
const { developmentSdkReady, insertOperatorOnce } = require('./catalyst-insert');
const { bindAssignmentInventory } = require('./development-assignment-inventory');
const { isAssignmentEffects } = require('./catalyst-effects');
const { callbackUrls } = require('./telnyx-callbacks');
const { bindAssignmentReadback } = require('./telnyx-route');
const { createProgress } = require('./telnyx-progress');
const { assignmentRelease, assignmentControls } = require('./telnyx-tablet');

// Bind immutable host settings, including the reader identities. Keep the SDK
// clients themselves private and check their frozen Development configuration.
function pin(object, fields) {
  exact(object, fields);
  const values = fields.map(name => object[name]);
  return () => check(Reflect.ownKeys(object).length === fields.length
    && fields.every((name, i) => Object.hasOwn(object, name) && object[name] === values[i]));
}

// Private host composition only. A browser, caller or callback supplies no
// arguments. No telephone command, mail submission or local journal is needed.
function createDevelopmentAssignment(settings, insertAssignment = insertOperatorOnce, ready = developmentSdkReady) {
  if (settings?.enabled !== true) return undefined;
  const { env, origin, selector, visitKey, keySecret, now, timeoutMs, plans, mailAliasOnly, telnyx } = settings;
  const { tablet, effects, assistantId, assistantVersionId, noticeMediaName } = telnyx;
  const managed = Object.hasOwn(telnyx, 'readback');
  const { writer, auditor, readApproval } = tablet;
  const { operator, projectId, revision } = selector;
  const pins = [
    pin(settings, ['enabled', 'env', 'origin', 'selector', 'visitKey', 'keySecret', 'now', 'timeoutMs',
      'plans', 'mailAliasOnly', 'telnyx']),
    pin(selector, ['operator', 'projectId', 'revision']),
    pin(telnyx, ['assistantId', 'assistantVersionId', 'connectionId', 'model', 'noticeMediaName',
      'noticeVersion', 'templateRevision', managed ? 'readback' : 'readRoute', 'tablet', 'effects']),
    pin(tablet, ['writer', 'auditor', 'readApproval']),
  ];
  const urls = callbackUrls(origin);
  const account = managed && (Object.hasOwn(telnyx.readback, 'grant')
    ? bindAssignmentInventory(settings, insertAssignment, ready, requireHost)
    : bindAssignmentReadback(settings, insertAssignment));
  const readRoute = managed ? account.readRoute : telnyx.readRoute;
  check(urls.catalyst && typeof mailAliasOnly === 'boolean' && Array.isArray(plans) && plans.length === 1
    && typeof keySecret === 'string' && keySecret.length >= 32
    && [now, readRoute, readApproval, insertAssignment].every(fn => typeof fn === 'function')
    && readRoute !== readApproval && Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 5000
    && [visitKey, revision].every(key => typeof key === 'string' && /^[a-f0-9]{64}$/.test(key))
    && [assistantId, assistantVersionId].every(id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id))
    && typeof noticeMediaName === 'string' && /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/.test(noticeMediaName));
  const source = structuredClone(plans);
  const plan = preparePlan(source[0], keySecret);
  check(plan.route.inboundWebhookUrl === urls.event);
  const configs = [writer.config, auditor.config];
  function requireHost() {
    pins.forEach(validate => validate());
    if (managed) account.current();
    check(isDeepStrictEqual(plans, source) && env.X_ZOHO_CATALYST_ENVIRONMENT === 'Development'
      && env.ZC_SECURE?.toLowerCase() !== 'override' && writer !== auditor
      && [writer, auditor].every((client, i) => client.config === configs[i] && Object.isFrozen(client.config)
        && client.config.projectId === projectId && client.config.environment?.toLowerCase() === 'development'));
  }
  requireHost();
  const config = { now, keySecret, timeoutMs, mailAliasOnly, telnyx: { ...telnyx, readRoute, catalyst: { env },
    tablet: { operator, projectId, auditor, writer, readApproval, insertAssignment } } };
  async function bind(...args) {
    check(args.length === 0);
    requireHost();
    // A racing bind or a replacement approval must never refresh the
    // grant for an in-flight link. Keep the original guard per invocation.
    let confirmGrant, approvalUntil;
    function currentHost() {
      requireHost();
      if (approvalUntil !== undefined) check(now() < approvalUntil);
    }
    const { seal, release, verifyCarrier } = assignmentRelease(config, async (reader, ref) => {
      const rows = await bounded(() => reader(Object.freeze(ref)), timeoutMs);
      check(Array.isArray(rows) && rows.length === 1);
      if (!managed) return rows[0];
      if (!confirmGrant) {
        confirmGrant = rows[0].recheckApproval;
        approvalUntil = rows[0].approvalUntil;
      }
      currentHost();
      return rows[0].result;
    });
    const progress = createProgress({ effects, seal, release });
    const address = progress.address(visitKey, revision);
    check(isAssignmentEffects(effects, projectId, address, keySecret));
    const { bindHosted } = assignmentControls({ config, plans: [plan], progress, verifyRoute: verifyCarrier,
      requireHost: currentHost,
      async recheckRoute() {
        if (confirmGrant) await bounded(() => confirmGrant(AbortSignal.timeout(timeoutMs)), timeoutMs);
      },
      async publish(key, at, beforeInsert, requireCurrent) {
        const guarded = { projectId, recordProgress: (value, signal) =>
          effects.recordProgress(value, signal, beforeInsert, requireCurrent) };
        await createProgress({ effects: guarded, seal, release }).save(key, 'prepared', at);
      },
    });
    return bindHosted({ projectId, operator, revision }, visitKey);
  }
  return Object.freeze({ bind });
}

module.exports = { createDevelopmentAssignment };
