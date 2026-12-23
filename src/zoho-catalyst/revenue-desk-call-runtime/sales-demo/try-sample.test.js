'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { EventEmitter } = require('node:events');
const { Writable } = require('node:stream');
const { startSample } = require('../prospect-demo/role-play');
const { play } = require('../prospect-demo/try-sample');

let clock = Date.now();
function terminal(t, output = Object.assign(new EventEmitter(), {
  isTTY: true, write(text) { this.screen = text; },
}), expectedError) {
  clock += 180_000;
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: clock });
  const input = Object.assign(new EventEmitter(), {
    isTTY: true, isRaw: false, restores: 0,
    setRawMode(value) { this.isRaw = value; if (!value) this.restores++; },
    pause() { this.paused = true; }, resume() { this.paused = false; },
  });
  if (expectedError) assert.throws(() => play(input, output), expectedError);
  else play(input, output);
  t.after(() => input.emit('end'));
  function press(value) {
    input.emit('data', Buffer.from(value));
    return output.screen;
  }
  function closed() {
    assert.equal(input.isRaw, false);
    assert.equal(input.restores, 1);
    assert.equal(input.paused, true);
    assert.deepEqual(input.eventNames(), []);
    assert.equal(output.listenerCount('error'), 0);
    const final = output.screen;
    assert.equal(press('1'), final);
  }
  return { press, closed, input, output };
}

test('the player uses the existing fictional job and requires a fresh choice after role-play', t => {
  const { press, closed, output } = terminal(t);
  assert.match(output.screen, /fictional Harbor Plumbing/);
  for (const key of ['1', '2', '1', '1']) {
    assert.match(press(key), /8  I need a real plumber[\s\S]*9  Real emergency[\s\S]*0  End now/);
  }
  assert.match(output.screen, /Friday afternoon water heater estimate/);
  assert.match(press('1'), /Nothing was booked or sent/);
  assert.match(press('1'), /role-play has ended.*May Sylvara/);
  assert.match(press('2'), /Exercise ended/);
  closed();
});

test('the player distinguishes the callback test from the sample job book', t => {
  const { press, closed } = terminal(t);
  for (const key of ['1', '1', '1']) press(key);
  assert.match(press('4'), /No time is booked/);
  assert.match(press('2'), /Two calls, one request/);
  assert.match(press('1'), /role-play has ended/);
  press('2');
  closed();
});

for (const [digit, expected] of [
  ['1', /closing/], ['2', /office first/], ['3', /daytime overflow.*after closing/],
  ['4', /day and night/], ['5', /inside and outside/],
]) {
  test('schedule ' + digit + ' keeps the three safety exits and one manual next step', t => {
    const { press, closed, output } = terminal(t);
    for (const key of ['1', '4', '1', '1']) press(key);
    assert.deepEqual(output.screen.split('\n').filter(line => /^  \d  /.test(line)), [
      '  1  After hours', '  2  Daytime overflow', '  3  After hours and daytime overflow',
      '  4  Every day, all hours', '  5  Custom hours', '  6  We have it covered', '  7  I’m unsure',
      '  8  I need a real plumber', '  9  Real emergency', '  0  End now',
    ]);
    press(digit);
    press('1');
    assert.match(press('1'), /callbacks only/);
    assert.match(output.screen, expected);
    assert.match(press('1'), /Hand the device back.*No meeting was booked/);
    closed();
  });
}

test('an interrupt keeps the known job and location without carrying the opening into the handoff', t => {
  const { press, closed } = terminal(t);
  for (const key of ['1', '2', '1', '1']) press(key);
  const handoff = press('4');
  assert.match(handoff, /Water heater estimate.*Inside the service area.*No transfer was made/);
  assert.doesNotMatch(handoff, /Friday|afternoon/);
  assert.doesNotMatch(press('1'), /heater|Inside the service area/);
  press('2');
  closed();
});

test('the terminal stops qualifying a covered shop as soon as the owner says so', t => {
  const { press, closed } = terminal(t);
  for (const key of ['1', '4', '1', '1']) press(key);
  const message = press('6');
  assert.match(message, /Keep the current setup/);
  assert.doesNotMatch(message, /more work|free test|schedule visits/i);
  press('0');
  closed();
});

for (const [label, key, message] of [
  ['immediate exit', '0', /Exercise ended/], ['real service', '8', /local plumber directly/],
  ['emergency', '9', /emergency services directly/], ['Ctrl+C', '\x03', /Exercise ended/],
  ['unavailable choice', '7', /Exercise ended/], ['multiple digits', '11', /Exercise ended/],
  ['unexpected text', 'fictional input', /Exercise ended/],
]) {
  test('terminal closes on ' + label, t => {
    const { press, closed } = terminal(t);
    const screen = press(key);
    assert.match(screen, message);
    assert.doesNotMatch(screen, /fictional input|Play the homeowner/);
    closed();
  });
}

for (const event of ['end', 'error']) {
  test('terminal restores ordinary input after an input stream ' + event, t => {
    const { input, output, closed } = terminal(t);
    input.emit(event, new Error('Synthetic input exception'));
    assert.equal(output.screen.trim(), 'Exercise ended. No action was taken.');
    closed();
  });
}

test('the player asks the existing state machine about idle expiry and restores the terminal', t => {
  const { closed, output } = terminal(t);
  t.mock.timers.tick(120_000);
  assert.match(output.screen, /Exercise expired/);
  closed();
});

for (const failure of ['keypress', 'idle expiry', 'stream error']) {
  test('output failure during ' + failure + ' releases the exercise and restores input once', t => {
    const { press, closed, output } = terminal(t);
    const previous = output.screen;
    let attempts = 0;
    output.write = () => { attempts++; throw new Error('Synthetic output exception'); };
    if (failure === 'keypress') press('1');
    if (failure === 'idle expiry') t.mock.timers.tick(120_000);
    if (failure === 'stream error') output.emit('error', new Error('Synthetic output exception'));
    closed();
    startSample().choose('exit');
    t.mock.timers.tick(180_000);
    assert.equal(attempts, failure === 'stream error' ? 0 : 1);
    assert.equal(output.screen, previous);
  });
}

test('a stream error in the opening write cannot start input or leave the sample active', t => {
  const { closed } = terminal(t, Object.assign(new EventEmitter(), {
    isTTY: true, write() { this.emit('error', new Error('Synthetic output exception')); },
  }));
  closed();
  startSample().choose('exit');
});

test('a thrown opening write still reports only the generic startup error', t => {
  const { closed } = terminal(t, Object.assign(new EventEmitter(), {
    isTTY: true, write() { throw new Error('Synthetic output exception'); },
  }), { message: 'Exercise unavailable.' });
  closed();
  startSample().choose('exit');
});

test('a delayed final write failure is contained after idle expiry restores input', async t => {
  let writes = 0;
  const output = new Writable({
    write(chunk, encoding, done) {
      if (++writes === 1) done();
      else setImmediate(() => done(new Error('Synthetic output exception')));
    },
  });
  output.isTTY = true;
  const settled = new Promise(resolve => output.once('close', resolve));
  const { input, closed } = terminal(t, output);
  t.mock.timers.tick(120_000);
  assert.equal(input.isRaw, false);
  await settled;
  closed();
  assert.equal(writes, 2);
});

test('redirected input or output cannot launch a session', () => {
  assert.throws(() => play({ isTTY: false }, { isTTY: true }), /interactive terminal/);
  assert.throws(() => play({ isTTY: true, setRawMode() {} }, { isTTY: false }), /interactive terminal/);
});
