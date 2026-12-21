'use strict';

const { isDeepStrictEqual } = require('node:util');
const { keyedDigest } = require('../functions/revenue_desk_call_gateway/lib/security');
const { notification, submissionEvidence } = require('./notifications');
const { findLink, linkFor, selectedStart, selectedVisit } = require('./tablet-binding');
const { boundedInsert, insertOperatorOnce } = require('./catalyst-insert');
const { bounded } = require('../launch-catch-handoff');
const { identifier } = require('../functions/revenue_desk_call_gateway/lib/validation');
const { receptionistTemplate } = require('./telnyx-template');
const { current, currentWithLink, visitTransition } = require('./development-operator');
const { check } = require('./ledger');
const { exact, selectLinkedPlan } = require('./evidence');
const { receiptWindowClosed } = require('./receipt-budget');

// This is a private preparation step. Successful readback conveys no right
// to issue a provider command. On ambiguity inspect both keys, never reclaim.
async function persistLink({ scope, plan, secret, writer, auditor, timeoutMs, insertAssignment = insertOperatorOnce,
  beforeInsert, requireCurrent }) {
  check(writer && auditor && writer !== auditor && typeof writer.datastore === 'function'
    && Number.isInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 5000);
  const row = linkFor(scope, plan, secret);
  const prior = await findLink(auditor, scope, timeoutMs);
  // An earlier empty read cannot authorize repairing another host's
  // partial reservation. Reopen with fresh evidence of both records.
  if (beforeInsert) check(!prior);
  if (!prior) {
    // A lookup can outlive the permit. A failed guard is not a lost insert.
    if (beforeInsert) await beforeInsert();
    check(writer.config?.projectId === scope.projectId && writer.config.environment?.toLowerCase() === 'development');
    const target = Object.freeze({ app: writer, projectId: scope.projectId });
    const outcome = await boundedInsert({ bounded, insert: insertAssignment, target, row, timeoutMs, requireCurrent });
    // A definitive loser may see the winner's identical link before its
    // preparation time is stored. Only the winner may finish that pair.
    if (beforeInsert) check(outcome !== 'duplicate');
  }
  const observed = prior || await findLink(auditor, scope, timeoutMs);
  check(observed && JSON.stringify(observed) === row.CONTENT);
  return observed;
}

// Recheck the original envelope and each independently stored observation.
// An HTTP success, a claim, and an unreadable response are different states.
async function delivery(plan, row, config, accepted, signal, checkInbox) {
  const { keySecret, now, telnyx: { effects } } = config;
  const { operationKey, messageKey, claimed, inboxRef, receivedAt, officeRef, acknowledgedAt } = row;
  if (row.status === null) return { status: 'not_sent' };
  check(notification(plan, row, config).messageKey === messageKey
    && Number.isSafeInteger(claimed) && claimed >= plan.route.opensAt && claimed <= now());
  const winner = await effects.verifyNotification(row);
  if (row.status !== 'pending') await submissionEvidence(row, config, winner, true);
  const result = { status: row.status };
  if (row.status === 'accepted') {
    check(row.providerRef && !row.rejectionRef && accepted?.messageKey === messageKey
      && Number.isSafeInteger(accepted.at) && accepted.at >= claimed && accepted.at <= now());
    result.providerAcceptedAt = accepted.at;
  } else {
    check(['failed', 'pending', 'uncertain'].includes(row.status) && !row.providerRef
      && (row.status === 'failed') === Boolean(row.rejectionRef));
  }
  if (config.mailAliasOnly) {
    check(!checkInbox && !inboxRef && !officeRef && !receivedAt && !acknowledgedAt);
    // A lookup started inside the receiver's window cannot prove that the
    // window closed empty, even if the response arrives after the deadline.
    const lookupAt = now();
    check(Number.isSafeInteger(lookupAt) && lookupAt >= claimed);
    const at = await effects.readAliasArrival(row, winner, signal);
    const readAt = now();
    check(Number.isSafeInteger(readAt) && readAt >= lookupAt);
    if (row.status === 'failed') {
      check(at === null);
      return result;
    }
    result.aliasOnly = true;
    if (at !== null) {
      check(Number.isSafeInteger(at) && at >= claimed && at <= readAt && at - claimed <= 60_000);
      result.sylvaraObservedAt = at;
    } else if (lookupAt - claimed > 60_000) {
      // Display only. A later read can still recover a timely stored arrival.
      result.aliasWindowClosed = true;
    }
    return result;
  }
  if (inboxRef) {
    check(row.status !== 'failed' && Number.isSafeInteger(receivedAt) && receivedAt >= claimed && receivedAt <= now());
    await effects.verify('inbox', operationKey,
      keyedDigest(keySecret, 'demo-inbox/2', [winner, messageKey, inboxRef, receivedAt]));
    result.receivedAt = receivedAt;
  } else if (!checkInbox && row.status !== 'failed' && await effects.readInboxClosed(row, winner, now, signal)) {
    result.receiptCheckClosed = true;
  }
  if (officeRef) {
    check(inboxRef && Number.isSafeInteger(acknowledgedAt) && acknowledgedAt >= receivedAt && acknowledgedAt <= now());
    await effects.verify('office', operationKey,
      keyedDigest(keySecret, 'demo-office/2', [winner, messageKey, inboxRef, officeRef, acknowledgedAt]), null, { officeRef });
    result.acknowledgedAt = acknowledgedAt;
  }
  return result;
}

// Preparation, the answering worker and receipt-only replay must all pin
// the same assistant, notice, template, route and mail policy.
function assignmentRelease(config, read) {
  const { keySecret, telnyx: t } = config;
  const { assistantId, assistantVersionId, connectionId, templateRevision, noticeVersion, noticeMediaName } = t;
  const seal = (...parts) => keyedDigest(keySecret, 'telnyx-demo-v1', parts);
  const template = receptionistTemplate(t.model);
  identifier(connectionId, 'connection');
  identifier(noticeVersion, 'notice');
  // Bind the mail policy before preparation. A restarted worker must never
  // reinterpret an alias visit as permission to inspect an inbox or vice versa.
  const release = seal(config.mailAliasOnly ? 'release/alias-only/1' : 'release',
    connectionId, assistantId, assistantVersionId, templateRevision,
    noticeVersion, noticeMediaName, template.digest);

  async function verifyCarrier(plan) {
    const r = plan.route;
    check(r.binding.agentId === assistantId && r.agentVersion === templateRevision && r.noticeVersion === noticeVersion);
    const current = await read(t.readRoute, { routeId: r.routeId, visitKey: r.visitKey });
    check(current.status === 'verified_active' && current.visitKey === r.visitKey
      && current.connectionId === connectionId && current.receivingLine === r.receivingLine
      && current.testCaller === r.testCaller && current.webhookUrl === r.inboundWebhookUrl
      && current.modifiedAt === r.routeModifiedAt && current.noticeMediaName === noticeMediaName
      && current.noticeVersion === r.noticeVersion && current.assistantId === assistantId
      && current.assistantVersionId === assistantVersionId && current.immutableRelease === true
      && current.templateDigest === template.digest && current.model === template.model
      && current.autoAnswerAgent === false && current.fallback === false && current.recording === false
      && current.retention === false && current.crossCallMemory === false && current.preConsentMediaIsolated === true);
  }

  return { seal, release, verifyCarrier };
}

function assignmentControls({ config, plans, progress, verifyRoute, requireHost, recheckRoute, publish }) {
  const { now, keySecret, timeoutMs, telnyx: { tablet, effects } } = config;
  const { operator, projectId } = tablet;
  check(typeof tablet.readApproval === 'function'
    && typeof operator === 'string' && /^[a-f0-9]{64}$/.test(operator)
    && typeof projectId === 'string' && /^[1-9]\d{0,29}$/.test(projectId));
  async function verifyApproval(scope, plan, settlement) {
    check(scope.projectId === projectId && scope.operator === operator);
    const { visitKey } = plan.route;
    const expected = { projectId: scope.projectId, operator: scope.operator, revision: scope.revision, visitKey,
      owner: plan.owner, authorizationId: plan.route.authorizationId, journeyId: plan.route.journeyId,
      expiresAt: plan.route.expiresAt, status: settlement ? 'verified_settlement' : 'verified_active', ...settlement };
    const records = await bounded(() => tablet.readApproval(Object.freeze({ projectId: scope.projectId, operator: scope.operator,
      revision: scope.revision, visitKey, ...settlement })), timeoutMs);
    check(Array.isArray(records) && records.length === 1 && isDeepStrictEqual(records[0], expected));
  }

  // A Catalyst worker has no local /prepare route. Only the private host
  // supplies this selector, and the business comes from the pinned journal.
  // Publish the preparation time *after* independent link readback. A link
  // alone cannot admit a call or authorize filling a partial write on replay.
  async function bindHosted(input, visitKey) {
    exact(input, ['projectId', 'operator', 'revision']);
    const { revision } = input;
    const { writer, auditor, insertAssignment } = tablet;
    const { env } = config.telnyx.catalyst;
    check(progress && input.operator === operator && input.projectId === projectId
      && effects.projectId === projectId && writer && auditor && writer !== auditor
      && typeof revision === 'string' && /^[a-f0-9]{64}$/.test(revision)
      && typeof visitKey === 'string' && /^[a-f0-9]{64}$/.test(visitKey));
    const targets = [writer.config, auditor.config];
    function confirmTargets() {
      requireHost?.();
      check(env.X_ZOHO_CATALYST_ENVIRONMENT === 'Development' && env.ZC_SECURE?.toLowerCase() !== 'override'
        && [writer, auditor].every((app, i) => app.config === targets[i] && Object.isFrozen(app.config)
          && app.config.projectId === projectId && app.config.environment?.toLowerCase() === 'development'));
    }
    const target = Object.freeze({ projectId, operator, revision });
    const scope = await selectedStart(auditor, target, now, timeoutMs, confirmTargets);
    const plan = selectLinkedPlan(plans, keySecret, scope.visit, visitKey);
    const expected = linkFor(scope, plan, keySecret).CONTENT;
    const address = progress.address(visitKey, revision);
    function requireCurrent() {
      confirmTargets();
      const at = now();
      check(Number.isSafeInteger(at) && at >= plan.route.opensAt && at < plan.route.expiresAt
        && at < scope.visit.expiresAt);
    }
    const checkActive = async () => {
      confirmTargets();
      await verifyApproval(scope, plan);
      // A Stop can arrive during carrier approval. The visit journal
      // remains the last remote read before either private insert.
      if (recheckRoute) await recheckRoute();
      const fresh = await selectedStart(auditor, target, now, timeoutMs, requireCurrent);
      const at = now();
      check(fresh.revision === revision && isDeepStrictEqual(fresh.visit, scope.visit)
        && Number.isSafeInteger(at) && at >= plan.route.opensAt && at < plan.route.expiresAt);
      confirmTargets();
      return at;
    };
    await checkActive();
    await verifyRoute(plan);
    const existing = await findLink(auditor, scope, timeoutMs);
    const prior = await progress.load(address, 'prepared');
    check(await progress.load(address, 'assigned') === null);
    if (existing) {
      check(JSON.stringify(existing) === expected && Number.isSafeInteger(prior) && prior >= plan.route.opensAt);
      check(prior <= await checkActive());
      return existing;
    }
    check(prior === null);
    const link = await persistLink({ scope, plan, secret: keySecret, writer, auditor, timeoutMs, insertAssignment,
      beforeInsert: checkActive, requireCurrent });
    const prepared = await checkActive();
    if (publish) {
      await publish(address, prepared, async () => {
        check(JSON.stringify(await findLink(auditor, scope, timeoutMs)) === expected
          && await progress.load(address, 'assigned') === null);
        await verifyRoute(plan);
        check(await checkActive() >= prepared);
      }, requireCurrent);
    } else await progress.save(address, 'prepared', prepared);
    await checkActive();
    return link;
  }

  return { bindHosted, verifyApproval };
}

/**
 * Server composition only. The host nominates one exact visit through its
 * independent approval reader. Never infer a permit from name, recent use,
 * caller number, or an operator's editable setup fields.
 */
function tabletReader({ config, ledger, plans, restore, verifyRoute, verifyConversation, step, refreshReceipt, verifyRequestCallback,
  recoverResult, progress, mail }) {
  const { now, keySecret, timeoutMs, telnyx: { tablet, effects } } = config;
  const { operator, projectId } = tablet;
  check(typeof refreshReceipt === 'function');
  const { bindHosted, verifyApproval } = assignmentControls({ config, plans, progress, verifyRoute });

  // Only the private receipt host has an independently pinned selector.
  // Incoming calls and the authenticated operator keep their own admission
  // and journal checks. A failed selected read never falls back to those.
  const selection = config.mailReaderOnly === true && tablet.selector;
  function snapshotFor(revision) {
    if (!selection) return currentWithLink(tablet.auditor, operator, projectId, now, timeoutMs, revision);
    check(selection.operator === operator && selection.projectId === projectId
      && (revision === undefined || revision === selection.revision));
    return selectedVisit(tablet.auditor, selection, now, timeoutMs, tablet.signal, tablet.requireAccess);
  }
  async function recheckVisit(scope, link) {
    if (selection) {
      const fresh = await snapshotFor(scope.revision);
      check(isDeepStrictEqual(fresh.link, link) && isDeepStrictEqual(fresh.scope.visit, scope.visit));
      return fresh.scope;
    }
    return current(tablet.auditor, operator, now);
  }

  async function approved(scope, visitKey) {
    const saved = ledger.byVisit(visitKey);
    check(saved);
    const plan = restore(saved);
    ledger.active(plan);
    await verifyApproval(scope, plan);
    ledger.active(plan);
    return plan;
  }

  function linkedPlan(scope, visit, link) {
    check(effects.projectId === projectId && link?.visitKey === visit);
    const plan = selectLinkedPlan(plans, keySecret, scope.visit, visit);
    check(linkFor(scope, plan, keySecret).CONTENT === JSON.stringify(link));
    return plan;
  }

  // Recover only the catalog entry committed by the original private link.
  // A current tablet visit alone never authorizes an incoming call.
  async function recoverAssignment({ visit, revision }) {
    const snapshot = await snapshotFor(revision);
    return verifySnapshot(snapshot, visit, revision);
  }

  async function verifySnapshot({ scope, link }, visit, revision) {
    check(scope.revision === revision);
    const plan = linkedPlan(scope, visit, link);
    check(now() < plan.route.expiresAt);
    await verifyRoute(plan);
    await verifyApproval(scope, plan);
    const fresh = await recheckVisit(scope, link);
    check(fresh.visit && fresh.revision === revision && now() < plan.route.expiresAt);
    return plan;
  }

  // A replacement visit, a failed route lookup or a missing approval cannot
  // prove closure. Read the specific predecessor and its unique successor.
  // Historical authority is a separate decision confined to one admitted call.
  async function terminalAssignment({ visit, revision }, callKey) {
    const { auditor } = tablet;
    check(auditor.config?.projectId === projectId);
    const { original, next } = await visitTransition(auditor, operator, revision, now, timeoutMs);
    const scope = { operator, projectId, revision, visit: original.visit };
    const plan = linkedPlan(scope, visit, await findLink(auditor, scope, timeoutMs));
    const closedAt = Math.min(next?.at ?? Infinity, plan.route.expiresAt);
    if (now() < closedAt) return { plan: await recoverAssignment({ visit, revision }) };
    await verifyApproval(scope, plan, { callKey, closedAt });
    return { plan, closedAt };
  }

  async function incomingVisit(caller, line, at) {
    const snapshot = await currentWithLink(tablet.auditor, operator, projectId, now, timeoutMs);
    const { scope, link: { visitKey: visit } } = snapshot;
    const plan = await verifySnapshot(snapshot, visit, scope.revision);
    check(plan.route.testCaller === caller && plan.route.receivingLine === line);
    const address = progress.address(visit, scope.revision);
    const { prepared, assigned } = await progress.loadVisit(address);
    check(Number.isSafeInteger(prepared) && prepared <= at);
    return { plan, visit, prepared, assigned };
  }

  async function recoverIncoming(caller, line, at) {
    const { assigned, ...original } = await incomingVisit(caller, line, at);
    check(assigned === null);
    return original;
  }

  // The answer receipt may appear during this lookup. A matching link
  // can support redelivery, never a new admission or an answer command.
  async function pendingAnswerVisit(caller, line, at, key) {
    const { visit, assigned } = await incomingVisit(caller, line, at);
    check(assigned === null || assigned === key);
    return visit;
  }

  // The current setup is a revocation check only. It can never choose the
  // business for a call. Require its sealed link to the exact original plan.
  async function requireAssignment(plan, afterApproval) {
    const { scope, link } = await snapshotFor();
    check(linkFor(scope, plan, keySecret).CONTENT === JSON.stringify(link));
    await approved(scope, link.visitKey);
    // Check the callback after the grant, then the journal again in case
    // the operator stopped or replaced the visit while that read was pending.
    if (afterApproval) await afterApproval();
    const fresh = await recheckVisit(scope, link);
    check(fresh.visit && fresh.revision === scope.revision);
    // An active setup can outlast its telephone assignment.
    ledger.active(plan);
    return scope.revision;
  }

  async function bind(input, visitKey) {
    if (config.telnyx.catalyst) return bindHosted(input, visitKey);
    const scope = structuredClone(input);
    const confirmVisit = async () => {
      check(tablet.auditor.config?.projectId === scope.projectId
        && tablet.auditor.config.environment?.toLowerCase() === 'development');
      const head = await current(tablet.auditor, scope.operator, now);
      check(head.revision === scope.revision && isDeepStrictEqual(head.visit, scope.visit));
    };
    const plan = await approved(scope, visitKey);
    check(!ledger.current(plan));
    await verifyRoute(plan);
    await confirmVisit();
    ledger.active(plan);
    // Save only the original preparation time before publishing the link.
    // A partial write without the independent link grants no authority.
    if (progress) await progress.save(progress.address(visitKey, scope.revision), 'prepared', ledger.visit(plan).prepared);
    const link = await persistLink({ scope, plan, secret: keySecret, writer: tablet.writer,
      auditor: tablet.auditor, timeoutMs, insertAssignment: tablet.insertAssignment,
      requireCurrent() { ledger.active(plan); } });
    await approved(scope, visitKey);
    await confirmVisit();
    return link;
  }

  async function readResult(scope, link, signal, checkInbox = false) {
    check(typeof checkInbox === 'boolean' && !(config.mailAliasOnly && checkInbox));
    signal?.throwIfAborted();
    // The assignment seals a shorter lifetime than the operator setup.
    // Waiting views can issue a refresh link, so they need the same bound.
    const displayScope = plan => {
      signal?.throwIfAborted();
      const linkedUntil = plan.route.expiresAt;
      check(now() < linkedUntil && linkedUntil <= scope.visit.expiresAt);
      return { revision: scope.revision, linkedUntil };
    };
    const waiting = (plan, pendingHangupAt) => Object.freeze({ ...displayScope(plan), request: null,
      ...(pendingHangupAt === undefined ? {} : { pendingHangupAt }) });
    let recovered;
    if (recoverResult) {
      const original = await recoverAssignment({ visit: link.visitKey, revision: scope.revision });
      signal?.throwIfAborted();
      check(linkFor(scope, original, keySecret).CONTENT === JSON.stringify(link));
      recovered = await recoverResult(scope, link, original, signal);
      if (!recovered.ready) return waiting(original, recovered.pendingHangupAt);
    }
    signal?.throwIfAborted();
    const plan = await approved(scope, link.visitKey);
    check(linkFor(scope, plan, keySecret).CONTENT === JSON.stringify(link));
    const confirmLink = async () => {
      const actual = await findLink(tablet.auditor, scope, timeoutMs);
      check(isDeepStrictEqual(actual, link));
    };
    const confirmVisit = async () => {
      // Require the stored request's exact final callback after the grant.
      // A previous delivery remains historical evidence if the grant drifts.
      signal?.throwIfAborted();
      await confirmLink();
      await approved(scope, link.visitKey);
      await verifyRequestCallback(row, signal);
      const head = await recheckVisit(scope, link);
      signal?.throwIfAborted();
      check(head.revision === scope.revision && isDeepStrictEqual(head.visit, scope.visit));
      ledger.active(plan);
    };
    await confirmLink();
    signal?.throwIfAborted();
    const row = ledger.current(plan);
    if (!row || (!row.conflict && !row.report)) return waiting(plan, recovered?.hangupAt);
    const key = row.callKey;
    const created = step(key, 'call.conversation.created');
    const ended = step(key, 'call.conversation.ended');
    const hangup = step(key, 'call.hangup');
    const usage = step(key, 'usage');
    check(row.conflict === 0 && !step(key, 'blocked') && row.events === 2 && hangup?.normal
      && created && ended && created.conversation === ended.conversation
      && step(key, 'started')?.conversation === created.conversation
      && step(key, 'request_claimed') === row.payloadDigest);
    await verifyRoute(plan);
    await effects.verify('request', row.operationKey, row.payloadDigest, row.report);
    const accepted = step(key, 'mail_accepted');
    // The request can be verified before the sender records its first Mail
    // checkpoint. Absence proves neither a send nor a right to retry it.
    const noCheckpoint = mail && row.status === null && JSON.parse(row.report).action === 'internal_review';
    let status = noCheckpoint ? { status: 'held' } : await delivery(plan, row, config, accepted, signal, checkInbox);
    if (noCheckpoint && config.mailReaderOnly && config.mailAliasOnly && !config.onAlias) {
      status.aliasCheckpointMissing = true;
    }
    // The protected index rechecks admission, the paired reservation and
    // revocable consent. Never accept the unindexed conversation fallback.
    signal?.throwIfAborted();
    const observation = await verifyConversation(key, created.conversation, true);
    check(usage && observation.aiDurationMs === usage.aiDurationMs);
    let observed = row;
    let checksClosed = false;
    // Ordinary views verify the stored request and any durable receipt.
    // Only a separate authenticated action may reserve a live inbox scan.
    if (checkInbox && row.status && !row.inboxRef && row.status !== 'failed') {
      await confirmVisit();
      checksClosed = await refreshReceipt(plan, row, async () => {
        await verifyRoute(plan);
        signal?.throwIfAborted();
        const fresh = await verifyConversation(key, created.conversation, true);
        check(fresh.aiDurationMs === usage.aiDurationMs);
        await confirmVisit();
        if (progress) await progress.requireClear(key);
        check(!step(key, 'blocked') && isDeepStrictEqual(ledger.current(plan), row));
      }, signal);
      signal?.throwIfAborted();
      observed = ledger.current(plan);
      check(isDeepStrictEqual({ ...row, inboxRef: observed.inboxRef, receivedAt: observed.receivedAt }, { ...observed }));
      if (observed.inboxRef) status = await delivery(plan, observed, config, accepted, signal, checkInbox);
      if (mail && observed.inboxRef) await mail.saveInbox(plan, observed, signal);
      signal?.throwIfAborted();
      const latest = await verifyConversation(key, created.conversation, true);
      check(latest.aiDurationMs === usage.aiDurationMs);
    }
    await confirmVisit();
    if (progress) await progress.requireClear(key);
    signal?.throwIfAborted();
    check(!step(key, 'blocked') && isDeepStrictEqual(ledger.current(plan), observed));
    const request = JSON.parse(row.report);
    check(request.callbackConfirmed === true && request.confirmedAt >= created.at
      && request.confirmedAt <= Math.min(ended.at, hangup.at) && request.confirmedAt <= now());
    check(Number.isSafeInteger(hangup.at) && hangup.at <= now()
      && (status.receivedAt === undefined || status.receivedAt >= hangup.at));
    if (config.onAlias && status.aliasOnly) {
      check(config.mailReaderOnly && !checkInbox);
      await config.onAlias(row, hangup.at, displayScope(plan).linkedUntil, async () => {
        await progress.requireClear(key);
        await confirmVisit();
      });
    }
    if (!config.mailAliasOnly && !observed.inboxRef && ['pending', 'uncertain', 'accepted'].includes(status.status)
      && (checksClosed || receiptWindowClosed(observed.claimed, now()))) status.receiptCheckClosed = true;
    return Object.freeze({ ...displayScope(plan), request: Object.freeze(request), hangupAt: hangup.at,
      delivery: Object.freeze(status) });
  }

  // The host injects this separately from the GET reader, after the signed
  // Operations form has selected the same visit and verified receipt.
  const readOffice = tablet.readOffice;
  async function reconcileOffice(scope, link, expectedReceivedAt, signal) {
    check(Number.isSafeInteger(expectedReceivedAt) && expectedReceivedAt > 0);
    const result = await readResult(scope, link, signal);
    check(result.delivery?.receivedAt === expectedReceivedAt && !result.delivery.acknowledgedAt);
    const plan = await approved(scope, link.visitKey);
    const row = ledger.current(plan);
    check(row?.receivedAt === expectedReceivedAt && !row.officeRef);
    const confirm = async () => {
      signal?.throwIfAborted();
      const key = row.callKey;
      const evidence = await verifyConversation(key, step(key, 'call.conversation.created').conversation, true);
      check(evidence.aiDurationMs === step(key, 'usage').aiDurationMs);
      await progress.requireClear(key);
      check(await requireAssignment(plan) === scope.revision && !step(key, 'blocked'));
    };
    const found = await mail.reconcileOffice(plan, row, readOffice, confirm, signal);
    signal?.throwIfAborted();
    check(await requireAssignment(plan) === scope.revision);
    return found;
  }

  return Object.freeze({ bind, readResult, requireAssignment, recoverAssignment,
    ...(progress ? { recoverIncoming, pendingAnswerVisit, terminalAssignment } : {}),
    ...(mail && !config.mailReaderOnly && typeof readOffice === 'function' ? { reconcileOffice } : {}) });
}

module.exports = { tabletReader, assignmentRelease, assignmentControls };
