'use strict';

const { createHash, randomBytes } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { keyedDigest } = require('../functions/revenue_desk_call_gateway/lib/security');
const { check } = require('./ledger');

const digest = value => createHash('sha256').update(value).digest('hex');
const checkInterval = 5000;
const checkLimit = 12;

// The original claim is durable across workers. A restored cache must
// never start a new receipt window or keep offering an expired action.
function receiptWindowClosed(claimed, at) {
  return !Number.isSafeInteger(claimed) || !Number.isSafeInteger(at)
    || at < claimed || at - claimed > checkInterval * checkLimit;
}

// Local fixture only. Peer processes must agree that a tablet handed to a
// visitor has lost its operator session, including after a restart. Only the
// trusted host can provision a new operator session. There is no unlock URL.
function openTabletAccess({ database, now, keySecret }, sessions) {
  const db = new DatabaseSync(database);
  try {
    db.exec(`PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 2500;
      CREATE TABLE IF NOT EXISTS DemoPresentations (
        source TEXT PRIMARY KEY, viewer TEXT NOT NULL UNIQUE,
        visitKey TEXT NOT NULL UNIQUE REFERENCES DemoVisits,
        expires INTEGER NOT NULL, binding TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS DemoReceiptChecks (
        operationKey TEXT PRIMARY KEY REFERENCES DemoNotifications,
        nextAt INTEGER NOT NULL, attempts INTEGER NOT NULL
      ) STRICT;`);
  } catch (error) {
    db.close();
    throw error;
  }
  const bind = (source, viewer, visitKey, expires) =>
    keyedDigest(keySecret, 'demo-presentation/1', [source, viewer, visitKey, expires]);

  function sessionFor(request) {
    const cookies = (request.headers.get('cookie') ?? '').split(';').map(x => x.trim())
      .filter(x => x.startsWith('__Host-demo='));
    check(cookies.length === 1 && /^__Host-demo=[a-f0-9]{64}$/.test(cookies[0]));
    const key = digest(cookies[0].slice('__Host-demo='.length));
    const lock = db.prepare('SELECT * FROM DemoPresentations WHERE source=? OR viewer=?').get(key, key);
    const session = sessions.get(lock ? lock.source : key);
    check(session && session.expiresAt > now());
    if (!lock) return session;
    check(lock.viewer === key && lock.expires <= session.expiresAt && lock.expires > now()
      && lock.binding === bind(lock.source, key, lock.visitKey, lock.expires));
    return { owner: session.owner, digest: key, role: 'viewer', visitKey: lock.visitKey, expiresAt: lock.expires };
  }

  function present(session, plan) {
    const { visitKey, expiresAt } = plan.route;
    const expires = Math.min(expiresAt, session.expiresAt);
    const token = randomBytes(32).toString('hex');
    const viewer = digest(token);
    const at = now();
    check(expires > at && session.role !== 'viewer' && !sessions.has(viewer));
    const inserted = db.prepare(`INSERT INTO DemoPresentations
      SELECT ?, ?, visitKey, ?, ? FROM DemoVisits
      WHERE visitKey=? AND owner=? AND closed IS NULL AND prepared<=? AND expires>?`)
      .run(session.digest, viewer, expires, bind(session.digest, viewer, visitKey, expires),
        visitKey, session.owner, at, at);
    check(inserted.changes === 1);
    return `__Host-demo=${token}; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.ceil((expires - at) / 1000)}`;
  }

  // Devices using this database also share a local attempt counter.
  // No dispatch claim, office acknowledgment or human action is created here.
  function reserveReceiptCheck(row) {
    const at = now();
    if (!row?.status || row.conflict || row.status === 'failed' || row.inboxRef
      || receiptWindowClosed(row.claimed, at)) return false;
    return db.prepare(`INSERT INTO DemoReceiptChecks VALUES (?, ?, 1)
      ON CONFLICT(operationKey) DO UPDATE SET nextAt=excluded.nextAt, attempts=attempts+1
      WHERE nextAt<=? AND attempts<?`).run(row.operationKey, at + checkInterval, at, checkLimit).changes === 1;
  }

  return { sessionFor, present, reserveReceiptCheck, close: () => db.close() };
}

module.exports = { openTabletAccess, receiptWindowClosed };
