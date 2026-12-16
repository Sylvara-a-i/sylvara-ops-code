'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const test = require('node:test');
const { runInNewContext } = require('node:vm');

const script = readFileSync(join(__dirname, '../client-scripts/prepare_demo_leads.js'), 'utf8');
const id = '1010101010';
const other = '2020202020';
const url = '/crm/v8/Leads/' + id;
const lead = {
  id, Modified_Time: '2026-01-01T12:00:00+00:00', Last_Name: 'Fixture RD277',
  Company: 'Example Plumbing', Normal_Business_Hours: 'Mon-Fri 8 AM-5 PM',
  Services_Handled: ['Drain Cleaning'], Primary_Service_Area: '00010',
  Entry_Offer: null, Free_Test_Contact_Consent: false, Intake_Submission_ID: null, Converted__s: false,
};
const modified = '2026-01-01T12:00:01+00:00';
const initial = [lead.Company, lead.Normal_Business_Hours, lead.Services_Handled, lead.Primary_Service_Area];
const changed = [lead.Company, '24/7', ['Water Heaters', 'Drain Cleaning'], lead.Primary_Service_Area];

async function run({ page, row, answers = changed, confirm = true, drift, after, failure, bound = true, switched } = {}) {
  const events = [], messages = [], reads = [], writes = [];
  const context = { module: 'Leads', record_id: id, ...page };
  let inputs, current = { ...lead, ...row };
  const Client = {
    getInput(fields) {
      events.push('review');
      inputs = structuredClone(fields);
      return structuredClone(answers);
    },
    showConfirmation() {
      events.push('confirm');
      if (switched) context.record_id = other;
      return confirm;
    },
    showMessage(text, options) { messages.push({ text, type: options.type }); },
  };
  const zrc = {
    async get(path) {
      events.push('get');
      reads.push(path);
      const changes = writes.length ? after : reads.length > 1 ? drift : {};
      return { status: 200, data: { data: [structuredClone({ ...current, ...changes })] } };
    },
    async put(path, body, config) {
      events.push('put');
      writes.push(structuredClone({ path, body, config }));
      if (failure === 'conflict') return { status: 412, data: { code: 'ALREADY_MODIFIED' } };
      current = { ...current, ...body.data[0], Modified_Time: modified };
      if (failure === 'lost') throw new Error('synthetic private response');
      const details = { id: failure === 'wrong' ? other : id, Modified_Time: modified };
      return { status: 200, data: { data: [{ status: 'success', code: 'SUCCESS', details }] } };
    },
  };
  await runInNewContext(bound ? script.replaceAll('{{DEMO_LEAD_ID}}', id) : script, {
    $Page: context, ZDK: { Client }, zrc,
  }, { timeout: 1000 });
  for (const path of reads) {
    assert.equal(path.split('?')[0], url);
    const query = new URLSearchParams(path.split('?')[1]);
    assert.deepEqual([...query.keys()], ['fields']);
    assert.deepEqual(query.get('fields').split(',').sort(), Object.keys(lead).filter(key => key !== 'id').sort());
  }
  assert.doesNotMatch(JSON.stringify(messages), /synthetic private response|1010101010|2020202020/);
  return { events, inputs, reads, writes, result: messages.at(-1)?.type };
}

test('the reviewed fixture and Leads detail context are required before reading', async () => {
  for (const options of [{ bound: false }, { page: { record_id: other } }, { page: { module: 'Deals' } }]) {
    const { events, result } = await run(options);
    assert.deepEqual(events, []);
    assert.equal(result, 'error');
  }
});

test('prefill uses only the selected business facts and unchanged answers never write', async () => {
  const blank = { Normal_Business_Hours: null, Services_Handled: null, Primary_Service_Area: null };
  for (const options of [{ answers: initial }, { row: blank, answers: [lead.Company, '', [], ''] }]) {
    const { inputs, events, writes, result } = await run(options);
    assert.deepEqual(inputs.map(input => input.default_value), options.answers);
    assert.equal(inputs[2].type, 'multiselectpicklist');
    assert.deepEqual(events, ['get', 'review', 'get']);
    assert.deepEqual(writes, []);
    assert.equal(result, 'success');
  }
});

test('confirmed edits persist only the changed fields on the original version and require readback', async () => {
  const { events, writes, result } = await run();
  assert.deepEqual(events, ['get', 'review', 'confirm', 'get', 'put', 'get']);
  assert.deepEqual(writes, [{ path: url, body: {
    data: [{ id, Normal_Business_Hours: '24/7', Services_Handled: ['Drain Cleaning', 'Water Heaters'] }],
    trigger: [], skip_feature_execution: [{ name: 'cadences' }],
  }, config: { headers: { 'If-Unmodified-Since': lead.Modified_Time } } }]);
  assert.equal(result, 'success');
});

test('canceled or invalid answers never change the Lead', async () => {
  for (const options of [{ answers: null }, { confirm: false }, { confirm: 'true' },
    { answers: initial.with(1, 'a'.repeat(121)) }, { answers: initial.with(0, 'a'.repeat(201)) },
    { answers: initial.with(3, 'a'.repeat(2001)) }, { row: { $converted: true } },
    ...initial.map((_, index) => ({ answers: initial.with(index, index === 2 ? [] : '') })),
    { answers: initial.with(2, ['Unknown service']) }, { answers: initial.with(2, ['Drain Cleaning', 'Drain Cleaning']) }]) {
    const { writes, result } = await run(options);
    assert.deepEqual(writes, []);
    assert.notEqual(result, 'success');
  }
});

test('wrong identity, prior participation or drift before saving blocks the update', async () => {
  assert.deepEqual((await run({ switched: true })).events, ['get', 'review', 'confirm']);
  for (const row of [{ id: other }, { Last_Name: 'Different' }, { Converted__s: true },
    { Free_Test_Contact_Consent: true }, { Entry_Offer: 'Other' }, { Intake_Submission_ID: 'existing' },
    { Modified_Time: modified }, { Company: 'Changed' }]) {
    const { writes, result } = await run({ drift: row });
    assert.deepEqual(writes, []);
    assert.equal(result, 'error');
  }
});

test('conflicts, lost replies, wrong receipts or mismatched rereads cannot succeed or retry', async () => {
  for (const options of [{ failure: 'lost' }, { failure: 'conflict' }, { failure: 'wrong' },
    { after: { id: other } }, { after: { Modified_Time: lead.Modified_Time } },
    { after: { Normal_Business_Hours: lead.Normal_Business_Hours } }, { after: { Company: 'Changed' } }]) {
    const { writes, result } = await run(options);
    assert.equal(writes.length, 1);
    assert.equal(result, 'error');
  }
});
