'use strict';

const { KeyObject, constants, createPublicKey, privateDecrypt, randomBytes } = require('node:crypto');
const { registration } = require('./alias-enrollment');
const { reviewDigest } = require('./alias-challenge');

function check(ok) {
  if (!ok) throw new Error('Mail enrollment review unavailable.');
}

// Private operator process only. Use an independent read of the saved rule
// and both enrollment slots after withdrawal. Never pass the RSA private key
// to a callback or return either symmetric key in the challenge binding.
function reviewAliasEnrollment({ enrollment, rows, observedRuleDigest, privateKey,
  proofKey, mailFrom, qaMailbox, opensAt, expiresAt, now = Date.now() }) {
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

module.exports = { reviewAliasEnrollment };
