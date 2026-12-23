'use strict';

const { createHash } = require('node:crypto');
const { types } = require('node:util');
const { snapshotBinding, displayName, bounded } = require('../../revenue-desk-call-runtime/launch-catch-handoff');
const { identifier, string, stringArray } = require(
  '../../revenue-desk-call-runtime/functions/revenue_desk_call_gateway/lib/validation');
const { createLaunchOfficePolicy } = require('./launch-office-policy');

const digest = fields => createHash('sha256').update(JSON.stringify(fields)).digest('hex');
const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const held = Object.freeze({ disposition: 'hold', eligibility: null });
const time = value => Number.isSafeInteger(value) && value >= 0;
const steps = ['callback', 'warm_transfer'];

function requireValue(ok) {
  if (!ok) throw new Error('Location settings unavailable.');
}

function fields(value, names) {
  requireValue(value && !types.isProxy(value) && Object.getPrototypeOf(value) === Object.prototype
    && Reflect.ownKeys(value).length === names.length && names.every(key => {
      const field = Object.getOwnPropertyDescriptor(value, key);
      return field?.enumerable && Object.hasOwn(field, 'value');
    }));
}

function line(value) {
  const text = string(value, 'label', { maximum: 96 });
  requireValue(text === value && !/[\p{C}\p{Zl}\p{Zp}]/u.test(text));
  return text;
}

function list(value, max) {
  requireValue(Array.isArray(value) && !types.isProxy(value)
    && value.length > 0 && value.length <= max && Reflect.ownKeys(value).length === value.length + 1);
  return Array.from({ length: value.length }, (_, index) => {
    const entry = Object.getOwnPropertyDescriptor(value, index);
    requireValue(entry?.enumerable && Object.hasOwn(entry, 'value'));
    return entry.value;
  });
}

function choice(input) {
  const managed = Object.hasOwn(input, 'backupMinutes');
  fields(input, ['hours', 'area', 'services', 'newCaller', 'existingCaller', 'callbackFallback',
    ...(managed ? ['backupMinutes', 'allowRoutineBooking'] : [])]);
  if (managed) requireValue(typeof input.allowRoutineBooking === 'boolean'
    && Number.isSafeInteger(input.backupMinutes) && input.backupMinutes >= 1
    && input.backupMinutes <= 1440);
  const { newCaller, existingCaller, callbackFallback } = input;
  requireValue(steps.includes(newCaller) && steps.includes(existingCaller)
    && typeof callbackFallback === 'boolean'
    && (!callbackFallback || [newCaller, existingCaller].includes('warm_transfer')));
  const requested = list(input.services, 20);
  const services = stringArray(requested, 'services', { minimum: 1, maximum: 20, itemMaximum: 60 });
  requireValue(services.every((service, i) => service === requested[i]));
  return Object.freeze({ hours: line(input.hours), area: line(input.area),
    services: Object.freeze(services.map(line)), newCaller, existingCaller, callbackFallback,
    ...(managed ? { backupMinutes: input.backupMinutes, allowRoutineBooking: input.allowRoutineBooking } : {}) });
}

// Each option is a complete reviewed combination. An editor cannot splice one
// location's hours or transfer rules into an independently approved setup.
function locationSettings(input) {
  fields(input, ['locationId', 'name', 'office', 'templateVersion', 'binding', 'options']);
  fields(input.binding, ['companyId', 'agentId', 'configurationVersion', 'destinationId', 'environment', 'profile']);
  const binding = snapshotBinding(input.binding);
  const locationId = identifier(input.locationId, 'locationId', 96);
  const templateVersion = identifier(input.templateVersion, 'templateVersion', 96);
  const name = displayName(input.name, 'location');
  const office = displayName(input.office, 'office');
  const options = Object.freeze(list(input.options, 12).map(choice));
  requireValue(options.every(option => Object.hasOwn(option, 'backupMinutes') === Object.hasOwn(options[0], 'backupMinutes')));
  requireValue(new Set(options.map(digest)).size === options.length);
  const scope = digest(['launch-location/1', binding.environment, binding.companyId, locationId]);
  const catalog = digest([scope, binding, templateVersion, name, office, options]);
  return Object.freeze({ scope, catalog, name, office, binding, templateVersion, options });
}

function revision(plan, parent, option, actor, at, action) {
  const sequence = parent ? parent.sequence + 1 : 1;
  const previous = parent?.ruleVersion ?? null;
  const { scope, catalog } = plan;
  requireValue(Number.isSafeInteger(sequence) && sequence > 0 && hex(actor)
    && time(at) && at >= (parent?.at ?? 0) && integerOption(plan, option));
  const row = { scope, catalog, sequence, previous, option, actor, at, action };
  return Object.freeze({ ...row, ruleVersion: digest(['launch-location-revision/1', row]) });
}

function integerOption(plan, option) {
  return Number.isSafeInteger(option) && option >= 0 && option < plan.options.length;
}

// A digest detects a changed row. Only the independently authorized reader
// can establish its ownership, receipt, ordering and status.
function checkedRow(plan, row, observedAt) {
  fields(row, ['scope', 'catalog', 'sequence', 'previous', 'option', 'actor', 'at', 'action', 'ruleVersion']);
  const { sequence, previous, option, actor, at, action } = row;
  requireValue(Number.isSafeInteger(sequence) && sequence > 0 && at <= observedAt);
  const initial = sequence === 1;
  requireValue(initial ? previous === null && action === 'initial'
    : hex(previous) && (action === 'change' || (sequence > 2 && action === 'restore')));
  const pin = revision(plan, initial ? null : { sequence: sequence - 1, ruleVersion: previous, at: 0 },
    option, actor, at, action);
  requireValue(pin.scope === row.scope && pin.catalog === row.catalog && pin.ruleVersion === row.ruleVersion);
  return pin;
}

function one(rows) {
  requireValue(Array.isArray(rows) && !types.isProxy(rows) && rows.length === 1
    && Reflect.ownKeys(rows).length === 2);
  return Object.getOwnPropertyDescriptor(rows, 0)?.value;
}

function windowFor(now, timeoutMs) {
  requireValue(typeof now === 'function' && Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 60000);
  let last = now();
  const expiresAt = last + timeoutMs;
  function check(deadline = expiresAt) {
    const at = now();
    requireValue(time(at) && time(expiresAt) && time(last) && at >= last && at < expiresAt && at < deadline);
    last = at;
    return at;
  }
  async function read(operation, deadline = expiresAt) {
    const start = check(deadline);
    const signal = AbortSignal.timeout(Math.min(deadline, expiresAt) - start);
    const value = await bounded(() => {
      check(deadline);
      signal.throwIfAborted();
      return operation(signal);
    }, Math.min(deadline, expiresAt) - start);
    check(deadline);
    return value;
  }
  return { check, read, expiresAt };
}

function fresh(plan, row, since, timer) {
  requireValue(row.scope === plan.scope && row.catalog === plan.catalog && time(row.observedAt)
    && row.observedAt >= since && time(row.validUntil) && row.observedAt <= timer.check(row.validUntil));
}

async function draftHead(plan, key, readDraft, timer) {
  const start = timer.check();
  const row = one(await timer.read(signal => readDraft(key, signal)));
  fields(row, ['scope', 'catalog', 'observedAt', 'validUntil', 'current', 'previous']);
  fresh(plan, row, start, timer);
  const current = checkedRow(plan, row.current, row.observedAt);
  const previous = row.previous === null ? null : checkedRow(plan, row.previous, row.observedAt);
  requireValue(current.sequence === 1 ? previous === null
    : previous && current.previous === previous.ruleVersion && current.sequence === previous.sequence + 1
      && current.at >= previous.at && current.option !== previous.option);
  return { current, previous, validUntil: row.validUntil };
}

// The host independently resolves the signed-in operator on every request.
// Neither an option index nor a form token selects a business or an actor.
function editor(plan, key, { authorize, readDraft, append, now = Date.now, timeoutMs = 5000 }) {
  requireValue([authorize, readDraft, append].every(f => typeof f === 'function') && append !== readDraft);

  async function authorizeFor(timer, original) {
    const start = timer.check();
    const grant = one(await timer.read(signal => authorize(key, signal)));
    fields(grant, ['scope', 'catalog', 'actor', 'permission', 'formToken', 'observedAt', 'validUntil']);
    fresh(plan, grant, start, timer);
    requireValue(grant.permission === 'edit' && hex(grant.actor) && hex(grant.formToken)
      && (!original || (original.actor === grant.actor && original.formToken === grant.formToken)));
    return Object.freeze({ ...grant });
  }

  async function handle(form) {
    let writing = false;
    try {
      const timer = windowFor(now, timeoutMs);
      const session = await authorizeFor(timer);
      if (form !== undefined) {
        fields(form, ['formToken', 'ruleVersion', 'option']);
        requireValue(session.formToken === form.formToken && hex(form.ruleVersion)
          && typeof form.option === 'string' && /^(0|[1-9][0-9]?)$/.test(form.option)
          && integerOption(plan, Number(form.option)));
        form = Object.freeze({ ...form });
      }
      let state = await draftHead(plan, key, readDraft, timer);
      const { current, previous } = state;
      const validUntil = Math.min(session.validUntil, state.validUntil, timer.expiresAt);
      const option = Number(form?.option);
      let message = 'ready';
      if (form) {
        if (form.ruleVersion !== current.ruleVersion) message = 'stale';
        else if (option === current.option) message = 'unchanged';
        else {
          const grant = await authorizeFor(timer, session);
          const deadline = Math.min(validUntil, grant.validUntil);
          const next = revision(plan, current, option, grant.actor, timer.check(deadline),
            option === previous?.option ? 'restore' : 'change');
          // The only write is an atomic compare-and-append. A lost response
          // must be reconciled by independent history, never another write.
          const proposal = Object.freeze({ expected: current.ruleVersion, next, deadline });
          writing = true;
          try {
            await timer.read(signal => append(proposal, signal), deadline);
          } catch { /* A successful append can still lose its acknowledgment. */ }
          state = await draftHead(plan, key, readDraft, timer);
          requireValue(state.current.ruleVersion === next.ruleVersion && state.previous?.ruleVersion === current.ruleVersion);
          message = 'saved';
        }
      }
      const grant = await authorizeFor(timer, session);
      timer.check(Math.min(state.validUntil, session.validUntil, grant.validUntil));
      const { name, office, options } = plan;
      return Object.freeze({ formToken: grant.formToken, view: Object.freeze({ name, office, options, message,
        version: state.current.sequence, ruleVersion: state.current.ruleVersion,
        current: state.current.option, previous: state.previous?.option ?? null }) });
    } catch {
      return Object.freeze({ status: writing ? 'unconfirmed' : 'unavailable' });
    }
  }
  return Object.freeze({ open: () => handle(), save: form => handle(form ?? null) });
}

// Editing the draft never publishes it. Calls use a separately pinned
// release and a fresh service decision for the verified request.
function office(plan, key, { approved, readRelease, readReview, readAcceptance, now = Date.now, timeoutMs = 5000 }) {
  const at = now();
  requireValue(time(at));
  const pinned = checkedRow(plan, approved, at);
  const { ruleVersion } = pinned;
  const option = plan.options[pinned.option];
  requireValue(typeof readRelease === 'function' && typeof readReview === 'function'
    && readRelease !== readReview && readAcceptance !== readReview && readRelease !== readAcceptance);

  async function confirm(timer) {
    const start = timer.check();
    const release = one(await timer.read(signal => readRelease(key, signal)));
    fields(release, ['scope', 'catalog', 'observedAt', 'validUntil', 'status', 'ruleVersion']);
    fresh(plan, release, start, timer);
    requireValue(release.status === 'active' && release.ruleVersion === ruleVersion);
    return release.validUntil;
  }

  async function review(request) {
    try {
      const timer = windowFor(now, timeoutMs);
      let deadline = await confirm(timer);
      const policy = createLaunchOfficePolicy({ binding: plan.binding, ruleVersion, now, timeoutMs,
        readAcceptance: typeof readAcceptance === 'function' ? async (lookup, signal) => {
          const rows = await timer.read(expiry => readAcceptance(lookup, AbortSignal.any([signal, expiry])), deadline);
          const accepted = one(rows);
          requireValue(time(accepted.validUntil));
          deadline = Math.min(deadline, accepted.validUntil);
          return rows;
        } : undefined,
        async readReview(lookup) {
          const started = timer.check(deadline);
          const match = await timer.read(signal => readReview(lookup, signal), deadline);
          fields(match, ['scope', 'hours', 'area', 'serviceName', 'decision']);
          requireValue(match.scope === plan.scope);
          const source = match.decision;
          fields(source, Object.keys(source));
          const row = Object.freeze({ ...source });
          requireValue(time(row.validUntil));
          deadline = Math.min(deadline, row.validUntil);
          // Immediate danger is handled by the base policy even for an
          // unsupported service. A preset must never downgrade it to intake.
          if (row.urgency === 'immediate_danger') return row;
          // A freshly read release cannot renew a cached service decision.
          requireValue(time(row.observedAt) && row.observedAt >= started && row.observedAt >= pinned.at);
          const expected = row.customer === 'new' ? option.newCaller : option.existingCaller;
          requireValue(match.hours === option.hours && match.area === option.area
            && option.services.includes(match.serviceName) && row.nextAction === expected
            && (row.nextAction !== 'warm_transfer' || option.callbackFallback || row.callbackFallbackApproved !== true));
          return row;
        } });
      const result = await timer.read(() => policy.review(request), deadline);
      if (result.disposition !== 'hold') {
        timer.check(deadline);
        const next = await confirm(timer);
        timer.check(Math.min(deadline, next));
      }
      return result;
    } catch {
      return held;
    }
  }
  return Object.freeze({ review, resolveEligibility: async request => (await review(request)).eligibility });
}

/** Build both the private editor and phone policy from one reviewed
 * Development location. Only the trusted host selects this configuration. */
function createLocationSettings(input) {
  const plan = locationSettings(input);
  const key = Object.freeze({ scope: plan.scope, catalog: plan.catalog });
  return Object.freeze({ key,
    initial: (option, actor, at) => revision(plan, null, option, actor, at, 'initial'),
    // A valid draft identifies a selection. It never establishes a release.
    inspectDraft: (row, at) => { requireValue(time(at)); return checkedRow(plan, row, at); },
    editor: options => editor(plan, key, options),
    office: options => office(plan, key, options) });
}

module.exports = { createLocationSettings };
