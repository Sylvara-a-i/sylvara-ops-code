'use strict';

const { createHmac, randomUUID } = require('node:crypto');
const { isDeepStrictEqual: same } = require('node:util');
const { bounded } = require('../launch-catch-handoff');
const { exact } = require('./evidence');
const { leadDefaults } = require('./lead-business');
const { createLeadClaims } = require('./lead-claims');
const { form1Navigation } = require('./lead-form1-navigation');
const { HEX, ID, hash, requireState } = require('./visit-journal');

// CRM owns corrections. The trusted host supplies a separately approved,
// already-saved version and two independent read-only clients. Neither the
// browser nor a write response may select a record or advance its version.
function createSavedLeadVisit(settings, claimTransport) {
  if (settings?.enabled !== true) return undefined;
  const names = ['enabled', 'env', 'binding', 'now', 'launch', 'keySecret', 'authorize', 'read', 'audit', 'claims'];
  const optIn = Object.hasOwn(settings.launch, 'form1');
  if (optIn) names.push('form1');
  exact(settings, names);
  const pins = names.map(name => settings[name]);
  const { env, binding, now, keySecret, authorize, read, audit, claims } = settings;
  const grant = structuredClone(settings.launch);
  exact(grant, ['environment', 'crmEnvironment', 'projectId', 'operator', 'browser', 'predecessor', 'launchKey',
    'issuedAt', 'expiresAt', 'synthetic', 'automationContained', 'schemaVerified', 'serviceChoices', 'saved',
    ...(optIn ? ['form1'] : [])]);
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
  // The opt-in must be part of the original sealed launch, before Start.
  // Installing an issuer later cannot upgrade a read-only visit.
  const form = optIn ? settings.form1 : {};
  const { accessPage, readApproval, issueOrResume } = form;
  const formFields = ['enabled', 'accessPage', 'readApproval', 'issueOrResume'];
  let navigate;
  if (optIn) {
    exact(form, formFields);
    exact(grant.form1, ['approvalId', 'destinationDigest']);
    check(form.enabled === true && typeof grant.form1.approvalId === 'string' && HEX.test(grant.form1.approvalId)
      && grant.form1.destinationDigest === hash(accessPage)
      && typeof readApproval === 'function' && typeof issueOrResume === 'function'
      && new Set([authorize, read, audit, readApproval, issueOrResume]).size === 5);
    navigate = form1Navigation(accessPage, target);
  }
  const { receipt, reserve } = createLeadClaims(claims, claimTransport);
  const seal = (...parts) => createHmac('sha256', keySecret)
    .update(JSON.stringify(['saved-lead/1', grant, ...parts])).digest('hex');
  const proof = seal('start');
  // Share the existing action slots, including across worker restarts.
  // A disputed edit or issue can never become a new saved-only launch.
  const slot = action => hash(JSON.stringify(['lead-action/1', projectId, launchKey, action]));
  const key = slot('visit');
  const io = work => bounded(work, 3500);

  function current(actor, revision = predecessor) {
    exact(settings, names);
    const at = now();
    check(names.every((name, index) => settings[name] === pins[index]) && same(settings.launch, grant)
      && env.X_ZOHO_CATALYST_ENVIRONMENT === 'Development' && env.ZC_SECURE?.toLowerCase() !== 'override'
      && binding.job.projectId === projectId && binding.operatorDigest === operator
      && Number.isSafeInteger(at) && at >= issuedAt && at < expiresAt
      && actor.projectId === projectId && actor.operator === operator && actor.browser === browser
      && actor.revision === revision);
  }

  async function approved(actor, revision = predecessor) {
    current(actor, revision);
    check(await io(() => authorize(structuredClone(grant))) === true);
    check(await io(() => actor.stillCurrent()) === true);
    current(actor, revision);
  }

  async function history() {
    const previous = await Promise.all(['review', 'confirmed', 'visit', 'form1'].map(action => receipt(slot(action))));
    check(previous[0] === null && previous[1] === null);
    return { visit: previous[2], form1: previous[3] };
  }

  async function verifySaved(actor, revision) {
    current(actor, revision);
    // Capture each read before starting the next. A reused mutable result
    // cannot erase a discrepancy, including edits at the same timestamp.
    check(same(structuredClone(await io(() => read(target))), saved));
    current(actor, revision);
    check(same(structuredClone(await io(() => audit(target))), saved));
  }

  async function verify(actor, claimed = null) {
    await approved(actor);
    check(same(await history(), { visit: claimed, form1: null }));
    await verifySaved(actor, predecessor);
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

  function active(actor, revision, permission) {
    current(actor, revision);
    exact(form, formFields);
    check(form.enabled === true && form.accessPage === accessPage && form.readApproval === readApproval
      && form.issueOrResume === issueOrResume && revision !== predecessor && HEX.test(revision));
    if (permission) {
      const at = now();
      check(Number.isSafeInteger(at) && permission.issuedAt <= at && at < permission.expiresAt);
    }
  }

  async function continuation(actor, token) {
    if (!optIn) {
      check(token === undefined);
      return;
    }
    const { revision } = actor;
    const ref = Object.freeze({ projectId, operator, revision, launchKey, approvalId: grant.form1.approvalId });
    // The second approval is an independent observation, never a boolean
    // supplied by the page. Its window and original claim bind the POST.
    async function verifyAction(claim = null, issued = false) {
      active(actor, revision);
      await approved(actor, revision);
      const { visit, form1 } = await history();
      check(same(form1, claim) && visit && visit.content === seal('visit', visit.owner, revision, proof));
      // Issuing can initialize an intake ID. The original pre-issue CRM
      // readers must never be repinned to a write response.
      if (!issued) await verifySaved(actor, revision);
      active(actor, revision);
      const rows = structuredClone(await io(() => readApproval(ref)));
      check(Array.isArray(rows) && rows.length === 1 && rows[0]);
      const { issuedAt: from, expiresAt: until } = rows[0];
      check(Number.isSafeInteger(from) && Number.isSafeInteger(until)
        && from >= issuedAt && until > from && until <= expiresAt
        && same(rows[0], { purpose: 'assisted_form1', status: 'verified_active', launch: grant, revision,
          visitClaim: visit.content, issuedAt: from, expiresAt: until }));
      // A remote lookup may finish after the original claim has disappeared
      // or changed. Verify both owners again before dispatch and disclosure.
      if (claim) check(same(await history(), { visit, form1: claim }));
      await approved(actor, revision);
      active(actor, revision, rows[0]);
      return { proof: seal('form1', revision, visit.content, from, until), permission: rows[0] };
    }
    const first = await verifyAction();
    if (token === undefined) return first.proof;
    check(token === first.proof);
    const owner = randomUUID();
    const claim = Object.freeze({ key: slot('form1'), owner, content: seal('form1-attempt', owner, token) });
    active(actor, revision, first.permission);
    check(await reserve(claim) === 'inserted');
    const verified = await verifyAction(claim);
    check(verified.proof === token);
    // Only the reviewed private capability may resolve an existing Journey.
    // An uncertain outcome spends this launch permanently, even on restart.
    const response = await io(() => {
      active(actor, revision, verified.permission);
      return issueOrResume(target, saved.modifiedTime);
    });
    const next = navigate(response);
    const final = await verifyAction(claim, true);
    check(final.proof === token);
    return { ...next, assertCurrent: () => active(actor, revision, final.permission) };
  }

  return Object.freeze({ review: prepare, resume: prepare, attach, continuation, confirm() { check(false); } });
}

module.exports = { createSavedLeadVisit };
