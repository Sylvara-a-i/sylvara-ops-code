'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { runInNewContext } = require('node:vm');
const { leadReview, businessPatch, leadDefaults } = require('./lead-business');
const { configuration } = require('./visit-journal');
const { companyPattern, hoursPattern, zipPattern } = require('./evidence');
const { validateScenario, demoCompany, demoHours, demoArea } = require('./visit-scenarios');

const empty = { Company: 'Sample & Co', Primary_Service_Area: null, Normal_Business_Hours: null, Services_Handled: null };
const saved = { ...empty, Primary_Service_Area: '00010,00011', Normal_Business_Hours: 'Mon-Fri 8 AM-5 PM CT',
  Services_Handled: ['Drains', 'Fixtures'] };

test('review blanks stay blank and ordinary confirmation creates no changes', () => {
  assert.deepEqual(leadReview(empty), { companyName: empty.Company, primaryServiceArea: '', hours: '', services: '' });
  assert.deepEqual(leadDefaults(empty), { companyName: empty.Company, hours: '', services: '', serviceArea: '', preset: '' });
  assert.deepEqual(leadReview(saved), { companyName: saved.Company, primaryServiceArea: saved.Primary_Service_Area,
    hours: saved.Normal_Business_Hours, services: 'Drains, Fixtures' });
  for (const source of [empty, saved, { ...empty, Services_Handled: [] }]) {
    assert.deepEqual(businessPatch(source, leadReview(source)), {});
  }
});

test('a correction produces only changed CRM fields and preserves the typed service list', () => {
  const reviewed = leadReview(saved);
  const change = businessPatch(saved, { ...reviewed, companyName: 'Sample Air', services: 'Cooling,Heating' });
  assert.deepEqual(change, { Company: 'Sample Air', Services_Handled: ['Cooling', 'Heating'] });
  assert.ok(Object.isFrozen(change) && Object.isFrozen(change.Services_Handled));
  assert.deepEqual(businessPatch(empty, { ...leadReview(empty), primaryServiceArea: 'Sample County', hours: '24/7' }),
    { Primary_Service_Area: 'Sample County', Normal_Business_Hours: '24/7' });
  assert.deepEqual(businessPatch(saved, { ...reviewed, services: 'Drains,Fixtures' }), {});
  assert.deepEqual(businessPatch(saved, { ...reviewed, services: 'Fixtures, Drains' }), {});
  for (const name of Object.keys(reviewed)) assert.throws(() => businessPatch(saved, { ...reviewed, [name]: '' }));
});

test('the private projection rejects missing, inherited, hidden, accessor and additional fields', () => {
  for (const [input, read] of [[saved, leadReview], [leadReview(saved), value => businessPatch(saved, value)]]) {
    const missing = { ...input };
    delete missing[Object.keys(missing)[0]];
    for (const invalid of [missing, { ...input, Email: '' }, Object.assign(Object.create({ Mobile: '' }), input),
      Object.create(input), new Proxy(input, {}), Object.defineProperty({ ...input }, 'id', { value: '' }),
      Object.defineProperty({ ...input }, Object.keys(input)[0], { get: () => 'Changed' })]) {
      assert.throws(() => read(invalid));
    }
  }
  for (const list of [new Array(1), Object.assign(['Drains'], { unrelated: true }), ['Drains, Fixtures'],
    ['Drains', 'Drains'], [null], [''], 'Drains']) assert.throws(() => leadReview({ ...saved, Services_Handled: list }));
});

test('the single-line limits apply to both the source and corrections without truncation', () => {
  const atLimit = { Company: 'A'.repeat(200), Primary_Service_Area: 'B'.repeat(2000),
    Normal_Business_Hours: 'C'.repeat(120), Services_Handled: ['D'.repeat(255)] };
  assert.deepEqual(businessPatch(empty, leadReview(atLimit)), atLimit);
  for (const [name, value] of Object.entries(leadReview(atLimit))) {
    assert.throws(() => businessPatch(empty, { ...leadReview(empty), [name]: value + 'X' }));
  }
  for (const invalid of ['Sample\nCounty', 'Sample\r', 'Sample\tCounty', 'A\u202eB', 'A\u2028B', ' Untrimmed',
    '<script>', '\ufffd', undefined, 123]) {
    assert.throws(() => leadReview({ ...saved, Primary_Service_Area: invalid }));
    assert.throws(() => businessPatch(saved, { ...leadReview(saved), hours: invalid }));
  }
  for (const services of ['Drains, ,Fixtures', 'One,One', 'One,', 'A'.repeat(253) + ',B']) {
    assert.throws(() => businessPatch(saved, { ...leadReview(saved), services }));
  }
  assert.throws(() => leadReview({ ...saved, Company: '' }));
});

test('demo defaults pass the actual visit validators without inventing extra services', () => {
  for (const [service, preset] of [['Drains', 'drain'], ['Water heaters', 'heater'], ['Cooling', 'cooling'],
    ['Garage doors', 'garage']]) {
    const defaults = leadDefaults({ ...saved, Services_Handled: [service] });
    assert.deepEqual(defaults, { companyName: saved.Company, hours: saved.Normal_Business_Hours,
      serviceArea: '00010, 00011', services: service, preset });
    assert.ok(validateScenario(configuration(defaults)));
  }
});

test('Account service labels are translated for the demo only, preserving multiple possible scenarios', () => {
  const source = { ...saved, Services_Handled: ['Drain Cleaning', 'Fixtures & Faucets'] };
  assert.equal(leadDefaults(source).services, 'Drains, Fixtures');
  assert.equal(leadDefaults(source).preset, 'drain');
  source.Services_Handled.push('Water Heaters');
  assert.equal(leadDefaults(source).services, 'Drains, Fixtures, Water heaters');
  assert.equal(leadDefaults(source).preset, '');
  assert.equal(leadReview(source).services, 'Drain Cleaning, Fixtures & Faucets, Water Heaters');
  assert.deepEqual(businessPatch(source, leadReview(source)), {});
  assert.equal(leadDefaults({ ...saved, Services_Handled: ['Drains', 'Water Heaters'] }).services, 'Drains, Water heaters');
});

test('all CRM plumbing combinations keep exact practice services and leave the complete selection on the Lead', () => {
  const services = ['Drain Cleaning', 'Water Heaters', 'Fixtures & Faucets', 'Sewer Service',
    'Leak or Pipe Repair', 'Sump Pumps', 'Gas Line Service', 'Commercial Plumbing', 'Other'];
  for (let mask = 0; mask < 2 ** services.length; mask++) {
    const selected = services.filter((_, i) => (mask & (1 << i)) !== 0);
    const original = [...selected];
    const fields = { ...saved, Services_Handled: selected };
    const defaults = leadDefaults(fields);
    const scenario = mask & 3;
    const available = ['Drains', 'Water heaters', 'Fixtures'].filter((_, i) => mask & (1 << i));
    const excluded = selected.filter(s => !services.slice(0, 3).includes(s));
    assert.equal(defaults.services, scenario ? available.join(', ') : '');
    assert.equal(defaults.preset, ['', 'drain', 'heater', ''][scenario]);
    assert.equal(defaults.crmOnlyServices, scenario && excluded.length ? excluded.join(', ') : undefined);
    assert.deepEqual(businessPatch(fields, leadReview(fields)), {});
    assert.deepEqual(fields.Services_Handled, original);
    if (scenario) assert.ok(validateScenario(configuration({ ...defaults, preset: scenario === 2 ? 'heater' : 'drain' })));
  }
  for (const extra of ['Drain cleaning', 'Sewer', 'Garage doors', 'Cooling', 'Drains']) {
    const defaults = leadDefaults({ ...saved, Services_Handled: ['Drain Cleaning', extra] });
    assert.equal(defaults.services, '');
    assert.equal(defaults.preset, '');
    assert.equal(defaults.crmOnlyServices, undefined);
  }
});

test('demo wording preserves the exact business facts for review and CRM corrections', () => {
  const source = { ...saved, Company: 'Sample (North), LLC', Normal_Business_Hours: '24/7',
    Primary_Service_Area: '00010; 00011 00012,00013' };
  const review = leadReview(source);
  const defaults = leadDefaults(source);
  assert.deepEqual(defaults, { companyName: 'Sample North LLC', hours: '24 hours a day, 7 days a week',
    serviceArea: '00010, 00011, 00012, 00013', services: 'Drains, Fixtures', preset: 'drain' });
  const visit = configuration(defaults);
  assert.ok(validateScenario(visit) && companyPattern.test(visit.companyName) && hoursPattern.test(visit.hours)
    && visit.serviceArea.every(code => zipPattern.test(code)));
  assert.deepEqual(businessPatch(source, review), {});
  assert.deepEqual(businessPatch(saved, review), { Company: source.Company,
    Normal_Business_Hours: source.Normal_Business_Hours, Primary_Service_Area: source.Primary_Service_Area });
});

test('the standalone tablet helpers agree with server validation and never truncate or guess', () => {
  for (const [format, input, expected, bad] of [
    [demoCompany, 'Sample, Inc. (West)', 'Sample Inc. West',
      ['Sample,, LLC', 'Sample (North', 'Sample ()', 'Sample ((West))', '1,000 Drains', 'A'.repeat(97)]],
    [demoHours, '24/7', '24 hours a day, 7 days a week', ['Mon/Wed', '24/7 except Sundays', 'A'.repeat(121)]],
    [demoArea, '00010 ; 00011', '00010, 00011', ['Near 00010', '00010-00011', '00010,,00011', '00010;00010']],
  ]) {
    const preview = runInNewContext('(' + format.toString() + ')');
    for (const fn of [format, preview]) {
      assert.equal(fn(input), expected);
      assert.equal(fn(expected), expected);
      for (const value of [...bad, null, 123, [input], ' ' + input, input + ' ', input + '\n', input + '\u202e']) {
        assert.equal(fn(value), '');
      }
    }
  }
});

test('prose, ambiguous trades and incompatible display values remain reviewable but never become defaults', () => {
  for (const services of [['Cooling', 'Drains'], ['Fixtures'], ['Other'], ['drains']]) {
    const fields = { ...saved, Company: 'Sample/Other', Primary_Service_Area: 'Near 00010',
      Normal_Business_Hours: 'Mon/Wed', Services_Handled: services };
    assert.deepEqual(businessPatch(fields, leadReview(fields)), {});
    assert.deepEqual(leadDefaults(fields), { companyName: '', hours: '', services: '', serviceArea: '', preset: '' });
  }
  for (const area of ['00010, 00010', '00010,', '00010-1234', Array.from({ length: 33 }, (_, i) => 10000 + i).join(',')]) {
    assert.equal(leadDefaults({ ...saved, Primary_Service_Area: area }).serviceArea, '');
  }
  assert.equal(leadDefaults({ ...saved, Company: 'A'.repeat(97) }).companyName, '');
  assert.equal(leadDefaults({ ...saved, Normal_Business_Hours: '-Friday' }).hours, '');
});
