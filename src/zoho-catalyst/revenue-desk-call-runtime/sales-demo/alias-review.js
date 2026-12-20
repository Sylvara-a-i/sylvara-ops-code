'use strict';

const { KeyObject, constants, createPublicKey, privateDecrypt, randomBytes } = require('node:crypto');
const { registration } = require('./alias-enrollment');
const { reviewDigest, challengeScope, verifyChallengeProof } = require('./alias-challenge');
const { challengeIntent, challengeClaim } = require('./alias-challenge-send');

function check(ok) {
  if (!ok) throw new Error('Mail enrollment review unavailable.');
}

// Private operator process only. Use an independent read of the saved rule
// and both enrollment slots after withdrawal. Never pass the RSA private key
// to a callback or return either symmetric key in the challenge binding.
function reviewAliasEnrollment({ enrollment, rows, observedRuleDigest, privateKey,
  proofKey, mailFrom, qaMailbox, opensAt, expiresAt, now = Date.now() }, senderKey) {
  let signingKey;
  try {
    const { operation, key, label } = registration(enrollment);
    check(Number.isSafeInteger(now) && now >= enrollment.expiresAt
      && Number.isSafeInteger(opensAt) && opensAt >= now
      && Number.isSafeInteger(expiresAt) && expiresAt > opensAt && expiresAt - opensAt <= 60000
      && enrollment.ruleDigest === observedRuleDigest && Array.isArray(rows) && rows.length === 1);
    const row = rows[0];
    check(row.OPERATION_KEY === operation && typeof row.CONTENT === 'string'
      && /^[A-Za-z0-9_-]{512}$/.test(row.CONTENT)
      && privateKey instanceof KeyObject && privateKey.type === 'private' && createPublicKey(privateKey).equals(key));
    signingKey = privateDecrypt({ key: privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: 'sha256', oaepLabel: label(row.OWNER) }, Buffer.from(row.CONTENT, 'base64url'));
    check(signingKey.every(byte => byte >= 33 && byte <= 126));
    if (senderKey !== undefined) {
      check(typeof senderKey === 'string' && senderKey.length >= 32);
      const sender = Buffer.from(senderKey);
      try { check(!signingKey.equals(sender) && !proofKey.equals(sender)); }
      finally { sender.fill(0); }
    }
    const { projectId, origin, enrollmentId, ruleDigest } = enrollment;
    const binding = { projectId, origin, enrollmentId, ruleDigest,
      challengeId: randomBytes(32).toString('hex'), opensAt, expiresAt };
    const enrollmentDigest = reviewDigest(binding, row, { signingKey, proofKey, mailFrom, qaMailbox });
    return Object.freeze({ ...binding, enrollmentDigest });
  } catch {
    // Never expose cryptographic exceptions, provider identifiers or aliases.
    throw new Error('Mail enrollment review unavailable.');
  } finally {
    signingKey?.fill(0);
    if (Buffer.isBuffer(proofKey)) proofKey.fill(0);
  }
}

function checkGrant(grant, additional = []) {
  const fields = ['environment', 'dataCenter', 'orgId', 'connectionLinkName', 'scope',
    'retries', 'senderVerified', 'domainVerified', 'builtIn', ...additional];
  check(grant && Reflect.ownKeys(grant).length === fields.length && fields.every(name =>
    Object.hasOwn(Object.getOwnPropertyDescriptor(grant, name) ?? {}, 'value')));
  check(grant.environment === 'Development' && grant.dataCenter === 'US' && grant.retries === 0
    && grant.senderVerified === true && grant.domainVerified === true && grant.builtIn === true
    && grant.scope === 'ZohoCatalyst.email.CREATE' && typeof grant.orgId === 'string'
    && /^[1-9]\d{0,29}$/.test(grant.orgId) && typeof grant.connectionLinkName === 'string'
    && /^[A-Za-z][A-Za-z0-9_]{0,99}$/.test(grant.connectionLinkName));
}

// Separate private review for a single synthetic send. The worker gets the
// private binding and a sealed permission, never either callback key.
function reviewAliasChallengeSend(input, grant, keySecret) {
  const { mailFrom, qaMailbox, rows } = input;
  const binding = reviewAliasEnrollment({ ...input, mailFrom, qaMailbox, rows }, keySecret);
  // A mail Date header can lose milliseconds. Align the window start
  // instead of allowing a timestamp from before the approved window.
  check(binding.opensAt % 1000 === 0);
  checkGrant(grant);
  const approval = { ...grant, mailFrom, qaMailbox, projectId: binding.projectId,
    opensAt: binding.opensAt, expiresAt: binding.expiresAt };
  const intent = challengeIntent(binding, rows[0], approval, keySecret);
  return Object.freeze({ binding, approval: Object.freeze({ ...approval, intent }) });
}

// Read all three slots independently after withdrawal. A signed arrival
// can resolve the alias observation even if the send response was lost.
// This result never implies provider acceptance or grants another send.
function verifyAliasChallengeArrival({ binding, approval, keySecret, rows, candidate, observedRuleDigest, challengeReceivedTime,
  now = Date.now() } = {}) {
  try {
    const { registration, operation } = challengeScope(binding);
    checkGrant(approval, ['mailFrom', 'qaMailbox', 'projectId', 'opensAt', 'expiresAt', 'intent']);
    check(Number.isSafeInteger(now) && now >= binding.expiresAt && observedRuleDigest === binding.ruleDigest
      && binding.opensAt % 1000 === 0 && approval.projectId === binding.projectId
      && approval.opensAt === binding.opensAt && approval.expiresAt === binding.expiresAt
      && approval.mailFrom === candidate.mailFrom && approval.qaMailbox === candidate.qaMailbox
      && Array.isArray(rows) && rows.length === 3
      && ['OPERATION_KEY', 'OWNER', 'ROWID'].every(field => new Set(rows.map(row => row[field])).size === 3));
    const source = rows.find(row => row.OPERATION_KEY === registration);
    const proof = rows.find(row => row.OPERATION_KEY === operation);
    const saved = rows.find(row => row !== source && row !== proof);
    check(proof && typeof saved.ROWID === 'string' && /^[1-9]\d{0,29}$/.test(saved.ROWID)
      && approval.intent === challengeIntent(binding, source, approval, keySecret));
    const claim = challengeClaim(binding, approval.intent, keySecret, saved.OWNER);
    check(saved.OPERATION_KEY === claim.OPERATION_KEY && saved.CONTENT === claim.CONTENT);
    return verifyChallengeProof({ binding, rows: [source, proof], candidate, challengeReceivedTime });
  } catch { return false; }
  finally {
    if (Buffer.isBuffer(candidate?.signingKey)) candidate.signingKey.fill(0);
    if (Buffer.isBuffer(candidate?.proofKey)) candidate.proofKey.fill(0);
  }
}

module.exports = { reviewAliasEnrollment, reviewAliasChallengeSend, verifyAliasChallengeArrival };
