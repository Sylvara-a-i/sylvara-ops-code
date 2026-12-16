'use strict';

const { createHash, createHmac, randomBytes, randomUUID } = require('node:crypto');
const { bounded } = require('../launch-catch-handoff');
const { unwrapRows } = require('../functions/revenue_desk_call_gateway/lib/catalyst-store');
const { readDevelopmentRequest } = require('./development-mail-proof');
const { readDeliveryProof } = require('./development-delivery-proof');
const { renderTablet, tabletHeaders } = require('./development-tablet');
const { findLink } = require('./tablet-binding');
const { insertOperatorOnce } = require('./catalyst-insert');
const { companyPattern, hoursPattern } = require('./evidence');
const { validateScenario } = require('./visit-scenarios');

const BASE = '/server/demo_operator';
const EVENTS = 'DemoOperatorEventsV1';
const HEAD = "SELECT * FROM DemoOperatorEventsV1 WHERE EVENT_KIND = 'visit' ORDER BY CREATEDTIME DESC LIMIT 1";
const TTL = 15 * 60 * 1000;
const COOKIE = '__Host-sylvara-visit';
const HEX = /^[a-f0-9]{64}$/;
const ID = /^[1-9]\d{0,29}$/;
const hash = value => createHash('sha256').update(value).digest('hex');
const io = operation => bounded(operation, 4500);

class Refusal extends Error {}
function requireState(condition, code = 503) {
  if (!condition) throw new Refusal(String(code));
}

function configuration({ companyName, hours, preset, services, serviceArea }) {
  const list = (value, pattern, max) => {
    const items = value.split(',').map(x => x.trim());
    requireState(items.length <= max && items.every(x => pattern.test(x))
      && new Set(items).size === items.length, 400);
    return items;
  };
  requireState(/^[\p{L}\d][\p{L}\p{M}\d .,&'’()-]{0,95}$/u.test(companyName)
    && /^[\p{L}\d][\p{L}\d .,:/()–-]{0,119}$/u.test(hours)
    && ['drain', 'heater', 'cooling', 'garage'].includes(preset), 400);
  return { companyName, hours, preset,
    services: list(services, /^(Drains|Water heaters|Fixtures|Cooling|Heating|Garage doors|Springs)$/, 7),
    serviceArea: list(serviceArea, /^\d{5}$/, 32) };
}

async function form(req, action) {
  requireState(/^application\/x-www-form-urlencoded(?:;\s*charset=utf-8)?$/i.test(req.headers['content-type'])
    && !req.headers['content-encoding'], 400);
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += Buffer.byteLength(chunk);
    requireState(size <= 4096, 413);
    chunks.push(Buffer.from(chunk));
  }
  const params = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
  const names = action === 'start' ? ['proof', 'companyName', 'hours', 'preset', 'services', 'serviceArea'] : ['proof'];
  requireState(params.size === names.length && names.every(key => params.has(key)), 400);
  const values = Object.fromEntries(params);
  requireState(Object.values(values).every(value => !/[\x00-\x1f\x7f\ufffd]/.test(value)), 400);
  return values;
}

// Only an explicit operator action may append a successor. The predecessor is
// unique at the database, so concurrent starts and stale stops cannot both win.
function event(previous, operator, visit, at, setupMs) {
  // Keep the diagnostic outside the immutable business configuration. Old
  // records without timings stay readable and can still be stopped.
  const content = JSON.stringify({ operator, at, id: randomUUID(), visit, setupMs });
  return { OPERATION_KEY: previous, REVISION_KEY: hash(JSON.stringify(['visit', previous, content])),
    EVENT_KIND: 'visit', CONTENT: content };
}

function visitRecord(row, operator, now) {
  requireState(ID.test(row.ROWID) && row.EVENT_KIND === 'visit'
    && HEX.test(row.OPERATION_KEY) && row.REVISION_KEY === hash(JSON.stringify(['visit', row.OPERATION_KEY, row.CONTENT])));
  const { operator: owner, at, visit, setupMs } = JSON.parse(row.CONTENT);
  requireState(operator === owner && Number.isSafeInteger(at) && at > 0 && at <= now());
  requireState(setupMs === undefined || (visit && Number.isSafeInteger(setupMs) && setupMs >= 0 && setupMs < at));
  if (visit !== null) {
    const checked = configuration({ ...visit, services: visit.services.join(','), serviceArea: visit.serviceArea.join(',') });
    requireState(JSON.stringify({ ...checked, expiresAt: at + TTL }) === JSON.stringify(visit));
  }
  return { revision: row.REVISION_KEY, at, visit, setupMs };
}

// The two unique columns identify both sides of one transition. Reading
// them directly also works after the line has moved to another business.
async function visitTransition(app, operator, revision, now, timeoutMs) {
  requireState(HEX.test(revision) && app.config.environment?.toLowerCase() === 'development');
  async function lookup(column) {
    const sql = "SELECT * FROM DemoOperatorEventsV1 WHERE " + column + " = '" + revision + "' LIMIT 2";
    const rows = unwrapRows(await bounded(() => app.zcql().executeZCQLQuery(sql), timeoutMs), EVENTS);
    if (!rows.length) return null;
    requireState(rows.length === 1 && rows[0][column] === revision);
    return visitRecord(rows[0], operator, now);
  }
  const [original, next] = await Promise.all([lookup('REVISION_KEY'), lookup('OPERATION_KEY')]);
  requireState(original?.visit);
  // A replacement can directly follow an expired visit without an explicit Stop.
  if (next) requireState(next.at >= original.at && (!next.visit || next.at >= original.visit.expiresAt));
  return { original, next };
}

function decodeVisit(row, operator, now) {
  const { visit, setupMs } = visitRecord(row, operator, now);
  // Only the authenticated journal can confirm closure. A redirect, a
  // browser parameter or a timed-out Stop response is not a receipt.
  const active = visit?.expiresAt > now();
  return { revision: row.REVISION_KEY, previousRevision: row.OPERATION_KEY, visit: active ? visit : null,
    setupMs: active ? setupMs : undefined,
    closed: active ? undefined : visit === null ? 'stopped' : 'expired' };
}

async function current(app, operator, now) {
  async function one(sql) {
    const rows = unwrapRows(await io(() => app.zcql().executeZCQLQuery(sql)), EVENTS);
    requireState(rows.length <= 1);
    return rows[0];
  }
  // Real Catalyst ROWIDs can decrease between inserts. Creation time gives
  // a starting point only. The unique predecessor decides the actual order,
  // including ties and an insert racing the first query.
  const row = await one(HEAD);
  let state = row ? decodeVisit(row, operator, now) : { revision: hash('visit-v1:' + operator), visit: null };
  for (let step = 0; step < 4; step++) {
    requireState(HEX.test(state.revision));
    const successor = await one("SELECT * FROM DemoOperatorEventsV1 WHERE OPERATION_KEY = '" + state.revision + "' LIMIT 2");
    if (!successor) {
      if (state.closed === 'stopped') {
        // A lone Stop row cannot certify which visit was closed.
        const { next } = await visitTransition(app, operator, state.previousRevision, now, 4500);
        requireState(next?.revision === state.revision && next.visit === null);
      }
      return state;
    }
    requireState(successor.OPERATION_KEY === state.revision);
    state = decodeVisit(successor, operator, now);
  }
  // Never display an older business when the latest revision cannot be proven.
  throw new Refusal('503');
}

function cookie(req) {
  const matches = (req.headers.cookie || '').split(/;\s*/).filter(x => x.startsWith(COOKIE + '='));
  const value = matches[0]?.slice(COOKIE.length + 1);
  return matches.length === 1 && HEX.test(value) ? value : null;
}

function challenge(key, subject, state, issuedAt) {
  const action = state.visit ? ['stop'] : ['start', issuedAt];
  const digest = createHmac('sha256', key).update(JSON.stringify([subject, state.revision, ...action])).digest('hex');
  // This measures a server interval, not a device render time or a grant.
  // Bind the form issue time to this browser and the same predecessor.
  return state.visit ? digest : issuedAt.toString(16).padStart(14, '0') + digest;
}

// The operator can request a check of an existing receipt. The office source
// alone can confirm acknowledgment. Keep the link and time out of form fields.
function officeChallenge(key, subject, { scope, link, request, delivery }, now) {
  if (!request || !['accepted', 'pending', 'uncertain'].includes(delivery.status)
    || !Number.isSafeInteger(delivery.receivedAt) || delivery.receivedAt < request.confirmedAt
    || delivery.receivedAt > now() || delivery.acknowledgedAt !== undefined) return null;
  return createHmac('sha256', key).update(JSON.stringify(['office-check-v1', subject, scope.projectId,
    scope.operator, scope.revision, link.visitKey, link.seal, delivery.receivedAt])).digest('hex');
}

// A manual lookup is valid only for the original browser, operator and
// sealed assignment. It cannot select the next visit or authorize a POST.
function requestRef(key, subject, scope, link) {
  return createHmac('sha256', key).update(JSON.stringify(['request-check-v1', subject, scope.projectId,
    scope.operator, scope.revision, link.visitKey, link.seal])).digest('hex');
}

async function linkedRequest(app, binding, state, readResult, now, check) {
  const scope = Object.freeze({ projectId: binding.job.projectId, operator: binding.operatorDigest, revision: state.revision,
    visit: Object.freeze({ ...state.visit, services: Object.freeze([...state.visit.services]),
      serviceArea: Object.freeze([...state.visit.serviceArea]) }) });
  const link = await findLink(app, scope, 3500);
  if (check) requireState(link && check.ref === requestRef(check.key, check.subject, scope, link), 409);
  if (!link) return { assignment: 'unassigned' };
  // Installing the tablet does not enable the telephone host.
  requireState(typeof readResult === 'function');
  const result = await io(() => readResult(scope, link));
  if (check) {
    const fresh = await findLink(app, scope, 3500);
    requireState(fresh?.visitKey === link.visitKey && fresh.seal === link.seal, 409);
  }
  if (result === null) return { assignment: 'waiting', scope, link };
  requireState(result?.revision === scope.revision && result.request?.callbackConfirmed === true
    && result.delivery && Number.isSafeInteger(result.request.confirmedAt)
    && result.request.confirmedAt <= now() && result.request.confirmedAt >= state.visit.expiresAt - TTL);
  if (result.hangupAt !== undefined) {
    requireState(Number.isSafeInteger(result.hangupAt) && result.hangupAt >= result.request.confirmedAt
      && result.hangupAt <= now() && (result.delivery.receivedAt === undefined
        || (Number.isSafeInteger(result.delivery.receivedAt) && result.delivery.receivedAt >= result.hangupAt)));
  }
  return { assignment: 'linked', scope, link, request: result.request, delivery: result.delivery, hangupAt: result.hangupAt };
}

// A display link selects one revision in this browser. It grants no access
// and cannot be used as a start/stop proof or as a link to the next visit.
function displayRef(key, subject, revision) {
  return createHmac('sha256', key).update(JSON.stringify(['display-v1', subject, revision])).digest('hex');
}

async function save(app, binding, state, row, now, insertVisit) {
  const { operatorDigest: operator, job: { projectId } } = binding;
  // Each attempt has a unique event ID, even when two tabs submit identical
  // details. Pin its revision before handing the row to the SDK.
  const expected = row.REVISION_KEY;
  let outcome = 'unknown';
  try { outcome = await io(() => insertVisit(Object.freeze({ app, projectId }), row)); }
  catch { /* The insert may have committed. Read the journal without retrying it. */ }
  const head = await current(app, operator, now);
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
  insertVisit = insertOperatorOnce }) {
  for (const [key, value] of Object.entries(tabletHeaders)) res.setHeader(key, value);
  try {
    requireState(env.ZC_SECURE?.toLowerCase() !== 'override' && ID.test(binding.job.projectId)
      && /^https:\/\/[a-z0-9-]+\.development\.catalystserverless\.com$/.test(binding.origin)
      && HEX.test(binding.operatorDigest)
      // The SDK defaults a missing environment to Development.
      && env.X_ZOHO_CATALYST_ENVIRONMENT === 'Development');
    const path = req.url.replace(/^\/server\/demo_operator(?=\/|$)/, '') || '/';
    const display = /^\/display\/([a-f0-9]{64})$/.exec(path);
    const refresh = /^\/check-request\/([a-f0-9]{64})$/.exec(path);
    const page = refresh ? 'request' : display ? 'display' : path === '/' ? 'prepare' : path.slice(1);
    const post = req.method === 'POST';
    const canCheckOffice = typeof reconcileOffice === 'function' && typeof readResult === 'function';
    requireState(path.startsWith('/') && (post ? ['start', 'stop'].includes(page) || (page === 'check-office' && canCheckOffice)
      : req.method === 'GET' && ['prepare', 'request', 'display', 'operations', 'proof', 'sample'].includes(page)), 404);
    if (post) requireState(req.headers.origin === binding.origin, 403);

    // Never substitute the administrator for a missing Catalyst application user.
    let user;
    try {
      const session = initialize(req, { scope: 'user' });
      checkProject(session, binding);
      user = await io(() => session.userManagement().getCurrentUser());
    } catch { throw new Refusal('403'); }
    requireState(user?.status === 'ACTIVE' && user.is_confirmed === true
      && user.role_details?.role_name === 'App User' && typeof user.email_id === 'string'
      && hash(user.email_id.toLowerCase()) === binding.operatorDigest && ID.test(user.user_id), 403);
    const app = initialize(req, { scope: 'admin' });
    checkProject(app, binding);
    // The SDK consults its project configuration again after fetching credentials.
    Object.freeze(app.config);
    const state = ['proof', 'sample'].includes(page) ? null : await current(app, binding.operatorDigest, now);
    const key = cookie(req);
    if (post) {
      const values = await bounded(() => form(req, page), 3500);
      if (page === 'check-office') {
        requireState(key && state.visit && HEX.test(values.proof), 409);
        const linked = await linkedRequest(app, binding, state, readResult, now);
        requireState(values.proof === officeChallenge(key, user.user_id, linked, now), 409);
        const { scope, link, delivery: { receivedAt } } = linked;
        const fresh = await findLink(app, scope, 3500);
        requireState(fresh?.visitKey === link.visitKey && fresh.seal === link.seal, 409);
        const after = await current(app, binding.operatorDigest, now);
        requireState(after.revision === scope.revision && after.visit, 409);
        const confirmed = await io(() => reconcileOffice(scope, link, receivedAt));
        requireState(typeof confirmed === 'boolean');
        // Both outcomes require a fresh view of the stored evidence.
        res.statusCode = 303;
        res.setHeader('Location', BASE + '/operations');
        return res.end();
      }
      const at = now();
      const issuedAt = page === 'start' ? Number.parseInt(values.proof.slice(0, 14), 16) : undefined;
      requireState(key && (page === 'start') === !state.visit
        && (state.visit || (Number.isSafeInteger(issuedAt) && issuedAt > 0 && issuedAt <= at))
        && values.proof === challenge(key, user.user_id, state, issuedAt), 409);
      // Keep old revisions readable and stoppable. New visits must also
      // pass the exact telephone projection before taking the slot.
      if (page === 'start') requireState(values.companyName === values.companyName.trim()
        && values.hours === values.hours.trim() && companyPattern.test(values.companyName)
        && hoursPattern.test(values.hours), 400);
      const visit = page === 'start' ? { ...configuration(values), expiresAt: at + TTL } : null;
      if (visit) requireState(validateScenario(visit), 400);
      const row = event(state.revision, binding.operatorDigest, visit, at, visit ? at - issuedAt : undefined);
      await save(app, binding, state, Object.freeze(row), now, insertVisit);
      res.statusCode = 303;
      res.setHeader('Location', BASE + (visit ? '/request' : '/prepare'));
      return res.end();
    }
    if (refresh) requireState(key && state.visit && typeof readResult === 'function', 409);
    let request, notice, assignment, officeProof, hangupAt, checkRef;
    let delivery = { status: 'held' };
    if (page === 'proof') {
      const proof = await readDevelopmentRequest(app, binding);
      request = proof.request;
      [notice, delivery] = await Promise.all([
        transportNotice(app, proof.operationKey, binding.operatorDigest, now),
        readDeliveryProof(app, binding, proof.operationKey, now),
      ]);
    }
    const nonce = key || randomBytes(32).toString('hex');
    if (!key && state) res.setHeader('Set-Cookie', COOKIE + '=' + nonce + '; Path=/; Secure; HttpOnly; SameSite=Strict');
    const ref = state?.visit && displayRef(nonce, user.user_id, state.revision);
    // A legacy bare URL, missing cookie or changed visit always returns a
    // neutral view. A stale screen may never select the latest business.
    let show = page !== 'display' || Boolean(key && ref && display?.[1] === ref);
    if (show && state?.visit && ['request', 'operations', 'display'].includes(page)) {
      try {
        const linked = await linkedRequest(app, binding, state, readResult, now,
          refresh && { key, subject: user.user_id, ref: refresh[1] });
        if (page === 'request' && linked.link) checkRef = requestRef(nonce, user.user_id, linked.scope, linked.link);
        if (page === 'operations') {
          hangupAt = linked.hangupAt;
          if (canCheckOffice) officeProof = officeChallenge(nonce, user.user_id, linked, now);
        }
        assignment = linked.assignment;
        request = linked.request;
        delivery = linked.delivery;
      } catch (error) {
        // A rejected refresh must never fall through to another visit's
        // operator screen, even when the new visit has no assignment.
        if (refresh) throw error;
        // Preserve the operator's Stop action even if a linked record is
        // unreadable. A clean display never shows a partial result.
        if (page === 'display') show = false;
        else {
          assignment = 'held';
          notice = 'Request verification on hold. Check the original visit before taking further action.';
        }
      }
      const after = await current(app, binding.operatorDigest, now);
      if (after.revision !== state.revision || !after.visit) {
        show = false;
        if (page !== 'display') throw new Refusal('409');
      }
    }
    const renderedAt = now();
    const html = renderTablet({ page, basePath: BASE, now: renderedAt, visit: show ? state?.visit : null,
      visitRevision: show ? state?.revision : undefined, previousRevision: show ? state?.previousRevision : undefined,
      closed: page === 'prepare' ? state.closed : undefined,
      displayRef: page === 'request' ? ref : undefined,
      proof: state && challenge(nonce, user.user_id, state, renderedAt), request: show ? request : null, notice,
      setupMs: page === 'operations' && show ? state.setupMs : undefined, hangupAt,
      delivery, assignment, officeProof, checkRef, hasReader: typeof readResult === 'function' });
    res.statusCode = 200;
    return res.end(html);
  } catch (error) {
    res.statusCode = error instanceof Refusal ? Number(error.message) : 503;
    return res.end(({ 403: 'Private sign-in required.', 404: 'Unavailable.', 400: 'Check the visit details.',
      413: 'Visit details too long.', 409: 'Visit changed. Open the Visit tab again before continuing.' })[res.statusCode]
      || 'State unconfirmed. Check Operations before taking another action.');
  }
}

module.exports = { handle, current, visitTransition };
