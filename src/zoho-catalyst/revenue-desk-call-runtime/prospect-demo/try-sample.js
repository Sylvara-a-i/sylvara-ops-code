'use strict';

const { startSample } = require('./role-play');

const stops = { 0: 'exit', 8: 'real_service', 9: 'emergency' };

function play(input, output) {
  if (!input.isTTY || !output.isTTY || input.isRaw || typeof input.setRawMode !== 'function') {
    throw new Error('Use a local interactive terminal.');
  }
  const sample = startSample();
  let timer;
  let keys;
  let finished = false;

  function finish() {
    if (finished) return;
    finished = true;
    sample.choose('exit');
    clearInterval(timer);
    input.off('data', press).off('end', exit).off('error', exit);
    input.pause();
    input.setRawMode(false);
  }

  function abort() {
    finish();
    output.off?.('error', abort);
  }

  function write(text) {
    try {
      // A Writable can report a failed final write after raw mode is restored.
      // Its callback precedes the error event, so detach only on success.
      if (finished && typeof output.writable === 'boolean') {
        output.write(text, error => { if (!error) output.off?.('error', abort); });
      } else {
        output.write(text);
        if (finished) output.off?.('error', abort);
      }
    } catch (error) {
      if (!timer) throw error; // Startup still reports a generic failure to the caller.
      abort();
    }
  }

  function show(screen) {
    if (finished) return;
    if (screen.step === 'closed') {
      finish();
      write('\n' + screen.message + '\n');
      return;
    }
    const options = Object.keys(screen.choices).filter(name => !Object.values(stops).includes(name));
    if (options.length > 7) return exit(); // Never displace either safety exit.
    keys = { ...stops };
    options.forEach((choice, i) => { keys[i + 1] = choice; });
    const lines = [...options.map((_, i) => i + 1), 8, 9, 0]
      .map(n => '  ' + n + '  ' + screen.choices[keys[n]]);
    write('\n' + screen.message + '\n\n' + lines.join('\n') + '\n\nPress one number.\n');
  }

  // Never collect a line or echo input. An unknown key, Ctrl+C or a combined input
  // ends the exercise without passing any input text to the state machine.
  function press(bytes) {
    const key = Buffer.isBuffer(bytes) && bytes.length === 1 ? bytes[0] - 48 : -1;
    show(sample.choose(keys[key] ?? 'exit'));
  }
  function exit() {
    show(sample.choose('exit'));
  }

  try {
    output.on?.('error', abort);
    input.setRawMode(true);
    show(sample.view());
    if (finished) return;
    input.on('data', press).once('end', exit).once('error', exit);
    timer = setInterval(() => {
      const screen = sample.view();
      if (screen.step === 'closed') show(screen);
    }, 1000);
    input.resume();
  } catch {
    abort();
    throw new Error('Exercise unavailable.');
  }
}

if (require.main === module) {
  try { play(process.stdin, process.stdout); }
  catch {
    process.stderr.write('Exercise unavailable. Use an interactive terminal.\n');
    process.exitCode = 1;
  }
}

module.exports = { play };
