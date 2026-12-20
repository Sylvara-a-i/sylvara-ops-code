'use strict';

const { createHmac } = require('node:crypto');
const { isDeepStrictEqual: same } = require('node:util');
const { bounded } = require('../launch-catch-handoff');
const { unwrapRows } = require('../functions/revenue_desk_call_gateway/lib/catalyst-store');
const { developmentSdkReady } = require('./catalyst-insert');
const { exact } = require('./evidence');
const { leadDefaults } = require('./lead-business');
const { claimSlot, openClaim } = require('./lead-claims');
const { savedLeadDecision } = require('./lead-selection');
const { savedVisitKeys } = require('./lead-saved-visit');
const { EVENTS, HEX, ID, requireState: check, visitRecord } = require('./visit-journal');

const digest = value => typeof value === 'string' && HEX.test(value);
const ownerId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

// The reviewer pins a decision independently of the browser and issuer.
// Only its opaque commitment and random owner belong in the append-only table.
function validate(review) {
  exact(review, ['owner', 'permit', 'permission']);
  const { owner, permit, permission } = review;
  exact(permit, ['projectId', 'sourceRevision', 'formIdentityHash', 'issuingActorHash', 'mode', 'priorAttempt', 'launch']);
  exact(permission, ['purpose', 'status', 'launch', 'issuedAt', 'expiresAt', 'revision', 'visitClaim']);
  const { launch } = permit;
  const { revision, issuedAt, expiresAt } = permission;
  check(typeof owner === 'string' && ownerId.test(owner)
    && permission.purpose === 'assisted_form1' && permission.status === 'verified_active'
    && same(permission.launch, launch) && launch.environment === 'Development'
    && launch.crmEnvironment === 'sandbox' && launch.saved.environment === 'sandbox'
    && launch.saved.target.module === 'Leads' && launch.synthetic === true && launch.schemaVerified === true
    && launch.automationContained === true && launch.saved.unconverted === true && launch.saved.eligible === true
    && [launch.projectId, permit.projectId].every(id => typeof id === 'string' && ID.test(id))
    && launch.projectId !== permit.projectId && typeof permit.sourceRevision === 'string'
    && /^[0-9a-f]{40}$/.test(permit.sourceRevision)
    && (permit.mode === 'issue' ? permit.priorAttempt === null :
      ['resume', 'finish'].includes(permit.mode) && digest(permit.priorAttempt))
    && typeof permit.issuingActorHash === 'string' && /^operator_[a-f0-9]{64}$/.test(permit.issuingActorHash)
    && [permit.formIdentityHash, launch.operator, launch.browser, launch.launchKey,
      launch.form1.approvalId, launch.form1.destinationDigest, launch.predecessor, permission.visitClaim, revision].every(digest)
    && revision !== launch.predecessor
    && [launch.issuedAt, issuedAt, expiresAt, launch.expiresAt].every(Number.isSafeInteger)
    && launch.issuedAt > 0 && launch.issuedAt <= issuedAt && issuedAt < expiresAt && expiresAt <= launch.expiresAt
    && launch.expiresAt - launch.issuedAt <= 30 * 60_000);
}

// Separate private reviewer operation. Pass only the selected item to the
// existing one-attempt claim store. No reader method can grant or renew.
function savedForm1Decision(review, decisionKey, action) {
  validate(review);
  check(typeof decisionKey === 'string' && decisionKey.length >= 32 && ['approve', 'withdraw'].includes(action));
  const { owner, permit, permission } = review;
  const { slot } = savedVisitKeys(permit.launch, decisionKey);
  const content = createHmac('sha256', decisionKey)
    .update(JSON.stringify(['saved-form1-decision/1', action, owner, permit, permission])).digest('hex');
  return Object.freeze({ key: slot('form1-' + action), owner, content });
}

function createSavedForm1Authority(settings, ready = developmentSdkReady) {
  if (settings?.enabled !== true) return undefined;
  const fields = ['enabled', 'env', 'auditor', 'review', 'keySecret', 'claimKey', 'decisionKey', 'selectionKey',
    'selectionOwner', 'authorize', 'now', 'timeoutMs'];
  exact(settings, fields);
  const pins = fields.map(name => settings[name]);
  const { env, auditor, keySecret, claimKey, decisionKey, authorize, now, timeoutMs } = settings;
  const { selectionOwner, selectionKey } = settings;
  const review = structuredClone(settings.review);
  validate(review);
  const { permission, permit } = review;
  const { launch, revision, issuedAt, expiresAt, visitClaim } = permission;
  const { projectId, predecessor, launchKey, operator, form1: { approvalId } } = launch;
  const { config, credential } = auditor;
  check(new Set([keySecret, claimKey, decisionKey, selectionKey]).size === 4
    && [keySecret, claimKey, decisionKey].every(k => typeof k === 'string' && k.length >= 32)
    && [authorize, now, ready].every(fn => typeof fn === 'function')
    && Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 3500);
  const { seal, slot, proof } = savedVisitKeys(launch, keySecret);
  const decision = savedForm1Decision(review, decisionKey, 'approve');
  const ref = { projectId, launchKey, approvalId };
  const slots = ['visit', 'form1', 'review', 'confirmed', 'form1-approve', 'form1-withdraw']
    .map(name => ({ name, key: slot(name), ...claimSlot(projectId, slot(name)) }));
  // An earlier selection read cannot see a withdrawal arriving between
  // authorization and the final permission snapshot in the issuing worker.
  const original = { owner: selectionOwner, launch };
  const selected = savedLeadDecision(original, selectionKey, 'select');
  const veto = savedLeadDecision(original, selectionKey, 'withdraw');
  slots.push({ name: 'selected', key: selected.key, ...claimSlot(projectId, selected.key) },
    { name: 'withdrawn', key: veto.key, ...claimSlot(projectId, veto.key) });
  // Two predicates keep this within Catalyst's five-condition limit.
  // Both unique varchar keys are plain digests. Never filter the encrypted payload.
  const list = values => values.map(value => "'" + value + "'").join(',');
  const query = 'SELECT * FROM DemoOperatorEventsV1 WHERE OPERATION_KEY IN ('
    + list([predecessor, revision, ...slots.map(s => s.OPERATION_KEY)]) + ') OR REVISION_KEY IN ('
    + list([revision, ...slots.map(s => s.REVISION_KEY)]) + ') LIMIT 6';

  function current(signal) {
    const at = now();
    exact(settings, fields);
    check(fields.every((name, index) => settings[name] === pins[index]) && same(settings.review, review)
      && !signal?.aborted && Number.isSafeInteger(at) && issuedAt <= at && at < expiresAt
      && ready() === true && env.X_ZOHO_CATALYST_ENVIRONMENT === 'Development' && env.ZC_SECURE?.toLowerCase() !== 'override'
      && auditor.config === config && Object.isFrozen(config) && config.projectId === projectId
      && config.environment.toLowerCase() === 'development' && auditor.credential === credential
      && credential.strictScope === true && credential.getCurrentUser() === 'admin');
  }
  current();

  function evidence(rows, worker, expectedClaim) {
    // At most five valid rows can coexist. A successor (including Stop),
    // withdrawal, duplicate, or any competing correction is a hard refusal.
    check(rows.length <= 5 && new Set(rows.map(row => row.ROWID)).size === rows.length);
    const found = new Map();
    let visit;
    for (const row of rows) {
      if (row.OPERATION_KEY === predecessor) {
        check(!visit && row.REVISION_KEY === revision);
        visit = visitRecord(row, operator, now);
        continue;
      }
      const entry = slots.find(s => s.OPERATION_KEY === row.OPERATION_KEY);
      check(entry && ['selected', 'visit', 'form1', 'form1-approve'].includes(entry.name) && !found.has(entry.name));
      found.set(entry.name, openClaim(row, projectId, claimKey, entry.key).claim);
    }
    const start = found.get('visit');
    check(same(found.get('selected'), selected)
      && start && start.content === visitClaim && start.content === seal('visit', start.owner, revision, proof)
      && visit?.visit && visit.at >= launch.issuedAt && visit.at <= issuedAt && expiresAt <= visit.visit.expiresAt
      && visit.visit.companyName === leadDefaults(launch.saved.fields).companyName);
    if (!found.has('form1-approve')) return [];
    check(same(found.get('form1-approve'), decision));
    const claim = found.get('form1');
    if (!worker) check(same(claim ?? null, expectedClaim));
    if (claim) {
      const action = seal('form1', revision, visitClaim, issuedAt, expiresAt);
      check(claim.content === seal('form1-attempt', claim.owner, action));
    }
    if (worker && !claim) return [];
    return structuredClone(worker ? [{ permit, permission, claim }] : [permission]);
  }

  async function read(selected, signal, worker, expectedClaim) {
    let closed = false;
    try {
      check(worker ? signal instanceof AbortSignal && same(selected, ref) :
        same(selected, { ...ref, operator, revision }));
      current(signal);
      const rows = await bounded(async () => {
        check(await authorize(structuredClone(launch), signal) === true && !closed);
        current(signal);
        // Last remote observation. Read the original visit, Stop, decision
        // and both owners together. A prior successful read is never cached.
        return unwrapRows(await auditor.zcql().executeZCQLQuery(query), EVENTS);
      }, timeoutMs);
      current(signal);
      return evidence(rows, worker, expectedClaim);
    } catch {
      throw new Error('Saved visit approval unavailable.');
    } finally {
      closed = true;
    }
  }
  return Object.freeze({
    readApproval: (selected, claim = null) => read(selected, undefined, false, claim),
    readAuthority: (selected, signal) => read(selected, signal, true),
  });
}

module.exports = { createSavedForm1Authority, savedForm1Decision };
