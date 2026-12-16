'use strict';

const { createHash, createHmac, randomUUID } = require('node:crypto');
const { isDeepStrictEqual: same } = require('node:util');
const { bounded } = require('../launch-catch-handoff');
const { HEX, ID, requireState } = require('./visit-journal');
const { leadReview, businessPatch, leadDefaults } = require('./lead-business');
const { createLeadClaims } = require('./lead-claims');
const { normalizeApprovedCatalystDevelopmentGatewayUrl } =
  require('../../revenue-leak-test-request-form/functions/revenue_leak_test_request_form/lib/destinations');

// Finish the same-origin POST before navigating to Form 1. A cross-origin
// form redirect may be refused by the tablet's form-action 'self' policy.
// Only the fixed gateway grammar and a checked fragment can reach this page.
const navigate = "location.replace(document.querySelector('a').href);";
const policy = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; script-src 'sha256-"
  + createHash('sha256').update(navigate).digest('base64') + "'";

// The private broker has already exchanged a CRM launch and pinned the operator
// browser. The tablet never selects a record, a connection or an access URL.
// This composition is intentionally absent from the standalone operator build.
function createLeadVisit(settings, claimTransport) {
  if (settings?.enabled !== true) return undefined;
  const { launch, keySecret, now, authorize, read, audit, claims, update, issueOrResume, accessPage } = settings;
  const grant = Object.freeze(structuredClone(launch));
  const choices = Object.freeze(grant.serviceChoices);
  const { projectId, operator, browser, predecessor, launchKey, orgHash, leadId, expiresAt, issuedAt } = grant;
  const check = value => requireState(value, 409);
  // Never fall back to injected test storage if the configured Catalyst
  // writer or its independent reader is missing or belongs to another app.
  const durable = Object.hasOwn(settings, 'claims');
  if (durable) check(claims?.enabled === true && claims.projectId === projectId
    && claims.keySecret !== keySecret && !('reserve' in settings) && !('receipt' in settings));
  else check(claimTransport === undefined);
  const { reserve, receipt } = durable ? createLeadClaims(claims, claimTransport) : settings;
  check(grant.environment === 'Development' && grant.crmEnvironment === 'sandbox' && grant.module === 'Leads'
    && grant.synthetic === true && grant.automationContained === true && grant.schemaVerified === true
    && Array.isArray(choices) && choices.length > 0 && choices.length <= 100
    && choices.length === new Set(choices).size && choices.every(name => typeof name === 'string' && name.length
      && name.length <= 120 && name === name.trim() && !/[,<>\p{C}]/u.test(name))
    && typeof projectId === 'string' && ID.test(projectId) && typeof leadId === 'string' && /^[1-9]\d{9,29}$/.test(leadId)
    && [operator, browser, predecessor, launchKey, orgHash].every(value => typeof value === 'string' && HEX.test(value))
    && typeof keySecret === 'string' && keySecret.length >= 32
    && Number.isSafeInteger(issuedAt) && Number.isSafeInteger(expiresAt) && issuedAt > 0
    && expiresAt > issuedAt && expiresAt - issuedAt <= 30 * 60 * 1000
    && normalizeApprovedCatalystDevelopmentGatewayUrl(accessPage)
    && [now, authorize, read, audit, reserve, receipt, update, issueOrResume].every(fn => typeof fn === 'function')
    && read !== audit && reserve !== receipt);
  const target = Object.freeze({ orgHash, module: 'Leads', leadId });
  const seal = (...parts) => createHmac('sha256', keySecret)
    .update(JSON.stringify(['lead-visit/1', projectId, operator, browser, predecessor, launchKey, target, ...parts]))
    .digest('hex');
  // A rotated secret or changed binding must not grant another attempt on
  // the same server-issued launch. The content still authenticates its scope.
  const actionKey = action => createHash('sha256')
    .update(JSON.stringify(['lead-action/1', projectId, launchKey, action])).digest('hex');
  const io = work => bounded(work, 3500);
  function current(actor) {
    const at = now();
    check(settings.enabled === true && settings.claims === claims && settings.keySecret === keySecret
      && settings.accessPage === accessPage && settings.authorize === authorize
      && same(settings.launch, grant) && Number.isSafeInteger(at)
      && at >= issuedAt && at < expiresAt && actor.projectId === projectId && actor.operator === operator
      && actor.browser === browser && HEX.test(actor.revision));
  }
  async function approved(actor) {
    current(actor);
    check(await io(() => authorize(grant)) === true);
    // An operator may stop or replace the visit while approval is read.
    check(await io(() => actor.stillCurrent()) === true);
    current(actor);
  }

  async function snapshot(actor, reader) {
    await approved(actor);
    const row = structuredClone(await io(() => reader(target)));
    current(actor);
    check(row.environment === 'sandbox' && same(row.target, target) && row.unconverted === true
      && row.eligible === true && typeof row.modifiedTime === 'string'
      && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$/.test(row.modifiedTime)
      && Number.isFinite(Date.parse(row.modifiedTime)));
    const review = leadReview(row.fields);
    const { Company, Primary_Service_Area, Normal_Business_Hours, Services_Handled } = row.fields;
    // Display strings collapse null and empty lists. Compare typed values.
    const version = seal(row.modifiedTime, Company, Primary_Service_Area, Normal_Business_Hours, Services_Handled);
    return { fields: row.fields, review, modifiedTime: row.modifiedTime, version };
  }

  // One irreversible reservation per launch and purpose, even across restarts.
  // A timeout or a competing owner is a reconciliation case. Never dispatch twice.
  async function claim(actor, action, content, owner = randomUUID()) {
    await approved(actor);
    const item = Object.freeze({ key: actionKey(action), owner, content });
    check(await io(() => reserve(item)) === 'inserted');
    check(same(await io(() => receipt(item.key)), item));
    await approved(actor);
    return item;
  }

  // A reservation alone cannot distinguish a rejected write from a lost
  // response. Only the separately verified result may restore preparation.
  const reviewProof = version => seal('confirm', issuedAt, expiresAt, choices, version);
  const confirmation = (attempt, owner, version) => seal('confirmed/1', issuedAt, expiresAt, choices,
    attempt.owner, attempt.content, owner, version);

  async function history(started = false) {
    const [attempt, confirmed, visit, form] = await Promise.all(['review', 'confirmed', 'visit', 'form1']
      .map(action => io(() => receipt(actionKey(action)))));
    check(form === null && (started ? visit !== null : visit === null));
    if (!started && attempt === null && confirmed === null) return null;
    const records = [['review', attempt], ['confirmed', confirmed]];
    if (started) records.push(['visit', visit]);
    for (const [action, item] of records) {
      check(item && typeof item.owner === 'string' && typeof item.content === 'string' && HEX.test(item.content)
        && same(item, { key: actionKey(action), owner: item.owner, content: item.content }));
    }
    return { attempt, confirmed, visit };
  }

  async function load(actor, allowReview) {
    check(actor.revision === predecessor);
    const before = await snapshot(actor, read);
    const saved = await history();
    current(actor);
    check((before.fields.Services_Handled ?? []).every(name => choices.includes(name)));
    if (!saved) {
      check(allowReview);
      await approved(actor);
      return { view: { leadReview: before.review, serviceChoices: choices, proof: reviewProof(before.version),
        leadUntil: expiresAt } };
    }
    const { attempt, confirmed } = saved;
    check(confirmed.content === confirmation(attempt, confirmed.owner, before.version));
    const row = await snapshot(actor, audit);
    check(row.version === before.version);
    await approved(actor);
    return { view: prepare(row, confirmed) };
  }

  const review = async actor => (await load(actor, true)).view;
  const resume = async actor => (await load(actor, false)).view;

  async function confirm(actor, proof, values) {
    check(actor.revision === predecessor);
    const before = await snapshot(actor, read);
    check(proof === reviewProof(before.version));
    const patch = businessPatch(before.fields, values);
    const changed = Object.keys(patch).length > 0;
    const expected = { ...before.fields, ...patch };
    check((expected.Services_Handled ?? []).every(name => choices.includes(name)));
    // An unsupported display name must never turn into a blank, read-only
    // field or a reason to guess a different company's identity.
    requireState(leadDefaults(expected).companyName, 422);
    check(await history() === null);
    const attempt = await claim(actor, 'review', seal(before.version, leadReview(expected)));
    let verified = await snapshot(actor, audit);
    check(verified.version === before.version);
    if (changed) {
      await approved(actor);
      // The broker owns a separate, restricted sandbox connection. Never use
      // the assisted submission writer here, which requests a workflow.
      const operation = { target, headers: { 'If-Unmodified-Since': before.modifiedTime },
        body: { data: [{ id: leadId, ...patch }], trigger: [], skip_feature_execution: [{ name: 'cadences' }] } };
      let result;
      try { result = await io(() => update(operation)); }
      catch { /* Read the exact record once. An unknown write remains held. */ }
      const after = await snapshot(actor, audit);
      check(result?.status === 'updated' && same(result.target, target) && same(after.fields, expected)
        && result.modifiedTime === after.modifiedTime && Date.parse(after.modifiedTime) > Date.parse(before.modifiedTime));
      verified = after;
    }
    check(same(await io(() => receipt(attempt.key)), attempt));
    const owner = randomUUID();
    const saved = await claim(actor, 'confirmed', confirmation(attempt, owner, verified.version), owner);
    return prepare(verified, saved);
  }

  function prepare(row, confirmed) {
    return { leadDefaults: leadDefaults(row.fields), proof: seal('start', row.version, confirmed.content), leadUntil: expiresAt };
  }

  async function attach(actor, proof, revision, visit) {
    check(HEX.test(revision));
    const { view } = await load(actor, false);
    check(proof === view.proof && visit.companyName === view.leadDefaults.companyName);
    const owner = randomUUID();
    await claim(actor, 'visit', seal('visit/1', owner, revision, proof), owner);
  }

  async function continuation(actor, proof) {
    check(actor.revision !== predecessor);
    await approved(actor);
    const { attempt, confirmed, visit } = await history(true);
    const row = await snapshot(actor, audit);
    // A replacement launch window or missing confirmation cannot inherit
    // the already-running visit, even if all business fields still match.
    check(confirmed.content === confirmation(attempt, confirmed.owner, row.version));
    check(visit.content === seal('visit/1', visit.owner, actor.revision, prepare(row, confirmed).proof));
    await approved(actor);
    const expected = seal('form1', actor.revision, row.version, visit.content);
    if (proof === undefined) return expected;
    check(proof === expected);
    const issued = await claim(actor, 'form1', expected);
    check((await snapshot(actor, audit)).version === row.version);
    await approved(actor);
    // The existing assisted controller alone owns issuance and recovery.
    // No new session on an unknown prior issue or a repeated tablet POST.
    const response = await io(() => issueOrResume(target, row.modifiedTime));
    // Issuance may have succeeded while authority was withdrawn. Keep the
    // reservation spent and suppress the URL unless access is still current.
    check(same(await io(() => receipt(issued.key)), issued));
    await approved(actor);
    const prefix = accessPage + '#journeyToken=';
    check(same(response?.target, target) && ['issued', 'resumed'].includes(response.status)
      && typeof response.accessUrl === 'string' && response.accessUrl.startsWith(prefix)
      && /^[A-Za-z0-9_-]{43}$/.test(response.accessUrl.slice(prefix.length)));
    return { policy, html: '<!doctype html><html lang="en"><meta charset="utf-8">'
      + '<meta name="viewport" content="width=device-width,initial-scale=1"><title>Opening Free-Test Request</title>'
      + '<a rel="noreferrer" href="' + response.accessUrl + '">Open Free-Test Request</a><script>' + navigate + '</script></html>' };
  }

  return Object.freeze({ review, confirm, resume, attach, continuation });
}

module.exports = { createLeadVisit };
