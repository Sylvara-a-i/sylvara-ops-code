'use strict';

const { isDeepStrictEqual: same, types } = require('node:util');
const { bounded } = require('../launch-catch-handoff');
const { bindDeliveryAudit } = require('../sales-demo/catalyst-effects');
const { developmentSdkReady, insertDirectVisitOnce } = require('../sales-demo/catalyst-insert');
const { check } = require('../sales-demo/ledger');
const { linkFor, directVisits } = require('../sales-demo/tablet-binding');
const { findLink, persistLink, selectedStart, selectedVisit } = directVisits;
const { createJournal } = require('./journal');
const { deliveryVisit, createVisitGuard } = require('./visit');

function fields(value, names) {
  check(value && !types.isProxy(value) && Object.getPrototypeOf(value) === Object.prototype
    && Reflect.ownKeys(value).length === names.length && names.every(name =>
      Object.hasOwn(Object.getOwnPropertyDescriptor(value, name) ?? {}, 'value')));
}

/**
 * Private preparation only. The approved assignment can be read back on a
 * cold worker. An incomplete owner is never permission to finish its write.
 */
function createDirectAssignment(options = {}, dependencies) {
  if (options.enabled !== true) return undefined;
  const names = ['enabled', 'source', 'selector', 'keySecret', 'review', 'now', 'timeoutMs',
    'reader', 'readApproval', 'writer', 'effects',
    ...['selected', 'mode', 'requireWorker'].filter(k => Object.hasOwn(options, k))];
  fields(options, names);
  const pinned = Object.freeze({ ...options });
  const { reader, writer, effects, keySecret, now, timeoutMs } = pinned;
  const reviewed = [pinned.selector, pinned.source, pinned.selected, pinned.review];
  const snapshot = structuredClone(reviewed);
  const { config, credential, datastore } = writer;
  const visit = deliveryVisit(pinned);
  const { selection, plan, release } = visit;
  const journal = createJournal({ effects, keySecret, release, visit, now });
  const guard = createVisitGuard({ ...pinned, visit, journal });
  const { permit } = guard;
  const proof = Object.freeze({ release, visitKey: plan.route.visitKey });
  const offline = dependencies !== undefined;
  if (offline) {
    fields(dependencies, ['offline', 'insertAssignment']);
    check(dependencies.offline === true && typeof dependencies.insertAssignment === 'function');
  }
  const insert = offline ? dependencies.insertAssignment : insertDirectVisitOnce;

  function targets() {
    // Recheck the complete host before the SDK consumes the Link body.
    // A reader or writer can lose its scope while authentication is pending.
    if (Object.hasOwn(pinned, 'requireWorker')) check(pinned.requireWorker() === undefined);
    fields(options, names);
    check(names.every(k => options[k] === pinned[k]) && same(reviewed, snapshot) && reader !== writer
      && reader.credential !== credential && writer.credential === credential
      && writer.config === config && Object.isFrozen(config) && config.projectId === selection.projectId
      && config.environment?.toLowerCase() === 'development' && typeof datastore === 'function'
      && writer.datastore === datastore && credential.strictScope === true
      && credential.getCurrentUser() === 'admin' && credential.getCurrentUserType() === 'admin'
      && typeof effects.recordProgress === 'function');
    if (offline) {
      check(!process.env.X_ZOHO_CATALYST_ENVIRONMENT && !writer.authenticateRequest);
      bindDeliveryAudit(effects, keySecret, true);
    } else check(developmentSdkReady());
  }
  targets();

  async function prepare(signal) {
    function current() {
      guard.current(signal);
      targets();
    }
    // A late SDK response can outlive this attempt. Recheck even when the
    // shared writer schedules an independent lookup after a lost response.
    const auditor = { config: reader.config, zcql() { current(); return reader.zcql(); } };
    const readStart = () => selectedStart(reader, selection, now, timeoutMs, current);
    async function checkStart(phase) {
      current();
      await guard.authority(signal, phase);
      check(same(scope, await readStart()));
      current();
    }
    current();
    await guard.authority(signal);
    current();
    // The approved selector already fixes the Link key. Never share this
    // preflight with the fresh Start check immediately before a write.
    const [scope, existing, [owner, prepared]] = await Promise.all([
      readStart(), findLink(auditor, selection, timeoutMs),
      journal.batch([['prepare_owner', permit], ['prepared', permit]]),
    ]);
    current();
    const expected = JSON.parse(linkFor(scope, plan, keySecret).CONTENT);
    if (existing) {
      check(same(existing, expected) && same(owner, proof) && same(prepared, proof));
      await guard.verify(signal);
      current();
      return 'verified';
    }
    check(owner === null && prepared === null);
    await checkStart('unassigned');
    // Win the durable key first. An ambiguous insert can be reconciled by
    // this invocation only, after the transport actually offered the row.
    check(await journal.claim('prepare_owner', permit, proof, signal));
    current();
    let dispatched = false;
    const link = await persistLink({ scope, plan, secret: keySecret, writer, auditor, timeoutMs,
      requireCurrent: current,
      beforeInsert: () => checkStart('reserved'),
      insertAssignment: (target, row, beforeWrite) => insert(target, row, () => {
        check(!dispatched && beforeWrite() === true);
        dispatched = true;
        return true;
      }),
    });
    check(dispatched && same(link, expected));
    current();
    await guard.authority(signal, 'reserved');
    const observed = await selectedVisit(reader, selection, now, timeoutMs, signal, current);
    check(same(observed.scope, scope) && same(observed.link, expected));
    current();
    check(await journal.claim('prepared', permit, proof, signal));
    await guard.verify(signal);
    current();
    return 'prepared';
  }

  async function bind(...args) {
    const attempt = new AbortController();
    try {
      if (args.length > 1 || (args.length && !(args[0] instanceof AbortSignal))) return 'held';
      // A canceled operator request must also stop a delayed SDK lookup
      // from dispatching a link or publishing an incomplete preparation.
      const signal = args.length ? AbortSignal.any([attempt.signal, args[0]]) : attempt.signal;
      signal.throwIfAborted();
      const result = await bounded(() => prepare(signal), timeoutMs);
      signal.throwIfAborted();
      return result;
    } catch { return 'held'; }
    finally { attempt.abort(); }
  }
  return Object.freeze({ bind });
}

module.exports = { createDirectAssignment };
