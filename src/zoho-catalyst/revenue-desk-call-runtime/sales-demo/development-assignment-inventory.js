'use strict';

const { bindAssignmentReadback } = require('./telnyx-route');
const { bindInventory } = require('./development-telnyx-inventory');

function bindAssignmentInventory(settings, insert, ready, validateHost) {
  const selector = { ...settings.selector, visitKey: settings.visitKey };
  const { current, readback } = bindInventory(settings, selector, 'development_assignment_v04',
    ready, validateHost, [insert]);
  const bound = bindAssignmentReadback({ ...settings, telnyx: { ...settings.telnyx, readback } }, insert);
  return Object.freeze({ current() { current(); bound.current(); }, readRoute: bound.readRoute });
}

module.exports = { bindAssignmentInventory };
