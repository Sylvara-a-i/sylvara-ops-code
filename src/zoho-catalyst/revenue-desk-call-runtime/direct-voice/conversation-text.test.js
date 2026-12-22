'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { minimizeConversation } = require('./conversation-text');

const hidden = '[details withheld]';
const caller = text => ({ speaker: 'caller', text });
const assistant = text => ({ speaker: 'assistant', text });
const issue = 'The kitchen sink is leaking.';

test('retains the order and useful repair details without changing source rows', () => {
  const rows = [caller('  Ｔhe  kitchen sink is leaking. '), assistant('Is the water off?'),
    caller("No, it's still dripping."), assistant('Do you need a plumber today?')];
  const before = structuredClone(rows);
  const result = minimizeConversation(rows);
  assert.deepEqual(result, [issue, 'Is the water off?', "No, it's still dripping.", 'Do you need a plumber today?']);
  assert.ok(Object.isFrozen(result));
  assert.deepEqual(rows, before);
});

test('withholds contact turns, corrections and agent readbacks while keeping the issue', () => {
  const rows = [assistant('Your name?'), caller('Example'), assistant('Example, correct?'),
    caller('Actually Sample'), assistant('Service address?'), caller('Unit six'),
    assistant('On Sample Road?'), caller('Correction, Sample Way'), caller('test@example.invalid'),
    assistant('Call back at ５５５?'), caller('That ends in seven.'), caller(issue)];
  assert.deepEqual(minimizeConversation(rows), [...Array(rows.length - 1).fill(hidden), issue]);
});

test('numeric fragments and spoken digits never survive a speaker change', () => {
  const pieces = [caller('five five'), assistant('five?'), caller('oh'), assistant('０'),
    caller('the last digit is three'), assistant('Thanks.'), caller('My drain is clogged.')];
  assert.deepEqual(minimizeConversation(pieces), [hidden, hidden, hidden, hidden, hidden, 'Thanks.', 'My drain is clogged.']);
});

test('masked contact fragments and readable turns survive a second review unchanged', () => {
  const rows = [assistant('Street name?'), caller('On Main'), assistant('Main Line?'), caller(issue)];
  const result = minimizeConversation(rows);
  assert.deepEqual(result, [hidden, hidden, hidden, issue]);
  const projected = rows.map(({ speaker }, i) => ({ speaker, text: result[i] }));
  assert.deepEqual(minimizeConversation(projected), result);
  for (const row of projected) assert.deepEqual(minimizeConversation([row]), [row.text]);
});

test('sensitive or confidential facts withhold the whole conversation in either direction', () => {
  for (const speaker of [caller, assistant]) {
    for (const label of ['bank routing', 'medical', 'driver’s license', 'my child', 'passport',
      'insurance', 'confidential', 'tax', 'a security PIN', 'key under the mat', 'do not record',
      'withdraw my consent', 'coordinates', 'state ID', 'fingerprint', 'security codes']) {
      assert.equal(minimizeConversation([caller(issue), speaker(label)]), null);
    }
  }
});

test('explicit transcription and consent refusals withhold all turns, even across interruptions', () => {
  for (const fragments of [
    [caller('Please do not transcribe this.')],
    [caller('Don’t transcribe this call.')],
    [caller('Stop transcribing.')],
    [caller('Stop the transcription.')],
    [caller('No transcript please.')],
    [caller("I don't want this transcribed.")],
    [caller("I don't consent.")],
    [caller('I do not give my consent.')],
    [caller('I no longer consent.')],
    [caller('I refuse consent.')],
    [caller('Do not trans'), assistant('Okay.'), caller('cribe this.')],
    [caller('I don'), assistant('Yes?'), caller('’t con'), assistant('Sorry.'), caller('sent.')],
  ]) assert.equal(minimizeConversation([caller(issue), assistant('Is the water off?'), ...fragments]), null);
  assert.deepEqual(minimizeConversation([caller('Please stop the leak.')]), ['Please stop the leak.']);
});

test('detects prohibited labels, access instructions and long numbers split between turns', () => {
  for (const fragments of [
    [caller('credit'), assistant('card')],
    [caller('pass'), assistant('Okay.'), caller('word')],
    [assistant('gate'), caller('Yes'), assistant('code')],
    [caller('lock'), assistant('box combination')],
    [caller('social sec'), assistant('urity')],
    [assistant('a pay'), caller('ment')],
    [caller('1'.repeat(8)), assistant('2'.repeat(8))],
    [caller('one '.repeat(8)), assistant('Okay.'), caller('two '.repeat(8))],
  ]) assert.equal(minimizeConversation([caller(issue), ...fragments]), null);
});

test('rejects unsafe controls, malformed turns and unknown roles without evaluating getters', () => {
  for (const text of ['\n', '\t', '\0', '\u202e', '\u200b', '\ud800', '\ufffd', '\u2028', '\ufe0f']) {
    assert.equal(minimizeConversation([caller(issue + text)]), null);
  }
  for (const rows of [null, {}, [], new Array(1), [null], [caller('')], [caller(' ')], [caller(4)],
    [{ speaker: 'other', text: issue }],
    [{ ...caller(issue), extra: 'ignored' }], [{ speaker: 'caller', get text() { assert.fail(); } }]]) {
    assert.equal(minimizeConversation(rows), null);
  }
});

test('limits apply to turn count and total UTF-8 bytes before and after normalization', () => {
  assert.equal(minimizeConversation(Array(256).fill(caller(issue))).length, 256);
  assert.equal(minimizeConversation(Array(257).fill(caller(issue))), null);
  assert.deepEqual(minimizeConversation([caller('é'.repeat(12000))]), [hidden]);
  assert.equal(minimizeConversation([caller('é'.repeat(12000)), assistant('X')]), null);
  assert.equal(minimizeConversation([caller('\ufdfa'.repeat(1000))]), null);
  const full = issue.padEnd(23999, '.');
  assert.equal(minimizeConversation([caller(full), assistant('X')]), null);
});
