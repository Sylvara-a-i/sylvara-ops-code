'use strict';

const assert = require('node:assert/strict');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createLaunchQaOperationStore } = require('../../functions/revenue_desk_call_gateway/lib/catalyst-store');

// The physical table name follows the QA schema. All rows and SDK calls below
// are local to the temporary SQLite fixture.
const table = 'LaunchQaHandoffs';

function withRowId(row) {
  return { ...row, ROWID: String(row.ROWID) };
}

// Separate from the existing Catalyst handoff table. A single SQL insert
// reserves *all* inbound identities, including across independent connections.
// This tests the required transaction semantics without assuming hosted parity.
function openAdmissions(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS LaunchAdmissions (
    authorizationId TEXT NOT NULL UNIQUE, journeyId TEXT NOT NULL UNIQUE,
    routeId TEXT NOT NULL, routeKey TEXT NOT NULL,
    carrierCallRef TEXT NOT NULL UNIQUE, consentReceiptRef TEXT NOT NULL UNIQUE,
    transferRef TEXT NOT NULL UNIQUE, callKey TEXT NOT NULL PRIMARY KEY,
    signedAt INTEGER NOT NULL, admissionKey TEXT NOT NULL UNIQUE,
    operationKey TEXT NOT NULL UNIQUE, legRef TEXT UNIQUE, terminalKey TEXT UNIQUE
  ) STRICT`);
  const reserve = db.prepare(`INSERT INTO LaunchAdmissions
    (authorizationId, journeyId, routeId, routeKey, carrierCallRef, consentReceiptRef,
     transferRef, callKey, signedAt, admissionKey, operationKey)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`);
  const bind = db.prepare(`UPDATE LaunchAdmissions SET legRef = ?, terminalKey = ?
    WHERE callKey = ? AND legRef IS NULL AND terminalKey IS NULL`);
  const lookup = db.prepare('SELECT * FROM LaunchAdmissions WHERE callKey = ?');
  return {
    claim(m) {
      return reserve.run(m.authorizationId, m.journeyId, m.routeId, m.routeKey,
        m.carrierCallRef, m.consentReceiptRef, m.transferRef, m.callKey, m.signedAt,
        m.admissionKey, m.operationKey).changes === 1;
    },
    find(key) {
      const row = lookup.get(key);
      if (!row) return null;
      const { legRef, terminalKey, ...mapping } = row;
      return { mapping, legRef, terminalKey };
    },
    attach(key, legRef, terminalKey) {
      return bind.run(legRef, terminalKey, key).changes === 1;
    },
  };
}

// Open the same temporary file again for an independent connection or a
// restart. SQLite owns the unique index, commits and compare-and-swap writes.
function openLaunchStore(databasePath) {
  const relative = path.relative(tmpdir(), databasePath);
  assert.ok(relative && relative !== '..' && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative), 'Use a database file in the temporary directory');
  const db = new DatabaseSync(databasePath);
  db.exec(`CREATE TABLE IF NOT EXISTS ${table} (
    ROWID INTEGER PRIMARY KEY,
    OPERATION_KEY TEXT NOT NULL UNIQUE,
    OPERATION_VERSION INTEGER NOT NULL,
    CONTRACT_VERSION TEXT,
    CLIENT_ID TEXT,
    BINDING_JSON TEXT,
    PAYLOAD_JSON TEXT,
    PAYLOAD_DIGEST TEXT,
    QUALIFICATION_VERSION TEXT,
    STATUS TEXT,
    SEND_TOKEN TEXT,
    CLAIM_EXPIRES_AT TEXT,
    PROVIDER_RESULT_REFERENCE TEXT,
    ACCEPTANCE_JSON TEXT,
    CREATED_AT TEXT,
    UPDATED_AT TEXT
  ) STRICT`);

  const faults = {};
  async function insertRow(row) {
    await faults.beforeInsert?.(row);
    // The store validates column names before calling insertRow.
    const columns = Object.keys(row);
    const placeholders = columns.map(() => '?').join(', ');
    const inserted = db.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${placeholders})`)
      .run(...Object.values(row));
    await faults.afterInsert?.(row);
    return { ...row, ROWID: String(inserted.lastInsertRowid) };
  }

  // Execute the actual SELECT and version-predicated UPDATE emitted by the
  // gateway. Hooks can interrupt either side of a committed write or read.
  async function executeZCQLQuery(sql) {
    if (sql.startsWith(`SELECT * FROM ${table} WHERE `)) {
      await faults.beforeRead?.(sql);
      const result = db.prepare(sql).all().map((row) => ({ [table]: withRowId(row) }));
      await faults.afterRead?.(sql);
      return result;
    }
    assert.ok(sql.startsWith(`UPDATE ${table} SET `), 'Unexpected synthetic store statement');
    await faults.beforeUpdate?.(sql);
    db.prepare(sql).run();
    await faults.afterUpdate?.(sql);
    return [];
  }

  const app = {
    datastore: () => ({
      table(name) {
        assert.equal(name, table);
        return { insertRow };
      },
    }),
    zcql: () => ({ executeZCQLQuery }),
  };
  return {
    app,
    admissions: openAdmissions(db),
    store: createLaunchQaOperationStore(app, { environment: 'development', table, platformTimeoutMs: 5000 }),
    table,
    close: () => db.close(),
    rows: () => db.prepare(`SELECT * FROM ${table} ORDER BY ROWID`).all().map(withRowId),
    // Simulate an independent writer corrupting a row. Keep this fixture-only
    // access outside the worker's table-store interface.
    corruptRow(rowId, version, patch) {
      const fields = Object.keys(patch);
      assert.ok(fields.length && fields.every(field => ['ACCEPTANCE_JSON', 'CLAIM_EXPIRES_AT',
        'OPERATION_VERSION', 'UPDATED_AT'].includes(field)));
      const assignments = fields.map(field => field + ' = ?').join(', ');
      const result = db.prepare(`UPDATE ${table} SET ${assignments} WHERE ROWID = ? AND OPERATION_VERSION = ?`)
        .run(...fields.map(field => patch[field]), rowId, version);
      assert.equal(result.changes, 1);
    },
    faults,
  };
}

module.exports = { openLaunchStore };
