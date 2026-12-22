'use strict';

const { randomUUID } = require('node:crypto');
const { types } = require('node:util');
const { bounded } = require('../launch-catch-handoff');
const { unwrapRows } = require('../functions/revenue_desk_call_gateway/lib/catalyst-store');
const { keyedDigest } = require('../functions/revenue_desk_call_gateway/lib/security');
const { developmentSdkReady, tableInsert } = require('./catalyst-insert');
const { EVENTS, DIRECT_EVENTS, HEX, ID, hash, requireState } = require('./visit-journal');

const KIND = 'lead_claim';
const OWNER = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const COLUMNS = ['OPERATION_KEY', 'REVISION_KEY', 'EVENT_KIND', 'CONTENT'];
const SETTINGS = ['enabled', 'env', 'projectId', 'writer', 'auditor', 'keySecret', 'timeoutMs'];

function exact(value, fields) {
  requireState(value && !types.isProxy(value) && Object.getPrototypeOf(value) === Object.prototype
    && Reflect.ownKeys(value).length === fields.length && fields.every(name =>
      Object.hasOwn(Object.getOwnPropertyDescriptor(value, name) ?? {}, 'value')));
}

// Lead actions share the operator table but neither unique column may be
// supplied directly. Changing the storage seal key cannot open a fresh slot.
function slot(projectId, key, journal = EVENTS) {
  requireState(journal === EVENTS || journal === DIRECT_EVENTS);
  const direct = journal === DIRECT_EVENTS;
  requireState(typeof key === 'string' && HEX.test(key));
  return {
    OPERATION_KEY: hash(JSON.stringify([direct ? 'direct-lead-claim/1' : 'lead-claim/1', projectId, key])),
    REVISION_KEY: hash(JSON.stringify([direct ? 'direct-lead-claim-revision/1' : 'lead-claim-revision/1', projectId, key])),
    EVENT_KIND: KIND,
  };
}

function encode(secret, projectId, keys, owner, content, attempt) {
  requireState(typeof owner === 'string' && OWNER.test(owner) && typeof attempt === 'string' && OWNER.test(attempt)
    && typeof content === 'string' && HEX.test(content));
  const seal = keyedDigest(secret, 'lead-claim-proof/1', [projectId, keys.OPERATION_KEY, keys.REVISION_KEY,
    owner, content, attempt]);
  return JSON.stringify({ owner, content, attempt, seal });
}

// Use the same row checks for individual receipts and the private
// multi-key visit read. A hit on just one unique index is a conflict.
function openClaim(row, projectId, keySecret, key, journal = EVENTS) {
  const keys = slot(projectId, key, journal);
  requireState(typeof row.ROWID === 'string' && ID.test(row.ROWID)
    && Object.keys(keys).every(name => row[name] === keys[name])
    && typeof row.CONTENT === 'string' && row.CONTENT.length <= 300);
  const { owner, content, attempt } = JSON.parse(row.CONTENT);
  requireState(row.CONTENT === encode(keySecret, projectId, keys, owner, content, attempt));
  return { claim: Object.freeze({ key, owner, content }), attempt };
}

// The broker supplies two separate admin apps and an independent storage
// seal key. createLeadVisit supplies a stable action key, sealed content and random owner.
function createLeadClaims(settings, transport) {
  return claimsFor(EVENTS, settings, transport);
}

// The private operator mount fixes the journal. A Direct Start never checks
// the practice revision, even if both tabs have the same first predecessor.
function createDirectLeadClaims(settings, transport) {
  return claimsFor(DIRECT_EVENTS, settings, transport);
}

function claimsFor(journal, settings, { insert, ready = developmentSdkReady } = {}) {
  if (settings?.enabled !== true) return undefined;
  exact(settings, SETTINGS);
  const { env, projectId, writer, auditor, keySecret, timeoutMs } = settings;
  requireState(typeof projectId === 'string' && ID.test(projectId) && writer && auditor && writer !== auditor
    && writer.credential !== auditor.credential && typeof auditor.zcql === 'function'
    && typeof keySecret === 'string' && keySecret.length >= 32
    && Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 3500
    && typeof ready === 'function' && (insert === undefined || typeof insert === 'function'));
  const pins = SETTINGS.map(name => settings[name]);
  const clients = [writer, auditor].map(app => ({ app, config: app.config, credential: app.credential }));
  function active() {
    exact(settings, SETTINGS);
    requireState(SETTINGS.every((name, i) => settings[name] === pins[i])
      && env?.X_ZOHO_CATALYST_ENVIRONMENT === 'Development' && env.ZC_SECURE?.toLowerCase() !== 'override'
      && ready() === true && clients.every(({ app, config, credential }) =>
        app.config === config && Object.isFrozen(config) && config?.projectId === projectId
        && config.environment?.toLowerCase() === 'development' && app.credential === credential
        && credential?.strictScope === true && credential.getCurrentUser() === 'admin'));
  }
  active();

  // Read all four action slots in one observation. Keep both unique indexes
  // in the predicate so a partial match cannot masquerade as an empty slot.
  async function history(review, confirmed, visit, form1) {
    const keys = [review, confirmed, visit, form1];
    const slots = keys.map(key => slot(projectId, key, journal));
    requireState(new Set(keys).size === keys.length);
    const list = column => slots.map(entry => "'" + entry[column] + "'").join(',');
    const query = 'SELECT * FROM ' + journal + ' WHERE OPERATION_KEY IN ('
      + list('OPERATION_KEY') + ') OR REVISION_KEY IN (' + list('REVISION_KEY') + ') LIMIT 5';
    try {
      const result = await bounded(() => {
        active();
        return auditor.zcql().executeZCQLQuery(query);
      }, timeoutMs);
      active();
      const rows = unwrapRows(result, journal);
      requireState(rows.length <= keys.length && new Set(rows.map(row => row.ROWID)).size === rows.length);
      const found = keys.map(() => null);
      for (const row of rows) {
        const index = slots.findIndex(entry => entry.OPERATION_KEY === row.OPERATION_KEY);
        requireState(index >= 0 && found[index] === null);
        found[index] = openClaim(row, projectId, keySecret, keys[index], journal).claim;
      }
      return found;
    } catch { throw new Error('Lead action unconfirmed.'); }
  }

  async function run(key, item) {
    const keys = slot(projectId, key, journal);
    const query = "SELECT * FROM " + journal + " WHERE OPERATION_KEY = '" + keys.OPERATION_KEY
      + "' OR REVISION_KEY = '" + keys.REVISION_KEY + "' LIMIT 2";
    let closed = false;
    const check = () => { requireState(!closed); active(); };
    async function read() {
      check();
      const result = await auditor.zcql().executeZCQLQuery(query);
      check();
      const rows = unwrapRows(result, journal);
      if (!rows.length) return null;
      requireState(rows.length === 1);
      return openClaim(rows[0], projectId, keySecret, key, journal);
    }
    async function execute() {
      const prior = await read();
      if (!item) return prior?.claim ?? null;
      if (prior) return 'duplicate';
      // A fresh transport nonce distinguishes two competing writes even if
      // their action owner is identical and both acknowledgments are lost.
      const attempt = randomUUID();
      const row = Object.freeze({ ...keys, CONTENT: encode(keySecret, projectId, keys, item.owner, item.content, attempt) });
      const write = insert ?? tableInsert(journal, COLUMNS, (candidate, app) => {
        check();
        return app === writer && COLUMNS.every(name => candidate[name] === row[name]);
      });
      check();
      let outcome = 'unknown';
      try { outcome = await write(Object.freeze({ app: writer, projectId }), row); }
      catch { /* A lost acknowledgment permits only independent readback. */ }
      const winner = await read();
      requireState(winner);
      if (outcome === 'duplicate') return 'duplicate';
      requireState(['success', 'unknown'].includes(outcome) && winner.attempt === attempt
        && winner.claim.owner === item.owner && winner.claim.content === item.content);
      return 'inserted';
    }
    try { return await bounded(execute, timeoutMs); }
    catch { throw new Error('Lead action unconfirmed.'); }
    finally { closed = true; }
  }

  return Object.freeze({
    async reserve(item) {
      exact(item, ['key', 'owner', 'content']);
      const { key, owner, content } = item;
      requireState(typeof owner === 'string' && OWNER.test(owner) && typeof content === 'string' && HEX.test(content));
      return run(key, { owner, content });
    },
    receipt: key => run(key),
    history,
  });
}

module.exports = { createLeadClaims, createDirectLeadClaims, claimSlot: slot, openClaim };
