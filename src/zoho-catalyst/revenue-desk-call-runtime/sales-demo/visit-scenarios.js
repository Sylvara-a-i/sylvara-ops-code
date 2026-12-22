'use strict';

// A preset selects fictional practice material. It never grants a caller,
// telephone line, company configuration or delivery destination.
const scenarios = Object.freeze({
  drain: { label: 'Slow drain', company: 'Harbor Plumbing', trade: 'plumbing',
    required: 'Drains', extra: 'Fixtures', optional: 'Water heaters',
    issue: 'The kitchen sink drains slowly. Could someone call me back?' },
  heater: { label: 'Water heater leak', company: 'Harbor Plumbing', trade: 'plumbing',
    required: 'Water heaters', extra: 'Fixtures', optional: 'Drains',
    issue: 'My water heater has a slow drip. Could someone call me back?' },
  cooling: { label: 'No cooling', company: 'Meadow Heating & Air', trade: 'hvac',
    required: 'Cooling', extra: 'Heating',
    issue: 'My air conditioner runs but the house stays warm. Could someone call me back?' },
  garage: { label: 'Noisy garage door', company: 'Grove Garage Doors', trade: 'garage_door',
    required: 'Garage doors', extra: 'Springs',
    issue: 'My garage door makes a noise as it opens. Could someone call me back?' },
});
for (const row of Object.values(scenarios)) Object.freeze(row);

function validateScenario({ preset, services }) {
  if (typeof preset !== 'string' || !Object.hasOwn(scenarios, preset) || !Array.isArray(services)) return false;
  const { required, extra, optional } = scenarios[preset];
  return services.includes(required) && new Set(services).size === services.length
    && services.every(item => item === required || item === extra || (optional !== undefined && item === optional));
}

// Report only the complement of the supported practice catalog. An invalid
// selection must remain distinct from a valid selection with no exclusions.
function excludedServices(preset, services) {
  if (!validateScenario({ preset, services })) return null;
  const { required, extra, optional } = scenarios[preset];
  return [required, extra, optional].filter(item => item !== undefined && !services.includes(item)).sort();
}

// Demo wording only. Keep these helpers self-contained so the tablet
// preview can use the same code as the independent server checks.
function demoCompany(value) {
  const spokenName = /^[\p{L}\d][\p{L}\p{M}\d .&'’-]*$/u;
  if (typeof value !== 'string' || value.length > 200 || value !== value.trim()) return '';
  if (spokenName.test(value)) return value.length <= 96 ? value : '';
  // Separate words without dropping legal suffixes or parenthetical names.
  // Unbalanced/nested groups, empty segments and numeric commas are ambiguous.
  if (!/^[\p{L}\d][\p{L}\p{M}\d .,()&'’-]*$/u.test(value) || /\d,\d/.test(value)) return '';
  const words = value.replace(/\(([\p{L}\d][\p{L}\p{M}\d .&'’-]*)\)/gu, ' $1 ');
  const parts = words.split(',').map(part => part.trim());
  if (!parts.every(part => spokenName.test(part))) return '';
  const name = parts.join(' ').replace(/ +/g, ' ');
  return name.length <= 96 ? name : '';
}

function demoHours(value) {
  if (value === '24/7') return '24 hours a day, 7 days a week';
  return typeof value === 'string' && value.length <= 120 && value === value.trim()
    && /^[\p{L}\d][\p{L}\d .,:–-]*$/u.test(value) ? value : '';
}

function demoArea(value) {
  if (typeof value !== 'string' || value.length > 2000 || value !== value.trim() || !/^[\d ,;]+$/.test(value)) return '';
  const codes = value.split(/ *[,;] *| +/);
  return codes.length <= 32 && codes.every(code => /^\d{5}$/.test(code))
    && new Set(codes).size === codes.length ? codes.join(', ') : '';
}

module.exports = { scenarios, validateScenario, excludedServices, demoCompany, demoHours, demoArea };
