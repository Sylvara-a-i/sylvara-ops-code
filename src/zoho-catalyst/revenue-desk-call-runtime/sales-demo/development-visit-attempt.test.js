'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { visitAttempts } = require('./development-visit-attempt');

const job = (job_id, fields) => ({ getJobDetails: () => ({ job_id, ...fields }) });
const a = ['a'.repeat(64), 'b'.repeat(64)];
const b = ['c'.repeat(64), 'd'.repeat(64)];

test('the scheduler ID is spent before loading settings, including concurrent and retried wrappers', () => {
  const begin = visitAttempts();
  for (const id of [null, undefined, 1, '', '0', '01', '1'.repeat(31), 'x']) assert.throws(() => begin(job(id)));
  const first = begin(job('1'));
  assert.throws(() => begin(job('1')));
  assert.throws(() => begin(job('2', { retried_count: 1 })));
  assert.throws(() => begin(job('2')));
  assert.throws(() => begin(job('3', { parent_job_id: '1' })));
  first(...a, 100, 1);
  assert.throws(() => first(...b, 200, 100));
  begin(job('4', { parent_job_id: '4', retried_count: 0 }))(...b, 200, 100);
});

test('a delayed or partially matching visit cannot consume a replacement revision or visit key', () => {
  const begin = visitAttempts();
  const delayed = begin(job('2'));
  begin(job('1'))(...a, 100, 1);
  assert.throws(() => delayed(...a, 100, 3));
  assert.throws(() => begin(job('3'))(a[0], b[1], 100, 4));
  assert.throws(() => begin(job('4'))(b[0], a[1], 100, 5));
  begin(job('5'))(...b, 200, 6);
  assert.throws(() => begin(job('1')));
});

test('changed invocations are held before binding a visit, and timing failures consume both pins', () => {
  for (const [end, now] of [[100, 100], [100, 101], [NaN, 1], [100, 0], [100, undefined]]) {
    const begin = visitAttempts();
    const details = job('1');
    const take = begin(details);
    details.getJobDetails = job('2').getJobDetails;
    assert.throws(() => take(...a, 100, 1));
    assert.throws(() => begin(job('3'))(...a, end, now));
    assert.throws(() => begin(job('4'))(...a, 100, 1));
    begin(job('5'))(...b, 200, 101);
  }
});

test('capacity exhaustion never evicts a spent identity or shares state across worker roles', () => {
  const begin = visitAttempts();
  for (let i = 1; i <= 4096; i++) begin(job(String(i)));
  assert.throws(() => begin(job('4097')));
  assert.throws(() => begin(job('1')));
  visitAttempts()(job('1'))(...a, 100, 1);
});
