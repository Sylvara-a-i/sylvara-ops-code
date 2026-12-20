'use strict';

const { types } = require('node:util');
const { check } = require('./ledger');
const { scenarios, validateScenario, demoCompany, demoHours, demoArea } = require('./visit-scenarios');

// Approved projection only. Hours and services are proposed Lead mappings,
// not evidence that the sandbox has those fields or allows a write.
const mapping = { companyName: 'Company', primaryServiceArea: 'Primary_Service_Area',
  hours: 'Normal_Business_Hours', services: 'Services_Handled' };

// Only an exact CRM plumbing selection can be narrowed for practice.
// Null labels stay visible to the operator but never enter a call script.
// An unfamiliar label or a different trade must not be silently filtered.
const demoNames = new Map([['Drain Cleaning', 'Drains'], ['Water Heaters', 'Water heaters'],
  ['Fixtures & Faucets', 'Fixtures'], ['Sewer Service', null], ['Leak or Pipe Repair', null],
  ['Sump Pumps', null], ['Gas Line Service', null], ['Commercial Plumbing', null], ['Other', null]]);

function exact(value, names) {
  check(value && !types.isProxy(value) && Object.getPrototypeOf(value) === Object.prototype
    && Reflect.ownKeys(value).length === names.length && names.every(name => {
      const field = Object.getOwnPropertyDescriptor(value, name);
      return field?.enumerable && Object.hasOwn(field, 'value');
    }));
}

function text(value, maximum) {
  check(typeof value === 'string' && value.length <= 2 * maximum && value === value.trim() && [...value].length <= maximum
    && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\ufffd<>]/u.test(value));
  return value;
}

function renderServices(values) {
  if (values === null) return '';
  check(!types.isProxy(values) && Array.isArray(values) && Object.getPrototypeOf(values) === Array.prototype
    && values.length <= 255 && Reflect.ownKeys(values).length === values.length + 1);
  const selected = [];
  for (let i = 0; i < values.length; i++) {
    const item = Object.getOwnPropertyDescriptor(values, i);
    check(item?.enumerable && Object.hasOwn(item, 'value'));
    const name = text(item.value, 255);
    // One service must round-trip as one value through the comma-separated control.
    check(name && !name.includes(',') && !selected.includes(name));
    selected.push(name);
  }
  return text(selected.join(', '), 255);
}

function leadReview(source) {
  exact(source, Object.values(mapping));
  const { Company, Primary_Service_Area, Normal_Business_Hours, Services_Handled } = source;
  check(Company);
  return Object.freeze({
    companyName: text(Company, 200),
    primaryServiceArea: Primary_Service_Area === null ? '' : text(Primary_Service_Area, 2000),
    hours: Normal_Business_Hours === null ? '' : text(Normal_Business_Hours, 120),
    services: renderServices(Services_Handled),
  });
}

function businessPatch(source, review) {
  const previous = leadReview(source);
  exact(review, Object.keys(mapping));
  const services = text(review.services, 255);
  const selected = services ? services.split(',').map(name => name.trim()) : [];
  const next = { companyName: text(review.companyName, 200), primaryServiceArea: text(review.primaryServiceArea, 2000),
    hours: text(review.hours, 120), services: renderServices(selected) };
  const patch = {};
  for (const [name, field] of Object.entries(mapping)) {
    if (next[name] === previous[name]) continue;
    // A multi-select can be rendered in layout order rather than record order.
    if (name === 'services' && selected.length === source.Services_Handled?.length
      && selected.every(item => source.Services_Handled.includes(item))) continue;
    check(next[name] !== '');
    patch[field] = name === 'services' ? Object.freeze(selected) : next[name];
  }
  return Object.freeze(patch);
}

function leadDefaults(source) {
  const { companyName, primaryServiceArea, hours } = leadReview(source);
  const saved = source.Services_Handled ?? [];
  const plumbing = saved.every(name => demoNames.has(name));
  const services = plumbing ? saved.map(name => demoNames.get(name)).filter(Boolean)
    : saved.map(name => demoNames.get(name) ?? name);
  const matches = Object.keys(scenarios).filter(preset => validateScenario({ preset, services }));
  const omitted = plumbing && matches.length ? saved.filter(name => demoNames.get(name) === null) : [];
  // A scenario only labels an unambiguous match. Never fill missing business
  // information with fictional examples, or extract ZIPs from free-form prose.
  return Object.freeze({
    companyName: demoCompany(companyName),
    hours: demoHours(hours),
    services: matches.length ? services.join(', ') : '',
    ...(omitted.length ? { crmOnlyServices: omitted.join(', ') } : {}),
    serviceArea: demoArea(primaryServiceArea),
    preset: matches.length === 1 ? matches[0] : '',
  });
}

module.exports = { leadReview, businessPatch, leadDefaults };
