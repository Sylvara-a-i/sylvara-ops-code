'use strict';

const { isDeepStrictEqual: same } = require('node:util');
const { bounded } = require('../launch-catch-handoff');
const { keyedDigest } = require('../functions/revenue_desk_call_gateway/lib/security');
const { check } = require('../sales-demo/ledger');
const { exact, preparePlan } = require('../sales-demo/evidence');
const { exact: exactFields } = require('../sales-demo/development-job/job-identity');
const { directVisits: { selectedVisit }, linkFor } = require('../sales-demo/tablet-binding');
const { HEX, ID } = require('../sales-demo/visit-journal');
const { configuration, requiredMedia } = require('./openai-protocol');
const { prepareBusinessPolicy } = require('./business-policy');
const { createTwilio } = require('./twilio');
const { handsetReview } = require('./handset');

// Keep older approvals byte-for-byte unchanged. A separate parent budget
// applies only to a fresh phone qualification, never to a delivery release.
function parentBudget(input, mode) {
  if (!Object.hasOwn(input, 'parentBudgetSeconds')) return {};
  const { parentBudgetSeconds } = input;
  check(mode === 'qualification' && Number.isSafeInteger(parentBudgetSeconds)
    && parentBudgetSeconds > 0 && parentBudgetSeconds <= 900);
  // A timing budget alone grants no authority to modify a live parent.
  // Both the carrier and the read-only settlement Job must pin the option.
  if (Object.hasOwn(input, 'applyParentLimit')) {
    check(input.applyParentLimit === true && parentBudgetSeconds >= 60);
    return { parentBudgetSeconds, applyParentLimit: true };
  }
  return { parentBudgetSeconds };
}

// Snapshot the exact reviewed asset once for both the release and TwiML.
// As with the notice, the private reviewer checks bytes before activation.
function cueAsset(carrier) {
  if (!Object.hasOwn(carrier, 'keypadCue')) return {};
  exactFields(carrier.keypadCue, ['url', 'durationMs', 'sha256']);
  const { url, durationMs, sha256 } = carrier.keypadCue;
  check(typeof sha256 === 'string' && HEX.test(sha256));
  return { keypadCue: Object.freeze({ url, durationMs, sha256 }) };
}

// Only the private, fictional phone test can request retained text. Bind the
// notice, archive and reviewer to this release separately from Live storage.
function conversationReview(input, mode, route) {
  if (!Object.hasOwn(input, 'conversation')) return {};
  const approved = input.conversation;
  exactFields(approved, ['purpose', 'noticeVersion', 'archiveRef', 'reviewerRef', 'deleteAt']);
  const { purpose, noticeVersion, archiveRef, reviewerRef, deleteAt } = approved;
  check(mode === 'qualification' && purpose === 'fictional_qa' && noticeVersion === route.noticeVersion
    && /^direct-wav-v1-[a-f0-9]{64}$/.test(noticeVersion)
    && [archiveRef, reviewerRef].every(v => typeof v === 'string' && HEX.test(v))
    && archiveRef !== reviewerRef && Number.isSafeInteger(deleteAt)
    && deleteAt > route.expiresAt && deleteAt <= route.opensAt + 7 * 86400000);
  return { conversation: Object.freeze({ purpose, noticeVersion, archiveRef, reviewerRef, deleteAt }) };
}

// A private reviewer binds the compiled, per-company policy and media to the
// existing tablet assignment. This projection issues no grant or credential.
function directVisit({ carrier: carrierInput, policy: policyInput, ...options }) {
  const carrier = Object.freeze({ ...carrierInput });
  const { policy: compiled, plan } = prepareBusinessPolicy({ ...options, policy: policyInput });
  const privacy = conversationReview(carrier, options.mode, plan.route);
  const witness = handsetReview(carrier, options.mode);
  const policy = Object.freeze({ ...compiled, ...(privacy.conversation && { captureTranscript: true }),
    ...(witness.handset && { handsetCheck: true }) });
  const budget = parentBudget(carrier, options.mode);
  const cue = cueAsset(carrier);
  const shared = Object.hasOwn(carrier, 'webhookKey');
  exact(carrier, ['accountSid', shared ? 'webhookKey' : 'authToken', 'project', 'notice', 'alternative', 'maxCallSeconds',
    ...Object.keys(budget), ...Object.keys(cue), ...Object.keys(privacy), ...Object.keys(witness)]);
  const { accountSid, project, notice, alternative, maxCallSeconds } = carrier;
  const twilio = createTwilio({ ...carrier, ...cue, route: plan.route }, options.mode);
  const account = keyedDigest(options.keySecret, 'direct-demo-account/1', [accountSid]);
  const configurationRef = keyedDigest(options.keySecret, 'direct-demo-policy/1', [JSON.stringify({
    project, notice, alternative, ...cue, requiredMedia, session: configuration(policy),
    ...(shared && { webhookKeyId: carrier.webhookKey.id, webhookAlgorithm: 'HMAC_SHA256' }),
  })]);
  const visit = reviewedVisit(plan, options, { account, configurationRef, maxCallSeconds, ...budget, ...privacy, ...witness,
    ...(cue.keypadCue && { keypadCueMs: cue.keypadCue.durationMs }) });
  return Object.freeze({ ...visit, accountSid, policy, twilio });
}

// The restricted reader and Mail workers receive only the approved
// fingerprint. Neither the voice credentials nor the prompts belong there.
function deliveryVisit(options) {
  const { source, selected, keySecret, review } = options;
  if (selected) exact(selected, ['companyName', 'hours', 'services', 'serviceArea']);
  return reviewedVisit(preparePlan(source, keySecret, selected), options, review);
}

// Neither the voice host nor a read-only worker accepts a caller-supplied
// plan. Both derive the same immutable profile from the approved selection.
function reviewedVisit(plan, { selector, keySecret, mode = 'alias' }, input) {
  const review = Object.freeze({ ...input, ...conversationReview(input, mode, plan.route),
    ...handsetReview(input, mode) });
  const budget = parentBudget(review, mode);
  if (Object.hasOwn(review, 'keypadCueMs')) {
    const { keypadCueMs } = review;
    check(Number.isSafeInteger(keypadCueMs) && keypadCueMs > 0 && keypadCueMs <= 3000);
    budget.keypadCueMs = keypadCueMs;
  }
  if (review.conversation) budget.conversation = review.conversation;
  if (review.handset) budget.handset = review.handset;
  exact(review, ['account', 'configurationRef', 'maxCallSeconds', ...Object.keys(budget)]);
  const { account, configurationRef, maxCallSeconds } = review;
  check([account, configurationRef].every(x => typeof x === 'string' && HEX.test(x))
    && Number.isSafeInteger(maxCallSeconds) && maxCallSeconds > 0 && maxCallSeconds <= 900);
  // The release seal includes the purpose. A phone-only qualification
  // cannot acquire a delivery grant by swapping the Job or mailbox.
  check(mode === 'alias' || mode === 'dedicated' || mode === 'qualification');
  const { projectId, operator, revision } = selector;
  const { route } = plan;
  exact(selector, ['projectId', 'operator', 'revision']);
  check(typeof projectId === 'string' && ID.test(projectId)
    && [operator, revision].every(v => typeof v === 'string' && HEX.test(v))
    && (plan.trade ?? 'plumbing') === 'plumbing' && route.keypadWindowMs >= 1000);
  const selection = Object.freeze({ projectId, operator, revision, visitKey: route.visitKey });
  const release = keyedDigest(keySecret, 'direct-demo-approval/1', [JSON.stringify({
    selection, account, configurationRef, maxCallSeconds, mode, ...budget,
  })]);
  return Object.freeze({ plan, selection, release, review, maxCallSeconds, mode });
}

function createVisitGuard({ visit, reader, readApproval, effects, keySecret, now, timeoutMs, journal }) {
  const { plan, selection, release } = visit;
  const { config, credential, zcql } = reader;
  const { projectId } = selection;
  const permit = journal.seal('permit', projectId, selection.operator, selection.revision);
  const { route } = plan;
  check(effects.projectId === projectId && config?.projectId === projectId && Object.isFrozen(config)
    && typeof readApproval === 'function' && typeof zcql === 'function'
    && typeof now === 'function' && Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 5000);
  let last = route.opensAt;

  function current(signal) {
    signal.throwIfAborted();
    const at = now();
    check(Number.isSafeInteger(at) && at >= last && at < route.expiresAt
      && reader.config === config && reader.credential === credential && reader.zcql === zcql
      && credential.strictScope === true && credential.getCurrentUser() === 'user'
      && credential.getCurrentUserType() === 'user');
    last = at;
    return at;
  }

  // The assignment worker needs the same authority before a link exists.
  // No call or delivery surface may rely on this narrower check alone.
  async function approval(signal) {
    const since = current(signal);
    const grants = await bounded(() => readApproval(selection, signal), timeoutMs);
    const at = current(signal);
    check(Array.isArray(grants) && grants.length === 1);
    const [grant] = grants;
    check(grant?.release === release && grant.status === 'verified_active'
      && Number.isSafeInteger(grant.observedAt) && grant.observedAt >= since && grant.observedAt <= at
      && grant.expiresAt === route.expiresAt && grant.preMediaIsolation === true
      && grant.noticeVerified === true && grant.alternativeVerified === true
      && grant.recordingDisabled === true && grant.internalOnly === true);
    if (visit.review.handset) {
      check(grant.handsetApproved === true && same(grant.handset, visit.review.handset));
    }
    if (visit.review.conversation) {
      check(same(grant.conversation, visit.review.conversation)
        && grant.transcriptionApproved === true && grant.deletionVerified === true);
    }
  }

  const expected = { release, visitKey: route.visitKey };
  const preparation = (extra = []) =>
    journal.batch([['prepare_owner', permit], ['prepared', permit], ['revoked', permit], ...extra]);

  async function authority(signal, phase) {
    await approval(signal);
    if (phase === undefined) check(await journal.read('revoked', permit) === null);
    else {
      // Earlier lookups can predate a competing reservation or a lost owner.
      // Read the expected preparation state and veto together after approval.
      check(phase === 'unassigned' || phase === 'reserved');
      const [owner, ready, revoked] = await preparation();
      check(revoked === null && ready === null && same(owner, phase === 'reserved' ? expected : null));
    }
    return current(signal);
  }

  // A link can outlive a lost acknowledgment during preparation. Require the
  // original owner and independent completion evidence for this exact release.
  async function linked(signal) {
    const [, { scope, link }] = await Promise.all([
      approval(signal),
      selectedVisit(reader, selection, now, timeoutMs, signal, () => current(signal)),
    ]);
    check(same(link, JSON.parse(linkFor(scope, plan, keySecret).CONTENT)));
    current(signal);
  }

  async function prepared(extra) {
    const [owner, ready, revoked, ...rows] = await preparation(extra);
    check(revoked === null && same(owner, expected) && same(ready, expected));
    return rows;
  }

  async function verify(signal) {
    await Promise.all([linked(signal), prepared()]);
    return current(signal);
  }

  // Check both preparation receipts after any slow approval. Their three
  // keys and the two call stops fit in the same bounded observation.
  async function observe(signal, extra) {
    await linked(signal);
    const rows = await prepared(extra);
    current(signal);
    return rows;
  }

  return Object.freeze({ current, authority, verify, observe, permit });
}

module.exports = { directVisit, deliveryVisit, createVisitGuard };
