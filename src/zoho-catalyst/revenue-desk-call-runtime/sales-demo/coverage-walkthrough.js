'use strict';

// Operator-only discussion. Every value is a category or local time.
// No customer identifiers, destinations, carrier commands or submissions.
const schedules = [
  ['AfterHoursOnly', 'After hours', 'Open hours stay with the office.'],
  ['NoAnswerOverflowOnly', 'Daytime overflow', 'Closed hours stay as they are.'],
  ['AfterHoursAndOverflow', 'After hours + overflow', 'Check daytime and after-hours calls separately.'],
  ['AlwaysOn', 'Around the clock', 'The same rule applies day and night.'],
  ['CustomHours', 'Custom hours', 'Calls outside the chosen hours keep their usual route.'],
];
const people = ['Dispatcher', 'Office manager', 'Owner', 'On-call lead'];
const fallback = [
  ['human', 'A person', 'Try the verified direct line once.'],
  ['voicemail', 'Voicemail', 'Offer a direct voicemail box that does not forward.'],
  ['human_then_voicemail', 'Person, then voicemail', 'Try a person once. If nobody answers, offer a separate direct mailbox.'],
  ['review', 'Decide with the shop', 'Agree on a safe alternative with the shop before testing.'],
];

function menu(key, label, items, prompt) {
  return '<label>' + label + '<select data-pick="' + key + '" autocomplete="off">'
    + (prompt ? '<option value="">' + prompt + '</option>' : '')
    + items.map(value => '<option>' + value + '</option>').join('') + '</select></label>';
}

function overflowControls(onCall) {
  const trigger = onCall ? 'onCallTrigger' : 'trigger';
  const ring = onCall ? 'onCallRing' : 'ring';
  return '<fieldset ' + (onCall ? 'data-on-call' : 'data-delay') + ' hidden><legend>'
    + (onCall ? 'On-call team after closing' : 'When staff answer first') + '</legend>'
    + '<label>When may Sylvara step in?<select data-pick="' + trigger + '" autocomplete="off">'
    + '<option value="">Choose a condition</option>'
    + '<option value="no_answer">No answer after ringing</option>'
    + '<option value="busy">Verified busy signal</option>'
    + '<option value="either">Either condition</option></select></label>'
    + '<div data-timer="' + ring + '" hidden>'
    + menu(ring, 'How long should it ring?', ['15 seconds', '20 seconds', '25 seconds', '30 seconds'],
      'Confirm with the phone provider') + '</div>'
    + '<small>Verify each chosen condition with the phone provider before approval. Check when voicemail picks up.</small>'
    + '</fieldset>';
}

// All labels and options are fixed operator copy. Never interpolate a Lead or
// an address here. Discussion controls sit outside the authorized POST forms.
function walkthrough() {
  const choices = (group, options) => options.map(([value, label, detail]) =>
    '<label><input type="radio" autocomplete="off" name="' + group + '" value="' + value
    + '" data-detail="' + detail + '"><span>' + label + '</span></label>').join('');
  return `<details class="trial card" data-walkthrough>
    <summary><span><small>7 days or 25 connected calls</small>Plan the free test</span></summary>
    <p>Talk through one line with the owner. Inbox alerts and direct voicemail are suggestions. Choices clear when you leave. Nothing is submitted or switched on.</p>
    <div class="trial-layout"><div>
      <fieldset><legend>When should Sylvara answer?</legend>
        <div class="scenarios">${choices('trial-window', schedules)}</div>
      </fieldset>
      <fieldset data-priority hidden><legend data-view="priority">Who answers first?</legend>
        <div class="scenarios">
          <label><input type="radio" autocomplete="off" name="trial-priority" value="sylvara_first"><span>Sylvara first</span></label>
          <label><input type="radio" autocomplete="off" name="trial-priority" value="team_first"><span data-view="team">Staff first</span></label>
        </div>
        <small data-all-hours hidden>Letting Sylvara answer first 24/7 can take calls away from staff and reach the 25-call limit quickly.
          If your office answers most calls, start with overflow.</small>
      </fieldset>
      ${overflowControls(false)}
      ${overflowControls(true)}
      <fieldset data-custom hidden><legend>Which days and times?</legend>
        <div class="trial-days">${['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map(day =>
          '<label><input type="checkbox" value="' + day + '" autocomplete="off"><span>' + day + '</span></label>').join('')}</div>
        <div class="trial-pair"><label>From<input type="time" data-pick="start" autocomplete="off"></label>
          <label>Until<input type="time" data-pick="end" autocomplete="off"></label></div>
        <small>Use the shop’s local time. Confirm the time zone, exceptions and any other windows during setup.</small>
      </fieldset>
      <fieldset><legend>Who handles callbacks?</legend>
        <div class="trial-pair">${menu('owner', 'Responsible person', people, 'Choose a role')}
          ${menu('backup', 'Backup', people, 'Choose a role')}</div>
        <label class="trial-notify" data-same-role hidden>
          <input data-pick="distinct" type="checkbox" autocomplete="off">
          A different person with this role will cover callbacks</label>
        <small>Verify two different people during setup, even if their titles differ.</small>
        ${menu('due', 'Review by', ['Next opening', 'Within 30 staffed minutes', 'Within one staffed hour'],
          'Agree on a deadline')}
        <small data-prompt hidden>Check overflow requests promptly. Only staffed minutes count toward the deadline.</small>
        <label class="trial-notify"><input data-pick="notify" type="checkbox" autocomplete="off">
          Also notify a verified company inbox</label>
        <small>Choose the Results Review recipient separately.</small>
      </fieldset>
      <fieldset><legend>If the caller needs another way to reach you</legend>
        <p>Use this if they decline, ask for a person or cannot finish.</p>
        <div class="scenarios">${choices('trial-fallback', fallback)}</div>
      </fieldset>
    </div><div class="trial-review" aria-live="polite" aria-atomic="true">
      <div class="eyebrow">Proposed call flow</div>
      <h3 data-view="title">Choose a schedule</h3>
      <ol><li><strong>Answer</strong><p data-view="answer"></p></li>
        <li><strong>Confirm the details</strong><p>Read back the reason, service area, callback number and preferred time.
          Ask “Is that right?” If they say no, correct the details and ask again. Save only after a clear yes.</p></li>
        <li><strong>Add the request to the office queue right away</strong><p>Tell the caller it’s saved only after an independent check confirms a match.
          If you can’t verify the save, say so. No appointment is booked.</p><p data-view="office"></p></li>
      </ol>
      <div class="trial-alt"><strong>Only if needed</strong><p data-view="alternative"></p></div>
      <p class="trial-check" data-view="check"></p>
    </div></div>
    <div class="trial-end"><small>Keep repeat calls on the same issue together. Review suspected spam separately.
      A new request is not a booked job.</small><button type="button" data-reset>Clear choices</button></div>
  </details>`;
}

// Embedded in the existing signed-in tablet script. All changes stay on the
// active page. Never infer permission from a selection or use it as a route.
function mountWalkthrough(root) {
  if (!root) return;
  const find = selector => root.querySelector(selector);
  const field = pick => find('[data-pick="' + pick + '"]');
  function output(key, text) {
    const node = find('[data-view="' + key + '"]');
    if (node.textContent !== text) node.textContent = text;
  }
  let previousMode;
  function overflowRule(period, enabled, changed, pending) {
    const onCall = period === 'closed';
    const trigger = field(onCall ? 'onCallTrigger' : 'trigger');
    const key = onCall ? 'onCallRing' : 'ring';
    const timer = field(key);
    find(onCall ? '[data-on-call]' : '[data-delay]').hidden = !enabled;
    if (!enabled || changed) trigger.value = '';
    const timed = trigger.value === 'no_answer' || trigger.value === 'either';
    find('[data-timer="' + key + '"]').hidden = !timed;
    if (!timed) timer.value = '';
    if (!enabled) return '';
    const team = onCall ? 'on-call' : 'staff';
    const first = onCall ? ' The on-call team answers first after closing.'
      : period === 'daytime' ? ' Staff answer first during office hours.' : ' Your team answers first.';
    if ((!timed && trigger.value !== 'busy') || (timed && !timer.value)) {
      pending.push(team + (timed ? ' ring time' : ' overflow condition'));
      return first;
    }
    const busy = 'on a verified busy signal';
    const unanswered = 'after ' + timer.value + ' without an answer';
    const condition = trigger.value === 'busy' ? busy : trigger.value === 'either' ? busy + ' or ' + unanswered : unanswered;
    return first + ' Sylvara steps in only ' + condition + '.';
  }
  function draw() {
    const choice = find('input[name="trial-window"]:checked');
    const fallbackChoice = find('input[name="trial-fallback"]:checked');
    const mode = choice?.value;
    const changed = previousMode !== mode;
    previousMode = mode;
    const closed = mode === 'AfterHoursOnly' || mode === 'AfterHoursAndOverflow';
    const daytime = mode === 'NoAnswerOverflowOnly' || mode === 'AfterHoursAndOverflow';
    const custom = mode === 'CustomHours';
    const chooseFirst = closed || custom || mode === 'AlwaysOn';
    // Priority belongs to a specific schedule. Never carry an earlier proposal
    // into a different window, even when both menus have the same labels.
    if (changed) {
      for (const item of root.querySelectorAll('input[name="trial-priority"]')) item.checked = false;
      for (const day of root.querySelectorAll('[data-custom] input:checked')) day.checked = false;
      field('start').value = field('end').value = '';
    }
    find('[data-priority]').hidden = !chooseFirst;
    find('[data-all-hours]').hidden = mode !== 'AlwaysOn';
    output('priority', closed ? 'Who answers first after closing?' : 'Who answers first?');
    output('team', closed ? 'On-call team first' : 'Staff first');
    const priority = chooseFirst && find('input[name="trial-priority"]:checked')?.value;
    const staffFirst = daytime || (!closed && priority === 'team_first');
    const onCallFirst = closed && priority === 'team_first';
    find('[data-custom]').hidden = !custom;
    const pending = [];
    const title = choice?.nextElementSibling.textContent || 'Choose a schedule';
    output('title', title);
    let answer = choice?.dataset.detail || 'Start with the calls the shop has trouble answering.';
    if (!mode) pending.push('schedule');
    if (chooseFirst && !priority) pending.push(closed ? 'who answers after closing' : 'who answers first');
    answer += overflowRule(daytime ? 'daytime' : 'selected', staffFirst, changed, pending);
    answer += overflowRule('closed', onCallFirst, changed, pending);
    if (priority === 'sylvara_first') {
      answer += closed ? ' Sylvara answers first after closing.' : ' Sylvara answers first.';
      answer += ' A direct answer alone does not prove a missed call.';
      if (mode === 'AlwaysOn') answer += ' At signing, acknowledge that answering first can bypass staff and reach the 25-call limit quickly.';
    }
    if (custom) {
      const days = Array.from(root.querySelectorAll('[data-custom] input:checked'), input => input.value);
      const start = field('start').value;
      const end = field('end').value;
      if (!days.length || !start || !end || start === end) pending.push('days and a distinct start and end');
      else answer += ' ' + days.join(', ') + ' · ' + start + ' to ' + end
        + (end < start ? ' the following day.' : ' local time.');
    }
    output('answer', answer);
    const owner = field('owner').value;
    const backup = field('backup').value;
    const promptReview = staffFirst || onCallFirst;
    const deadline = field('due');
    find('[data-prompt]').hidden = !promptReview;
    for (const option of deadline.options) if (option.value === 'Next opening') option.disabled = promptReview;
    if (promptReview && deadline.value === 'Next opening') deadline.value = '';
    const due = deadline.value;
    const sameRole = Boolean(owner && owner === backup);
    find('[data-same-role]').hidden = !sameRole;
    if (!sameRole) field('distinct').checked = false;
    let office = 'Agree on a callback owner, a different backup and a review deadline.';
    if (!owner || !backup || !due || (sameRole && !field('distinct').checked)) {
      pending.push('owner, separate backup and deadline');
    } else {
      const alternate = sameRole ? 'Another ' + backup.toLowerCase() : backup;
      const timing = due === 'Next opening' ? 'at opening, or right away if the office is open' : due.toLowerCase();
      office = owner + ' reviews the request ' + timing + '. Backup · ' + alternate + '.';
      if (due !== 'Next opening') office += ' Review time can carry into the next shift.';
    }
    office += field('notify').checked ? ' Send a private alert to the verified inbox only after confirming the save.'
      : ' Office queue only. No email alert.';
    output('office', office);
    if (!fallbackChoice || fallbackChoice.value === 'review') pending.push('caller fallback');
    output('alternative', (fallbackChoice?.dataset.detail || 'Choose a direct fallback.')
      + ' Never send callers back to the forwarding number.');
    output('check', pending.length ? 'Still to discuss · ' + pending.join(' · ')
      : 'Confirm the people and hours in setup. Verify the signed schedule, caller fallback and office delivery before activation.');
  }
  function reset(suggest = false) {
    for (const item of root.querySelectorAll('input, select')) {
      if (item.type === 'radio' || item.type === 'checkbox') item.checked = false;
      else item.value = '';
    }
    if (suggest) {
      field('notify').checked = true;
      find('input[value="voicemail"]').checked = true;
    }
    draw();
  }
  // A touch time picker can emit input immediately but withhold change
  // until it loses focus. Show the selected window while it is still open.
  for (const key of ['start', 'end']) field(key).addEventListener('input', draw);
  root.addEventListener('change', draw);
  find('[data-reset]').addEventListener('click', () => reset());
  reset(true);
}

module.exports = { walkthrough, mountWalkthrough };
