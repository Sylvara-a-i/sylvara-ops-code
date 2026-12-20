'use strict';

const { createHash } = require('node:crypto');
const { isDeepStrictEqual, types } = require('node:util');
const { developmentSdkReady } = require('./catalyst-insert');

const TABLE = 'DemoMailEnrollmentV1';
const columns = ['ROWID', 'OPERATION_KEY', 'OWNER', 'CONTENT'];
const id = value => typeof value === 'string' && /^[1-9]\d{0,29}$/.test(value);
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const unavailable = () => new Error('Mail challenge readback unavailable.');

function check(ok) {
  if (!ok) throw unavailable();
}

function exact(value, keys) {
  check(value && !types.isProxy(value) && Object.getPrototypeOf(value) === Object.prototype
    && Reflect.ownKeys(value).length === keys.length && keys.every(key => {
      const field = Object.getOwnPropertyDescriptor(value, key);
      return field?.enumerable && Object.hasOwn(field, 'value');
    }));
}

// Only the original project and enrollment identify these slots. No
// challenge, signing key, sender grant or provider-selected key is required.
function aliasReviewSlots(projectId, enrollmentId) {
  check(id(projectId) && digest(enrollmentId));
  const slot = name => createHash('sha256').update(JSON.stringify([name, projectId, enrollmentId])).digest('hex');
  return { registration: slot('demo-mail-registration/1'), claim: slot('demo-mail-challenge-send/1'),
    proof: slot('demo-mail-challenge/1') };
}

function projectRows(result, slots, phase) {
  // SDK 3.4.0 returns one table envelope per row. Never coerce a numeric
  // ROWID, infer a missing table, or copy additional private columns.
  const expected = phase === 'registration' ? [slots.registration] : Object.values(slots);
  check(Array.isArray(result) && !types.isProxy(result) && result.length === expected.length
    && Reflect.ownKeys(result).length === result.length + 1);
  const rows = new Map(), ids = new Set(), owners = new Set();
  for (let index = 0; index < result.length; index++) {
    const entry = Object.getOwnPropertyDescriptor(result, index)?.value;
    exact(entry, [TABLE]);
    const row = entry[TABLE];
    exact(row, columns);
    const { ROWID, OPERATION_KEY, OWNER, CONTENT } = row;
    check(id(ROWID) && !ids.has(ROWID) && expected.includes(OPERATION_KEY) && !rows.has(OPERATION_KEY)
      && typeof OWNER === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(OWNER)
      && !owners.has(OWNER) && typeof CONTENT === 'string'
      && (OPERATION_KEY === slots.registration ? /^[A-Za-z0-9_-]{512}$/.test(CONTENT) : digest(CONTENT)));
    ids.add(ROWID);
    owners.add(OWNER);
    rows.set(OPERATION_KEY, Object.freeze({ ROWID, OPERATION_KEY, OWNER, CONTENT }));
  }
  return Object.freeze(expected.map(key => rows.get(key)));
}

function approvedRead(approval, now, timeoutMs) {
  exact(approval, ['phase', 'projectId', 'enrollmentId', 'readerRef', 'writerRef', 'opensAt', 'expiresAt']);
  const { phase, projectId, enrollmentId, readerRef, writerRef, opensAt, expiresAt } = approval;
  check(Object.isFrozen(approval) && ['registration', 'arrival'].includes(phase)
    && digest(readerRef) && digest(writerRef) && readerRef !== writerRef
    && Number.isSafeInteger(opensAt) && opensAt > 0 && Number.isSafeInteger(expiresAt) && expiresAt > opensAt
    && typeof now === 'function' && Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 5000);
  return aliasReviewSlots(projectId, enrollmentId);
}

// Private reviewer only. The host must independently qualify the principal
// and effective permissions before exposing this narrow SDK capability.
// Read all slots even before sending so a previous attempt cannot be hidden.
async function readAliasChallengeRows(settings) {
  let timer;
  try {
    const settingsKeys = ['enabled', 'reader', 'approval', 'now', 'timeoutMs'];
    const readerKeys = ['environment', 'projectId', 'principalRef', 'table', 'readOnly', 'expiresAt', 'executeZCQLQuery'];
    exact(settings, settingsKeys);
    const { reader, approval, now, timeoutMs } = settings;
    const slots = approvedRead(approval, now, timeoutMs);
    exact(reader, readerKeys);
    const { phase, projectId, readerRef, opensAt, expiresAt } = approval;
    const { executeZCQLQuery, expiresAt: readerExpiry } = reader;
    check(Number.isSafeInteger(readerExpiry) && typeof executeZCQLQuery === 'function');
    const until = Math.min(expiresAt, readerExpiry);
    let previous = opensAt;
    function current() {
      const at = now();
      check(Number.isSafeInteger(at) && at >= previous && at < until && settings.enabled === true
        && settings.reader === reader && settings.approval === approval && settings.now === now
        && settings.timeoutMs === timeoutMs && reader.environment === 'Development' && reader.projectId === projectId
        && reader.principalRef === readerRef && reader.table === TABLE && reader.readOnly === true
        && reader.expiresAt === readerExpiry && reader.executeZCQLQuery === executeZCQLQuery);
      previous = at;
      return at;
    }
    const query = 'SELECT ' + columns.join(', ') + ' FROM ' + TABLE + ' WHERE '
      + Object.values(slots).map(key => "OPERATION_KEY = '" + key + "'").join(' OR ') + ' LIMIT 4';
    const started = current();
    // The SDK has no cancellation argument. A late result must not resume
    // either review or release a replacement query.
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(unavailable()), Math.min(timeoutMs, until - started));
    });
    const result = await Promise.race([reader.executeZCQLQuery(query), deadline]);
    exact(settings, settingsKeys);
    exact(reader, readerKeys);
    check(current() - started < timeoutMs);
    return projectRows(result, slots, phase);
  } catch { throw unavailable(); }
  finally { clearTimeout(timer); }
}

// Use the same Catalyst application for both identities. Role and connection
// names alone cannot establish two distinct principals.
function aliasPrincipalRef(zuid) {
  check(id(zuid));
  return createHash('sha256').update(JSON.stringify(['demo-mail-principal/1', zuid])).digest('hex');
}

// The table endpoints return separate role lists and nest the project ID
// differently. Join by the reviewed role ID, never by display name or position.
function verifyTableAccess(snapshot, approval, access) {
  exact(snapshot, ['environment', 'approval', 'access', 'table', 'permissions', 'scopes']);
  const { projectId } = approval;
  check(snapshot.environment === 'Development' && isDeepStrictEqual(snapshot.approval, approval)
    && isDeepStrictEqual(snapshot.access, access)
    && isDeepStrictEqual(snapshot.table, { table_name: TABLE, table_id: access.tableId, project_id: { id: projectId } }));
  function roles(rows, key) {
    check(Array.isArray(rows) && !types.isProxy(rows) && rows.length > 0);
    const result = new Map();
    for (const row of rows) {
      exact(row, ['role_id', 'role_name', 'project_details', key]);
      check(id(row.role_id) && typeof row.role_name === 'string' && !result.has(row.role_id)
        && isDeepStrictEqual(row.project_details, { id: projectId }));
      result.set(row.role_id, row);
    }
    return result;
  }
  const rights = roles(snapshot.permissions, 'table_permissions');
  const scopes = roles(snapshot.scopes, 'table_scope');
  check(rights.size === scopes.size && Array.from(rights).every(([key, row]) => row.role_name === scopes.get(key)?.role_name));
  const role = rights.get(access.roleId);
  check(role?.role_name === access.roleName && isDeepStrictEqual(role.table_permissions, ['SELECT'])
    && scopes.get(access.roleId).table_scope === 'ORG');
}

// Private Development host only. A custom role name does not prove its
// actual table permissions. Check the independent grant on both sides of
// the query and keep the SDK and the query method inside this boundary.
async function readAliasChallengeFromUser(settings, ready = developmentSdkReady) {
  const controller = new AbortController();
  let timer;
  try {
    const names = ['enabled', 'app', 'approval', 'access', 'readAccess', 'now', 'timeoutMs'];
    exact(settings, names);
    const { app, approval, access, readAccess, now, timeoutMs } = settings;
    approvedRead(approval, now, timeoutMs);
    const { projectId, enrollmentId, phase, readerRef } = approval;
    exact(access, ['tableId', 'orgId', 'userId', 'roleId', 'roleName', 'revision', 'expiresAt']);
    const { tableId, orgId, userId, roleId, roleName, revision, expiresAt } = access;
    check(settings.enabled === true && Object.isFrozen(access) && [tableId, orgId, userId, roleId].every(id)
      && typeof roleName === 'string' && roleName === roleName.trim() && roleName.length > 0
      && !/^(?:app\s+)?(?:admin(?:istrator)?|user)$/i.test(roleName) && digest(revision)
      && Number.isSafeInteger(expiresAt) && typeof readAccess === 'function' && !types.isProxy(app));
    const ref = Object.freeze({ projectId, tableId, enrollmentId, phase });
    const { config, credential, userManagement, zcql, authenticateRequest } = app;
    const { getCurrentUser: scope, getCurrentUserType: principal } = credential;
    const started = now();
    const until = Math.min(approval.expiresAt, expiresAt, started + timeoutMs);
    check(Number.isSafeInteger(started) && started >= approval.opensAt);
    let previous = started;
    function current() {
      const at = now();
      exact(settings, names);
      check(!controller.signal.aborted && Number.isSafeInteger(at) && at >= previous && at < until
        && settings.enabled === true && settings.app === app && settings.approval === approval
        && settings.access === access && settings.readAccess === readAccess && settings.now === now
        && settings.timeoutMs === timeoutMs && ready() === true && app.config === config
        && Object.isFrozen(config) && config.projectId === projectId && config.environment?.toLowerCase() === 'development'
        && app.credential === credential && credential.strictScope === true && credential.getCurrentUser === scope
        && credential.getCurrentUserType === principal && scope.call(credential) === 'user' && principal.call(credential) === 'user'
        && app.userManagement === userManagement && app.zcql === zcql && app.authenticateRequest === authenticateRequest);
      previous = at;
      return at;
    }
    current();
    const users = app.userManagement(), db = app.zcql();
    const { getCurrentUser } = users;
    const { executeZCQLQuery } = db;
    const clients = [users, db].map(service => ({ service, requester: service.requester, send: service.requester.send }));
    check([getCurrentUser, executeZCQLQuery, authenticateRequest].every(fn => typeof fn === 'function')
      && new Set([getCurrentUser, executeZCQLQuery, readAccess]).size === 3);
    function active() {
      const at = current();
      check(app.userManagement() === users && app.zcql() === db && users.getCurrentUser === getCurrentUser
        && db.executeZCQLQuery === executeZCQLQuery && clients.every(({ service, requester, send }) =>
          service.requester === requester && requester.app === app && requester.send === send));
      return at;
    }
    async function verify() {
      active();
      const user = await users.getCurrentUser();
      active();
      check(user.status === 'ACTIVE' && user.is_confirmed === true && user.org_id === orgId
        && (!Object.hasOwn(user, 'zaaid') || user.zaaid === orgId)
        && user.user_id === userId && aliasPrincipalRef(user.zuid) === readerRef
        && user.role_details?.role_id === roleId && user.role_details.role_name === roleName);
      const observed = await readAccess(ref, controller.signal);
      active();
      check(Array.isArray(observed) && !types.isProxy(observed) && observed.length === 1);
      verifyTableAccess(observed[0], approval, access);
    }
    async function run() {
      await verify();
      const remaining = until - active();
      const reader = Object.freeze({ environment: 'Development', projectId, principalRef: readerRef,
        table: TABLE, readOnly: true, expiresAt, executeZCQLQuery(sql) {
          active();
          return db.executeZCQLQuery(sql);
        } });
      const rows = await readAliasChallengeRows({ enabled: true, reader, approval, now: active, timeoutMs: remaining });
      await verify();
      return rows;
    }
    // SDK reads do not accept a signal. A late completion cannot start
    // another call or release a previously observed row.
    const remaining = until - active();
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(unavailable()); }, remaining);
    });
    const result = await Promise.race([run(), deadline]);
    active();
    return result;
  } catch { throw unavailable(); }
  finally { clearTimeout(timer); controller.abort(); }
}

module.exports = { readAliasChallengeRows, aliasReviewSlots, readAliasChallengeFromUser, aliasPrincipalRef };
