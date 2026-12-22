'use strict';

const { createHmac, randomBytes, randomUUID } = require('node:crypto');
const { bounded } = require('../launch-catch-handoff');
const { unwrapRows } = require('../functions/revenue_desk_call_gateway/lib/catalyst-store');
const { renderTablet, renderVisitRecovery, tabletHeaders, validAliasProjection } = require('./development-tablet');
const { findLink: practiceLink, directVisits, linkAndSuccessor } = require('./tablet-binding');
const { boundedInsert, insertOperatorOnce, insertDirectVisitOnce } = require('./catalyst-insert');
const { companyPattern, hoursPattern } = require('./evidence');
const { validateScenario, demoCompany, demoHours, demoArea } = require('./visit-scenarios');

const practiceMount = Object.freeze({ base: '/server/demo_operator', cookieName: '__Host-sylvara-visit' });
const directMount = Object.freeze({ base: '/server/demo_direct_operator', cookieName: '__Host-sylvara-direct-visit' });
const { EVENTS, DIRECT_EVENTS, TTL, HEX, ID, hash, Refusal, requireState, configuration, visitRecord, visitTransition } =
  require('./visit-journal');
const io = (operation, remaining = 4500) => bounded(operation, Math.min(4500, remaining));

// A timed-out promise can still resume. Cancel this lookup before the
// handler returns a held response so it cannot start another effect.
async function linkedIo(operation, remaining) {
  const controller = new AbortController();
  try { return await io(() => operation(controller.signal), remaining); }
  finally { controller.abort(); }
}

async function form(req, action) {
  requireState(/^application\/x-www-form-urlencoded(?:;\s*charset=utf-8)?$/i.test(req.headers['content-type'])
    && !req.headers['content-encoding'], 400);
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += Buffer.byteLength(chunk);
    requireState(size <= (action === 'lead-review' ? 32768 : 4096), 413);
    chunks.push(Buffer.from(chunk));
  }
  const params = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
  const names = action === 'start' ? ['proof', 'companyName', 'hours', 'preset', 'services', 'serviceArea']
    : action === 'lead-review' ? ['proof', 'companyName', 'primaryServiceArea', 'hours', 'services'] : ['proof'];
  requireState(params.size === names.length && names.every(key => params.has(key)), 400);
  const values = Object.fromEntries(params);
  requireState(Object.values(values).every(value => !/[\x00-\x1f\x7f\ufffd]/.test(value)), 400);
  return values;
}

// Only an explicit operator action may append a successor. The predecessor is
// unique at the database, so concurrent starts and stale stops cannot both win.
function event(previous, operator, visit, at, setupMs, source) {
  // Keep the diagnostic outside the immutable business configuration. Old
  // records without timings stay readable and can still be stopped.
  const content = JSON.stringify({ operator, at, id: randomUUID(), visit, setupMs, source });
  return { OPERATION_KEY: previous, REVISION_KEY: hash(JSON.stringify(['visit', previous, content])),
    EVENT_KIND: 'visit', CONTENT: content };
}

function decodeVisit(row, operator, now) {
  const { visit, setupMs, source } = visitRecord(row, operator, now);
  // Only the authenticated journal can confirm closure. A redirect, a
  // browser parameter or a timed-out Stop response is not a receipt.
  const active = visit?.expiresAt > now();
  return { revision: row.REVISION_KEY, previousRevision: row.OPERATION_KEY, visit: active ? visit : null,
    setupMs: active ? setupMs : undefined,
    ...(active && source && { source }),
    closed: active ? undefined : visit === null ? 'stopped' : 'expired' };
}

async function current(app, operator, now, direct = false) {
  return (await readJournal(app, operator, now, undefined, direct)).state;
}

// A telephone worker needs both facts at the beginning of its check. It
// still reads the journal independently after approval and before acting.
async function currentWithLink(app, operator, projectId, now, timeoutMs, revision) {
  const { state, link } = await readJournal(app, operator, now, { projectId, timeoutMs, revision });
  requireState(link && state.visit?.expiresAt > now());
  return { scope: { operator, projectId, ...state }, link };
}

async function readJournal(app, operator, now, phone, direct = false) {
  const table = direct ? DIRECT_EVENTS : EVENTS;
  requireState(!direct || !phone);
  async function one(sql) {
    const rows = unwrapRows(await io(() => app.zcql().executeZCQLQuery(sql)), table);
    requireState(rows.length <= 1);
    return rows[0];
  }
  // Real Catalyst ROWIDs can decrease between inserts. Creation time gives
  // a starting point only. The unique predecessor decides the actual order,
  // including ties and an insert racing the first query.
  const row = await one("SELECT * FROM " + table + " WHERE EVENT_KIND = 'visit' ORDER BY CREATEDTIME DESC LIMIT 1");
  let state = row ? decodeVisit(row, operator, now) : { revision: hash('visit-v1:' + operator), visit: null };
  for (let step = 0; step < 4; step++) {
    requireState(HEX.test(state.revision));
    // A tied head may precede the expected visit. Walk past it without
    // looking up another visit's link. Never carry a link across revisions.
    const includeLink = phone && state.visit && (phone.revision === undefined || phone.revision === state.revision);
    const { successor, link } = includeLink
      ? await linkAndSuccessor(app, { operator, projectId: phone.projectId, revision: state.revision },
        Math.min(4500, phone.timeoutMs))
      : { successor: await one("SELECT * FROM " + table + " WHERE OPERATION_KEY = '" + state.revision + "' LIMIT 2") };
    if (!successor) {
      if (state.closed === 'stopped') {
        // A lone Stop row cannot certify which visit was closed.
        const { next } = await visitTransition(app, operator, state.previousRevision, now, 4500, table);
        requireState(next?.revision === state.revision && next.visit === null);
      }
      return { state, link };
    }
    requireState(successor.OPERATION_KEY === state.revision);
    state = decodeVisit(successor, operator, now);
  }
  // Never display an older business when the latest revision cannot be proven.
  throw new Refusal('503');
}

function cookie(req, name) {
  const matches = (req.headers.cookie || '').split(/;\s*/).filter(x => x.startsWith(name + '='));
  const value = matches[0]?.slice(name.length + 1);
  return matches.length === 1 && HEX.test(value) ? value : null;
}

function challenge(key, subject, state, issuedAt) {
  const action = state.visit ? ['stop'] : ['start', issuedAt];
  const digest = createHmac('sha256', key).update(JSON.stringify([subject, state.revision, ...action])).digest('hex');
  // This measures a server interval, not a device render time or a grant.
  // Bind the form issue time to this browser and the same predecessor.
  return state.visit ? digest : issuedAt.toString(16).padStart(14, '0') + digest;
}

// Authenticate the entire form against the current assignment before
// reading the stored receipt for this office action. The two 128-bit
// tags keep the existing form shape and hide the receipt time and link.
function officeRef(key, subject, scope, link, receipt) {
  const tag = createHmac('sha256', key).update(JSON.stringify(['office-lookup-v1', subject, scope.projectId,
    scope.operator, scope.revision, link.visitKey, link.seal, receipt])).digest('hex').slice(0, 32);
  return receipt + tag;
}

// Recompute the receipt commitment from independent readback before asking
// the office source. The form alone can never confirm acknowledgment.
function officeChallenge(key, subject, { scope, link, request, delivery }, now) {
  if (!request || !['accepted', 'pending', 'uncertain'].includes(delivery.status)
    || !Number.isSafeInteger(delivery.receivedAt) || delivery.receivedAt < request.confirmedAt
    || delivery.receivedAt > now() || delivery.acknowledgedAt !== undefined) return null;
  const receipt = createHmac('sha256', key).update(JSON.stringify(['office-receipt-v1', subject, scope.projectId,
    scope.operator, scope.revision, link.visitKey, link.seal, delivery.receivedAt])).digest('hex').slice(0, 32);
  return officeRef(key, subject, scope, link, receipt);
}

// Each action binds the browser, operator and sealed assignment separately.
// A waiting link cannot become a service or inbox lookup when the call ends.
function requestRef(key, subject, scope, link, purpose = 'request-check-v1') {
  return createHmac('sha256', key).update(JSON.stringify([purpose, subject, scope.projectId,
    scope.operator, scope.revision, link.visitKey, link.seal])).digest('hex');
}

function reviewRef(key, subject, scope, link, receipt) {
  return receipt + createHmac('sha256', key).update(JSON.stringify(['manual-review-v1', subject, scope.projectId,
    scope.operator, scope.revision, link.visitKey, link.seal, receipt])).digest('hex').slice(0, 32);
}

function reviewChallenge(key, subject, { request, scope, link, delivery, hangupAt }) {
  if (!request || delivery?.status !== 'failed' || delivery.manualReviewAt !== undefined) return null;
  const receipt = createHmac('sha256', key).update(JSON.stringify(['failed-handoff-v1', request, hangupAt]))
    .digest('hex').slice(0, 32);
  return reviewRef(key, subject, scope, link, receipt);
}

async function linkedRequest(app, binding, state, readResult, findLink, now, check, prepareOffer, beforeRead) {
  const scope = Object.freeze({ projectId: binding.job.projectId, operator: binding.operatorDigest, revision: state.revision,
    visit: Object.freeze({ ...state.visit, services: Object.freeze([...state.visit.services]),
      serviceArea: Object.freeze([...state.visit.serviceArea]) }) });
  let link = await findLink(app, scope, 3500);
  if (!link && !check && prepareOffer) {
    await prepareOffer();
    // A telephone assignment can arrive during CRM readback.
    if (readResult) link = await findLink(app, scope, 3500);
    prepareOffer = undefined;
  }
  if (!link && !check) return { assignment: 'unassigned' };
  requireState(link && state.visit.expiresAt > now(), 409);
  const checkInbox = check?.inbox === true;
  if (check) {
    const { key, subject, ref } = check;
    const expected = check.review ? reviewRef(key, subject, scope, link, ref.slice(0, 32))
      : check.office ? officeRef(key, subject, scope, link, ref.slice(0, 32))
      : check.service ? requestRef(key, subject, scope, link, 'service-post-v1')
      : requestRef(key, subject, scope, link, checkInbox ? 'receipt-post-v1' : undefined);
    requireState(ref === expected, 409);
  }
  // Installing the tablet does not enable the telephone host.
  requireState(typeof readResult === 'function');
  // Validate the browser's refresh reference first. Finish optional CRM
  // work before observing the call so it cannot outlive receipt approval.
  await prepareOffer?.();
  requireState(state.visit.expiresAt > now(), 409);
  const result = await linkedIo(async signal => {
    beforeRead?.();
    const observed = await readResult(scope, link, signal, checkInbox);
    signal.throwIfAborted();
    // A waiting result also issues a visit-specific action. Verify the
    // assignment inside the same deadline, then recheck the active visit
    // in the handler before rendering or consulting the office.
    const fresh = await findLink(app, scope, 3500);
    signal.throwIfAborted();
    requireState(fresh?.visitKey === link.visitKey && fresh.seal === link.seal, 409);
    return observed;
  });
  requireState(result?.revision === scope.revision && Number.isSafeInteger(result.linkedUntil)
    && result.linkedUntil > now() && result.linkedUntil <= state.visit.expiresAt, 409);
  const { linkedUntil, pendingHangupAt, callDisposition, pendingEnd } = result;
  if (Object.hasOwn(result, 'callStarted')) {
    // A parent arrival is only a waiting state. Never combine it with a
    // disposition, end marker, completed request or delivery projection.
    requireState(readResult.refreshOnly === true && !checkInbox && result.callStarted === true
      && result.request === null && Reflect.ownKeys(result).length === 4
      && ['revision', 'linkedUntil', 'request'].every(name => Object.hasOwn(result, name)), 409);
    return { assignment: 'waiting', scope, link, linkedUntil, callStarted: true };
  }
  if (pendingEnd !== undefined) {
    requireState(readResult.refreshOnly === true && !checkInbox && result.request === null
      && callDisposition === undefined && (pendingEnd === 'outcome_review'
        || (pendingEnd === 'end_reported' && pendingHangupAt === undefined)), 409);
  }
  if (callDisposition !== undefined) {
    requireState(readResult.refreshOnly === true && !checkInbox && result.request === null
      && result.delivery === undefined && result.hangupAt === undefined && pendingHangupAt === undefined
      && ['declined', 'invalid'].includes(callDisposition), 409);
    return { assignment: callDisposition === 'declined' ? 'declined' : 'no_consent', linkedUntil };
  }
  if (result.request === null) {
    requireState(result.delivery === undefined && result.hangupAt === undefined, 409);
    if (pendingHangupAt !== undefined) {
      requireState(!checkInbox && Number.isSafeInteger(pendingHangupAt)
        && pendingHangupAt >= state.visit.expiresAt - TTL && pendingHangupAt <= now(), 409);
    }
    return { assignment: pendingEnd ?? 'waiting', scope, link, linkedUntil, pendingHangupAt };
  }
  requireState(pendingHangupAt === undefined && result.request?.callbackConfirmed === true
    && result.delivery && Number.isSafeInteger(result.request.confirmedAt)
    && result.request.confirmedAt <= now() && result.request.confirmedAt >= state.visit.expiresAt - TTL);
  requireState(validAliasProjection(result.delivery, result.request, result.hangupAt, now())
    && !(result.delivery.aliasOnly && (checkInbox || check?.office)), 409);
  if (result.hangupAt !== undefined) {
    requireState(Number.isSafeInteger(result.hangupAt) && result.hangupAt >= result.request.confirmedAt
      && result.hangupAt <= now() && (result.delivery.receivedAt === undefined
        || (Number.isSafeInteger(result.delivery.receivedAt) && result.delivery.receivedAt >= result.hangupAt)));
  }
  return { assignment: 'linked', scope, link, linkedUntil,
    request: result.request, delivery: result.delivery, hangupAt: result.hangupAt };
}

// A display link selects one revision in this browser. It grants no access
// and cannot be used as a start/stop proof or as a link to the next visit.
function displayRef(key, subject, revision) {
  return createHmac('sha256', key).update(JSON.stringify(['display-v1', subject, revision])).digest('hex');
}

function assignmentRef(key, subject, selector) {
  return createHmac('sha256', key).update(JSON.stringify(['assign-call-v1', subject, selector.projectId,
    selector.operator, selector.revision])).digest('hex');
}

// A browser can follow a 303 long after another tab has changed the visit.
// Compare with the authenticated head only. Never look up history by URL.
function returnPath(page, key, subject, revision) {
  const ref = createHmac('sha256', key).update(JSON.stringify(['return-v1', page, subject, revision])).digest('hex');
  return '/' + page + '/' + ref;
}

async function save(app, binding, state, row, readCurrent, insertVisit, checkActor) {
  const { projectId } = binding.job;
  // Each attempt has a unique event ID, even when two tabs submit identical
  // details. Pin its revision before handing the row to the SDK.
  const expected = row.REVISION_KEY;
  const target = Object.freeze({ app, projectId });
  const outcome = await boundedInsert({ bounded, insert: insertVisit, target, row, timeoutMs: 4500,
    requireCurrent: checkActor ?? (() => checkProject(app, binding)) });
  checkActor?.();
  const head = await readCurrent();
  requireState((outcome === 'success' || outcome === 'unknown')
    && head.revision === expected && head.previousRevision === state.revision);
}

function checkProject(app, binding) {
  requireState(app.config.projectId === binding.job.projectId
    && app.config.environment?.toLowerCase() === 'development');
}

// This separately operated self-test has no authority over the request's
// notification status. Only the verified diagnostic pair can show its notice.
async function transportNotice(app, operationKey, operator, now) {
  const key = hash('development-owner-transport-v1:' + operationKey + ':' + operator);
  const sql = "SELECT * FROM DemoOperatorEventsV1 WHERE EVENT_KIND = 'mail_self_check' LIMIT 3";
  const rows = unwrapRows(await io(() => app.zcql().executeZCQLQuery(sql)), EVENTS);
  if (!rows.length) return undefined;
  const claim = rows.find(r => r.OPERATION_KEY === key);
  const receipt = rows.find(r => r.OPERATION_KEY === claim?.REVISION_KEY);
  requireState(rows.length === 2 && HEX.test(claim?.REVISION_KEY) && receipt);
  const reservation = JSON.parse(claim.CONTENT);
  const check = JSON.parse(receipt.CONTENT);
  requireState(reservation.action === 'reserved' && reservation.test === 'synthetic_transport_only'
    && reservation.correlation === claim.REVISION_KEY.slice(0, 20)
    && check.correlation === reservation.correlation && check.test === reservation.test
    && check.action === 'one_inbox_copy_verified' && check.accepted === true
    && check.distinctMailbox === false && check.humanAcknowledgment === false
    && Number.isSafeInteger(check.receivedAt) && check.receivedAt > 0 && check.receivedAt <= now()
    && receipt.REVISION_KEY === hash('receipt:' + claim.REVISION_KEY + ':' + check.receivedAt));
  return 'Separate mail check · One test email reached the sender’s own inbox. It was independent of this request.';
}

async function handle(req, res, { initialize, binding, env, now = Date.now, readResult, reconcileOffice,
  insertVisit: injectedInsert, leadVisit, resolveLead, correction = false }) {
  for (const [key, value] of Object.entries(tabletHeaders)) res.setHeader(key, value);
  const hasLead = leadVisit || typeof resolveLead === 'function';
  let path = '';
  try {
    // Catalyst may strip the function prefix. Only the private binding
    // selects the mount and cookie, even when the incoming path is bare.
    const refreshOnly = readResult?.refreshOnly === true;
    const mounted = Object.hasOwn(binding, 'target');
    const direct = readResult?.directJournal === true;
    requireState(!mounted || (direct && refreshOnly && binding.target === 'demo_direct_operator'), 404);
    // Select all reads and writes together. The original practice bookmark
    // can be open in a different tab without adopting a direct visit.
    const findLink = direct ? directVisits.findLink : practiceLink;
    const insertVisit = injectedInsert ?? (direct ? insertDirectVisitOnce : insertOperatorOnce);
    const { base, cookieName } = mounted ? directMount : practiceMount;
    path = req.url === base || req.url.startsWith(base + '/') ? req.url.slice(base.length) || '/' : req.url;
    requireState(!path.startsWith('/server/'), 404);
    requireState(!(leadVisit && resolveLead));
    const startedAt = now();
    requireState(env.ZC_SECURE?.toLowerCase() !== 'override' && ID.test(binding.job.projectId)
      && /^https:\/\/[a-z0-9-]+\.development\.catalystserverless\.com$/.test(binding.origin)
      && HEX.test(binding.operatorDigest)
      // The SDK defaults a missing environment to Development.
      && env.X_ZOHO_CATALYST_ENVIRONMENT === 'Development');
    const display = /^\/display\/([a-f0-9]{64})$/.exec(path);
    const refresh = /^\/check-request\/([a-f0-9]{64})$/.exec(path);
    const resume = /^\/lead-prepare\/([a-f0-9]{64})$/.exec(path);
    const returning = /^\/(request|prepare|manage|operations|proof|lead-review|lead-saved|phone-hold|phone-pending)\/[a-f0-9]{64}$/.exec(path);
    const manage = returning?.[1] === 'manage';
    const containment = returning?.[1]?.startsWith('phone-');
    const corrected = returning?.[1] === 'lead-saved';
    const checking = req.method === 'POST' && path === '/check-service';
    const page = checking ? 'request' : manage || containment || corrected ? 'prepare' : returning ? returning[1] : resume ? 'lead-prepare' : refresh ? 'request'
      : display ? 'display' : path === '/' ? 'prepare' : path.slice(1);
    const post = req.method === 'POST';
    const openSaved = returning?.[1] === 'lead-review';
    if (openSaved) requireState(typeof resolveLead === 'function' && !post, 404);
    if (refreshOnly) requireState(page !== 'proof', 404);
    const ownsVisit = refreshOnly && typeof readResult.assign === 'function' && typeof readResult.stop === 'function';
    const canInspect = direct && ownsVisit && typeof readResult.inspect === 'function';
    if (containment) requireState(!post && refreshOnly, 404);
    if (corrected) requireState(!post && correction && refreshOnly, 404);
    const canReview = refreshOnly && typeof readResult.takeForReview === 'function';
    const canCheckOffice = !refreshOnly && typeof reconcileOffice === 'function' && typeof readResult === 'function';
    requireState(path.startsWith('/') && (post ? ['start', 'stop'].includes(page) || (page === 'check-office' && canCheckOffice)
      || (page === 'take-review' && canReview)
      || (page === 'assign-call' && ownsVisit)
      || (checking && canInspect)
      || (page === 'check-inbox' && !refreshOnly && typeof readResult === 'function')
      || ((leadVisit || (correction && refreshOnly && resolveLead)) && page === 'lead-review')
      || (hasLead && page === 'lead-continue')
      : req.method === 'GET' && (['prepare', 'request', 'display', 'operations', 'proof', 'sample'].includes(page)
        || (hasLead && (page === 'lead-review' || resume)))), 404);
    if (post) requireState(req.headers.origin === binding.origin, 403);

    // Never substitute the administrator for a missing Catalyst application user.
    let user;
    try {
      const session = initialize(req, { scope: 'user' });
      checkProject(session, binding);
      user = await io(() => session.userManagement().getCurrentUser());
      checkProject(session, binding);
    } catch { throw new Refusal('403'); }
    const authenticated = () => user?.status === 'ACTIVE' && user.is_confirmed === true
      && user.role_details?.role_name === 'App User' && typeof user.email_id === 'string'
      && hash(user.email_id.toLowerCase()) === binding.operatorDigest && ID.test(user.user_id)
      && (!refreshOnly || readResult.matchesOperator?.(user.user_id) === true);
    requireState(authenticated(), 403);
    // A sample needs the invited operator, never a journal, CRM selection,
    // office permission, visit cookie or administrative Catalyst client.
    if (page === 'sample') {
      requireState(env.X_ZOHO_CATALYST_ENVIRONMENT === 'Development'
        && env.ZC_SECURE?.toLowerCase() !== 'override', 403);
      const html = renderTablet({ page, basePath: base, now: now(), refreshOnly });
      res.statusCode = 200;
      return res.end(html);
    }
    const subject = user.user_id;
    const app = initialize(req, { scope: 'admin' });
    checkProject(app, binding);
    // The SDK consults its project configuration again after fetching credentials.
    Object.freeze(app.config);
    // A standalone proof needs no visit. From Operations, its return
    // links must stay with the same visit as the rest of that tab.
    const readCurrent = () => current(app, binding.operatorDigest, now, direct);
    const state = page === 'proof' && !returning ? null : await readCurrent();
    const key = cookie(req, cookieName);
    if (refreshOnly) checkActor();
    if (returning) {
      // A phone deadline can precede visit expiry. Allow the same Start
      // revision to reach Prepare without reading a result or selecting a successor.
      requireState(key && path === returnPath(returning[1], key, user.user_id, state.revision)
        && (manage ? state.visit || state.closed === 'expired'
          : openSaved || corrected ? !state.visit : page === 'prepare' ? state.closed === 'stopped' : state.visit), 409);
    }
    // Only the private host can supply a Lead binding after authenticated
    // exchange. A CRM identifier or a company name in a form is never a selector.
    let checkLead;
    const selector = refreshOnly && state?.visit && Object.freeze({
      projectId: binding.job.projectId, operator: binding.operatorDigest, revision: state.revision,
    });
    function checkActor() {
      checkProject(app, binding);
      requireState(authenticated() && user.user_id === subject && cookie(req, cookieName) === key
        && env.X_ZOHO_CATALYST_ENVIRONMENT === 'Development' && env.ZC_SECURE?.toLowerCase() !== 'override', 403);
    }
    async function sameVisit() {
      const latest = await readCurrent();
      if (resolveLead) checkActor();
      return latest.revision === state.revision && Boolean(latest.visit) === Boolean(state.visit);
    }
    const actor = hasLead && key && state && Object.freeze({ projectId: binding.job.projectId,
      operator: binding.operatorDigest, browser: hash(JSON.stringify([user.user_id, key])), revision: state.revision,
      async stillCurrent() {
        const unchanged = await sameVisit();
        checkLead?.();
        return unchanged;
      } });
    async function selectLead(deadline) {
      if (!resolveLead) return;
      checkActor();
      const { projectId, operator, browser, revision } = actor;
      const scope = Object.freeze({ projectId, operator, browser, revision, action: page });
      try {
        const selected = await linkedIo(signal => resolveLead(scope, deadline ? AbortSignal.any([signal, deadline]) : signal,
          state.visit ? state.previousRevision : revision), 3500);
        deadline?.throwIfAborted();
        checkLead = () => {
          try { selected.assertCurrent(); } catch { throw new Refusal('409'); }
        };
        requireState(selected.visit && await actor.stillCurrent(), 409);
        deadline?.throwIfAborted();
        leadVisit = selected.visit;
      } catch { throw new Refusal('409'); }
    }
    async function requireIdleSelection() {
      if (!resolveLead) return;
      try {
        await leadVisit.assertIdle(actor);
        checkActor();
        checkLead();
      } catch { throw new Refusal('409'); }
    }
    if (page === 'lead-review' || resume) {
      requireState(actor && !state.visit, 409);
      await selectLead();
      let saved;
      if (post) {
        const { proof, ...edits } = await bounded(() => form(req, page), 3500);
        requireState(HEX.test(proof), 400);
        requireState(typeof leadVisit.confirm === 'function', 409);
        saved = await leadVisit.confirm(actor, proof, edits);
      } else saved = await (resume ? leadVisit.resume(actor) : leadVisit.review(actor));
      requireState(await actor.stillCurrent(), 409);
      await requireIdleSelection();
      if (post && correction && saved.status === 'SavedAwaitingApproval') {
        // The old version is spent. A GET can reopen the same selection
        // only after independent approval of the corrected version.
        res.statusCode = 303;
        res.setHeader('Location', base + returnPath('lead-saved', key, subject, state.revision));
        return res.end();
      }
      // The URL is a comparison value only. A second tab can replace the
      // active CRM launch. Never display its details through an older link.
      let result = { page, ...saved };
      if (post || resume || saved.leadDefaults) {
        requireState(saved.leadDefaults && HEX.test(saved.proof), 409);
        const leadRef = hash('lead-prepare:' + saved.proof);
        if (!resume) {
          res.statusCode = 303;
          res.setHeader('Location', base + '/lead-prepare/' + leadRef);
          return res.end();
        }
        requireState(resume[1] === leadRef, 409);
        result = { page: 'prepare', leadDefaults: saved.leadDefaults, leadUntil: saved.leadUntil,
          leadRef, proof: challenge(key, user.user_id, state, now()) + saved.proof };
      }
      const html = renderTablet({ ...result, basePath: base, now: now(), visitRevision: state.revision, refreshOnly });
      res.statusCode = 200;
      return res.end(html);
    }
    if (post && !checking) {
      const values = await bounded(() => form(req, page), 3500);
      if (page === 'assign-call') {
        requireState(selector && key && values.proof === assignmentRef(key, subject, selector)
          && !await findLink(app, selector, 3500) && await sameVisit(), 409);
        checkActor();
        const bound = await linkedIo(signal => readResult.assign(selector, signal), state.visit.expiresAt - now());
        requireState(['prepared', 'verified'].includes(bound) && await findLink(app, selector, 3500)
          && await sameVisit() && state.visit.expiresAt > now(), 409);
        checkActor();
        res.statusCode = 303;
        res.setHeader('Location', base + returnPath('request', key, subject, state.revision));
        return res.end();
      }
      if (page === 'lead-continue') {
        requireState(actor && state.visit && HEX.test(values.proof) && (!refreshOnly || state.source === 'selected'), 409);
        await selectLead();
        const next = await leadVisit.continuation(actor, values.proof, startedAt);
        requireState(await actor.stillCurrent(), 409);
        // The session or its grant can change during the last journal read.
        // Finish the private readback before exposing the approved link.
        await next.assertCurrent();
        if (resolveLead) {
          checkActor();
          checkLead();
        }
        res.statusCode = 200;
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('Content-Security-Policy', next.policy);
        return res.end(next.html);
      }
      if (page === 'check-office' || page === 'check-inbox' || page === 'take-review') {
        requireState(key && state.visit && HEX.test(values.proof), 409);
        const office = page === 'check-office';
        const review = page === 'take-review';
        const linked = await linkedRequest(app, binding, state, readResult, findLink, now,
          { key, subject: user.user_id, ref: values.proof, office, review, inbox: !office && !review });
        requireState(linked.request, 409);
        if (review) requireState(values.proof === reviewChallenge(key, subject, linked), 409);
        if (office) requireState(values.proof === officeChallenge(key, user.user_id, linked, now), 409);
        const { scope, link } = linked;
        const after = await readCurrent();
        const at = now();
        requireState(after.revision === scope.revision && after.visit?.expiresAt > at && linked.linkedUntil > at, 409);
        if (review) {
          checkActor();
          const taken = await linkedIo(signal => readResult.takeForReview(app, insertVisit, checkActor, signal),
            linked.linkedUntil - at);
          checkActor();
          requireState(taken === true, 409);
        }
        if (office) {
          const { receivedAt } = linked.delivery;
          const confirmed = await linkedIo(signal => reconcileOffice(scope, link, receivedAt, signal), linked.linkedUntil - at);
          requireState(typeof confirmed === 'boolean');
        }
        // Reloading the result after a missing receipt cannot spend another check.
        res.statusCode = 303;
        res.setHeader('Location', base + (office || review ? returnPath('operations', key, user.user_id, scope.revision)
          : '/check-request/' + requestRef(key, user.user_id, scope, link)));
        return res.end();
      }
      const at = now();
      const issuedAt = page === 'start' ? Number.parseInt(values.proof.slice(0, 14), 16) : undefined;
      const reviewed = page === 'start' && values.proof.length === 142;
      if (reviewed) requireState(actor && HEX.test(values.proof.slice(78)), 409);
      const visitProof = reviewed ? values.proof.slice(0, 78) : values.proof;
      requireState(key && (page === 'start') === !state.visit
        && (state.visit || (Number.isSafeInteger(issuedAt) && issuedAt > 0 && issuedAt <= at))
        && visitProof === challenge(key, user.user_id, state, issuedAt), 409);
      // Keep old revisions readable and stoppable. New visits must also
      // pass the exact telephone projection before taking the slot.
      let visit = null;
      if (page === 'start') {
        try {
          values.companyName = demoCompany(values.companyName);
          values.hours = demoHours(values.hours);
          values.serviceArea = demoArea(values.serviceArea);
          requireState(companyPattern.test(values.companyName) && hoursPattern.test(values.hours), 400);
          visit = { ...configuration(values), expiresAt: at + TTL };
          requireState(refreshOnly ? readResult.supportsSetup(visit) : validateScenario(visit), 400);
        } catch (error) {
          if (!refreshOnly || !(error instanceof Refusal) || error.message !== '400') throw error;
          res.statusCode = 400;
          return res.end(renderVisitRecovery(400, false, mounted ? base : undefined));
        }
      }
      // An unreviewed Start cannot consult a saved Lead, even if one becomes
      // available after a restart. No browser input selects this marker.
      const source = visit && refreshOnly ? (reviewed ? 'selected' : 'isolated') : undefined;
      const row = event(state.revision, binding.operatorDigest, visit, at, visit ? at - issuedAt : undefined, source);
      if (reviewed) {
        await selectLead();
        await leadVisit.attach(actor, values.proof.slice(78), row.REVISION_KEY, visit);
        await requireIdleSelection();
      }
      let destination = visit ? 'request' : 'prepare';
      checkActor();
      try {
        await save(app, binding, state, Object.freeze(row), readCurrent, insertVisit, refreshOnly ? checkActor : undefined);
        // Closing the tablet journal cannot confirm a phone Stop. Without
        // the owner, only a verified absence of the original link identifies
        // practice. A missing reader or ambiguous link leaves calls on hold.
        if (!visit && selector && !ownsVisit) {
          destination = 'phone-hold';
          try {
            const link = await findLink(app, selector, 3500);
            checkActor();
            if (!link) destination = 'prepare';
          } catch { /* Keep the original line unconfirmed. */ }
        }
      } finally {
        // A lost journal acknowledgement must not strand the original call.
        // The owner cannot look up a successor or reopen the closed visit.
        if (!visit && selector && ownsVisit) {
          destination = 'phone-hold';
          try {
            const status = await linkedIo(signal => readResult.stop(selector, signal), 4000);
            if (status === 'restoration_pending') destination = 'phone-pending';
          } catch { /* Surface the unconfirmed phone state independently. */ }
        }
      }
      if (refreshOnly) checkActor();
      res.statusCode = 303;
      res.setHeader('Location', base + returnPath(destination, key, user.user_id, row.REVISION_KEY));
      return res.end();
    }
    if (refresh || checking) requireState(key && state.visit && typeof readResult === 'function', 409);
    let serviceProof, serviceCheckedAt;
    const query = checking ? { key, subject, ref: (await io(() => form(req, 'check-service'), 3500)).proof, service: true }
      : refresh && { key, subject, ref: refresh[1] };
    let request, notice, assignment, officeProof, hangupAt, pendingHangupAt, checkRef, receiptRef, linkedUntil;
    let reviewProof;
    if (corrected) notice = 'Corrections saved. Wait for verification, then review the saved Lead. Do not submit the changes again.';
    if (containment) notice = returning[1] === 'phone-pending'
      ? 'Restoration pending. Confirm the original phone handling before another call.'
      : 'Phone Stop unconfirmed. Keep calls paused and check the original line now.';
    // The journal closes the tablet only. A bookmark or a lost redirect
    // cannot recover a phone outcome. Keep the signed practice return clear.
    else if (refreshOnly && state?.closed && returning?.[1] !== 'prepare'
      && ['prepare', 'operations', 'request'].includes(page)) {
      notice = (notice ? notice + ' ' : '') + 'Phone handling unverified. If you linked a test line, '
        + 'keep calls paused until you confirm its original handling.';
    }
    let delivery = { status: 'held' };
    if (page === 'proof') {
      const { readDevelopmentProof } = require('./development-delivery-proof');
      const proof = await readDevelopmentProof(app, binding, now);
      request = proof.request;
      delivery = proof.delivery;
      notice = await transportNotice(app, proof.operationKey, binding.operatorDigest, now);
    }
    const nonce = key || randomBytes(32).toString('hex');
    const ref = state?.visit && displayRef(nonce, user.user_id, state.revision);
    // A legacy bare URL, missing cookie or changed visit always returns a
    // neutral view. A stale screen may never select the latest business.
    let show = page !== 'display' || Boolean(key && ref && display?.[1] === ref);
    let leadProof, offerUntil;
    async function prepareOffer() {
      // A slow or unavailable optional handoff must leave time for the
      // verified request. This GET cannot reserve or issue a session.
      try {
        const token = await linkedIo(async signal => {
          await selectLead(signal);
          signal.throwIfAborted();
          const preview = Object.freeze({ ...actor, signal, limitOffer: until => { offerUntil = until; } });
          return leadVisit.continuation(preview);
        }, 3500);
        if (HEX.test(token)) leadProof = token;
      } catch { /* Keep the result available without Continue. */ }
    }
    function holdResult() {
      serviceProof = serviceCheckedAt = undefined;
      request = delivery = hangupAt = pendingHangupAt = linkedUntil = undefined;
      reviewProof = officeProof = checkRef = receiptRef = leadProof = undefined;
      if (page === 'display') show = false;
      else {
        assignment = 'held';
        notice = 'Request verification on hold. Check the original visit before taking further action.';
      }
    }
    async function confirmView() {
      if (!await sameVisit() || state.visit.expiresAt <= now()) {
        show = false;
        if (page !== 'display') throw new Refusal('409');
      }
      if (refreshOnly) checkActor();
    }
    if (show && state?.visit && ['request', 'operations', 'display'].includes(page)) {
      let selected = false;
      try {
        const linked = await linkedRequest(app, binding, state, readResult, findLink, now, query,
          actor && page === 'request' && !checking && (!refreshOnly || state.source === 'selected') ? prepareOffer : undefined,
          refreshOnly ? () => { checkActor(); selected = true; } : undefined);
        if (page === 'request' && linked.link) {
          checkRef = requestRef(nonce, user.user_id, linked.scope, linked.link);
          if (!refreshOnly && linked.request && !linked.delivery.aliasOnly) {
            receiptRef = requestRef(nonce, user.user_id, linked.scope, linked.link, 'receipt-post-v1');
          }
        }
        if (page === 'operations') {
          hangupAt = linked.hangupAt;
          if (canReview && linked.request) reviewProof = reviewChallenge(nonce, subject, linked);
          if (canCheckOffice && !linked.delivery?.aliasOnly) officeProof = officeChallenge(nonce, user.user_id, linked, now);
        }
        assignment = linked.assignment;
        if (refreshOnly && page !== 'display' && assignment === 'waiting' && linked.pendingHangupAt === undefined) {
          if (linked.callStarted) notice = 'Call received. Do not redial. Check for the request after hangup.';
          else {
            if (canInspect && page === 'request') {
              serviceProof = requestRef(nonce, subject, linked.scope, linked.link, 'service-post-v1');
              if (checking) {
                // Only an explicit, separate POST can spend a scheduler read.
                // The ordinary result recheck below still vetoes a changed call.
                await confirmView();
                const status = await linkedIo(signal => readResult.inspect(selector, signal), linked.linkedUntil - now());
                if (status === 'job_observed') serviceCheckedAt = now();
              }
            }
            const purpose = readResult.visitPurpose?.();
            const cue = purpose === 'qualification' ? 'Phone-only visit. No notification will be sent. '
              : purpose === 'delivery' ? 'Delivery test. Check the notification status after hangup. ' : '';
            notice = (checking ? (serviceCheckedAt ? '' : 'Request service unconfirmed. Keep calls paused. ')
              : 'Link confirmed for this visit only. Confirm the request service. ')
              + cue + 'Verify the line and voice service before the first call. Check the approved version and time remaining. '
              + 'A call can end before the greeting without appearing here. If you called, do not redial or restart the service.';
          }
        }
        if (['declined', 'no_consent', 'end_reported', 'outcome_review'].includes(assignment)) {
          leadProof = undefined;
          if (page === 'display') show = false;
        }
        if (page !== 'display') pendingHangupAt = linked.pendingHangupAt;
        linkedUntil = linked.linkedUntil;
        request = linked.request;
        delivery = linked.delivery;
      } catch (error) {
        // A rejected refresh must never fall through to another visit's
        // operator screen, even when the new visit has no assignment.
        if (query && !selected) throw error;
        // Preserve the operator's Stop action even if a linked record is
        // unreadable. A clean display never shows a partial result.
        holdResult();
      }
      await confirmView();
    }
    if (linkedUntil !== undefined && typeof readResult?.recheck === 'function') {
      try {
        await linkedIo(signal => readResult.recheck(signal), linkedUntil - now());
        checkActor();
      } catch { holdResult(); }
      // The last receipt read can overlap Stop or a successor Start. Even
      // a held operator page must not show the former company's details.
      if (refreshOnly) await confirmView();
    }
    if (leadProof) {
      try { checkLead?.(); } catch { leadProof = undefined; }
    }
    const renderedAt = now();
    if (assignment === 'held' || (offerUntil !== undefined && renderedAt >= offerUntil)) leadProof = undefined;
    if (linkedUntil !== undefined) {
      if (refreshOnly) {
        try {
          readResult.requireCurrent();
          requireState(renderedAt < linkedUntil);
        } catch { holdResult(); }
      } else readResult.requireCurrent?.();
    }
    // The final journal read may cross the phone deadline while the
    // operator still has time to manage or stop this visit.
    if (linkedUntil !== undefined && renderedAt >= linkedUntil) {
      if (page !== 'display') throw new Refusal('409');
      show = false;
    }
    // Opening Prepare establishes the Strict cookie. Leave
    // practice independent of CRM until the operator explicitly asks.
    const reviewPath = resolveLead && page === 'prepare' && !state.visit
      ? returnPath('lead-review', nonce, user.user_id, state.revision) : undefined;
    // Tab broadcasts can be missed. Bind every active view's navigation
    // to the same Start, even when the next page has no visit details.
    const visitPaths = show && state?.visit && page !== 'display' ? {
      prepare: returnPath('manage', nonce, user.user_id, state.revision),
      request: returnPath('request', nonce, user.user_id, state.revision),
      operations: returnPath('operations', nonce, user.user_id, state.revision),
      ...(!refreshOnly && { proof: returnPath('proof', nonce, user.user_id, state.revision) }),
    } : undefined;
    const html = renderTablet({ page, basePath: base, now: renderedAt, visit: show ? state?.visit : null, reviewPath,
      visitRevision: show ? state?.revision : undefined, previousRevision: show ? state?.previousRevision : undefined,
      closed: show ? state?.closed : undefined,
      displayRef: page === 'request' ? ref : undefined, visitPaths,
      proof: state && challenge(nonce, user.user_id, state, renderedAt), request: show ? request : null, notice,
      setupMs: page === 'operations' && show ? state.setupMs : undefined, hangupAt, pendingHangupAt,
      delivery, assignment, linkedUntil, officeProof, reviewProof, checkRef, receiptRef, leadProof, refreshOnly,
      serviceProof, serviceCheckedAt,
      assignProof: ownsVisit && selector && page === 'request' && assignment === 'unassigned'
        ? assignmentRef(nonce, subject, selector) : undefined,
      hasReader: typeof readResult === 'function' });
    if (refreshOnly) checkActor();
    if (!key && state) res.setHeader('Set-Cookie', cookieName + '=' + nonce + '; Path=/; Secure; HttpOnly; SameSite=Strict');
    res.statusCode = 200;
    return res.end(html);
  } catch (error) {
    res.statusCode = error instanceof Refusal ? Number(error.message) : 503;
    if (res.statusCode === 422) return res.end('This company name needs a separate display name. No Lead was changed.');
    if (hasLead && /^\/lead-(?:review(?:\/[a-f0-9]{64})?|continue|prepare\/[a-f0-9]{64})$/.test(path)) {
      return res.end('Lead not confirmed. Check the original Lead and any prior request before continuing.');
    }
    if (res.statusCode === 409 || res.statusCode === 503) {
      const display = /^\/display(?:\/|$)/.test(path);
      return res.end(renderVisitRecovery(res.statusCode, display));
    }
    return res.end(({ 403: 'Private sign-in required.', 404: 'Unavailable.', 400: 'Check the visit details.',
      413: 'Visit details too long.' })[res.statusCode] || 'Unavailable.');
  }
}

module.exports = { handle, current, currentWithLink, visitTransition };
