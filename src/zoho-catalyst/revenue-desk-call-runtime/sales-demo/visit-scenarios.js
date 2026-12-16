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

module.exports = { scenarios, validateScenario };
