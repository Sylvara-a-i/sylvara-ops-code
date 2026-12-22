'use strict';

const { randomUUID } = require('node:crypto');
const { isDeepStrictEqual: same, types } = require('node:util');
const { bounded } = require('../launch-catch-handoff');
const { requireState } = require('./visit-journal');
const { leadReview } = require('./lead-business');
const { reviewedPatch } = require('./lead-visit');
const { createLeadClaims } = require('./lead-claims');
const { createSavedLeadVisit, savedLaunchDefaults, savedVisitKeys } = require('./lead-saved-visit');

const check = ok => requireState(ok, 409);
const leadFields = ['enabled', 'env', 'binding', 'now', 'launch', 'keySecret', 'authorize', 'read', 'audit', 'claims'];

function privateRole(role, methods) {
  const names = ['enabled', ...methods];
  check(!types.isProxy(role) && Object.isFrozen(role) && Object.getPrototypeOf(role) === Object.prototype
    && Reflect.ownKeys(role).length === names.length && names.every(name =>
      Object.hasOwn(Object.getOwnPropertyDescriptor(role, name) ?? {}, 'value')));
}

// Both roles must reopen the original selection. A changed browser, launch
// epoch or claim store cannot turn a spent correction into a fresh attempt.
function context(lead, role, methods, transport) {
  privateRole(role, methods);
  check(lead && !types.isProxy(lead) && Object.getPrototypeOf(lead) === Object.prototype
    && Reflect.ownKeys(lead).length === leadFields.length && leadFields.every(name => Object.hasOwn(lead, name))
    && lead.enabled === true);
  const pins = leadFields.map(name => lead[name]);
  const { env, binding, now, keySecret, authorize, claims } = lead;
  const { origin } = binding;
  const original = structuredClone(lead.launch);
  check(!Object.hasOwn(original, 'form1'));
  savedLaunchDefaults(original);
  const { projectId, operator, browser, predecessor, launchKey, issuedAt, expiresAt } = original;
  const reference = Object.freeze({ projectId, operator, browser, predecessor, launchKey });
  const readers = [authorize, lead.read, lead.audit, ...methods.map(name => role[name])];
  check(readers.every(fn => typeof fn === 'function') && new Set(readers).size === readers.length
    && typeof now === 'function' && typeof keySecret === 'string' && keySecret.length >= 32
    && claims?.enabled === true && claims.projectId === projectId && claims.env === env && claims.keySecret !== keySecret);
  const { history, reserve } = createLeadClaims(claims, transport);
  const { slot, seal } = savedVisitKeys(original, keySecret);
  const keys = ['review', 'confirmed', 'visit', 'form1'].map(slot);

  function current(actor, approval = original) {
    actor.signal?.throwIfAborted();
    const time = now();
    check(!types.isProxy(lead) && Reflect.ownKeys(lead).length === leadFields.length
      && leadFields.every((name, i) => Object.hasOwn(lead, name) && lead[name] === pins[i])
      && lead.enabled === true && role.enabled === true && same(lead.launch, original)
      && env.X_ZOHO_CATALYST_ENVIRONMENT === 'Development' && env.ZC_SECURE?.toLowerCase() !== 'override'
      && binding.origin === origin && binding.job.projectId === projectId && binding.operatorDigest === operator
      && actor.projectId === projectId && actor.operator === operator && actor.browser === browser
      && actor.revision === predecessor && Number.isSafeInteger(time) && time >= issuedAt && time < expiresAt
      && time >= approval.issuedAt && time < approval.expiresAt);
    return time;
  }

  async function io(actor, operation, approval = original) {
    const controller = new AbortController();
    const signal = actor.signal ? AbortSignal.any([actor.signal, controller.signal]) : controller.signal;
    const remaining = Math.min(3500, approval.expiresAt - current(actor, approval));
    try {
      const result = await bounded(() => {
        current(actor, approval);
        return operation(signal);
      }, remaining);
      current(actor, approval);
      return structuredClone(result);
    } catch { check(false); }
    finally { controller.abort(); }
  }

  async function selected(actor) {
    check(await io(actor, () => authorize(structuredClone(original))) === true);
    check(await io(actor, () => actor.stillCurrent()) === true);
  }

  // Bind the typed verified version, including null versus empty multi-select,
  // to the original attempt. The journal stores only an opaque commitment.
  function confirmed(attempt, owner, saved) {
    const { Company, Primary_Service_Area, Normal_Business_Hours, Services_Handled } = saved.fields;
    return { key: slot('confirmed'), owner, content: seal('corrected/1', attempt.owner, attempt.content, owner,
      saved.modifiedTime, Company, Primary_Service_Area, Normal_Business_Hours, Services_Handled) };
  }
  return { original, reference, seal, slot, selected, current, io, confirmed, reserve, history: () => history(...keys) };
}

/** Explicit correction-only role. No Start, issuance or navigation capability. */
function createLeadCorrection(lead, correction, claimTransport) {
  if (correction?.enabled !== true) return undefined;
  const ctx = context(lead, correction, ['readApproval', 'update', 'auditUpdate'], claimTransport);
  const { original, selected, current, io, history, reserve, slot, seal } = ctx;
  const { saved, serviceChoices, issuedAt, expiresAt } = original;
  const { target } = saved;
  const proofFor = permission => seal('correction-review/1', permission.issuedAt, permission.expiresAt);
  let epoch;

  async function permission(actor) {
    await selected(actor);
    const rows = await io(actor, signal => correction.readApproval(ctx.reference, signal));
    check(Array.isArray(rows) && rows.length === 1);
    const permission = rows[0];
    const { issuedAt: from, expiresAt: until } = permission;
    check(Number.isSafeInteger(from) && Number.isSafeInteger(until) && from >= issuedAt && until <= expiresAt
      && same(permission, { purpose: 'lead_correction', status: 'verified_active', launch: original,
        issuedAt: from, expiresAt: until }));
    await selected(actor);
    current(actor, permission);
    epoch ??= permission;
    check(same(permission, epoch));
    return permission;
  }

  async function inspect(actor) {
    const approval = await permission(actor);
    check(same(await history(), [null, null, null, null]));
    for (const read of [lead.read, lead.audit]) check(same(await io(actor, () => read(target), approval), saved));
    await permission(actor);
    return approval;
  }

  async function review(actor) {
    const approval = await inspect(actor);
    return { leadReview: leadReview(saved.fields), serviceChoices: Object.freeze([...serviceChoices]),
      proof: proofFor(approval), leadUntil: approval.expiresAt };
  }

  async function confirm(actor, proof, values) {
    const approval = await inspect(actor);
    check(proof === proofFor(approval));
    const change = reviewedPatch(target, saved, values, serviceChoices);
    if (!change.changed) return { status: 'Unchanged' };
    const attempt = { key: slot('review'), owner: randomUUID(), content: seal('correction/1', proof, change.expected) };
    check(await reserve(attempt) === 'inserted');
    async function ownsAttempt() {
      check(same(await history(), [attempt, null, null, null]));
      await permission(actor);
    }
    await ownsAttempt();
    check(same(await io(actor, () => lead.audit(target), approval), saved));
    await ownsAttempt();
    // A withdrawal can land during the final check of the idle tablet.
    // Re-read the independent permission before entering the writer.
    check(same(await io(actor, signal => correction.readApproval(ctx.reference, signal), approval), [approval]));
    const after = await change.apply(
      operation => io(actor, signal => correction.update(operation, signal), approval),
      () => io(actor, signal => correction.auditUpdate(target, signal), approval));
    check(same(after, { ...saved, modifiedTime: after.modifiedTime, fields: change.expected })
      && Date.parse(after.modifiedTime) >= Math.floor(approval.issuedAt / 1000) * 1000);
    savedLaunchDefaults({ ...original, issuedAt: current(actor, approval), saved: after });
    await ownsAttempt();
    const result = ctx.confirmed(attempt, randomUUID(), after);
    check(await reserve(result) === 'inserted' && same(await history(), [attempt, result, null, null]));
    await permission(actor);
    return { status: 'SavedAwaitingApproval' };
  }

  return Object.freeze({ review, confirm, async assertIdle(actor) { await permission(actor); } });
}

/** Reopen only the independently approved successor, never the update response. */
function createCorrectedLeadVisit(lead, successor, claimTransport) {
  if (successor?.enabled !== true) return undefined;
  const ctx = context(lead, successor, ['readApproval', 'read', 'audit'], claimTransport);
  const { original, selected, current, io, history, seal } = ctx;
  let epoch;
  async function approved(actor) {
    await selected(actor);
    const claims = await history();
    const [attempt, result, visit, issued] = claims;
    check(attempt && result && !visit && !issued);
    const confirmationRef = result.content;
    const successorKey = seal('correction-launch/1', confirmationRef);
    const ref = Object.freeze({ ...ctx.reference, confirmationRef, successorKey });
    const rows = await io(actor, signal => successor.readApproval(ref, signal));
    check(Array.isArray(rows) && rows.length === 1);
    const { launch } = rows[0];
    const { issuedAt, expiresAt, saved } = launch;
    savedLaunchDefaults(launch);
    check(same(rows[0], { purpose: 'corrected_lead', status: 'verified_active', confirmationRef, launch })
      && same(launch, { ...original, launchKey: successorKey, issuedAt, expiresAt, saved })
      && same(saved.target, original.saved.target) && issuedAt >= original.issuedAt && expiresAt <= original.expiresAt
      && same(ctx.confirmed(attempt, result.owner, saved), result) && same(await history(), claims));
    await selected(actor);
    current(actor, launch);
    epoch ??= launch;
    check(same(epoch, launch));
    return launch;
  }

  async function open(actor) {
    const launch = await approved(actor);
    return createSavedLeadVisit({ ...lead, launch, read: successor.read, audit: successor.audit,
      authorize: async candidate => same(candidate, launch) && same(await approved(actor), launch) }, claimTransport);
  }
  const prepare = async actor => (await open(actor)).review(actor);
  return Object.freeze({ review: prepare, resume: prepare,
    attach: async (actor, ...args) => (await open(actor)).attach(actor, ...args),
    assertIdle: async actor => { await approved(actor); } });
}

module.exports = { createLeadCorrection, createCorrectedLeadVisit };
