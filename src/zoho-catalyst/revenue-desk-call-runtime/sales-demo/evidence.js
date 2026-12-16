'use strict';

const { check } = require('./ledger');
const { keyedDigest } = require('../functions/revenue_desk_call_gateway/lib/security');
const { identifier, unixMillis } = require('../functions/revenue_desk_call_gateway/lib/validation');
const { extractAnalysis } = require('../functions/revenue_desk_call_gateway/lib/analysis');
const { approvedDemoRoute } = require('../launch-phone-admission');
const { normalizedIntake, displayName, intakeDigest, bounded, launchOperationKey } = require('../launch-catch-handoff');

function exact(value, names) {
  check(value && Object.getPrototypeOf(value) === Object.prototype
    && Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name)));
}

function line(value, max) {
  check(typeof value === 'string' && value.length > 0 && value.length <= max && value === value.trim()
    && !/[\p{Cc}\p{Cf}\p{Zp}\p{Zl}]/u.test(value));
  return value;
}

function list(values, pattern, limit, maximum = 48) {
  check(Array.isArray(values) && values.length > 0 && values.length <= limit
    && new Set(values).size === values.length && values.every(v => pattern.test(line(v, maximum))));
  return Object.freeze([...values]);
}

const companyPattern = /^[\p{L}\p{N}][\p{L}\p{M}\p{N} '&’.-]*$/u;
const hoursPattern = /^[\p{L}0-9 .,:–-]+$/u;
const servicePattern = /^[A-Za-z][A-Za-z &'’-]{1,47}$/;
const zipPattern = /^[0-9]{5}$/;
const lineKey = (secret, number) => keyedDigest(secret, 'demo-line/1', [number]);

// Only approved server records are selectable. The visit fingerprint includes
// the complete business snapshot, operator and permit, not just a company ID.
function preparePlan(source, secret, selected) {
  const names = ['owner', 'companyName', 'services', 'serviceArea', 'hours', 'route'];
  if (Object.hasOwn(source, 'trade')) {
    names.push('trade');
    check(['plumbing', 'hvac', 'garage_door'].includes(source.trade));
  }
  exact(source, Object.hasOwn(source, 'alternatives') ? [...names, 'alternatives'] : names);
  const { owner, companyName, services, serviceArea, hours, route,
    alternatives = { names: [], hours: [] } } = source;
  check(!Object.hasOwn(route, 'visitKey') && route.expiresAt - route.opensAt <= 15 * 60_000);
  exact(alternatives, ['names', 'hours']);
  check(Array.isArray(alternatives.names) && Array.isArray(alternatives.hours));
  const choices = Object.freeze({
    names: list([companyName, ...alternatives.names], companyPattern, 8, 96),
    hours: list([hours, ...alternatives.hours], hoursPattern, 8, 120),
    services: list(services, servicePattern, 16), serviceArea: list(serviceArea, zipPattern, 32),
  });
  const fields = selected ?? { companyName, hours, services, serviceArea };
  check(choices.names.includes(fields.companyName) && choices.hours.includes(fields.hours));
  function subset(key) {
    const values = choices[key].filter(v => fields[key].includes(v));
    check(Array.isArray(fields[key]) && values.length && values.length === fields[key].length);
    return Object.freeze(values);
  }
  // Preserve the original fingerprint when reading older plumbing snapshots.
  const profile = Object.freeze({ owner: identifier(owner, 'operator'), companyName: fields.companyName,
    ...(source.trade ? { trade: source.trade } : {}),
    services: subset('services'), serviceArea: subset('serviceArea'), hours: fields.hours, choices });
  const canonical = approvedDemoRoute({ ...route, visitKey: 'unbound' });
  const visitKey = keyedDigest(secret, 'demo-visit/1', [JSON.stringify(profile), JSON.stringify(canonical)]);
  return Object.freeze({ ...profile, lineKey: lineKey(secret, route.receivingLine),
    route: approvedDemoRoute({ ...route, visitKey }) });
}

// Active visits must still match a currently approved catalog. A closed visit
// may only use its authenticated historical snapshot for private settlement.
function selectProfile(plan, secret, fields) {
  const { owner, choices } = plan;
  const { visitKey, ...route } = plan.route;
  return preparePlan({ owner, route, companyName: choices.names[0], hours: choices.hours[0],
    ...(plan.trade ? { trade: plan.trade } : {}),
    services: choices.services, serviceArea: choices.serviceArea,
    alternatives: { names: choices.names.slice(1), hours: choices.hours.slice(1) } }, secret, fields);
}

// The link seals the operator's approved selection, which can differ from
// the catalog defaults. Binding and cold receipt recovery must agree on it.
function selectLinkedPlan(plans, secret, fields, visitKey) {
  const matches = [];
  for (const source of plans) {
    let candidate;
    try { candidate = selectProfile(source, secret, fields); }
    catch { continue; } // This catalog entry may not offer the selection.
    if (candidate.route.visitKey === visitKey) matches.push(candidate);
  }
  check(matches.length === 1);
  return matches[0];
}

function fromForm(plan, secret, data) {
  check([...data.keys()].every(key => ['proof', 'companyName', 'hours', 'services', 'serviceArea'].includes(key))
    && data.getAll('companyName').length === 1 && data.getAll('hours').length === 1);
  return selectProfile(plan, secret, { companyName: data.get('companyName'), hours: data.get('hours'),
    services: data.getAll('services'), serviceArea: data.getAll('serviceArea') });
}

function variables(plan) {
  return { company_name: plan.companyName, services: plan.services.join(', '),
    business_hours: plan.hours, service_area: plan.serviceArea.join(', ') };
}

class ConfirmationPending extends Error {}

// Keep a single canonical callback. Narrative fields can repeat the number
// from before a correction, including local digits or a formatted country code.
function withoutNumbers(text) {
  return text.normalize('NFKC').replace(/\+?\(?\p{Nd}(?:[\p{Zs}()./–—-]*\p{Nd}){6,}/gu, '[number removed]');
}

// Reuse the gateway's existing minimizer for each text field in isolation.
// The output is a privacy decision only and never supplies provider evidence.
function screenText(text) {
  const screen = extractAnalysis({ call_analysis: { custom_analysis_data: { issue_summary: text } } });
  check(!screen.sensitiveDataMinimized);
}

async function analysis({ event, mapping, bridgedAt }, plan, readConfirmation, timeoutMs) {
  const { call } = event;
  // Retell sends a full post-call object. Project only the reviewed fields.
  // Provider diagnostics, transcripts, links and sentiment never enter storage.
  const data = call.call_analysis.custom_analysis_data;
  exact(data, ['outcome', 'coverage_trigger', 'customer_type', 'urgency', 'sensitive_data_detected',
    'callback_number', 'callback_number_confirmed', 'issue_summary', 'service_address', 'service', 'city_or_zip', 'caller_name']);
  const summary = line(call.call_analysis.call_summary, 160);
  const address = line(data.service_address, 200);
  // Include both additional free-text fields in the existing reporting
  // minimizer. Do not retain a transcript or trust the model to authorize a send.
  // Screen each field separately so unrelated digits across field boundaries
  // cannot concatenate into a false payment-card match.
  for (const text of [summary, address]) screenText(text);
  const report = extractAnalysis(call);
  check(report.configuredAnalysisComplete && !report.sensitiveDataMinimized && report.callbackNumberConfirmed
    && report.callbackNumber && data.sensitive_data_detected === false
    && ['routine', 'urgent'].includes(report.urgency) && servicePattern.test(line(data.service, 48))
    && zipPattern.test(line(data.city_or_zip, 5)) && address.endsWith(' ' + data.city_or_zip));
  const cleaned = withoutNumbers(address);
  check(cleaned.endsWith(' ' + data.city_or_zip) && /\p{L}/u.test(cleaned)
    && !/\p{Nd}/u.test(report.callerName));
  const intake = normalizedIntake({ callbackNumber: report.callbackNumber, serviceAddress: cleaned,
    issue: withoutNumbers(line(report.issueSummary, 240)) });
  let proof;
  try { proof = await bounded(() => readConfirmation(mapping.callKey), timeoutMs); }
  catch { throw new ConfirmationPending(); }
  if (Array.isArray(proof) && !proof.length) throw new ConfirmationPending();
  check(Array.isArray(proof) && proof.length === 1);
  const confirmed = proof[0];
  exact(confirmed, ['admissionKey', 'callbackNumber', 'confirmedAt', 'status']);
  check(confirmed.status === 'final_confirmed' && confirmed.admissionKey === mapping.admissionKey
    && confirmed.callbackNumber === intake.callbackNumber && unixMillis(confirmed.confirmedAt, 'confirmation') >= bridgedAt
    && confirmed.confirmedAt <= event.endTimestamp);

  const fit = !plan.services.includes(data.service) ? 'unsupported_service'
    : !plan.serviceArea.includes(data.city_or_zip) ? 'out_of_area' : 'in_area';
  const urgent = report.urgency === 'urgent';
  const expected = fit === 'in_area' ? (urgent ? 'urgent_potential_job' : 'potential_job') : fit;
  check(report.outcome === expected);
  const action = urgent ? 'urgent_unresolved' : fit === 'in_area' ? 'internal_review' : 'outside_scope';
  return { ...intake, callerName: displayName(report.callerName, 'caller'), callbackConfirmed: true,
    service: data.service, urgency: report.urgency,
    fit, summary: withoutNumbers(summary), action, confirmedAt: confirmed.confirmedAt };
}

function evidenceDigest(secret, event) {
  return keyedDigest(secret, 'demo-event/1', [event.kind, event.common, JSON.stringify(event.facts)]);
}

async function observation(verified, plan, options) {
  const { mapping, event, legRef, bridgedAt } = verified;
  const { keySecret, readConfirmation, timeoutMs } = options;
  const kind = event.event;
  const common = keyedDigest(keySecret, 'demo-pair/1', [mapping.admissionKey, legRef, bridgedAt,
    event.startTimestamp, event.endTimestamp, event.durationMs, event.disconnectionReason]);
  let facts = null;
  let invalid = false;
  try {
    const echoed = event.call.retell_llm_dynamic_variables;
    if (echoed !== undefined) {
      check(echoed && Object.getPrototypeOf(echoed) === Object.prototype);
      for (const [name, value] of Object.entries(variables(plan))) {
        if (Object.hasOwn(echoed, name)) check(echoed[name] === value);
      }
    }
    check((event.call.call_type === undefined || event.call.call_type === 'phone_call')
      && event.durationMs === event.endTimestamp - event.startTimestamp
      && ['user_hangup', 'agent_hangup'].includes(event.disconnectionReason));
    if (kind === 'call_analyzed') {
      facts = JSON.stringify(await analysis(verified, plan, readConfirmation, timeoutMs));
    }
  } catch (error) {
    if (error instanceof ConfirmationPending) throw error;
    invalid = true;
  }
  return { kind, common, facts, digest: evidenceDigest(keySecret, { kind, common, facts }), invalid };
}

function restorePlan(ledger, plans, secret, row, historical = false) {
  const saved = JSON.parse(row.snapshot);
  const source = historical ? saved : plans.find(p => p.route.authorizationId === saved.route.authorizationId);
  const plan = selectProfile(source, secret, saved);
  check(JSON.stringify(plan) === row.snapshot);
  ledger.visit(plan);
  return plan;
}

function verifyPair(secret, plan, mapping, ended, analyzed) {
  const { binding, journeyId, authorizationId } = plan.route;
  check(mapping.journeyId === journeyId && mapping.authorizationId === authorizationId
    && mapping.operationKey === launchOperationKey(secret, binding, journeyId));
  return assemble(secret, mapping, ended, analyzed);
}

function assemble(secret, mapping, ended, analyzed) {
  check(ended.common === analyzed.common && ended.facts === null && analyzed.facts
    && ended.digest === evidenceDigest(secret, ended) && analyzed.digest === evidenceDigest(secret, analyzed));
  const evidenceKey = keyedDigest(secret, 'demo-phone/1', [mapping.admissionKey, ended.digest, analyzed.digest]);
  const { issue, serviceAddress, callbackNumber } = JSON.parse(analyzed.facts);
  return { evidenceKey, report: analyzed.facts,
    payloadDigest: intakeDigest(secret, { issue, serviceAddress, callbackNumber }, evidenceKey) };
}

module.exports = { preparePlan, selectProfile, selectLinkedPlan, restorePlan, verifyPair, fromForm, variables, lineKey,
  observation, assemble, exact,
  evidenceDigest, line, withoutNumbers, companyPattern, hoursPattern, servicePattern, zipPattern, screenText };
