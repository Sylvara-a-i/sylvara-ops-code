'use strict';

const { isDeepStrictEqual } = require('node:util');
const { bounded } = require('../launch-catch-handoff');
const { exact } = require('./development-job/job-identity');
const { preparePlan } = require('./evidence');
const { check } = require('./ledger');
const { linkFor } = require('./tablet-binding');
const { callbackUrls } = require('./telnyx-callbacks');
const { HEX, ID, visitTransition } = require('./visit-journal');
const { scenarios } = require('./visit-scenarios');

const inputs = ['selector', 'origin', 'owner', 'route', 'auditor', 'keySecret', 'now', 'timeoutMs'];

// The tablet supplies the business snapshot only. Neither the line, caller
// nor grant comes from it. Keep the deadline across the full approval read.
async function snapshot({ selector, origin, owner, route, auditor, keySecret, now, timeoutMs }) {
  exact(selector, ['projectId', 'operator', 'revision']);
  const { projectId, operator, revision } = selector;
  const urls = callbackUrls(origin);
  check(Object.isFrozen(selector) && typeof projectId === 'string' && ID.test(projectId)
    && [operator, revision].every(value => typeof value === 'string' && HEX.test(value))
    && typeof keySecret === 'string' && keySecret.length >= 32
    && typeof now === 'function' && Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 5000
    && urls.catalyst && route.inboundWebhookUrl === urls.event);
  const reviewed = Object.freeze(structuredClone(route));
  Object.freeze(reviewed.binding);
  const { config, credential, zcql } = auditor;
  const deadline = performance.now() + timeoutMs;
  let previous = 0;
  function current() {
    const at = now();
    check(auditor.config === config && Object.isFrozen(config) && config.projectId === projectId
      && config.environment?.toLowerCase() === 'development' && auditor.credential === credential
      && credential.strictScope === true && credential.getCurrentUser() === 'user'
      && credential.getCurrentUserType() === 'user' && auditor.zcql === zcql && typeof zcql === 'function'
      && isDeepStrictEqual(route, reviewed) && Number.isSafeInteger(at) && at >= previous
      && at >= reviewed.opensAt && at < reviewed.expiresAt && performance.now() < deadline);
    previous = at;
    return at;
  }
  function remaining() {
    current();
    const ms = Math.ceil(deadline - performance.now());
    check(ms > 0);
    return ms;
  }
  async function activeVisit() {
    const { original, next } = await visitTransition(auditor, operator, revision, current, remaining());
    check(!next && current() < original.visit.expiresAt);
    return original;
  }

  const original = await activeVisit();
  const { visit } = original;
  const source = Object.freeze({ owner, trade: scenarios[visit.preset].trade,
    companyName: visit.companyName, hours: visit.hours, services: Object.freeze([...visit.services]),
    serviceArea: Object.freeze([...visit.serviceArea]), route: reviewed });
  const plan = preparePlan(source, keySecret);
  // Exercise the same profile, preset, visit lifetime and assignment checks
  // used at publication, without saving a telephone association here.
  linkFor({ ...selector, visit }, plan, keySecret);
  const { visitKey, authorizationId, journeyId, expiresAt } = plan.route;
  const ref = Object.freeze({ ...selector, visitKey });
  const proposal = Object.freeze({ selector: ref, plans: Object.freeze([source]) });
  const expected = { ...ref, owner: plan.owner, authorizationId, journeyId, expiresAt, status: 'verified_active' };
  current();
  return { original, proposal, expected, activeVisit, current, remaining };
}

// A private reviewer needs the exact key before issuing any approval. The
// proposal contains no decision, credential, grant, or write capability.
async function proposeVisitPlan(input) {
  exact(input, inputs);
  return (await snapshot(input)).proposal;
}

async function prepareVisitPlan(input) {
  exact(input, [...inputs, 'readApproval']);
  const { selector, readApproval } = input;
  check(typeof readApproval === 'function');
  const { original, proposal, expected, activeVisit, current, remaining } = await snapshot(input);
  const records = await bounded(() => {
    current();
    return readApproval(proposal.selector);
  }, remaining());
  function requireApproval() {
    check(Array.isArray(records) && records.length === 1);
    exact(records[0], Object.keys(expected));
    check(isDeepStrictEqual(records[0], expected));
  }
  requireApproval();
  // Stop or replacement while the independent approval was being read wins.
  check(isDeepStrictEqual(await activeVisit(), original));
  requireApproval();
  current();
  return Object.freeze({ selector, visitKey: proposal.selector.visitKey, plans: proposal.plans });
}

module.exports = { proposeVisitPlan, prepareVisitPlan };
