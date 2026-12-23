'use strict';

const { reference } = require('./carrier-evidence');
const { createFormReader } = require('./operator-form');

const labels = Object.freeze({
  claim: 'Take responsibility',
  close: 'Close request',
  unknown: 'Mark outcome unknown',
  reopen: 'Reopen for review',
  restore: 'Restore reviewed call',
});
const messages = Object.freeze({
  saved: 'Office update verified. Refresh the record to see the new status.',
  denied: 'Action unavailable. Reopen this record from your office list.',
  stale: 'This record changed. Review the current details before acting.',
  unconfirmed: 'Save unconfirmed. Check the record history before trying again.',
});
const reply = status => Object.freeze({ status, message: messages[status] });
const reminders = Object.freeze({
  unassigned: 'This request has no primary owner.',
  unclaimed: 'No one has claimed this request yet.',
  overdue: 'The assignment deadline has passed.',
});

/** Embed only on the authenticated host's selected record. The existing
 * record supplies the context. No call details or record keys go in the form.
 */
function createOfficeControl({ origin, actions }) {
  const readForm = createFormReader(origin, ['formToken', 'version', 'action']);
  if (typeof actions?.open !== 'function' || typeof actions.save !== 'function') {
    throw new Error('Private office host required.');
  }

  async function render(displayed, shift) {
    try {
      if (!displayed) return '';
      const form = await actions.open(displayed, shift);
      if (form.status !== 'ready' || !reference(form.version) || !reference(form.formToken)
          || !Array.isArray(form.actions) || !form.actions.length
          || !form.actions.every(key => typeof key === 'string' && Object.hasOwn(labels, key))) return '';
      let notice = '';
      if (form.notice !== undefined) {
        if (!shift || !form.actions.includes('claim') || typeof form.notice !== 'string'
            || !Object.hasOwn(reminders, form.notice)) return '';
        notice = '<p role="status"><strong>You are the backup.</strong> ' + reminders[form.notice]
          + ' Take responsibility, then check the next step in the record.</p>';
      }
      const buttons = form.actions.map(key =>
        '<button type="submit" name="action" value="' + key + '">' + labels[key] + '</button>');
      const help = form.actions.includes('restore')
        ? 'Use the approved correction. The original flag stays in the history.'
        : 'The office makes callbacks. Record appointments in your scheduling system.';
      return '<form method="POST" autocomplete="off"><fieldset><legend>Office follow-up</legend>'
        + notice
        + '<p>' + help + '</p><input type="hidden" name="formToken" value="' + form.formToken + '">'
        + '<input type="hidden" name="version" value="' + form.version + '">'
        + buttons.join(' ') + '</fieldset></form>';
    } catch { return ''; }
  }

  async function submit(request) {
    let dispatched = false;
    try {
      const fields = readForm(request);
      if (!fields || !reference(fields.formToken) || !reference(fields.version)
          || !Object.hasOwn(labels, fields.action)) return reply('denied');
      dispatched = true;
      const { status } = await actions.save(fields);
      if (typeof status === 'string' && Object.hasOwn(messages, status)) return reply(status);
    } catch { /* A lost response after dispatch is never a rejection. */ }
    return reply(dispatched ? 'unconfirmed' : 'denied');
  }
  return Object.freeze({ render, submit });
}

module.exports = { createOfficeControl };
