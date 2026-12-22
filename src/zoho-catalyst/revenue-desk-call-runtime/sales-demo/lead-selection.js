'use strict';

const { createHmac, randomUUID } = require('node:crypto');
const { isDeepStrictEqual: same } = require('node:util');
const { bounded } = require('../launch-catch-handoff');
const { unwrapRows } = require('../functions/revenue_desk_call_gateway/lib/catalyst-store');
const { developmentSdkReady } = require('./catalyst-insert');
const { exact } = require('./evidence');
const { claimSlot, openClaim, createDirectLeadClaims } = require('./lead-claims');
const { savedActionKey, savedLaunchDefaults } = require('./lead-saved-visit');
const { EVENTS, DIRECT_EVENTS, HEX, ID, hash, requireState: check } = require('./visit-journal');

const REVIEW_OWNER = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

function selectionSlot(launch, action) {
  return hash(JSON.stringify(['saved-lead-selection/1', launch.projectId, launch.operator, launch.predecessor, action]));
}

// Rival tabs, browsers and Leads compete for the same idle revision.
// The complete approval stays in the private host. The table receives
// only the random review owner and an opaque commitment via reserve().
function savedLeadDecision(review, selectionKey, action) {
  exact(review, ['owner', 'launch']);
  const { owner, launch } = review;
  check(typeof owner === 'string' && REVIEW_OWNER.test(owner)
    && typeof selectionKey === 'string' && selectionKey.length >= 32 && ['select', 'withdraw'].includes(action));
  savedLaunchDefaults(launch);
  const key = selectionSlot(launch, action);
  const content = createHmac('sha256', selectionKey)
    .update(JSON.stringify(['saved-lead-decision/1', key, owner, launch])).digest('hex');
  return Object.freeze({ key, owner, content });
}

// The private reviewer retains this reference for an unused, expired
// selection. A later shop never needs the previous business fields.
function directSelectionReference({ owner, launch }) {
  savedLaunchDefaults(launch);
  check(!Object.hasOwn(launch, 'form1'));
  return Object.freeze({ owner, launchKey: launch.launchKey, expiresAt: launch.expiresAt,
    digest: hash(JSON.stringify(launch)) });
}

function directDecisions(review, selectionKey) {
  const hasPrior = Object.hasOwn(review, 'expired');
  exact(review, hasPrior ? ['owner', 'launch', 'expired'] : ['owner', 'launch']);
  const { owner, launch, expired = [] } = review;
  const { browser, saved, issuedAt } = launch;
  const veto = savedLeadDecision({ owner, launch }, selectionKey, 'withdraw');
  // Bound the single independent lookup. A longer or incomplete history
  // needs reconciliation, never a new first selection on the same revision.
  check(Array.isArray(expired) && (!hasPrior || expired.length > 0) && expired.length <= 4);
  const previous = [], owners = new Set(), launches = new Set();
  let key = selectionSlot(launch, 'select'), last = 0;
  function decision(ref) {
    exact(ref, ['owner', 'launchKey', 'expiresAt', 'digest']);
    const { owner: id, launchKey, expiresAt, digest } = ref;
    check(typeof id === 'string' && REVIEW_OWNER.test(id) && !owners.has(id)
      && [launchKey, digest].every(value => typeof value === 'string' && HEX.test(value))
      && !launches.has(launchKey) && Number.isSafeInteger(expiresAt) && expiresAt > last);
    const content = createHmac('sha256', selectionKey).update(JSON.stringify([
      'direct-selection/1', key, browser, saved.target.orgHash, id, launchKey, expiresAt, digest,
    ])).digest('hex');
    return Object.freeze({ key, owner: id, content });
  }
  for (const ref of expired) {
    const prior = decision(ref);
    check(ref.expiresAt <= issuedAt);
    previous.push({ prior, visit: savedActionKey(launch.projectId, ref.launchKey, 'visit') });
    owners.add(ref.owner);
    launches.add(ref.launchKey);
    last = ref.expiresAt;
    // Two independently approved replacements must still race for one slot.
    key = hash(JSON.stringify(['direct-next-selection/1', key, prior.content]));
  }
  return { selected: decision(directSelectionReference(review)), veto, previous };
}

// One authenticated tablet per operator and idle revision. The stored
// browser digest is a comparison value only. A Lead still needs its own
// live authorization and expiring review before any details can appear.
function directPairKey(projectId, operator, predecessor) {
  check(typeof projectId === 'string' && ID.test(projectId)
    && [operator, predecessor].every(value => typeof value === 'string' && HEX.test(value)));
  return hash(JSON.stringify(['direct-tablet/1', projectId, operator, predecessor]));
}

function pairDirectTablet({ binding, saved, scope, source, signal, predecessor, env, openWriter }) {
  exact(source, ['enabled', 'claimKey', 'auditor', 'timeoutMs']);
  const { projectId, operator, browser } = scope;
  const key = directPairKey(projectId, operator, predecessor);
  const { claimKey, auditor, timeoutMs } = source;
  check(Object.isFrozen(source) && source.enabled === true && scope.action === 'pair'
    && binding.target === 'demo_direct_operator' && binding.operatorDigest === operator
    && projectId === binding.job.projectId && predecessor === scope.revision
    && typeof browser === 'string' && HEX.test(browser) && typeof claimKey === 'string' && claimKey.length >= 32
    && ![saved.receiptKeySha256, saved.selectionKeySha256].includes(hash(claimKey)));
  const writer = openWriter();
  Object.freeze(writer.config);
  return async function pair({ ready, insert }, checkActor) {
    const claims = createDirectLeadClaims({ enabled: true, env, projectId, writer, auditor, keySecret: claimKey, timeoutMs },
      { insert, ready() {
        signal.throwIfAborted();
        checkActor();
        return env.SYLVARA_DIRECT_SAVED_LEAD === 'enabled' && ready() === true;
      } });
    const status = await claims.reserve({ key, owner: randomUUID(), content: browser });
    check(['inserted', 'duplicate'].includes(status));
    return (await claims.receipt(key))?.content === browser;
  };
}

// Accept an exact private review, never a browser-selected identifier.
// The separate Form 1 worker can use authorize without either CRM reader
// or a writable claim store. A withdrawal vetoes the entire revision.
function createSavedLeadSelection(settings, ready) {
  return selectionFor(EVENTS, settings, ready);
}

function createDirectLeadSelection(settings, ready) {
  return selectionFor(DIRECT_EVENTS, settings, ready);
}

function selectionFor(journal, settings, ready = developmentSdkReady) {
  if (settings?.enabled !== true) return undefined;
  const fields = ['enabled', 'env', 'review', 'auditor', 'claimKey', 'selectionKey', 'authorize', 'now', 'timeoutMs'];
  exact(settings, fields);
  const pins = fields.map(name => settings[name]);
  const { env, auditor, claimKey, selectionKey, authorize: approved, now, timeoutMs } = settings;
  const { config, credential } = auditor;
  const review = structuredClone(settings.review);
  const { launch } = review;
  const { projectId, operator, browser, predecessor, issuedAt, expiresAt } = launch;
  const { selected, veto, previous } = journal === DIRECT_EVENTS ? directDecisions(review, selectionKey)
    : { selected: savedLeadDecision(review, selectionKey, 'select'),
      veto: savedLeadDecision(review, selectionKey, 'withdraw'), previous: [] };
  check(typeof claimKey === 'string' && claimKey.length >= 32 && claimKey !== selectionKey
    && [approved, now, ready].every(fn => typeof fn === 'function')
    && Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 3500);
  const slots = [selected, veto].map(item => claimSlot(projectId, item.key, journal));
  const pair = journal === DIRECT_EVENTS && directPairKey(projectId, operator, predecessor);
  const pairing = pair && claimSlot(projectId, pair, journal);
  if (pair) slots.push(pairing);
  for (const { prior, visit } of previous) {
    slots.push(claimSlot(projectId, prior.key, journal), claimSlot(projectId, visit, journal));
  }
  const list = column => slots.map(slot => "'" + slot[column] + "'").join(',');
  // One snapshot needs room for the valid rows and at least one conflict.
  // A prior Start claim, withdrawal or partial index match blocks recovery.
  const query = idle => 'SELECT * FROM ' + journal + ' WHERE OPERATION_KEY IN ('
    + list('OPERATION_KEY') + (idle ? ",'" + predecessor + "'" : '')
    + ') OR REVISION_KEY IN (' + list('REVISION_KEY') + ') LIMIT ' + (pair ? 3 + previous.length : 2);

  function current(signal) {
    const at = now();
    exact(settings, fields);
    check(fields.every((name, i) => settings[name] === pins[i]) && same(settings.review, review)
      && (signal === undefined || (signal instanceof AbortSignal && !signal.aborted))
      && Number.isSafeInteger(at) && issuedAt <= at && at < expiresAt
      && ready() === true && env.X_ZOHO_CATALYST_ENVIRONMENT === 'Development'
      && (journal !== DIRECT_EVENTS || env.SYLVARA_DIRECT_SAVED_LEAD === 'enabled')
      && env.ZC_SECURE?.toLowerCase() !== 'override' && auditor.config === config && Object.isFrozen(config)
      && config.projectId === projectId && config.environment.toLowerCase() === 'development'
      && auditor.credential === credential && credential.strictScope === true && credential.getCurrentUser() === 'admin');
  }
  current();

  async function inspect(candidate, signal, idle, permitEmpty) {
    let closed = false;
    try {
      current(signal);
      check(same(candidate, launch));
      let rows = await bounded(async () => {
        check(await approved(structuredClone(launch), signal) === true && !closed);
        current(signal);
        return unwrapRows(await auditor.zcql().executeZCQLQuery(query(idle)), journal);
      }, timeoutMs);
      current(signal);
      if (pair) {
        check(new Set(rows.map(row => row.ROWID)).size === rows.length);
        const matching = rows.filter(row => row.OPERATION_KEY === pairing.OPERATION_KEY);
        check(matching.length === 1 && openClaim(matching[0], projectId, claimKey, pair, journal).claim.content === browser);
        rows = rows.filter(row => row !== matching[0]);
        for (const { prior } of previous) {
          const index = claimSlot(projectId, prior.key, journal).OPERATION_KEY;
          const found = rows.filter(row => row.OPERATION_KEY === index);
          check(found.length === 1 && same(openClaim(found[0], projectId, claimKey, prior.key, journal).claim, prior));
          rows = rows.filter(row => row.OPERATION_KEY !== index);
        }
      }
      if (permitEmpty && same(candidate, launch) && rows.length === 0) return false;
      check(same(candidate, launch) && rows.length === 1
        && same(openClaim(rows[0], projectId, claimKey, selected.key, journal).claim, selected));
      return true;
    } catch {
      throw new Error('Saved Lead selection unavailable.');
    } finally {
      closed = true;
    }
  }

  const authorize = (candidate, signal, idle = false) => inspect(candidate, signal, idle, false);

  function resolver(lead) {
    function bound() {
      check(lead.enabled === true && lead.env === env && lead.now === now && lead.authorize === approved
        && ![lead.read, lead.audit, lead.form1?.readApproval, lead.form1?.issueOrResume, lead.form1?.verifyIssued].includes(approved)
        && lead.claims.keySecret === claimKey && lead.keySecret !== selectionKey
        && (journal === DIRECT_EVENTS) === (lead.binding.target === 'demo_direct_operator')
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

  // The CRM action can distinguish an unused slot from an exact replay.
  // A veto, another selection or a concurrent Start must fail both reads.
  return Object.freeze({ authorize, resolver, ...(journal === DIRECT_EVENTS
    ? { selected, alreadySelected: signal => inspect(launch, signal, true, true) } : {}) });
}

// Share the saved selection and claim checks across both operator packages.
// Only a verified private entry can supply the writer and the project scope.
function resolveSavedLead({ binding, saved, scope, source, signal, predecessor, env, now,
  openWriter, form1Bridge }, ready = developmentSdkReady) {
  const direct = binding.target === 'demo_direct_operator';
  const assisted = Object.hasOwn(saved, 'form1HostSha256');
  check(!direct || (!assisted && !form1Bridge && scope.revision === predecessor
    && ['lead-review', 'lead-prepare', 'start'].includes(scope.action)));
  signal.throwIfAborted();
  const names = ['enabled', 'review', 'authorize', 'read', 'audit', 'auditor', 'keySecret',
    'claimKey', 'selectionKey', 'timeoutMs'];
  exact(source, names);
  check(Object.isFrozen(source) && Reflect.ownKeys(source).length === names.length
    && names.every(name => Object.hasOwn(Object.getOwnPropertyDescriptor(source, name), 'value')));
  const { review, authorize, read, audit, auditor, keySecret, claimKey, selectionKey, timeoutMs } = source;
  const { launch } = review;
  const secrets = [keySecret, claimKey, selectionKey];
  check(source.enabled === true && Object.hasOwn(launch, 'form1') === assisted
    && secrets.every(key => typeof key === 'string' && key.length >= 32)
    && new Set([...secrets.map(hash), saved.receiptKeySha256]).size === 4
    && (direct ? hash(selectionKey) === saved.selectionKeySha256
      : !secrets.map(hash).includes(saved.eventKeySha256)));
  const writer = openWriter();
  Object.freeze(writer.config);
  const { projectId } = scope;
  check(writer.config.projectId === projectId && writer.config.environment.toLowerCase() === 'development'
    && writer.credential.strictScope === true && writer.credential.getCurrentUser() === 'admin'
    && writer !== auditor && writer.credential !== auditor.credential);
  const common = { enabled: true, env };
  const select = direct ? createDirectLeadSelection : createSavedLeadSelection;
  const selection = select({ ...common, now, review, authorize, auditor, claimKey, selectionKey, timeoutMs }, ready);
  const claims = Object.freeze({ ...common, projectId, writer, auditor, keySecret: claimKey, timeoutMs });
  const lead = Object.freeze({ ...common, now, binding, launch, keySecret, authorize, read, audit, claims,
    ...(assisted ? { form1: form1Bridge(launch, saved.form1HostSha256) } : {}) });
  return selection.resolver(lead)(scope, signal, predecessor);
}

module.exports = { savedLeadDecision, createSavedLeadSelection, createDirectLeadSelection, resolveSavedLead,
  directPairKey, pairDirectTablet, directSelectionReference, directDecisions };
