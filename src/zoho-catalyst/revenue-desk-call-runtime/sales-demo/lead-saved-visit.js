'use strict';

const { createHmac, randomUUID } = require('node:crypto');
const { isDeepStrictEqual: same } = require('node:util');
const { bounded } = require('../launch-catch-handoff');
const { exact } = require('./evidence');
const { leadDefaults } = require('./lead-business');
const { createLeadClaims } = require('./lead-claims');
const { HEX, ID, hash, requireState } = require('./visit-journal');

// CRM owns corrections. The trusted host supplies a separately approved,
// already-saved version and two independent read-only clients. Neither the
// browser nor a write response may select a record or advance its version.
function createSavedLeadVisit(settings, claimTransport) {
  if (settings?.enabled !== true) return undefined;
  const names = ['enabled', 'env', 'binding', 'now', 'launch', 'keySecret', 'authorize', 'read', 'audit', 'claims'];
  exact(settings, names);
  const pins = names.map(name => settings[name]);
  const { env, binding, now, keySecret, authorize, read, audit, claims } = settings;
  const grant = structuredClone(settings.launch);
  exact(grant, ['environment', 'crmEnvironment', 'projectId', 'operator', 'browser', 'predecessor', 'launchKey',
    'issuedAt', 'expiresAt', 'synthetic', 'automationContained', 'schemaVerified', 'serviceChoices', 'saved']);
  const { projectId, operator, browser, predecessor, launchKey, issuedAt, expiresAt, saved, serviceChoices } = grant;
  exact(saved, ['target', 'environment', 'eligible', 'unconverted', 'modifiedTime', 'fields']);
  exact(saved.target, ['orgHash', 'module', 'leadId']);
  const target = Object.freeze(saved.target);
  const check = valid => requireState(valid, 409);
  check(grant.environment === 'Development' && grant.crmEnvironment === 'sandbox'
    && grant.synthetic === true && grant.automationContained === true && grant.schemaVerified === true
    && typeof projectId === 'string' && ID.test(projectId) && projectId === binding.job.projectId
    && operator === binding.operatorDigest && claims?.enabled === true && claims.projectId === projectId
    && claims.env === env && typeof keySecret === 'string' && keySecret.length >= 32 && keySecret !== claims.keySecret
    && [now, authorize, read, audit].every(fn => typeof fn === 'function') && new Set([authorize, read, audit]).size === 3
    && [operator, browser, predecessor, launchKey, target.orgHash].every(value => typeof value === 'string' && HEX.test(value))
    && saved.environment === 'sandbox' && saved.eligible === true && saved.unconverted === true
    && target.module === 'Leads' && typeof target.leadId === 'string' && /^[1-9]\d{9,29}$/.test(target.leadId)
    && typeof saved.modifiedTime === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$/.test(saved.modifiedTime)
    && Number.isSafeInteger(issuedAt) && issuedAt > 0 && Date.parse(saved.modifiedTime) <= issuedAt
    && Number.isSafeInteger(expiresAt) && expiresAt > issuedAt && expiresAt - issuedAt <= 30 * 60_000
    && Array.isArray(serviceChoices) && serviceChoices.length > 0 && serviceChoices.length <= 100
    && new Set(serviceChoices).size === serviceChoices.length
    && serviceChoices.every(name => typeof name === 'string' && name.length && name.length <= 120
      && name === name.trim() && !/[,<>\p{C}]/u.test(name)));
  const defaults = leadDefaults(saved.fields);
  check(defaults.companyName && (saved.fields.Services_Handled ?? []).every(name => serviceChoices.includes(name)));
  const { receipt, reserve } = createLeadClaims(claims, claimTransport);
  const seal = (...parts) => createHmac('sha256', keySecret)
    .update(JSON.stringify(['saved-lead/1', grant, ...parts])).digest('hex');
  const proof = seal('start');
  // Share the existing action slots, including across worker restarts.
  // A disputed edit or issue can never become a new saved-only launch.
  const slot = action => hash(JSON.stringify(['lead-action/1', projectId, launchKey, action]));
  const key = slot('visit');
  const io = work => bounded(work, 3500);

  function current(actor) {
    exact(settings, names);
    const at = now();
    check(names.every((name, index) => settings[name] === pins[index]) && same(settings.launch, grant)
      && env.X_ZOHO_CATALYST_ENVIRONMENT === 'Development' && env.ZC_SECURE?.toLowerCase() !== 'override'
      && binding.job.projectId === projectId && binding.operatorDigest === operator
      && Number.isSafeInteger(at) && at >= issuedAt && at < expiresAt
      && actor.projectId === projectId && actor.operator === operator && actor.browser === browser
      && actor.revision === predecessor);
  }

  async function approved(actor) {
    current(actor);
    check(await io(() => authorize(structuredClone(grant))) === true);
    check(await io(() => actor.stillCurrent()) === true);
    current(actor);
  }

  async function verify(actor, claimed = null) {
    await approved(actor);
    const previous = await Promise.all(['review', 'confirmed', 'visit', 'form1'].map(action => receipt(slot(action))));
    check(same(previous, [null, null, claimed, null]));
    current(actor);
    // Capture each read before starting the next. A reused mutable result
    // cannot erase a discrepancy, including edits at the same timestamp.
    check(same(structuredClone(await io(() => read(target))), saved));
    current(actor);
    check(same(structuredClone(await io(() => audit(target))), saved));
    await approved(actor);
  }

  async function prepare(actor) {
    await verify(actor);
    return Object.freeze({ leadDefaults: defaults, proof, leadUntil: expiresAt });
  }

  async function attach(actor, token, revision, visit) {
    check(token === proof && typeof revision === 'string' && HEX.test(revision)
      && revision !== predecessor && visit.companyName === defaults.companyName);
    await verify(actor);
    const owner = randomUUID();
    const claim = Object.freeze({ key, owner, content: seal('visit', owner, revision, proof) });
    check(await reserve(claim) === 'inserted');
    // A lost reply or withdrawal leaves the slot spent. Recheck after the
    // reservation and before the operator writes the actual visit.
    await verify(actor, claim);
  }

  return Object.freeze({ review: prepare, resume: prepare, attach,
    confirm() { check(false); },
    continuation(actor, token) { check(token === undefined); } });
}

module.exports = { createSavedLeadVisit };
