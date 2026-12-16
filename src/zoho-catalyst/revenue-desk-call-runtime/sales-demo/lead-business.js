'use strict';

const { types } = require('node:util');
const { check } = require('./ledger');
const { companyPattern, hoursPattern, zipPattern } = require('./evidence');
const { scenarios, validateScenario } = require('./visit-scenarios');

// Approved projection only. Hours and services are proposed Lead mappings,
// not evidence that the sandbox has those fields or allows a write.
const mapping = { companyName: 'Company', primaryServiceArea: 'Primary_Service_Area',
  hours: 'Normal_Business_Hours', services: 'Services_Handled' };

// CRM conversion and Form 2 keep the original picklist values. Only the
// rehearsal projection translates exact matches into its smaller vocabulary.
const demoNames = new Map([['Drain Cleaning', 'Drains'], ['Water Heaters', 'Water heaters'],
  ['Fixtures & Faucets', 'Fixtures']]);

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
  const codes = primaryServiceArea.split(',').map(code => code.trim());
  const coverage = codes.length <= 32 && codes.every(code => zipPattern.test(code))
    && new Set(codes).size === codes.length;
  const services = (source.Services_Handled ?? []).map(name => demoNames.get(name) ?? name);
  const matches = Object.keys(scenarios).filter(preset => validateScenario({ preset, services }));
  // A scenario only labels an unambiguous match. Never fill missing business
  // information with fictional examples, or extract ZIPs from free-form prose.
  return Object.freeze({
    companyName: companyName.length <= 96 && companyPattern.test(companyName)
      && /^[\p{L}\d][\p{L}\p{M}\d .&'’-]*$/u.test(companyName) ? companyName : '',
    hours: hours.length <= 120 && /^[\p{L}\d]/u.test(hours) && hoursPattern.test(hours) ? hours : '',
    services: matches.length ? services.join(', ') : '',
    serviceArea: coverage ? codes.join(', ') : '',
    preset: matches.length === 1 ? matches[0] : '',
  });
}

module.exports = { leadReview, businessPatch, leadDefaults };
