'use strict';

const { createHash, createHmac, randomUUID } = require('node:crypto');
const { unwrapRows } = require('../functions/revenue_desk_call_gateway/lib/catalyst-store');
const { developmentSdkReady, tableInsert } = require('./catalyst-insert');
const { createArrival, developmentHost } = require('./alias-arrival');
const { authenticateAliasEvent, matchesAddress } = require('./alias-event');

const TABLE = 'DemoMailEnrollmentV1';
const HEX = /^[a-f0-9]{64}$/;
const ID = /^[1-9]\d{0,29}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const FIELDS = ['projectId', 'origin', 'enrollmentId', 'ruleDigest', 'enrollmentDigest', 'challengeId', 'opensAt', 'expiresAt'];
const digest = (...values) => createHash('sha256').update(JSON.stringify(values)).digest('hex');
const seal = (key, ...values) => createHmac('sha256', key).update(JSON.stringify(values)).digest('hex');
const write = tableInsert(TABLE, ['OPERATION_KEY', 'OWNER', 'CONTENT'], row =>
  HEX.test(row.OPERATION_KEY) && UUID.test(row.OWNER) && HEX.test(row.CONTENT));

function check(ok) {
  if (!ok) throw new Error('Mail challenge unavailable.');
}

function exact(input, fields) {
  check(input && Object.getPrototypeOf(input) === Object.prototype && Reflect.ownKeys(input).length === fields.length
    && fields.every(name => Object.hasOwn(Object.getOwnPropertyDescriptor(input, name) ?? {}, 'value')));
}

// A challenge uses the Mail filter's subject format but cannot take a
// request ID or derive any lookup or destination from the incoming subject.
function challengeReference({ projectId, enrollmentId, challengeId }) {
  return 'demo_' + digest('demo-mail-challenge-subject/1', projectId, enrollmentId, challengeId);
}

function challengeScope(binding) {
  exact(binding, FIELDS);
  const { projectId, origin, enrollmentId, enrollmentDigest, ruleDigest, challengeId, opensAt, expiresAt } = binding;
  developmentHost(origin, projectId);
  const ids = [enrollmentId, enrollmentDigest, ruleDigest, challengeId];
  check(ids.every(id => typeof id === 'string' && HEX.test(id)) && new Set(ids).size === ids.length
    && Number.isSafeInteger(opensAt) && Number.isSafeInteger(expiresAt)
    && opensAt > 0 && expiresAt > opensAt && expiresAt - opensAt <= 60000);
  // A replacement challenge, authority window or candidate must not let
  // this enrollment acquire another proof slot.
  return {
    registration: digest('demo-mail-registration/1', projectId, enrollmentId),
    operation: digest('demo-mail-challenge/1', projectId, enrollmentId),
    reference: challengeReference(binding),
  };
}

function challengeQuery({ registration, operation }) {
  return 'SELECT * FROM ' + TABLE + " WHERE OPERATION_KEY = '" + registration
    + "' OR OPERATION_KEY = '" + operation + "' LIMIT 3";
}

function candidatePin(binding, candidate) {
  exact(candidate, ['signingKey', 'proofKey', 'mailFrom', 'qaMailbox']);
  const { signingKey, proofKey, mailFrom, qaMailbox } = candidate;
  check(Buffer.isBuffer(signingKey) && signingKey.length >= 32 && signingKey.length <= 256
    && Buffer.isBuffer(proofKey) && proofKey.length === 32 && !signingKey.equals(proofKey)
    && signingKey.some(byte => byte !== 0) && proofKey.some(byte => byte !== 0)
    && matchesAddress(mailFrom, mailFrom) && matchesAddress(qaMailbox, qaMailbox)
    && mailFrom.toLowerCase() !== qaMailbox.toLowerCase());
  const keyPin = createHmac('sha256', proofKey).update('demo-mail-challenge-key/1').update(signingKey).digest('hex');
  return seal(proofKey, 'demo-mail-challenge-review/1', binding.origin,
    binding.ruleDigest, binding.challengeId, binding.opensAt, binding.expiresAt,
    mailFrom, qaMailbox, keyPin);
}

// Pin this separately after operator review and independent key recovery.
// A matching setup request alone must never authorize a challenge.
function reviewedEnrollment(pin, row, registration) {
  checkRow(row, registration);
  check(/^[A-Za-z0-9_-]{512}$/.test(row.CONTENT));
  return digest('demo-mail-challenge-candidate/1', pin, row.OPERATION_KEY, row.ROWID, row.OWNER, row.CONTENT);
}

function reviewDigest(binding, row, candidate) {
  const registration = digest('demo-mail-registration/1', binding.projectId, binding.enrollmentId);
  return reviewedEnrollment(candidatePin(binding, candidate), row, registration);
}

function checkRow(row, operation) {
  check(row?.OPERATION_KEY === operation && typeof row.ROWID === 'string' && ID.test(row.ROWID)
    && typeof row.OWNER === 'string' && UUID.test(row.OWNER) && typeof row.CONTENT === 'string');
}

// The signed callback carries an integer. Only the separate private folder
// review supplies a decimal string. Never use the sender's Date or a clock offset.
function reviewedTime(value, binding) {
  check(typeof value === 'string' && /^[1-9]\d{12}$/.test(value));
  const at = Number(value);
  check(at >= binding.opensAt && at < binding.expiresAt);
  return at;
}

function proofSeal(key, operation, owner, binding, reference, receivedTime) {
  return seal(key, 'demo-mail-challenge-proof/2', operation, owner, binding.enrollmentDigest, reference, receivedTime);
}

function wipe(candidate) {
  if (Buffer.isBuffer(candidate?.signingKey)) candidate.signingKey.fill(0);
  if (Buffer.isBuffer(candidate?.proofKey)) candidate.proofKey.fill(0);
}

// Require the complete two-slot readback. A missing, duplicated or extra
// row is unresolved. This review never enables a listener.
function verifyChallengeProof({ binding, rows, candidate, challengeReceivedTime } = {}) {
  try {
    const scope = challengeScope(binding);
    const receivedTime = reviewedTime(challengeReceivedTime, binding);
    check(Array.isArray(rows) && rows.length === 2);
    const registration = rows.find(row => row.OPERATION_KEY === scope.registration);
    const proof = rows.find(row => row.OPERATION_KEY === scope.operation);
    check(reviewedEnrollment(candidatePin(binding, candidate), registration, scope.registration) === binding.enrollmentDigest);
    checkRow(proof, scope.operation);
    return proof.ROWID !== registration.ROWID && proof.OWNER !== registration.OWNER
      && proof.CONTENT === proofSeal(candidate.proofKey, scope.operation, proof.OWNER, binding, scope.reference, receivedTime);
  } catch { return false; }
  finally { wipe(candidate); }
}

// The delivery host supplies the independently reviewed rule and a protected
// reader for disposable keys. A signing key alone cannot authorize a receipt.
// Authenticate the original bytes before querying either enrollment slot.
function createAliasVerifier({ qualification, auditor, projectId, origin, mailFrom, qaMailbox, now, separateKeys }) {
  const fields = ['binding', 'observedRuleDigest', 'challengeReceivedTime', 'readCandidate'];
  exact(qualification, fields);
  const { binding, observedRuleDigest, challengeReceivedTime, readCandidate } = qualification;
  const scope = challengeScope(binding);
  const pins = Object.freeze({ ...binding });
  reviewedTime(challengeReceivedTime, pins);
  const config = auditor.config;
  const query = challengeQuery(scope);
  check(pins.projectId === projectId && pins.origin === origin && observedRuleDigest === pins.ruleDigest
    && typeof readCandidate === 'function' && typeof now === 'function' && typeof auditor.zcql === 'function');
  function active(signal) {
    signal.throwIfAborted();
    const at = now();
    check(Number.isSafeInteger(at) && at >= pins.expiresAt && auditor.config === config
      && Object.isFrozen(config) && config.projectId === projectId && config.environment?.toLowerCase() === 'development'
      && qualification.binding === binding && qualification.observedRuleDigest === observedRuleDigest
      && qualification.challengeReceivedTime === challengeReceivedTime
      && qualification.readCandidate === readCandidate && FIELDS.every(name => binding[name] === pins[name]));
    return at;
  }
  async function authenticate(raw, rawHeaders, signal) {
    const receivedAt = active(signal);
    const candidate = await readCandidate(signal);
    const discard = () => wipe(candidate);
    try {
      signal.addEventListener('abort', discard, { once: true });
      active(signal);
      const pin = candidatePin(pins, candidate);
      check(candidate.mailFrom === mailFrom && candidate.qaMailbox === qaMailbox
        && separateKeys.every(key => !candidate.signingKey.equals(key) && !candidate.proofKey.equals(key)));
      const match = authenticateAliasEvent({ raw, rawHeaders, secret: candidate.signingKey,
        from: mailFrom, to: qaMailbox, now: receivedAt });
      active(signal);
      const rows = unwrapRows(await auditor.zcql().executeZCQLQuery(query), TABLE);
      active(signal);
      // The same key must authenticate the event and the reviewed registration,
      // including across the asynchronous evidence read.
      check(candidatePin(pins, candidate) === pin
        && verifyChallengeProof({ binding: pins, rows, candidate, challengeReceivedTime }));
      return claim => {
        check(claim.claimed >= pins.expiresAt);
        return match(claim);
      };
    } catch {
      throw new Error('Mail arrival verification unavailable.');
    } finally {
      signal.removeEventListener('abort', discard);
      discard();
    }
  }
  return Object.freeze({ authenticate, active });
}

// Discard both buffers before the first SDK operation, even when a
// dependency stalls or the callback deadline fires during key retrieval.
function inspect(candidate, binding, active, raw, rawHeaders, operation, reference, diagnostic) {
  try {
    const pin = candidatePin(binding, candidate);
    const { signingKey, proofKey, mailFrom, qaMailbox } = candidate;
    const match = authenticateAliasEvent({ raw, rawHeaders, secret: signingKey,
      from: mailFrom, to: qaMailbox, now: active() }, diagnostic);
    const { observedAt } = match({ claimed: binding.opensAt, operationKey: reference, expiresAt: binding.expiresAt });
    const owner = randomUUID();
    const proof = Object.freeze({ OPERATION_KEY: operation, OWNER: owner,
      CONTENT: proofSeal(proofKey, operation, owner, binding, reference, observedAt) });
    return { pin, proof };
  } finally { wipe(candidate); }
}

// The private reader must honor cancellation and supply fresh, disposable key buffers. No candidate
// or signing material comes from the POST, environment or package binding.
function createAliasChallenge({ settings, readCandidate, initialize, ready = developmentSdkReady,
  insert = write, now = Date.now, version = process.versions.node, diagnostic = false } = {}) {
  if (settings?.enabled !== true) return undefined;
  exact(settings, ['enabled', 'env', 'binding', 'timeoutMs']);
  const { binding, env, timeoutMs } = settings;
  const { registration, operation, reference } = challengeScope(binding);
  const pins = Object.freeze({ ...binding });
  const { projectId, origin, enrollmentDigest, opensAt, expiresAt } = pins;
  const runtime = /^24\.(\d+)\.(\d+)$/.exec(version);
  check(runtime && (+runtime[1] > 22 || (+runtime[1] === 22 && +runtime[2] >= 1))
    && typeof diagnostic === 'boolean' && [readCandidate, initialize, ready, insert, now].every(fn => typeof fn === 'function'));
  const query = challengeQuery({ registration, operation });
  let spent = false;

  // This process-local result describes only the first signed challenge
  // match or rejection. It is never storage proof or permission to retry.
  const review = diagnostic ? { subject: 'Demo internal QA request ' + reference, result: undefined } : undefined;
  const handler = createArrival({ origin, projectId, env, timeoutMs, open(req, signal) {
    const start = now();
    const active = () => {
      signal.throwIfAborted();
      const at = now();
      check(!req.aborted && settings.enabled === true && settings.env === env && settings.binding === binding
        && settings.timeoutMs === timeoutMs && FIELDS.every(name => pins[name] === binding[name])
        && env.X_ZOHO_CATALYST_ENVIRONMENT === 'Development' && env.ZC_SECURE?.toLowerCase() !== 'override'
        && Number.isSafeInteger(start) && start >= opensAt && Number.isSafeInteger(at) && at >= start
        && at < expiresAt && at - start < timeoutMs && ready());
      return at;
    };
    active();
    check(!spent);
    return async (raw, rawHeaders) => {
      active();
      const { pin, proof } = inspect(await readCandidate(signal), pins, active, raw, rawHeaders, operation, reference, review);
      if (review) review.result ??= 'matched';
      const app = initialize(req, { scope: 'admin' });
      const config = Object.freeze(app.config);
      const verify = () => {
        active();
        check(app.config === config && config.projectId === projectId
          && config.environment?.toLowerCase() === 'development'
          && app.credential.strictScope === true && app.credential.getCurrentUser() === 'admin');
      };
      const read = async expected => {
        verify();
        const result = await app.zcql().executeZCQLQuery(query);
        verify();
        const rows = unwrapRows(result, TABLE);
        check(rows.length === (expected ? 2 : 1));
        const source = rows.find(row => row.OPERATION_KEY === registration);
        check(reviewedEnrollment(pin, source, registration) === enrollmentDigest);
        if (expected) {
          const saved = rows.find(row => row.OPERATION_KEY === operation);
          checkRow(saved, operation);
          check(saved.ROWID !== source.ROWID && saved.OWNER !== source.OWNER
            && Object.entries(expected).every(([name, value]) => saved[name] === value));
        }
      };
      await read();
      verify();
      check(!spent);
      spent = true;
      let outcome = 'unknown';
      try {
        outcome = await insert(Object.freeze({ app, projectId }), proof, () => { verify(); return true; });
      }
      catch { /* Reconcile only the exact winning row. Never retry a missing response. */ }
      await read(proof);
      check(outcome === 'success' || outcome === 'unknown');
    };
  } });
  if (review) Object.defineProperty(handler, 'readDiagnostic', { value: () => review.result });
  return handler;
}

module.exports = { createAliasChallenge, challengeReference, challengeScope, reviewDigest,
  verifyChallengeProof, createAliasVerifier };
