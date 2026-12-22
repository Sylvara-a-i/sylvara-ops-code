'use strict';

const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const { createDirectOperator } = require('./direct-operator');
const { hash } = require('./visit-journal');
const { linkFor } = require('./tablet-binding');
const { createVisitOwner } = require('../direct-voice');
const { deliveryVisit } = require('../direct-voice/visit');
const { fixture } = require('../direct-voice/test-fixture');

// Use the call worker's original assignment and restricted reader. Only
// the operator's browser session and legacy journal SDK are simulated here.
function tablet(mode = 'alias', saved, manualReview = false, assignment) {
  const f = assignment?.f ?? fixture('a', undefined, { mode });
  return tabletForCall(f, { saved, manualReview, assignment });
}

function tabletForCall(f, { saved, manualReview = false, assignment } = {}) {
  const { scope, delivery, db, state } = f;
  const { projectId, operator } = scope;
  const { plan } = deliveryVisit(delivery);
  const rows = [
    f.start,
    { ROWID: '2', ...linkFor(scope, plan, delivery.keySecret) },
  ];
  const target = { ...delivery, effects: db.alias(false) };
  if (delivery.mode === 'qualification') {
    delete target.mailFrom;
    delete target.qaMailbox;
  }
  if (manualReview) {
    const select = target.reader.zcql;
    target.reader.zcql = () => ({ executeZCQLQuery(sql) {
      const key = /^SELECT \* FROM DemoDirectVisitsV1 WHERE OPERATION_KEY = '([a-f0-9]{64})' LIMIT 2$/.exec(sql);
      if (!key) return select().executeZCQLQuery(sql);
      return rows.filter(row => row.OPERATION_KEY === key[1] && (row.EVENT_KIND !== 'failure_review' || !state.hideReview));
    } });
  }
  const user = { status: 'ACTIVE', is_confirmed: true, email_id: 'operator-a', user_id: '99',
    role_details: { role_name: 'App User' } };
  const binding = { operatorDigest: operator, job: { projectId }, origin: 'https://demo.development.catalystserverless.com',
    operatorSubjectDigest: hash(JSON.stringify(['catalyst-operator/1', projectId, user.user_id])) };
  const env = { X_ZOHO_CATALYST_ENVIRONMENT: 'Development' };
  const lookups = [];
  const host = { enabled: true, now: delivery.now, env, binding,
    async resolveDirect(selector, signal) {
      lookups.push(selector);
      assert.ok(Object.isFrozen(selector) && !signal.aborted);
      if (state.unavailable) throw new Error('private reader failure');
      return target;
    } };
  if (saved) {
    host.savedLead = Object.freeze({ hostSha256: hash('saved-host'), eventKeySha256: hash('saved-event'),
      receiptKeySha256: hash(saved === 'pinned' ? delivery.keySecret : 'different') });
    host.resolve = async () => { state.leadLookups++; throw new Error('no current CRM selection'); };
    state.leadLookups = 0;
  }
  const config = { environment: 'Development', projectId };
  const scopes = [];
  const transport = {
    ready: () => true,
    initialize(req, { scope }) {
      scopes.push(scope);
      if (scope === 'user') return { config, userManagement: () => ({ getCurrentUser: () => user }) };
      assert.equal(scope, 'admin');
      return { config, zcql: () => ({ executeZCQLQuery(sql) {
        const byKey = /WHERE (OPERATION_KEY|REVISION_KEY) = '([a-f0-9]{64})' LIMIT 2$/.exec(sql);
        if (byKey && state.failedLookup === byKey[2]) throw new Error('Lookup unavailable');
        if (byKey) return rows.filter(row => row[byKey[1]] === byKey[2]);
        assert.match(sql, /EVENT_KIND = 'visit' ORDER BY CREATEDTIME DESC LIMIT 1$/);
        state.onHead?.();
        return rows.filter(row => row.EVENT_KIND === 'visit').slice(-1);
      } }) };
    },
    insertVisit(_, row) {
      if (rows.some(previous => previous.OPERATION_KEY === row.OPERATION_KEY)) return 'duplicate';
      rows.push({ ...row, ROWID: String(rows.length + 1) });
      if (row.EVENT_KIND === 'failure_review' && state.reviewLost) throw new Error('lost response');
      return 'success';
    },
  };
  let visitOwner;
  if (assignment) {
    rows.pop();
    const { insertAssignment } = assignment.offline;
    const offline = { offline: true, async insertAssignment(...args) {
      const result = await insertAssignment(...args);
      rows.push(state.assigned);
      return result;
    } };
    visitOwner = createVisitOwner({ enabled: true, visits: [{ assignment: assignment.options,
      voice: assignment.voice }] }, offline);
  }
  const handler = createDirectOperator(host, transport, { manualReview, visitOwner });
  let cookie = '';
  async function open(url, proof, serve = handler) {
    const body = typeof proof === 'object' ? new URLSearchParams(proof).toString() : proof ? 'proof=' + proof : '';
    const req = Object.assign(Readable.from([Buffer.from(body)]), {
      url, method: proof ? 'POST' : 'GET', headers: { cookie, origin: binding.origin,
        'content-type': 'application/x-www-form-urlencoded' },
    });
    const response = { headers: {}, setHeader(key, value) { this.headers[key] = value; },
      end(html = '') {
        this.html = html;
        this.proof = /name="proof" value="([a-f0-9]+)"/.exec(html)?.[1];
        this.review = /action="[^"]+\/take-review"[^>]*>[\s\S]*?name="proof" value="([a-f0-9]{64})"/.exec(html)?.[1];
        this.assign = /action="[^"]+\/assign-call"[^>]*>[\s\S]*?name="proof" value="([a-f0-9]{64})"/.exec(html)?.[1];
        this.stop = /action="[^"]+\/stop"[^>]*>[\s\S]*?name="proof" value="([a-f0-9]{64})"/.exec(html)?.[1];
        this.refresh = /href="([^"]+\/check-request\/[a-f0-9]{64})"/.exec(html)?.[1];
        this.display = /href="([^"]+\/display\/[a-f0-9]{64})"/.exec(html)?.[1];
      } };
    await serve(req, response);
    cookie = response.headers['Set-Cookie']?.split(';')[0] ?? cookie;
    return response;
  }
  return { f, state, target, user, rows, lookups, host, transport, open, scopes, visitOwner };
}

module.exports = { tablet, tabletForCall };
