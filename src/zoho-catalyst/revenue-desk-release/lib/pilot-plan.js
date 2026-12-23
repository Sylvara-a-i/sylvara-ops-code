'use strict';

const { createHash } = require('node:crypto');
const { exact, records, reference } = require('./carrier-evidence');
const { days, reviewLine } = require('./coverage-rules');

const reviewed = new WeakSet();
const version = 'assisted_callback_test_v3';
const id = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/.test(value);
const settings = ['ownerId', 'backupOwnerId', 'deadline', 'inboxRef', 'fallback', 'humanRef', 'voicemailRef'];

function check(ok) {
  if (!ok) throw new Error('Assisted test schedule requires review.');
}

/** Proposed callback rules only. The host resolves aliases before passing line identities. */
function reviewPilotFollowUp(input, lines) {
  check(exact(input, settings));
  const { ownerId, backupOwnerId, deadline, inboxRef, fallback, humanRef, voicemailRef } = input;
  const { mainRef, numberRef } = lines;
  const targets = [mainRef, numberRef, inboxRef, humanRef, voicemailRef].filter(value => value !== null);
  check(id(ownerId) && id(backupOwnerId) && ownerId !== backupOwnerId
    && ['next_opening', 'staffed_30', 'staffed_60'].includes(deadline)
    && ['human', 'voicemail', 'human_then_voicemail'].includes(fallback)
    && reference(mainRef) && reference(numberRef) && targets.every(reference)
    && new Set(targets).size === targets.length
    && (fallback === 'voicemail') === (humanRef === null)
    && (fallback === 'human') === (voicemailRef === null));
  return Object.freeze({ ownerId, backupOwnerId, deadline, inboxRef, fallback, humanRef, voicemailRef });
}

// Start days use shop-local time. Split midnight crossings without
// replacing an earlier night's tail on consecutive selected days.
function customTestWeek(startDays, from, until) {
  const clock = value => typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
  const selected = new Set(records(startDays, days.length));
  check(clock(from) && clock(until) && from !== until && selected.size === startDays.length
    && startDays.every(day => days.includes(day)));
  const overnight = until < from;
  return Object.freeze(Object.fromEntries(days.map((day, i) => {
    const early = overnight && until !== '00:00' && selected.has(days[(i + 6) % 7]) ? '00:00-' + until : null;
    const late = selected.has(day) ? from + '-' + (overnight ? '24:00' : until) : null;
    return [day, early && late ? Object.freeze([early, late]) : early || late || 'Closed'];
  })));
}

// This describes a new signed scope. A Lead preference, a paid route and a
// historical Form 2 receipt cannot be cast to a review or grant activation.
function reviewPilotSchedule(input) {
  check(exact(input, ['scope', 'journeyRef', 'dealRef', 'setupRevision', 'coverageMode',
    'businessHours', 'customHours', 'mainRef', 'numberRef', 'answering', 'followUp'])
    && exact(input.scope, ['companyId', 'locationId', 'environment', 'profile']));
  const { companyId, locationId, environment, profile } = input.scope;
  const { journeyRef, dealRef, setupRevision } = input;
  check(id(companyId) && id(locationId) && environment === 'development' && profile === 'free_test'
    && [journeyRef, dealRef, setupRevision].every(reference) && new Set([journeyRef, dealRef, setupRevision]).size === 3);
  const line = reviewLine(input);
  const scope = Object.freeze({ companyId, locationId, environment, profile });
  const followUp = reviewPilotFollowUp(input.followUp, line);
  const { staff, onCall } = line.answering;
  check(!(staff || onCall) || followUp.deadline !== 'next_opening');
  const proposal = { version, scope, journeyRef, dealRef, setupRevision, ...line, followUp };
  const routeRef = createHash('sha256').update(JSON.stringify(proposal)).digest('hex');
  const plan = Object.freeze({ ...proposal, routeRef });
  reviewed.add(plan);
  return plan;
}

const isPilotSchedule = plan => reviewed.has(plan);

module.exports = { customTestWeek, reviewPilotSchedule, isPilotSchedule };
