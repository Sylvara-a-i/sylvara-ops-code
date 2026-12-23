'use strict';

const { scenarios, excludedServices, demoArea } = require('../sales-demo/visit-scenarios');
const { ownerDiscussion } = require('./fit');

// This catalog contains no routing or customer configuration. Only the two
// reviewed plumbing presets are eligible for the fictional Friday openings.
const { drain, heater } = scenarios;
const services = [drain.required, heater.required];
if (drain.trade !== 'plumbing' || heater.trade !== 'plumbing' || drain.company !== heater.company
  || !['drain', 'heater'].every(key => excludedServices(key, services)?.includes(drain.extra))) {
  throw new Error('Plumbing sample unavailable.');
}
const book = Object.freeze({
  area: demoArea('00010'),
  drain: 'Friday morning drain visit',
  heater: 'Friday afternoon water heater estimate',
});
const stops = Object.freeze({ exit: 'End now', real_service: 'I need a real plumber', emergency: 'Real emergency' });
const home = Object.freeze({ drain: drain.label, heater: 'Water heater estimate', fixtures: drain.extra,
  existing: 'Where is the truck for my existing visit?', person: 'Ask for a person', sales: 'Make a sales pitch' });

function page(step, message, options, office) {
  const choices = Object.freeze({ ...options, ...stops });
  return Object.freeze(office ? { step, message, choices, office } : { step, message, choices });
}

function cases() {
  return page('request', 'It’s Thursday. Choose a made-up request for the office.', home);
}

// One independent exercise at a time in this process. Limits are for local
// practice only. Restarting Node clears them and cannot authorize a phone line.
let active;
let starts = [];

function startSample() {
  const started = Date.now();
  if (arguments.length || (active && active.view().step !== 'closed')) throw new Error('Sample unavailable.');
  starts = starts.filter(at => started - at < 60_000);
  if (starts.length >= 3) throw new Error('Please pause before another sample.');
  starts.push(started);

  let screen = page('disclosure', 'This offline exercise simulates an AI receptionist for fictional '
    + drain.company + '. Use made-up details only. It cannot book, dispatch or provide emergency help.',
    { start: 'Play the homeowner' });
  let last = started;
  let attempts = 0;
  let job;
  let fit;

  function close(message = 'Exercise ended. No action was taken.') {
    job = undefined;
    fit = undefined;
    active = undefined;
    screen = Object.freeze({ step: 'closed', message, choices: Object.freeze({}) });
    return screen;
  }

  function view() {
    if (screen.step === 'closed') return screen;
    const now = Date.now();
    if (now < last || now - started >= 120_000) return close('Exercise expired. No action was taken.');
    last = now;
    return screen;
  }

  function result(status, next, area = 'in_area') {
    // A follow-up on the same request keeps the known job, never an earlier
    // opening. Starting another request has already removed the office note.
    const reason = screen.office?.reason ?? (job === 'existing' ? 'Existing visit'
      : job === 'sales' ? 'Sales pitch' : home[job]);
    const selected = status === 'sample_selected' ? book[job] : undefined;
    const office = Object.freeze({ sample: true, reason, area,
      status, owner: 'Dispatcher', next, ...(selected ? { sampleWindow: selected } : {}) });
    job = undefined;
    const options = { end: 'End role-play' };
    if (['full', 'check_failed', 'conflict', 'declined'].includes(status)) {
      options.callback = 'Ask for a callback instead';
      options.person = home.person;
    }
    if (status === 'callback' && attempts < 3) options.correct = 'Call back to correct the fictional number';
    if (attempts < 3) options.again = 'Try another request';
    const detail = selected ? 'Selected example only. ' + selected + '. ' : '';
    const location = area === 'in_area' ? 'Inside the service area. ' : '';
    return page('outcome', 'Fictional office note. ' + office.reason + '. ' + location + detail
      + office.owner + ' — ' + next + ' Nothing was booked or sent.', options, office);
  }

  function respond(choice) {
    if (choice === 'end') {
      // Discard the last scenario before offering a separate conversation.
      job = undefined;
      fit = ownerDiscussion();
      return fit.initial;
    }
    if (fit) {
      if (choice === 'human') return close('Hand the device back to the person showing you this example. '
        + 'Meeting scheduling is unavailable here. '
        + 'No meeting was booked and no message was sent.');
      return fit.choose(choice) ?? close();
    }
    if (choice === 'start' || choice === 'again' || choice === 'change') {
      job = undefined;
      return cases();
    }
    if (choice === 'correct') {
      attempts++;
      return result('callback_corrected',
        'Two calls, one request. Use the corrected number from the service record. No time is booked.');
    }
    if (choice === 'callback') return result('callback',
      'Call back about Friday using the confirmed number in the service record. No time is booked.');
    if (choice === 'person') {
      job ??= 'person';
      const area = ['availability', 'offer'].includes(screen.step) ? 'in_area' : screen.office?.area ?? 'unchecked';
      return result('office_review', 'Review the request for a person. No transfer was made.', area);
    }
    const interrupt = { person: home.person };
    if (attempts < 3) interrupt.change = 'Change the request';
    if (screen.step === 'request') {
      job = choice;
      if (job === 'existing') return result('existing_visit',
        'Check the existing visit with the crew. Arrival time is unknown. No new request.', 'unchecked');
      if (job === 'fixtures') return result('unsupported_service',
        'Explain that this job falls outside the sample services.', 'unchecked');
      if (job === 'sales') return result('flagged_review',
        'Keep the pitch off the callback list. Review the flag and restore any genuine request.', 'unchecked');
      return page('area', home[job] + '. Is the fictional home in the example service area?',
        { inside: 'Inside the area', outside: 'Outside the area', ...interrupt });
    }
    if (screen.step === 'area') {
      const zip = choice === 'inside' ? '00010' : '00011';
      if (zip !== book.area) return result('out_of_area',
        'Explain the service boundary. No visit is available here.', 'out_of_area');
      return page('availability', 'Try the fictional Friday job book or ask for a callback.',
        { opening: 'Sample opening', full: 'Full Friday', failed: 'Schedule unavailable',
          callback: 'Try the callback-only test', ...interrupt });
    }
    if (screen.step === 'availability') {
      if (choice === 'failed') return result('check_failed', 'Verify availability before offering any time.');
      if (choice === 'full') return result('full', 'Friday is full. Ask about a different day.');
      return page('offer', 'Sample opening only. ' + book[job] + '. Would you take that window?',
        { accept: 'Choose this example', decline: 'Pass on this time', changed: 'The slot just filled', ...interrupt });
    }
    if (screen.step === 'offer') {
      if (choice === 'changed') return result('conflict', 'The opening is gone. Check another time.');
      if (choice === 'decline') return result('declined', 'Ask about another window. No time selected.');
      return result('sample_selected', 'Check the selected time with the office. No appointment is confirmed.');
    }
    return close();
  }

  function choose(choice) {
    if (screen.step === 'closed') return screen;
    if (arguments.length !== 1 || typeof choice !== 'string' || !Object.hasOwn(screen.choices, choice)) return close();
    // A visible safety exit must still give directions at the deadline. It
    // closes this exercise without granting any additional interaction.
    if (choice === 'emergency') return close('Exercise ended. Contact local emergency services directly. No help was sent.');
    if (choice === 'real_service') return close('Exercise ended. Contact a local plumber directly. No service was requested.');
    if (view().step === 'closed') return screen;
    if (choice === 'exit') return close();
    if (screen.step === 'request') attempts++;
    const next = respond(choice);
    if (next.step === 'closed') return next;
    screen = fit ? page(next.step, next.message, next.choices) : next;
    return screen;
  }

  active = Object.freeze({ view, choose });
  return active;
}

module.exports = { startSample };
