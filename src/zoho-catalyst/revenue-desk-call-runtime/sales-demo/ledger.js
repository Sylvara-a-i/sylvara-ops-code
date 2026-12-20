'use strict';

const { readFileSync } = require('node:fs');
const { isAbsolute, join } = require('node:path');
const { randomUUID } = require('node:crypto');

function check(ok) {
  if (!ok) throw new Error('Demo evidence unavailable.');
}

// The local provider is deliberately file-backed. No memory-only fallback or
// implicit table access on the existing Launch or Free Test storage accounts.
function openLedger(filename, now, verifyPair) {
  check(typeof filename === 'string' && isAbsolute(filename) && filename.endsWith('.demo.sqlite'));
  return createLedger(filename, now, verifyPair);
}

// A cold Development worker reconstructs facts from the shared claims and
// sealed progress records. This cache can never confer a dispatch right.
// The durable ledger used for rehearsal never falls back to this database.
async function withWorkerView(now, verifyPair, read) {
  const ledger = createLedger(':memory:', now, verifyPair);
  try { return await read(ledger); }
  finally { ledger.close(); }
}

function createLedger(filename, now, verifyPair) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(filename);
  try { db.exec(readFileSync(join(__dirname, 'schema.sql'), 'utf8')); }
  catch (error) { db.close(); throw error; }
  const get = (sql, ...params) => db.prepare(sql).get(...params);
  const run = (sql, ...params) => db.prepare(sql).run(...params).changes;
  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      db.exec('COMMIT');
      return value;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }

  function insertVisit(plan, prepared, closed = null) {
    const { visitKey, authorizationId, journeyId, opensAt, expiresAt } = plan.route;
    check(Number.isSafeInteger(prepared) && opensAt <= prepared && prepared <= now() && prepared < expiresAt);
    check(closed === null ? now() < expiresAt
      : Number.isSafeInteger(closed) && prepared < closed && closed <= now() && closed <= expiresAt);
    check(run('INSERT INTO DemoVisits VALUES (?,?,?,?,?,?,?,?,?)', visitKey, plan.owner,
      plan.lineKey, authorizationId, journeyId, JSON.stringify(plan), prepared, expiresAt, closed) === 1);
  }

  function prepare(plan) {
    transaction(() => {
      const at = now();
      run('UPDATE DemoVisits SET closed=? WHERE expires<=? AND closed IS NULL', at, at);
      insertVisit(plan, at);
      active(plan);
    });
  }

  function visit(plan) {
    const row = get('SELECT * FROM DemoVisits WHERE visitKey=?', plan.route.visitKey);
    const at = now();
    check(row && row.owner === plan.owner && row.lineKey === plan.lineKey && row.prepared <= at
      && row.expires === plan.route.expiresAt && row.snapshot === JSON.stringify(plan));
    return row;
  }

  function active(plan) {
    const row = visit(plan);
    check(row.closed === null && now() < row.expires);
    return row.prepared;
  }

  function isClosed(plan) {
    const row = visit(plan);
    return row.closed !== null || now() >= row.expires;
  }

  function closeVisit(plan) {
    transaction(() => {
      active(plan);
      check(run('UPDATE DemoVisits SET closed=? WHERE visitKey=? AND closed IS NULL', now(), plan.route.visitKey) === 1);
    });
  }

  function insertAdmission(visitKey, mapping) {
    const { callKey, admissionKey, operationKey, carrierCallRef, carrierLegRef, consentReceiptRef } = mapping;
    return run(`INSERT INTO DemoCalls
      (visitKey,callKey,admissionKey,operationKey,parent,bridge,receipt,mapping)
      VALUES (?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`, visitKey, callKey, admissionKey, operationKey,
    carrierCallRef, carrierLegRef, consentReceiptRef, JSON.stringify(mapping)) === 1;
  }

  function admissions(plan) {
    const { visitKey } = plan.route;
    return {
      isClosed: () => isClosed(plan),
      claim(mapping) {
        return transaction(() => {
          active(plan);
          return insertAdmission(visitKey, mapping);
        });
      },
      find(callKey) {
        visit(plan);
        const row = get('SELECT * FROM DemoCalls WHERE visitKey=? AND callKey=? AND conflict=0', visitKey, callKey);
        if (!row) return null;
        const m = JSON.parse(row.mapping);
        check(row.callKey === m.callKey && row.operationKey === m.operationKey && row.admissionKey === m.admissionKey
          && row.parent === m.carrierCallRef && row.bridge === m.carrierLegRef && row.receipt === m.consentReceiptRef);
        return { mapping: m, terminalKey: null, legRef: null };
      },
    };
  }

  // An authenticated contradiction poisons the join. A later exact replay
  // cannot silently choose which version of the event to use.
  function observe(plan, mapping, event) {
    return transaction(() => {
      const { callKey, operationKey } = mapping;
      const saved = admissions(plan).find(callKey);
      check(saved && JSON.stringify(saved.mapping) === JSON.stringify(mapping));
      const { kind, common, digest, facts } = event;
      run('INSERT INTO DemoEvents VALUES (?,?,?,?,?) ON CONFLICT DO NOTHING',
        callKey, kind, common, digest, facts);
      const records = db.prepare('SELECT * FROM DemoEvents WHERE callKey=?').all(callKey);
      const thisEvent = records.find(r => r.kind === kind);
      if (!thisEvent || thisEvent.digest !== digest || thisEvent.facts !== facts
        || records.some(r => r.common !== common) || event.invalid) {
        run('UPDATE DemoCalls SET conflict=1 WHERE callKey=?', callKey);
        return 'conflict';
      }
      if (records.length !== 2) return 'waiting';
      const request = verifyPair(plan, mapping, records.find(r => r.kind === 'call_ended'),
        records.find(r => r.kind === 'call_analyzed'));
      const { evidenceKey, payloadDigest, report } = request;
      const first = run('INSERT INTO DemoRequests VALUES (?,?,?,?) ON CONFLICT DO NOTHING',
        operationKey, evidenceKey, payloadDigest, report);
      const row = get('SELECT * FROM DemoRequests WHERE operationKey=?', operationKey);
      check(row?.report === report && row.evidenceKey === evidenceKey && row.payloadDigest === payloadDigest);
      return first ? 'created' : 'replay';
    });
  }

  function current(plan) {
    visit(plan);
    const row = get(`SELECT c.operationKey, c.callKey, c.conflict, c.admissionKey,
      (SELECT COUNT(*) FROM DemoEvents e WHERE e.callKey=c.callKey) AS events,
      r.report, r.evidenceKey, r.payloadDigest, n.messageKey, n.status, n.claimed, n.providerRef, n.rejectionRef,
      n.inboxRef, n.receivedAt, n.officeRef, n.acknowledgedAt FROM DemoCalls c LEFT JOIN DemoRequests r USING(operationKey)
      LEFT JOIN DemoNotifications n USING(operationKey) WHERE c.visitKey=?`, plan.route.visitKey);
    // A refusal consumes the visit. Avoid showing a new dial invitation
    // when the only authorized attempt has already ended before admission.
    if (!row) {
      const voiceState = get(`SELECT c.callKey, EXISTS(SELECT 1 FROM DemoVoiceSteps s
        WHERE s.callKey=c.callKey AND s.stage IN ('blocked','call.hangup')) AS conflict
        FROM DemoVoiceCalls c WHERE c.visitKey=?`, plan.route.visitKey);
      if (voiceState) return { ...voiceState, events: 0 };
    }
    // Reconstruct from the two independently signed observations every time.
    // A partial or altered stored report may neither render nor trigger mail.
    if (row && !row.conflict && row.report !== null) {
      check(row.events === 2);
      const { mapping } = admissions(plan).find(row.callKey);
      const read = kind => get('SELECT * FROM DemoEvents WHERE callKey=? AND kind=?', row.callKey, kind);
      const verified = verifyPair(plan, mapping, read('call_ended'), read('call_analyzed'));
      check(row.report === verified.report && row.evidenceKey === verified.evidenceKey
        && row.payloadDigest === verified.payloadDigest);
    }
    return row;
  }

  function mailCandidate(plan, request) {
    active(plan);
    const row = current(plan);
    check(row?.conflict === 0 && row.events === 2 && row.report === request.report
      && row.operationKey === request.operationKey && row.evidenceKey === request.evidenceKey
      && row.payloadDigest === request.payloadDigest);
    return row;
  }

  function claim(plan, request, messageKey) {
    return transaction(() => {
      const row = mailCandidate(plan, request);
      const token = randomUUID();
      const claimed = now();
      if (!run(`INSERT INTO DemoNotifications (operationKey,messageKey,ownerToken,claimed,status)
        VALUES (?,?,?,?,'pending') ON CONFLICT DO NOTHING`, row.operationKey, messageKey, token, claimed)) return null;
      const owner = get('SELECT * FROM DemoNotifications WHERE operationKey=?', row.operationKey);
      check(owner?.ownerToken === token && owner.status === 'pending' && owner.messageKey === messageKey
        && owner.claimed === claimed && owner.providerRef === null && owner.inboxRef === null);
      return token;
    });
  }

  // Restore only independently verified facts, including the original claim
  // time. No send token leaves this transaction, even for a pending result.
  function restoreMail(plan, prior, saved, recordAcceptance) {
    return transaction(() => {
      const row = current(plan);
      const { messageKey, claimed, status, providerRef, rejectionRef, inboxRef, receivedAt, officeRef, acknowledgedAt } = saved;
      check(row?.conflict === 0 && row.events === 2 && row.report && JSON.stringify(row) === JSON.stringify(prior)
        && claimed >= visit(plan).prepared && claimed < plan.route.expiresAt && claimed <= now());
      if (row.status === null) {
        check(run(`INSERT INTO DemoNotifications
          (operationKey,messageKey,ownerToken,claimed,status,providerRef,rejectionRef,inboxRef,receivedAt,officeRef,acknowledgedAt)
          VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`,
        row.operationKey, messageKey, randomUUID(), claimed, status, providerRef, rejectionRef,
        inboxRef, receivedAt, officeRef, acknowledgedAt) === 1);
      } else {
        check(row.messageKey === messageKey && row.claimed === claimed
          && (row.status === 'pending' || (row.status === status && row.providerRef === providerRef
            && row.rejectionRef === rejectionRef))
          && (row.inboxRef === null || (row.inboxRef === inboxRef && row.receivedAt === receivedAt))
          && (row.officeRef === null || (row.officeRef === officeRef && row.acknowledgedAt === acknowledgedAt)));
        if (row.status !== status || row.inboxRef !== inboxRef || row.officeRef !== officeRef) {
          check(run(`UPDATE DemoNotifications SET status=?,providerRef=?,rejectionRef=?,inboxRef=?,receivedAt=?,officeRef=?,acknowledgedAt=?
            WHERE operationKey=? AND messageKey=?`,
          status, providerRef, rejectionRef, inboxRef, receivedAt, officeRef, acknowledgedAt, row.operationKey, messageKey) === 1);
        }
      }
      recordAcceptance();
      const restored = current(plan);
      check(restored.messageKey === messageKey && restored.claimed === claimed && restored.status === status
        && restored.providerRef === providerRef && restored.rejectionRef === rejectionRef
        && restored.inboxRef === inboxRef && restored.receivedAt === receivedAt
        && restored.officeRef === officeRef && restored.acknowledgedAt === acknowledgedAt);
      return restored;
    });
  }

  // A lost response never reopens the claim. An inbox observation is allowed
  // to stand independently even if the submission result was never recorded.
  function settle(operationKey, token, receipt, rejection) {
    const status = receipt ? 'accepted' : rejection ? 'failed' : 'uncertain';
    check(run(`UPDATE DemoNotifications SET status=?,providerRef=?,rejectionRef=?
      WHERE operationKey=? AND ownerToken=? AND status='pending'`,
    status, receipt, rejection, operationKey, token) === 1);
    const row = get('SELECT * FROM DemoNotifications WHERE operationKey=?', operationKey);
    check(row?.status === status && row.providerRef === receipt && row.ownerToken === token
      && row.rejectionRef === rejection);
  }

  function reconcile(plan, prior, inboxRef, receivedAt, officeRef = null, acknowledgedAt = null) {
    transaction(() => {
      const row = current(plan);
      check(row?.operationKey === prior.operationKey && row.conflict === 0 && row.messageKey === prior.messageKey
        && row.status === prior.status && row.inboxRef === prior.inboxRef && row.officeRef === prior.officeRef);
      check(run(`UPDATE DemoNotifications SET inboxRef=?,receivedAt=?,officeRef=?,acknowledgedAt=?
        WHERE operationKey=? AND messageKey=? AND inboxRef IS ? AND officeRef IS ?`,
      inboxRef, receivedAt, officeRef, acknowledgedAt, row.operationKey, row.messageKey, row.inboxRef, row.officeRef) === 1);
      const result = current(plan);
      check(result.inboxRef === inboxRef && result.officeRef === officeRef
        && result.receivedAt === receivedAt && result.acknowledgedAt === acknowledgedAt);
    });
  }

  function cacheCall(plan, callKey, identity) {
    run('INSERT INTO DemoVoiceCalls VALUES (?,?,?) ON CONFLICT DO NOTHING',
      plan.route.visitKey, callKey, identity);
    const row = get('SELECT * FROM DemoVoiceCalls WHERE callKey=?', callKey);
    check(row?.visitKey === plan.route.visitKey && row.identity === identity);
  }

  // The signature and stage-specific authorization are checked by the
  // provider adapter. Only one contender can own a command-bearing step.
  const voice = Object.freeze({
    restoreMail,
    mailAvailable: (plan, request) => mailCandidate(plan, request).status === null,
    // Serialize the final keypad read and start claim with any in-flight
    // digit observation on another connection. Never await a provider here.
    transition: transaction,
    unresolved: () => Boolean(get(`SELECT 1 FROM DemoVoiceCalls c WHERE NOT EXISTS
      (SELECT 1 FROM DemoVoiceSteps s WHERE s.callKey=c.callKey AND s.stage='call.hangup') LIMIT 1`)),
    bind: (plan, key, identity) => transaction(() => {
      active(plan);
      cacheCall(plan, key, identity);
    }),
    // Install the verified historical facts as one local cache entry. Never
    // reprepare, extend or reopen a visit to make a late event fit.
    restoreAnswer(plan, callKey, answer, storeSteps) {
      transaction(() => {
        check(plan.route.visitKey === answer.visit);
        if (!get('SELECT 1 FROM DemoVisits WHERE visitKey=?', answer.visit)) insertVisit(plan, answer.prepared);
        check(active(plan) === answer.prepared);
        cacheCall(plan, callKey, answer.identity);
        storeSteps();
      });
    },
    // Only rehydrate an independently verified, already admitted call.
    // Insert it closed so it cannot displace the new owner of the line.
    restoreClosed(plan, callKey, answer, closedAt, mapping, storeSteps) {
      transaction(() => {
        check(plan.route.visitKey === answer.visit && mapping.callKey === callKey
          && Number.isSafeInteger(closedAt) && answer.prepared < closedAt
          && closedAt <= now() && closedAt <= plan.route.expiresAt);
        if (!get('SELECT 1 FROM DemoVisits WHERE visitKey=?', answer.visit)) {
          insertVisit(plan, answer.prepared, closedAt);
        }
        const saved = visit(plan);
        check(saved.prepared === answer.prepared && (saved.closed === null || saved.closed === closedAt));
        if (saved.closed === null) {
          check(run('UPDATE DemoVisits SET closed=? WHERE visitKey=? AND closed IS NULL', closedAt, answer.visit) === 1);
        }
        cacheCall(plan, callKey, answer.identity);
        insertAdmission(answer.visit, mapping);
        check(JSON.stringify(admissions(plan).find(callKey)?.mapping) === JSON.stringify(mapping));
        storeSteps();
      });
    },
    find: key => get(`SELECT v.snapshot,c.identity FROM DemoVoiceCalls c JOIN DemoVisits v USING(visitKey)
      WHERE c.callKey=?`, key),
    step: (key, stage) => get('SELECT observation,seal FROM DemoVoiceSteps WHERE callKey=? AND stage=?', key, stage),
    stepOwner: seal => get('SELECT callKey,stage FROM DemoVoiceSteps WHERE seal=?', seal),
    append(key, stage, observation, seal) {
      return run('INSERT INTO DemoVoiceSteps VALUES (?,?,?,?) ON CONFLICT DO NOTHING',
        key, stage, observation, seal) === 1;
    },
    block(key) {
      run('UPDATE DemoCalls SET conflict=1 WHERE callKey=?', key);
    },
  });

  return Object.freeze({ prepare, active, visit, isClosed, closeVisit, admissions, observe, current, claim, settle, reconcile, voice,
    byVisit: key => get('SELECT snapshot FROM DemoVisits WHERE visitKey=?', key),
    admitted: key => get(`SELECT v.snapshot FROM DemoVisits v JOIN DemoCalls c USING(visitKey)
      WHERE c.callKey=?`, key),
    unresolved(owner, page) {
      check(Number.isSafeInteger(page) && page >= 1 && page <= 999999);
      // Prioritize unverified deliveries over missing human acknowledgments.
      // The extra row determines whether another page exists.
      const rows = db.prepare(`SELECT v.snapshot, v.prepared, n.inboxRef IS NULL AS awaitingInbox
        FROM DemoVisits v JOIN DemoCalls c USING(visitKey) JOIN DemoNotifications n USING(operationKey)
        WHERE v.owner=? AND c.conflict=0 AND n.officeRef IS NULL AND n.status <> 'failed'
        AND (v.closed IS NOT NULL OR v.expires<=?)
        ORDER BY awaitingInbox DESC, v.prepared, v.visitKey LIMIT 21 OFFSET ?`).all(owner, now(), (page - 1) * 20);
      return { rows: rows.slice(0, 20), more: rows.length > 20 };
    },
    consumed: plan => Boolean(get('SELECT 1 FROM DemoVisits WHERE permit=? OR journey=?',
      plan.route.authorizationId, plan.route.journeyId)),
    ownerVisit: owner => get('SELECT snapshot FROM DemoVisits WHERE owner=? AND closed IS NULL AND expires>?', owner, now()),
    lineVisit: key => get('SELECT snapshot FROM DemoVisits WHERE lineKey=? AND closed IS NULL AND expires>?', key, now()),
    close: () => db.close() });
}

module.exports = { openLedger, withReceiptView: withWorkerView, withWorkerView, check };
