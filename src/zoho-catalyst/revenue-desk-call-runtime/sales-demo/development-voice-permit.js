'use strict';

const { KeyObject, verify } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { keyedDigest } = require('../functions/revenue_desk_call_gateway/lib/security');
const { unwrapRows } = require('../functions/revenue_desk_call_gateway/lib/catalyst-store');
const { check } = require('./ledger');
const { exact } = require('./evidence');
const { EVENTS, HEX, ID, TTL } = require('./visit-journal');

function providerKey(key) {
  if (key instanceof KeyObject) {
    check(key.type === 'public' && key.asymmetricKeyType === 'ed25519');
    return key.export({ format: 'jwk' }).x;
  }
  check(typeof key === 'string' && /^[A-Za-z0-9+/]{43}=$/.test(key));
  const raw = Buffer.from(key, 'base64');
  check(raw.toString('base64') === key);
  return raw.toString('base64url');
}

function voiceTerms({ selector, mail, telnyx }) {
  const { commands, readback, watchdog } = telnyx;
  return Object.freeze({ projectId: selector.projectId, operator: selector.operator,
    revision: selector.revision, visitKey: selector.visitKey, mode: 'development_voice_v04',
    accountRef: readback.accountRef, connectionId: telnyx.connectionId,
    commandConnection: commands.connectionId, commandGrant: commands.grantDigest,
    opensAt: mail.approval.opensAt, expiresAt: mail.approval.expiresAt,
    maxCallMs: watchdog.maxCallMs, maxStepMs: watchdog.maxStepMs,
    status: 'verified_active', internalOnly: true, costApproved: true,
    monitorReady: true, restorationReady: true });
}

// Private review material only. Neither the issuer's signing key nor a table
// writer belongs in the voice package. The revision and visit each get one
// slot, independent of the spend decision, issuer or worker process.
function voicePermitProposal(settings, review) {
  exact(review, ['sourceRevision', 'decisionDigest']);
  const { telnyx: t, mail, keySecret, origin } = settings;
  const { grant } = t.readback;
  const terms = voiceTerms(settings);
  const { operator, projectId, revision, visitKey, opensAt, expiresAt } = terms;
  check(typeof review.sourceRevision === 'string' && /^[a-f0-9]{40}$/.test(review.sourceRevision)
    && typeof projectId === 'string' && ID.test(projectId)
    && [operator, revision, visitKey, terms.commandGrant, grant.grantDigest, review.decisionDigest]
      .every(v => typeof v === 'string' && HEX.test(v))
    && Number.isSafeInteger(opensAt) && Number.isSafeInteger(expiresAt)
    && opensAt > 0 && expiresAt > opensAt && expiresAt - opensAt <= TTL);
  const digest = (kind, value) => keyedDigest(keySecret, 'development/voice-permit/1/' + kind, [JSON.stringify(value)]);
  const permit = Object.freeze({ EVENT_KIND: 'voice_permit',
    OPERATION_KEY: digest('revision', [projectId, operator, revision]),
    REVISION_KEY: digest('visit', [projectId, visitKey]) });
  const withdrawal = Object.freeze({ EVENT_KIND: 'voice_withdrawn', OPERATION_KEY: permit.REVISION_KEY,
    REVISION_KEY: digest('withdrawn', permit.REVISION_KEY), CONTENT: 'withdrawn' });
  const a = mail.approval;
  // Old grants never authorize a scheduler or the additional storage reads.
  const extra = [];
  function bindJob(job, target, mode) {
    exact(job, ['projectId', 'poolId', 'functionId', 'jobName', 'opensAt', 'expiresAt']);
    check(Object.isFrozen(job) && job.projectId === projectId && job.opensAt === opensAt
      && job.expiresAt === expiresAt && [job.poolId, job.functionId].every(id => typeof id === 'string' && ID.test(id))
      && typeof job.jobName === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,19}$/.test(job.jobName));
    extra.push([target, mode, job.poolId, job.functionId, job.jobName]);
  }
  if (Object.hasOwn(settings, 'terminal')) bindJob(settings.terminal, 'demo_terminal_check', 'settle_visit');
  if (Object.hasOwn(settings, 'monitor')) {
    check(Object.hasOwn(settings, 'terminal') && settings.monitor.functionId !== settings.terminal.functionId
      && settings.monitor.jobName !== settings.terminal.jobName);
    bindJob(settings.monitor, 'demo_call_watch', 'watch_visit');
  }
  const commitment = digest('decision', [review.sourceRevision, review.decisionDigest, permit, terms, origin,
    providerKey(t.publicKey), t.assistantId, t.assistantVersionId, t.model, t.templateRevision, t.noticeMediaName, t.noticeVersion,
    grant.connectionId, grant.expiresAt, grant.grantDigest, t.commands.expiresAt,
    a.orgId, a.connectionLinkName, a.mailFrom, a.qaMailbox, ...extra]);
  return Object.freeze({ terms, permit, withdrawal, message: 'sylvara-development-voice-v1/' + commitment });
}

function signedVoicePermit(settings) {
  const { permit: binding, selector, telnyx, now, timeoutMs } = settings;
  exact(binding, ['auditor', 'publicKey', 'rowId', 'review']);
  const { auditor, publicKey, rowId, review } = binding;
  check(Object.isFrozen(binding) && Object.isFrozen(review)
    && publicKey instanceof KeyObject && publicKey.type === 'public' && publicKey.asymmetricKeyType === 'ed25519'
    && typeof rowId === 'string' && ID.test(rowId));
  check(providerKey(publicKey) !== providerKey(telnyx.publicKey));
  const { config, credential, zcql } = auditor;
  const clients = [settings.writer.app, settings.mail.app, telnyx.commands.app, telnyx.readback.grant.app];
  check(clients.every(client => auditor !== client && credential !== client.credential));
  const { permit, terms, message } = voicePermitProposal(settings, review);
  // One snapshot includes the sole authorized row AND any permanent
  // withdrawal. A missing row, collision or second row always withholds it.
  const sql = 'SELECT ROWID, OPERATION_KEY, REVISION_KEY, EVENT_KIND, CONTENT FROM ' + EVENTS
    + " WHERE OPERATION_KEY = '" + permit.OPERATION_KEY + "' OR OPERATION_KEY = '" + permit.REVISION_KEY + "'";
  let prior = terms.opensAt;
  return async function readPermit(ref, signal, dispatch = false) {
    const deadline = performance.now() + timeoutMs;
    function current() {
      signal.throwIfAborted();
      const at = now();
      check(Number.isSafeInteger(at) && at >= prior && at < terms.expiresAt
        && settings.permit === binding && isDeepStrictEqual(ref, selector)
        && auditor.config === config && Object.isFrozen(config) && config.projectId === terms.projectId
        && config.environment?.toLowerCase() === 'development' && auditor.zcql === zcql
        && auditor.credential === credential && credential.strictScope === true
        && credential.getCurrentUser() === 'user' && credential.getCurrentUserType() === 'user'
        && performance.now() < deadline);
      prior = at;
    }
    current();
    // The final read includes the tablet successor. Do not let a late
    // permit lookup conceal a Stop. Private settlement has its own cutoff.
    const stop = dispatch ? " OR OPERATION_KEY = '" + terms.revision + "'" : '';
    const rows = unwrapRows(await auditor.zcql().executeZCQLQuery(sql + stop + ' LIMIT 2'), EVENTS);
    current();
    check(rows.length === 1);
    const { CONTENT, ...row } = rows[0];
    check(isDeepStrictEqual(row, { ...permit, ROWID: rowId })
      && typeof CONTENT === 'string' && /^[A-Za-z0-9_-]{86}$/.test(CONTENT));
    const signature = Buffer.from(CONTENT, 'base64url');
    check(signature.toString('base64url') === CONTENT && verify(null, Buffer.from(message), publicKey, signature));
    current();
    return [terms];
  };
}

module.exports = { voicePermitProposal, voiceTerms, signedVoicePermit };
