'use strict';

const { isDeepStrictEqual } = require('node:util');
const { json } = require('../functions/revenue_desk_call_gateway/lib/http');
const { bounded, createDemoMailEnvelope } = require('../launch-catch-handoff');
const { check, withWorkerView } = require('./ledger');
const { exact, preparePlan, restorePlan, verifyPair } = require('./evidence');
const { developmentSdkReady } = require('./catalyst-insert');
const { createCatalystEffects } = require('./catalyst-effects');
const { createDevelopmentMailSender } = require('./development-mail-transport');
const { bindVoiceCommands } = require('./development-voice-commands');
const { bindInventory } = require('./development-telnyx-inventory');
const { createTelnyxRuntime } = require('./telnyx-runtime');
const { callbackUrls, catalystCallback } = require('./telnyx-callbacks');
const { bindVoiceReadback } = require('./telnyx-route');
const { signedVoicePermit, voiceTerms } = require('./development-voice-permit');
const { terminalHandoff, monitorHandoff } = require('./development-terminal-handoff');

const mode = 'development_voice_v04';
const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

function pin(object, fields) {
  exact(object, fields);
  const values = fields.map(name => object[name]);
  return () => check(Reflect.ownKeys(object).length === fields.length
    && fields.every((name, i) => Object.getOwnPropertyDescriptor(object, name)?.value === values[i]));
}

// Only a private host can supply these capabilities. The HTTP function receives
// the callback alone. The independent monitor and the late-confirmation job
// invoke their respective functions without any caller-selected arguments.
function createDevelopmentVoiceHost(settings, { ready = developmentSdkReady, insert, worker, supervisor } = {}) {
  if (settings?.enabled !== true) return undefined;
  const { env, origin, selector, now, timeoutMs, keySecret, eventSecret, plans, readConfirmation,
    writer, auditor, mail, telnyx, initialize } = settings;
  const { projectId, operator, visitKey, revision } = selector;
  const { tablet, commands, readback: source, callIndex, watchdog } = telnyx;
  const managed = Object.hasOwn(source, 'grant');
  const signed = Object.hasOwn(settings, 'permit');
  const scheduled = Object.hasOwn(settings, 'terminal');
  const monitored = Object.hasOwn(settings, 'monitor');
  check((!monitored || scheduled) && (!supervisor || (monitored && !worker && Object.isFrozen(supervisor))));
  check((!scheduled || signed) && (!worker || (scheduled && Object.isFrozen(worker))));
  // A deployed host must independently read the signed decision. Injected
  // readers belong only to offline transports and cannot rescue a bad grant.
  check(signed ? managed : ready !== developmentSdkReady);
  const readPermit = signed ? signedVoicePermit(settings) : settings.readPermit;
  const inventory = managed ? bindInventory(settings, source.selector, mode, ready, requireHost,
    [readConfirmation, readPermit, telnyx.readConsent, callIndex.readEvidence]) : null;
  const readback = inventory?.readback ?? source;
  const { opensAt, expiresAt, mailFrom, qaMailbox } = mail.approval;
  const releaseFields = ['assistantId', 'assistantVersionId', 'connectionId', 'noticeMediaName',
    'noticeVersion', 'model', 'templateRevision', 'toolSecret', 'publicKey'];
  const pins = [
    pin(settings, ['enabled', 'env', 'origin', 'selector', 'now', 'timeoutMs', 'keySecret', 'eventSecret',
      'plans', 'readConfirmation', signed ? 'permit' : 'readPermit', 'writer', 'auditor', 'mail', 'telnyx', 'initialize',
      ...(scheduled ? ['terminal'] : []), ...(monitored ? ['monitor'] : [])]),
    pin(selector, ['projectId', 'operator', 'visitKey', 'revision']),
    pin(telnyx, [...releaseFields, 'tablet', 'readback', 'readConsent', 'commands', 'callIndex', 'watchdog']),
    pin(tablet, ['auditor', 'readApproval']),
    pin(commands, ['environment', 'accountRef', 'connectionId', 'retries', 'expiresAt', 'app', 'grantDigest']),
    pin(readback, ['accountRef', 'connection', 'readApproval']),
    pin(callIndex, ['key', 'readEvidence']),
    pin(watchdog, ['maxStepMs', 'maxCallMs']),
    pin(mail, ['app', 'approval']),
    pin(writer, ['app', 'projectId']),
  ];
  const urls = callbackUrls(origin);
  if (managed) {
    check(isDeepStrictEqual(source.selector, selector)
      && ![writer.app, auditor, mail.app, commands.app].includes(source.grant.app)
      && source.grant.connectionId !== mail.approval.connectionLinkName);
  }
  const pinReader = pin(readback.connection, ['enabled', 'environment', 'accountRef', 'connectionId',
    'expiresAt', 'readOnly', 'retries', 'fetch']);
  check(urls.catalyst && [operator, visitKey, revision].every(hex)
    && typeof projectId === 'string' && /^[1-9][0-9]{0,29}$/.test(projectId)
    && writer.projectId === projectId && mail.approval.projectId === projectId
    && mail.approval.visitKey === visitKey && Object.isFrozen(mail.approval)
    && Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 5000
    && [keySecret, eventSecret].every(k => typeof k === 'string' && k.length >= 32) && keySecret !== eventSecret
    && Array.isArray(plans) && plans.length === 1 && Buffer.isBuffer(callIndex.key) && callIndex.key.length === 32);
  const roles = [readConfirmation, readPermit, telnyx.readConsent, tablet.readApproval, readback.readApproval,
    readback.connection.fetch, callIndex.readEvidence];
  check(roles.every(fn => typeof fn === 'function' && fn !== globalThis.fetch) && new Set(roles).size === roles.length
    && typeof initialize === 'function' && typeof now === 'function' && typeof ready === 'function'
    && commands.environment === 'Development' && commands.accountRef === readback.accountRef
    && typeof commands.connectionId === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,99}$/.test(commands.connectionId)
    && commands.connectionId !== mail.approval.connectionLinkName
    && commands.connectionId !== readback.connection.connectionId && commands.retries === 0
    && readback.connection.enabled === true && readback.connection.environment === 'Development'
    && readback.connection.readOnly === true && readback.connection.retries === 0
    && readback.connection.accountRef === readback.accountRef
    // Leave time to observe and terminate a leg admitted near closing.
    && [commands.expiresAt, readback.connection.expiresAt].every(end =>
      Number.isSafeInteger(end) && end >= expiresAt + watchdog.maxCallMs + timeoutMs)
    && hex(commands.grantDigest));
  const catalog = structuredClone(plans);
  const plan = preparePlan(catalog[0], keySecret);
  check(plan.route.inboundWebhookUrl === urls.event && opensAt >= plan.route.opensAt && expiresAt <= plan.route.expiresAt);
  createDemoMailEnvelope({ keySecret, mailFrom, qaMailbox, binding: plan.route.binding }, visitKey);
  const indexKey = Buffer.from(callIndex.key);
  const clients = [writer.app, auditor, tablet.auditor, mail.app, commands.app];
  const targets = clients.map(client => client.config);
  check([writer.app, mail.app, commands.app].every(client => client !== auditor && client !== tablet.auditor));
  const permit = voiceTerms(settings);
  function requireHost(disconnecting = false) {
    worker?.verify();
    supervisor?.verify();
    pins.forEach(requirePin => requirePin());
    if (!disconnecting) {
      pinReader();
      inventory?.current();
    }
    check(env.X_ZOHO_CATALYST_ENVIRONMENT === 'Development' && env.ZC_SECURE?.toLowerCase() !== 'override'
      && (!env.X_ZOHO_CATALYST_IS_LOCAL || env.X_ZOHO_CATALYST_IS_LOCAL === 'false')
      && (!env.ZC_LOG_LVL || env.ZC_LOG_LVL === 'NONE') && !env.DEBUG && ready() === true
      && clients.every((client, i) => client.config === targets[i] && Object.isFrozen(client.config)
        && client.config.projectId === projectId && client.config.environment?.toLowerCase() === 'development')
      && isDeepStrictEqual(plans, catalog) && indexKey.equals(callIndex.key));
  }
  requireHost();
  const sendCommand = bindVoiceCommands(commands, now, keySecret, timeoutMs);

  // A separate, revocable authorization is required even if the route exists.
  // Neither an active tablet session nor the managed GET grant can supply it.
  async function requirePermit(signal = AbortSignal.timeout(timeoutMs), dispatch = false, checkVeto) {
    const ref = Object.freeze({ ...selector });
    const limit = Math.min(expiresAt, readback.connection.expiresAt);
    let previous = opensAt;
    let deadline = performance.now() + timeoutMs;
    function remaining() {
      signal.throwIfAborted();
      requireHost();
      const at = now();
      const tick = performance.now();
      check(Number.isSafeInteger(at) && at >= previous && at < limit && tick < deadline);
      previous = at;
      deadline = Math.min(deadline, tick + (limit - at));
      return Math.ceil(deadline - tick);
    }
    async function confirm() {
      const rows = await bounded(() => readPermit(ref, signal, dispatch), remaining());
      remaining();
      check(Array.isArray(rows) && rows.length === 1 && isDeepStrictEqual(rows[0], permit));
    }
    await confirm();
    if (checkVeto) {
      // Recheck withdrawal and, for dispatch, tablet Stop exactly once.
      // All three reads share the original deadline. Each store can prove
      // only its own last observation, never an atomic cross-store decision.
      await bounded(checkVeto, remaining());
      await confirm();
    }
  }

  async function request(packet, recheck, beforePost) {
    const { signal } = packet;
    const disconnecting = packet.path.endsWith('/hangup');
    check(!supervisor || disconnecting);
    requireHost(disconnecting);
    signal.throwIfAborted();
    check(now() < commands.expiresAt);
    // The wire verifies the signed leg and the shared store owns each claim.
    // A stop while fetching credentials still vetoes every new action. Keep
    // the already claimed disconnect available for the independent monitor.
    return sendCommand(packet, async () => {
      if (!disconnecting) {
        await recheck();
        await requirePermit(signal);
        await beforePost(signal);
        check(now() < expiresAt && now() >= opensAt);
      }
      requireHost(disconnecting);
      signal.throwIfAborted();
    });
  }

  async function run(operation, monitor = false, watchTarget, callbackStarted) {
    requireHost();
    const account = bindVoiceReadback({ mode, now, timeoutMs, keySecret, readConfirmation, callbackStarted,
      telnyx: { ...telnyx, readback, request } });
    const effects = createCatalystEffects({ environment: 'development', table: 'DemoVoiceEffectsV1',
      writer, auditor, keySecret, timeoutMs }, insert, (worker || supervisor) && requireHost);
    // An expired Mail window must not strand an admitted leg. Monitoring
    // never needs a sender. Late callbacks can still record terminal facts.
    const delivery = monitor || now() >= expiresAt
      ? { mailAliasOnly: true, mailProjectId: projectId, submit() { throw new Error('Delivery closed.'); } }
      : createDevelopmentMailSender({ enabled: true, aliasOnly: true, ...mail, keySecret, now, timeoutMs },
        { env, ready });
    const config = { mode, now, timeoutMs, keySecret, eventSecret, readConfirmation, mailFrom, qaMailbox, ...delivery,
      telnyx: { ...Object.fromEntries(releaseFields.map(key => [key, telnyx[key]])), ...account,
        effects, requirePermit, catalyst: { env },
        ...(scheduled && !monitor ? { terminal: terminalHandoff(settings, requirePermit, worker, account.replyDeadline) } : {}),
        ...(supervisor && !watchTarget ? { supervisor: monitorHandoff(settings, requirePermit, supervisor) } : {}),
        ...(watchTarget ? { watchTarget } : {}),
        tablet: { projectId, operator, auditor: tablet.auditor,
          readApproval(ref) {
            requireHost();
            check(ref.visitKey === visitKey && ref.revision === revision);
            return tablet.readApproval(ref);
          } } } };
    return withWorkerView(now, verifyPair.bind(null, keySecret), ledger => {
      const runtime = createTelnyxRuntime({ config, ledger, plans: [plan],
        restore: (row, historical) => restorePlan(ledger, [plan], keySecret, row, historical),
        refreshReceipt: () => { throw new Error('Receipt reader unavailable.'); } });
      return operation(runtime, account.replyStatus);
    });
  }

  if (supervisor) return Object.freeze({
    async watchVisit(...args) {
      check(!args.length);
      return run(host => host.watchVisit(target => run(runtime => runtime.inspect(), true, target)), true);
    },
  });
  if (worker) return Object.freeze({
    async settleVisit(...args) {
      check(!args.length);
      return run(runtime => runtime.settleVisit());
    },
  });
  return Object.freeze({
    async callback(req, res, callbackStarted = performance.now()) {
      try {
        await run((runtime, replyStatus) => catalystCallback({ origin, projectId, env, initialize, runtime, timeoutMs,
          replyStatus })(req, res),
          false, undefined, callbackStarted);
      } catch {
        if (!res.headersSent && !res.writableEnded) json(res, 409, { accepted: false });
      }
    },
    async inspect(...args) {
      check(!args.length);
      return run(runtime => runtime.inspect(), true);
    },
    async reconcileTerminal(...args) {
      check(!args.length);
      return run(runtime => runtime.reconcileTerminal({ ...selector }));
    },
  });
}

module.exports = { createDevelopmentVoiceHost };
