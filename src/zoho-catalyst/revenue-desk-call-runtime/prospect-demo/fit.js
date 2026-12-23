'use strict';

// These are questions for a human review. A choice never verifies a phone route.
const scheduleChecks = Object.freeze({
  after_hours: 'At closing, decide whether Sylvara or the on-call team answers first. Check the route at reopening.',
  daytime: 'Daytime calls ring the office first. Check busy and unanswered calls separately. Agree on how long to ring.',
  both: 'Check daytime overflow with staff first. Separately, decide who answers first after closing.',
  always_on: 'Choose who answers first, day and night. If staff already answer well, consider overflow.',
  custom_hours: 'Choose who answers first. Check just inside and outside each window, including overnight.',
});

// A separate conversation gets only categorical choices made after permission.
// The fictional job, its outcome and any earlier answers have no place here.
function ownerDiscussion() {
  let schedule;
  let screen;

  function question(step, message, choices) {
    screen = Object.freeze({ step, message, choices: Object.freeze(choices) });
    return screen;
  }

  function choose(choice) {
    const previous = screen;
    screen = undefined;
    if (!previous || arguments.length !== 1 || typeof choice !== 'string'
      || !Object.hasOwn(previous.choices, choice)) return;
    const { step } = previous;
    switch (step) {
      case 'permission':
        if (choice !== 'discuss') return;
        return question('coverage',
          'When do calls go unanswered even with the current team, phones and software? Overflow gives staff the first chance to answer.', {
            after_hours: 'After hours', daytime: 'Daytime overflow', both: 'After hours and daytime overflow',
            always_on: 'Every day, all hours', custom_hours: 'Custom hours',
            covered: 'We have it covered', unsure: 'I’m unsure',
          });
      case 'coverage':
        if (choice === 'covered') return question('wait', 'Keep the current setup while it covers your calls.', {});
        if (choice === 'unsure') return review('Check what the team, phones and software already cover.');
        schedule = choice;
        return question('capacity', 'Could the shop take on more work?', {
          room: 'Yes', full: 'No', unsure: 'I’m unsure',
        });
      case 'capacity':
        if (choice === 'full') return question('wait', 'Wait until the shop has room for more work.', {});
        if (choice === 'unsure') return review('Check how much more work the shop can take on.');
        return question('scheduling', 'Who owns callbacks, and how do they schedule visits?', {
          office: 'The office handles both', software: 'A dispatcher uses scheduling software',
          unassigned: 'Nobody owns callbacks', unsure: 'I’m unsure',
        });
      case 'scheduling':
        if (choice === 'unassigned') return review('Choose someone to return calls and a backup before proceeding.');
        if (choice === 'unsure') return review('Check who returns calls and how they schedule visits.');
        const handoff = choice === 'software'
          ? 'Verify how the dispatcher tracks callbacks in the software.'
          : 'Confirm who returns each call and when.';
        return question('test_fit',
          'The free test is optional and covers callbacks only. ' + scheduleChecks[schedule] + ' ' + handoff,
          { human: 'Discuss the options in person' });
    }
  }

  function review(message) {
    return question('review', message, { human: 'Discuss the example in person' });
  }

  const initial = question('permission', 'The role-play has ended. May Sylvara ask up to three questions about coverage?',
    { discuss: 'Yes, discuss coverage', decline: 'No, end here' });
  return Object.freeze({ initial, choose });
}

module.exports = { ownerDiscussion };
