'use strict';

const { createHmac } = require('node:crypto');
const { isDeepStrictEqual: same } = require('node:util');
const { bounded } = require('../launch-catch-handoff');
const { unwrapRows } = require('../functions/revenue_desk_call_gateway/lib/catalyst-store');
const { developmentSdkReady } = require('./catalyst-insert');
const { exact } = require('./evidence');
const { claimSlot, openClaim } = require('./lead-claims');
const { savedLaunchDefaults } = require('./lead-saved-visit');
const { EVENTS, HEX, hash, requireState: check } = require('./visit-journal');

// Rival tabs, browsers and Leads compete for the same idle revision.
// The complete approval stays in the private host. The table receives
// only the random review owner and an opaque commitment via reserve().
function savedLeadDecision(review, selectionKey, action) {
  exact(review, ['owner', 'launch']);
  const { owner, launch } = review;
  check(typeof owner === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(owner)
    && typeof selectionKey === 'string' && selectionKey.length >= 32 && ['select', 'withdraw'].includes(action));
  savedLaunchDefaults(launch);
  const key = hash(JSON.stringify(['saved-lead-selection/1', launch.projectId, launch.operator, launch.predecessor, action]));
  const content = createHmac('sha256', selectionKey)
    .update(JSON.stringify(['saved-lead-decision/1', key, owner, launch])).digest('hex');
  return Object.freeze({ key, owner, content });
}

// Accept an exact private review, never a browser-selected identifier.
// The separate Form 1 worker can use authorize without either CRM reader
// or a writable claim store. A withdrawal vetoes the entire revision.
function createSavedLeadSelection(settings, ready = developmentSdkReady) {
  if (settings?.enabled !== true) return undefined;
  const fields = ['enabled', 'env', 'review', 'auditor', 'claimKey', 'selectionKey', 'authorize', 'now', 'timeoutMs'];
  exact(settings, fields);
  const pins = fields.map(name => settings[name]);
  const { env, auditor, claimKey, selectionKey, authorize: approved, now, timeoutMs } = settings;
  const { config, credential } = auditor;
  const review = structuredClone(settings.review);
  const { launch } = review;
  const { projectId, operator, browser, predecessor, issuedAt, expiresAt } = launch;
  const selected = savedLeadDecision(review, selectionKey, 'select');
  const veto = savedLeadDecision(review, selectionKey, 'withdraw');
  check(typeof claimKey === 'string' && claimKey.length >= 32 && claimKey !== selectionKey
    && [approved, now, ready].every(fn => typeof fn === 'function')
    && Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 3500);
  const slots = [selected, veto].map(item => claimSlot(projectId, item.key));
  const list = column => slots.map(slot => "'" + slot[column] + "'").join(',');
  // One snapshot checks both indexes of both slots. Even a partial
  // conflict or a second row is a refusal, independent of row order.
  const query = idle => 'SELECT * FROM DemoOperatorEventsV1 WHERE OPERATION_KEY IN ('
    + list('OPERATION_KEY') + (idle ? ",'" + predecessor + "'" : '')
    + ') OR REVISION_KEY IN (' + list('REVISION_KEY') + ') LIMIT 2';

  function current(signal) {
    const at = now();
    exact(settings, fields);
    check(fields.every((name, i) => settings[name] === pins[i]) && same(settings.review, review)
      && (signal === undefined || (signal instanceof AbortSignal && !signal.aborted))
      && Number.isSafeInteger(at) && issuedAt <= at && at < expiresAt
      && ready() === true && env.X_ZOHO_CATALYST_ENVIRONMENT === 'Development'
      && env.ZC_SECURE?.toLowerCase() !== 'override' && auditor.config === config && Object.isFrozen(config)
      && config.projectId === projectId && config.environment.toLowerCase() === 'development'
      && auditor.credential === credential && credential.strictScope === true && credential.getCurrentUser() === 'admin');
  }
  current();

  async function authorize(candidate, signal, idle = false) {
    let closed = false;
    try {
      current(signal);
      check(same(candidate, launch));
      const rows = await bounded(async () => {
        check(await approved(structuredClone(launch), signal) === true && !closed);
        current(signal);
        return unwrapRows(await auditor.zcql().executeZCQLQuery(query(idle)), EVENTS);
      }, timeoutMs);
      current(signal);
      check(same(candidate, launch) && rows.length === 1
        && same(openClaim(rows[0], projectId, claimKey, selected.key).claim, selected));
      return true;
    } catch {
      throw new Error('Saved Lead selection unavailable.');
    } finally {
      closed = true;
    }
  }

  function resolver(lead) {
    function bound() {
      check(lead.enabled === true && lead.env === env && lead.now === now && lead.authorize === approved
        && ![lead.read, lead.audit, lead.form1?.readApproval, lead.form1?.issueOrResume, lead.form1?.verifyIssued].includes(approved)
        && lead.claims.keySecret === claimKey && lead.keySecret !== selectionKey
        && lead.binding.job.projectId === projectId && lead.binding.operatorDigest === operator
        && same(lead.launch, launch));
    }
    bound();
    return async function resolve(scope, signal, previous) {
      exact(scope, ['projectId', 'operator', 'browser', 'revision', 'action']);
      check(signal instanceof AbortSignal && previous === predecessor && scope.projectId === projectId
        && scope.operator === operator && scope.browser === browser && typeof scope.revision === 'string'
        && HEX.test(scope.revision) && (scope.revision === predecessor
          ? ['lead-review', 'lead-prepare', 'start'] : ['request', 'lead-continue']).includes(scope.action));
      bound();
      const fields = Object.keys(lead);
      const pins = fields.map(name => lead[name]);
      const idle = scope.revision === predecessor;
      await authorize(lead.launch, signal, idle);
      bound();
      // The handler closes its lookup signal on return. Later authorization
      // checks read a fresh snapshot under their own deadline. Keep the
      // original capabilities live through the final tablet readback.
      return Object.freeze({ ...lead, authorize: candidate => authorize(candidate, undefined, idle), get enabled() {
        current();
        bound();
        exact(lead, fields);
        check(fields.every((name, index) => lead[name] === pins[index]));
        return true;
      } });
    };
  }

  return Object.freeze({ authorize, resolver });
}

module.exports = { savedLeadDecision, createSavedLeadSelection };
