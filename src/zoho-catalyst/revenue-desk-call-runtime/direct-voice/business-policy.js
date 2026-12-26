'use strict';

const { isDeepStrictEqual } = require('node:util');
const { exact, preparePlan, screenText, withoutNumbers } = require('../sales-demo/evidence');
const { check } = require('../sales-demo/ledger');
const { scenarios, validateScenario, excludedServices, demoCompany, demoHours } = require('../sales-demo/visit-scenarios');
const { backendPolicy, configuration } = require('./openai-protocol');

// The plan deliberately has no practice script. When two plumbing presets
// support the same selection they must agree on its entire exclusion list.
function exclusions(services) {
  const matches = Object.keys(scenarios).filter(key => scenarios[key].trade === 'plumbing')
    .map(key => excludedServices(key, services)).filter(list => list !== null);
  check(matches.length && matches.every(list => isDeepStrictEqual(list, matches[0])));
  return matches[0];
}

function checkBusinessText({ companyName, hours }) {
  check(demoCompany(companyName) === companyName && demoHours(hours) === hours);
  for (const text of [companyName, hours]) {
    screenText(text);
    check(withoutNumbers(text) === text.normalize('NFKC'));
  }
  // Only schedule vocabulary belongs in the hours field of a reviewed template.
  const schedule = /^(?:mon(?:day)?|tue(?:sday)?|wed(?:nesday)?|thu(?:rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?|daily|weekdays?|weekends?|to|closed|am|pm|[ecmp][sd]?t)$/i;
  check(hours === demoHours('24/7') || (/\d/.test(hours)
    && hours.split(/[0-9 .,:–-]+/).every(word => !word || schedule.test(word))));
}

// Preflight only the submitted demo wording and service selection. A valid
// setup still needs an independent assignment and approved business plan.
function supportsSetup(visit) {
  if (!validateScenario(visit) || scenarios[visit.preset].trade !== 'plumbing') return false;
  try {
    checkBusinessText(visit);
    exclusions(visit.services);
    return true;
  } catch { return false; }
}

function businessData(plan) {
  const { companyName, hours, services, serviceArea, route } = plan;
  check((plan.trade ?? 'plumbing') === 'plumbing' && route.purpose === 'synthetic_demo_qa'
    && route.binding.environment === 'development' && route.binding.profile === 'sales_demo_v04');
  checkBusinessText(plan);

  // Mirror prepareIntake().qualify's outcomes. The server still decides fit,
  // urgency and next action, and the session has no authority to perform them.
  return JSON.stringify({ residentialPlumbingDemoV1: {
    companyName, hours, services, serviceArea, excludedServices: exclusions(services),
    handling: {
      urgent: 'urgent_unresolved', unsupported_service: 'outside_scope', out_of_area: 'outside_scope',
      in_area: { callback: 'internal_review', information: 'no_callback', none: 'no_callback' },
      callbackConfirmationRequired: true, externalActions: [],
      promises: { price: false, dispatch: false, arrivalTime: false, booking: false, callback: false },
    },
  } });
}

// Compile once from the exact approved selection before the host fingerprints
// the session. Only this data projection reaches either private instruction set.
function prepareBusinessPolicy({ source, selected, keySecret, policy: template, mode }) {
  if (selected !== undefined) exact(selected, ['companyName', 'hours', 'services', 'serviceArea']);
  const plan = preparePlan(source, keySecret, selected);
  const data = businessData(plan);
  const terms = backendPolicy(template);
  exact(template, ['enabled', 'instructions', 'voice', 'backendModel', 'backendInstructions', ...Object.keys(terms)]);
  check(!terms.backendServiceTier || mode === 'qualification');
  const { enabled, instructions, voice, backendModel, backendInstructions } = template;
  function bind(text) {
    check(typeof text === 'string' && text.trim() && !text.includes('"residentialPlumbingDemoV1"'));
    return text + '\n\n' + data;
  }
  const policy = Object.freeze({ enabled, instructions: bind(instructions), voice, backendModel,
    backendInstructions: bind(backendInstructions), ...terms });
  configuration(policy);
  return Object.freeze({ plan, policy });
}

module.exports = { prepareBusinessPolicy, supportsSetup };
