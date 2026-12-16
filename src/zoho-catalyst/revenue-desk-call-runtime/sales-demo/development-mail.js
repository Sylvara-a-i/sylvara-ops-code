'use strict';

const { randomUUID } = require('node:crypto');
const { bounded } = require('../launch-catch-handoff');
const { keyedDigest } = require('../functions/revenue_desk_call_gateway/lib/security');
const { sqlValue, unwrapRows } = require('../functions/revenue_desk_call_gateway/lib/catalyst-store');
const { check } = require('./ledger');
const { exact } = require('./evidence');
const { createEffectRows, officeReference, TABLE } = require('./catalyst-effect-records');
const { insertEffectOnce } = require('./catalyst-effect-insert');
const { verifyDevelopmentRequest } = require('./development-mail-proof');
const { keysFor, kinds, deliveryDigest } = require('./development-delivery-proof');
const { createZohoMailAdapter } = require('./zoho-mail');

const held = Object.freeze({ status: 'held' });
const id = value => typeof value === 'string' && /^[1-9][0-9]{0,29}$/.test(value);

function developmentMailKeys(row, binding) {
  verifyDevelopmentRequest(row, binding);
  return keysFor(row);
}

function plan(row, binding, mail) {
  const report = verifyDevelopmentRequest(row, binding);
  const keys = keysFor(row);
  const { keySecret, orgId, projectId, inboxAccountId, inboxFolderId, mailFrom, qaMailbox } = mail;
  check(mail.enabled === true && mail.environment === 'Development' && mail.dataCenter === 'US'
    && id(orgId) && projectId === binding.projectId && id(inboxAccountId) && id(inboxFolderId)
    && !Object.hasOwn(mail, 'senderAccountId')
    && typeof mailFrom === 'string' && typeof qaMailbox === 'string' && mailFrom.toLowerCase() !== qaMailbox.toLowerCase());
  const { seal, digest } = createEffectRows(keySecret);
  const payloadDigest = digest('synthetic-catalyst-mail/1', row.ROWID, row.OPERATION_KEY, row.SEAL,
    orgId, projectId, inboxAccountId, inboxFolderId);
  const operationKey = 'demo_' + digest('synthetic-correlation', payloadDigest);
  const message = { from_email: mailFrom, to_email: [qaMailbox], subject: 'Demo internal QA request ' + operationKey,
    content: ['Synthetic Development storage test only.', report.service + ' - ' + report.issue,
      'No customer call. Do not contact anyone or dispatch service.'].join('\n'), html_mode: false };
  const messageKey = keyedDigest(keySecret, 'demo-envelope/1', [operationKey, payloadDigest, JSON.stringify(message)]);

  // Content holds only time and an opaque receipt. Bind each child to its
  // actual parent, including the UUID of the winning claim. A lost POST can
  // still have valid inbox evidence, so inbox does not depend on submission.
  function event(kind, parent, at, ref, owner = randomUUID()) {
    const operation = keys[kind];
    return seal({ operation, kind, binding: digest('synthetic-parent', messageKey, parent),
      content: JSON.stringify([at, ref]), owner, call: digest('other-call', operation),
      leg: digest('other-leg', operation), receipt: digest('other-receipt', operation) });
  }

  function inspect(rows, now) {
    check(Array.isArray(rows) && rows.length <= kinds.length && Number.isSafeInteger(now));
    const records = new Map();
    const rowIds = new Set([row.ROWID]);
    for (const item of rows) {
      check(kinds.includes(item.KIND) && !records.has(item.KIND) && id(item.ROWID) && !rowIds.has(item.ROWID));
      records.set(item.KIND, item);
      rowIds.add(item.ROWID);
    }
    function read(kind, parent, earliest, pattern) {
      const item = records.get(kind);
      if (!item) return null;
      check(parent && typeof item.CONTENT === 'string' && item.CONTENT.length <= 128
        && typeof item.OWNER === 'string' && /^[a-f0-9-]{36}$/.test(item.OWNER));
      const [at, ref] = JSON.parse(item.CONTENT);
      check(Number.isSafeInteger(at) && at >= earliest && at <= now && typeof ref === 'string' && pattern.test(ref));
      const expected = event(kind, parent, at, ref, item.OWNER);
      check(Object.keys(expected).every(key => item[key] === expected[key]));
      return { at, ref, seal: item.SEAL };
    }
    const claim = read('notification', row.SEAL, 1, /^[a-f0-9]{64}$/);
    if (claim) check(claim.ref === messageKey);
    const sent = read('submission', claim?.seal, claim?.at, /^mail_[a-f0-9]{64}$/);
    const inbox = read('inbox', claim?.seal, claim?.at, /^inbox_[a-f0-9]{64}$/);
    const office = read('office', inbox?.seal, inbox?.at, /^[a-f0-9]{64}$/);
    const delivery = sent ? { status: 'accepted', providerAcceptedAt: sent.at }
      : { status: claim ? 'uncertain' : 'not_sent' };
    if (inbox) delivery.receivedAt = inbox.at;
    if (office) delivery.acknowledgedAt = office.at;
    return { delivery: Object.freeze(delivery), claim, sent, inbox, office };
  }
  return { packet: { operationKey, messageKey, message }, payloadDigest, keys, event, inspect };
}

// Private preflight only. Approval must pin this exact reviewed envelope and
// its request, account identities and destination. Never accept a browser key.
function developmentMailIntent({ row, binding, mail }) {
  return plan(row, binding, mail).packet.messageKey;
}

// The server supplies the complete readback for these four operation keys.
// No transport, connection identity or private row reaches the tablet.
function readDevelopmentDelivery({ row, binding, rows, mail, now = Date.now }) {
  try { return plan(row, binding, mail).inspect(rows, now()).delivery; }
  catch { return held; }
}

// The private reviewer verifies the complete independently read snapshot.
// Only its digest, never the mailbox configuration or key, goes to the tablet.
function pinDevelopmentDelivery({ row, binding, rows, mail, now }) {
  check(Array.isArray(rows) && rows.length > 0 && rows.length <= kinds.length);
  const proof = Object.freeze({ ...row });
  const effects = Object.freeze(rows.map(item => Object.freeze({ ...item })));
  const delivery = readDevelopmentDelivery({ row: proof, binding, rows: effects, mail, now });
  check(delivery.status === 'accepted' || delivery.status === 'uncertain');
  return deliveryDigest(proof.OPERATION_KEY, proof.ROWID, proof.OWNER, effects);
}

/**
 * Private, one-operation Development worker. Its host must verify the project,
 * independent SDK principals, unique indexes and fresh operator approval.
 * No HTTP route, scheduling, credential lookup, or implicit submission.
 * Reconciliation has no send path, including after a lost acknowledgment.
 */
async function runDevelopmentMail({ row, binding, mail, writer, auditor, authority, readOffice, now = Date.now }) {
  let attempted = false;
  try {
    row = { ...row };
    binding = { ...binding };
    const { packet, payloadDigest, keys, event, inspect } = plan(row, binding, mail);
    const { operationKey, messageKey, message } = packet;
    const { keySecret, timeoutMs = 2000 } = mail;
    const { mode, notBefore, expiresAt } = authority;
    check(['submit', 'reconcile'].includes(mode) && Number.isSafeInteger(notBefore) && Number.isSafeInteger(expiresAt)
      && notBefore > 0 && expiresAt > notBefore && expiresAt - notBefore <= 2 * 60 * 60 * 1000
      && writer && auditor && writer !== auditor && typeof writer.datastore === 'function'
      && typeof auditor.zcql === 'function');
    const target = Object.freeze({ app: writer, projectId: binding.projectId });
    const writerConfig = writer.config;
    const auditConfig = auditor.config;
    check([writerConfig, auditConfig].every(config => Object.isFrozen(config)
      && config?.projectId === target.projectId && config.environment?.toLowerCase() === 'development'));

    // Check the original SDK targets and approval on both sides of each
    // asynchronous operation. A replacement client cannot inherit a claim.
    function checkedNow() {
      const at = now();
      const env = process.env;
      // The audit query precedes the insert transport. Check the host before
      // either SDK can log request details or resolve an alternate target.
      check(Number.isSafeInteger(at) && at >= notBefore && at < expiresAt
        && env.X_ZOHO_CATALYST_ENVIRONMENT === 'Development' && env.ZC_SECURE?.toLowerCase() !== 'override'
        && (env.ZC_LOG_LVL ?? 'NONE') === 'NONE' && !env.NODE_DEBUG && env.NODE_TLS_REJECT_UNAUTHORIZED !== '0'
        && !Object.hasOwn(env, 'X_ZOHO_CATALYST_REQ_RETRY') && (env.X_ZOHO_CATALYST_IS_LOCAL ?? 'false') === 'false'
        && (env.X_ZOHO_CATALYST_CONSOLE_URL ?? 'https://api.catalyst.zoho.com') === 'https://api.catalyst.zoho.com'
        && (env.X_ZOHO_CATALYST_ACCOUNTS_URL ?? 'https://accounts.zoho.com') === 'https://accounts.zoho.com'
        && writer.config === writerConfig && auditor.config === auditConfig
        && authority.approved === true && authority.projectId === target.projectId && authority.messageKey === messageKey
        && authority.mode === mode && authority.notBefore === notBefore && authority.expiresAt === expiresAt
        && mail.enabled === true && mail.environment === 'Development' && mail.projectId === target.projectId);
      return at;
    }
    const remaining = () => Math.min(timeoutMs, expiresAt - checkedNow());
    check(mail.readerOnly === undefined);
    const adapter = createZohoMailAdapter(mode === 'submit' ? { ...mail, now: checkedNow }
      : { ...mail, outbound: undefined, readerOnly: true, now: checkedNow });
    const where = [row.OPERATION_KEY, ...Object.values(keys)].map(key => 'OPERATION_KEY = ' + sqlValue(key));
    const query = 'SELECT * FROM ' + TABLE + ' WHERE ' + where.join(' OR ') + ' LIMIT 6';

    async function snapshot() {
      const results = await bounded(() => {
        checkedNow();
        return auditor.zcql().executeZCQLQuery(query);
      }, remaining());
      const rows = unwrapRows(results, TABLE);
      const proof = rows.filter(item => item.OPERATION_KEY === row.OPERATION_KEY);
      check(proof.length === 1 && proof[0].ROWID === row.ROWID && proof[0].SEAL === row.SEAL);
      verifyDevelopmentRequest(proof[0], binding);
      return inspect(rows.filter(item => item.OPERATION_KEY !== row.OPERATION_KEY), checkedNow());
    }

    async function persist(candidate) {
      Object.freeze(candidate);
      let outcome = 'unknown';
      try {
        outcome = await bounded(() => {
          checkedNow();
          return insertEffectOnce(target, candidate);
        }, remaining());
      } catch { /* Only a complete independent readback can resolve a lost insert response. */ }
      const current = await snapshot();
      const winner = { notification: current.claim, submission: current.sent,
        inbox: current.inbox, office: current.office }[candidate.KIND];
      // A confirmed conflict can never grant this attempt permission to send.
      check((outcome === 'success' || outcome === 'unknown') && winner?.seal === candidate.SEAL);
      return current;
    }

    let state = await snapshot();
    if (mode === 'submit') {
      if (state.claim) return state.delivery;
      state = await persist(event('notification', row.SEAL, checkedNow(), messageKey));
      check(!state.sent && !state.inbox);
      const signal = AbortSignal.timeout(remaining());
      attempted = true;
      const sent = await adapter.submit(packet, { payloadDigest, signal, projectId: binding.projectId });
      check(sent.operationKey === operationKey && sent.messageKey === messageKey && sent.status === 'accepted');
      state = await persist(event('submission', state.claim.seal, checkedNow(), sent.receiptRef));
      return state.delivery;
    }

    if (!state.claim) return state.delivery;
    if (!state.inbox) {
      const [hit] = await adapter.readInbox(message.subject, { claimed: state.claim.at,
        operationKey, messageKey, payloadDigest, signal: AbortSignal.timeout(remaining()) });
      state = await persist(event('inbox', state.claim.seal, hit.receivedAt, hit.inboxRef));
    }
    if (readOffice && !state.office) {
      const records = await bounded(() => {
        checkedNow();
        return readOffice(operationKey);
      }, remaining());
      checkedNow();
      check(Array.isArray(records) && records.length <= 1);
      if (records.length) {
        const [ack] = records;
        exact(ack, ['operationKey', 'inboxRef', 'status', 'officeRef', 'at']);
        check(ack.operationKey === operationKey && ack.inboxRef === state.inbox.ref && ack.status === 'office_acknowledged'
          && Number.isSafeInteger(ack.at) && ack.at >= state.inbox.at && ack.at <= checkedNow()
          && typeof ack.officeRef === 'string' && /^[\w-]{1,128}$/.test(ack.officeRef));
        const ref = keyedDigest(keySecret, 'demo-office/1', [messageKey, ack.inboxRef, officeReference(ack.officeRef), ack.at]);
        state = await persist(event('office', state.inbox.seal, ack.at, ref));
      }
    }
    return state.delivery;
  } catch {
    return attempted ? Object.freeze({ status: 'uncertain' }) : held;
  }
}

module.exports = { developmentMailKeys, developmentMailIntent, readDevelopmentDelivery, pinDevelopmentDelivery, runDevelopmentMail };
