'use strict';

const assert = require('node:assert/strict');
const { tablet } = require('./direct-operator-fixture');
const test = require('node:test');
const { createDevelopmentLinkedOperator } = require('./development-linked-operator');
const { createDirectOperator } = require('./direct-operator');
const { hash } = require('./visit-journal');
const { bounded } = require('../launch-catch-handoff');
const { mailboxSettings } = require('./demo-fixture');
const { createVisitDelivery, createVisitOwner, createVisitReconciler } = require('../direct-voice');
const { deliveryVisit } = require('../direct-voice/visit');
const { fixture, disputed, finalNumber, unassignedVisit, parent, sharedJournal, NOW } = require('../direct-voice/test-fixture');

const directBase = '/server/demo_direct_operator';
function mountedTablet(source) {
  const { host, open, transport, visitOwner } = source;
  const binding = Object.freeze({ ...host.binding, target: 'demo_direct_operator' });
  const mounted = createDirectOperator({ ...host, binding }, transport, { visitOwner });
  return (path, proof) => open(path, proof, mounted);
}

test('direct mount isolates the visit cookie, forms, redirects and setup recovery from practice', async () => {
  const source = tablet();
  const { rows, state, open } = source;
  rows.length = 0;
  const direct = mountedTablet(source);
  const setup = { companyName: 'Harbor Plumbing', hours: 'Mon-Fri 8 AM-5 PM CT',
    preset: 'drain', services: 'Drains', serviceArea: '00010' };
  const prior = await open('/prepare');
  assert.match(prior.headers['Set-Cookie'], /^__Host-sylvara-visit=/);
  assert.equal((await direct('/start', { ...setup, proof: prior.proof })).statusCode, 409);
  const prepare = await direct(directBase);
  assert.match(prepare.headers['Set-Cookie'], /^__Host-sylvara-direct-visit=[a-f0-9]{64}; Path=\/; Secure; HttpOnly; SameSite=Strict$/);
  assert.ok(prepare.html.includes('action="' + directBase + '/start"'));
  const invalid = await direct('/start', { ...setup, proof: prepare.proof, preset: 'invalid' });
  assert.equal(invalid.statusCode, 400);
  assert.ok(invalid.html.includes('href="' + directBase + '/prepare"'));
  assert.equal(rows.length, 0);
  state.at += 500;
  const started = await direct(directBase + '/start', { ...setup, proof: prepare.proof });
  assert.equal(started.statusCode, 303);
  assert.ok(started.headers.Location.startsWith(directBase + '/request/'));
  const page = await direct(started.headers.Location);
  assert.ok(page.display.startsWith(directBase + '/display/'));
  for (const [, url] of page.html.matchAll(/(?:href|action|data-manage|data-return-to)="([^"]+)"/g)) {
    assert.ok(url.startsWith(directBase + '/'));
  }
  assert.equal((await open('/stop', page.stop)).statusCode, 409);
  assert.equal((await direct('/server/demo_operator/stop', page.stop)).statusCode, 404);
  assert.equal(rows.length, 1);
  const stopped = await direct('/stop', page.stop);
  assert.equal(stopped.statusCode, 303);
  assert.ok(stopped.headers.Location.startsWith(directBase + '/prepare/'));
  assert.match((await direct(stopped.headers.Location)).html, /Visit stopped/);
  assert.doesNotMatch((await direct(page.display)).html, /Harbor/);
});

test('direct mount denies foreign function paths and all historical proof URLs before admin access', async () => {
  const source = tablet();
  const { open, scopes, lookups } = source;
  const direct = mountedTablet(source);
  for (const path of ['/server/demo_operator/prepare', '/server/other/operations', directBase + '-other/prepare',
    directBase + '/server/demo_operator/sample', directBase + '/proof', '/proof', '/proof/' + 'a'.repeat(64),
    directBase + '/proof/' + 'b'.repeat(64)]) {
    assert.equal((await direct(path)).statusCode, 404);
  }
  for (const path of [directBase + '/request', '/server/demo_operator/proof', '/proof/' + 'c'.repeat(64)]) {
    assert.equal((await open(path)).statusCode, 404);
  }
  assert.deepEqual(scopes, []);
  assert.deepEqual(lookups, []);
  assert.match((await direct(directBase + '/sample')).html, /Sample Seven-Day Report/);
  assert.deepEqual(scopes, ['user']);
  for (const serve of [direct, open]) {
    const ops = await serve('/operations');
    assert.equal(ops.statusCode, 200);
    assert.doesNotMatch(ops.html, /Storage proof|Historical test only|\/proof\//);
    assert.ok(ops.stop);
  }
});

test('direct mount keeps assignment, display recovery and phone containment on the same host', async () => {
  const target = unassignedVisit();
  target.voice = target.f.voice();
  const source = tablet('alias', null, false, target);
  const direct = mountedTablet(source);
  const page = await direct('/request');
  assert.ok(page.html.includes('action="' + directBase + '/assign-call"'));
  const linked = await direct(directBase + '/assign-call', page.assign);
  assert.equal(linked.statusCode, 303);
  assert.ok(linked.headers.Location.startsWith(directBase + '/request/'));
  const waiting = await direct(linked.headers.Location);
  assert.ok(waiting.refresh.startsWith(directBase + '/check-request/'));
  assert.ok(waiting.display.startsWith(directBase + '/display/'));
  assert.ok(waiting.html.includes('action="' + directBase + '/stop"'));
  source.state.onHead = () => { throw new Error('Unavailable'); };
  const recovery = await direct(waiting.display);
  assert.equal(recovery.statusCode, 503);
  assert.match(recovery.html, /return the iPad to the operator/);
  assert.doesNotMatch(recovery.html, /Operations|Harbor|<form|href=/);
  source.state.onHead = null;
  const { env } = source.host;
  env.X_ZOHO_CATALYST_ENVIRONMENT = 'Production';
  const unavailable = await direct(waiting.display);
  assert.equal(unavailable.statusCode, 503);
  assert.match(unavailable.html, /return the iPad to the operator/);
  assert.doesNotMatch(unavailable.html, /Operations|Harbor|<form|href=/);
  env.X_ZOHO_CATALYST_ENVIRONMENT = 'Development';
  const stopped = await direct(directBase + '/stop', waiting.stop);
  assert.equal(stopped.statusCode, 303);
  assert.ok(stopped.headers.Location.startsWith(directBase + '/phone-'));
});

test('direct sign-in requires the original project and App User, even with a fresh cookie and the same email', async () => {
  const { host, transport, open, user, rows, scopes, lookups } = tablet();
  const { binding } = host;
  for (const operatorSubjectDigest of [undefined, 99, 'unverified', binding.operatorDigest]) {
    assert.throws(() => createDirectOperator({ ...host, binding: { ...binding, operatorSubjectDigest } }, transport));
  }
  const otherProject = hash(JSON.stringify(['catalyst-operator/1', binding.job.projectId + '1', user.user_id]));
  const foreign = createDirectOperator({ ...host, binding: { ...binding, operatorSubjectDigest: otherProject } }, transport);
  assert.equal((await open('/prepare', undefined, foreign)).statusCode, 403);
  for (const subject of ['100', 99]) {
    user.user_id = subject;
    for (const path of ['/prepare', '/request', '/operations', '/sample']) {
      const denied = await open(path);
      assert.equal(denied.statusCode, 403);
      assert.equal(denied.headers['Set-Cookie'], undefined);
      assert.doesNotMatch(denied.html, /Harbor|<form|Request|<a /);
    }
  }
  user.user_id = '99';
  user.email_id = 'another-operator';
  assert.equal((await open('/prepare')).statusCode, 403);
  assert.deepEqual([...new Set(scopes)], ['user']);
  assert.deepEqual(lookups, []);
  assert.equal(rows.length, 2);
  user.email_id = 'operator-a';
  const reopened = await open('/request', undefined, createDirectOperator(host, transport));
  assert.equal(reopened.statusCode, 200);
  assert.ok(reopened.headers['Set-Cookie'] && reopened.display && reopened.stop);
  assert.equal((await open('/stop', reopened.stop)).statusCode, 303);
});

test('direct sign-in holds the original subject and email pins across journal reads and delayed writes', async () => {
  for (const pin of ['operatorSubjectDigest', 'operatorDigest']) {
    const { host, state, open, rows, transport, lookups } = tablet();
    const original = host.binding[pin];
    state.onHead = () => { host.binding[pin] = hash('changed'); };
    const denied = await open('/prepare');
    assert.equal(denied.statusCode, 403);
    assert.doesNotMatch(denied.html, /Harbor|<form/);
    assert.deepEqual(lookups, []);
    assert.equal((await open('/sample')).statusCode, 403);
    host.binding[pin] = original;
    state.onHead = null;
    const page = await open('/request');
    state.onHead = () => { if (lookups.length > 1) host.binding[pin] = hash('changed'); };
    const display = await open(page.display);
    assert.equal(lookups.length, 2);
    assert.equal(display.statusCode, 403);
    assert.doesNotMatch(display.html, /Harbor|<form/);
    host.binding[pin] = original;
    state.onHead = null;
    const delayed = createDirectOperator(host, { ...transport, insertVisit(target, row, beforeWrite) {
      host.binding[pin] = hash('changed');
      beforeWrite();
      return transport.insertVisit(target, row);
    } });
    const response = await open('/stop', page.stop, delayed);
    assert.equal(response.statusCode, 403);
    assert.equal(response.headers.Location, undefined);
    assert.equal(rows.length, 2);
  }
});

test('private direct selection requires sign-in and the original assignment, never a browser-supplied selector', async () => {
  const { host, transport, rows, user, lookups, open } = tablet();
  assert.equal(createDirectOperator({ ...host, enabled: false }, transport), undefined);
  assert.throws(() => createDevelopmentLinkedOperator(host, transport));
  assert.throws(() => createDirectOperator({ ...host, resolveReader() {} }, transport));
  user.status = 'PENDING';
  assert.equal((await open('/request')).statusCode, 403);
  user.status = 'ACTIVE';
  assert.equal((await open('/request?visitKey=other')).statusCode, 404);
  assert.equal((await open('/check-request/' + 'a'.repeat(64))).statusCode, 409);
  assert.equal((await open('/check-inbox', 'a'.repeat(64))).statusCode, 404);
  assert.equal((await open('/check-office', 'a'.repeat(64))).statusCode, 404);
  assert.equal((await open('/prepare')).statusCode, 200);
  rows.pop();
  const practice = await open('/request');
  assert.match(practice.html, /No telephone assignment/);
  assert.equal(practice.assign, undefined);
  assert.match((await open(practice.display)).html, /Practice setup only/);
  assert.deepEqual(lookups, []);
});

for (const mode of ['alias', 'dedicated']) {
  test(mode + ' displays the original corrected request by GET without spending a mailbox check', async () => {
    const { f, state, open, lookups } = tablet(mode);
    const waiting = await open('/request');
    assert.equal(waiting.statusCode, 200);
    assert.match(waiting.html, /Check for request/);
    assert.deepEqual(lookups, [{ ...f.delivery.selector, visitKey: f.link.visitKey }]);
    await f.corrected();
    await f.hangup();
    assert.equal(await f.close(), 'closed');
    assert.equal(await f.voice().settle(), 'stored');
    assert.equal(await f.dispatch(), 'accepted');
    const before = f.db.state.attempts.slice();
    const result = await open(waiting.refresh);
    assert.equal(result.statusCode, 200);
    assert.equal(result.refresh, waiting.refresh);
    assert.ok(result.html.includes(finalNumber) && !result.html.includes(disputed));
    assert.match(result.html, /Check for update/);
    for (const page of [result, await open(result.display), await open('/operations')]) {
      assert.doesNotMatch(page.html, /check-inbox|check-office|Check inbox receipt|Check office acknowledgment/);
      assert.doesNotMatch(page.html, /@example\.invalid|synthetic-workflow|live_test/);
    }
    assert.equal((await open('/check-inbox', waiting.refresh.split('/').at(-1))).statusCode, 404);
    assert.deepEqual(f.db.state.attempts, before);
    assert.equal(state.messages.length, 1);
    if (mode === 'alias') {
      state.at += 1000;
      assert.equal(await f.receive(), state.at);
      assert.match((await open(result.refresh)).html, /Received by Sylvara/);
    } else {
      assert.equal(f.count('inbox_check'), 0);
      state.submitted = state.messages.map(packet => packet.message);
      state.arrived = ++state.at;
      const { projectId, orgId, inboxAccountId, inboxFolderId, audit } = mailboxSettings({ state, config: f.delivery }, true);
      const { mailFrom, qaMailbox } = f.delivery;
      const observer = createVisitDelivery({ ...f.delivery, effects: f.db.open(),
        readInbox: { projectId, orgId, mailFrom, qaMailbox, inboxAccountId, inboxFolderId, audit } });
      assert.equal(await observer.observeInbox(), state.arrived);
      const receipt = await open(result.refresh);
      assert.match(receipt.html, /Verified · /);
      assert.doesNotMatch(receipt.html, /Check for update|check-inbox|check-office/);
      assert.equal(f.count('inbox_check'), 1);
      assert.equal(f.count('inbox'), 1);
      const seen = lookups.length;
      state.onHead = () => {
        if (lookups.length === seen) return;
        state.onHead = null;
        for (const [key, row] of f.db.rows) if (row.KIND === 'inbox') f.db.rows.delete(key);
      };
      const held = await open(receipt.display);
      assert.equal(state.onHead, null);
      assert.doesNotMatch(held.html, /Verified · |Fiction Lane/);
      assert.ok(!held.html.includes(finalNumber));
      assert.equal(f.count('inbox_check'), 1);
    }
    assert.equal(state.messages.length, 1);
  });
}

async function submitted(outcome, enabled = true) {
  const testCase = tablet('alias', undefined, enabled);
  const { f, state } = testCase;
  await f.corrected();
  await f.hangup();
  await f.close();
  await f.voice().settle();
  state.lost = outcome === 'uncertain';
  state.rejected = outcome === 'failed';
  assert.equal(await f.dispatch(), outcome);
  return testCase;
}

test('only a failed, verified handoff enables one explicit signed-in manual review without resending', async () => {
  const { f, rows, open, state } = await submitted('failed');
  const request = await open('/request');
  const ops = await open('/operations');
  assert.ok(ops.review);
  assert.equal(request.review, undefined);
  assert.notEqual(ops.proof, ops.review);
  assert.equal((await open('/take-review', ops.proof)).statusCode, 409);
  assert.equal((await open('/take-review', request.display.split('/').at(-1))).statusCode, 409);
  state.reviewLost = true;
  const responses = await Promise.all([open('/take-review', ops.review), open('/take-review', ops.review)]);
  assert.equal(responses.filter(r => r.statusCode === 303).length, 1);
  const [record] = rows.filter(r => r.EVENT_KIND === 'failure_review');
  assert.ok(record && !record.CONTENT.includes(finalNumber));
  assert.equal(rows.length, 3);
  const restored = await open('/operations');
  assert.match(restored.html, /took this request for manual review/);
  assert.match(restored.html, /Failed/);
  assert.match(restored.html, /Unconfirmed/);
  assert.match(restored.html, /Human follow-up/);
  assert.doesNotMatch(restored.html, /Received by Sylvara|take-review/);
  assert.doesNotMatch((await open(request.display)).html, /manual review|take-review|Review the delivery failure/);
  assert.equal((await open('/take-review', ops.review)).statusCode, 409);
  assert.equal(await f.dispatch(), 'replay');
  assert.equal(f.state.messages.length, 1);
  assert.equal(rows.length, 3);
  record.CONTENT = '{}';
  assert.match((await open('/operations')).html, /on hold/i);
});

test('unconfirmed, accepted or disabled delivery cannot grant recovery and revoked actions stay blocked', async () => {
  for (const result of ['accepted', 'uncertain', 'disabled']) {
    const { open, rows } = await submitted(result === 'disabled' ? 'failed' : result, result !== 'disabled');
    const ops = await open('/operations');
    assert.equal(ops.review, undefined);
    assert.equal((await open('/take-review', ops.proof)).statusCode, result === 'disabled' ? 404 : 409);
    assert.equal(rows.length, 2);
  }
  const { open, state, rows, user } = await submitted('failed');
  const { review } = await open('/operations');
  user.status = 'PENDING';
  assert.equal((await open('/take-review', review)).statusCode, 403);
  user.status = 'ACTIVE';
  state.approval = false;
  assert.notEqual((await open('/take-review', review)).statusCode, 303);
  assert.equal(rows.length, 2);
  assert.equal(state.messages.length, 1);
});

test('a missing independent review receipt never reports success or triggers another send', async () => {
  const { open, state, rows } = await submitted('failed');
  const { review } = await open('/operations');
  state.hideReview = true;
  assert.notEqual((await open('/take-review', review)).statusCode, 303);
  assert.equal(rows.length, 3);
  state.hideReview = false;
  assert.match((await open('/operations')).html, /took this request for manual review/);
  assert.equal(state.messages.length, 1);
});

for (const change of ['missing', 'replaced', 'duplicated']) {
  test('manual review is held when its receipt is ' + change + ' during the final visit check', async () => {
    const { open, rows, state, lookups } = await submitted('failed');
    const { review } = await open('/operations');
    assert.equal((await open('/take-review', review)).statusCode, 303);
    const original = rows.at(-1);
    let replacement;
    if (change === 'replaced') {
      // Model a different, individually valid receipt at the same instant.
      rows.pop();
      assert.equal((await open('/take-review', review)).statusCode, 303);
      replacement = rows.pop();
      assert.equal(JSON.parse(original.CONTENT).at, JSON.parse(replacement.CONTENT).at);
      assert.notEqual(JSON.parse(original.CONTENT).id, JSON.parse(replacement.CONTENT).id);
      rows.push(original);
    }
    const seen = lookups.length;
    state.onHead = () => {
      if (lookups.length === seen) return;
      state.onHead = null;
      if (change === 'missing') state.hideReview = true;
      else if (change === 'replaced') rows[rows.length - 1] = replacement;
      else rows.push({ ...original, ROWID: '4' });
    };
    const held = await open('/operations');
    assert.equal(state.onHead, null);
    assert.match(held.html, /Request verification on hold/);
    assert.doesNotMatch(held.html, /took this request for manual review|take-review/);
    assert.ok(held.stop);
    assert.equal(state.messages.length, 1);
  });
}

test('an unavailable direct reader cannot expose a partial result or prevent Stop', async () => {
  const { open, state, rows, lookups } = tablet();
  const initial = await open('/request');
  state.unavailable = true;
  const held = await open(initial.refresh);
  assert.match(held.html, /Request verification on hold/);
  assert.doesNotMatch(held.html, /private reader failure|Practice setup only/);
  assert.doesNotMatch((await open(initial.display)).html, /Harbor Plumbing/);
  const reads = lookups.length;
  const closed = await open('/stop', held.proof);
  assert.equal(closed.statusCode, 303);
  assert.match((await open(closed.headers.Location)).html, /Phone Stop unconfirmed/);
  assert.equal(JSON.parse(rows.at(-1).CONTENT).visit, null);
  assert.equal((await open(initial.refresh)).statusCode, 409);
  assert.equal(lookups.length, reads);
});

test('without a phone owner, only a verified unassigned visit gets ordinary practice closure', async () => {
  for (const assignment of ['absent', 'linked', 'ambiguous', 'unknown']) {
    const { rows, open, lookups, state } = tablet();
    if (assignment === 'absent') rows.pop();
    if (assignment === 'ambiguous') rows.push({ ...rows[1], ROWID: '3' });
    if (assignment === 'unknown') state.failedLookup = rows[1].OPERATION_KEY;
    const setup = await open('/prepare');
    assert.equal(setup.assign, undefined);
    const closed = await open('/stop', setup.stop);
    assert.equal(closed.statusCode, 303);
    const page = await open(closed.headers.Location);
    assert.equal(page.statusCode, 200);
    assert.match(page.html, /Visit stopped/);
    assert.equal(page.html.includes('Phone Stop unconfirmed'), assignment !== 'absent');
    assert.doesNotMatch(page.html, /Telephone routing is off|Phone handling unverified|Restoration pending|Check for request|Clean display/);
    assert.deepEqual(lookups, []);
  }
});

test('a closed direct visit keeps phone guidance on a cold bookmark after lost Stop or expiry', async () => {
  for (const closure of ['stop', 'expiry']) {
    const { f, host, transport, open, rows, state, lookups } = tablet();
    const prior = await open('/request');
    if (closure === 'stop') {
      // Discard the redirect. Its signed destination cannot be the only warning.
      assert.equal((await open('/stop', prior.stop)).statusCode, 303);
    } else state.at = f.scope.visit.expiresAt;
    const saved = structuredClone(rows);
    const reads = lookups.length;
    const cold = createDirectOperator(host, transport);
    for (const path of ['/prepare', '/operations', '/request']) {
      const page = await open(path, null, cold);
      assert.equal(page.statusCode, 200);
      assert.match(page.html, /Phone handling unverified/);
      assert.match(page.html, /keep calls paused/i);
      assert.doesNotMatch(page.html, /Telephone routing is off|Confirmed callback|Clean display|Stop visit/);
      if (path !== '/prepare') assert.ok(!page.html.includes(f.scope.visit.companyName));
    }
    const clean = await open(prior.display, null, cold);
    assert.doesNotMatch(clean.html, /Phone handling|calls paused|Harbor Plumbing|<form|<nav/);
    assert.equal(lookups.length, reads);
    assert.deepEqual(rows, saved);
  }
});

for (const transition of ['stop', 'expiry']) {
  test('a second business after ' + transition + ' owns the same tablet without inheriting the first call', async () => {
    const { f, rows, state, open, lookups, host, transport, target } = tablet();
    const { reader, now, timeoutMs } = f.delivery;
    reader.zcql = sharedJournal(rows);
    await f.corrected();
    await f.hangup();
    await f.close();
    assert.equal(await f.voice().settle(), 'stored');
    assert.equal(await f.dispatch(), 'accepted');
    const prior = await open('/request');
    assert.ok((await open(prior.display)).html.includes(finalNumber));
    if (transition === 'stop') {
      assert.equal((await open('/stop', prior.stop)).statusCode, 303);
    } else state.at = f.scope.visit.expiresAt;
    const previous = rows.findLast(row => row.EVENT_KIND === 'visit').REVISION_KEY;
    const prepare = await open('/prepare');
    state.at += 10;
    const started = await open('/start', { proof: prepare.proof, companyName: 'Pine & Vale', hours: 'Daily 7-4 CT',
      preset: 'heater', services: 'Water heaters', serviceArea: '00012' });
    assert.equal(started.statusCode, 303);
    const start = rows.at(-1);
    assert.equal(start.OPERATION_KEY, previous);
    const selector = { ...f.delivery.selector, revision: start.REVISION_KEY };

    // Independently bind B to the newly signed Start, using the same
    // operator, effects table, browser and restricted journal reader.
    const b = fixture('b', f.db, { prepared: false, secondLine: true });
    const { source, selected, review, keySecret } = b.delivery;
    Object.assign(source.route, { opensAt: now(), expiresAt: now() + 120000, routeModifiedAt: now() - 1000 });
    const { release } = deliveryVisit({ source, selected, selector, review, keySecret });
    const readApproval = () => [{ ...b.delivery.readApproval()[0], release, observedAt: now(),
      expiresAt: source.route.expiresAt }];
    const voice = b.voice({ now, reader, selector, readApproval });
    const assignment = { enabled: true, selector, source, selected, review, keySecret, now, timeoutMs,
      readApproval, reader, writer: unassignedVisit().options.writer, effects: f.db.open() };
    const visitOwner = createVisitOwner({ enabled: true, visits: [{ assignment, voice }] }, {
      offline: true, insertAssignment(app, row, beforeWrite) {
        assert.equal(beforeWrite(), true);
        return transport.insertVisit(app, row);
      },
    });
    Object.assign(target, { ...b.delivery, selector, reader, now, readApproval, readConfirmation: () => [] });
    const serve = createDirectOperator(host, transport, { visitOwner });
    const second = (path, proof) => open(path, proof, serve);
    const setup = await second(started.headers.Location);
    const linked = await second('/assign-call', setup.assign);
    assert.equal(linked.statusCode, 303);
    const waiting = await second(linked.headers.Location);
    assert.match(waiting.html, /Check for request/);
    const count = lookups.length;
    const attempts = f.db.state.attempts.length;
    assert.equal((await second(prior.refresh)).statusCode, 409);
    assert.equal((await second('/stop', prior.stop)).statusCode, 409);
    assert.doesNotMatch((await second(prior.display)).html, /Pine|Harbor|Slow drain/);
    assert.equal(lookups.length, count);
    assert.equal(await f.read(), null);
    assert.equal(await f.post('inbound'), '<Response><Reject/></Response>');
    assert.equal(await f.dispatch(), 'held');
    assert.equal(await f.receive(), null);
    assert.equal(f.db.state.attempts.length, attempts);
    const display = await second(waiting.display);
    assert.match(display.html, /Pine &amp; Vale/);
    assert.doesNotMatch(display.html, /Harbor|Slow drain|Received by Sylvara|<form/);
    assert.ok(!display.html.includes(finalNumber));

    // The provider's whole-second timestamp must be unambiguously inside B.
    b.state.rest = { date_created: new Date(now()).toUTCString() };
    assert.equal(await b.post('inbound', {}, voice), '<Response><Reject/></Response>');
    state.at += 1000;
    b.state.rest = { date_created: new Date(now()).toUTCString() };
    assert.match(await b.post('inbound', {}, voice), /<Play>/);
    state.at += 5000;
    assert.match(await b.post('notice', {}, voice), /<Gather /);
    state.at += 5000;
    await b.post('choice', { Digits: '0' }, voice);
    assert.match((await second(waiting.refresh)).html, /chose the alternative/);
    assert.doesNotMatch((await second(waiting.display)).html, /Pine|Harbor|alternative/);
    assert.equal(f.count('request'), 1);
    assert.equal(f.count('notification'), 1);
    assert.equal(state.messages.length + b.state.messages.length, 1);
  });
}

test('private direct checks distinguish a link from the original incoming call across a restart', async () => {
  const { f, open, host, transport, state } = tablet();
  const waiting = await open('/request');
  const cold = createDirectOperator(host, transport);
  for (const page of [waiting, await open(waiting.refresh, null, cold), await open('/operations')]) {
    assert.match(page.html, /Verify the line and voice service before the first call/);
    assert.match(page.html, /request service/i);
    assert.match(page.html, /before the greeting/);
    assert.match(page.html, /time remaining/);
    assert.match(page.html, /do not redial/i);
    assert.doesNotMatch(page.html, /Call received|Call ended/);
  }
  const privateDetails = /Call received|voice service|request service|redial|after hangup|Check for request|<form|<nav/i;
  assert.doesNotMatch((await open(waiting.display)).html, privateDetails);
  assert.match(await f.post('inbound'), /<Play>/);
  const before = f.db.state.attempts.slice();
  const received = await open(waiting.refresh, null, cold);
  assert.equal(received.refresh, waiting.refresh);
  for (const page of [received, await open('/request'), await open('/operations', null, cold)]) {
    assert.match(page.html, /Call received\. Do not redial\. Check for the request after hangup\./);
    assert.doesNotMatch(page.html, /voice service|Call ended|Received by Sylvara|Confirmed callback/);
    assert.ok(page.stop);
  }
  assert.doesNotMatch((await open(waiting.display, null, cold)).html, privateDetails);
  assert.deepEqual(f.db.state.attempts, before);
  assert.equal(state.messages.length, 0);
});

test('each authenticated end signal prompts private review without inventing a hang-up time', async () => {
  for (const ending of ['parent', 'child', 'bridge', 'terminal']) {
    const { f, open, target, state } = tablet();
    await f.corrected();
    let confirmations = 0;
    target.readConfirmation = () => { confirmations++; return []; };
    const waiting = await open('/request');
    assert.match(waiting.html, /Waiting for a verified request/);
    if (ending === 'parent') await f.post('closed', { CallStatus: 'completed', CallDuration: '32' });
    if (ending === 'child') await f.post('leg', { CallStatus: 'completed', SequenceNumber: '2', CallDuration: '20' });
    if (ending === 'bridge') await f.post('exit', { DialCallStatus: 'completed', DialCallSid: 'CA' + '2'.repeat(32),
      DialSipCallId: 'leg@example.invalid', DialBridged: 'true' });
    if (ending === 'terminal') assert.equal(await f.close(), 'closed');
    const before = f.db.state.attempts.slice();
    const result = await open(waiting.refresh);
    assert.equal(result.refresh, waiting.refresh);
    assert.ok(result.stop);
    for (const page of [result, await open('/operations')]) {
      assert.match(page.html, /An end signal arrived\. Review this visit/);
      assert.doesNotMatch(page.html, /Waiting for|Call received|voice service|Call ended|Hang-up to|Slow drain|Received by Sylvara|lead-continue/);
    }
    const clean = await open(waiting.display);
    assert.doesNotMatch(clean.html, /end signal|Review this visit|Slow drain|Harbor Plumbing|<form|check-request/);
    assert.equal(confirmations, 0);
    assert.deepEqual(f.db.state.attempts, before);
    assert.equal(state.messages.length, 0);
    assert.equal((await open('/stop', result.stop)).statusCode, 303);
    assert.equal((await open(waiting.refresh)).statusCode, 409);
  }
});

test('two end records hold the original request until independent confirmation and settlement', async () => {
  const { f, state, open } = tablet();
  const waiting = await open('/request');
  await f.corrected();
  await f.hangup();
  assert.match((await open(waiting.refresh)).html, /Request on hold\. Review this visit/);
  assert.equal(await f.close(), 'closed');
  const pending = await open(waiting.refresh);
  assert.match(pending.html, /Request on hold\. Review this visit/);
  assert.equal(pending.refresh, waiting.refresh);
  assert.doesNotMatch((await open('/operations')).html, /Hang-up to|Call ended|Waiting for/);
  assert.doesNotMatch((await open(waiting.display)).html, /Harbor Plumbing|on hold|Review this visit|<form/);

  // Only reconciliation reads the parent Call resource. Its confirmed
  // end time survives a missing witness without certifying the request.
  assert.equal(await f.voice({ readConfirmation: () => [] }).settle(), 'held');
  state.at += 11000;
  const ops = await open('/operations');
  assert.match(ops.html, /Hang-up to this check<\/dt><dd>11\.000 s/);
  assert.match(ops.html, /Call ended\. Request on hold/);
  state.at += 20000;
  assert.match((await open(pending.refresh)).html, /Call ended over 30 seconds ago\. Request on hold/);
  assert.equal(f.count('request'), 0);
  assert.equal(await f.voice().settle(), 'stored');
  const verified = await open(pending.refresh);
  assert.match(verified.html, /Slow drain/);
  assert.doesNotMatch(verified.html, /Request on hold|Received by Sylvara|end signal/);
  assert.equal(state.messages.length, 0);
});

test('a verified refusal is visible only to the original operator and never offers another call', async () => {
  for (const [digits, explanation] of [['0', /chose the alternative/], ['11', /did not confirm consent/]]) {
    const { open, f, state } = tablet();
    const waiting = await open('/request');
    await f.consent(digits);
    const result = await open(waiting.refresh);
    assert.match(result.html, explanation);
    assert.match((await open('/operations')).html, explanation);
    assert.ok(result.stop && !result.assign && !result.refresh);
    assert.doesNotMatch(result.html, /Check for request|Waiting for|lead-continue|take-review/);
    assert.doesNotMatch((await open(waiting.display)).html, /Harbor Plumbing|alternative|consent|keypad/);
    state.approval = false;
    assert.doesNotMatch((await open('/request')).html, explanation);
    assert.equal(f.count('admission') + f.count('request') + state.messages.length, 0);
  }
});

test('direct Start checks the plumbing policy before reserving a visit or looking up an approved Lead', async () => {
  const { rows, open, state } = tablet('alias', 'pinned');
  rows.length = 0;
  const page = await open('/prepare');
  assert.match(page.html, /residential plumbing/i);
  assert.doesNotMatch(page.html, /value="(?:cooling|garage)"/);
  const values = { companyName: 'Example Plumbing', hours: 'Daily 7-4 CT', services: 'Drains',
    preset: 'drain', serviceArea: '00010' };
  for (const changes of [
    { preset: 'cooling', services: 'Cooling' }, { preset: 'garage', services: 'Garage doors' },
    { preset: 'heater' }, { services: 'Drains, Heating' }, { services: 'Drains, Drains' },
    { companyName: 'Example ' + finalNumber.slice(1) }, { hours: 'Dispatch in 5 minutes' }, { hours: 'Mon 555-0101 CT' },
  ]) {
    const rejected = await open('/start', { ...values, ...changes, proof: page.proof });
    assert.equal(rejected.statusCode, 400);
    assert.match(rejected.html, /residential plumbing/);
    assert.match(rejected.html, /24\/7/);
    assert.ok(rejected.html.includes('href="./prepare">Return to Prepare</a>'));
    assert.doesNotMatch(rejected.html, /<form|<input|<script/);
    assert.doesNotMatch(rejected.html, /555-0101|Dispatch in 5 minutes/);
    // An isolated setup proof cannot be upgraded into a saved-Lead Start.
    assert.equal((await open('/start', { ...values, ...changes,
      proof: page.proof + hash('selection') })).statusCode, 409);
  }
  assert.equal(state.leadLookups, 0);
  assert.equal(rows.length, 0);
  const start = await open('/start', { ...values, proof: page.proof, preset: 'heater', services: 'Water heaters, Fixtures',
    companyName: 'Example Plumbing, LLC', hours: '24/7' });
  assert.equal(start.statusCode, 303);
  const { visit } = JSON.parse(rows[0].CONTENT);
  assert.equal(visit.companyName, 'Example Plumbing LLC');
  assert.equal(visit.hours, '24 hours a day, 7 days a week');
  assert.deepEqual(visit.services, ['Water heaters', 'Fixtures']);
});

test('a previously saved practice visit remains readable and stoppable outside the direct catalog', async () => {
  const { rows, open } = tablet();
  rows.pop();
  const row = rows[0];
  const previous = JSON.parse(row.CONTENT);
  Object.assign(previous.visit, { companyName: 'Sample Garage', preset: 'garage', services: ['Garage doors'] });
  row.CONTENT = JSON.stringify(previous);
  row.REVISION_KEY = hash(JSON.stringify(['visit', row.OPERATION_KEY, row.CONTENT]));
  const page = await open('/prepare');
  assert.match(page.html, /Sample Garage/);
  assert.match(page.html, /Garage doors/);
  assert.equal((await open('/stop', page.stop)).statusCode, 303);
  assert.equal(JSON.parse(rows.at(-1).CONTENT).visit, null);
});

test('a fictional Start stays independent of saved Lead resolution even after reopening', async () => {
  const { state, rows, open } = tablet('alias', 'pinned');
  rows.length = 0;
  const page = await open('/prepare');
  const proof = /name="proof" value="([a-f0-9]{78})"/.exec(page.html)[1];
  const values = { proof, companyName: 'Harbor Plumbing', hours: 'Mon-Fri 8 AM-5 PM CT', services: 'Drains',
    preset: 'drain', serviceArea: '00010' };
  assert.equal((await open('/start', { ...values, source: 'selected' })).statusCode, 400);
  const start = await open('/start', values);
  assert.equal(start.statusCode, 303);
  assert.equal(JSON.parse(rows[0].CONTENT).source, 'isolated');
  assert.doesNotMatch((await open(start.headers.Location)).html, /lead-continue/);
  assert.equal((await open('/lead-continue', 'a'.repeat(64))).statusCode, 409);
  assert.equal((await open('/request')).statusCode, 200);
  assert.equal(state.leadLookups, 0);
});

test('a signed fictional Start survives a cold host and ends on its original display with a separate sample', async () => {
  const first = tablet('alias', 'pinned');
  first.rows.length = 0;
  first.state.at -= 18005;
  const prepare = await first.open('/prepare');
  const proof = /name="proof" value="([a-f0-9]{78})"/.exec(prepare.html)[1];
  first.state.at += 18000;
  const started = await first.open('/start', { proof, companyName: 'Harbor Plumbing', hours: 'Mon-Fri 8 AM-5 PM CT',
    preset: 'drain', services: 'Drains', serviceArea: '00010' });
  assert.equal(started.statusCode, 303);
  assert.equal(first.rows.length, 1);
  assert.equal(JSON.parse(first.rows[0].CONTENT).setupMs, 18000);
  assert.equal(first.state.leadLookups, 0);

  // Reopen from the operator's actual immutable row. The browser cannot
  // supply the assignment, grant, telephone or destination.
  const target = unassignedVisit('alias', structuredClone(first.rows[0]));
  const { f } = target;
  target.voice = f.voice();
  const { open, lookups } = tablet('alias', 'pinned', false, target);
  const page = await open('/request');
  const linked = await open('/assign-call', page.assign);
  assert.equal(linked.statusCode, 303);
  const waiting = await open(linked.headers.Location);
  assert.match(waiting.html, /Check for request/);
  const completion = createVisitReconciler(target.voice, f.sender()).arm();
  await f.corrected(target.voice);
  await f.close();
  await f.hangup();
  assert.deepEqual(await bounded(() => completion, 8000), { request: 'stored', delivery: 'accepted' });
  const request = await open(waiting.refresh);
  assert.match(request.html, /Slow drain/);
  assert.doesNotMatch(request.html, /Received by Sylvara/);
  f.state.at += 11000;
  assert.equal(await f.receive(), f.state.at);
  const shown = await open(waiting.display);
  assert.ok(shown.html.includes(finalNumber) && !shown.html.includes(disputed));
  assert.match(shown.html, /Received by Sylvara/);
  assert.doesNotMatch(shown.html, /<form|assign-call|check-inbox|@example\.invalid|synthetic-workflow/);
  assert.ok(lookups.every(row => row.revision === first.rows[0].REVISION_KEY));
  const sample = await open('/sample');
  assert.match(sample.html, /Sample Seven-Day Report/);
  assert.ok(!sample.html.includes(finalNumber));
  assert.equal((await open('/stop', request.stop)).statusCode, 303);
  assert.doesNotMatch((await open(waiting.display)).html, /Harbor Plumbing|Slow drain/);
  assert.equal(f.state.messages.length, 1);
  assert.equal(f.count('request'), 1);
  assert.equal(f.count('notification'), 1);
});

test('only a signed operator POST links the approved assignment and Stop contains the original connected call', async () => {
  const target = unassignedVisit();
  const { f, inserts } = target;
  target.voice = f.voice();
  const { open, host, transport, state, rows } = tablet('alias', null, false, target);
  assert.throws(() => createDirectOperator(host, transport, { visitOwner: { assign() {}, stop() {} } }));
  const page = await open('/request');
  assert.ok(page.assign && page.stop && page.assign !== page.stop);
  assert.equal((await open(page.display)).assign, undefined);
  assert.equal((await open('/assign-call')).statusCode, 404);
  assert.equal((await open('/assign-call', page.stop)).statusCode, 409);
  assert.equal(inserts.length, 0);
  const linked = await open('/assign-call', page.assign);
  assert.equal(linked.statusCode, 303);
  assert.equal((await open('/assign-call', page.assign)).statusCode, 409);
  assert.equal(inserts.length, 1);
  const ready = await open(linked.headers.Location);
  assert.equal(ready.assign, undefined);
  assert.match(ready.html, /Check for request/);
  await f.dial();
  assert.equal(await target.voice.incoming(f.incoming()), 'attached');
  await f.screen();
  state.unavailable = true;
  const closed = await open('/stop', ready.stop);
  assert.equal(closed.statusCode, 303);
  assert.equal(JSON.parse(rows.at(-1).CONTENT).visit, null);
  assert.deepEqual(state.end, [parent]);
  const pending = await open(closed.headers.Location);
  assert.match(pending.html, /Restoration pending/);
  assert.doesNotMatch(pending.html, /Telephone routing is off|Phone handling unverified/);
  assert.match((await open('/prepare')).html, /Phone handling unverified/);
  assert.deepEqual(state.end, [parent]);
  assert.equal((await open('/assign-call', page.assign)).statusCode, 409);
  assert.equal(await f.voice().settle(), 'held');
  assert.equal(state.messages.length, 0);
});

test('an optional saved Lead cannot supply the direct key or block an independently verified result', async () => {
  for (const saved of ['pinned', 'mismatched']) {
    const { state, open } = tablet('alias', saved);
    await open('/prepare');
    assert.equal(state.leadLookups, 0);
    const result = await open('/request');
    assert.equal(state.leadLookups, 0);
    assert.match(result.html, saved === 'pinned' ? /Check for request/ : /Request verification on hold/);
    assert.doesNotMatch(result.html, /lead-continue|no current CRM selection/);
    assert.equal((await open('/stop', result.proof)).statusCode, 303);
    assert.equal(state.leadLookups, 0);
  }
});

test('a changed selector, writer, carrier option or substituted reader cannot authorize the display', async () => {
  for (const change of [
    t => { t.selector = { ...t.selector, revision: hash('other') }; },
    t => { t.selector = { ...t.selector, projectId: '102' }; },
    t => { t.selector = { ...t.selector, operator: hash('other') }; },
    t => { t.source = fixture('b').delivery.source; },
    (t, f) => { t.effects = f.db.open(); },
    (t, f) => { t.effects = f.db.alias(true); },
    t => { t.carrier = {}; }, t => { t.submit = () => {}; }, t => { t.readInbox = () => {}; },
    t => { Object.defineProperty(t, 'destination', { value: 'other@example.invalid' }); },
    t => { t.reader = { ...t.reader, writer: true }; },
  ]) {
    const { f, target, open } = tablet();
    change(target, f);
    assert.match((await open('/request')).html, /Request verification on hold/);
    assert.deepEqual(f.db.state.attempts, []);
  }
  const { target, state, open, lookups } = tablet();
  state.onHead = () => { if (lookups.length) target.reader = { ...target.reader }; };
  assert.match((await open('/request')).html, /Request verification on hold/);
});

test('a missing admission at final readback hides a previously verified request', async () => {
  const { f, open, state, lookups } = tablet();
  const { display } = await open('/request');
  const prepared = new Map(f.db.rows);
  await f.corrected();
  await f.hangup();
  assert.equal(await f.close(), 'closed');
  assert.equal(await f.voice().settle(), 'stored');
  state.onHead = () => {
    if (lookups.length < 2) return;
    state.onHead = null;
    // Simulate a stale effect reader that only sees the pre-call assignment.
    for (const key of f.db.rows.keys()) if (!prepared.has(key)) f.db.rows.delete(key);
  };
  const clean = await open(display);
  assert.equal(state.onHead, null);
  assert.equal(f.db.rows.size, prepared.size);
  assert.doesNotMatch(clean.html, /Slow drain|Fiction Lane/);
  assert.ok(!clean.html.includes(finalNumber));
});

test('a surviving admission cannot release a changed request, submission or receipt on the last journal read', async () => {
  for (const kind of ['request', 'notification', 'submission', 'alias_arrival', 'confirmation', 'late_rejection']) {
    const late = kind === 'late_rejection';
    const { f, state, open, lookups } = await submitted(late ? 'failed' : 'accepted', false);
    const rows = f.db.rows;
    const withheld = [...rows].slice(-2);
    if (late) for (const [key] of withheld) rows.delete(key);
    state.at += 1000;
    assert.equal(await f.receive(), state.at);
    const request = await open('/request');
    assert.match(request.html, /Received by Sylvara/);
    const before = f.db.state.attempts.slice();
    state.onHead = () => {
      if (lookups.length < 2) return;
      state.onHead = null;
      if (kind === 'confirmation') state.confirmed.callbackNumber = disputed;
      else if (late) {
        for (const [key, row] of withheld) rows.set(key, row);
      } else {
        for (const [key, row] of rows) if (row.KIND === kind) rows.delete(key);
      }
    };
    const clean = await open(request.display);
    assert.equal(state.onHead, null);
    assert.doesNotMatch(clean.html, /Slow drain|Fiction Lane|Received by Sylvara/, kind);
    assert.ok(!clean.html.includes(finalNumber));
    assert.deepEqual(f.db.state.attempts, before);
    assert.equal(state.messages.length, 1);
  }
});

test('a concurrent Stop on the last journal read hides even a verified result', async () => {
  const { f, open, state, rows, lookups } = tablet();
  const { display } = await open('/request');
  await f.corrected();
  await f.hangup();
  assert.equal(await f.close(), 'closed');
  assert.equal(await f.voice().settle(), 'stored');
  state.onHead = () => {
    if (lookups.length < 2) return;
    state.onHead = null;
    const CONTENT = JSON.stringify({ operator: f.scope.operator, at: state.at, visit: null });
    const OPERATION_KEY = f.scope.revision;
    rows.push({ ROWID: '3', EVENT_KIND: 'visit', OPERATION_KEY, CONTENT,
      REVISION_KEY: hash(JSON.stringify(['visit', OPERATION_KEY, CONTENT])) });
  };
  const clean = await open(display);
  assert.equal(lookups.length, 2);
  assert.equal(rows.length, 3);
  assert.doesNotMatch(clean.html, /Harbor Plumbing|Slow drain|Fiction Lane/);
  assert.ok(!clean.html.includes(finalNumber));
});

for (const page of ['display', 'request', 'operations', 'held request']) {
  test('Stop during the final receipt recheck closes the original ' + page, async () => {
    const { f, open, state, rows, lookups } = await submitted('accepted', false);
    assert.equal(await f.receive(), state.at);
    const prior = await open('/request');
    assert.ok(prior.html.includes('Received by Sylvara'));
    const writes = f.db.state.attempts.slice();
    state.onHead = () => {
      if (lookups.length < 2) return;
      state.onHead = null;
      // Stop after the first journal check, while the effect reader still
      // has a valid receipt for A. A replacement must not inherit this view.
      f.db.state.onNotificationRead = () => {
        f.db.state.onNotificationRead = null;
        const CONTENT = JSON.stringify({ operator: f.scope.operator, at: state.at, visit: null });
        const OPERATION_KEY = f.scope.revision;
        const REVISION_KEY = hash(JSON.stringify(['visit', OPERATION_KEY, CONTENT]));
        rows.push({ ROWID: '3', EVENT_KIND: 'visit', OPERATION_KEY, CONTENT, REVISION_KEY });
        state.active = false;
        if (page === 'held request') throw new Error('Receipt unavailable');
        state.at++;
        rows.push(fixture('b', f.db, { prepared: false, laterVisit: state.at + 5 - NOW, previous: REVISION_KEY }).start);
      };
    };
    const clean = page === 'display';
    const result = await open(clean ? prior.display : page === 'operations' ? '/operations' : '/request');
    assert.equal(f.db.state.onNotificationRead, null);
    assert.equal(state.active, false);
    assert.equal(rows.length, page === 'held request' ? 3 : 4);
    assert.equal(lookups.length, 2);
    assert.deepEqual(f.db.state.attempts, writes);
    assert.ok(!/Harbor Plumbing|Pine &amp; Vale|Slow drain|Fiction Lane|Received by Sylvara/.test(result.html));
    assert.ok(!result.html.includes(finalNumber));
    if (clean) assert.ok(/No active visit|Please return the iPad/.test(result.html));
    else assert.equal(result.statusCode, 409);
  });
}
