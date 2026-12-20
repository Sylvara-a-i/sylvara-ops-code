'use strict';

const { randomUUID } = require('node:crypto');
const { bounded } = require('../launch-catch-handoff');
const { keyedDigest } = require('../functions/revenue_desk_call_gateway/lib/security');
const { unwrapRows } = require('../functions/revenue_desk_call_gateway/lib/catalyst-store');
const { tableInsert } = require('./catalyst-insert');
const { challengeScope } = require('./alias-challenge');
const { aliasReviewSlots } = require('./alias-readback');

const TABLE = 'DemoMailEnrollmentV1';
const HEX = /^[a-f0-9]{64}$/;
const ID = /^[1-9]\d{0,29}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const write = tableInsert(TABLE, ['OPERATION_KEY', 'OWNER', 'CONTENT'], row =>
  HEX.test(row.OPERATION_KEY) && UUID.test(row.OWNER) && HEX.test(row.CONTENT));

function check(ok) {
  if (!ok) throw new Error('Mail challenge submission unavailable.');
}

function envelope(reference, { mailFrom, qaMailbox }) {
  return { from_email: mailFrom, to_email: [qaMailbox], subject: 'Demo internal QA request ' + reference,
    content: 'Synthetic delivery check only. No customer request. Do not contact anyone or dispatch service.',
    html_mode: false };
}

// The private review pins the complete registration, exact challenge,
// approved sender grant and message. No key from the webhook is needed here.
function challengeIntent(binding, row, approval, keySecret) {
  const { registration, reference } = challengeScope(binding);
  check(row?.OPERATION_KEY === registration && typeof row.ROWID === 'string' && ID.test(row.ROWID)
    && typeof row.OWNER === 'string' && UUID.test(row.OWNER)
    && typeof row.CONTENT === 'string' && /^[A-Za-z0-9_-]{512}$/.test(row.CONTENT));
  return keyedDigest(keySecret, 'demo-mail-challenge-approval/1', [
    registration, row.ROWID, row.OWNER, row.CONTENT, binding.origin, binding.ruleDigest, binding.enrollmentDigest,
    binding.opensAt, binding.expiresAt, approval.environment, approval.dataCenter, approval.orgId,
    approval.connectionLinkName, approval.scope, approval.senderVerified, approval.domainVerified,
    approval.builtIn, approval.retries,
    JSON.stringify(envelope(reference, approval)),
  ]);
}

// This operation has its own slot. Replacing a challenge, clock, sender,
// approval key or credentials cannot authorize another attempt for the same
// enrollment. The existing callback still reads only registration and proof.
function challengeClaim(binding, intent, keySecret, owner) {
  check(typeof owner === 'string' && UUID.test(owner));
  const { claim: slot } = aliasReviewSlots(binding.projectId, binding.enrollmentId);
  return Object.freeze({ OPERATION_KEY: slot, OWNER: owner,
    CONTENT: keyedDigest(keySecret, 'demo-mail-challenge-owner/1', [slot, intent, owner]) });
}

function challengeSender(settings, transport, { insert = write, version = process.versions.node } = {}) {
  const { approval, auditor, app, binding, keySecret, now, timeoutMs } = settings;
  const { registration, operation, reference } = challengeScope(binding);
  const { projectId, intent } = approval;
  const runtime = /^24\.(\d+)\.(\d+)$/.exec(version);
  check(runtime && (+runtime[1] > 22 || (+runtime[1] === 22 && +runtime[2] >= 1))
    && Object.isFrozen(binding) && binding.projectId === projectId
    && binding.opensAt % 1000 === 0 && binding.opensAt === approval.opensAt && binding.expiresAt === approval.expiresAt
    && typeof intent === 'string' && HEX.test(intent) && auditor && auditor !== app);
  const { config, zcql } = auditor;
  const claim = challengeClaim(binding, intent, keySecret, randomUUID());
  const { OPERATION_KEY: slot, OWNER: owner } = claim;
  const query = 'SELECT * FROM ' + TABLE + " WHERE OPERATION_KEY = '" + registration
    + "' OR OPERATION_KEY = '" + operation + "' OR OPERATION_KEY = '" + slot + "' LIMIT 4";
  const message = envelope(reference, approval);
  const messageKey = keyedDigest(keySecret, 'demo-envelope/1', [reference, intent, JSON.stringify(message)]);
  let spent = false;
  return async function send(...args) {
    if (spent || args.length) return 'held';
    spent = true;
    const controller = new AbortController();
    const { signal } = controller;
    let started;
    function active() {
      signal.throwIfAborted();
      check(settings.enabled === true && settings.aliasOnly === true && settings.binding === binding
        && settings.approval === approval && settings.now === now && settings.timeoutMs === timeoutMs
        && settings.auditor === auditor && settings.app === app && settings.keySecret === keySecret
        && auditor.config === config && Object.isFrozen(config) && config.projectId === projectId
        && config.environment?.toLowerCase() === 'development' && auditor.zcql === zcql
        && transport.active() - started < timeoutMs);
    }
    let savedId, attempted = false;
    async function inspect(owned) {
      active();
      const rows = unwrapRows(await auditor.zcql().executeZCQLQuery(query), TABLE);
      active();
      const source = rows.find(row => row.OPERATION_KEY === registration);
      check(rows.length === (owned ? 2 : 1) && challengeIntent(binding, source, approval, keySecret) === intent);
      if (owned) {
        const saved = rows.find(row => row.OPERATION_KEY === slot);
        check(typeof saved?.ROWID === 'string' && ID.test(saved.ROWID) && saved.ROWID !== source.ROWID
          && (!savedId || savedId === saved.ROWID) && saved.OWNER === owner && saved.OWNER !== source.OWNER
          && saved.CONTENT === claim.CONTENT);
        savedId = saved.ROWID;
      }
    }
    try {
      started = transport.active();
      return await bounded(async () => {
        await inspect(false);
        active();
        let outcome = 'unknown';
        try {
          outcome = await insert(Object.freeze({ app, projectId }), claim, () => { active(); return true; });
        }
        catch { /* Only independent readback of this worker's exact claim can resolve a lost insert. */ }
        check(outcome === 'success' || outcome === 'unknown');
        await inspect(true);
        active();
        const result = await transport.submit({ operationKey: reference, messageKey, message },
          { projectId, payloadDigest: intent, signal }, async () => {
            await inspect(true);
            active();
            attempted = true;
          });
        active();
        check(result.status === 'accepted' && result.operationKey === reference && result.messageKey === messageKey);
        return 'accepted';
      }, timeoutMs);
    } catch { return attempted ? 'uncertain' : 'held'; }
    finally { controller.abort(); }
  };
}

module.exports = { challengeIntent, challengeClaim, challengeSender };
