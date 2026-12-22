'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash, createHmac, generateKeyPairSync, randomBytes, randomUUID, sign } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { IncomingMessage } = require('node:http');
const { PassThrough, Readable } = require('node:stream');
const { dirname, join } = require('node:path');
const { readFileSync } = require('node:fs');
const { compileFunction } = require('node:vm');
const { catalystSender, originalMail, mailTarget, fixture, company, keySecret, mailFrom, qaMailbox, NOW,
  finalNumber, empty, origin } = require('./demo-fixture');
const { createZohoMailAdapter } = require('./zoho-mail');
const { createDevelopmentMailSender } = require('./development-mail-transport');
const { createDevelopmentReceiptReader, createDevelopmentAliasReceiver } = require('./development-receipt-reader');
const { createDevelopmentLinkedOperator, createDevelopmentResolvedOperator } = require('./development-linked-operator');
const { createDevelopmentAliasHost } = require('./development-alias-host');
const { hash } = require('./visit-journal');
const { createAliasWebhook } = require('./alias-webhook');
const { createAliasChallenge, challengeReference, reviewDigest } = require('./alias-challenge');
const { createCatalystEffects, createAliasEffects, createAssignmentEffects, createEffectRows } = require('./catalyst-effects');
const { createDevelopmentAssignment } = require('./development-assignment');
const { keyedDigest } = require('../functions/revenue_desk_call_gateway/lib/security');
const { preparePlan } = require('./evidence');
const { receptionistTemplate } = require('./telnyx-template');

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const toolSecret = 'offline-synthetic-tool-access-only';
const assistantId = 'agent';
const assistantVersionId = 'release-7';
const noticeMediaName = 'notice-1.wav';
const noticeStart = { media_name: noticeMediaName, overlay: false };
const connectionId = 'demo-app';
const model = 'openai/gpt-5.4-mini';

function cloud() {
  const rows = new Map();
  const state = { lose: false, mismatch: false, hide: false, reads: 0, batches: [], attempts: [] };
  const config = Object.freeze({ projectId: '101', environment: 'Development' });
  const writer = { app: { config }, projectId: config.projectId };
  async function insert(target, row) {
    assert.equal(target.app, writer.app);
    state.attempts.push(row.KIND);
    if (row.KIND === state.rejectKind) throw new Error('rejected');
    if ([...rows.values()].some(prior => ['OPERATION_KEY', 'CALL_KEY']
      .some(name => prior[name] === row[name]))) return 'duplicate';
    rows.set(row.OPERATION_KEY, { ...row, ROWID: String(rows.size + 1) });
    if (state.lose) throw new Error('reply lost');
    if (row.KIND === 'admission') await state.pauseAdmission?.();
    if (row.KIND === state.pauseAction) await state.pauseCommand();
    return state.outcome ?? 'success';
  }
  const auditor = { config, zcql: () => ({ executeZCQLQuery(q) {
    state.reads++;
    if (state.unavailable) throw new Error('audit unavailable');
    const binding = /BINDING = '([0-9a-f]{64})'/.exec(q)?.[1];
    const keys = [...q.matchAll(/OPERATION_KEY = '([0-9a-f]{64})'/g)].map(match => match[1]);
    const checks = [...rows.values()].filter(row => binding && row.BINDING === binding);
    if (q.startsWith('SELECT * FROM DemoVoiceEffectsV1 WHERE BINDING = ')) {
      assert.match(q, /^SELECT \* FROM DemoVoiceEffectsV1 WHERE BINDING = '[0-9a-f]{64}'( OR OPERATION_KEY = '[0-9a-f]{64}'){2} LIMIT 13$/);
      if (state.historyUnavailable) throw new Error('history unavailable');
      for (const key of keys) if (rows.has(key)) checks.push(rows.get(key));
      return (state.history || checks).slice(0, 13).reverse().map(DemoVoiceEffectsV1 => ({ DemoVoiceEffectsV1 }));
    }
    assert.ok(keys.length > 0 && keys.length <= 5);
    assert.equal(new Set(keys).size, keys.length);
    if (q.startsWith('SELECT OPERATION_KEY FROM DemoVoiceEffectsV1 WHERE ')) {
      state.onAbsenceRead?.();
      if (binding) assert.equal(keys.length, 4);
      else assert.equal(q, 'SELECT OPERATION_KEY FROM DemoVoiceEffectsV1 WHERE '
        + keys.map(key => "OPERATION_KEY = '" + key + "'").join(' OR ') + ' LIMIT 1');
      if (state.outcomesUnavailable) throw new Error('audit unavailable');
      if (checks.length) return [{ OPERATION_KEY: checks[0].OPERATION_KEY }];
      return keys.filter(k => rows.has(k)).map(OPERATION_KEY => ({ OPERATION_KEY })).slice(0, 1);
    }
    const where = keys.map(key => "OPERATION_KEY = '" + key + "'").join(' OR ');
    assert.equal(q, 'SELECT * FROM DemoVoiceEffectsV1 WHERE ' + where + ' LIMIT ' + (keys.length + 1));
    const result = keys.reverse().flatMap(key => {
      const row = rows.get(key);
      state.onRead?.(key);
      if (row?.KIND === 'notification') state.onNotificationRead?.();
      return !row || state.hide || state.hideKind === row.KIND ? []
        : [{ DemoVoiceEffectsV1: state.mismatch ? { ...row, CONTENT: 'changed' } : row }];
    });
    if (keys.length === 2) {
      state.pairs = (state.pairs || 0) + 1;
    } else if (keys.length > 2) {
      state.batches.push(keys.length);
      state.onProgressBatch?.();
    }
    return result;
  } }) };
  const options = { environment: 'development', writer, auditor, table: 'DemoVoiceEffectsV1', keySecret, timeoutMs: 300 };
  const open = () => createCatalystEffects(options, insert);
  const { writer: excluded, ...auditOnly } = options;
  const alias = receiver => receiver ? createAliasEffects(options, insert) : createAliasEffects(auditOnly);
  const assignment = callKey => createAssignmentEffects({ ...options, callKey }, insert);
  return { options, open, alias, assignment, store: open(), state, rows, insert };
}

function mailboxSettings(f, readerOnly) {
  const shared = { environment: 'Development', dataCenter: 'US', expiresAt: NOW + 150000 };
  const ok = data => Response.json({ status: { code: 200, description: 'success' }, data });
  const outbound = readerOnly ? undefined : catalystSender(shared, data => {
    f.state.submitted.push(data);
    f.state.at += f.state.acceptanceDelay ?? 0;
    if (f.state.lost) throw new Error('no acknowledgment');
    return Response.json({ status: 'success', data });
  });
  const audit = { ...shared, retries: 0, connectionId: 'auditor', accountId: '200', address: qaMailbox,
    scope: 'ZohoMail.messages.READ', inboxFolderId: '500', forwardingDisabled: true, dedicated: true,
    fetch(url, init) {
      assert.equal(init.method, 'GET');
      const message = f.state.submitted[0];
      if (url.endsWith('/accounts/200/messages/400/originalmessage')) {
        return ok({ messageId: '400', content: originalMail(message) });
      }
      return ok(f.state.arrived ? [{ fromAddress: message.from_email, toAddress: message.to_email[0],
        subject: message.subject, messageId: '400', folderId: '500', hasAttachment: '0',
        hasInline: 'false', ccAddress: '', receivedTime: String(f.state.arrived) }] : []);
    } };
  return { enabled: true, ...shared, keySecret, mailFrom, qaMailbox, outbound, audit,
    ...(readerOnly ? { readerOnly } : {}),
    ...mailTarget, inboxAccountId: '200', inboxFolderId: '500', now: f.config.now };
}

function mailbox(f, readerOnly = false) {
  const adapter = createZohoMailAdapter(mailboxSettings(f, readerOnly));
  return { ...adapter, readInbox(...args) {
    f.state.inboxReads = (f.state.inboxReads || 0) + 1;
    return adapter.readInbox(...args);
  } };
}

const devOrigin = 'https://demo.development.catalystserverless.com';
const voiceMount = '/server/demo_voice';

async function setup(t, useMail = false, watchdog, catalyst) {
  const source = company('a');
  if (catalyst) {
    source.route.inboundWebhookUrl = devOrigin + voiceMount + '/admit';
    source.alternatives = { names: ['Harbor West Plumbing'], hours: ['Sat 8 AM-2 PM CT'] };
  }
  const f = fixture(t, catalyst ? { origin: devOrigin, plans: [source] } : {});
  const { state } = f;
  const provider = cloud();
  const commands = [];
  const record = { session: 'session-a', leg: 'leg-a', conversation: 'conversation-a', start: NOW };
  const route = source.route;
  const consent = { status: 'verified_active', noticeVersion: 'notice-1', receiptRef: 'receipt-a',
    preConsentAudio: 'discarded', fullHistory: true, playbackStartedAt: NOW + 200,
    playbackCompletedAt: NOW + 5300, gatherOpenedAt: NOW + 5350, digits: [{ at: NOW + 5500, releasedAt: NOW + 5600,
      digit: '1', held: false, buffered: false }] };
  const pin = { receivingLine: route.receivingLine, testCaller: route.testCaller, modifiedAt: route.routeModifiedAt,
    webhookUrl: route.inboundWebhookUrl, assistantId, assistantVersionId, connectionId, noticeMediaName,
    noticeVersion: 'notice-1', status: 'verified_active', immutableRelease: true, fallback: false,
    model, templateDigest: receptionistTemplate(model).digest,
    autoAnswerAgent: false, preConsentMediaIsolated: true, recording: false, retention: false, crossCallMemory: false };
  const telnyx = { assistantId, assistantVersionId, noticeMediaName, noticeVersion: 'notice-1', templateRevision: 7, toolSecret, publicKey,
    connectionId, model, effects: provider.store, watchdog,
    readRoute: ({ visitKey }) => {
      state.routeChecks = (state.routeChecks || 0) + 1;
      return [{ ...pin, visitKey }];
    },
    async readConsent(details) {
      await state.pauseConsent?.();
      return [{ ...details, observedAt: state.at, ...consent,
        status: state.conversationPatch?.consentStatus ?? consent.status }];
    },
    callIndex: { key: randomBytes(32),
      get: ({ method, path }) => {
        assert.equal(method, 'GET');
        (state.conversationReads ??= []).push(path);
        assert.equal(path, '/v2/ai/conversations/' + record.conversation);
        const metadata = { assistant_id: assistantId, assistant_version_id: assistantVersionId, ...state.metadataPatch };
        return { status: 200, body: { data: { id: record.conversation, metadata } } };
      },
      readEvidence({ callKey, terminal }) {
        if (state.missingProof) return [];
        const row = { callKey, conversationId: record.conversation, assistantId, assistantVersionId,
          ...(terminal ? { status: 'ended', aiDurationMs: 1900 } : { status: 'observed' }),
          ...state.conversationPatch };
        return state.doubleProof ? [row, row] : [row];
      } },
    async request({ path, body }) {
      const action = path.split('/').at(-1);
      commands.push({ action, body });
      if (action === 'answer') await state.pauseAnswer?.();
      if (action === 'playback_start') await state.pausePlayback?.();
      if (action === 'gather') await state.pauseGather?.();
      if (action === 'ai_assistant_start') await state.pauseStart?.();
      if (action === state.loseCommand) throw new Error('ambiguous');
      return { status: 200, body: { data: { result: 'ok', conversation_id: record.conversation } } };
    } };
  const overrides = { telnyx, verificationKey: undefined, readCarrierEvidence: undefined, readRoute: undefined,
    readConfirmation(callKey) {
      if (state.confirmationPending) return [];
      const mapping = f.rows('DemoCalls').find(c => c.callKey === callKey);
      return [{ admissionKey: mapping.admissionKey, callbackNumber: state.confirmed, confirmedAt: record.start + 8300,
        status: 'final_confirmed' }];
    }, ...(useMail ? mailbox(f) : {}) };
  let app, result;
  if (catalyst) overrides.sessions = [];
  else {
    app = f.start(overrides);
    const visit = await f.post('prepare', 0, 'operations', app);
    assert.equal(visit.status, 303);
    result = visit.headers.get('location');
  }

  function packet(type, ms, fields = {}) {
    const at = record.start + ms;
    state.at = Math.max(state.at, at);
    const payload = { call_session_id: record.session, call_leg_id: record.leg, call_control_id: 'v3:synthetic-' + record.leg,
      connection_id: connectionId, ...fields };
    const body = Buffer.from(JSON.stringify({ data: { id: record.leg + '-' + type.replaceAll('.', '-') + '-' + ms,
      record_type: 'event', event_type: 'call.' + type, occurred_at: new Date(at).toISOString(), payload } }));
    const timestamp = String(Math.floor(state.at / 1000));
    const signature = sign(null, Buffer.concat([Buffer.from(timestamp + '|'), body]), privateKey);
    return { body, headers: new Headers({ 'telnyx-timestamp': timestamp,
      'telnyx-signature-ed25519': signature.toString('base64') }) };
  }
  const send = (...args) => app.telnyx.receive(packet(...args));
  const initial = { direction: 'incoming', from: route.testCaller, to: route.receivingLine };
  async function start() {
    assert.equal(await send('initiated', 10, initial), 'observed');
    assert.equal(await send('answered', 100), 'observed');
    assert.equal(await send('playback.started', 200, noticeStart), 'observed');
  }
  const playback = { ...noticeStart, status: 'completed' };
  async function notice() {
    await start();
    assert.equal(await send('playback.ended', 5300, playback), 'observed');
  }
  const gathered = () => ({ digits: '1', status: 'valid',
    gather_id: commands.findLast(c => c.action === 'gather').body.gather_id });
  async function admit() {
    await notice();
    assert.equal(await send('dtmf.received', 5500, { digit: '1' }), 'observed');
    assert.equal(await send('gather.ended', 6700, gathered()), 'started');
    assert.equal(await send('conversation.created', 6800, { conversation_id: record.conversation }), 'waiting');
  }
  function tool(patch, secret = toolSecret) {
    const ref = commands.findLast(c => c.action === 'ai_assistant_start').body.assistant.dynamic_variables.visit_ref;
    const data = { visit_ref: ref, caller_name: 'Alex Sample', customer_type: 'new', callback_number: finalNumber,
      callback_confirmed: true, issue: 'Fictional slow drain', summary: 'Corrected from (202) 555-0107',
      service_address: '12 Example Lane 00010', zip: '00010', service: 'Drains', urgency: 'routine',
      requested_action: 'callback', sensitive_data_detected: false, ...patch };
    const body = Buffer.from(JSON.stringify(data));
    const timestamp = String(Math.floor(state.at / 1000));
    const signature = sign(null, Buffer.concat([Buffer.from(timestamp + '|'), body]), privateKey);
    return { body, headers: new Headers({ authorization: 'Bearer ' + secret, 'content-type': 'application/json',
      'telnyx-timestamp': timestamp, 'telnyx-signature-ed25519': signature.toString('base64') }) };
  }
  const ended = () => packet('conversation.ended', 9000, { assistant_id: assistantId,
    conversation_id: record.conversation, messages: [{ text: 'private fixture never stored' }] });
  const hangup = () => packet('hangup', 9100, { hangup_cause: 'normal_clearing' });
  function useTablet(tablet) {
    overrides.telnyx = { ...telnyx, tablet, ...(catalyst && { catalyst }) };
    app = f.start(overrides);
    return app.telnyx.tablet;
  }
  // A new file and effects instance, with only the synthetic provider and
  // tablet stores shared. There is no copied visit or command journal.
  function cold(edits = {}, effectOverrides = {}) {
    const database = join(dirname(f.database), randomBytes(8).toString('hex') + '.demo.sqlite');
    const rows = table => {
      const reader = new DatabaseSync(database, { readOnly: true });
      try { return reader.prepare('SELECT * FROM ' + table).all(); }
      finally { reader.close(); }
    };
    const settings = { ...overrides.telnyx, effects: { ...provider.open(), ...effectOverrides } };
    if (edits.mailReaderOnly) {
      delete settings.request;
      delete settings.watchdog;
      delete settings.toolSecret;
      settings.tablet = { ...settings.tablet, writer: undefined };
      settings.effects = { ...settings.effects, claimCommand: undefined, claimNotification: undefined, ...effectOverrides };
    }
    const worker = f.start({ ...overrides, database, telnyx: settings,
      readConfirmation(callKey) {
        const mapping = rows('DemoCalls').find(c => c.callKey === callKey);
        const result = { admissionKey: mapping.admissionKey, callbackNumber: state.confirmed,
          confirmedAt: record.start + 8300, status: 'final_confirmed' };
        state.confirmation = { callKey, result: { ...result } };
        return state.readConfirmation ? state.readConfirmation(result) : [result];
      }, ...edits });
    return { ...worker.telnyx, rows, ...(worker.callback && { callback: worker.callback }) };
  }
  return { ...f, catalyst, get app() { return app; }, cold, useTablet, provider, pin, record, commands, packet, send, start, notice, gathered, playback, telnyx,
    admit, tool, initial, ended, hangup, consent, result, restart: (edits = {}) => f.start({ ...overrides, ...edits }) };
}

async function linkedTablet(f, readOffice, selection, { startVisit = true } = {}) {
  const { createHash } = require('node:crypto');
  const { handle } = require('./development-operator');
  const email = 'owner@example.invalid';
  const digest = v => createHash('sha256').update(v).digest('hex');
  const operator = digest(email);
  const source = company('a');
  const visit = { companyName: source.companyName, hours: source.hours, preset: 'drain',
    services: source.services, serviceArea: source.serviceArea, ...selection, expiresAt: NOW + 899999 };
  const initial = digest('visit-v1:' + operator);
  const content = JSON.stringify({ operator, at: NOW - 1, id: 'fixture', visit });
  const revision = digest(JSON.stringify(['visit', initial, content]));
  const scope = { projectId: '101', operator, revision, visit };
  const prepared = { EVENT_KIND: 'visit', ROWID: '1', CONTENT: content,
    OPERATION_KEY: initial, REVISION_KEY: revision };
  const { visitKey } = f.catalyst ? preparePlan(f.config.plans[0], keySecret, visit).route : f.rows('DemoVisits')[0];
  const authority = { projectId: scope.projectId, operator, revision, visitKey, owner: source.owner, expiresAt: source.route.expiresAt,
    authorizationId: source.route.authorizationId, journeyId: source.route.journeyId, status: 'verified_active' };
  const journal = f.catalyst ? [] : [prepared];
  const state = { authority, journal, inserts: 0, reads: 0 };
  const writer = { config: { projectId: scope.projectId, environment: 'Development' },
    datastore: () => ({ table: name => ({ insertRow(row) {
    assert.equal(name, 'DemoOperatorEventsV1');
    state.inserts++;
    if (journal.some(v => v.OPERATION_KEY === row.OPERATION_KEY || v.REVISION_KEY === row.REVISION_KEY)) throw Error();
    journal.push({ ...row, ROWID: String(journal.length + 1) });
    throw Error('insert committed, acknowledgment lost');
  } }) }) };
  const config = { projectId: '101', environment: 'Development' };
  const auditor = { config, zcql: () => ({ executeZCQLQuery(sql) {
    state.reads++;
    state.onLookup?.(sql);
    if (sql.startsWith('SELECT REVISION_KEY, ') || sql.startsWith('SELECT ROWID ')
        || sql.startsWith('SELECT ROWID, OPERATION_KEY, REVISION_KEY, EVENT_KIND, CONTENT ')) {
      // Execute the actual projection against the current physical journal.
      // A stub returning complete rows could hide reads of the next business.
      const db = new DatabaseSync(':memory:');
      try {
        db.exec('CREATE TABLE DemoOperatorEventsV1 (ROWID TEXT, OPERATION_KEY, REVISION_KEY, EVENT_KIND, CONTENT, CREATEDTIME)');
        const insert = db.prepare('INSERT INTO DemoOperatorEventsV1 VALUES (?, ?, ?, ?, ?, ?)');
        journal.forEach((r, i) => insert.run(r.ROWID, r.OPERATION_KEY, r.REVISION_KEY, r.EVENT_KIND, r.CONTENT,
          r.CREATEDTIME ?? new Date(NOW + i * 1000).toISOString().slice(0, 19).replace('T', ' ')));
        const rows = db.prepare(sql).all();
        state.onSelectedRows?.(sql, rows);
        return rows.map(r => ({ DemoOperatorEventsV1: r }));
      } finally { db.close(); }
    }
    assert.ok(sql.startsWith('SELECT * FROM DemoOperatorEventsV1 WHERE '));
    const pair = /WHERE OPERATION_KEY = '([a-f0-9]{64})' OR OPERATION_KEY = '([a-f0-9]{64})' LIMIT 3$/.exec(sql);
    if (pair) {
      assert.notEqual(pair[1], pair[2]);
      const rows = journal.filter(r => r.OPERATION_KEY === pair[1] || r.OPERATION_KEY === pair[2]);
      return rows.slice(0, 3).map(r => ({ DemoOperatorEventsV1: r }));
    }
    const key = /WHERE (OPERATION_KEY|REVISION_KEY) = '([a-f0-9]{64})' LIMIT 2$/.exec(sql);
    if (!key) assert.equal(sql, "SELECT * FROM DemoOperatorEventsV1 WHERE EVENT_KIND = 'visit' ORDER BY CREATEDTIME DESC LIMIT 1");
    const rows = key ? journal.filter(r => r[key[1]] === key[2])
      : journal.filter(r => r.EVENT_KIND === 'visit').slice(-1);
    return rows.map(r => ({ DemoOperatorEventsV1: r }));
  } }) };
  const session = { config, userManagement: () => ({ getCurrentUser: () => ({ status: 'ACTIVE',
    user_id: '11', email_id: email, role_details: { role_name: 'App User' }, is_confirmed: true }) }) };
  const initialize = (_, options) => options.scope === 'user' ? session : auditor;
  if (f.catalyst) Object.freeze(writer.config);
  if (f.catalyst && startVisit) {
    // Exercise the actual operator form and journal. The callback worker
    // has no local login, form handler or prepared DemoVisits row.
    const start = async values => {
      const res = { setHeader() {}, end(body) { this.body = body; } };
      const req = Object.assign(Readable.from(values ? [new URLSearchParams(values).toString()] : []), {
        method: values ? 'POST' : 'GET', url: values ? '/start' : '/prepare',
        headers: { origin: devOrigin, 'content-type': 'application/x-www-form-urlencoded',
          cookie: '__Host-sylvara-visit=' + '5'.repeat(64) } });
      await handle(req, res, { initialize,
        env: f.catalyst.env, now: () => NOW - 1, binding: { job: { projectId: '101' }, operatorDigest: operator, origin: devOrigin },
        insertVisit(_, row) {
          journal.push({ ...row, ROWID: '1' });
          return 'success';
        } });
      return res;
    };
    const form = await start();
    const proof = /name="proof" value="([0-9a-f]+)"/.exec(form.body)?.[1];
    const result = await start({ proof, companyName: visit.companyName, hours: visit.hours, preset: visit.preset,
      services: visit.services.join(','), serviceArea: visit.serviceArea.join(',') });
    assert.equal(result.statusCode, 303);
    assert.deepEqual(JSON.parse(journal[0].CONTENT).visit, visit);
    scope.revision = authority.revision = journal[0].REVISION_KEY;
  }
  const tabletOptions = { writer, auditor, operator, projectId: scope.projectId, readOffice,
    insertAssignment: ({ app, projectId }, row) => {
      assert.equal(app, writer);
      assert.equal(projectId, scope.projectId);
      return app.datastore().table('DemoOperatorEventsV1').insertRow(row);
    },
    readApproval: ref => state.readApproval ? state.readApproval(ref) : [state.authority] };
  const tablet = f.useTablet(tabletOptions);
  const restart = () => f.restart().telnyx.tablet;
  function changeVisit(next) {
    const previous = journal.findLast(row => row.EVENT_KIND === 'visit').REVISION_KEY;
    const content = JSON.stringify({ operator, at: f.state.at, id: next ? 'next' : 'stopped', visit: next });
    journal.push({ EVENT_KIND: 'visit', ROWID: String(journal.length + 1), OPERATION_KEY: previous,
      REVISION_KEY: digest(JSON.stringify(['visit', previous, content])), CONTENT: content });
  }
  const stop = () => changeVisit(null);
  const page = async (url, readResult = tablet.readResult, reconcileOffice, proof) => {
    const res = { headers: {}, setHeader(key, value) { this.headers[key] = value; }, end(v) { this.body = v; } };
    const origin = 'https://demo.development.catalystserverless.com';
    const req = Object.assign(Readable.from(proof ? ['proof=' + proof] : []), {
      method: proof ? 'POST' : 'GET', url, headers: { origin, 'content-type': 'application/x-www-form-urlencoded',
        cookie: '__Host-sylvara-visit=' + '5'.repeat(64) } });
    await handle(req, res, { initialize, reconcileOffice,
        env: { X_ZOHO_CATALYST_ENVIRONMENT: 'Development' }, now: f.config.now, readResult,
        binding: { job: { projectId: '101' }, operatorDigest: operator, origin } });
    return res;
  };
  const selector = { projectId: scope.projectId, operator, revision: scope.revision };
  return { state, tablet, page, restart, selector, scope, visitKey, writer, auditor, stop, changeVisit, initialize,
    tabletOptions, insertAssignment: tabletOptions.insertAssignment, readApproval: tabletOptions.readApproval };
}

function receiptProof(html) {
  const proof = /method="post" action="\/server\/demo_operator\/check-inbox">\s*<input type="hidden" name="proof" value="([a-f0-9]{64})"/.exec(html)?.[1];
  assert.ok(proof);
  return proof;
}

async function checkReceipt(page, html, reader) {
  const posted = await page('/check-inbox', reader, undefined, receiptProof(html));
  assert.equal(posted.statusCode, 303);
  assert.equal(posted.headers.Location, /data-return-to="([^"]+)"/.exec(html)[1]);
  return page(posted.headers.Location, reader);
}

test('server-bound visit joins the exact Telnyx request and reconciles Mail independently after restart', async t => {
  const f = await setup(t, true);
  const { state, tablet, page, restart, scope, visitKey } = await linkedTablet(f);
  assert.match((await page('/request')).body, /No telephone assignment/);
  await assert.rejects(tablet.bind({ ...scope, visit: { ...scope.visit, serviceArea: ['00011'] } }, visitKey));
  assert.equal(state.inserts, 0);
  const link = await tablet.bind(scope, visitKey);
  assert.deepEqual(await tablet.bind(scope, visitKey), link);
  assert.equal(state.inserts, 1);
  assert.doesNotMatch(state.journal[1].CONTENT, /Harbor|Alex|555-0109|session-a|approved-a/);
  await f.admit();
  await f.app.telnyx.tool(f.tool());
  await f.app.telnyx.receive(f.ended());
  assert.match((await page('/request')).body, /Waiting for a verified request/);
  assert.equal(await f.app.telnyx.receive(f.hangup()), 'created');
  const recovered = await restart().readResult(scope, link);
  assert.equal(recovered.request.issue, 'Fictional slow drain');
  const request = (await page('/request', restart().readResult)).body;
  assert.match(request, /Fictional slow drain/);
  assert.match(request, /Accepted ·/);
  assert.match(request, /Inbox receipt<\/dt><dd>Unverified/);
  const displayPath = /href="(\/server\/demo_operator\/display\/[a-f0-9]{64})"/.exec(request)[1];
  f.state.arrived = f.state.at;
  f.state.at += 5300;
  assert.match((await page(displayPath)).body, /Inbox receipt<\/dt><dd>Unverified/);
  assert.equal(f.state.inboxReads || 0, 0);
  assert.match((await checkReceipt(page, request)).body, /Verified ·/);
  const clean = (await page(displayPath)).body;
  assert.match(clean, /Verified ·/);
  assert.match(clean, /Unconfirmed/);
  assert.ok(clean.includes(finalNumber));
  assert.doesNotMatch(clean, /0107|session-a|inbox_|<nav|<form|<button/);
  assert.equal(clean.includes(visitKey), false);
  assert.equal(f.state.submitted.length, 1);
  state.authority = { ...state.authority, status: 'revoked' };
  assert.doesNotMatch((await page(displayPath)).body, /Harbor|Alex|5550109/);
  assert.match((await page('/operations')).body, /verification on hold/);
  assert.equal(f.state.submitted.length, 1);
});

test('a stale or cross-project visit cannot claim the telephone assignment', async t => {
  const f = await setup(t);
  const { state, tablet, writer, scope, visitKey, page } = await linkedTablet(f);
  for (const change of [{ projectId: '202' }, { environment: 'Production' }]) {
    writer.config = { projectId: scope.projectId, environment: 'Development', ...change };
    await assert.rejects(tablet.bind(scope, visitKey));
  }
  writer.config = { projectId: scope.projectId, environment: 'Development' };
  const revision = 'b'.repeat(64);
  const original = state.authority;
  state.authority = { ...original, revision };
  await assert.rejects(tablet.bind({ ...scope, revision }, visitKey));
  assert.equal(state.inserts, 0);
  state.authority = original;
  const [first, second] = await Promise.all([tablet.bind(scope, visitKey), tablet.bind(scope, visitKey)]);
  assert.deepEqual(first, second);
  assert.equal(state.journal.filter(row => row.EVENT_KIND === 'telephone_visit').length, 1);
  assert.equal(f.commands.length, 0);
  state.journal[1].CONTENT = JSON.stringify({ ...first, seal: 'c'.repeat(64) });
  await assert.rejects(tablet.bind(scope, visitKey));
  assert.match((await page('/operations')).body, /verification on hold/);
});

test('an operator stop prevents a new call and confines an admitted call to private settlement', async t => {
  for (const duringCall of [false, true]) {
    const f = await setup(t, true);
    const { tablet, scope, visitKey, stop } = await linkedTablet(f);
    await tablet.bind(scope, visitKey);
    if (duringCall) {
      await f.admit();
      await f.app.telnyx.tool(f.tool());
      stop();
      await f.app.telnyx.receive(f.ended());
      assert.equal(await f.restart().telnyx.receive(f.hangup()), 'private_settlement');
      assert.equal(f.rows('DemoRequests').length, 1);
      assert.equal(f.rows('DemoNotifications').length, 0);
    } else {
      stop();
      assert.equal(await f.send('initiated', 10, f.initial), 'hold');
      assert.equal(f.commands.length, 0);
    }
    assert.equal(f.state.submitted.length, 0);
  }
});

test('withdrawn consent, missing storage, drift and stop during read cannot expose a stale result', async t => {
  const f = await setup(t, true);
  const { tablet, page, scope, visitKey, stop } = await linkedTablet(f);
  await tablet.bind(scope, visitKey);
  await f.admit();
  f.state.lost = true;
  await f.app.telnyx.tool(f.tool());
  await f.app.telnyx.receive(f.ended());
  await f.app.telnyx.receive(f.hangup());
  assert.match((await page('/request')).body, /Uncertain/);
  for (const kind of ['admission', 'reservation', 'request', 'notification', 'submission']) {
    f.provider.state.hideKind = kind;
    const held = (await page('/request')).body;
    assert.match(held, /verification on hold/);
    assert.doesNotMatch(held, /Alex|5550109/);
  }
  f.provider.state.hideKind = undefined;
  f.state.conversationPatch = { consentStatus: 'withdrawn' };
  assert.doesNotMatch((await page('/request')).body, /Alex|5550109/);
  f.state.conversationPatch = {};
  f.state.arrived = f.state.at;
  f.state.at += 5300;
  const reconciled = (await checkReceipt(page, (await page('/request')).body)).body;
  assert.match(reconciled, /Uncertain/);
  assert.match(reconciled, /Verified ·/);
  assert.match(reconciled, /Unconfirmed/);
  const stopped = await page('/request', async (...args) => {
    const result = await tablet.readResult(...args);
    stop();
    return result;
  });
  assert.equal(stopped.statusCode, 409);
  assert.doesNotMatch(stopped.body, /Harbor|Alex|5550109/);
  assert.equal(f.state.submitted.length, 1);
});

function monitor() {
  const leg = { record_type: 'call', call_control_id: 'v3:synthetic-leg-a',
    call_session_id: 'session-a', call_leg_id: 'leg-a' };
  const state = { data: [leg], alive: true, lookups: 0 };
  const settings = { maxCallMs: 30000, maxStepMs: 3000, get({ method, path, signal }) {
    assert.equal(method, 'GET');
    assert.equal(signal.aborted, false);
    if (path === '/v2/connections/demo-app/active_calls') {
      const { data } = state;
      return { status: 200, body: { data, meta: { total_items: data.length, cursors: {},
        next: null, previous: null, ...state.meta } } };
    }
    assert.equal(path, '/v2/calls/v3%3Asynthetic-leg-a');
    state.lookups++;
    return { status: state.status || 200, body: { data: { ...leg, is_alive: state.alive, ...state.patch } } };
  } };
  return { settings, state, leg };
}

async function beginHandoff(t, readOffice) {
  const watch = monitor();
  const f = await setup(t, true, watch.settings);
  const device = await linkedTablet(f, readOffice);
  const link = await device.tablet.bind(device.scope, device.visitKey);
  const init = f.packet('initiated', 10, f.initial);
  return { f, device, link, watch, init };
}

function aliasSender(f) {
  const { outbound } = mailboxSettings(f, false);
  return { readInbox: undefined, readOffice: undefined, ...createZohoMailAdapter({
    enabled: true, aliasOnly: true, environment: 'Development', dataCenter: 'US', keySecret,
    mailFrom, qaMailbox, ...mailTarget, outbound, now: f.config.now,
  }) };
}

async function unassignedWorker(t, selection, aliasOnly, options) {
  const config = { projectId: '101', environment: 'Development' };
  const env = { X_ZOHO_CATALYST_ENVIRONMENT: 'Development' };
  const watch = monitor();
  const f = await setup(t, true, watch.settings, { initialize: () => ({ config }), env });
  const device = await linkedTablet(f, undefined, selection, options);
  const bind = () => f.cold(aliasOnly ? aliasSender(f) : {}).tablet.bind(device.selector, device.visitKey);
  return { f, device, bind, watch, env, config };
}

function assignmentHost({ f, device, env }, mailAliasOnly = false) {
  const { auditor, writer, selector, visitKey, readApproval } = device;
  const callKey = 'call_' + keyedDigest(keySecret, 'telnyx-demo-v1',
    ['demo-progress/1', 'visit', selector.projectId, visitKey, selector.revision]);
  return { enabled: true, env, origin: devOrigin, selector: { ...selector }, visitKey, keySecret,
    now: f.config.now, timeoutMs: 5000, plans: structuredClone(f.config.plans), mailAliasOnly,
    telnyx: { assistantId, assistantVersionId, connectionId, model, noticeMediaName, noticeVersion: 'notice-1',
      templateRevision: 7, readRoute: f.telnyx.readRoute, tablet: { auditor, writer, readApproval },
      effects: f.provider.assignment(callKey) } };
}

test('the private assignment host is disabled by default and cannot take a caller selection or dispatch capability', async t => {
  assert.equal(createDevelopmentAssignment(), undefined);
  assert.equal(createDevelopmentAssignment({ enabled: false }), undefined);
  const fixture = await unassignedWorker(t);
  const { f, device } = fixture;
  const settings = assignmentHost(fixture);
  const open = input => createDevelopmentAssignment(input, device.insertAssignment);
  const worker = open(settings);
  assert.deepEqual(Reflect.ownKeys(worker), ['bind']);
  assert.ok(Object.isFrozen(worker));
  await assert.rejects(async () => worker.bind(device.selector, device.visitKey));
  const { telnyx } = settings;
  for (const patch of [
    { submit() {} }, { readInbox() {} }, { mailAliasOnly: 1 }, { selector: device.scope },
    { plans: [...settings.plans, company('b')] }, { visitKey: 'f'.repeat(64) },
    { selector: { ...device.selector, revision: 'b'.repeat(64) } },
    ...[{ request() {} }, { toolSecret }, { callIndex: f.telnyx.callIndex }, { watchdog: {} },
      { tablet: { ...telnyx.tablet, readOffice() {} } }, { effects: f.provider.open() },
      { effects: Object.freeze({ ...telnyx.effects }) }, { effects: f.provider.assignment('call_' + 'c'.repeat(64)) }]
      .map(extra => ({ telnyx: { ...telnyx, ...extra } })),
  ]) await assert.rejects(async () => open({ ...settings, ...patch }).bind());
  assert.equal(device.state.inserts, 0);
  assert.equal(f.provider.rows.size, 0);
  assert.equal(f.commands.length, 0);
});

test('the private assignment survives both lost replies and a restart and is readable by the original cold worker', async t => {
  for (const alias of [false, true]) {
    const fixture = await unassignedWorker(t, { companyName: 'Harbor West Plumbing', hours: 'Sat 8 AM-2 PM CT',
      services: ['Drains'], serviceArea: ['00010'] }, alias);
    const { f, device } = fixture;
    const bind = () => createDevelopmentAssignment(assignmentHost(fixture, alias), device.insertAssignment).bind();
    f.provider.state.lose = true; // The journal fixture also loses the assignment reply.
    const link = await bind();
    f.provider.state.lose = false;
    const original = structuredClone(f.provider.rows);
    f.state.at += 50;
    assert.equal(link.visitKey, device.visitKey);
    await assert.rejects(createDevelopmentAssignment(assignmentHost(fixture, !alias), device.insertAssignment).bind());
    assert.deepEqual(await bind(), link);
    assert.deepEqual(f.provider.rows, original);
    assert.equal(device.state.inserts, 1);
    assert.deepEqual(device.state.journal.map(row => row.EVENT_KIND), ['visit', 'telephone_visit']);
    assert.deepEqual([...original.values()].map(row => row.KIND), ['call_progress']);
    const read = createDevelopmentReceiptReader(alias ? aliasHost(fixture) : receiptHost(fixture));
    assert.match((await device.page('/request', read)).body, /Check for request/);
    assert.equal(f.commands.length, 0);
    assert.equal(f.state.submitted.length, 0);
    const peer = f.cold(alias ? aliasSender(f) : {});
    assert.equal(await peer.receive(f.packet('initiated', 100, f.initial)), 'observed');
    assert.deepEqual(f.commands.map(c => c.action), ['answer']);
    await assert.rejects(bind());
    assert.equal(device.state.inserts, 1);
  }
});

test('a delayed private assignment never reads the next company or a replacement during approval', async t => {
  for (const when of ['before', 'approval']) {
    const fixture = await unassignedWorker(t);
    const { device, f } = fixture;
    const { state, scope } = device;
    const queries = [], results = [];
    const replace = () => {
      device.stop();
      device.changeVisit({ ...scope.visit, companyName: 'Another company' });
    };
    if (when === 'before') replace();
    else state.readApproval = () => {
      replace();
      return [state.authority];
    };
    state.onLookup = sql => queries.push(sql);
    state.onSelectedRows = (sql, rows) => results.push(rows);
    await assert.rejects(createDevelopmentAssignment(assignmentHost(fixture), device.insertAssignment).bind());
    assert.equal(state.inserts, 0);
    assert.equal(f.provider.rows.size, 0);
    assert.equal(f.commands.length, 0);
    assert.equal(queries.some(sql => sql.startsWith('SELECT *')), false);
    assert.ok(queries.some(sql => sql.endsWith("WHERE REVISION_KEY = '" + scope.revision + "' LIMIT 2")));
    assert.equal(JSON.stringify(results).includes('Another company'), false);
  }
});

test('the private assignment requires one current approval and rejects drift before writes', async t => {
  const fixture = await unassignedWorker(t);
  const { f, device } = fixture;
  const { authority } = device.state;
  for (const result of [[], [authority, authority], [{ ...authority, owner: 'other' }],
    [{ ...authority, status: 'revoked' }], [{ ...authority, revision: 'e'.repeat(64) }]]) {
    device.state.readApproval = () => result;
    await assert.rejects(createDevelopmentAssignment(assignmentHost(fixture), device.insertAssignment).bind());
  }
  delete device.state.readApproval;
  for (const drift of [
    settings => { settings.enabled = false; },
    settings => { settings.selector.revision = 'f'.repeat(64); },
    settings => { settings.mailAliasOnly = true; },
    settings => { settings.plans[0].route.noticeVersion = 'changed'; },
    settings => { settings.telnyx.tablet.readApproval = () => [authority]; },
    settings => { settings.telnyx.effects = f.provider.open(); },
    settings => { settings.env = { X_ZOHO_CATALYST_ENVIRONMENT: 'Production' }; },
  ]) {
    const settings = assignmentHost(fixture);
    const worker = createDevelopmentAssignment(settings, device.insertAssignment);
    drift(settings);
    await assert.rejects(worker.bind());
  }
  f.pin.fallback = true;
  await assert.rejects(createDevelopmentAssignment(assignmentHost(fixture), device.insertAssignment).bind());
  assert.equal(device.state.inserts, 0);
  assert.equal(f.provider.rows.size, 0);
  assert.equal(f.commands.length, 0);
});

test('private assignment cannot repair an incomplete or conflicting link on restart', async t => {
  for (const conflict of [false, true]) {
    const fixture = await unassignedWorker(t);
    const { f, device } = fixture;
    const bind = () => createDevelopmentAssignment(assignmentHost(fixture), device.insertAssignment).bind();
    if (conflict) {
      const link = await bind();
      device.state.journal[1].CONTENT = JSON.stringify({ ...link, seal: 'f'.repeat(64) });
    } else {
      f.provider.state.rejectKind = 'call_progress';
      await assert.rejects(bind());
      delete f.provider.state.rejectKind;
    }
    const prior = structuredClone(f.provider.rows);
    await assert.rejects(bind());
    const read = createDevelopmentReceiptReader(receiptHost(fixture));
    const request = await device.page('/request', read);
    assert.match(request.body, /Request verification on hold/);
    assert.doesNotMatch(request.body, /Waiting for a verified request|Check for request/);
    const operations = await device.page('/operations', read);
    assert.match(operations.body, /Request verification on hold/);
    assert.match(operations.body, /Stop visit/);
    const display = /href="(\/server\/demo_operator\/display\/[a-f0-9]{64})"/.exec(request.body)[1];
    assert.match((await device.page(display, read)).body, /No active visit/);
    assert.equal(device.state.inserts, 1);
    assert.deepEqual(f.provider.rows, prior);
    assert.equal(f.commands.length, 0);
    assert.equal(f.state.submitted.length, 0);
    assert.equal(f.state.inboxReads || 0, 0);
  }
});

test('the tablet requires the original preparation receipt before offering a pre-call refresh', async t => {
  const fixture = await unassignedWorker(t, undefined, true);
  const { f, device } = fixture;
  f.state.at += 10;
  await createDevelopmentAssignment(assignmentHost(fixture, true), device.insertAssignment).bind();
  const prior = structuredClone(f.provider.rows);
  const read = createDevelopmentReceiptReader(aliasHost(fixture));
  const wrongPolicy = createDevelopmentReceiptReader(receiptHost(fixture));
  const request = await device.page('/request', read);
  assert.match(request.body, /Waiting for a verified request/);
  const refresh = /href="(\/server\/demo_operator\/check-request\/[a-f0-9]{64})"/.exec(request.body)[1];
  assert.match((await device.page('/request', wrongPolicy)).body, /Request verification on hold/);
  f.state.at = NOW;
  assert.match((await device.page('/request', read)).body, /Request verification on hold/);
  f.state.at = NOW + 20;
  f.provider.state.hideKind = 'call_progress';
  const held = await device.page(refresh, read);
  assert.equal(held.statusCode, 503);
  assert.doesNotMatch(held.body, /Harbor|Waiting for a verified request|Check for request/);
  delete f.provider.state.hideKind;
  assert.match((await device.page(refresh, read)).body, /Check for request/);
  assert.deepEqual(f.provider.rows, prior);
  assert.equal(device.state.inserts, 1);
  assert.equal(f.commands.length, 0);
  assert.equal(f.state.submitted.length, 0);
  assert.equal(f.state.inboxReads || 0, 0);
});

test('private assignment holds if the permit expires during the last lookup or approval before insertion', async t => {
  const { linkFor } = require('./tablet-binding');
  for (const phase of ['lookup', 'approval']) {
    const fixture = await unassignedWorker(t);
    const { f, device } = fixture;
    const { state, scope } = device;
    const plan = preparePlan(f.config.plans[0], keySecret, scope.visit);
    const key = linkFor(scope, plan, keySecret).OPERATION_KEY;
    let lookups = 0;
    state.onLookup = sql => {
      // The first read decides whether this is a restart. The second is
      // the exact preimage read immediately before attempting a new link.
      if (!sql.includes(key) || ++lookups !== 2) return;
      if (phase === 'lookup') f.state.at = state.authority.expiresAt;
      else state.readApproval = () => {
        f.state.at = state.authority.expiresAt;
        return [state.authority];
      };
    };
    await assert.rejects(createDevelopmentAssignment(assignmentHost(fixture), device.insertAssignment).bind());
    assert.equal(f.state.at, state.authority.expiresAt);
    assert.equal(state.inserts, 0);
    assert.equal(f.provider.rows.size, 0);
  }
});

test('private assignment rechecks expiry after login before writing either half of the pair', async t => {
  for (const stage of ['link', 'prepared']) {
    const fixture = await unassignedWorker(t);
    const { f, device } = fixture;
    const settings = assignmentHost(fixture);
    let reached = false;
    const delayed = insert => async (target, row, beforeWrite) => {
      await Promise.resolve();
      reached = typeof beforeWrite === 'function';
      f.state.at = device.state.authority.expiresAt;
      beforeWrite();
      return insert(target, row);
    };
    if (stage === 'prepared') {
      const callKey = 'call_' + keyedDigest(keySecret, 'telnyx-demo-v1',
        ['demo-progress/1', 'visit', device.selector.projectId, device.visitKey, device.selector.revision]);
      settings.telnyx.effects = createAssignmentEffects({ ...f.provider.options, callKey }, delayed(f.provider.insert));
    }
    const insert = stage === 'link' ? delayed(device.insertAssignment) : device.insertAssignment;
    await assert.rejects(createDevelopmentAssignment(settings, insert).bind());
    assert.equal(reached, true);
    assert.equal(device.state.inserts, stage === 'link' ? 0 : 1);
    assert.equal(f.provider.rows.size, 0);
    assert.equal(f.commands.length, 0);
  }
});

test('private assignment cannot complete a competing link discovered on the final pre-insert read', async t => {
  const { linkFor } = require('./tablet-binding');
  const fixture = await unassignedWorker(t);
  const { f, device } = fixture;
  const plan = preparePlan(f.config.plans[0], keySecret, device.scope.visit);
  const row = linkFor(device.scope, plan, keySecret);
  let lookups = 0;
  device.state.onLookup = sql => {
    if (sql.includes(row.OPERATION_KEY) && ++lookups === 2) device.state.journal.push({ ...row, ROWID: '2' });
  };
  await assert.rejects(createDevelopmentAssignment(assignmentHost(fixture), device.insertAssignment).bind());
  delete device.state.onLookup;
  assert.equal(device.state.journal.length, 2);
  await assert.rejects(createDevelopmentAssignment(assignmentHost(fixture), device.insertAssignment).bind());
  assert.equal(device.state.inserts, 0);
  assert.equal(f.provider.rows.size, 0);
  assert.equal(f.commands.length, 0);
});

test('private assignment cannot publish preparation after a definitive duplicate even with an identical winner', async t => {
  const fixture = await unassignedWorker(t);
  const { f, device } = fixture;
  const competingInsert = (_, row) => {
    device.state.journal.push({ ...row, ROWID: '2' });
    return 'duplicate';
  };
  await assert.rejects(createDevelopmentAssignment(assignmentHost(fixture), competingInsert).bind());
  assert.equal(device.state.journal.length, 2);
  await assert.rejects(createDevelopmentAssignment(assignmentHost(fixture), device.insertAssignment).bind());
  assert.equal(device.state.inserts, 0);
  assert.equal(f.provider.rows.size, 0);
  assert.equal(f.commands.length, 0);
});

test('private assignment rechecks carrier and approval after the last progress lookup before publication', async t => {
  for (const fault of ['carrier', 'approval']) {
    const fixture = await unassignedWorker(t);
    const { f, device } = fixture;
    const bind = () => createDevelopmentAssignment(assignmentHost(fixture), device.insertAssignment).bind();
    f.provider.state.onRead = () => {
      if (!device.state.inserts) return;
      if (fault === 'carrier') f.pin.fallback = true;
      else device.state.authority.status = 'revoked';
    };
    await assert.rejects(bind());
    assert.ok(f.pin.fallback || device.state.authority.status === 'revoked');
    delete f.provider.state.onRead;
    device.state.authority.status = 'verified_active';
    f.pin.fallback = false;
    await assert.rejects(bind());
    assert.equal(device.state.inserts, 1);
    assert.equal(f.provider.rows.size, 0);
    assert.equal(f.commands.length, 0);
  }
});

async function callbackFixture(t, selection, aliasOnly, worker) {
  const { f, device, bind, watch, env, config } = worker ?? await unassignedWorker(t, selection, aliasOnly);
  const link = await bind();
  const init = f.packet('initiated', 10, f.initial);
  async function post(packet, { path = '/admit', method = 'POST', headers = {}, duplicates = {}, sender, voice = worker?.voice,
    chunks = [packet.body.subarray(0, 4), packet.body.subarray(4)], stream, extra = {} } = {}) {
    const values = { host: new URL(devOrigin).host, 'content-type': 'application/json',
      'x-zc-projectid': '101', 'x-zc-environment': 'Development', ...Object.fromEntries(packet.headers), ...headers };
    const headersDistinct = Object.fromEntries(Object.entries(values).map(([k, v]) => [k, [v]]));
    // Exercise Node's actual HTTP byte stream without opening a socket.
    const req = Object.assign(stream ?? new IncomingMessage(new PassThrough()), { method, url: path,
      headers: values, headersDistinct: { ...headersDistinct, ...duplicates }, complete: true, rawTrailers: [], ...extra });
    if (!stream) {
      for (const chunk of chunks) req.push(chunk);
      req.push(null);
    }
    const response = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, end(value) { this.body = value; } };
    const edits = { timeoutMs: 5000 };
    if (aliasOnly) Object.assign(edits, aliasSender(f), sender);
    await (voice ?? f.cold(edits)).callback(req, response);
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.deepEqual(JSON.parse(response.body), { accepted: response.statusCode === 200 });
    return response.statusCode;
  }
  return { f, device, link, watch, init, post, env, config };
}

test('Catalyst binding requires the approved selector, live journal, independent authority and pinned environment', async t => {
  const { f, device, env, bind } = await unassignedWorker(t);
  const { state, selector, visitKey, scope, tablet } = device;
  for (const patch of [{ projectId: '102' }, { operator: 'f'.repeat(64) }, { revision: 'b'.repeat(64) }, scope]) {
    await assert.rejects(tablet.bind({ ...selector, ...patch }, visitKey));
  }
  await assert.rejects(tablet.bind(selector, 'd'.repeat(64)));
  env.X_ZOHO_CATALYST_ENVIRONMENT = 'Production';
  await assert.rejects(bind());
  env.X_ZOHO_CATALYST_ENVIRONMENT = 'Development';
  state.readApproval = () => [state.authority, state.authority];
  await assert.rejects(bind());
  delete state.readApproval;
  f.pin.immutableRelease = false;
  await assert.rejects(bind());
  f.pin.immutableRelease = true;
  device.stop();
  await assert.rejects(bind());
  assert.equal(state.inserts, 0);
  assert.equal(f.provider.rows.size, 0);
  assert.equal(f.commands.length, 0);
});

test('hosted bindings recover original time without extending it or admitting pre-link calls', async t => {
  const { f, device, bind } = await unassignedWorker(t);
  const early = f.packet('initiated', 10, f.initial);
  f.state.at += 100;
  const link = await bind();
  const snapshot = structuredClone(f.provider.rows);
  f.state.at += 50;
  assert.deepEqual(await bind(), link);
  assert.deepEqual(f.provider.rows, snapshot);
  assert.equal(device.state.inserts, 1);
  assert.equal(await f.cold().receive(early), 'hold');
  assert.equal(f.commands.length, 0);
  f.state.at = device.state.authority.expiresAt;
  await assert.rejects(bind());
  assert.deepEqual(f.provider.rows, snapshot);
});

test('the active journal reads the unique successor and sealed link together and rejects uncertain results', async t => {
  const { currentWithLink } = require('./development-operator');
  const { f, device, bind } = await unassignedWorker(t);
  const expected = await bind();
  const { auditor, selector: { operator, projectId, revision }, state } = device;
  const lookup = (reader = auditor) => currentWithLink(reader, operator, projectId, f.config.now, 500, revision);
  const [visit, link] = state.journal;
  const sql = [];
  state.onLookup = query => sql.push(query);
  assert.deepEqual((await lookup()).link, expected);
  assert.deepEqual(sql, [
    "SELECT * FROM DemoOperatorEventsV1 WHERE EVENT_KIND = 'visit' ORDER BY CREATEDTIME DESC LIMIT 1",
    "SELECT * FROM DemoOperatorEventsV1 WHERE OPERATION_KEY = '" + revision
      + "' OR OPERATION_KEY = '" + link.OPERATION_KEY + "' LIMIT 3",
  ]);
  for (const rows of [
    [], [link, { ...link, ROWID: '9' }], [link, visit], [link, visit, visit],
    [{ ...link, REVISION_KEY: hash('wrong reverse') }], [{ ...link, EVENT_KIND: 'visit' }],
    [{ ...link, CONTENT: link.CONTENT + ' ' }], [link, { ...visit, ROWID: link.ROWID, OPERATION_KEY: revision }],
  ]) {
    const reader = { config: auditor.config, zcql: () => ({ executeZCQLQuery(query) {
      return query === sql[1] ? rows : auditor.zcql().executeZCQLQuery(query);
    } }) };
    await assert.rejects(lookup(reader));
  }
  state.onLookup = query => {
    if (query === sql[1]) f.state.at = device.scope.visit.expiresAt;
  };
  await assert.rejects(lookup());
});

test('a tied journal head cannot keep the old link after a Stop and immediate replacement', async t => {
  const { currentWithLink } = require('./development-operator');
  const { linkFor } = require('./tablet-binding');
  const { f, device, bind } = await unassignedWorker(t);
  await bind();
  const { auditor, scope, state } = device;
  const [first] = state.journal;
  first.ROWID = '900';
  f.state.at = JSON.parse(first.CONTENT).at;
  let reverse = false;
  const reader = { config: auditor.config, zcql: () => ({ executeZCQLQuery(query) {
    // Equal creation timestamps can return the earlier visit as the seed.
    if (query.includes('ORDER BY CREATEDTIME')) return [first];
    const rows = auditor.zcql().executeZCQLQuery(query);
    return reverse ? rows.reverse() : rows;
  } }) };
  const lookup = revision => currentWithLink(reader, scope.operator, scope.projectId, f.config.now, 500, revision);
  state.onLookup = query => {
    if (query.includes(' OR OPERATION_KEY = ')) {
      delete state.onLookup;
      device.stop();
    }
  };
  await assert.rejects(lookup());
  device.changeVisit(scope.visit);
  const revision = state.journal.at(-1).REVISION_KEY;
  await assert.rejects(lookup()); // A successor cannot inherit its predecessor's link.
  const plan = preparePlan(f.config.plans[0], keySecret, scope.visit);
  const nextKey = hash('another assigned test');
  const link = linkFor({ ...scope, revision }, { ...plan, route: { ...plan.route, visitKey: nextKey } }, keySecret);
  state.journal.push({ ...link, ROWID: '5' });
  for (reverse of [false, true]) {
    const current = await lookup();
    assert.equal(current.scope.revision, revision);
    assert.equal(current.link.visitKey, nextKey);
    await assert.rejects(lookup(scope.revision));
  }
});

test('pickup reads one linked visit before approval and catches a Stop or replacement during approval', async t => {
  for (const change of ['none', 'stop', 'replace']) {
    const { f, device, init, post } = await callbackFixture(t);
    const { state } = device;
    const queries = [];
    state.onLookup = sql => queries.push(sql);
    let beforeApproval;
    state.readApproval = () => {
      if (!beforeApproval) {
        beforeApproval = queries.slice();
        if (change !== 'none') device.stop();
        if (change === 'replace') device.changeVisit(device.scope.visit);
      }
      return [state.authority];
    };
    const result = await post(init);
    assert.equal(beforeApproval.length, 2);
    assert.match(beforeApproval[0], /ORDER BY CREATEDTIME DESC LIMIT 1$/);
    assert.match(beforeApproval[1], / OR OPERATION_KEY = .+ LIMIT 3$/);
    assert.ok(queries.length > beforeApproval.length);
    if (change === 'none') assert.equal(result, 200);
    assert.deepEqual(f.commands.map(command => command.action), change === 'none' ? ['answer'] : []);
  }
});

test('incomplete Catalyst assignment stays held after lost writes, Stop or withdrawn authority', async t => {
  for (const fault of ['progress', 'stop', 'revoked']) {
    const { f, device, bind } = await unassignedWorker(t);
    const { state } = device;
    if (fault === 'progress') f.provider.state.rejectKind = 'call_progress';
    else state.readApproval = () => {
      if (state.inserts) {
        if (fault === 'revoked') return [];
        device.stop();
      }
      return [state.authority];
    };
    await assert.rejects(bind(), fault);
    assert.equal(state.inserts, 1);
    delete state.readApproval;
    delete f.provider.state.rejectKind;
    await assert.rejects(bind(), fault);
    assert.equal(await f.cold().receive(f.packet('initiated', 10, f.initial)), 'hold');
    assert.equal(state.inserts, 1);
    assert.equal(f.provider.rows.size, 0);
    assert.equal(f.commands.length, 0);
    empty(f);
  }
});

test('two cold Catalyst binders converge on one assignment that cannot be rearmed after answer', async t => {
  const { f, device, bind } = await unassignedWorker(t);
  const [a, b] = await Promise.all([bind(), bind()]);
  assert.deepEqual(a, b);
  assert.equal(device.state.journal.filter(r => r.EVENT_KIND === 'telephone_visit').length, 1);
  assert.equal(f.provider.rows.size, 1);
  assert.equal(await f.cold().receive(f.packet('initiated', 10, f.initial)), 'observed');
  await assert.rejects(bind());
  assert.deepEqual(f.commands.map(c => c.action), ['answer']);
});

function receiptHost({ f, device, env }, effects = f.provider.open()) {
  const { readRoute, readConsent, callIndex } = f.telnyx;
  Object.freeze(device.auditor.config);
  return {
    enabled: true, env, binding: { origin: devOrigin, operatorDigest: device.scope.operator, job: { projectId: '101' } },
    now: f.config.now, timeoutMs: 5000, keySecret, eventSecret: f.config.eventSecret, plans: f.config.plans,
    readConfirmation(key, signal) {
      signal.throwIfAborted();
      return key === f.state.confirmation?.callKey ? [{ ...f.state.confirmation.result }] : [];
    },
    mail: mailboxSettings(f, true),
    telnyx: { assistantId, assistantVersionId, connectionId, model, noticeMediaName, noticeVersion: 'notice-1',
      templateRevision: 7, readRoute, readConsent, callIndex, effects,
      tablet: { auditor: device.auditor, readApproval: () => [device.state.authority] } },
  };
}

async function callbackRequest(t, { acceptanceDelay = 0, selection, aliasOnly = false, lost = false,
  deferTerminal = false, deferConversation = false, worker } = {}) {
  const fixture = await callbackFixture(t, selection, aliasOnly, worker);
  const { f, device, post, init } = fixture;
  f.state.acceptanceDelay = acceptanceDelay;
  f.state.lost = lost;
  assert.equal(f.app.handle, undefined);
  assert.equal(f.rows('DemoVisits').length, 0);
  assert.equal(device.state.inserts, 1);
  assert.equal(await post(init, { path: voiceMount + '/admit', headers: { 'content-length': String(init.body.length) } }), 200);
  assert.equal(await post(f.packet('answered', 100)), 200);
  assert.equal(await post(f.packet('playback.started', 200, noticeStart)), 200);
  assert.equal(await post(f.packet('playback.ended', 5300, f.playback)), 200);
  assert.equal(await post(f.packet('dtmf.received', 5500, { digit: '1' })), 200);
  assert.equal(await post(f.packet('gather.ended', 6700, f.gathered())), 200);
  if (deferConversation) return fixture;
  assert.equal(await post(f.packet('conversation.created', 6800, { conversation_id: f.record.conversation })), 200);
  const tool = f.tool();
  assert.equal(await post(tool, { path: '/final-intake', duplicates: { authorization: ['one', 'two'] } }), 409);
  assert.equal(await post(f.tool({}, 'wrong'), { path: '/final-intake' }), 409);
  assert.equal(await post(tool, { path: voiceMount + '/final-intake' }), 200);
  assert.equal(await post(f.ended()), 200);
  const terminal = f.hangup();
  if (deferTerminal) return { ...fixture, terminal };
  assert.equal(await post(terminal), 200);
  assert.equal(await post(terminal), 200);
  assert.equal(f.state.submitted.length, 1);
  return fixture;
}

test('the carrier may redeliver a signed answer only while its matching claim is awaiting acknowledgment', async t => {
  const { f, init, post } = await callbackFixture(t);
  const fields = { from: f.initial.from, to: f.initial.to, state: 'answered' };
  const answer = () => f.packet('answered', 100, fields);
  assert.equal(await post(answer()), 409);
  const early = [];
  f.state.pauseAnswer = async () => {
    for (const patch of [{}, { call_session_id: 'other' }, { call_leg_id: 'other' },
      { call_control_id: 'v3:other' }, { to: '+12025550107' }, { state: 'hangup' }]) {
      early.push(await post(f.packet('answered', 100, { ...fields, ...patch })));
    }
  };
  assert.equal(await post(init), 200);
  assert.deepEqual(early, [503, 409, 409, 409, 409, 409]);
  assert.deepEqual(f.commands.map(c => c.action), ['answer']);
  assert.equal(await post(answer()), 200);
  f.provider.state.hideKind = 'answer_receipt';
  assert.equal(await post(answer()), 409);
  delete f.provider.state.hideKind;
  await post(answer());
  assert.deepEqual(f.commands.map(c => c.action), ['answer', 'playback_start']);
});

async function pendingReceipt(t, stage) {
  const fixture = await callbackFixture(t);
  const { f, post, init } = fixture;
  assert.equal(await post(init), 200);
  let trigger, event, action, pause, receipt;
  if (stage === 'playback') {
    trigger = f.packet('answered', 100);
    event = patch => f.packet('playback.started', 200, { ...noticeStart, ...patch });
    action = 'playback_start';
    pause = 'pausePlayback';
    receipt = 'playback';
  } else {
    assert.equal(await post(f.packet('answered', 100)), 200);
    assert.equal(await post(f.packet('playback.started', 200, noticeStart)), 200);
    trigger = f.packet('playback.ended', 5300, f.playback);
    if (stage === 'assistant') {
      assert.equal(await post(trigger), 200);
      assert.equal(await post(f.packet('dtmf.received', 5500, { digit: '1' })), 200);
      trigger = f.packet('gather.ended', 6700, f.gathered());
      event = patch => f.packet('conversation.created', 6800, { conversation_id: f.record.conversation, ...patch });
      action = 'ai_assistant_start';
      pause = 'pauseStart';
      receipt = 'started';
    } else {
      event = stage === 'digit' ? patch => f.packet('dtmf.received', 5500, { digit: '1', ...patch })
        : patch => f.packet('gather.ended', 6700, { ...f.gathered(), ...patch });
      action = receipt = 'gather';
      pause = 'pauseGather';
    }
  }
  const sent = Promise.withResolvers();
  const reply = Promise.withResolvers();
  f.state[pause] = () => { sent.resolve(); return reply.promise; };
  const owner = post(trigger);
  assert.equal(await Promise.race([sent.promise, owner]), undefined, 'command was not dispatched');
  const key = 'call_' + keyedDigest(f.config.eventSecret, 'telnyx-session/1', [f.record.session]);
  const operation = createEffectRows(keySecret).callOperation('101', 'progress/' + receipt, key);
  return { ...fixture, owner, action, event, release: reply.resolve, operation };
}

for (const stage of ['playback', 'digit', 'gather', 'assistant']) {
  test('a cold signed ' + stage + ' callback can observe its in-flight command receipt exactly once', async t => {
    const { f, owner, action, post, event, release, operation } = await pendingReceipt(t, stage);
    const packet = event();
    // The response cannot reach the dispatching worker until after the
    // second worker has seen both an incomplete snapshot and a missing receipt.
    let reads = 0;
    f.provider.state.onRead = key => {
      if (key === operation && ++reads === 2) release();
    };
    assert.equal(await post(packet), 200);
    delete f.provider.state.onRead;
    assert.ok(reads >= 3);
    assert.equal(await owner, 200);
    assert.equal(await post(packet), 200);
    if (stage === 'playback') {
      assert.equal(await post(f.packet('playback.ended', 5300, f.playback)), 200);
      assert.equal(f.commands.filter(c => c.action === 'gather').length, 1);
    } else {
      if (stage === 'digit') {
        assert.ok(!f.provider.state.attempts.includes('admission'));
        assert.equal(await post(f.packet('gather.ended', 6700, f.gathered())), 200);
      }
      if (stage === 'gather') assert.equal(await post(f.packet('dtmf.received', 5500, { digit: '1' })), 200);
      if (action === 'gather') {
        assert.equal(f.commands.filter(c => c.action === 'ai_assistant_start').length, 1);
        assert.equal(await post(f.packet('conversation.created', 6800, { conversation_id: f.record.conversation })), 200);
      }
      assert.equal(await post(f.tool(), { path: '/final-intake' }), 200);
      assert.equal(await post(f.ended()), 200);
      assert.equal(await post(f.hangup()), 200);
      assert.equal(f.state.submitted.length, 1);
    }
    assert.equal(f.commands.filter(c => c.action === action).length, 1);
  });

  test('a slow ' + stage + ' recovery cannot extend the original callback budget', async t => {
    const { f, owner, action, post, event, release, operation } = await pendingReceipt(t, stage);
    const tick = performance.now.bind(performance);
    let reads = 0;
    f.provider.state.onRead = key => {
      if (key !== operation) return;
      if (++reads === 2) release();
      // The original worker reads back its write, then the waiting
      // callback reads the receipt and reconstructs the whole call.
      if (reads === 5) t.mock.method(performance, 'now', () => tick() + 5000);
    };
    assert.equal(await post(event()), 409);
    delete f.provider.state.onRead;
    assert.ok(reads >= 5);
    assert.equal(await owner, 200);
    assert.equal(f.commands.filter(c => c.action === action).length, 1);
    empty(f);
  });

  test('an early ' + stage + ' callback cannot replace a receipt, command pair or active visit', async t => {
    for (const fault of ['missing', 'pair', 'mismatch', 'stop', 'expired']) {
      const { f, device, watch, owner, action, post, event, release, operation } = await pendingReceipt(t, stage);
      const mismatch = { playback: { media_name: 'different.wav' }, digit: { digit: '2' },
        gather: { digits: '11' }, assistant: { assistant_id: 'different' } }[stage];
      const packet = event(fault === 'mismatch' ? mismatch : {});
      if (fault === 'pair') {
        const claim = [...f.provider.rows.values()].find(row => row.KIND === action);
        const pair = [...f.provider.rows.values()].find(row => row.KIND === 'reservation' && row.OWNER === claim.OWNER);
        f.provider.rows.delete(pair.OPERATION_KEY);
      }
      let reads = 0;
      f.provider.state.onRead = key => {
        if (key !== operation || ++reads !== 2 || (fault !== 'stop' && fault !== 'expired')) return;
        if (fault === 'stop') device.stop();
        else f.state.at += watch.settings.maxCallMs;
        release();
      };
      assert.equal(await post(packet), 409, fault);
      delete f.provider.state.onRead;
      if (fault === 'pair' || fault === 'mismatch') assert.equal(reads, 1);
      if (fault === 'missing') assert.equal(reads, 4);
      assert.equal(f.state.conversationReads, undefined);
      release();
      await owner;
      assert.equal(f.commands.filter(c => c.action === action).length, 1);
      if (action === 'gather') assert.ok(!f.provider.state.attempts.includes('admission'));
      empty(f);
    }
  });
}

async function delayedNotice(t, startAt = 200, maxStepMs = 8000) {
  const worker = await unassignedWorker(t);
  // The monitor must still allow waiting for the original start. The
  // shorter default fixture would already have reached its cutoff.
  worker.watch.settings.maxStepMs = maxStepMs;
  const fixture = await callbackFixture(t, undefined, false, worker);
  const { f, post, init } = fixture;
  assert.equal(await post(init), 200);
  assert.equal(await post(f.packet('answered', 100)), 200);
  assert.equal(await post(f.packet('playback.started', startAt, noticeStart)), 200);
  const key = 'call_' + keyedDigest(f.config.eventSecret, 'telnyx-session/1', [f.record.session]);
  const operation = createEffectRows(keySecret).callOperation('101', 'progress/playing', key);
  const stamp = f.provider.rows.get(operation);
  assert.ok(stamp && f.provider.rows.delete(operation));
  // Delay visibility of the real signed start until after a cold worker
  // has observed its absence in both the call snapshot and a direct read.
  const reveal = () => f.provider.rows.set(operation, stamp);
  return { ...fixture, operation, reveal };
}

test('a signed notice end recovers the delayed playback start before one Gather across workers', async t => {
  const { f, post, operation, reveal } = await delayedNotice(t);
  let reads = 0;
  f.provider.state.onRead = key => {
    if (key === operation && ++reads === 3) {
      assert.deepEqual(f.commands.map(c => c.action), ['answer', 'playback_start']);
      reveal();
    }
  };
  const end = f.packet('playback.ended', 5300, f.playback);
  const replies = await Promise.all([post(end), post(end)]);
  delete f.provider.state.onRead;
  assert.ok(replies.includes(200), JSON.stringify(replies));
  assert.ok(reads >= 4);
  assert.equal(await post(end), 200);
  assert.deepEqual(f.commands.map(c => c.action), ['answer', 'playback_start', 'gather']);
  assert.equal(await post(f.packet('dtmf.received', 5500, { digit: '1' })), 200);
  assert.equal(await post(f.packet('gather.ended', 6700, f.gathered())), 200);
  assert.equal(f.commands.filter(c => c.action === 'ai_assistant_start').length, 1);
});

test('a delayed playback start cannot authorize a missing or shortened notice, stale leg or expired wait', async t => {
  for (const fault of ['missing', 'short', 'media', 'dual source', 'aborted', 'stopped', 'gone', 'expired', 'late']) {
    const { f, post, device, watch, operation, reveal } = await delayedNotice(t,
      fault === 'short' ? 301 : 200, fault === 'late' ? 3000 : 8000);
    let reads = 0;
    f.provider.state.onRead = key => {
      if (key !== operation || ++reads !== 2) return;
      if (fault !== 'missing') reveal();
      if (fault === 'stopped') device.stop();
      if (fault === 'gone') watch.state.alive = false;
      if (fault === 'expired') f.state.at = NOW + 100 + watch.settings.maxStepMs;
    };
    const fields = { ...f.playback };
    if (fault === 'media') fields.media_name = 'different.wav';
    if (fault === 'dual source') fields.media_url = 'https://example.invalid/other.wav';
    if (fault === 'aborted') fields.status = 'aborted';
    assert.equal(await post(f.packet('playback.ended', 5300, fields)), 409, fault);
    delete f.provider.state.onRead;
    if (['media', 'dual source', 'aborted', 'late'].includes(fault)) assert.equal(reads, 1, fault);
    else if (fault === 'missing') assert.equal(reads, 4);
    else assert.ok(reads > 1, fault);
    assert.deepEqual(f.commands.map(c => c.action), ['answer', 'playback_start'], fault);
    empty(f);
  }
});

test('a pending Gather cannot authorize early input, another gather or unverified consent', async t => {
  for (const fault of ['during notice', 'at dispatch', 'wrong id', 'buffered', 'held', 'missing history']) {
    const { f, owner, post, event, release, operation } = await pendingReceipt(t, 'gather');
    let reads = 0;
    f.provider.state.onRead = key => { if (key === operation && ++reads === 2) release(); };
    let packet;
    if (fault === 'during notice' || fault === 'at dispatch') {
      packet = f.packet('dtmf.received', fault === 'during notice' ? 5100 : 5300, { digit: '1' });
    } else {
      if (fault === 'missing history') f.consent.fullHistory = false;
      if (fault === 'buffered' || fault === 'held') f.consent.digits[0][fault] = true;
      packet = event(fault === 'wrong id' ? { gather_id: 'f'.repeat(40) } : {});
    }
    assert.equal(await post(packet), 409, fault);
    delete f.provider.state.onRead;
    release();
    await owner;
    assert.equal(await post(event()), 409, fault);
    assert.deepEqual(f.commands.map(c => c.action), ['answer', 'playback_start', 'gather', 'hangup'], fault);
    assert.ok(!f.provider.state.attempts.includes('admission'));
    empty(f);
  }
});

test('the answer receipt can precede its visit link but a late or unavailable lookup cannot request a retry', async t => {
  const { f, init, post, watch } = await callbackFixture(t);
  const answer = f.packet('answered', 100, { from: f.initial.from, to: f.initial.to, state: 'answered' });
  const seen = [];
  f.provider.state.pauseAction = 'answer_receipt';
  f.provider.state.pauseCommand = async () => {
    seen.push(await post(answer));
    watch.state.alive = false;
    seen.push(await post(answer));
    watch.state.alive = true;
    f.provider.state.unavailable = true;
    seen.push(await post(answer));
    f.provider.state.unavailable = false;
  };
  assert.equal(await post(init), 200);
  assert.deepEqual(seen, [503, 409, 409]);
  f.state.at += watch.settings.maxStepMs;
  assert.equal(await post(answer), 409);
  assert.deepEqual(f.commands.map(c => c.action), ['answer']);
});

test('a signed answer race cannot reopen a stopped leg or ask for further retries', async t => {
  const { f, init, post } = await callbackFixture(t);
  const answer = f.packet('answered', 100, { from: f.initial.from, to: f.initial.to, state: 'answered' });
  const early = [];
  f.state.pauseAnswer = async () => {
    early.push(await post(answer));
    await post(f.packet('hangup', 125, { hangup_cause: 'normal_clearing' }));
    early.push(await post(answer));
  };
  assert.equal(await post(init), 409);
  assert.deepEqual(early, [503, 409]);
  assert.equal(await post(answer), 409);
  assert.equal(f.commands.filter(c => c.action === 'answer').length, 1);
  assert.ok(!f.commands.some(c => c.action === 'playback_start'));
});

test('a missing reply to answer cannot request another answer or start playback', async t => {
  const { f, init, post } = await callbackFixture(t);
  f.state.loseCommand = 'answer';
  assert.equal(await post(init), 409);
  const answer = f.packet('answered', 100, { from: f.initial.from, to: f.initial.to, state: 'answered' });
  assert.equal(await post(answer), 409);
  assert.equal(f.commands.filter(c => c.action === 'answer').length, 1);
  assert.ok(!f.commands.some(c => c.action === 'playback_start'));
});

test('a pending terminal confirmation requests carrier redelivery and a cold worker settles only once', async t => {
  const { f, post, terminal } = await callbackRequest(t, { aliasOnly: true, deferTerminal: true });
  const commands = f.commands.length;
  f.state.readConfirmation = () => [];
  assert.equal(await post(terminal), 503);
  assert.equal(await post(terminal), 503);
  assert.equal(await post(f.tool(), { path: '/final-intake' }), 409);
  f.state.readConfirmation = () => { throw new Error('unavailable'); };
  assert.equal(await post(terminal), 409);
  assert.equal(await post(terminal, { headers: { 'telnyx-signature-ed25519': 'invalid' } }), 409);
  assert.equal(f.state.submitted.length, 0);
  assert.ok(!f.provider.state.attempts.includes('request'));
  delete f.state.readConfirmation;
  assert.equal(await post(terminal), 200);
  assert.equal(await post(terminal), 200);
  assert.equal(f.commands.length, commands);
  assert.equal(f.state.submitted.length, 1);
  for (const kind of ['request', 'notification']) {
    assert.equal([...f.provider.rows.values()].filter(row => row.KIND === kind).length, 1);
  }
});

test('a cold worker cannot request redelivery after submission, lost reply or an inconclusive outcome check', async t => {
  for (const lost of [false, true]) {
    const { f, post, terminal } = await callbackRequest(t, { aliasOnly: true, deferTerminal: true, lost });
    f.state.readConfirmation = () => [];
    f.provider.state.outcomesUnavailable = true;
    assert.equal(await post(terminal), 409);
    delete f.provider.state.outcomesUnavailable;
    delete f.state.readConfirmation;
    assert.equal(await post(terminal), 200);
    assert.equal(f.state.submitted.length, 1);
    const attempts = f.provider.state.attempts.length;
    f.state.readConfirmation = () => [];
    assert.equal(await post(terminal), 409);
    assert.equal(f.provider.state.attempts.length, attempts);
    assert.equal(f.state.submitted.length, 1);
  }
});

async function delayedConfirmation(t, options) {
  const fixture = await callbackRequest(t, { ...options, aliasOnly: true, deferTerminal: true });
  const { f, device, post, terminal } = fixture;
  const target = { ...device.selector, visitKey: device.visitKey };
  const open = () => f.cold(aliasSender(f));
  const reconcile = (ref = target) => open().reconcileTerminal(ref);
  assert.equal(await reconcile(), 'waiting');
  f.state.readConfirmation = () => [];
  assert.equal(await post(terminal), 503);
  assert.equal(await reconcile(), 'hold');
  assert.equal(f.state.submitted.length, 0);
  assert.ok(!f.provider.state.attempts.includes('request'));
  delete f.state.readConfirmation;
  return { ...fixture, open, reconcile, target };
}

test('a Development alias tablet can refresh a pending hangup only for an unclaimed approved call', async t => {
  const fixture = await delayedConfirmation(t);
  const { f, device, reconcile } = fixture;
  // The worker has observed an empty confirmation. The display must see
  // that same absence until independent confirmation actually arrives.
  delete f.state.confirmation;
  const display = managedDisplay(fixture);
  const page = (path = '/request') => linkedPage(display.open(), path);
  const rows = structuredClone(f.provider.rows);
  const attempts = f.provider.state.attempts.length;
  const pending = await createDevelopmentReceiptReader(display.host)(device.scope, fixture.link, AbortSignal.timeout(5000));
  assert.equal(pending.pendingHangupAt, f.state.at);
  const waiting = await page();
  assert.equal(waiting.statusCode, 200);
  assert.ok(waiting.body.includes('Call ended. Check for a verified request'));
  const refresh = /href="([^"]+)">Check for request/.exec(waiting.body)[1];
  assert.doesNotMatch(waiting.body, /5550109|Fictional slow drain|check-inbox|Received by Sylvara/);
  for (const [subject, key, value] of [
    [f.provider.state, 'outcomesUnavailable', true],
    [f.state, 'conversationPatch', { callKey: 'call_' + 'f'.repeat(64) }],
    [f.state, 'conversationPatch', { consentStatus: 'revoked' }],
    [device.state.authority, 'status', 'revoked'],
  ]) {
    const original = subject[key];
    subject[key] = value;
    const held = await page();
    assert.ok(held.body.includes('Request verification on hold'), key);
    assert.doesNotMatch(held.body, /Check for request|Call ended|5550109|Fictional slow drain/);
    assert.notEqual((await page(refresh)).statusCode, 200);
    subject[key] = original;
  }
  const controller = new AbortController();
  let absenceReads = 0;
  f.provider.state.onAbsenceRead = () => { absenceReads++; controller.abort(); };
  await assert.rejects(createDevelopmentReceiptReader(display.host)(device.scope, fixture.link, controller.signal));
  delete f.provider.state.onAbsenceRead;
  assert.equal(absenceReads, 1);
  assert.deepEqual(f.provider.rows, rows);
  assert.equal(f.provider.state.attempts.length, attempts);
  assert.equal(f.state.submitted.length, 0);
  assert.equal(await reconcile(), 'created');
  const result = await page(refresh);
  assert.equal(result.statusCode, 200);
  assert.ok(result.body.includes(finalNumber));
  assert.doesNotMatch(result.body, /Check for request|Call ended|Received by Sylvara/);
  delete f.state.confirmation;
  // A partial restore can retain just one claim, checkpoint or outcome.
  // Each one independently rules out the unclaimed waiting screen.
  const effects = [...f.provider.rows].filter(([key]) => !rows.has(key));
  assert.deepEqual(effects.map(([, row]) => row.KIND), ['request', 'notification', 'call_progress', 'submission', 'call_progress']);
  for (const [key] of effects) f.provider.rows.delete(key);
  for (const [key, row] of effects) {
    f.provider.rows.set(key, row);
    const hidden = await page();
    assert.ok(hidden.body.includes('Request verification on hold'), row.KIND);
    assert.doesNotMatch(hidden.body, /Check for request|Call ended|5550109|Fictional slow drain/);
    f.provider.rows.delete(key);
  }
  assert.equal(f.state.submitted.length, 1);
  assert.equal(f.state.inboxReads, undefined);
});

test('a Development receipt reader waits for late intake without querying the inbox or spending a claim', async t => {
  const fixture = await callbackRequest(t, { deferConversation: true });
  const { f, device, post } = fixture;
  const created = f.packet('conversation.created', 6800, { conversation_id: f.record.conversation });
  assert.equal(await post(f.hangup()), 200);
  const settings = receiptHost(fixture);
  const stages = [];
  const { callIndex } = settings.telnyx;
  settings.telnyx.callIndex = { ...callIndex, readEvidence(ref, signal) {
    stages.push(ref.terminal);
    return callIndex.readEvidence(ref, signal);
  } };
  let scans = 0;
  settings.mail.audit.fetch = () => { scans++; throw new Error('unexpected lookup'); };
  const reader = createDevelopmentReceiptReader(settings);
  assert.equal((await reader(device.scope, fixture.link, AbortSignal.timeout(5000))).pendingHangupAt, f.state.at);
  assert.equal(f.state.conversationReads, undefined);
  assert.equal(await post(created), 200);
  const early = await device.page('/request', reader);
  assert.ok(early.body.includes('Check for request'));
  assert.equal(await post(f.ended()), 200);
  const before = structuredClone(f.provider.rows);
  const waiting = await device.page('/request', reader);
  assert.ok(waiting.body.includes('Call ended. Check for a verified request'));
  assert.deepEqual(stages, [false, true]);
  const refresh = /href="([^"]+)">Check for request/.exec(waiting.body)[1];
  for (const conflict of [{ callKey: 'call_' + 'f'.repeat(64) }, { assistantId: 'another' },
    { assistantVersionId: 'another' }, { consentStatus: 'revoked' }]) {
    f.state.conversationPatch = conflict;
    const held = await device.page('/request', reader);
    assert.ok(held.body.includes('Request verification on hold'), Object.keys(conflict)[0]);
    assert.doesNotMatch(held.body, /Check for request|Call ended|Confirmed callback/);
    delete f.state.conversationPatch;
  }
  assert.deepEqual(f.provider.rows, before);
  assert.equal(f.state.submitted.length, 0);
  assert.equal(await post(f.tool(), { path: '/final-intake' }), 200);
  const result = await device.page(refresh, reader);
  assert.equal(result.statusCode, 200);
  assert.ok(result.body.includes(finalNumber));
  assert.equal(f.state.submitted.length, 1);
  assert.equal(scans, 0);
});

test('terminal recovery on a fresh worker settles delayed confirmation without another provider callback', async t => {
  const fixture = await delayedConfirmation(t);
  const { f, open, reconcile, device, target } = fixture;
  const commands = f.commands.length;
  const reader = createDevelopmentLinkedOperator(aliasHost(fixture), { initialize: device.initialize, ready: () => true });
  assert.equal(open().tablet.reconcileTerminal, undefined);
  assert.doesNotMatch((await linkedPage(reader, '/request')).body, /5550109|Fictional slow drain/);
  assert.equal(f.state.submitted.length, 0);
  const outcomes = await Promise.all([reconcile(), reconcile()]);
  assert.ok(outcomes.includes('created'));
  assert.equal(await reconcile(), 'replay');
  assert.equal(await aliasPost(fixture)(), 200);
  const result = await linkedPage(reader, '/request');
  assert.ok(result.body.includes(finalNumber));
  assert.match(result.body, /Received by Sylvara/);
  assert.doesNotMatch(result.body, /555-?0107|reconcileTerminal/);
  assert.equal(await reconcile(target), 'replay');
  for (const kind of ['request', 'notification', 'submission']) {
    assert.equal([...f.provider.rows.values()].filter(row => row.KIND === kind).length, 1);
  }
  assert.equal(f.commands.length, commands);
  assert.equal(f.state.submitted.length, 1);
});

test('a cold tablet between request and alias claim can recheck only that visit without another send', async t => {
  const fixture = await delayedConfirmation(t);
  const { f, target, device } = fixture;
  const reader = createDevelopmentLinkedOperator(aliasHost(fixture), { initialize: device.initialize, ready: () => true });
  let early;
  const worker = f.cold(aliasSender(f), {
    async claimNotification(input) {
      early = await linkedPage(reader, '/request');
      return f.provider.open().claimNotification(input);
    },
  });
  assert.equal(await worker.reconcileTerminal(target), 'created');
  assert.ok(early.body.includes(finalNumber));
  assert.match(early.body, /Mail submission<\/dt><dd>On hold/);
  assert.doesNotMatch(early.body, /check-inbox|check-office|Received by Sylvara|Accepted ·/);
  const path = /href="([^"]+)">Check for update/.exec(early.body)[1];
  assert.equal(await aliasPost(fixture)(), 200);
  const seen = await linkedPage(reader, path);
  assert.ok(seen.body.includes(finalNumber));
  assert.match(seen.body, /Received by Sylvara/);
  assert.doesNotMatch(seen.body, /check-request|check-inbox|check-office/);
  f.state.at++;
  device.stop();
  device.changeVisit({ ...device.scope.visit, companyName: 'Meadow Plumbing', expiresAt: f.state.at + 900000 });
  const stale = await linkedPage(reader, path);
  assert.equal(stale.statusCode, 409);
  assert.doesNotMatch(stale.body, /Meadow Plumbing|5550109|Received by Sylvara/);
  assert.equal(f.state.submitted.length, 1);
  assert.equal(f.state.inboxReads, undefined);
  for (const kind of ['request', 'notification', 'submission']) {
    assert.equal([...f.provider.rows.values()].filter(row => row.KIND === kind).length, 1);
  }
});

test('terminal recovery preserves a completed request when a slower worker reaches the claim late', async t => {
  const fixture = await delayedConfirmation(t);
  const { f, target, reconcile, device } = fixture;
  let winner;
  const slow = f.cold(aliasSender(f), {
    async claimNotification(input) {
      // Finish the competing submission after this worker has already
      // checked the Mail journal, but before it attempts its own claim.
      winner = await reconcile();
      return f.provider.open().claimNotification(input);
    },
  });
  assert.equal(await slow.reconcileTerminal(target), 'hold');
  assert.equal(winner, 'created');
  assert.equal(await reconcile(), 'replay');
  assert.equal(f.state.submitted.length, 1);
  const reader = createDevelopmentLinkedOperator(aliasHost(fixture), { initialize: device.initialize, ready: () => true });
  assert.ok((await linkedPage(reader, '/request')).body.includes(finalNumber));
});

test('terminal recovery requires the pinned original visit, project and continuing approval', async t => {
  const { f, env, target, reconcile, device } = await delayedConfirmation(t);
  const snapshot = structuredClone(f.provider.rows);
  for (const patch of [{ operator: 'd'.repeat(64) }, { projectId: '202' }, { revision: 'a'.repeat(64) },
    { visitKey: 'b'.repeat(64) }, { callKey: f.state.confirmation.callKey }, { callbackNumber: finalNumber }]) {
    assert.equal(await reconcile({ ...target, ...patch }), 'hold');
  }
  env.X_ZOHO_CATALYST_ENVIRONMENT = 'Production';
  assert.equal(await reconcile(), 'hold');
  env.X_ZOHO_CATALYST_ENVIRONMENT = 'Development';
  device.state.authority.status = 'revoked';
  assert.equal(await reconcile(), 'hold');
  assert.deepEqual(f.provider.rows, snapshot);
  assert.equal(f.state.submitted.length, 0);
});

test('terminal recovery never accepts a reassigned operator on a warm worker', async t => {
  const { f, device, open, target } = await delayedConfirmation(t);
  const worker = open();
  const snapshot = structuredClone(f.provider.rows);
  const replacement = 'e'.repeat(64);
  assert.notEqual(target.operator, replacement);
  device.tabletOptions.operator = replacement;
  assert.equal(await worker.reconcileTerminal({ ...target, operator: replacement }), 'hold');
  assert.equal(await worker.reconcileTerminal(target), 'hold');
  assert.deepEqual(f.provider.rows, snapshot);
  assert.equal(f.state.submitted.length, 0);
});

test('terminal recovery checks the Development target again after a slow confirmation lookup', async t => {
  const { f, env, reconcile } = await delayedConfirmation(t);
  const snapshot = structuredClone(f.provider.rows);
  f.state.readConfirmation = row => {
    env.X_ZOHO_CATALYST_ENVIRONMENT = 'Production';
    return [row];
  };
  assert.equal(await reconcile(), 'hold');
  assert.equal(env.X_ZOHO_CATALYST_ENVIRONMENT, 'Production');
  assert.deepEqual(f.provider.rows, snapshot);
  assert.equal(f.state.submitted.length, 0);
});

test('terminal recovery on a replaced visit needs exact settlement authority and cannot send or show it', async t => {
  const fixture = await delayedConfirmation(t);
  const { f, device, reconcile, target } = fixture;
  const commands = f.commands.length;
  const closedAt = ++f.state.at;
  device.stop();
  device.changeVisit({ ...device.scope.visit, companyName: 'Meadow Plumbing', expiresAt: f.state.at + 900000 });
  assert.equal(await reconcile(), 'hold');
  const approval = { ...device.state.authority, callKey: f.state.confirmation.callKey, closedAt,
    status: 'verified_settlement' };
  device.state.readApproval = () => [approval];
  assert.equal(await reconcile({ ...target, revision: device.state.journal.at(-1).REVISION_KEY }), 'hold');
  assert.equal(await reconcile(), 'private_settlement');
  assert.equal([...f.provider.rows.values()].filter(row => row.KIND === 'request').length, 1);
  const reader = createDevelopmentLinkedOperator(aliasHost(fixture), { initialize: device.initialize, ready: () => true });
  const result = await linkedPage(reader, '/request');
  assert.match(result.body, /Meadow Plumbing/);
  assert.doesNotMatch(result.body, /5550109|Fictional slow drain|Received by Sylvara/);
  assert.equal(f.commands.length, commands);
  assert.equal(f.state.submitted.length, 0);
  assert.equal(f.provider.state.attempts.includes('notification'), false);
});

test('terminal recovery cannot resend after a lost acknowledgment or accept contradictory callback proof', async t => {
  const lost = await delayedConfirmation(t, { lost: true });
  assert.equal(await lost.reconcile(), 'created');
  assert.equal(await lost.reconcile(), 'replay');
  assert.equal(lost.f.state.submitted.length, 1);
  const result = await createDevelopmentReceiptReader(aliasHost(lost))(lost.device.scope, lost.link, AbortSignal.timeout(5000));
  assert.equal(result.delivery.status, 'uncertain');
  const changed = await delayedConfirmation(t);
  changed.f.state.readConfirmation = value => [{ ...value, callbackNumber: '+12025550107' }];
  assert.equal(await changed.reconcile(), 'hold');
  delete changed.f.state.readConfirmation;
  assert.equal(await changed.reconcile(), 'hold');
  assert.equal(changed.f.provider.state.attempts.includes('request'), false);
  assert.equal(changed.f.state.submitted.length, 0);
});

function aliasHost(fixture, receiver = false) {
  const host = receiptHost(fixture, fixture.f.provider.alias(receiver));
  host.mail = { enabled: true, aliasOnly: true, readerOnly: true, environment: 'Development',
    dataCenter: 'US', mailFrom, qaMailbox, ...mailTarget };
  return host;
}

// Run the actual signed challenge before the receipt callback. Only the
// synthetic registration, key reader and provider storage are supplied here.
async function qualifiedAlias() {
  const digest = (...args) => createHash('sha256').update(JSON.stringify(args)).digest('hex');
  const binding = { origin: devOrigin, projectId: '101', enrollmentId: digest('enrollment'),
    challengeId: digest('challenge'), ruleDigest: digest('rule'), opensAt: NOW - 60000, expiresAt: NOW };
  const source = { ROWID: '1', OWNER: randomUUID(), CONTENT: randomBytes(384).toString('base64url'),
    OPERATION_KEY: digest('demo-mail-registration/1', '101', binding.enrollmentId) };
  const operation = digest('demo-mail-challenge/1', '101', binding.enrollmentId);
  const candidate = { signingKey: randomBytes(32), proofKey: randomBytes(32), mailFrom, qaMailbox };
  binding.enrollmentDigest = reviewDigest(binding, source, candidate);
  const rows = [source], keys = [];
  const qualification = { binding, observedRuleDigest: binding.ruleDigest,
    challengeReceivedTime: String(NOW - 500), async readCandidate(signal) {
    signal.throwIfAborted();
    const signingKey = Buffer.from(candidate.signingKey), proofKey = Buffer.from(candidate.proofKey);
    keys.push(signingKey, proofKey);
    return { ...candidate, signingKey, proofKey };
  } };
  const query = "SELECT * FROM DemoMailEnrollmentV1 WHERE OPERATION_KEY = '" + source.OPERATION_KEY
    + "' OR OPERATION_KEY = '" + operation + "' LIMIT 3";
  const read = () => rows.map(row => ({ DemoMailEnrollmentV1: { ...row } }));
  const challenge = createAliasChallenge({ settings: { enabled: true, binding, timeoutMs: 4500,
    env: { X_ZOHO_CATALYST_ENVIRONMENT: 'Development' } }, version: '24.22.1', ready: () => true,
    now: () => NOW - 1, readCandidate: qualification.readCandidate, initialize: () => ({
      config: { projectId: '101', environment: 'Development' },
      credential: { strictScope: true, getCurrentUser: () => 'admin' },
      zcql: () => ({ executeZCQLQuery(sql) { assert.equal(sql, query); return read(); } }),
    }), async insert(_, row) { rows.push({ ...row, ROWID: '2' }); return 'success'; } });
  const raw = Buffer.from(JSON.stringify({ subject: 'Demo internal QA request ' + challengeReference(binding),
    fromAddress: mailFrom, toAddress: qaMailbox, receivedTime: NOW - 500 }));
  const request = Object.assign(Readable.from([raw]), { method: 'POST', url: '/arrival', rawHeaders: [
    'host', new URL(devOrigin).host, 'x-zc-projectid', '101', 'x-zc-environment', 'Development',
    'content-type', 'application/json', 'x-hook-signature', createHmac('sha256', candidate.signingKey).update(raw).digest('base64'),
  ] });
  const response = { setHeader() {}, end() {} };
  await challenge(request, response);
  assert.equal(response.statusCode, 200);
  return { qualification, rows, keys, candidate, query, read };
}

function aliasPost(fixture, reviewed = qualifiedAlias()) {
  const { config, f } = fixture;
  const { subject } = f.state.submitted[0];
  const event = { subject, fromAddress: mailFrom, toAddress: qaMailbox, receivedTime: f.state.at };
  return async function post(patch = {}, options = {}) {
    const { qualification, candidate, query, read, keys } = await reviewed;
    const raw = Buffer.from(JSON.stringify({ ...event, ...patch }));
    const signature = createHmac('sha256', options.signingKey ?? candidate.signingKey).update(raw).digest('base64');
    const req = Object.assign(Readable.from([raw.subarray(0, 4), raw.subarray(4)]), {
      method: 'POST', url: '/server/demo_mail/arrival',
      rawHeaders: ['host', new URL(devOrigin).host, 'x-zc-projectid', '101', 'x-zc-environment', 'Development',
        'content-type', 'application/json', 'x-hook-signature', signature, ...options.extra || []],
      ...options.req,
    });
    const res = { setHeader() {}, end(value) { this.body = value; } };
    const settings = options.settings ?? aliasHost(fixture, true);
    const { auditor } = settings.telnyx.tablet;
    settings.telnyx.tablet.auditor = { config: auditor.config, zcql: () => ({ executeZCQLQuery(sql) {
      if (sql === query) return options.read ? options.read(req) : read();
      return auditor.zcql().executeZCQLQuery(sql);
    } }) };
    const initialize = () => ({ config });
    if (options.arrivalHost) {
      const { effects: _effects, ...telnyx } = settings.telnyx;
      const { writer, auditor: effectReader } = f.provider.options;
      const handler = options.arrivalHost({
        settings: { ...settings, telnyx }, qualification, writer, auditor: effectReader,
      }, { ready: () => true, initialize, insert: f.provider.insert });
      await handler(req, res);
    } else {
      await createAliasWebhook({ settings, qualification, initialize, ...options.host })(req, res);
    }
    assert.ok(keys.every(key => key.every(byte => byte === 0)));
    assert.deepEqual(JSON.parse(res.body), { accepted: res.statusCode === 200 });
    return res.statusCode;
  };
}

test('a bare signing key cannot enable an alias receipt even on a linked visit', async t => {
  const fixture = await callbackRequest(t, { aliasOnly: true });
  const settings = aliasHost(fixture, true);
  const signingKey = randomBytes(32);
  assert.throws(() => createAliasWebhook({ settings, signingKey, initialize: () => ({ config: fixture.config }) }));
  assert.throws(() => createDevelopmentAliasReceiver(settings, signingKey));
});

test('arrival needs a closed reviewed challenge and fresh independent evidence for both slots', async t => {
  const fixture = await callbackRequest(t, { aliasOnly: true });
  const { f, device } = fixture;
  const proof = await qualifiedAlias();
  const { rows, qualification, candidate, read } = proof;
  const post = aliasPost(fixture, proof);
  const size = f.provider.rows.size;
  let lookups = 0;
  assert.equal(await post({}, { signingKey: randomBytes(32), read() { lookups++; return read(); } }), 409);
  assert.equal(lookups, 0);
  let wipedOnAbort = false;
  assert.equal(await post({}, { read(req) {
    req.emit('aborted');
    wipedOnAbort = proof.keys.every(key => key.every(byte => byte === 0));
    return read();
  } }), 409);
  assert.equal(wipedOnAbort, true);
  const currentRule = qualification.observedRuleDigest;
  assert.equal(await post({}, { read() { qualification.observedRuleDigest = '0'.repeat(64); return read(); } }), 409);
  qualification.observedRuleDigest = currentRule;
  const originalTime = qualification.challengeReceivedTime;
  assert.equal(await post({}, { read() { qualification.challengeReceivedTime = String(NOW - 499); return read(); } }), 409);
  assert.equal(await post(), 409);
  qualification.challengeReceivedTime = originalTime;
  const originalKey = candidate.signingKey;
  candidate.signingKey = randomBytes(32);
  assert.equal(await post({}, { read() { originalKey.copy(proof.keys.at(-2)); return read(); } }), 409);
  candidate.signingKey = originalKey;
  for (const change of [
    () => [], () => [rows[0]], () => [rows[1]], () => [...rows, rows[1]],
    () => [{ ...rows[0], ROWID: '3' }, rows[1]], () => [rows[0], { ...rows[1], CONTENT: 'f'.repeat(64) }],
  ]) {
    assert.equal(await post({}, { read: () => change().map(DemoMailEnrollmentV1 => ({ DemoMailEnrollmentV1 })) }), 409);
  }
  const settings = aliasHost(fixture, true);
  const early = { ...qualification, challengeReceivedTime: String(f.state.at),
    binding: { ...qualification.binding, opensAt: f.state.at, expiresAt: f.state.at + 1000 } };
  assert.equal(await post({}, { host: { qualification: early }, read() { lookups++; return read(); } }), 409);
  assert.equal(lookups, 0);
  for (const patch of [{ observedRuleDigest: '0'.repeat(64) }, { challengeReceivedTime: String(NOW) },
    { binding: { ...qualification.binding, projectId: '202' } },
    { binding: { ...qualification.binding, origin: 'https://other.development.catalystserverless.com' } }]) {
    assert.throws(() => createDevelopmentAliasReceiver(settings, { ...qualification, ...patch }));
  }
  const original = { ...candidate };
  for (const patch of [{ signingKey: randomBytes(32) }, { proofKey: randomBytes(32) },
    { mailFrom: qaMailbox }, { qaMailbox: mailFrom }]) {
    Object.assign(candidate, patch);
    assert.equal(await post(), 409);
    Object.assign(candidate, original);
  }
  assert.equal(f.provider.rows.size, size);
  const reader = createDevelopmentReceiptReader(aliasHost(fixture));
  assert.doesNotMatch((await device.page('/request', reader)).body, /Received by Sylvara/);
  assert.equal(await post(), 200);
  assert.match((await device.page('/request', reader)).body, /Received by Sylvara/);
  assert.equal(f.state.submitted.length, 1);
});

test('cold alias display and listener reject swapped, copied and full worker authority before replay', async t => {
  const fixture = await callbackRequest(t, { aliasOnly: true });
  const { f, device, link } = fixture;
  const before = f.provider.state.reads;
  const size = f.provider.rows.size;
  const host = aliasHost(fixture);
  const display = host.telnyx.effects;
  const listener = aliasHost(fixture, true).telnyx.effects;
  const { qualification } = await qualifiedAlias();
  const read = createDevelopmentReceiptReader(host);
  for (const effects of [display, listener, f.provider.open(), Object.freeze({ ...display }),
    Object.freeze({ ...listener }), Object.freeze({ ...display, submit() {} })]) {
    host.telnyx.effects = effects;
    if (effects !== display) assert.throws(() => createDevelopmentReceiptReader(host));
    if (effects !== listener) assert.throws(() => createDevelopmentAliasReceiver(host, qualification));
  }
  await assert.rejects(read(device.scope, link, AbortSignal.timeout(5000)));
  for (const extra of [{ outbound: {} }, { audit: {} }, { submit() {} }, { readInbox() {} }, { readerOnly: false }]) {
    const settings = aliasHost(fixture, true);
    Object.assign(settings.mail, extra);
    assert.throws(() => createDevelopmentAliasReceiver(settings, qualification));
    settings.telnyx.effects = display;
    assert.throws(() => createDevelopmentReceiptReader(settings));
  }
  assert.equal(f.provider.state.reads, before);
  assert.equal(f.provider.rows.size, size);
});

test('the demo alias window closes only on a fresh empty lookup more than a minute after the claim', async t => {
  const fixture = await callbackRequest(t, { aliasOnly: true, acceptanceDelay: 900 });
  const { f, device, link } = fixture;
  const read = () => createDevelopmentReceiptReader(aliasHost(fixture));
  const size = f.provider.rows.size;
  const acceptedAt = f.state.at;
  f.state.at += 60_000 - f.state.acceptanceDelay;
  const key = f.state.submitted[0].subject.split(' ').at(-1);
  const arrival = createEffectRows(keySecret).digest('operation', 'alias_arrival', key);
  f.provider.state.onRead = operation => {
    if (operation === arrival) f.state.at++;
  };
  const open = await device.page('/request', read());
  delete f.provider.state.onRead;
  assert.equal(f.state.at, acceptedAt - f.state.acceptanceDelay + 60_001);
  assert.match(open.body, /Check for update/);
  assert.doesNotMatch(open.body, /Demo mailbox window closed/);
  const path = /href="([^"]+)">Check for update/.exec(open.body)[1];
  const result = await read()(device.scope, link, AbortSignal.timeout(5000));
  assert.deepEqual(result.delivery, {
    aliasOnly: true, status: 'accepted', providerAcceptedAt: acceptedAt, aliasWindowClosed: true,
  });
  const closed = await device.page(path, read());
  assert.match(closed.body, /Demo mailbox window closed\. Review the original message\. Do not resend\./);
  assert.doesNotMatch(closed.body, /check-request|check-inbox|check-office|Received by Sylvara|Verified ·/);
  assert.equal(await aliasPost(fixture)(), 409);
  assert.equal(f.provider.rows.size, size);
  assert.equal(f.state.inboxReads, undefined);
  assert.equal(f.state.submitted.length, 1);
  f.provider.state.onRead = operation => {
    if (operation === arrival) f.state.at--;
  };
  await assert.rejects(read()(device.scope, link, AbortSignal.timeout(5000)));
});

test('a timely alias arrival remains readable after a late empty lookup without repeating delivery', async t => {
  const fixture = await callbackRequest(t, { aliasOnly: true, lost: true });
  const { f, device } = fixture;
  const view = () => device.page('/request', createDevelopmentReceiptReader(aliasHost(fixture)));
  f.state.at += 60_000;
  assert.equal(await aliasPost(fixture)(), 200);
  f.state.at++;
  const size = f.provider.rows.size;
  f.provider.state.hideKind = 'alias_arrival';
  assert.match((await view()).body, /Demo mailbox window closed/);
  delete f.provider.state.hideKind;
  const recovered = await view();
  assert.match(recovered.body, /Received by Sylvara/);
  assert.match(recovered.body, /Mail submission<\/dt><dd>Uncertain/);
  assert.doesNotMatch(recovered.body, /window closed|check-request|check-inbox|check-office|Verified ·/);
  const record = [...f.provider.rows.values()].find(r => r.KIND === 'alias_arrival');
  record.CONTENT = String(f.state.at);
  const damaged = await view();
  assert.match(damaged.body, /verification on hold/);
  assert.doesNotMatch(damaged.body, /window closed|Received by Sylvara/);
  assert.equal(f.provider.rows.size, size);
  assert.equal(f.state.inboxReads, undefined);
  assert.equal(f.state.submitted.length, 1);
});

async function linkedPage(operator, url, method = 'GET', data) {
  const body = data ? [new URLSearchParams(data).toString()] : [];
  const req = Object.assign(Readable.from(body), { method, url, headers: {
    origin: devOrigin, cookie: '__Host-sylvara-visit=' + '5'.repeat(64),
    'content-type': 'application/x-www-form-urlencoded' } });
  const res = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, end(body) { this.body = body; } };
  await operator(req, res);
  return res;
}

function managedRoute(host, visitKey, mode, conversation) {
  const { routeFixture, accountRef } = require('./telnyx-route-fixture');
  const { callIndex } = host.telnyx;
  const route = { ...host.plans[0].route, visitKey };
  const source = routeFixture({ route, connectionId, noticeMediaName, mode });
  const queries = [];
  const connection = { enabled: true, environment: 'Development', connectionId: 'tablet-audit', accountRef,
    expiresAt: route.expiresAt, readOnly: true, retries: 0, async fetch(url, init) {
      const path = url.slice('https://api.telnyx.com'.length);
      queries.push({ path, init });
      assert.equal(url, 'https://api.telnyx.com' + path);
      assert.equal(init.method, 'GET');
      assert.equal(init.redirect, 'error');
      assert.equal(init.cache, 'no-store');
      init.signal.throwIfAborted();
      if (path === conversation) return Response.json(callIndex.get({ method: 'GET', path }).body);
      assert.ok(Object.hasOwn(source.paths, path));
      return Response.json(source.paths[path]);
    } };
  delete host.telnyx.readRoute;
  host.telnyx.readback = { accountRef, connection, readApproval: source.options.readApproval };
  return { host, source, queries, connection };
}

function privateVoice(fixture) {
  const { createDevelopmentVoiceHost } = require('./development-voice-host');
  const { f, device, env, watch } = fixture;
  const host = receiptHost(fixture);
  const { callIndex } = f.telnyx;
  const selector = { ...device.selector, visitKey: device.visitKey };
  const mode = 'development_voice_v04';
  const { connection, source } = managedRoute(host, device.visitKey, mode, '/v2/ai/conversations/' + f.record.conversation);
  // The read and command grants must survive admission expiry for containment.
  connection.expiresAt = NOW + 180000;
  const fetch = connection.fetch;
  connection.fetch = async (url, init) => {
    const path = url.slice('https://api.telnyx.com'.length);
    if (!path.startsWith('/v2/calls/') && !path.includes('/active_calls')) return fetch(url, init);
    const result = watch.settings.get({ ...init, path });
    return Response.json(result.body, { status: result.status });
  };
  const approval = Object.freeze({ ...mailTarget, environment: 'Development', dataCenter: 'US',
    scope: 'ZohoCatalyst.email.CREATE', connectionLinkName: 'synthetic_link', retries: 0, mailFrom, qaMailbox,
    senderVerified: true, domainVerified: true, builtIn: true, visitKey: device.visitKey,
    opensAt: NOW, expiresAt: NOW + 120000 });
  const app = { config: Object.freeze({ projectId: '101', environment: 'Development' }),
    credential: { strictScope: true, getCurrentUser: () => 'admin' },
    connections: () => ({ async getConnectionCredentials() {
      f.state.mailLookup?.();
      // Model a connection lookup completing in the next Mail timestamp second.
      f.state.at = Math.ceil(f.state.at / 1000) * 1000;
      return { headers: { Authorization: 'Zoho-oauthtoken ' + 'synthetic'.repeat(3) }, parameters: {} };
    } }) };
  const { accountRef } = host.telnyx.readback;
  const { maxCallMs, maxStepMs } = watch.settings;
  const commandGrant = keyedDigest(keySecret, 'development-voice-grant-v1',
    ['101', accountRef, 'voice_sender', NOW + 180000, 'Bearer ' + 'synthetic'.repeat(3)]);
  const permit = { ...selector, mode, accountRef, connectionId, commandConnection: 'voice_sender',
    commandGrant, opensAt: NOW, expiresAt: approval.expiresAt, maxCallMs, maxStepMs, status: 'verified_active',
    internalOnly: true, costApproved: true, monitorReady: true, restorationReady: true };
  const commandApp = { ...app, connections: () => ({ async getConnectionCredentials(link) {
    assert.equal(link, 'voice_sender');
    f.state.commandLookup?.();
    return { headers: { Authorization: 'Bearer ' + 'synthetic'.repeat(3) }, parameters: {} };
  } }) };
  const commands = { environment: 'Development', accountRef, connectionId: permit.commandConnection,
    retries: 0, expiresAt: NOW + 180000, app: commandApp, grantDigest: commandGrant };
  const { writer, auditor } = f.provider.options;
  const settings = { enabled: true, env, selector, origin: devOrigin, initialize: f.catalyst.initialize,
    now: f.config.now, timeoutMs: 5000, keySecret, eventSecret: f.config.eventSecret, plans: f.config.plans,
    writer, auditor, mail: { app, approval },
    readPermit(ref, signal) {
      assert.deepEqual(ref, selector);
      signal.throwIfAborted();
      return [permit];
    },
    readConfirmation(callKey) {
      const admissions = [...f.provider.rows.values()].filter(row =>
        row.KIND === 'admission' && row.CALL_KEY === callKey.slice(5));
      assert.equal(admissions.length, 1);
      if (f.state.confirmationPending) return [];
      const result = { admissionKey: admissions[0].BINDING, callbackNumber: f.state.confirmed,
        confirmedAt: f.record.start + 8300, status: 'final_confirmed' };
      if (f.state.voiceConfirmation) return f.state.voiceConfirmation(callKey, result);
      f.state.confirmation = { callKey, result };
      return [result];
    },
    telnyx: { assistantId, assistantVersionId, connectionId, model, noticeMediaName, noticeVersion: 'notice-1',
      templateRevision: 7, publicKey, toolSecret, watchdog: { maxCallMs, maxStepMs }, commands,
      readConsent: f.telnyx.readConsent, readback: host.telnyx.readback,
      callIndex: { key: callIndex.key, readEvidence: callIndex.readEvidence },
      tablet: { auditor: device.auditor, readApproval: device.readApproval } } };
  const open = () => createDevelopmentVoiceHost(settings, { ready: () => true, insert: f.provider.insert });
  return { settings, permit, source, open };
}

function captureVoiceTransport(t, f, inventory, accounts = []) {
  t.mock.method(require('node:https'), 'request', (url, init, receive) => {
    const request = new (require('node:events').EventEmitter)();
    request.end = body => {
      const target = new URL(url);
      if (target.origin === 'https://api.telnyx.com') {
        if (init.method === 'GET') {
          assert.equal(body, undefined);
          const client = accounts.findLast(item => item.header === init.headers.Authorization);
          if (client) return client.respond(url, init, receive).catch(error => request.emit('error', error));
          return inventory.reply(url, init, receive);
        }
        assert.equal(target.search, '');
        assert.equal(init.method, 'POST');
        assert.equal(init.agent, false);
        assert.equal(init.headers.Authorization, 'Bearer ' + 'synthetic'.repeat(3));
        assert.equal(init.headers['Content-Length'], body.length);
        assert.equal(init.signal.aborted, false);
        const packet = { path: target.pathname, body: JSON.parse(body) };
        f.telnyx.request(packet).then(reply => receive(Object.assign(
          Readable.from([Buffer.from(JSON.stringify(reply.body))]),
          { statusCode: reply.status, complete: true, headersDistinct: { 'content-type': ['application/json'] } }
        ))).catch(error => request.emit('error', error));
        return;
      }
      assert.equal(target.origin, 'https://api.catalyst.zoho.com');
      const sender = catalystSender({}, data => {
        f.state.submitted.push(data);
        if (f.state.lost) return request.emit('error', new Error('synthetic lost acknowledgment'));
        receive(Object.assign(Readable.from([Buffer.from(JSON.stringify({ status: 'success', data }))]),
          { statusCode: 200, headersDistinct: { 'content-type': ['application/json'] } }));
      });
      sender.fetch(String(url), { ...init, body }).catch(error => request.emit('error', error));
    };
    return request;
  });
}

test('private Development voice has no fallback for missing authorization, wrong identity or changing readers', async t => {
  const { createDevelopmentVoiceHost } = require('./development-voice-host');
  assert.equal(createDevelopmentVoiceHost(), undefined);
  const worker = await unassignedWorker(t, undefined, true);
  const { f, init, post } = await callbackFixture(t, undefined, true, worker);
  captureVoiceTransport(t, f);
  const { settings, open, permit } = privateVoice(worker);
  const { telnyx, writer } = settings;
  const edits = [
    { env: { X_ZOHO_CATALYST_ENVIRONMENT: 'Production' } },
    { selector: { ...settings.selector, visitKey: 'e'.repeat(64) } },
    { origin: 'https://other.development.catalystserverless.com' },
    { auditor: writer.app }, { readPermit: settings.readConfirmation },
    { telnyx: { ...telnyx, request: f.telnyx.request } },
    { telnyx: { ...telnyx, commands: { ...telnyx.commands, retries: 1 } } },
    { telnyx: { ...telnyx, commands: { ...telnyx.commands, expiresAt: permit.expiresAt } } },
    { telnyx: { ...telnyx, commands: { ...telnyx.commands, grantDigest: null } } },
    { telnyx: { ...telnyx, commands: { ...telnyx.commands, prepare: f.telnyx.request } } },
    { telnyx: { ...telnyx, commands: { ...telnyx.commands, connectionId: 'synthetic_link' } } },
    { telnyx: { ...telnyx, commands: { ...telnyx.commands, connectionId: telnyx.readback.connection.connectionId } } },
  ];
  for (const edit of edits) {
    assert.throws(() => createDevelopmentVoiceHost({ ...settings, ...edit }, { ready: () => true }));
  }
  const voice = open();
  const validUntil = telnyx.readback.connection.expiresAt;
  telnyx.readback.connection.expiresAt = permit.expiresAt;
  assert.throws(open);
  telnyx.readback.connection.expiresAt = validUntil;
  const start = f.provider.state.attempts.length;
  permit.monitorReady = false;
  assert.equal(await post(init, { voice }), 409);
  permit.monitorReady = true;
  telnyx.readback.connection.fetch = async () => assert.fail('replacement reader');
  assert.equal(await post(init, { voice }), 409);
  assert.equal(f.provider.state.attempts.length, start);
  assert.deepEqual(f.commands, []);
});

// Stand in only for the SDK grant and the remote service. Exercise the
// actual HTTPS transport, including fresh lookups on a cold display.
function managedInventory(fixture, target, mode) {
  const { device } = fixture;
  const host = target.settings ?? target.host;
  const { accountRef, readApproval, connection } = host.telnyx.readback;
  const selector = Object.freeze({ ...device.selector, visitKey: device.visitKey });
  const link = 'reader_' + mode;
  const header = 'Bearer ' + mode + '_synthetic';
  const { expiresAt } = connection;
  const grantDigest = keyedDigest(keySecret, mode + '/inventory-v1',
    [selector.projectId, accountRef, link, expiresAt, header]);
  const app = { config: Object.freeze({ projectId: selector.projectId, environment: 'Development' }),
    credential: { strictScope: true, getCurrentUser: () => 'admin', getCurrentUserType: () => 'admin' },
    connections: () => ({ async getConnectionCredentials(name) {
      assert.equal(name, link);
      client.logins++;
      await client.duringLogin?.();
      return { headers: { Authorization: client.header }, parameters: {} };
    } }) };
  const grant = Object.freeze({ app, connectionId: link, expiresAt, grantDigest });
  const inventory = { ...selector, accountRef, mode, applicationId: connectionId, connectionId: link,
    expiresAt, grantDigest, providerEnforced: true, readOnly: true };
  const client = { header, inventory, logins: 0, paths: [], accesses: [],
    async respond(url, init, receive) {
      const path = url.slice('https://api.telnyx.com/'.length);
      assert.equal(url, 'https://api.telnyx.com/' + path);
      assert.equal(init.agent, false);
      assert.equal(init.method, 'GET');
      assert.deepEqual(init.headers, { Authorization: header, Accept: 'application/json' });
      init.signal.throwIfAborted();
      client.paths.push(path);
      const response = await connection.fetch(url, { ...init, cache: 'no-store', redirect: 'error' });
      client.onReply?.();
      receive(Object.assign(Readable.fromWeb(response.body), { statusCode: response.status,
        complete: client.complete ?? true, headersDistinct: { 'content-type': ['application/json'] } }));
    } };
  target.source.approval.inventory = inventory;
  host.telnyx.readback = Object.freeze({ accountRef, readApproval, selector, grant, readAccess(ref, signal) {
    signal.throwIfAborted();
    assert.deepEqual(ref, { mode, visitKey: selector.visitKey, resource: ref.resource });
    client.accesses.push(ref.resource);
    client.duringAccess?.();
    if (client.revoked) return [];
    return [{ status: 'verified_active', resource: ref.resource, inventory, expiresAt }];
  } });
  return client;
}

function signedDecision(voice) {
  const { voicePermitProposal } = require('./development-voice-permit');
  const { settings } = voice;
  const owner = generateKeyPairSync('ed25519');
  const review = Object.freeze({ sourceRevision: '1'.repeat(40), decisionDigest: hash('synthetic-internal-decision') });
  const { message, permit, withdrawal } = voicePermitProposal(settings, review);
  assert.deepEqual(voice.permit, voicePermitProposal(settings, review).terms);
  const CONTENT = sign(null, Buffer.from(message), owner.privateKey).toString('base64url');
  const state = { rows: [{ ...permit, CONTENT, ROWID: '871' }], lookups: 0 };
  state.withdraw = () => state.rows.push({ ...withdrawal, ROWID: '870' });
  const auditor = {
    config: Object.freeze({ environment: 'Development', projectId: settings.selector.projectId }),
    credential: { strictScope: true, getCurrentUser: () => 'user', getCurrentUserType: () => 'user' },
    zcql: () => ({ async executeZCQLQuery(sql) {
      state.lookups++;
      const prefix = 'SELECT ROWID, OPERATION_KEY, REVISION_KEY, EVENT_KIND, CONTENT FROM DemoOperatorEventsV1'
        + " WHERE OPERATION_KEY = '" + permit.OPERATION_KEY + "' OR OPERATION_KEY = '" + withdrawal.OPERATION_KEY + "'";
      const dispatch = sql === prefix + " OR OPERATION_KEY = '" + settings.selector.revision + "' LIMIT 2";
      if (!dispatch) assert.equal(sql, prefix + ' LIMIT 2');
      await state.onQuery?.();
      if (dispatch && state.stopped) return [...state.rows, { EVENT_KIND: 'visit' }];
      return state.rows.map(row => ({ DemoOperatorEventsV1: { ...row } }));
    } }),
  };
  delete settings.readPermit;
  settings.permit = Object.freeze({ review, publicKey: owner.publicKey, auditor, rowId: '871' });
  return state;
}

test('signed voice decision binds reviewed terms and an independently retained physical row', async t => {
  const { createDevelopmentVoiceHost } = require('./development-voice-host');
  const { signedVoicePermit } = require('./development-voice-permit');
  const worker = await unassignedWorker(t, undefined, true);
  const voice = privateVoice(worker);
  const { settings } = voice;
  managedInventory(worker, voice, 'development_voice_v04');
  assert.throws(() => createDevelopmentVoiceHost(settings));
  const state = signedDecision(voice);
  const [row] = state.rows;
  const { permit, telnyx, mail } = settings;
  const ref = Object.freeze({ ...settings.selector });
  const read = (config = settings) => signedVoicePermit(config)(ref, AbortSignal.timeout(5000));
  assert.deepEqual(await read(), [voice.permit]);
  const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('base64');
  assert.deepEqual(await read({ ...settings, telnyx: { ...telnyx, publicKey: raw } }), [voice.permit]);
  assert.throws(() => createDevelopmentVoiceHost({ ...settings, readPermit: () => [voice.permit] },
    { ready: () => true }));
  assert.throws(() => signedVoicePermit({ ...settings, permit: Object.freeze({ ...permit, publicKey }) }));
  assert.throws(() => signedVoicePermit({ ...settings, permit: Object.freeze({ ...permit, publicKey: privateKey }) }));
  for (const change of [
    { selector: { ...ref, revision: '2'.repeat(64) } },
    { telnyx: { ...telnyx, assistantVersionId: 'different' } },
    { telnyx: { ...telnyx, publicKey: generateKeyPairSync('ed25519').publicKey } },
    { telnyx: { ...telnyx, watchdog: { ...telnyx.watchdog, maxCallMs: 1 } } },
    { mail: { ...mail, approval: { ...mail.approval, qaMailbox: 'changed@example.invalid' } } },
    { permit: Object.freeze({ ...permit, review: Object.freeze({ ...permit.review, decisionDigest: hash('other') }) }) },
    { permit: Object.freeze({ ...permit, review: Object.freeze({ ...permit.review, sourceRevision: 'b'.repeat(40) }) }) },
  ]) await assert.rejects(read({ ...settings, ...change }));
  for (const rows of [[], [row, row], [{ ...row, ROWID: '880' }], [{ ...row, CONTENT: 'A'.repeat(86) }],
    [{ ...row, EVENT_KIND: 'visit' }], [{ ...row, REVISION_KEY: hash('second') }]]) {
    state.rows = rows;
    await assert.rejects(read());
  }
  state.rows = [row];
  const controller = new AbortController();
  state.onQuery = () => controller.abort();
  await assert.rejects(signedVoicePermit(settings)(ref, controller.signal));
  state.onQuery = () => { permit.auditor.credential.strictScope = false; };
  await assert.rejects(read());
  const count = state.lookups;
  await assert.rejects(read());
  assert.equal(state.lookups, count);
});

test('signed voice withdrawal during command lookup leaves only one disconnect across cold workers', async t => {
  const worker = await unassignedWorker(t, undefined, true);
  const voice = privateVoice(worker);
  const client = managedInventory(worker, voice, 'development_voice_v04');
  const decision = signedDecision(voice);
  captureVoiceTransport(t, worker.f, undefined, [client]);
  worker.voice = voice.open();
  const { f, init, post } = await callbackFixture(t, undefined, true, worker);
  assert.equal(await post(init), 200);
  assert.equal(await voice.open().inspect(), 'watching');
  f.state.commandLookup = () => {
    f.state.commandLookup = undefined;
    decision.withdraw();
  };
  assert.equal(await post(f.packet('answered', 100)), 409);
  assert.equal(await voice.open().inspect(), 'hold');
  assert.deepEqual(f.commands.map(row => row.action), ['answer', 'hangup']);
  assert.equal(f.state.submitted.length, 0);
  assert.ok(decision.lookups > 1);
});

test('signed voice rechecks withdrawal and Stop after tablet authorization, before external effects', async t => {
  for (const edge of ['assistant', 'request', 'notification', 'stop']) {
    await t.test(edge, async child => {
      const worker = await unassignedWorker(child, undefined, true);
      const { f, device } = worker;
      const voice = privateVoice(worker);
      const client = managedInventory(worker, voice, 'development_voice_v04');
      const decision = signedDecision(voice);
      captureVoiceTransport(child, f, undefined, [client]);
      worker.voice = voice.open();
      function withdrawAtTablet() {
        device.state.readApproval = () => {
          if (edge === 'stop') decision.stopped = true;
          else if (decision.rows.length === 1) decision.withdraw();
          return [device.state.authority];
        };
      }
      if (edge === 'assistant') {
        const { init, post } = await callbackFixture(child, undefined, true, worker);
        assert.equal(await post(init), 200);
        assert.equal(await post(f.packet('answered', 100)), 200);
        assert.equal(await post(f.packet('playback.started', 200, noticeStart)), 200);
        assert.equal(await post(f.packet('playback.ended', 5300, f.playback)), 200);
        assert.equal(await post(f.packet('dtmf.received', 5500, { digit: '1' })), 200);
        f.state.commandLookup = () => { f.state.commandLookup = null; withdrawAtTablet(); };
        assert.equal(await post(f.packet('gather.ended', 6700, f.gathered())), 409);
        assert.deepEqual(f.commands.map(row => row.action), ['answer', 'playback_start', 'gather', 'hangup']);
      } else {
        const { post, terminal } = await callbackRequest(child, { worker, aliasOnly: true, deferTerminal: true });
        if (edge === 'request') decision.onQuery = withdrawAtTablet;
        else f.state.mailLookup = withdrawAtTablet;
        await post(terminal);
        assert.equal(f.provider.state.attempts.filter(kind => kind === 'request').length, edge === 'request' ? 0 : 1);
        await post(terminal, { voice: voice.open() });
      }
      assert.equal(edge === 'stop' ? decision.stopped : decision.rows.length === 2, true);
      assert.equal(f.state.submitted.length, 0);
    });
  }
});

test('a private Development voice worker joins signed calls, multipart submission and cold alias display', async t => {
  const worker = await unassignedWorker(t, { companyName: 'Harbor West Plumbing' }, true);
  const inventory = assignmentInventory(worker);
  worker.bind = inventory.bind;
  const clients = [];
  captureVoiceTransport(t, worker.f, inventory, clients);
  await signedVoiceDelivery(t, worker, inventory, clients);
});

async function signedVoiceDelivery(t, worker, inventory, clients) {
  const { f } = worker;
  const voice = privateVoice(worker);
  const { open } = voice;
  clients.push(managedInventory(worker, voice, 'development_voice_v04'));
  const decision = signedDecision(voice);
  const listener = open();
  assert.deepEqual(Object.keys(listener), ['callback', 'inspect', 'reconcileTerminal']);
  assert.ok(Object.isFrozen(listener));
  await assert.rejects(listener.inspect('foreign'));
  await assert.rejects(listener.reconcileTerminal({}));
  worker.voice = listener;
  const fixture = await callbackRequest(t, { worker, aliasOnly: true, deferTerminal: true });
  assert.ok(decision.lookups > 1);
  assert.equal(inventory.lookups, 2);
  const paths = Object.keys(inventory.source.paths);
  assert.deepEqual(inventory.requests.sort(), [...paths, ...paths].sort());
  const { post, terminal } = fixture;
  f.state.confirmationPending = true;
  assert.equal(await post(terminal), 503);
  assert.equal(f.state.submitted.length, 0);
  f.state.confirmationPending = false;
  assert.equal(await post(terminal, { voice: open() }), 200);
  assert.equal(await post(terminal), 200);
  assert.equal(f.state.submitted.length, 1);
  assert.equal(f.provider.state.attempts.filter(kind => kind === 'request').length, 1);
  assert.equal(f.provider.state.attempts.filter(kind => kind === 'notification').length, 1);
  assert.deepEqual(f.commands.map(row => row.action), ['answer', 'playback_start', 'gather', 'ai_assistant_start', 'hangup']);
  assert.equal(f.rows('DemoVisits').length, 0);
  function display() {
    const target = managedDisplay(fixture);
    clients.push(managedInventory(fixture, target, 'development_receipt_v04'));
    const { host } = target;
    return createDevelopmentLinkedOperator({ enabled: true, binding: host.binding, env: host.env, now: host.now,
      resolveReader(selector, signal) {
        assert.deepEqual(selector, host.telnyx.readback.selector);
        signal.throwIfAborted();
        return host;
      } }, { initialize: fixture.device.initialize, ready: () => true });
  }
  const waiting = await linkedPage(display(), '/request');
  assert.ok(waiting.body.includes(finalNumber));
  assert.doesNotMatch(waiting.body, /555-?0107|Received by Sylvara/);
  const postArrival = aliasPost(fixture);
  const receipt = () => {
    const target = managedReceipt(fixture, true);
    clients.push(managedInventory(fixture, target, 'development_alias_v04'));
    return postArrival({}, { settings: target.host, arrivalHost: createDevelopmentAliasHost });
  };
  assert.equal(await receipt(), 200);
  assert.equal(await receipt(), 200);
  const result = await linkedPage(display(), '/request');
  assert.match(result.body, /Received by Sylvara/);
  assert.match(result.body, /Harbor West Plumbing/);
  assert.ok(result.body.includes(finalNumber));
  assert.doesNotMatch(result.body, /555-?0107|Harbor Plumbing|Acknowledged ·|Verified ·/);
  assert.equal(f.provider.state.attempts.filter(kind => kind === 'alias_arrival').length, 1);
  assert.equal(clients.length, 5);
  for (const client of clients) {
    const { mode, visitKey } = client.inventory;
    const singles = client.paths.filter(path => /^(v2\/ai\/conversations|v2\/calls|v2\/connections)\//.test(path));
    assert.ok(singles.length > 0);
    assert.equal(client.logins, (client.paths.length - singles.length) / 8 + singles.length);
    for (const path of singles) {
      if (mode !== 'development_voice_v04') assert.equal(path, 'v2/ai/conversations/' + f.record.conversation);
      assert.ok(client.accesses.includes(keyedDigest(keySecret, mode + '/read-v1', [visitKey, path.slice(3)])));
    }
  }
  return fixture;
}

test('private Development voice requires a live leg, original consent, permit and assignment after command lookup', async t => {
  for (const fault of ['consent', 'approval', 'leg', 'late', 'stop', 'route', 'cost', 'reader']) {
    const worker = await unassignedWorker(t, undefined, true);
    const { open, permit, source, settings } = privateVoice(worker);
    captureVoiceTransport(t, worker.f);
    worker.voice = open();
    const { f, init, post, device, watch } = await callbackFixture(t, undefined, true, worker);
    assert.equal(await post(init), 200);
    assert.equal(await post(f.packet('answered', 100)), 200);
    assert.equal(await post(f.packet('playback.started', 200, noticeStart)), 200);
    assert.equal(await post(f.packet('playback.ended', 5300, f.playback)), 200);
    assert.equal(await post(f.packet('dtmf.received', 5500, { digit: '1' })), 200);
    f.state.commandLookup = () => {
      f.state.commandLookup = null;
      if (fault === 'consent') f.state.conversationPatch = { consentStatus: 'withdrawn' };
      if (fault === 'approval') device.state.authority.status = 'withdrawn';
      if (fault === 'leg') watch.state.alive = false;
      if (fault === 'late') f.state.at += 12000;
      if (fault === 'stop') device.stop();
      if (fault === 'route') source.approval.status = 'withdrawn';
      if (fault === 'cost') permit.costApproved = false;
      if (fault === 'reader') settings.telnyx.readback.connection.enabled = false;
    };
    assert.equal(await post(f.packet('gather.ended', 6700, f.gathered())), 409, fault);
    assert.equal(f.commands.some(row => row.action === 'ai_assistant_start'), false, fault);
    assert.equal(f.commands.filter(row => row.action === 'hangup').length, 1, fault);
    assert.equal(f.state.submitted.length, 0);
  }
});

test('managed Answer keeps the signed first-command budget through body, login and final permit', async t => {
  for (const phase of ['delivery', 'body', 'login', 'permit', 'within budget']) {
    await t.test(phase, async child => {
      const worker = await unassignedWorker(child, undefined, true);
      const { f, init, post } = await callbackFixture(child, undefined, true, worker);
      const voice = privateVoice(worker);
      const budget = 1500; // Shorter than both the watchdog step and provider timer.
      voice.source.approval.firstCommandBudgetMs = budget;
      const client = managedInventory(worker, voice, 'development_voice_v04');
      const decision = signedDecision(voice);
      captureVoiceTransport(child, f, undefined, [client]);
      let elapsed = 0, checked = false;
      child.mock.method(performance, 'now', () => elapsed);
      if (phase === 'delivery') f.state.at += budget;
      const stream = new IncomingMessage(new PassThrough());
      stream._read = () => {
        if (phase === 'body') elapsed += budget;
        stream.push(init.body);
        stream.push(null);
      };
      f.state.commandLookup = () => {
        f.state.commandLookup = undefined;
        if (phase === 'login') f.state.at += budget;
        if (phase === 'within budget') f.state.at += budget - 1;
        if (phase === 'permit') decision.onQuery = () => {
          // The second permit read follows the last assignment read.
          if (checked) elapsed = budget;
          checked = true;
        };
      };
      const allowed = phase === 'within budget';
      assert.equal(await post(init, { voice: voice.open(), stream }), allowed ? 200 : 409);
      if (phase === 'permit') assert.equal(elapsed, budget);
      assert.deepEqual(f.commands.map(row => row.action), [allowed ? 'answer' : 'hangup']);
      const commands = structuredClone(f.commands);
      assert.equal(await post(init, { voice: voice.open() }), 409);
      assert.deepEqual(f.commands, commands);
      assert.equal(f.state.submitted.length, 0);
    });
  }
});

test('private Development voice monitor can contain a revoked visit after a restart without another answer', async t => {
  for (const reason of ['permit', 'route', 'stop']) {
    const worker = await unassignedWorker(t, undefined, true);
    const voice = privateVoice(worker);
    const { open, permit, source } = voice;
    const client = managedInventory(worker, voice, 'development_voice_v04');
    captureVoiceTransport(t, worker.f, undefined, [client]);
    worker.voice = open();
    const { f, init, post, device } = await callbackFixture(t, undefined, true, worker);
    assert.equal(await post(init), 200);
    assert.equal(await open().inspect(), 'watching');
    if (reason === 'permit') permit.status = 'revoked';
    if (reason === 'route') source.approval.status = 'revoked';
    if (reason === 'stop') device.stop();
    assert.equal(await open().inspect(), 'hold');
    assert.equal(await open().inspect(), 'hold');
    assert.deepEqual(f.commands.map(row => row.action), ['answer', 'hangup'], reason);
    assert.ok(client.paths.includes('v2/connections/' + connectionId + '/active_calls'));
    assert.ok(client.paths.some(path => path.startsWith('v2/calls/')));
  }
});

test('private Development voice retains one disconnect across permit expiry and cold inspection', async t => {
  const worker = await unassignedWorker(t, undefined, true);
  const { open, permit } = privateVoice(worker);
  captureVoiceTransport(t, worker.f);
  worker.voice = open();
  const { f, init, post } = await callbackFixture(t, undefined, true, worker);
  assert.equal(await post(init), 200);
  f.state.at = permit.expiresAt;
  await open().inspect();
  await open().inspect();
  assert.deepEqual(f.commands.map(row => row.action), ['answer', 'hangup']);
});

test('private Development voice checks final consent and withdrawal after the permit and sender lookups', async t => {
  for (const fault of ['stop', 'consent', 'mail', 'mailPermit', 'loss']) {
    await t.test(fault, async child => {
      const worker = await unassignedWorker(child, undefined, true);
      const { f, device } = worker;
      captureVoiceTransport(child, f);
      const { open, settings, permit } = privateVoice(worker);
      const saved = settings.readPermit;
      let settling = false;
      settings.readPermit = (...args) => {
        if (settling && fault === 'stop') device.stop();
        if (settling && fault === 'consent') f.state.conversationPatch = { consentStatus: 'withdrawn' };
        return saved(...args);
      };
      worker.voice = open();
      const { post, terminal } = await callbackRequest(child, { worker, aliasOnly: true, deferTerminal: true });
      f.state.mailLookup = () => {
        if (fault === 'mail') f.state.conversationPatch = { consentStatus: 'withdrawn' };
        if (fault === 'mailPermit') permit.monitorReady = false;
      };
      settling = true;
      f.state.lost = fault === 'loss';
      await post(terminal);
      await post(terminal, { voice: open() });
      assert.equal(f.state.submitted.length, fault === 'loss' ? 1 : 0);
      assert.equal([...f.provider.rows.values()].filter(row => row.KIND === 'request').length,
        ['consent', 'stop'].includes(fault) ? 0 : 1);
      if (fault === 'loss') {
        assert.equal(await open().reconcileTerminal(), 'replay');
        assert.equal(f.state.submitted.length, 1);
      }
    });
  }
});

function managedAssignment(fixture) {
  const host = assignmentHost(fixture, true);
  return { ...managedRoute(host, host.visitKey, 'development_assignment_v04'),
    bind: () => createDevelopmentAssignment(host, fixture.device.insertAssignment).bind() };
}

function assignmentInventory(fixture) {
  const { host, source } = managedAssignment(fixture);
  const { accountRef, readApproval } = host.telnyx.readback;
  const authorization = 'Bearer ' + 'inventory'.repeat(3);
  const connectionId = 'inventory_only', expiresAt = NOW + 180000;
  const grantDigest = keyedDigest(keySecret, 'development-assignment-grant-v1',
    [host.selector.projectId, accountRef, connectionId, expiresAt, authorization]);
  const role = { strictScope: true, getCurrentUser: () => 'admin', getCurrentUserType: () => 'admin' };
  const app = { config: Object.freeze({ projectId: host.selector.projectId, environment: 'Development' }),
    credential: role, connections: () => ({ async getConnectionCredentials(link) {
      assert.equal(link, connectionId);
      result.lookups++;
      const credentials = { headers: { Authorization: authorization }, parameters: {} };
      await result.duringLogin?.(credentials);
      return credentials;
    } }) };
  const grant = Object.freeze({ app, connectionId, expiresAt, grantDigest });
  host.telnyx.readback = Object.freeze({ accountRef, grant, readApproval });
  source.approval.inventory = { ...host.selector, visitKey: host.visitKey, accountRef, connectionId, expiresAt,
    grantDigest, providerEnforced: true, readOnly: true, assignmentOnly: true };
  const result = { host, source, role, lookups: 0, requests: [],
    bind: () => createDevelopmentAssignment(host, fixture.device.insertAssignment, () => true).bind(),
    reply(url, init, receive) {
      const path = url.slice('https://api.telnyx.com'.length);
      assert.equal(url, 'https://api.telnyx.com' + path);
      assert.equal(init.agent, false);
      assert.deepEqual(init.headers, { Authorization: authorization, Accept: 'application/json' });
      assert.ok(Object.hasOwn(source.paths, path));
      init.signal.throwIfAborted();
      result.requests.push(path);
      const response = Object.assign(Readable.from([Buffer.from(JSON.stringify(source.paths[path]))]),
        { statusCode: result.status ?? 200, complete: true, headersDistinct: { 'content-type': ['application/json'] } });
      receive(response);
    } };
  return result;
}

function invocationClient(services) {
  return { ...services, config: { projectId: '101', environment: 'Development', projectKey: 'fixture' },
    credential: { strictScope: true, getCurrentUser: () => 'admin', getCurrentUserType: () => 'admin' } };
}

async function assignmentJob(t, fromJournal = false, clients) {
  const selected = fromJournal ? { companyName: 'Harbor West Plumbing', hours: 'Sat 8 AM-2 PM CT',
    services: ['Drains'], serviceArea: ['00010'] } : undefined;
  const fixture = await unassignedWorker(t, selected, true);
  const { f, device, env } = fixture;
  let reviewedRoute;
  if (fromJournal) {
    // Pin approval from the intended selection independently of the job's
    // journal read. The original catalog has other choices and no trade.
    const { owner, route } = f.config.plans[0];
    const approved = preparePlan({ ...selected, trade: 'plumbing', owner, route }, f.config.keySecret);
    assert.notEqual(approved.route.visitKey, device.visitKey);
    device.visitKey = device.state.authority.visitKey = approved.route.visitKey;
    reviewedRoute = Object.freeze({ owner, route });
  }
  const inventory = assignmentInventory(fixture);
  captureVoiceTransport(t, f, inventory, clients);
  const { host } = inventory;
  const { selector, visitKey, keySecret, timeoutMs, plans, origin } = host;
  const { effects, tablet, ...telnyx } = host.telnyx;
  const { app: inventoryApp, ...grant } = telnyx.readback.grant;
  telnyx.readback = Object.freeze({ ...telnyx.readback, grant: Object.freeze(grant) });
  const reader = client => ({ ...client, credential: { strictScope: true,
    getCurrentUser: () => 'user', getCurrentUserType: () => 'user' } });
  const operator = reader(tablet.auditor);
  const binding = Object.freeze({ projectId: selector.projectId, poolId: '22', functionId: '35',
    jobName: 'bind_one', opensAt: NOW, expiresAt: NOW + 120000 });
  const { state, app, job, context } = privateJob(binding, '79', 'demo_assign_visit', 'assign_visit');
  const source = { sourceRevision: 'a'.repeat(40), job: binding, auditor: reader(f.provider.options.auditor),
    settings: Object.freeze({ enabled: true, origin, selector: Object.freeze(selector), visitKey, keySecret,
      timeoutMs, ...(fromJournal ? { reviewedRoute } : { plans }), telnyx: Object.freeze({ ...telnyx, tablet: Object.freeze({
        auditor: operator, readApproval: tablet.readApproval }) }) }) };
  const { createAssignmentIdentity } = require('./development-job/terminal-identity');
  const ready = () => true;
  const hostAccess = [];
  const issued = [];
  const path = require.resolve('./development-job/assignment-entry');
  const dependency = require('node:module').createRequire(path);
  const load = compileFunction(readFileSync(path, 'utf8'), ['module', 'require', 'process', 'Date']);
  function open() {
    // Simulate only external clients, time and the private adapter. Exercise
    // real scheduler validation, both journal reads and the managed route.
    const scheduler = invocationClient(app);
    const writer = invocationClient({ datastore: device.writer.datastore });
    const carrier = invocationClient(inventoryApp);
    const clients = [scheduler, writer, carrier];
    if (state.shareScheduler) clients[1] = scheduler;
    if (state.shareCredential) carrier.credential = writer.credential;
    if (state.wrongWriter) writer.config.projectId = '102';
    const entry = {};
    load(entry, name => {
      if (name === '../development-private-source') return { loadPrivateSource(target) {
        assert.equal(target, 'demo_assign_visit');
        return { binding: { sourceRevision: 'a'.repeat(40), origin, projectId: selector.projectId },
          host: { resolveAssignment(...args) { hostAccess.push(args); return Object.freeze({ ...source }); } } };
      } };
      if (name === 'zcatalyst-sdk-node') return { initialize(input, options) {
        assert.equal(input.headers, context.headers);
        assert.deepEqual(options, { scope: 'admin' });
        const client = clients.shift();
        issued.push(client);
        return client;
      } };
      if (name === './terminal-identity') return { createAssignmentIdentity: options =>
        createAssignmentIdentity({ ...options, env, now: f.config.now, ready, version: '24.24.0' }) };
      if (name === '../development-assignment') return { createDevelopmentAssignment: settings =>
        createDevelopmentAssignment(settings, (target, row) => {
          assert.equal(target.app, writer);
          return writer.datastore().table('DemoOperatorEventsV1').insertRow(row);
        }, ready) };
      if (name === '../catalyst-effects') return { createAssignmentEffects: options =>
        createAssignmentEffects(options, (target, row) => {
          assert.equal(target.app, writer);
          return f.provider.insert(f.provider.options.writer, row);
        }) };
      return dependency(name);
    }, { env }, { now: f.config.now });
    return () => entry.exports(job, context);
  }
  return { fixture, state, job, inventory, source, operator, hostAccess, issued, open };
}

test('assignment Job binds one approved visit before pickup and never dispatches', async t => {
  const { fixture, state, inventory, hostAccess, issued, open } = await assignmentJob(t);
  const { device, f } = fixture;
  const run = open();
  await run();
  assert.deepEqual(state.closes, [['success']]);
  assert.deepEqual(hostAccess, [[]]);
  assert.equal(new Set(issued).size, 3);
  assert.ok(issued.every(client => Object.isFrozen(client.config)));
  assert.equal(inventory.lookups, 2);
  assert.equal(inventory.requests.length, 16);
  assert.equal(device.state.inserts, 1);
  assert.deepEqual(f.provider.state.attempts, ['call_progress']);
  assert.ok(state.reads >= 4);
  await run();
  assert.deepEqual(state.closes.at(-1), ['failure']);
  assert.equal(inventory.lookups, 2);
  await open()();
  assert.deepEqual(state.closes.at(-1), ['success']);
  assert.equal(new Set(issued).size, 6);
  assert.equal(inventory.lookups, 3);
  assert.equal(device.state.inserts, 1);
  assert.equal(f.provider.rows.size, 1);
  const link = JSON.parse(device.state.journal.find(row => row.EVENT_KIND === 'telephone_visit').CONTENT);
  const page = await linkedPage(managedDisplay({ ...fixture, link }).open(), '/request');
  assert.match(page.body, /Check for request/);
  assert.equal(f.commands.length + f.state.submitted.length, 0);
});

test('assignment Job builds the approved telephone link from the saved visit and one reviewed route', async t => {
  const { proposeVisitPlan } = require('./development-visit-plan');
  const { findLink } = require('./tablet-binding');
  const clients = [];
  const { fixture, state, source, inventory, open, operator } = await assignmentJob(t, true, clients);
  const { device, f } = fixture;
  assert.equal(Object.hasOwn(source.settings, 'plans'), false);
  assert.deepEqual(Object.keys(source.settings.reviewedRoute).sort(), ['owner', 'route']);
  const { selector, origin, reviewedRoute, keySecret, timeoutMs } = source.settings;
  const proposal = await proposeVisitPlan({ ...reviewedRoute, selector, origin, keySecret, timeoutMs,
    auditor: operator, now: f.config.now });
  assert.deepEqual(proposal.selector, { ...selector, visitKey: source.settings.visitKey });
  assert.equal(f.provider.rows.size + device.state.inserts, 0);
  const approvals = [];
  device.state.readApproval = ref => {
    approvals.push(ref);
    return [device.state.authority];
  };
  await open()();
  assert.deepEqual(state.closes, [['success']]);
  assert.deepEqual(approvals[0], { ...device.selector, visitKey: device.visitKey });
  assert.ok(approvals.length > 1);
  assert.equal(inventory.lookups, 2);
  assert.equal(device.state.inserts, 1);
  const links = device.state.journal.filter(row => row.EVENT_KIND === 'telephone_visit');
  assert.equal(links.length, 1);
  assert.equal(JSON.parse(links[0].CONTENT).visitKey, device.visitKey);
  assert.deepEqual(f.provider.state.attempts, ['call_progress']);
  assert.equal(f.commands.length + f.state.submitted.length, 0);

  // The Job independently rebuilt the proposal. Cold hosts only receive the
  // reviewed snapshot and the authenticated association persisted by that Job.
  const original = f.config.plans;
  f.config.plans = proposal.plans;
  fixture.bind = () => findLink(operator, selector, timeoutMs);
  const call = await signedVoiceDelivery(t, fixture, inventory, clients);
  assert.equal(call.link.visitKey, proposal.selector.visitKey);
  const variables = f.commands.find(c => c.action === 'ai_assistant_start').body.assistant.dynamic_variables;
  assert.equal(variables.company_name, 'Harbor West Plumbing');
  assert.equal(variables.business_hours, 'Sat 8 AM-2 PM CT');
  assert.equal(variables.services, 'Drains');
  assert.equal(variables.service_area, '00010');
  const { content } = f.state.submitted[0];
  assert.ok(content.startsWith('Harbor West Plumbing\n') && content.includes(finalNumber));
  assert.doesNotMatch(content, /555-?0107|Harbor Plumbing/);
  const stale = createDevelopmentReceiptReader({ ...aliasHost(call), plans: original });
  const before = f.provider.state.reads;
  const held = await device.page('/request', stale);
  assert.match(held.body, /Request verification on hold/);
  assert.doesNotMatch(held.body, /555-?0109|Fictional slow drain|Received by Sylvara/);
  assert.equal(f.provider.state.reads, before);
  assert.equal(device.state.inserts, 1);
  assert.equal(f.state.submitted.length, 1);
});

test('assignment Job rejects a conflicting reviewed route or interrupted approval before writes', async t => {
  for (const reason of ['source key', 'approval key', 'stopped during approval', 'both plans and reviewed route']) {
    await t.test(reason, async child => {
      const { fixture, state, source, inventory, open } = await assignmentJob(child, true);
      const { device, f } = fixture;
      let approvals = 0;
      device.state.readApproval = () => {
        approvals++;
        if (reason === 'stopped during approval') device.stop();
        return [device.state.authority];
      };
      if (reason === 'source key') source.settings = Object.freeze({ ...source.settings, visitKey: 'c'.repeat(64) });
      if (reason === 'approval key') device.state.authority.visitKey = 'c'.repeat(64);
      if (reason === 'both plans and reviewed route') {
        source.settings = Object.freeze({ ...source.settings, plans: inventory.host.plans });
      }
      await open()();
      assert.deepEqual(state.closes, [['failure']]);
      if (reason === 'stopped during approval' || reason === 'approval key') assert.equal(approvals, 1);
      if (reason === 'both plans and reviewed route') assert.equal(approvals, 0);
      assert.equal(inventory.lookups + inventory.requests.length, 0);
      assert.equal(device.state.inserts, 0);
      assert.equal(device.state.journal.some(row => row.EVENT_KIND === 'telephone_visit'), false);
      assert.deepEqual(f.provider.state.attempts, []);
      assert.equal(f.provider.rows.size + f.commands.length + f.state.submitted.length, 0);
    });
  }
});

test('assignment Job withholds writes on wrong identity or lost authority and preserves partial state', async t => {
  for (const reason of ['wrong target', 'extra selection', 'revision', 'reader', 'same role',
    'prebound grant', 'extra grant', 'shared scheduler', 'shared credential', 'foreign writer',
    'expired', 'stop', 'scheduler withdrawal', 'lost scheduler after link']) {
    await t.test(reason, async child => {
      const { fixture, state, job, source, operator, open } = await assignmentJob(child);
      const { device, f } = fixture;
      if (reason === 'wrong target') state.record.job_meta_details.target_details.target_name = 'demo_call_watch';
      if (reason === 'extra selection') job.getAllJobParams().visitKey = device.visitKey;
      if (reason === 'revision') source.sourceRevision = 'b'.repeat(40);
      if (reason === 'reader') operator.credential.strictScope = false;
      if (reason === 'same role') source.auditor.credential = operator.credential;
      if (reason === 'prebound grant' || reason === 'extra grant') {
        const { telnyx } = source.settings;
        const grant = Object.freeze({ ...telnyx.readback.grant, ...(reason === 'prebound grant'
          ? { app: invocationClient({}) } : { other: true }) });
        const readback = Object.freeze({ ...telnyx.readback, grant });
        source.settings = Object.freeze({ ...source.settings, telnyx: Object.freeze({ ...telnyx, readback }) });
      }
      if (reason === 'shared scheduler') state.shareScheduler = true;
      if (reason === 'shared credential') state.shareCredential = true;
      if (reason === 'foreign writer') state.wrongWriter = true;
      if (reason === 'expired') state.remaining = 0;
      if (reason === 'stop') state.onRead = count => { if (count === 3) device.stop(); };
      if (reason === 'scheduler withdrawal') state.onRead = count => {
        if (count === 3) state.record.job_status = 'CANCELLED';
      };
      const partial = reason === 'lost scheduler after link';
      if (partial) state.onRead = () => { if (device.state.inserts) throw Error('lost'); };
      await open()();
      assert.deepEqual(state.closes, [['failure']]);
      if (partial) {
        state.onRead = undefined;
        await open()();
        assert.deepEqual(state.closes.at(-1), ['failure']);
      }
      assert.equal(device.state.inserts, partial ? 1 : 0);
      assert.equal(f.provider.rows.size + f.commands.length + f.state.submitted.length, 0);
    });
  }
});

test('assignment inventory verifies isolated defaults on both passes and catches an attached short code', async t => {
  const fixture = await unassignedWorker(t, undefined, true);
  const reader = assignmentInventory(fixture);
  const { paths, lists } = require('./telnyx-route-fixture').isolatedRoute(reader.source);
  captureVoiceTransport(t, fixture.f, reader);
  const link = await reader.bind();
  assert.equal(link.visitKey, fixture.device.visitKey);
  assert.equal(reader.lookups, 2);
  const expected = Object.keys(paths);
  assert.equal(expected.length, 12);
  assert.deepEqual(reader.requests.sort(), [...expected, ...expected].sort());
  const codes = paths[lists.find(path => path.endsWith('/short_codes'))];
  codes.data.push({ id: 'assigned' });
  codes.meta.total_pages = codes.meta.total_results = 1;
  await assert.rejects(reader.bind());
  assert.equal(reader.lookups, 3);
  assert.equal(fixture.device.state.inserts, 1);
  assert.equal(fixture.f.commands.length + fixture.f.state.submitted.length, 0);
});

test('private assignment inventory holds on lost approval, grant drift, stale SDK login or a redirect', async t => {
  const fixture = await unassignedWorker(t, undefined, true);
  for (const reason of ['scope', 'revision', 'expired', 'role', 'rotated', 'extra', 'withdrawn', 'redirect',
    'stalled login', 'split budget', 'late response']) {
    await t.test(reason, async child => {
      const reader = assignmentInventory(fixture);
      const { inventory } = reader.source.approval;
      captureVoiceTransport(child, fixture.f, reader);
      if (reason === 'scope') inventory.providerEnforced = false;
      if (reason === 'revision') inventory.revision = 'b'.repeat(64);
      if (reason === 'redirect') reader.status = 307;
      const at = fixture.f.state.at;
      let tick = 0;
      child.mock.method(performance, 'now', () => {
        const value = tick;
        if (reason === 'split budget' && !tick) tick = reader.host.timeoutMs * 0.6;
        return value;
      });
      if (reason === 'late response') {
        const respond = reader.reply;
        reader.reply = (...args) => {
          respond(...args);
          if (reader.requests.length === 8) tick += reader.host.timeoutMs + 1;
        };
      }
      reader.duringLogin = credentials => {
        if (reason === 'stalled login') tick += reader.host.timeoutMs + 1;
        if (reason === 'split budget') tick += reader.host.timeoutMs * 0.6;
        if (reason === 'expired') fixture.f.state.at = inventory.expiresAt;
        if (reason === 'role') reader.role.strictScope = false;
        if (reason === 'rotated') credentials.headers.Authorization += 'changed';
        if (reason === 'extra') credentials.parameters.additional = 'unexpected';
        if (reason === 'withdrawn') reader.source.state.rows = [];
      };
      await assert.rejects(reader.bind());
      fixture.f.state.at = at;
      assert.equal(reader.lookups, ['scope', 'revision'].includes(reason) ? 0 : 1);
      assert.equal(reader.requests.length, ['redirect', 'late response'].includes(reason) ? 8 : 0);
      assert.equal(fixture.device.state.inserts, 0);
      assert.equal(fixture.f.provider.rows.size, 0);
      assert.equal(fixture.f.commands.length, 0);
    });
  }
});

test('managed assignment checks the dedicated line before both writes and a cold tablet can read it', async t => {
  const fixture = await unassignedWorker(t, undefined, true);
  const { device, f } = fixture;
  const { bind, source, queries } = managedAssignment(fixture);
  const link = await bind();
  assert.equal(link.visitKey, device.visitKey);
  const inventory = Object.keys(source.paths).sort();
  assert.equal(inventory.length, 8);
  assert.deepEqual(queries.map(q => q.path).sort(), [...inventory, ...inventory].sort());
  assert.deepEqual(await bind(), link);
  assert.deepEqual(queries.slice(16).map(q => q.path).sort(), inventory);
  assert.equal(device.state.inserts, 1);
  assert.equal(f.provider.rows.size, 1);
  const display = managedDisplay({ ...fixture, link });
  const page = await linkedPage(display.open(), '/request');
  assert.match(page.body, /Check for request/);
  assert.equal(f.commands.length, 0);
  assert.equal(f.state.submitted.length, 0);
});

test('managed assignment observes a Stop during the final carrier approval before inserting the link', async t => {
  const fixture = await unassignedWorker(t, undefined, true);
  const { host, bind, source } = managedAssignment(fixture);
  const read = host.telnyx.readback.readApproval;
  host.telnyx.readback.readApproval = async (...args) => {
    const grant = await read(...args);
    if (source.observations.length === 3) fixture.device.stop();
    return grant;
  };
  await assert.rejects(bind());
  assert.equal(source.observations.length, 3);
  assert.equal(fixture.device.state.inserts, 0);
  assert.equal(fixture.f.provider.rows.size, 0);
});

test('managed assignment rejects mixed readers, foreign authority and line drift before any write', async t => {
  const fixture = await unassignedWorker(t, undefined, true);
  for (const change of [
    ({ host }) => { host.telnyx.readRoute = fixture.f.telnyx.readRoute; },
    ({ host }) => { host.telnyx.readback.readApproval = host.telnyx.tablet.readApproval; },
    ({ connection }) => { connection.readOnly = false; },
    ({ connection }) => { connection.accountRef = 'other'; },
    ({ source }) => { source.approval.mode = 'development_receipt_v04'; },
    ({ source }) => { source.approval.assistantVersionId = 'other'; },
    ({ source }) => { source.approval.visitKey = 'c'.repeat(64); },
  ]) {
    const target = managedAssignment(fixture);
    change(target);
    await assert.rejects(async () => target.bind());
    assert.equal(target.queries.length, 0);
  }
  const target = managedAssignment(fixture);
  target.source.resources.number.call_forwarding_enabled = true;
  await assert.rejects(target.bind());
  assert.equal(fixture.device.state.inserts, 0);
  assert.equal(fixture.f.provider.rows.size, 0);
});

test('managed assignment rechecks the same account and grant after storage reads and never repairs a partial link', async t => {
  for (const phase of ['expired', 'revoked', 'replaced', 'partial', 'replay']) {
    const fixture = await unassignedWorker(t, undefined, true);
    const { f, device } = fixture;
    const { host, connection, source, bind } = managedAssignment(fixture);
    if (phase === 'replay') await bind();
    const before = structuredClone(f.provider.rows);
    const { linkFor } = require('./tablet-binding');
    const plan = preparePlan(f.config.plans[0], keySecret, device.scope.visit);
    const key = linkFor(device.scope, plan, keySecret).OPERATION_KEY;
    let lookups = 0;
    connection.expiresAt = f.state.at + 1000;
    device.state.onLookup = sql => {
      if (!sql.includes(key) || ++lookups !== (phase === 'replay' ? 1 : phase === 'partial' ? 3 : 2)) return;
      if (phase === 'expired') f.state.at = connection.expiresAt;
      else if (phase === 'revoked') source.state.rows = [];
      else if (phase === 'replaced') host.telnyx.readback.connection = { ...connection };
      else source.approval.expiresAt--;
    };
    await assert.rejects(bind(), phase);
    assert.deepEqual(f.provider.rows, before);
    assert.equal(device.state.inserts, ['partial', 'replay'].includes(phase) ? 1 : 0);
    if (phase === 'partial') {
      delete device.state.onLookup;
      await assert.rejects(bind());
      assert.equal(device.state.inserts, 1);
      assert.equal(f.provider.rows.size, 0);
    }
    assert.equal(f.commands.length, 0);
    assert.equal(f.state.submitted.length, 0);
  }
});

function managedReceipt(fixture, listener) {
  const { f, link } = fixture;
  const host = aliasHost(fixture, listener);
  const { callIndex } = host.telnyx;
  const conversation = '/v2/ai/conversations/' + f.record.conversation;
  const mode = listener ? 'development_alias_v04' : 'development_receipt_v04';
  const target = managedRoute(host, link.visitKey, mode, conversation);
  host.telnyx.callIndex = { key: callIndex.key, readEvidence: callIndex.readEvidence };
  return { ...target, conversation };
}

function managedDisplay(fixture) {
  const target = managedReceipt(fixture, false);
  const open = () => createDevelopmentLinkedOperator(target.host, { initialize: fixture.device.initialize, ready: () => true });
  return { ...target, open };
}

test('an authenticated linked operator lazily resolves only the assigned display on each request', async t => {
  const fixture = await callbackRequest(t, { aliasOnly: true });
  const display = managedDisplay(fixture);
  const client = managedInventory(fixture, display, 'development_receipt_v04');
  captureVoiceTransport(t, fixture.f, undefined, [client]);
  const { host } = display;
  const { binding, env, now } = host;
  const attempts = fixture.f.provider.state.attempts.length;
  const lookups = [];
  const operator = createDevelopmentLinkedOperator({ enabled: true, binding, env, now,
    async resolveReader(selector, signal) {
      assert.ok(Object.isFrozen(selector) && !signal.aborted);
      lookups.push(selector);
      return host;
    } }, { ready: () => true, initialize: fixture.device.initialize });
  assert.equal(lookups.length, 0);
  const page = await linkedPage(operator, '/request');
  assert.equal(page.statusCode, 200);
  assert.ok(page.body.includes(finalNumber));
  assert.doesNotMatch(page.body, /555-?0107|Received by Sylvara/);
  assert.deepEqual(lookups, [host.telnyx.readback.selector]);
  client.revoked = true;
  const stale = await linkedPage(operator, '/request');
  assert.equal(stale.statusCode, 200);
  assert.match(stale.body, /Request verification on hold/);
  assert.doesNotMatch(stale.body, /5550109|Fictional slow drain/);
  assert.equal(lookups.length, 2);
  assert.equal(fixture.f.provider.state.attempts.length, attempts);
});

test('the selected display and signed arrival never read the next business or trust a disconnected Start', async t => {
  const fixture = await callbackRequest(t, { aliasOnly: true });
  const { f, device, link } = fixture;
  const { state, scope } = device;
  const display = managedDisplay(fixture);
  const receiver = managedReceipt(fixture, true);
  const readers = [managedInventory(fixture, display, 'development_receipt_v04'),
    managedInventory(fixture, receiver, 'development_alias_v04')];
  captureVoiceTransport(t, f, undefined, readers);
  const read = () => createDevelopmentReceiptReader(display.host, () => true)(scope, link, AbortSignal.timeout(4500));
  const post = aliasPost(fixture);
  const arrive = () => post({}, { settings: receiver.host, arrivalHost: createDevelopmentAliasHost });
  const [start, assignment] = state.journal;
  const snapshots = [], queries = [];
  state.onLookup = sql => queries.push(sql);
  state.onSelectedRows = (sql, rows) => snapshots.push([sql, rows]);
  assert.equal((await read()).request.callbackNumber, finalNumber);
  const before = f.provider.state.attempts.length;
  const lookups = readers.map(r => r.logins);
  const original = state.onSelectedRows;
  state.onSelectedRows = (sql, rows) => {
    original(sql, rows);
    if (sql.startsWith('SELECT REVISION_KEY,')) rows.length = 0;
  };
  await assert.rejects(read());
  state.onSelectedRows = original;
  const fork = { ...start, ROWID: '82', REVISION_KEY: hash('competing Start'), CONTENT: 'Unrelated business' };
  state.journal.unshift(fork);
  await assert.rejects(read());
  state.journal.shift();
  for (const [prefix, change] of [
    ['SELECT REVISION_KEY,', row => { row.CREATEDTIME = '2026-02-31 09:18:11'; }],
    ['SELECT REVISION_KEY,', row => { row['REVISION_KEY:'] = row.REVISION_KEY; delete row.REVISION_KEY; }],
    ['SELECT REVISION_KEY,', row => { row.CONTENT = 'extra'; }],
    ['SELECT ROWID,', row => { row.ROWID = Number(row.ROWID); }],
    ['SELECT ROWID FROM', row => { row.rowid = row.ROWID; delete row.ROWID; }],
  ]) {
    state.onSelectedRows = (sql, rows) => { if (sql.startsWith(prefix)) change(rows[0]); };
    await assert.rejects(read());
  }
  state.onSelectedRows = (sql, rows) => {
    original(sql, rows);
    if (sql.startsWith('SELECT REVISION_KEY,')) {
      state.onSelectedRows = original;
      device.stop();
      device.changeVisit({ ...scope.visit, companyName: 'Unrelated business' });
    }
  };
  await assert.rejects(read());
  assert.equal(await arrive(), 409);
  assert.equal(f.provider.state.attempts.length, before);
  assert.deepEqual(readers.map(r => r.logins), lookups);
  assert.ok(snapshots.some(([sql]) => sql.startsWith('SELECT ROWID ')));
  assert.ok(snapshots.some(([sql]) => sql === "SELECT REVISION_KEY, CREATEDTIME FROM DemoOperatorEventsV1 WHERE EVENT_KIND = 'visit' ORDER BY CREATEDTIME DESC LIMIT 2"));
  for (const [sql, rows] of snapshots) {
    assert.equal(JSON.stringify(rows).includes('Unrelated business'), false);
    if (sql.includes('CONTENT')) assert.equal(sql,
      "SELECT ROWID, OPERATION_KEY, REVISION_KEY, EVENT_KIND, CONTENT FROM DemoOperatorEventsV1 WHERE REVISION_KEY = '" + scope.revision
        + "' OR OPERATION_KEY = '" + assignment.OPERATION_KEY + "' LIMIT 3");
  }
  assert.ok(queries.every(sql => !sql.startsWith('SELECT *') || sql.includes(assignment.OPERATION_KEY)));
});

for (const consumer of ['display', 'arrival']) {
  test('the selected reader stops before checking ownership after withdrawal during the ' + consumer, async t => {
    const fixture = await callbackRequest(t, { aliasOnly: true });
    const { f, device: { state, scope }, link } = fixture;
    const listener = consumer === 'arrival';
    const target = managedReceipt(fixture, listener);
    const { host } = target;
    const client = managedInventory(fixture, target, listener ? 'development_alias_v04' : 'development_receipt_v04');
    captureVoiceTransport(t, f, undefined, [client]);
    const before = f.provider.state.attempts.length;
    const projections = [];
    state.onSelectedRows = sql => {
      projections.push(sql);
      if (sql.startsWith('SELECT ROWID, ')) host.mail.enabled = false;
    };
    if (listener) {
      assert.equal(await aliasPost(fixture)({}, { settings: host, arrivalHost: createDevelopmentAliasHost }), 409);
    } else {
      await assert.rejects(createDevelopmentReceiptReader(host, () => true)(scope, link, AbortSignal.timeout(4500)));
    }
    assert.equal(host.mail.enabled, false);
    assert.equal(projections.filter(sql => sql.startsWith('SELECT ROWID FROM')).length, 0);
    assert.equal(client.logins, 0);
    assert.equal(f.provider.state.attempts.length, before);
  });
}

test('the selected reader requires a unique newer Start and the exact predecessor even when the row IDs decrease', async t => {
  const { linkFor, selectedVisit } = require('./tablet-binding');
  const { f, device, bind } = await unassignedWorker(t);
  await bind();
  const { auditor, scope, state, visitKey } = device;
  const [original] = state.journal;
  const prior = { ...original, ROWID: '92', CREATEDTIME: '2026-06-01 09:00:00', CONTENT: 'prior business' };
  const revision = hash(JSON.stringify(['visit', prior.REVISION_KEY, original.CONTENT]));
  const start = { ...original, ROWID: '41', CREATEDTIME: '2026-06-01 09:00:00.001',
    OPERATION_KEY: prior.REVISION_KEY, REVISION_KEY: revision };
  const plan = preparePlan(f.config.plans[0], keySecret, scope.visit);
  const link = linkFor({ ...scope, revision }, plan, keySecret);
  // Give the selected Start the first physical position. It would win
  // a one-row lookup even when the database considers both times equal.
  state.journal.splice(0, 2, start, prior, { ...link, ROWID: '39' });
  const selection = Object.freeze({ ...device.selector, revision, visitKey });
  const read = () => selectedVisit(auditor, selection, f.config.now, 500, AbortSignal.timeout(1000), () => {});
  assert.equal((await read()).scope.revision, revision);
  // The Development ZCQL console returns a colon before milliseconds,
  // including in its JSON output. Do not interpret ambiguous widths.
  prior.CREATEDTIME = '2026-06-01 09:00:00:089';
  start.CREATEDTIME = '2026-06-01 09:00:00:091';
  assert.equal((await read()).scope.revision, revision);
  for (const time of ['09:00:00:089', '09:00:00:91', '09:00:00:0110', '09:00:00:bad']) {
    start.CREATEDTIME = '2026-06-01 ' + time;
    await assert.rejects(read());
  }
  prior.CREATEDTIME = '2026-06-01 09:00:00';
  start.CREATEDTIME = '2026-06-01 09:00:00.001';
  // An older competing claimant does not change either of the two head
  // digests. The separate ownership read still has to reject it.
  state.journal.push({ ...start, ROWID: '27', REVISION_KEY: hash('fork'), CREATEDTIME: '2026-06-01 08:59:59' });
  await assert.rejects(read());
  state.journal.pop();
  prior.CREATEDTIME = '2026-06-01 09:00:00.001';
  await assert.rejects(read());
  prior.CREATEDTIME = '2026-06-01 09:00:00';
  start.CREATEDTIME = '2026-06-01 09:00:00.000';
  await assert.rejects(read());
  start.CREATEDTIME = '2026-06-01 09:00:01';
  prior.REVISION_KEY = hash('other chain');
  await assert.rejects(read());
});

test('managed inventory withholds the request when the account, visit or read access changes', async t => {
  const fixture = await callbackRequest(t, { aliasOnly: true });
  const { f } = fixture;
  const before = f.provider.state.attempts.length;
  for (const reason of ['purpose', 'visit', 'truncated', 'rotation', 'version drift', 'withdrawn',
    'late withdrawal', 'stalled']) {
    await t.test(reason, async child => {
      const display = managedDisplay(fixture);
      const client = managedInventory(fixture, display, 'development_receipt_v04');
      captureVoiceTransport(child, f, undefined, [client]);
      if (reason === 'purpose') client.inventory.mode = 'development_voice_v04';
      if (reason === 'visit') client.inventory.visitKey = 'a'.repeat(64);
      if (reason === 'truncated') client.complete = false;
      if (reason === 'rotation') client.header += '_rotated';
      let tick = 0;
      child.mock.method(performance, 'now', () => tick);
      client.duringLogin = () => {
        if (reason === 'version drift') display.host.telnyx.assistantVersionId = 'other-version';
        if (!client.accesses.length) return;
        if (reason === 'withdrawn') client.revoked = true;
        if (reason === 'stalled') tick += display.host.timeoutMs + 1;
      };
      client.onReply = () => {
        if (reason === 'late withdrawal' && client.accesses.length) client.revoked = true;
      };
      const page = await linkedPage(display.open(), '/request');
      assert.ok(!page.body.includes(finalNumber));
      assert.doesNotMatch(page.body, /Received by Sylvara|Fictional slow drain/);
      if (['purpose', 'visit', 'rotation', 'version drift'].includes(reason)) assert.equal(client.paths.length, 0);
      if (reason === 'truncated') assert.equal(client.paths.length, 8);
      if (['withdrawn', 'late withdrawal', 'stalled'].includes(reason)) {
        assert.ok(client.accesses.length > 0);
        assert.equal(client.paths.includes(display.conversation.slice(1)), reason === 'late withdrawal');
      }
      assert.equal(f.provider.state.attempts.length, before);
    });
  }
});

test('managed visit monitor includes pre-login work in the original read deadline', async t => {
  const worker = await unassignedWorker(t, undefined, true);
  const voice = privateVoice(worker);
  const client = managedInventory(worker, voice, 'development_voice_v04');
  captureVoiceTransport(t, worker.f, undefined, [client]);
  const monitor = voice.open();
  let tick = 0;
  t.mock.method(performance, 'now', () => tick);
  client.duringAccess = () => { tick += voice.settings.timeoutMs * 0.6; };
  client.duringLogin = () => { tick += voice.settings.timeoutMs * 0.6; };
  assert.equal(await monitor.inspect(), 'hold');
  assert.equal(client.logins, 1);
  assert.equal(client.paths.length, 0);
  assert.equal(worker.f.commands.length, 0);
});

test('managed visit monitor cannot read with the command key or a substituted access reader', async t => {
  const worker = await unassignedWorker(t, undefined, true);
  const voice = privateVoice(worker);
  const client = managedInventory(worker, voice, 'development_voice_v04');
  captureVoiceTransport(t, worker.f, undefined, [client]);
  const { telnyx } = voice.settings;
  const grant = telnyx.readback;
  telnyx.readback = Object.freeze({ ...grant, readAccess: telnyx.readConsent });
  assert.throws(voice.open);
  telnyx.readback = grant;
  const commands = telnyx.commands;
  commands.grantDigest = keyedDigest(keySecret, 'development-voice-grant-v1',
    ['101', commands.accountRef, commands.connectionId, commands.expiresAt, client.header]);
  assert.equal(await voice.open().inspect(), 'hold');
  assert.equal(client.logins, 1);
  assert.equal(client.paths.length, 0);
  assert.equal(worker.f.commands.length, 0);
});

test('a managed arrival records once and a cold managed display verifies the route and conversation without writes', async t => {
  const fixture = await callbackRequest(t, { aliasOnly: true, deferTerminal: true });
  const { f, post, terminal } = fixture;
  const initial = managedDisplay(fixture);
  const waiting = await linkedPage(initial.open(), '/request');
  assert.match(waiting.body, /Waiting for a verified request/);
  assert.ok(initial.queries.length >= 8);
  assert.equal(await post(terminal), 200);
  const pending = await linkedPage(initial.open(), '/request');
  assert.ok(pending.body.includes(finalNumber));
  assert.doesNotMatch(pending.body, /555-?0107|Received by Sylvara/);
  const display = /href="(\/server\/demo_operator\/display\/[a-f0-9]{64})"/.exec(pending.body)[1];
  const receiver = managedReceipt(fixture, true);
  const before = f.provider.state.attempts.length;
  const commands = f.commands.length;
  const postArrival = aliasPost(fixture);
  const arrivalHost = createDevelopmentAliasHost;
  f.provider.state.lose = true;
  assert.equal(await postArrival({}, { settings: receiver.host, arrivalHost }), 200);
  f.provider.state.lose = false;
  assert.deepEqual(new Set(receiver.queries.map(q => q.path)),
    new Set([...Object.keys(receiver.source.paths), receiver.conversation]));
  assert.ok(receiver.queries.every(q => q.init.signal.aborted));
  assert.equal(await postArrival({}, { settings: managedReceipt(fixture, true).host, arrivalHost }), 200);
  assert.deepEqual(f.provider.state.attempts.slice(before), ['alias_arrival']);
  const attempts = f.provider.state.attempts.length;
  const { open, source, queries, conversation, connection } = managedDisplay(fixture);
  const operator = open();
  const result = await linkedPage(operator, display);
  assert.ok(result.body.includes(finalNumber));
  assert.match(result.body, /Received by Sylvara/);
  assert.doesNotMatch(result.body, /Hang-up to demo mailbox/);
  const operations = await linkedPage(operator, '/operations');
  assert.match(operations.body, /Hang-up to demo mailbox<\/dt><dd>\d+\.\d{3} s/);
  assert.doesNotMatch(operations.body, /Hang-up to inbox|Verified ·|Acknowledged ·/);
  assert.doesNotMatch(result.body, /555-?0107|check-inbox|check-office|call_control_applications/);
  assert.deepEqual(new Set(queries.map(q => q.path)), new Set([...Object.keys(source.paths), conversation]));
  assert.ok(queries.every(q => q.init.signal.aborted));
  f.state.metadataPatch = { assistant_version_id: undefined };
  assert.doesNotMatch((await linkedPage(operator, display)).body, /5550109|Received by Sylvara|Fictional slow drain/);
  delete f.state.metadataPatch;
  const count = queries.length;
  connection.enabled = false;
  assert.doesNotMatch((await linkedPage(operator, display)).body, /5550109|Received by Sylvara|Fictional slow drain/);
  assert.match((await linkedPage(operator, '/prepare')).body, /Stop/);
  assert.equal(queries.length, count);
  assert.equal(f.commands.length, commands);
  assert.equal(f.provider.state.attempts.length, attempts);
  assert.equal(f.state.submitted.length, 1);
});

test('the assembled arrival entry binds a signed receipt to one private assignment and a cold display', async t => {
  const fixture = await callbackRequest(t, { aliasOnly: true });
  const { f } = fixture;
  const proof = await qualifiedAlias();
  const post = aliasPost(fixture, proof);
  const receiver = managedReceipt(fixture, true);
  const client = managedInventory(fixture, receiver, 'development_alias_v04');
  captureVoiceTransport(t, f, undefined, [client]);
  const before = f.provider.state.attempts.length;
  const load = compileFunction(readFileSync(require.resolve('./development-mail-arrival-entry'), 'utf8'),
    ['module', 'require', 'process', 'Date']);
  const binding = Object.freeze({ target: 'demo_mail_arrival', projectId: '101', origin: devOrigin,
    sourceRevision: '1'.repeat(40), hostSha256: hash('arrival host') });
  const resolutions = [];
  const issued = [];
  let assembled = 0;
  let fault;
  let sourceRevision = binding.sourceRevision;
  function arrivalHost({ settings: { env, now, ...settings }, ...roles }, transport) {
    const { readback } = settings.telnyx;
    const { app, ...grant } = readback.grant;
    const writer = invocationClient({});
    const inventory = invocationClient(app);
    if (fault === 'shared credential') inventory.credential = writer.credential;
    if (fault === 'wrong project') writer.config.projectId = '102';
    const clients = [writer, fault === 'shared client' ? writer : inventory];
    const host = Object.freeze({ resolveArrival(...args) {
      resolutions.push(args);
      const descriptor = { projectId: roles.writer.projectId };
      if (fault === 'prebound writer') descriptor.app = writer;
      if (fault === 'prebound grant') grant.app = inventory;
      if (fault === 'extra grant') grant.reader = true;
      const telnyx = Object.freeze({ ...settings.telnyx,
        readback: Object.freeze({ ...readback, grant: Object.freeze(grant) }) });
      return Object.freeze({ ...roles, writer: Object.freeze(descriptor),
        settings: Object.freeze({ ...settings, telnyx }), sourceRevision });
    } });
    // Use the real entry and host. Substitute only the approved private
    // source and the existing synthetic SDK transport and clock.
    const entry = {};
    load(entry, name => {
      if (name === './development-private-source') return { loadPrivateSource(target) {
        assert.equal(target, binding.target);
        return { host, binding };
      } };
      if (name === 'zcatalyst-sdk-node') return { initialize(input, options) {
        assert.deepEqual(options, { scope: 'admin' });
        assert.deepEqual(Object.keys(input), ['headers']);
        assert.deepEqual(Object.keys(input.headers).sort(), ['x-zc-environment', 'x-zc-projectid']);
        const client = clients.shift();
        issued.push(client);
        return client;
      } };
      if (name === './catalyst-insert') return { developmentSdkReady: transport.ready };
      if (name === './development-alias-host') return { createDevelopmentAliasHost(input, checked) {
        assembled++;
        assert.equal(input.settings.telnyx.readback.grant.app, inventory);
        assert.equal(input.writer.app, writer);
        return createDevelopmentAliasHost(input, { ...checked, insert(target, row, beforeWrite) {
          assert.equal(target.app, writer);
          return transport.insert(roles.writer, row, beforeWrite);
        } });
      } };
      return require(name);
    }, { env }, { now });
    return (req, res) => {
      req.headersDistinct = {};
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        (req.headersDistinct[req.rawHeaders[i]] ??= []).push(req.rawHeaders[i + 1]);
      }
      req.headers = Object.fromEntries(Object.entries(req.headersDistinct).map(([key, values]) => [key, values.join(', ')]));
      if (fault === 'changed context') req.once('end', () => {
        req.headers['x-zc-project-key'] = 'different';
        req.headersDistinct['x-zc-project-key'] = ['different'];
      });
      return entry.exports(req, res);
    };
  }
  const options = { settings: receiver.host, arrivalHost };
  const originalCopies = proof.keys.length;
  for (const req of [{ method: 'GET' }, { url: '/register' }, { url: '/arrival?visit=other' }]) {
    assert.equal(await post({}, { ...options, req }), 409);
  }
  assert.equal(await post({}, { ...options, extra: ['x-zc-projectid', '101'] }), 409);
  assert.deepEqual(resolutions, []);
  for (fault of ['prebound writer', 'prebound grant', 'extra grant', 'shared client', 'shared credential', 'wrong project']) {
    assert.equal(await post({}, options), 409, fault);
    assert.equal(assembled, 0, fault);
    if (fault.startsWith('prebound') || fault === 'extra grant') assert.equal(issued.length, 0);
    assert.equal(client.logins, 0);
    assert.equal(f.provider.state.attempts.length, before);
  }
  fault = 'changed context';
  issued.length = 0;
  assert.equal(await post({}, options), 409);
  assert.equal(issued.length, 2);
  assert.equal(assembled, 1);
  assert.equal(proof.keys.length, originalCopies);
  assert.equal(f.provider.state.attempts.length, before);
  fault = undefined;
  assembled = resolutions.length = issued.length = 0;
  sourceRevision = '2'.repeat(40);
  assert.equal(await post({}, options), 409);
  assert.equal(client.logins, 0);
  assert.equal(proof.keys.length, originalCopies);
  sourceRevision = binding.sourceRevision;
  assert.equal(await post({ subject: 'Demo internal QA request demo_' + hash('other claim') }, options), 409);
  assert.equal(f.provider.state.attempts.length, before);
  const pending = await linkedPage(managedDisplay(fixture).open(), '/request');
  assert.ok(pending.body.includes(finalNumber));
  assert.doesNotMatch(pending.body, /Received by Sylvara/);
  assert.equal(await post({}, options), 200);
  assert.equal(await post({}, { ...options, req: { url: '/arrival' } }), 200);
  assert.deepEqual(resolutions, [[], [], [], []]);
  assert.equal(assembled, 3);
  assert.equal(new Set(issued).size, 6);
  assert.ok(issued.every(client => Object.isFrozen(client.config)));
  assert.deepEqual(f.provider.state.attempts.slice(before), ['alias_arrival']);
  assert.equal(f.state.submitted.length, 1);
  const page = await linkedPage(managedDisplay(fixture).open(), '/request');
  assert.match(page.body, /Received by Sylvara/);
  assert.doesNotMatch(page.body, /Acknowledged ·|Verified ·|check-inbox/);
});

test('the arrival host rejects extra capabilities and a withdrawal during the challenge check', async t => {
  const fixture = await callbackRequest(t, { aliasOnly: true });
  const { f } = fixture;
  const before = f.provider.state.attempts.length;
  const proof = await qualifiedAlias();
  const post = aliasPost(fixture, proof);
  const { host, queries } = managedReceipt(fixture, true);
  let settings;
  function arrivalHost(target, transport) {
    settings = target.settings;
    assert.equal(createDevelopmentAliasHost({ settings: { enabled: false } }), undefined);
    // Give the shared identity a valid query interface so only role separation rejects it.
    const shared = { ...target.writer.app, zcql() { assert.fail('read through the writer'); } };
    const writer = { ...target.writer, app: shared };
    assert.throws(() => createDevelopmentAliasHost({ ...target, writer, auditor: shared }, transport));
    assert.throws(() => createDevelopmentAliasHost({ ...target,
      writer: { ...writer, app: settings.telnyx.tablet.auditor } }, transport));
    const telnyx = { ...settings.telnyx, effects: f.provider.store };
    assert.throws(() => createDevelopmentAliasHost({ ...target, settings: { ...settings, telnyx } }, transport));
    return createDevelopmentAliasHost(target, transport);
  }
  assert.equal(await post({}, { settings: host, arrivalHost, read() {
    settings.enabled = false;
    return proof.read();
  } }), 409);
  assert.equal(settings.enabled, false);
  assert.equal(queries.length, 0);
  assert.equal(f.provider.state.attempts.length, before);
  assert.equal(f.state.submitted.length, 1);
});

test('managed arrival requires its own approved purpose and independent readers before any carrier lookup', async t => {
  const fixture = await callbackRequest(t, { aliasOnly: true });
  const { f } = fixture;
  const before = f.provider.state.attempts.length;
  const reviewed = await qualifiedAlias();
  const post = aliasPost(fixture, reviewed);
  const display = managedDisplay(fixture);
  await assert.rejects(createDevelopmentReceiptReader(display.host)(
    fixture.device.scope, fixture.link, AbortSignal.timeout(5000), false, () => {}));
  display.source.approval.mode = 'development_alias_v04';
  assert.match((await linkedPage(display.open(), '/request')).body, /verification on hold/);
  assert.equal(display.queries.length, 0);
  for (const mode of ['development_receipt_v04', 'development_assignment_v04', 'offline_synthetic_v04']) {
    const { host, source, queries } = managedReceipt(fixture, true);
    source.approval.mode = mode;
    assert.equal(await post({}, { settings: host }), 409);
    assert.equal(queries.length, 0);
  }
  for (const change of [
    t => { t.readRoute = () => []; }, t => { t.callIndex.get = () => {}; },
    t => { t.request = () => {}; }, t => { t.watchdog = {}; },
    t => { t.readback.readApproval = reviewed.qualification.readCandidate; },
    t => { t.readback.connection.readOnly = false; },
  ]) {
    const { host, queries } = managedReceipt(fixture, true);
    change(host.telnyx);
    assert.throws(() => createDevelopmentAliasReceiver(host, reviewed.qualification));
    assert.equal(queries.length, 0);
  }
  const unsigned = managedReceipt(fixture, true);
  assert.equal(await post({}, { settings: unsigned.host, signingKey: randomBytes(32) }), 409);
  assert.equal(unsigned.queries.length, 0);
  assert.equal(f.provider.state.attempts.length, before);
});

test('managed arrival rechecks the original approval and visit at the last storage boundary', async t => {
  for (const fault of ['revoked', 'renewed', 'swapped', 'expired', 'stopped', 'after_insert']) {
    const fixture = await callbackRequest(t, { aliasOnly: true, lost: true });
    const { f, device } = fixture;
    const { host, source, connection } = managedReceipt(fixture, true);
    const key = f.state.submitted[0].subject.split(' ').at(-1);
    const arrival = createEffectRows(keySecret).digest('operation', 'alias_arrival', key);
    const before = f.provider.state.attempts.length;
    const commands = f.commands.length;
    let changed = false, reads = 0;
    if (fault === 'after_insert') {
      f.provider.state.pauseAction = 'alias_arrival';
      f.provider.state.pauseCommand = () => { source.state.rows = []; changed = true; };
    } else {
      source.approval.expiresAt = f.state.at + 100;
      const readApproval = host.telnyx.readback.readApproval;
      host.telnyx.readback.readApproval = (...args) => {
        if (fault === 'stopped' && reads === 2 && !changed) {
          device.stop();
          changed = true;
        }
        return readApproval(...args);
      };
      f.provider.state.onRead = operation => {
        if (operation !== arrival || ++reads !== 2 || fault === 'stopped') return;
        changed = true;
        if (fault === 'revoked') source.state.rows = [];
        if (fault === 'renewed') source.approval.expiresAt++;
        if (fault === 'swapped') host.telnyx.readback.connection = { ...connection };
        if (fault === 'expired') f.state.at = source.approval.expiresAt;
      };
    }
    assert.equal(await aliasPost(fixture)({}, { settings: host }), 409, fault);
    assert.equal(changed, true, fault);
    assert.deepEqual(f.provider.state.attempts.slice(before), fault === 'after_insert' ? ['alias_arrival'] : [], fault);
    assert.equal(f.state.submitted.length, 1);
    assert.equal(f.commands.length, commands);
  }
});

test('managed waiting and result pages expire at the earliest grant even if the visit remains open', async t => {
  const fixture = await callbackRequest(t, { aliasOnly: true, deferTerminal: true });
  const { f, device, link, post, terminal } = fixture;
  const { host, connection, source } = managedDisplay(fixture);
  connection.expiresAt = f.state.at + 30000;
  const read = createDevelopmentReceiptReader(host);
  const reload = () => read(device.scope, link, AbortSignal.timeout(5000));
  const waiting = await reload();
  assert.equal(waiting.request, null);
  assert.equal(waiting.linkedUntil, connection.expiresAt);
  assert.equal(await post(terminal), 200);
  source.approval.expiresAt = f.state.at + 10000;
  const linked = await reload();
  assert.equal(linked.request.callbackNumber, finalNumber);
  assert.equal(linked.linkedUntil, source.approval.expiresAt);
  f.state.at = linked.linkedUntil;
  await assert.rejects(reload());
});

test('managed display declines mixed capabilities and wrong grant before provider access', async t => {
  const fixture = await callbackRequest(t, { aliasOnly: true });
  for (const change of [
    t => { t.readRoute = () => []; }, t => { t.callIndex.get = () => {}; },
    t => { t.watchdog = {}; }, t => { t.request = () => {}; },
    t => { t.readback.readApproval = t.tablet.readApproval; },
    t => { t.readback.connection.accountRef = 'other'; },
    t => { t.readback.connection.expiresAt = fixture.f.state.at; },
    t => { t.readback.connection.readOnly = false; },
  ]) {
    const { host, open, queries } = managedDisplay(fixture);
    change(host.telnyx);
    assert.throws(open);
    assert.equal(queries.length, 0);
  }
  for (const change of [{ mode: 'offline_synthetic_v04' }, { assistantVersionId: 'wrong' },
    { connectionId: 'other' }, { accountRef: 'wrong' }, { visitKey: 'a'.repeat(64) }]) {
    const { source, open, queries } = managedDisplay(fixture);
    Object.assign(source.approval, change);
    assert.match((await linkedPage(open(), '/request')).body, /verification on hold/);
    assert.equal(queries.length, 0);
  }
});

test('managed display rechecks the original approval after replay without another provider lookup', async t => {
  const fixture = await callbackRequest(t, { aliasOnly: true });
  const { host, source, open, queries, conversation } = managedDisplay(fixture);
  const read = host.telnyx.readback.readApproval;
  let withdraw = false;
  let checks = 0;
  host.telnyx.readback.readApproval = (ref, signal) => {
    signal.throwIfAborted();
    if (withdraw && --checks === 0) source.state.rows = [];
    return read(ref, signal);
  };
  const operator = open();
  assert.ok((await linkedPage(operator, '/request')).body.includes(finalNumber));
  const paths = queries.splice(0).map(q => q.path);
  assert.ok(paths.includes(conversation));
  // Two approval reads surround each resource batch. One more must
  // compare the original grant after conversation evidence is checked.
  checks = source.observations.length;
  assert.equal(checks, 2 * paths.filter(p => p.startsWith('/v2/phone_numbers?')).length + 1);
  withdraw = true;
  const held = await linkedPage(operator, '/request');
  assert.equal(checks, 0);
  assert.deepEqual(queries.map(q => q.path), paths);
  assert.match(held.body, /verification on hold/);
  assert.doesNotMatch(held.body, /5550109|Fictional slow drain|Received by Sylvara/);
});

test('managed display discards late evidence and rechecks the grant after the last visit read', async t => {
  const fixture = await callbackRequest(t, { aliasOnly: true });
  const { device, link } = fixture;
  const first = managedDisplay(fixture);
  const cancel = new AbortController();
  const read = first.host.telnyx.readback.readApproval;
  first.host.telnyx.readback.readApproval = (...args) => { cancel.abort(); return read(...args); };
  await assert.rejects(createDevelopmentReceiptReader(first.host)(device.scope, link, cancel.signal));
  assert.equal(first.queries.length, 0);
  const { open, connection } = managedDisplay(fixture);
  const operator = open();
  let lookups = 0;
  device.state.onLookup = () => { lookups++; };
  const page = await linkedPage(operator, '/request');
  assert.ok(page.body.includes(finalNumber));
  assert.ok(lookups > 1);
  device.state.onLookup = () => { if (--lookups === 0) connection.enabled = false; };
  const expired = await linkedPage(operator, '/request');
  assert.equal(connection.enabled, false);
  assert.equal(expired.statusCode, 503);
  assert.doesNotMatch(expired.body, /5550109|Fictional slow drain|Received by Sylvara/);
});

// Exercise the real saved-Lead reservation and operator journal before the
// private binder sees a revision. Only CRM, approvals and storage are fixtures.
async function savedLeadTablet(t) {
  const worker = await unassignedWorker(t, undefined, true, { startVisit: false });
  const { f, device, env } = worker;
  const { journal, authority } = device.state;
  const { projectId, operator, visit } = device.scope;
  const { binding, now } = aliasHost(worker);
  const target = { orgHash: hash('synthetic-org'), module: 'Leads', leadId: '1010101010' };
  const fields = { Company: visit.companyName, Normal_Business_Hours: visit.hours,
    Services_Handled: ['Drain Cleaning', 'Fixtures & Faucets'], Primary_Service_Area: visit.serviceArea.join(', ') };
  const accessPage = 'https://request.development.catalystserverless.com/start/' + 'x'.repeat(32);
  const launch = { projectId, operator, browser: hash(JSON.stringify(['11', '5'.repeat(64)])),
    predecessor: hash('visit-v1:' + operator), launchKey: hash('saved-visit'), issuedAt: NOW - 1, expiresAt: NOW + 600000,
    environment: 'Development', crmEnvironment: 'sandbox', synthetic: true, automationContained: true,
    schemaVerified: true, serviceChoices: [...fields.Services_Handled], saved: { target, environment: 'sandbox',
      eligible: true, unconverted: true, modifiedTime: '2026-03-09T00:00:00+00:00', fields },
    form1: { approvalId: hash('separate-approval'), destinationDigest: hash(accessPage) } };
  const app = () => ({ config: device.auditor.config, credential: { strictScope: true, getCurrentUser: () => 'admin' },
    zcql: () => ({ executeZCQLQuery(sql) {
      const batch = /^SELECT \* FROM DemoOperatorEventsV1 WHERE OPERATION_KEY IN \(([^)]+)\) OR REVISION_KEY IN \(([^)]+)\) LIMIT 5$/.exec(sql);
      if (batch) {
        const operations = batch[1].split(',');
        const revisions = batch[2].split(',');
        assert.equal(operations.length, 4);
        assert.equal(revisions.length, 4);
        return journal.filter(r => operations.includes("'" + r.OPERATION_KEY + "'") || revisions.includes("'" + r.REVISION_KEY + "'"))
          .slice(0, 5).map(row => ({ DemoOperatorEventsV1: { ...row } }));
      }
      const [, operation, revision] = /^SELECT \* FROM DemoOperatorEventsV1 WHERE OPERATION_KEY = '([a-f0-9]{64})' OR REVISION_KEY = '([a-f0-9]{64})' LIMIT 2$/.exec(sql);
      return journal.filter(r => r.OPERATION_KEY === operation || r.REVISION_KEY === revision)
        .map(row => ({ DemoOperatorEventsV1: { ...row } }));
    } }) });
  const claims = { enabled: true, env, projectId, keySecret: hash('lead-storage'), writer: app(), auditor: app(), timeoutMs: 3000 };
  const crm = { audits: 0, issues: 0 };
  const lead = { enabled: true, env, binding, now, launch, claims, keySecret: hash('lead-visit'),
    authorize: grant => grant.launchKey === launch.launchKey, read: () => structuredClone(launch.saved),
    async audit() {
      crm.audits++;
      await crm.duringAudit?.();
      return structuredClone(launch.saved);
    },
    form1: { enabled: true, accessPage, readApproval: () => [crm.approval],
      issueOrResume() { crm.issues++; }, verifyIssued() { crm.issues++; } } };
  const host = { enabled: true, env, binding, now, resolve(scope, signal) {
    signal.throwIfAborted();
    return scope.browser === launch.browser ? lead : null;
  } };
  function insert(kind, ref, row) {
    assert.equal(ref.projectId, projectId);
    assert.equal(row.EVENT_KIND, kind);
    if (journal.some(r => r.OPERATION_KEY === row.OPERATION_KEY || r.REVISION_KEY === row.REVISION_KEY)) return 'duplicate';
    journal.push({ ...row, ROWID: String(journal.length + 1) });
    return 'success';
  }
  const transport = { initialize: device.initialize, ready: () => true,
    insertClaim: (ref, row) => insert('lead_claim', ref, row), insertVisit: (ref, row) => insert('visit', ref, row) };
  const page = (url, data) => linkedPage(createDevelopmentResolvedOperator(host, transport, aliasHost(worker)),
    url, data ? 'POST' : 'GET', data);
  const proof = html => /name="proof" value="([0-9a-f]+)"/.exec(html)[1];
  f.state.at = NOW - 1;
  const review = await page('/lead-review');
  assert.equal(review.statusCode, 303);
  const form = await page(review.headers.Location);
  assert.match(form.body, /value="Harbor Plumbing" readonly/);
  const start = await page('/start', { proof: proof(form.body), companyName: visit.companyName, hours: visit.hours,
    preset: visit.preset, services: visit.services.join(', '), serviceArea: visit.serviceArea.join(', ') });
  assert.equal(start.statusCode, 303);
  assert.deepEqual(journal.map(row => row.EVENT_KIND), ['lead_claim', 'visit']);
  assert.deepEqual(JSON.parse(journal[1].CONTENT).visit, visit);
  f.state.at = NOW;
  const revision = journal[1].REVISION_KEY;
  device.scope.revision = device.selector.revision = authority.revision = revision;
  crm.approval = { purpose: 'assisted_form1', status: 'verified_active', launch: structuredClone(launch),
    revision, visitClaim: JSON.parse(journal[0].CONTENT).content, issuedAt: NOW, expiresAt: NOW + 120000 };
  worker.bind = managedAssignment(worker).bind;
  return { worker, crm, page, proof, request: start.headers.Location };
}

test('resolved Lead action expires during the telephone read without hiding the active assignment', async t => {
  const { worker, crm, page, request } = await savedLeadTablet(t);
  const { f } = worker;
  await worker.bind();
  crm.approval.expiresAt = NOW + 1000;
  assert.match((await page(request)).body, /lead-continue/);
  f.provider.state.onRead = () => { f.state.at = crm.approval.expiresAt; };
  const crossed = await page(request);
  assert.equal(f.state.at, crm.approval.expiresAt);
  assert.match(crossed.body, /Waiting for a verified request/);
  assert.doesNotMatch(crossed.body, /lead-continue/);
  assert.equal(crm.issues, 0);
  assert.equal(f.state.submitted.length, 0);
});

test('resolved saved Lead keeps one call and alias receipt across workers, CRM outage, withdrawal and Stop', async t => {
  const { worker, crm, page, proof, request } = await savedLeadTablet(t);
  assert.match((await page(request)).body, /No telephone assignment/);
  const fixture = await callbackRequest(t, { worker, aliasOnly: true, deferTerminal: true });
  const { f, device, post, terminal } = fixture;
  const waiting = await page(request);
  assert.match(waiting.body, /Waiting for a verified request/);
  const refresh = /href="([^"]+)">Check for request/.exec(waiting.body)[1];
  assert.equal(await post(terminal), 200);
  assert.equal(await post(terminal), 200);
  const pending = await page(refresh);
  assert.ok(pending.body.includes(finalNumber));
  assert.doesNotMatch(pending.body, /Received by Sylvara|555-?0107/);
  const display = /href="(\/server\/demo_operator\/display\/[a-f0-9]{64})"/.exec(pending.body)[1];
  assert.equal(await aliasPost(fixture)(), 200);
  const observed = await page(request);
  assert.match(observed.body, /Received by Sylvara/);
  assert.match(observed.body, /lead-continue/);
  const audits = crm.audits;
  const clean = await page(display);
  assert.ok(clean.body.includes(finalNumber));
  assert.match(clean.body, /Received by Sylvara/);
  assert.match(clean.body, /Demo mailbox only/);
  assert.doesNotMatch(clean.body, /lead-continue|journeyToken|Verified ·|Acknowledged ·|check-inbox|check-office/);
  assert.equal(crm.audits, audits);
  crm.duringAudit = () => { throw Error('CRM unavailable'); };
  const outage = await page(request);
  assert.ok(crm.audits > audits);
  assert.ok(outage.body.includes(finalNumber));
  assert.match(outage.body, /Received by Sylvara/);
  assert.doesNotMatch(outage.body, /lead-continue|Free-Test Request|CRM unavailable/);
  crm.duringAudit = () => { device.state.authority.status = 'revoked'; };
  const withdrawn = await page(request);
  assert.equal(device.state.authority.status, 'revoked');
  assert.match(withdrawn.body, /verification on hold/);
  assert.doesNotMatch(withdrawn.body, /lead-continue|Received by Sylvara|5550109/);
  const manage = await page('/prepare');
  assert.equal((await page('/stop', { proof: proof(manage.body) })).statusCode, 303);
  assert.equal((await page(refresh)).statusCode, 409);
  assert.doesNotMatch((await page(display)).body, /Harbor Plumbing|Received by Sylvara|5550109/);
  assert.deepEqual(device.state.journal.map(row => row.EVENT_KIND), ['lead_claim', 'visit', 'telephone_visit', 'visit']);
  assert.equal(crm.issues, 0);
  assert.equal(f.state.submitted.length, 1);
  assert.equal(f.state.inboxReads, undefined);
});

test('linked operator reopens a corrected request and shows only a matching signed alias observation', async t => {
  const fixture = await callbackRequest(t, { aliasOnly: true, deferTerminal: true });
  const { f, device, post, terminal } = fixture;
  const transport = { initialize: device.initialize, ready: () => true };
  const host = aliasHost(fixture);
  const confirm = host.readConfirmation;
  let deadline;
  host.readConfirmation = (key, signal) => { deadline = signal; return confirm(key, signal); };
  const operator = createDevelopmentLinkedOperator(host, transport);
  const waiting = await linkedPage(operator, '/server/demo_operator/request');
  assert.equal(waiting.statusCode, 200);
  assert.match(waiting.body, /Waiting for a verified request/);
  const refresh = /href="([^"]+)">Check for request/.exec(waiting.body)[1];
  assert.equal(await post(terminal), 200);
  const commands = f.commands.length;
  const attempts = f.provider.state.attempts.length;
  const before = new Map(f.provider.rows);
  const pending = await linkedPage(operator, refresh);
  assert.equal(pending.statusCode, 200);
  assert.equal(deadline.aborted, true); // The existing operator owns the lookup lifetime.
  assert.match(pending.body, /Confirmed callback/);
  assert.ok(pending.body.includes(finalNumber));
  assert.doesNotMatch(pending.body, /555-?0107|Received by Sylvara|check-inbox|check-office/);
  assert.deepEqual(f.provider.rows, before);
  assert.equal(f.provider.state.attempts.length, attempts);
  const display = /href="(\/server\/demo_operator\/display\/[a-f0-9]{64})"/.exec(pending.body)[1];
  assert.equal(await aliasPost(fixture)(), 200);
  const restart = createDevelopmentLinkedOperator(aliasHost(fixture), transport);
  const observed = await linkedPage(restart, display);
  assert.equal(observed.statusCode, 200);
  assert.ok(observed.body.includes(finalNumber));
  assert.match(observed.body, /Received by Sylvara/);
  assert.match(observed.body, /Demo mailbox only/);
  assert.doesNotMatch(observed.body, /555-?0107|Verified ·|Acknowledged ·|check-inbox|check-office/);
  f.provider.state.unavailable = true;
  assert.match((await linkedPage(restart, '/request')).body, /verification on hold/);
  assert.match((await linkedPage(restart, '/prepare')).body, /Stop/);
  f.provider.state.unavailable = false;
  f.state.confirmation.result.callbackNumber = '+12025550107';
  assert.match((await linkedPage(restart, '/request')).body, /verification on hold/);
  assert.doesNotMatch((await linkedPage(restart, display)).body, /Fictional slow drain|Received by Sylvara|5550109/);
  assert.match((await linkedPage(restart, '/prepare')).body, /Stop/);
  device.stop();
  assert.equal((await linkedPage(restart, refresh)).statusCode, 409);
  assert.doesNotMatch((await linkedPage(restart, display)).body, /Fictional slow drain|Received by Sylvara|5550109/);
  assert.deepEqual([...f.provider.rows.values()].filter(row => !before.has(row.OPERATION_KEY)).map(row => row.KIND),
    ['alias_arrival']);
  assert.equal(f.commands.length, commands);
  assert.deepEqual(f.provider.state.attempts.slice(attempts), ['alias_arrival']);
  assert.equal(f.state.inboxReads, undefined);
  assert.equal(f.state.submitted.length, 1);
});

test('linked operator requires a reader-only alias role, Development transport and the original App User', async t => {
  const fixture = await callbackRequest(t, { aliasOnly: true });
  const { device, f } = fixture;
  const host = aliasHost(fixture);
  const transport = { initialize: device.initialize, ready: () => true };
  assert.equal(createDevelopmentLinkedOperator({ enabled: false }), undefined);
  for (const invalid of [receiptHost(fixture), aliasHost(fixture, true),
    { ...host, telnyx: { ...host.telnyx, effects: Object.freeze({ ...host.telnyx.effects }) } },
    { ...host, readResult() {} }, { ...host, submit() {} }, { ...host, reconcileOffice() {} }]) {
    assert.throws(() => createDevelopmentLinkedOperator(invalid, transport));
  }
  const reads = f.provider.state.reads;
  const scopes = [];
  const initialize = (_, options) => {
    scopes.push(options.scope);
    return { config: device.auditor.config, userManagement: () => ({ getCurrentUser: () => ({
      status: 'ACTIVE', user_id: '22', email_id: 'other@example.invalid', role_details: { role_name: 'App User' },
      is_confirmed: true }) }) };
  };
  const unavailable = createDevelopmentLinkedOperator(host, { initialize, ready: () => false });
  assert.equal((await linkedPage(unavailable, '/request')).statusCode, 503);
  assert.deepEqual(scopes, []);
  const other = createDevelopmentLinkedOperator(host, { initialize, ready: () => true });
  assert.equal((await linkedPage(other, '/request')).statusCode, 403);
  assert.deepEqual(scopes, ['user']);
  host.enabled = false;
  assert.equal((await linkedPage(other, '/prepare')).statusCode, 503);
  assert.deepEqual(scopes, ['user']);
  host.enabled = true;
  const operator = createDevelopmentLinkedOperator(host, transport);
  for (const path of ['/admit', '/final-intake', '/arrival', '/check-office']) {
    assert.equal((await linkedPage(operator, path, 'POST')).statusCode, 404);
  }
  assert.match((await linkedPage(operator, '/prepare')).body, /Stop/);
  assert.equal(f.provider.state.reads, reads);
  assert.equal(f.state.submitted.length, 1);
});

test('one signed alias event survives lost storage reply and restart without any inbox or office action', async t => {
  const fixture = await callbackRequest(t, { aliasOnly: true });
  const { f, device, link } = fixture;
  const post = aliasPost(fixture);
  const reader = () => createDevelopmentReceiptReader(aliasHost(fixture));
  const size = f.provider.rows.size;
  const before = f.provider.state.reads;
  await assert.rejects(reader()(device.scope, link, AbortSignal.timeout(5000), true));
  assert.equal(f.provider.state.reads, before);
  const page = await device.page('/request', reader());
  assert.equal(f.provider.rows.size, size);
  assert.match(page.body, /Check for update/);
  assert.doesNotMatch(page.body, /Received by Sylvara|check-inbox/);
  const path = /href="([^"]+)">Check for update/.exec(page.body)[1];
  f.provider.state.lose = true;
  assert.equal(await post(), 200);
  f.provider.state.lose = false;
  assert.equal(await post({}, { req: { url: '/arrival' } }), 200);
  f.state.at += 1;
  assert.equal(await post({ receivedTime: f.state.at }), 409);
  f.state.at += 61000;
  assert.equal(await post(), 409);
  const seen = await device.page(path, reader());
  assert.match(seen.body, /Received by Sylvara/);
  assert.match(seen.body, /Demo mailbox only/);
  assert.doesNotMatch(seen.body, /check-inbox|check-office|Verified ·|Acknowledged ·|Hang-up to inbox/);
  assert.equal(f.provider.rows.size, size + 1);
  assert.equal(f.state.submitted.length, 1);
  assert.equal(f.state.inboxReads, undefined);
  const record = [...f.provider.rows.values()].find(r => r.KIND === 'alias_arrival');
  record.CONTENT = String(f.state.at);
  assert.doesNotMatch((await device.page('/request', reader())).body, /Received by Sylvara/);
});

test('an alias arrival after a lost send response cannot promote the submission, acknowledgment or follow-up', async t => {
  const fixture = await callbackRequest(t, { aliasOnly: true, lost: true });
  const { f, device } = fixture;
  assert.equal(await aliasPost(fixture)(), 200);
  const page = await device.page('/request', createDevelopmentReceiptReader(aliasHost(fixture)));
  assert.match(page.body, /Received by Sylvara/);
  assert.match(page.body, /Mail submission<\/dt><dd>Uncertain/);
  assert.match(page.body, /Do not resend/);
  assert.doesNotMatch(page.body, /check-inbox|check-office|Verified ·|Acknowledged ·|Accepted ·/);
  assert.equal(f.state.submitted.length, 1);
});

test('a corrected callback holds alias arrival and display without erasing an earlier observation', async t => {
  for (const existing of [false, true]) {
    const fixture = await callbackRequest(t, { aliasOnly: true });
    const { f, device, link } = fixture;
    const post = aliasPost(fixture);
    if (existing) assert.equal(await post(), 200);
    const key = f.state.submitted[0].subject.split(' ').at(-1);
    const arrival = createEffectRows(keySecret).digest('operation', 'alias_arrival', key);
    let reads = 0;
    // The display reads the arrival first. A new arrival then checks it
    // independently just before the conditional insert.
    f.provider.state.onRead = operation => {
      if (operation === arrival && ++reads === (existing ? 1 : 2)) {
        f.state.confirmation.result.callbackNumber = '+12025550107';
      }
    };
    if (existing) {
      const reader = createDevelopmentReceiptReader(aliasHost(fixture));
      await assert.rejects(reader(device.scope, link, AbortSignal.timeout(5000), false));
    } else assert.equal(await post(), 409);
    assert.equal(f.state.confirmation.result.callbackNumber, '+12025550107');
    assert.equal([...f.provider.rows.values()].filter(row => row.KIND === 'alias_arrival').length, Number(existing));
    assert.equal(f.state.submitted.length, 1);
  }
});

test('the alias receiver checks the original window and grant at first body pull after login', async t => {
  for (const fault of ['boundary', 'late', 'expired', 'withdrawn']) {
    const fixture = await callbackRequest(t, { aliasOnly: true });
    const { f } = fixture;
    const { host, source, connection } = managedReceipt(fixture, true);
    const post = aliasPost(fixture);
    const before = f.provider.state.attempts.length;
    if (fault === 'expired') source.approval.expiresAt = f.state.at + 1;
    if (fault === 'boundary' || fault === 'late') f.state.at += 59_999;
    let pulls = 0;
    const arrivalHost = (target, transport) => createDevelopmentAliasHost(target, {
      ...transport, async insert(writer, row, beforeWrite) {
        // Model the SDK consuming the body only after its asynchronous login.
        await Promise.resolve();
        pulls++;
        if (fault === 'withdrawn') connection.enabled = false;
        else f.state.at += fault === 'late' ? 2 : 1;
        if (beforeWrite() !== true) throw new Error('Body withheld');
        return transport.insert(writer, row);
      },
    });
    const allowed = fault === 'boundary';
    assert.equal(await post({}, { settings: host, arrivalHost }), allowed ? 200 : 409, fault);
    assert.equal(pulls, 1, fault);
    assert.deepEqual(f.provider.state.attempts.slice(before), allowed ? ['alias_arrival'] : [], fault);
    assert.equal(f.state.submitted.length, 1);
  }
});

test('a stop or expiry during the last independent pair read prevents a new observation', async t => {
  for (const stop of [false, true]) {
    const fixture = await callbackRequest(t, { aliasOnly: true });
    const { f, device } = fixture;
    const size = f.provider.rows.size;
    const key = f.state.submitted[0].subject.split(' ').at(-1);
    const arrival = createEffectRows(keySecret).digest('operation', 'alias_arrival', key);
    let lookups = 0;
    let withdrawn = false;
    f.provider.state.onRead = operation => {
      // The first lookup rebuilds the display. The second checks for a
      // prior arrival immediately before verifying the pair for insertion.
      if (operation !== arrival || ++lookups !== 2) return;
      f.provider.state.onNotificationRead = () => {
        withdrawn = true;
        if (stop) device.stop();
        else f.state.at += 60001;
      };
    };
    assert.equal(await aliasPost(fixture)(), 409);
    assert.equal(withdrawn, true);
    assert.equal(f.provider.rows.size, size);
    assert.equal(f.state.submitted.length, 1);
  }
});

test('a worker restart cannot change the original mail policy in either direction', async t => {
  for (const aliasOnly of [true, false]) {
    const fixture = await callbackRequest(t, { aliasOnly });
    const { f, device, link } = fixture;
    const size = f.provider.rows.size;
    const host = aliasOnly ? receiptHost(fixture) : aliasHost(fixture);
    let scans = 0;
    if (aliasOnly) host.mail.audit.fetch = () => { scans++; throw new Error('unexpected'); };
    else assert.equal(await aliasPost(fixture)(), 409);
    await assert.rejects(createDevelopmentReceiptReader(host)(device.scope, link, AbortSignal.timeout(5000), aliasOnly));
    assert.equal(f.provider.rows.size, size);
    assert.equal(scans, 0);
  }
});

test('a setup POST, different request, unsigned data, revoked visit or wrong project cannot mark arrival', async t => {
  const fixture = await callbackRequest(t, { aliasOnly: true });
  const { f, device } = fixture;
  const post = aliasPost(fixture);
  const size = f.provider.rows.size;
  const before = f.provider.state.reads;
  assert.equal(createAliasWebhook(), undefined);
  const settings = aliasHost(fixture);
  settings.mail.audit = {};
  assert.throws(() => createDevelopmentReceiptReader(settings));
  for (const options of [
    { extra: ['X-Hook-Secret', 'untrusted'] }, { extra: ['x-hook-signature', 'duplicate'] },
    { extra: ['Cookie', 'unexpected'] }, { req: { method: 'GET' } }, { req: { body: {} } },
    { req: { url: '/arrival?other=true' } }, { req: { rawTrailers: ['x-extra', 'trailer'] } },
    { signingKey: randomBytes(32) },
    { host: { initialize: () => ({ config: { projectId: '102', environment: 'Development' } }) } },
  ]) assert.equal(await post({}, options), 409);
  for (const patch of [{ fromAddress: qaMailbox }, { content: 'full mail' }, { receivedTime: f.state.at + 1 }]) {
    assert.equal(await post(patch), 409);
  }
  assert.equal(f.provider.state.reads, before);
  assert.equal(await post({ subject: 'Demo internal QA request demo_' + 'b'.repeat(64) }), 409);
  assert.equal(await post({ receivedTime: f.state.at - 1 }), 409);
  device.stop();
  assert.equal(await post(), 409);
  assert.equal(f.provider.rows.size, size);
  assert.equal(f.state.submitted.length, 1);
});

test('Advanced I/O callbacks preserve signed bytes across fresh workers through one request and inbox readback', async t => {
  // Historical submission had a longer budget than a new display lookup.
  const fixture = await callbackRequest(t, { acceptanceDelay: 4600 });
  const { f, device } = fixture;
  f.state.arrived = f.state.at;
  const before = new Set(f.provider.rows.keys());
  const commands = f.commands.length;
  const host = receiptHost(fixture);
  const fetch = host.mail.audit.fetch;
  let scans = 0;
  host.mail.audit.fetch = (...args) => { scans++; return fetch(...args); };
  const reader = createDevelopmentReceiptReader(host);
  const pending = await device.page('/request', reader);
  const display = /href="(\/server\/demo_operator\/display\/[a-f0-9]{64})"/.exec(pending.body)[1];
  const returnTo = /data-return-to="([^"]+)"/.exec(pending.body)[1];
  assert.ok(!returnTo.includes(receiptProof(pending.body)));
  for (const view of [pending, await device.page(display, reader), await device.page(returnTo, reader),
    await device.page('/operations', reader)]) {
    assert.match(view.body, /Inbox receipt<\/dt><dd>Unverified/);
  }
  assert.match(pending.body, /Fictional slow drain/);
  assert.equal(scans, 0);
  assert.deepEqual(new Set(f.provider.rows.keys()), before);
  const page = await checkReceipt(device.page, pending.body, reader);
  assert.match(page.body, /Fictional slow drain/);
  assert.match(page.body, /Verified ·/);
  assert.doesNotMatch(page.body, /5550107|private fixture|Acknowledged ·/);
  const repeated = await device.page('/operations', createDevelopmentReceiptReader(receiptHost(fixture)));
  assert.match(repeated.body, /Verified ·/);
  assert.doesNotMatch(repeated.body, /Check office acknowledgment|Acknowledged ·/);
  assert.match((await device.page(display, reader)).body, /Verified ·/);
  assert.match((await device.page(returnTo, reader)).body, /Verified ·/);
  assert.equal(scans, 3); // Folder, original message, folder again.
  assert.deepEqual([...f.provider.rows.values()].filter(r => !before.has(r.OPERATION_KEY)).map(r => r.KIND),
    ['inbox_check', 'inbox', 'call_progress']);
  assert.equal(f.commands.length, commands);
  assert.equal(f.state.submitted.length, 1);
});

test('reloading a missing receipt cannot spend another check or reopen the final slot', async t => {
  const fixture = await callbackRequest(t);
  const { f, device } = fixture;
  let scans = 0;
  const reader = () => {
    const host = receiptHost(fixture);
    const fetch = host.mail.audit.fetch;
    host.mail.audit.fetch = (...args) => { scans++; return fetch(...args); };
    return createDevelopmentReceiptReader(host);
  };
  const claimed = f.state.at;
  const pending = await device.page('/request', reader());
  const path = /data-return-to="([^"]+)"/.exec(pending.body)[1];
  const missing = await checkReceipt(device.page, pending.body, reader());
  const after = scans;
  assert.ok(after > 0);
  const checks = () => [...f.provider.rows.values()].filter(r => r.KIND === 'inbox_check').length;
  assert.equal(checks(), 1);
  f.state.at = claimed + 56000;
  for (const url of [path, '/request', path]) {
    const reload = await device.page(url, reader());
    assert.equal(receiptProof(reload.body), receiptProof(missing.body));
  }
  assert.equal(scans, after);
  assert.equal(checks(), 1);
  const final = await checkReceipt(device.page, missing.body, reader());
  assert.match(final.body, /Inbox check window closed/);
  assert.equal(checks(), 2);
  const last = scans;
  assert.ok(last > after);
  f.state.at = claimed + 57000;
  const reload = await device.page(path, reader());
  assert.match(reload.body, /Fictional slow drain/);
  assert.match(reload.body, /Inbox check window closed/);
  assert.doesNotMatch(reload.body, /check-inbox|Check inbox receipt|Verified ·/);
  assert.equal(checks(), 2);
  assert.equal(scans, last);
  assert.equal(f.state.submitted.length, 1);
});

test('a fresh receipt reader recovers the exact personalized visit and rejects another approved selection', async t => {
  const selection = { companyName: 'Harbor West Plumbing', hours: 'Sat 8 AM-2 PM CT',
    services: ['Drains'], serviceArea: ['00010'] };
  const fixture = await callbackRequest(t, { selection });
  const { f, device, link } = fixture;
  const defaults = preparePlan(f.config.plans[0], keySecret);
  assert.notEqual(link.visitKey, defaults.route.visitKey);
  const variables = f.commands.find(c => c.action === 'ai_assistant_start').body.assistant.dynamic_variables;
  assert.equal(variables.company_name, selection.companyName);
  assert.equal(variables.business_hours, selection.hours);
  assert.equal(variables.services, 'Drains');
  assert.equal(variables.service_area, '00010');
  assert.ok(f.state.submitted[0].content.startsWith(selection.companyName + '\n'));
  f.state.arrived = f.state.at;
  const reader = createDevelopmentReceiptReader(receiptHost(fixture));
  const before = f.provider.state.reads;
  const changed = { ...device.scope, visit: { ...device.scope.visit, services: defaults.services } };
  await assert.rejects(reader(changed, link, new AbortController().signal));
  assert.equal(f.provider.state.reads, before);
  const pending = await device.page('/request', reader);
  const page = await checkReceipt(device.page, pending.body, reader);
  assert.match(page.body, /Harbor West Plumbing/);
  assert.match(page.body, /Verified ·/);
  assert.ok(page.body.includes('data-lifetime="' + (device.state.authority.expiresAt - f.state.at) + '"'));
  assert.doesNotMatch(page.body, /Harbor Plumbing/);
  const stored = structuredClone(f.provider.rows);
  const reload = createDevelopmentReceiptReader(receiptHost(fixture));
  const result = await reload(device.scope, link, new AbortController().signal);
  assert.equal(result.linkedUntil, device.state.authority.expiresAt);
  assert.equal(result.delivery.receivedAt, f.state.arrived);
  assert.deepEqual(f.provider.rows, stored);
  assert.equal(f.state.submitted.length, 1);
});

test('private receipt composition rejects mixed targets or broad capabilities before any lookup', async t => {
  const fixture = await callbackFixture(t);
  const { f, device } = fixture;
  const before = f.provider.state.reads;
  assert.equal(createDevelopmentReceiptReader(), undefined);
  assert.equal(createDevelopmentReceiptReader({ enabled: false }), undefined);
  for (const edit of [
    h => { h.env = { X_ZOHO_CATALYST_ENVIRONMENT: 'Production' }; },
    h => { h.binding.job.projectId = '102'; },
    h => { h.binding.origin = 'https://other.development.catalystserverless.com'; },
    h => { h.mail.enabled = false; }, h => { h.mail.projectId = '102'; },
    h => { h.mail = mailboxSettings(f, false); }, h => { h.mail.qaMailbox = mailFrom; },
    h => { h.plans = [...h.plans, ...h.plans]; }, h => { h.eventSecret = keySecret; },
    h => { h.timeoutMs = 5001; },
    h => { h.database = f.database; }, h => { h.submit = () => {}; },
    h => { h.telnyx.request = f.telnyx.request; }, h => { h.telnyx.toolSecret = toolSecret; },
    h => { h.telnyx.tablet.writer = device.writer; }, h => { h.telnyx.tablet.readOffice = () => []; },
  ]) {
    const settings = receiptHost(fixture);
    edit(settings);
    assert.throws(() => createDevelopmentReceiptReader(settings));
  }
  assert.equal(f.provider.state.reads, before);
  assert.equal(f.state.submitted.length, 0);
});

test('private receipt reads check cancellation and current Mail authority before using a slot', async t => {
  const fixture = await callbackRequest(t);
  const { f, device, link } = fixture;
  const before = structuredClone(f.provider.rows);
  const controller = new AbortController();
  const read = reader => reader(device.scope, link, controller.signal, true);
  for (const change of [
    m => { m.audit.dedicated = false; }, m => { m.audit.forwardingDisabled = false; },
    m => { m.audit.expiresAt = f.state.at; }, m => { m.audit = { ...m.audit }; },
    m => { m.qaMailbox = m.mailFrom; }, m => { m.inboxFolderId = '501'; },
  ]) {
    const host = receiptHost(fixture);
    const reader = createDevelopmentReceiptReader(host);
    change(host.mail);
    await assert.rejects(read(reader));
  }
  const host = receiptHost(fixture);
  host.telnyx.readRoute = async (ref, signal) => {
    controller.abort();
    signal.throwIfAborted();
  };
  await assert.rejects(read(createDevelopmentReceiptReader(host)));
  assert.ok(controller.signal.aborted);
  assert.deepEqual(f.provider.rows, before);
});

test('withdrawal or earlier telephone expiry during the first inbox GET stops further reads and proof', async t => {
  for (const stop of ['host', 'mail', 'expiry']) {
    const fixture = await callbackRequest(t);
    const { f, device, link } = fixture;
    const before = new Set(f.provider.rows.keys());
    const host = receiptHost(fixture);
    f.state.arrived = f.state.at;
    const fetch = host.mail.audit.fetch;
    let reads = 0;
    host.mail.audit.fetch = (...args) => {
      reads++;
      if (stop === 'host') host.enabled = false;
      if (stop === 'mail') host.mail.enabled = false;
      if (stop === 'expiry') f.state.at = device.state.authority.expiresAt;
      return fetch(...args);
    };
    await assert.rejects(createDevelopmentReceiptReader(host)(device.scope, link, new AbortController().signal, true));
    assert.ok(f.state.at < device.scope.visit.expiresAt);
    assert.equal(reads, 1);
    assert.deepEqual([...f.provider.rows.values()].filter(r => !before.has(r.OPERATION_KEY)).map(r => r.KIND),
      ['inbox_check']);
  }
});

test('the private reader discards each view and cannot reuse successful evidence after withdrawal', async t => {
  const fixture = await callbackRequest(t);
  const { f, device, link } = fixture;
  const host = receiptHost(fixture);
  const reader = createDevelopmentReceiptReader(host);
  const read = (signal = new AbortController().signal) => reader(device.scope, link, signal);
  assert.equal((await read()).request.callbackNumber, finalNumber);
  const before = structuredClone(f.provider.rows);
  await assert.rejects(read(AbortSignal.abort()));
  f.state.confirmation.result.callbackNumber = '+12025550107';
  await assert.rejects(read());
  f.state.confirmation.result.callbackNumber = finalNumber;
  f.state.conversationPatch = { consentStatus: 'revoked' };
  await assert.rejects(read());
  delete f.state.conversationPatch;
  device.state.authority.status = 'revoked';
  const res = await device.page('/request', reader);
  assert.match(res.body, /verification on hold/i);
  assert.doesNotMatch(res.body, /Alex Sample|5550109|Fictional slow drain/);
  device.state.authority.status = 'verified_active';
  host.enabled = false;
  await assert.rejects(read());
  assert.deepEqual(f.provider.rows, before);
  assert.equal(f.state.submitted.length, 1);
});

test('Catalyst ingress requires an untouched byte stream even if re-encoding would reproduce the signature', async t => {
  const { f, post, init } = await callbackFixture(t);
  const before = structuredClone(f.provider.rows);
  const consumed = new IncomingMessage(new PassThrough());
  consumed.push(Buffer.concat([Buffer.from(' '), init.body]));
  consumed.push(null);
  consumed.read(1);
  for (const stream of [Readable.from([init.body.toString()]), consumed]) {
    assert.equal(await post(init, { stream }), 409);
  }
  assert.deepEqual(f.provider.rows, before);
  assert.equal(f.commands.length, 0);
});

test('Catalyst callback framing must finish without trailers on either signed path', async t => {
  const { f, post, init } = await callbackFixture(t);
  const before = structuredClone(f.provider.rows);
  const headers = { 'transfer-encoding': 'chunked' };
  for (const edits of [
    { headers, extra: { complete: false } },
    { headers: { ...headers, trailer: 'telnyx-timestamp' } },
    { headers, extra: { rawTrailers: ['Telnyx-Timestamp', 'other'] } },
  ]) assert.equal(await post(init, edits), 409);
  assert.deepEqual(f.provider.rows, before);
  assert.equal(f.commands.length, 0);
  assert.equal(await post(init, { headers }), 200);
  assert.deepEqual(f.commands.map(command => command.action), ['answer']);

  const completed = await callbackRequest(t);
  const tool = completed.f.tool();
  const saved = structuredClone(completed.f.provider.rows);
  const stream = new IncomingMessage(new PassThrough());
  stream.once('end', () => { stream.rawTrailers = ['Authorization', 'other']; });
  stream.push(tool.body);
  stream.push(null);
  assert.equal(await completed.post(tool, { path: '/final-intake', headers, stream }), 409);
  assert.deepEqual(completed.f.provider.rows, saved);
  assert.equal(completed.f.state.submitted.length, 1);
});

test('Catalyst callback holds wrong routes, roles, projects, environments and ambiguous or altered input before effects', async t => {
  const { f, post, init, env, config } = await callbackFixture(t);
  // Binding the tablet has already persisted the private preparation time.
  const before = structuredClone(f.provider.rows);
  for (const edits of [
    { method: 'GET' }, { path: '/server/demo_operator/admit' }, { path: '/admit?extra' }, { path: '/final-intake' },
    { path: '/admit/' }, { path: '/server/demo_voice/../admit' },
    { headers: { host: 'other.development.catalystserverless.com' } },
    { headers: { 'x-zc-environment': 'Production' } }, { headers: { 'x-zc-projectid': '102' } },
    { duplicates: { 'telnyx-timestamp': ['first', 'other'] } }, { headers: { 'content-type': 'text/plain' } },
    { headers: { authorization: 'other' } }, { headers: { cookie: 'session=other' } },
    { headers: { 'content-encoding': 'gzip' } }, { headers: { 'content-length': '3' } },
    { headers: { 'transfer-encoding': 'gzip' } },
    { headers: { 'content-length': String(init.body.length), 'transfer-encoding': 'chunked' } },
    { chunks: [Buffer.alloc(256 * 1024 + 1)] }, { chunks: [init.body, Buffer.from(' ')] },
    { extra: { rawBody: init.body.toString() } }, { extra: { body: JSON.parse(init.body) } },
  ]) assert.equal(await post(init, edits), 409);
  env.X_ZOHO_CATALYST_ENVIRONMENT = 'Production';
  assert.equal(await post(init), 409);
  env.X_ZOHO_CATALYST_ENVIRONMENT = 'Development';
  config.projectId = '102';
  assert.equal(await post(init), 409);
  assert.equal(f.commands.length, 0);
  assert.deepEqual(f.provider.rows, before);
});

// A random digest may contain the same six digits as the synthetic phone.
// Keep checking every non-digest value, including partial numbers and JSON.
function storedDemoEvidence(rows) {
  return JSON.stringify(rows, (key, value) =>
    typeof value === 'string' && /^(?:OPERATION_KEY|SEAL|BINDING|CONTENT)$/.test(key)
      && /^[0-9a-f]{64}$/.test(value) && /[a-f]/.test(value) ? '[digest]' : value);
}

test('the demo privacy assertion distinguishes digests from leaked phone fragments', () => {
  const digest = 'a'.repeat(57) + '5550105';
  assert.doesNotMatch(storedDemoEvidence([{ BINDING: digest, SEAL: digest, CONTENT: digest }]), /555010/);
  for (const CONTENT of ['555010', '+12025550101', '{"phone":"555010"}', digest + '5']) {
    assert.match(storedDemoEvidence([{ CONTENT }]), /555010/);
  }
  assert.match(storedDemoEvidence([{ unexpected: digest }]), /555010/);
});

test('a cold worker verifies the acknowledged answer before playback and completes the original visit', async t => {
  const { f, device, link, init } = await beginHandoff(t);
  f.provider.state.lose = true; // insert replies lost, independent reads still available
  assert.equal(await f.app.telnyx.receive(init), 'observed');
  f.stop(f.app);
  const peer = f.cold();
  assert.equal(peer.rows('DemoVisits').length, 0);
  const event = f.packet('answered', 100);
  assert.equal(await peer.receive(event), 'observed');
  assert.equal(await peer.receive(init), 'replay');
  assert.equal(await peer.receive(event), 'replay');
  assert.equal(peer.rows('DemoVisits')[0].prepared, f.rows('DemoVisits')[0].prepared);
  assert.equal(peer.rows('DemoVisits')[0].visitKey, device.visitKey);
  assert.deepEqual(f.commands.map(c => c.action), ['answer', 'playback_start']);
  const rows = storedDemoEvidence([...f.provider.rows.values()]);
  assert.doesNotMatch(rows, /Harbor|approved-a|555010|synthetic-leg|session-a|leg-a|notice-1|Drains/);
  assert.equal(await peer.receive(f.packet('playback.started', 200, noticeStart)), 'observed');
  assert.equal(await peer.receive(f.packet('playback.ended', 5300, f.playback)), 'observed');
  assert.equal(await peer.receive(f.packet('dtmf.received', 5500, { digit: '1' })), 'observed');
  assert.equal(await peer.receive(f.packet('gather.ended', 6700, f.gathered())), 'started');
  assert.equal(await peer.receive(f.packet('conversation.created', 6800, { conversation_id: f.record.conversation })), 'waiting');
  await peer.tool(f.tool());
  await peer.receive(f.ended());
  assert.equal(await peer.receive(f.hangup()), 'created');
  f.state.arrived = f.state.at;
  const result = await peer.tablet.readResult(device.scope, link, undefined, true);
  assert.equal(result.request.callbackNumber, finalNumber);
  assert.equal(result.delivery.receivedAt, f.state.at);
  assert.equal(f.state.submitted.length, 1);
  assert.equal(peer.rows('DemoRequests').length, 1);
  assert.equal(await f.cold().receive(event), 'hold');
  assert.equal(f.commands.filter(c => c.action === 'playback_start').length, 1);
});

test('an invalid notice start stays blocked after restart even with a later matching start and end', async t => {
  for (const fields of [{}, { overlay: false }, { media_name: noticeMediaName },
    { ...noticeStart, media_url: 'https://example.invalid/other.wav' },
    { ...noticeStart, media_name: 'other.wav' }, { ...noticeStart, overlay: true }]) {
    const { f, init } = await beginHandoff(t);
    assert.equal(await f.cold().receive(init), 'observed');
    assert.equal(await f.cold().receive(f.packet('answered', 100)), 'observed');
    const invalid = f.packet('playback.started', 200, fields);
    assert.equal(await f.cold().receive(invalid), 'hold');
    assert.equal(await f.cold().receive(invalid), 'hold');
    assert.equal(await f.cold().receive(f.packet('playback.started', 210, noticeStart)), 'hold');
    assert.equal(await f.cold().receive(f.packet('playback.ended', 5300, f.playback)), 'hold');
    assert.deepEqual(f.commands.map(c => c.action), ['answer', 'playback_start', 'hangup']);
    assert.equal(f.state.submitted.length, 0);
  }
});

test('a completion without a start cannot open the keypad or defeat the cold monitor deadline', async t => {
  const { f, init } = await beginHandoff(t);
  assert.equal(await f.cold().receive(init), 'observed');
  assert.equal(await f.cold().receive(f.packet('answered', 100)), 'observed');
  assert.equal(await f.cold().receive(f.packet('playback.ended', 5300, f.playback)), 'hold');
  assert.equal(await f.cold().inspect(), 'hold');
  assert.equal(await f.cold().inspect(), 'hold');
  assert.deepEqual(f.commands.map(c => c.action), ['answer', 'playback_start', 'hangup']);
});

test('two new workers receiving one signed answer never repeat answer or interrupt the playback winner', async t => {
  const { f, init } = await beginHandoff(t);
  assert.equal(await f.app.telnyx.receive(init), 'observed');
  const packet = f.packet('answered', 100);
  const workers = [f.cold(), f.cold()];
  const replies = await Promise.all(workers.map(worker => worker.receive(packet)));
  assert.deepEqual(replies.sort(), ['hold', 'observed']);
  const winner = workers.find(worker => worker.rows('DemoVoiceSteps').some(row => row.stage === 'command.playback_start'));
  const other = workers.find(worker => worker !== winner);
  const playing = f.packet('playback.started', 200, noticeStart);
  assert.equal(await winner.receive(playing), 'observed');
  f.state.at = NOW + 3300;
  assert.equal(await f.app.telnyx.inspect(), 'watching');
  assert.equal(await other.inspect(), 'watching');
  assert.equal(await f.cold().inspect(), 'watching');
  assert.equal(await winner.inspect(), 'watching');
  assert.equal(await f.app.telnyx.receive(playing), 'replay');
  assert.equal(await other.receive(playing), 'replay');
  assert.deepEqual(f.commands.map(c => c.action), ['answer', 'playback_start']);
});

test('a fresh monitor cannot clear a shared call on an empty listing without its terminal event', async t => {
  const { f, watch, init } = await beginHandoff(t);
  assert.equal(await f.cold().receive(init), 'observed');
  watch.state.data = [];
  const peer = f.cold();
  assert.equal(peer.rows('DemoVoiceCalls').length, 0);
  assert.equal(await peer.inspect(), 'hold');
  assert.deepEqual(f.commands.map(c => c.action), ['answer']);
});

async function separateWorkers(t, readOffice) {
  const fixture = await beginHandoff(t, readOffice);
  const { f, init } = fixture;
  const next = async (packet, status) => {
    const worker = f.cold();
    assert.equal(worker.rows('DemoVoiceSteps').length, 0);
    assert.equal(await worker.receive(packet), status);
  };
  f.stop(f.app);
  await next(init, 'observed');
  await next(f.packet('answered', 100), 'observed');
  await next(f.packet('playback.started', 200, noticeStart), 'observed');
  await next(f.packet('playback.ended', 5300, f.playback), 'observed');
  await next(f.packet('dtmf.received', 5500, { digit: '1' }), 'observed');
  await next(f.packet('gather.ended', 6700, f.gathered()), 'started');
  await next(f.packet('conversation.created', 6800, { conversation_id: f.record.conversation }), 'waiting');
  return { ...fixture, next };
}

async function delayedCall(t, closure, lateTool = false) {
  const { f, device, link } = await separateWorkers(t);
  const tool = f.tool();
  if (!lateTool) assert.equal(await f.cold().tool(tool), 'waiting');
  const ended = f.ended();
  const hangup = f.hangup();
  const { authority } = device.state;
  const callKey = 'call_' + JSON.parse(tool.body).visit_ref;
  f.state.at++;
  const expired = closure === 'expired';
  const decision = { ...authority, callKey, closedAt: expired ? authority.expiresAt : f.state.at,
    status: 'verified_settlement' };
  if (expired) f.state.at = authority.expiresAt + 1;
  else device.stop();
  if (closure === 'replacement') {
    device.changeVisit({ ...device.scope.visit, companyName: 'Meadow Plumbing', expiresAt: f.state.at + 900000 });
  }
  device.state.readApproval = ref => ref.callKey ? [decision] : [authority];
  return { f, device, link, decision, tool, ended, hangup };
}

test('cold workers settle only the original admitted call after Stop, replacement or expiry', async t => {
  for (const closure of ['stopped', 'replacement', 'expired']) {
    for (const reverse of [false, true]) {
      const { f, device, link, ended, hangup } = await delayedCall(t, closure);
      const events = reverse ? [hangup, ended] : [ended, hangup];
      const commands = f.commands.length;
      assert.equal(await f.cold().receive(events[0]), 'waiting', closure);
      const peer = f.cold();
      assert.equal(await peer.receive(events[1]), 'private_settlement', closure);
      assert.equal(await f.cold().receive(events[1]), 'private_settlement');
      assert.equal(peer.rows('DemoVisits')[0].visitKey, device.visitKey);
      assert.ok(peer.rows('DemoVisits')[0].closed);
      assert.equal(peer.rows('DemoRequests').length, 1);
      assert.equal(peer.rows('DemoNotifications').length, 0);
      await assert.rejects(peer.tablet.readResult(device.scope, link));
      const page = await device.page('/request', f.cold().tablet.readResult);
      assert.doesNotMatch(page.body, /Fictional slow drain|Alex Sample|5550109/);
      if (closure === 'replacement') assert.match(page.body, /Meadow Plumbing/);
      assert.equal([...f.provider.rows.values()].filter(r => r.KIND === 'request').length, 1);
      assert.equal([...f.provider.rows.values()].some(r => r.KIND === 'notification'), false);
      assert.equal(f.commands.length, commands);
      assert.equal(f.state.submitted.length, 0);
    }
  }
});

test('late authenticated intake after both terminal events never opens a send on restart', async t => {
  const { f, tool, ended, hangup } = await delayedCall(t, 'replacement', true);
  const peer = f.cold();
  assert.equal(await peer.receive(ended), 'waiting');
  assert.equal(await peer.receive(hangup), 'waiting');
  assert.equal(await peer.tool(tool), 'private_settlement');
  assert.equal(await f.cold().tool(tool), 'private_settlement');
  assert.equal([...f.provider.rows.values()].filter(r => r.KIND === 'request').length, 1);
  assert.equal(f.state.submitted.length, 0);
});

test('private recovery rejects missing evidence, revoked permission and activity past closure', async t => {
  for (const fault of ['approval', 'active', 'wrong-call', 'wrong-cutoff', 'removed', 'duplicate',
    'wrong-link', 'revoked', 'withdrawn', 'late', 'version', 'missing-admission']) {
    const { f, device, decision, ended, hangup } = await delayedCall(t, 'stopped');
    const { journal } = device.state;
    if (fault === 'approval') device.state.readApproval = () => [];
    if (fault === 'active') delete device.state.readApproval;
    if (fault === 'wrong-call') decision.callKey = 'call_' + '9'.repeat(64);
    if (fault === 'wrong-cutoff') decision.closedAt--;
    if (fault === 'removed') journal.shift();
    if (fault === 'duplicate') journal.push(journal[0]);
    if (fault === 'wrong-link') journal[1].CONTENT = JSON.stringify({ ...JSON.parse(journal[1].CONTENT), seal: '0'.repeat(64) });
    if (fault === 'revoked') decision.status = 'revoked';
    if (fault === 'withdrawn') f.consent.status = 'withdrawn';
    if (fault === 'version') f.state.conversationPatch = { assistantVersionId: 'other' };
    if (fault === 'missing-admission') f.provider.state.hideKind = 'admission';
    const commands = f.commands.length;
    await f.cold().receive(ended);
    const final = fault === 'late' ? f.packet('hangup', 9200, { hangup_cause: 'normal_clearing' }) : hangup;
    assert.equal(await f.cold().receive(final), 'hold', fault);
    assert.equal([...f.provider.rows.values()].some(r => r.KIND === 'request'), false, fault);
    assert.equal(f.commands.length, commands, fault);
    assert.equal(f.state.submitted.length, 0, fault);
  }
});

test('a changed visit or permission during final confirmation cannot persist a fresh request', async t => {
  for (const fault of ['stopped', 'revoked', 'expired', 'restoring']) {
    const { f, device } = await separateWorkers(t);
    await f.cold().tool(f.tool());
    await f.cold().receive(f.ended());
    const packet = f.hangup();
    const peer = f.cold({
      readConfirmation(callKey) {
        const { admissionKey } = peer.rows('DemoCalls').find(c => c.callKey === callKey);
        if (fault === 'stopped') device.stop();
        if (fault === 'revoked') device.state.authority.status = 'revoked';
        if (fault === 'expired') f.state.at = device.state.authority.expiresAt;
        if (fault === 'restoring') device.state.readApproval = () => [];
        return [{ admissionKey, callbackNumber: f.state.confirmed, confirmedAt: NOW + 8300, status: 'final_confirmed' }];
      },
    });
    assert.equal(await peer.receive(packet), 'hold', fault);
    assert.equal(peer.rows('DemoRequests').length, 0, fault);
    assert.equal([...f.provider.rows.values()].some(r => r.KIND === 'request'), false, fault);
    assert.equal(f.state.submitted.length, 0, fault);
    if (fault === 'restoring') {
      delete device.state.readApproval;
      assert.equal(await f.cold().receive(packet), 'created');
      assert.equal(f.state.submitted.length, 1);
    }
  }
});

test('a cold worker requires the original private link and preparation for the exact incoming caller', async t => {
  for (const fault of ['caller', 'line', 'unlinked', 'revoked', 'stopped', 'missing', 'damaged', 'stale']) {
    const { f, device } = await beginHandoff(t);
    const input = { ...f.initial };
    if (fault === 'caller') input.from = '+12025550188';
    if (fault === 'line') input.to = '+12025550189';
    if (fault === 'revoked') device.state.authority.status = 'revoked';
    if (fault === 'unlinked') device.state.journal.pop();
    if (fault === 'stopped') device.stop();
    if (fault === 'missing') f.provider.state.hideKind = 'call_progress';
    if (fault === 'damaged') [...f.provider.rows.values()].find(r => r.KIND === 'call_progress').CONTENT += 'x';
    const peer = f.cold();
    assert.equal(await peer.receive(f.packet('initiated', fault === 'stale' ? -1 : 10, input)), 'hold', fault);
    assert.equal(peer.rows('DemoVisits').length, 0, fault);
    assert.equal(f.commands.length, 0, fault);
  }
});

test('two new workers race through notice and consent without conflicting commands or a spurious stop', async t => {
  const { f, init } = await beginHandoff(t);
  async function race(packet, expected) {
    const replies = await Promise.all([f.cold().receive(packet), f.cold().receive(packet)]);
    assert.deepEqual(replies.sort(), ['hold', expected]);
  }
  await race(init, 'observed');
  assert.equal(await f.cold().receive(f.packet('answered', 100)), 'observed');
  assert.equal(await f.cold().receive(f.packet('playback.started', 200, noticeStart)), 'observed');
  await race(f.packet('playback.ended', 5300, f.playback), 'observed');
  await race(f.packet('gather.ended', 6700, f.gathered()), 'started');
  assert.deepEqual(f.commands.map(c => c.action), ['answer', 'playback_start', 'gather', 'ai_assistant_start']);
  assert.equal([...f.provider.rows.values()].filter(r => r.KIND === 'admission').length, 1);
});

test('two new workers contain a revoked or overdue leg once, even on lost hangup response', async t => {
  for (const fault of ['timeout', 'stop', 'foreign']) {
    const { f, device, init, watch } = await beginHandoff(t);
    assert.equal(await f.cold().receive(init), 'observed');
    if (fault === 'stop') device.stop();
    else f.state.at = NOW + 3010;
    if (fault === 'foreign') watch.leg.call_session_id = 'another-call';
    f.state.loseCommand = 'hangup';
    assert.deepEqual(await Promise.all([f.cold().inspect(), f.cold().inspect()]), ['hold', 'hold']);
    assert.equal(await f.cold().inspect(), 'hold');
    assert.deepEqual(f.commands.map(c => c.action), fault === 'foreign' ? ['answer'] : ['answer', 'hangup']);
    if (fault === 'foreign') assert.equal(watch.state.lookups, 0);
  }
});

test('a cold worker losing storage before handoff can contain only its own independently live answer', async t => {
  for (const matching of [true, false]) {
    const { f, init, watch } = await beginHandoff(t);
    f.state.pauseAnswer = () => {
      f.provider.state.unavailable = true;
      if (!matching) watch.leg.call_session_id = 'different';
    };
    f.state.loseCommand = 'hangup';
    assert.equal(await f.cold().receive(init), 'hold');
    f.provider.state.unavailable = false;
    assert.equal(await f.cold().receive(init), 'hold');
    assert.equal(await f.cold().inspect(), 'hold');
    assert.deepEqual(f.commands.map(c => c.action), matching ? ['answer', 'hangup'] : ['answer']);
  }
});

test('a cold worker inhibits a premature key while the answer receipt is in flight', async t => {
  const { f, init } = await beginHandoff(t);
  f.state.pauseAnswer = async () => {
    assert.equal(await f.cold().receive(f.packet('dtmf.received', 20, { digit: '1' })), 'hold');
  };
  assert.equal(await f.cold().receive(init), 'hold');
  assert.equal(await f.cold().receive(f.packet('answered', 100)), 'hold');
  assert.deepEqual(f.commands.map(c => c.action), ['answer', 'hangup']);
});

test('a cold tablet read before request storage never consumes a future request or mail claim', async t => {
  const { f, link, device, next } = await separateWorkers(t);
  assert.equal(await f.cold().tool(f.tool()), 'waiting');
  await next(f.ended(), 'waiting');
  const terminal = f.hangup();
  f.provider.state.rejectKind = 'request';
  await next(terminal, 'hold');
  const peer = f.cold();
  await assert.rejects(peer.tablet.readResult(device.scope, link));
  assert.equal(peer.rows('DemoVoiceSteps').some(row => row.stage === 'request_claimed'), false);
  assert.equal(f.state.submitted.length, 0);
  delete f.provider.state.rejectKind;
  assert.equal(await peer.receive(terminal), 'replay');
  assert.equal(f.state.submitted.length, 1);
  assert.equal([...f.provider.rows.values()].filter(r => r.KIND === 'request').length, 1);
});

async function assertPrivateRequest(f, workers) {
  for (const worker of workers) {
    assertNoDispatch(f, worker);
    assert.equal(worker.rows('DemoNotifications').length, 0);
  }
  // The spent notification reservation is not evidence of a dispatch.
  const callKey = f.state.confirmation.callKey;
  assert.deepEqual(await f.provider.open().readProgressBatch({ callKey, group: 'mail' }),
    { mail_claim: null, mail_result: null, mail_inbox: null, mail_office: null });
}

test('lost assignment after request storage cannot turn private settlement into a send on cold replay', async t => {
  const { f, device, next } = await separateWorkers(t);
  assert.equal(await f.cold().tool(f.tool()), 'waiting');
  await next(f.ended(), 'waiting');
  const terminal = f.hangup();
  const first = f.cold();
  let denied = false;
  f.provider.state.pauseAction = 'request';
  f.provider.state.pauseCommand = () => {
    device.state.readApproval = () => { denied = true; return []; };
  };
  assert.equal(await first.receive(terminal), 'private_settlement');
  assert.ok(denied);
  assert.equal(f.state.submitted.length, 0);
  delete f.provider.state.pauseAction;
  delete device.state.readApproval;
  const replay = f.cold();
  await replay.receive(terminal);
  await assertPrivateRequest(f, [first, replay]);
});

test('a competing terminal delivery cannot inherit a notification when its owner loses assignment', async t => {
  const { f, device, next } = await separateWorkers(t);
  assert.equal(await f.cold().tool(f.tool()), 'waiting');
  await next(f.ended(), 'waiting');
  const terminal = f.hangup();
  const owner = f.cold();
  const peer = f.cold();
  let competing;
  f.provider.state.pauseAction = 'notification';
  f.provider.state.pauseCommand = () => {
    // Restore the grant for the competitor as the owner's final read fails.
    device.state.readApproval = () => {
      delete device.state.readApproval;
      competing = peer.receive(terminal);
      return [];
    };
  };
  assert.equal(await owner.receive(terminal), 'private_settlement');
  assert.ok(competing);
  await competing;
  const replay = f.cold();
  await replay.receive(terminal);
  await assertPrivateRequest(f, [owner, peer, replay]);
});

function assertNoDispatch(f, worker) {
  assert.equal(f.state.submitted.length, 0);
  const rows = [...f.provider.rows.values()];
  assert.equal(rows.filter(row => row.KIND === 'request').length, 1);
  assert.equal(rows.filter(row => row.KIND === 'notification').length, 1);
  assert.ok(!rows.some(row => ['submission', 'inbox', 'alias_arrival', 'office'].includes(row.KIND)));
  assert.ok(!worker.rows('DemoVoiceSteps').some(row => row.stage === 'mail_accepted'));
  assert.ok(!worker.rows('DemoNotifications').some(row => row.status === 'accepted'));
}

test('a correction during request preparation cannot authorize a stale request or cold dispatch', async t => {
  for (const boundary of ['local', 'shared']) {
    const { f, device, next } = await separateWorkers(t);
    await f.cold().tool(f.tool());
    await next(f.ended(), 'waiting');
    let confirmation;
    let checks = 0;
    // Reusing a mutable reader result must not change the original snapshot.
    f.state.readConfirmation = row => [confirmation ??= row];
    device.state.readApproval = () => {
      if (confirmation && ++checks === (boundary === 'local' ? 1 : 2)) {
        if (boundary === 'local') confirmation.callbackNumber = '+12025550107';
        else confirmation.confirmedAt++;
      }
      return [device.state.authority];
    };
    const worker = f.cold();
    const packet = f.hangup();
    assert.equal(await worker.receive(packet), 'hold', boundary);
    assert.equal(checks, boundary === 'local' ? 1 : 2);
    if (boundary === 'local') assert.equal(worker.rows('DemoRequests').length, 0);
    delete f.state.readConfirmation;
    delete device.state.readApproval;
    assert.equal(await f.cold().receive(packet), 'hold');
    assert.ok(!f.provider.state.attempts.some(kind => ['request', 'notification', 'submission'].includes(kind)));
    assert.equal(f.state.submitted.length, 0);
  }
});

test('a changed confirmation after request or notification storage never dispatches on replay', async t => {
  for (const boundary of ['request', 'notification']) {
    const { f, next } = await separateWorkers(t);
    await f.cold().tool(f.tool());
    await next(f.ended(), 'waiting');
    f.provider.state.pauseAction = boundary;
    f.provider.state.pauseCommand = () => { f.state.confirmed = '+12025550107'; };
    const packet = f.hangup();
    const worker = f.cold();
    assert.equal(await worker.receive(packet), 'hold', boundary);
    delete f.provider.state.pauseAction;
    f.state.confirmed = finalNumber;
    await worker.receive(packet);
    await f.cold().receive(packet);
    const attempts = f.provider.state.attempts;
    assert.equal(attempts.filter(kind => kind === 'request').length, 1);
    assert.equal(attempts.filter(kind => kind === 'notification').length, boundary === 'notification' ? 1 : 0);
    assert.equal(attempts.includes('submission'), false);
    assert.equal(f.state.submitted.length, 0);
  }
});

test('cold recovery before a notification claim must match the originally stored confirmation', async t => {
  for (const changed of [false, true]) {
    const { f, next } = await separateWorkers(t);
    await f.cold().tool(f.tool());
    await next(f.ended(), 'waiting');
    f.provider.state.pauseAction = 'request';
    f.provider.state.pauseCommand = () => { f.state.readConfirmation = () => []; };
    const terminal = f.hangup();
    assert.equal(await f.cold().receive(terminal), 'hold');
    assert.equal(f.provider.state.attempts.includes('notification'), false);
    delete f.provider.state.pauseAction;
    delete f.state.readConfirmation;
    if (changed) f.state.readConfirmation = row => [{ ...row, confirmedAt: row.confirmedAt + 1 }];
    await f.cold().receive(terminal);
    delete f.state.readConfirmation;
    await f.cold().receive(terminal);
    assert.equal([...f.provider.rows.values()].filter(row => row.KIND === 'request').length, 1);
    assert.equal(f.state.submitted.length, changed ? 0 : 1);
    assert.equal(f.provider.state.attempts.filter(kind => kind === 'notification').length, changed ? 0 : 1);
  }
});

test('a correction during the last tablet approval after claiming mail prevents a stale send', async t => {
  const { f, device, next } = await separateWorkers(t);
  await f.cold().tool(f.tool());
  await next(f.ended(), 'waiting');
  let approvals = 0;
  device.state.readApproval = () => {
    if (f.provider.state.attempts.includes('notification') && ++approvals === 2) f.state.confirmed = '+12025550107';
    return [device.state.authority];
  };
  const terminal = f.hangup();
  assert.equal(await f.cold().receive(terminal), 'hold');
  assert.equal(approvals, 2);
  delete device.state.readApproval;
  f.state.confirmed = finalNumber;
  await f.cold().receive(terminal);
  assert.equal(f.provider.state.attempts.filter(kind => kind === 'notification').length, 1);
  assert.equal(f.state.submitted.length, 0);
});

test('the private sender rechecks carrier, remote veto and tablet after SDK lookup without a second claim', async t => {
  let posts = 0;
  t.mock.method(require('node:https'), 'request', () => { posts++; throw new Error('Synthetic boundary'); });
  for (const fault of ['carrier', 'remote', 'withdrawn', 'tablet', 'number', 'approval', 'timestamp', 'missing',
    'owner', 'late', 'stoppedDuringRead', 'none']) {
    const { f, device, env, post, terminal } = await callbackRequest(t, { aliasOnly: true, deferTerminal: true });
    let reads = 0;
    let warning;
    const app = { config: Object.freeze({ projectId: mailTarget.projectId, environment: 'Development' }),
      credential: { strictScope: true, getCurrentUser: () => 'admin' },
      connections: () => ({ async getConnectionCredentials() {
        reads++;
        f.state.at = Math.ceil(f.state.at / 1000) * 1000;
        if (fault === 'number') f.state.confirmed = '+12025550107';
        if (fault === 'approval') device.state.readApproval = () => {
          f.state.confirmed = '+12025550107';
          return [device.state.authority];
        };
        if (fault === 'timestamp') f.state.readConfirmation = row => [{ ...row, confirmedAt: row.confirmedAt + 1 }];
        if (fault === 'missing') f.state.readConfirmation = () => [];
        if (fault === 'stoppedDuringRead') f.state.readConfirmation = row => { device.stop(); return [row]; };
        if (fault === 'owner') f.state.readConfirmation = row => {
          f.provider.state.hideKind = 'notification';
          return [row];
        };
        if (fault === 'late') f.state.readConfirmation = row => { f.state.at += 5000; return [row]; };
        if (fault === 'carrier') f.pin.status = 'withdrawn';
        if (fault === 'tablet') device.stop();
        if (fault === 'remote') warning = await post(f.tool({ sensitive_data_detected: true }),
          { path: voiceMount + '/final-intake' });
        if (fault === 'withdrawn') warning = await post(f.tool({ callback_confirmed: false }),
          { path: voiceMount + '/final-intake' });
        return { headers: { Authorization: 'Zoho-oauthtoken ' + 'synthetic'.repeat(3) }, parameters: {} };
      } }) };
    const sender = createDevelopmentMailSender({ enabled: true, aliasOnly: true, app, keySecret, now: f.config.now,
      timeoutMs: 5000, approval: Object.freeze({ ...mailTarget, environment: 'Development', dataCenter: 'US',
        scope: 'ZohoCatalyst.email.CREATE', connectionLinkName: 'synthetic_link', retries: 0, mailFrom, qaMailbox,
        senderVerified: true, domainVerified: true, builtIn: true, visitKey: device.visitKey,
        opensAt: NOW, expiresAt: NOW + 120000 }) }, { env, ready: () => true });
    await post(terminal, { sender });
    assert.equal(reads, 1, fault);
    if (fault === 'remote' || fault === 'withdrawn') assert.equal(warning, 409);
    assert.equal(posts, fault === 'none' ? 1 : 0, fault);
    assert.equal(f.provider.state.attempts.filter(kind => kind === 'notification').length, 1);
    const mail = await f.provider.open().readProgressBatch({ callKey: f.state.confirmation.callKey, group: 'mail' });
    assert.ok(mail.mail_claim);
    if (['number', 'approval', 'timestamp', 'missing', 'owner', 'late'].includes(fault)) {
      delete f.state.readConfirmation;
      delete device.state.readApproval;
      delete f.provider.state.hideKind;
      f.state.confirmed = finalNumber;
      await post(terminal);
      assert.equal(f.provider.state.attempts.filter(kind => kind === 'notification').length, 1);
    }
    assert.equal(f.state.submitted.length, 0);
  }
});

test('carrier withdrawal during notification reservation prevents submission even after route recovery', async t => {
  const { f, next } = await separateWorkers(t);
  assert.equal(await f.cold().tool(f.tool()), 'waiting');
  await next(f.ended(), 'waiting');
  const terminal = f.hangup();
  const owner = f.cold();
  f.provider.state.pauseAction = 'notification';
  f.provider.state.pauseCommand = () => { f.pin.status = 'withdrawn'; };
  await owner.receive(terminal);
  assert.equal(f.pin.status, 'withdrawn');
  assertNoDispatch(f, owner);
  delete f.provider.state.pauseAction;
  f.pin.status = 'verified_active';
  const replay = f.cold();
  await replay.receive(terminal);
  assertNoDispatch(f, replay);
  const mail = await f.provider.open().readProgressBatch({ callKey: f.state.confirmation.callKey, group: 'mail' });
  assert.equal(mail.mail_result, null);
});

test('tablet stop during the shared safety read after mail claim prevents submission', async t => {
  const { f, device, next } = await separateWorkers(t);
  assert.equal(await f.cold().tool(f.tool()), 'waiting');
  await next(f.ended(), 'waiting');
  const terminal = f.hangup();
  const owner = f.cold();
  let stopped = false;
  const { callOperation } = createEffectRows(keySecret);
  f.provider.state.pauseAction = 'notification';
  f.provider.state.pauseCommand = () => {
    const { callKey } = f.state.confirmation;
    const claim = callOperation(device.scope.projectId, 'progress/mail_claim', callKey);
    const blocked = callOperation(device.scope.projectId, 'progress/blocked', callKey);
    // Target the actual shared veto lookup, independent of how many earlier
    // ownership, carrier or approval checks the worker performs.
    f.provider.state.onRead = operation => {
      if (operation !== blocked || !f.provider.rows.has(claim)) return;
      delete f.provider.state.onRead;
      device.stop();
      stopped = true;
    };
  };
  await owner.receive(terminal);
  assert.equal(stopped, true);
  assertNoDispatch(f, owner);
  delete f.provider.state.pauseAction;
  const replay = f.cold();
  await replay.receive(terminal);
  assertNoDispatch(f, replay);
  const mail = await f.provider.open().readProgressBatch({ callKey: f.state.confirmation.callKey, group: 'mail' });
  assert.ok(mail.mail_claim);
  assert.equal(mail.mail_result, null);
});

test('fresh receipt-only workers share one check and never advance a competing or ambiguous slot', async t => {
  const { f, link, device, next } = await separateWorkers(t);
  await f.cold().tool(f.tool());
  await next(f.ended(), 'waiting');
  await next(f.hangup(), 'created');
  const view = () => f.cold({ submit: undefined, ...mailbox(f, true) }).tablet.readResult(device.scope, link, undefined, true);
  const history = () => [...f.provider.rows.values()].filter(row => row.KIND === 'inbox_check');
  const state = f.provider.state;
  state.lose = true;
  const results = await Promise.all([view(), view()]);
  assert.ok(results.every(result => result.delivery.receivedAt === undefined));
  assert.equal(f.state.inboxReads, 1);
  assert.equal(history().length, 1);
  state.lose = false;
  f.state.at += 5299;
  f.state.arrived = f.state.at;
  await view();
  assert.equal(f.state.inboxReads, 1);
  f.state.at++;
  state.hideKind = 'inbox_check';
  await view();
  assert.equal(history().length, 2);
  delete state.hideKind;
  await view();
  assert.equal(f.state.inboxReads, 1);
  f.state.at += 5300;
  const receipt = await view();
  assert.equal(receipt.delivery.receivedAt, f.state.arrived);
  assert.equal(f.state.inboxReads, 2);
  assert.deepEqual(await view(), receipt);
  assert.equal(history().length, 3);
  assert.equal(f.state.submitted.length, 1);
  assert.doesNotMatch(JSON.stringify(history()), /Harbor|Alex|5550109|session-a|@/);
});

test('Stop, withdrawal, route drift or a delayed reservation reply consumes the check without reading Mail', async t => {
  for (const change of ['stop', 'withdrawn', 'route', 'late']) {
    const { f, link, device, next } = await separateWorkers(t);
    await f.cold().tool(f.tool());
    await next(f.ended(), 'waiting');
    await next(f.hangup(), 'created');
    f.state.arrived = f.state.at;
    f.provider.state.pauseAction = 'inbox_check';
    f.provider.state.pauseCommand = () => {
      if (change === 'stop') device.stop();
      else if (change === 'withdrawn') f.consent.status = 'withdrawn';
      else if (change === 'route') f.pin.immutableRelease = false;
      else f.state.at += 301;
    };
    const view = () => f.cold().tablet.readResult(device.scope, link, undefined, true);
    if (change === 'stop' || change === 'withdrawn') await assert.rejects(view());
    else if (change === 'route') assert.equal((await view()).delivery.receivedAt, undefined);
    else {
      assert.equal((await view()).delivery.receivedAt, undefined);
      assert.equal((await view()).delivery.receivedAt, undefined);
    }
    assert.equal([...f.provider.rows.values()].filter(r => r.KIND === 'inbox_check').length, 1);
    assert.equal(f.state.inboxReads || 0, 0);
    assert.equal([...f.provider.rows.values()].some(r => r.KIND === 'inbox'), false);
    assert.equal(f.state.submitted.length, 1);
  }
});

test('fresh tablet workers share the original inbox deadline and still recover verified receipts', async t => {
  for (const delay of [60_000, 60_001]) {
    const { f, link, device, next } = await separateWorkers(t);
    assert.equal(await f.cold().tool(f.tool()), 'waiting');
    await next(f.ended(), 'waiting');
    await next(f.hangup(), 'created');
    const view = () => f.cold().tablet.readResult(device.scope, link, undefined, true);
    f.state.at += delay;
    f.state.arrived = f.state.at;
    const reads = f.state.inboxReads || 0;
    const result = await view();
    if (delay === 60_000) {
      assert.ok(f.state.inboxReads > reads);
      assert.equal(result.delivery.receivedAt, f.state.arrived);
      assert.equal(result.delivery.receiptCheckClosed, undefined);
    } else {
      assert.equal(f.state.inboxReads || 0, reads);
      assert.equal(result.delivery.receivedAt, undefined);
      assert.equal(result.delivery.receiptCheckClosed, true);
    }
    const after = f.state.inboxReads;
    f.state.at++;
    assert.deepEqual(await view(), result);
    assert.equal(f.state.inboxReads, after);
    assert.equal(f.state.submitted.length, 1);
  }
});

test('fresh workers reconstruct every event through the protected tablet with one request and one send', async t => {
  const { f, link, device, next } = await separateWorkers(t);
  assert.equal(await f.cold().tool(f.tool()), 'waiting');
  await next(f.ended(), 'waiting');
  const terminal = f.hangup();
  await next(terminal, 'created');
  await next(terminal, 'replay');
  const view = () => f.cold().tablet.readResult(device.scope, link);
  const initial = await view();
  assert.equal(initial.request.callbackNumber, finalNumber);
  assert.equal(initial.hangupAt, NOW + 9100);
  assert.equal(initial.delivery.status, 'accepted');
  assert.equal(initial.delivery.receivedAt, undefined);
  f.state.at += 5300;
  f.state.arrived = f.state.at;
  const received = await f.cold().tablet.readResult(device.scope, link, undefined, true);
  assert.equal(received.delivery.receivedAt, f.state.at);
  f.state.arrived = null;
  assert.deepEqual(await view(), received);
  assert.equal(received.delivery.acknowledgedAt, undefined);
  assert.equal(f.state.submitted.length, 1);
  assert.deepEqual(f.commands.map(v => v.action), ['answer', 'playback_start', 'gather', 'ai_assistant_start', 'hangup']);
  const rows = Array.from(f.provider.rows.values());
  for (const kind of ['request', 'notification', 'submission', 'inbox']) {
    assert.equal(rows.filter(r => r.KIND === kind).length, 1, kind);
  }
  assert.doesNotMatch(storedDemoEvidence(rows.filter(r => r.KIND !== 'request')),
    /Alex Sample|Example Lane|555010|Harbor|synthetic-leg|session-a|leg-a|turn history|private fixture/);
  device.stop();
  await assert.rejects(view());
});

test('a correction during the final tablet approval holds an otherwise verified cold result', async t => {
  const { f, link, device, next } = await separateWorkers(t);
  await f.cold().tool(f.tool());
  await next(f.ended(), 'waiting');
  await next(f.hangup(), 'created');
  let approvals = 0;
  let reads = 0;
  f.state.readConfirmation = row => { reads++; return [row]; };
  device.state.readApproval = () => {
    if (reads && ++approvals === 3) f.state.confirmed = '+12025550107';
    return [device.state.authority];
  };
  await assert.rejects(f.cold().tablet.readResult(device.scope, link));
  assert.equal(approvals, 3);
  assert.equal(f.state.submitted.length, 1);
  assert.equal(f.provider.state.attempts.filter(kind => kind === 'request').length, 1);
});

test('cold receipt readers batch call and mail progress but recheck authority after each read', async t => {
  const { f, link, device, next } = await separateWorkers(t);
  assert.equal(await f.cold().tool(f.tool()), 'waiting');
  await next(f.ended(), 'waiting');
  await next(f.hangup(), 'created');
  f.state.arrived = f.state.at;
  const effects = f.provider.state;
  const view = () => f.cold({ submit: undefined, ...mailbox(f, true) }).tablet.readResult(device.scope, link, undefined, true);
  // The first lookup also reserves a shared check, reads back its owner
  // and verifies the visit again. A persisted receipt needs no reservation.
  // Count both stores so moving a lookup cannot disguise a regression.
  // One prepared/assigned pair replaces two single reads on each cold
  // lookup. Fresh block and stop checks remain separate from that pair.
  for (const [budget, pairs, expectedRoutes] of [[62, 20, 3], [39, 14, 2]]) {
    const before = effects.reads + device.state.reads;
    const priorPairs = effects.pairs;
    const routes = f.state.routeChecks;
    const offset = effects.batches.length;
    const result = await view();
    const queries = effects.reads + device.state.reads - before;
    assert.equal(f.state.routeChecks - routes, expectedRoutes);
    assert.equal(effects.pairs - priorPairs, pairs);
    assert.deepEqual(effects.batches.slice(offset), [5, 4, 4]);
    assert.ok(queries <= budget, 'expected at most ' + budget + ' queries, got ' + queries);
    assert.equal(result.request.callbackNumber, finalNumber);
    assert.equal(result.delivery.receivedAt, f.state.arrived);
    assert.equal(result.delivery.acknowledgedAt, undefined);
  }
  const beforeRace = effects.batches.length;
  effects.onProgressBatch = () => {
    // The second four-key lookup is Mail, after both call queries.
    if (effects.batches.length === beforeRace + 3) device.state.authority.status = 'revoked';
  };
  await assert.rejects(view());
  assert.deepEqual(effects.batches.slice(beforeRace), [5, 4, 4]);
  assert.equal(device.state.authority.status, 'revoked');
  assert.equal(f.state.submitted.length, 1);
  const rows = [...f.provider.rows.values()];
  for (const kind of ['request', 'notification', 'submission', 'inbox']) {
    assert.equal(rows.filter(r => r.KIND === kind).length, 1, kind);
  }
});

async function officeVisit(t) {
  const office = { checks: 0, records: [] };
  const { f, link, device, next } = await separateWorkers(t, async (key, options) => {
    assert.equal(key, office.ack.operationKey);
    assert.deepEqual(Object.keys(options), ['signal']);
    assert.ok(options.signal instanceof AbortSignal && !options.signal.aborted);
    office.checks++;
    await office.onCheck?.(options);
    return office.records;
  });
  await f.cold().tool(f.tool());
  await next(f.ended(), 'waiting');
  await next(f.hangup(), 'created');
  const peer = f.cold();
  const args = [device.scope, link];
  await assert.rejects(peer.tablet.reconcileOffice(...args, f.state.at));
  f.state.arrived = f.state.at;
  f.state.at += 5300; // Respect the last permitted start plus the check interval.
  await peer.tablet.readResult(...args, undefined, true);
  const [{ operationKey, inboxRef }] = peer.rows('DemoNotifications');
  assert.ok(inboxRef);
  f.state.at += 100;
  office.ack = { operationKey, inboxRef, officeRef: 'independent-office-record', status: 'office_acknowledged', at: f.state.at };
  const reader = () => f.cold({ submit: undefined, ...mailbox(f, true) }).tablet;
  const open = (proof, worker = f.cold().tablet) => device.page(proof ? '/check-office' : '/operations',
    reader().readResult, worker.reconcileOffice, proof);
  const page = await open();
  const proof = /action="[^"]+\/check-office">\s*<input type="hidden" name="proof" value="([a-f0-9]{64})"/.exec(page.body)?.[1];
  assert.ok(proof);
  assert.equal(office.checks, 0);
  return { f, office, peer, reader, args, open, proof, device };
}

test('only Operations can check an independent acknowledgment and recover it on a new tablet worker', async t => {
  const { f, office, peer, reader, args, open, proof, device } = await officeVisit(t);
  assert.deepEqual(Object.keys(reader()), ['readResult']);
  assert.equal((await open(proof)).statusCode, 303);
  assert.equal(office.checks, 1);
  assert.match((await open()).body, /Unconfirmed/);
  await assert.rejects(peer.tablet.reconcileOffice(...args, f.state.arrived - 1));
  assert.equal(office.checks, 1);
  office.records = [office.ack];
  f.provider.state.lose = true;
  assert.equal((await open(proof)).statusCode, 303);
  assert.equal(office.checks, 2);
  assert.equal((await open(proof)).statusCode, 409);
  for (const worker of [reader(), peer.tablet]) {
    const result = await worker.readResult(...args);
    assert.equal(result.delivery.acknowledgedAt, office.ack.at);
    assert.equal(result.delivery.receivedAt, f.state.arrived);
  }
  const page = (await open()).body;
  assert.match(page, /Acknowledged ·/);
  assert.match(page, /Human follow-up<\/dt><dd>Unverified/);
  assert.doesNotMatch(page, /check-office|independent-office-record/);
  assert.match((await device.page('/request', reader().readResult)).body, /Confirmed callback/);
  assert.equal(office.checks, 2);
  assert.equal(f.state.submitted.length, 1);
  const rows = [...f.provider.rows.values()];
  assert.equal(rows.filter(r => r.KIND === 'office').length, 1);
  assert.doesNotMatch(JSON.stringify(rows), /independent-office-record/);
});

test('telephone expiry during final office readback stops the next effect even with the setup active', async t => {
  for (const phase of ['assignment', 'committed']) {
    const { f, office, device, open, proof } = await officeVisit(t);
    office.records = [office.ack];
    const before = new Set(f.provider.rows.keys());
    const expire = () => { f.state.at = device.state.authority.expiresAt; };
    if (phase === 'assignment') {
      // Only the last successor lookup after the office evidence and
      // private approval may advance the clock in this case.
      office.onCheck = () => {
        device.state.readApproval = () => {
          device.state.onLookup = sql => {
            if (sql.includes("WHERE OPERATION_KEY = '" + device.scope.revision + "'")) expire();
          };
          return [device.state.authority];
        };
      };
    } else {
      // Preserve the issued write for reconciliation. Do not also write
      // the encrypted progress row after the window closes.
      f.provider.state.pauseAction = 'office';
      f.provider.state.pauseCommand = expire;
    }
    const result = await open(proof);
    assert.equal(office.checks, 1);
    assert.equal(f.state.at, device.state.authority.expiresAt);
    assert.ok(f.state.at < device.scope.visit.expiresAt);
    assert.equal(result.statusCode, 503);
    assert.deepEqual([...f.provider.rows.values()].filter(r => !before.has(r.OPERATION_KEY)).map(r => r.KIND),
      phase === 'assignment' ? [] : ['office']);
    assert.equal(f.state.submitted.length, 1);
  }
});

test('stopping a visit while office evidence loads leaves the verified receipt unacknowledged', async t => {
  const { f, office, device, open, proof } = await officeVisit(t);
  office.records = [office.ack];
  office.onCheck = device.stop;
  const result = await open(proof);
  assert.equal(result.statusCode, 503);
  assert.equal(office.checks, 1);
  assert.equal(f.state.submitted.length, 1);
  const rows = [...f.provider.rows.values()];
  assert.equal(rows.filter(r => r.KIND === 'inbox').length, 1);
  assert.equal(rows.filter(r => r.KIND === 'office').length, 0);
});

test('the tablet waits for an absent first confirmation only while the outcome is provably unclaimed', async t => {
  const { f, device, link, next } = await separateWorkers(t);
  assert.equal(await f.cold().tool(f.tool()), 'waiting');
  await next(f.ended(), 'waiting');
  const terminal = f.hangup();
  f.state.readConfirmation = () => [];
  await next(terminal, 'hold');
  const read = () => f.cold({ submit: undefined, ...mailbox(f, true) }).tablet.readResult(device.scope, link);
  assert.equal((await read()).pendingHangupAt, f.state.at);
  f.provider.state.outcomesUnavailable = true;
  await assert.rejects(read());
  delete f.provider.state.outcomesUnavailable;
  f.state.readConfirmation = () => { throw new Error('unavailable'); };
  await assert.rejects(read());
  assert.equal(f.state.submitted.length, 0);
  delete f.state.readConfirmation;
  await next(terminal, 'created');
  f.state.readConfirmation = () => [];
  await assert.rejects(read());
  assert.equal(f.state.submitted.length, 1);
});

test('a contradictory conversation timeline cannot appear as a pending disconnect', async t => {
  const { f, device, link, next } = await separateWorkers(t);
  await next(f.hangup(), 'waiting');
  await next(f.packet('conversation.ended', 6800, { assistant_id: assistantId,
    conversation_id: f.record.conversation }), 'waiting');
  await assert.rejects(f.cold().tablet.readResult(device.scope, link));
  assert.equal(f.state.submitted.length, 0);
});

test('separate workers can settle a late tool after hangup and recover an uncertain send without resending', async t => {
  const { f, link, device, next } = await separateWorkers(t);
  f.state.lost = true;
  const hangup = f.hangup();
  await next(hangup, 'waiting');
  await next(hangup, 'waiting'); // An admitted call still needs its conversation and intake.
  const pending = f.cold({ submit: undefined, ...mailbox(f, true) });
  const rows = structuredClone(f.provider.rows);
  const waiting = { revision: device.scope.revision, linkedUntil: device.state.authority.expiresAt,
    request: null, pendingHangupAt: Date.parse(JSON.parse(hangup.body).data.occurred_at) };
  assert.deepEqual(await pending.tablet.readResult(device.scope, link), waiting);
  assert.deepEqual(f.provider.rows, rows);
  assert.equal(f.state.submitted.length, 0);
  await next(f.ended(), 'waiting');
  assert.deepEqual(await pending.tablet.readResult(device.scope, link), waiting);
  const worker = f.cold();
  assert.equal(await worker.tool(f.tool()), 'created');
  assert.equal(await f.cold().tool(f.tool()), 'replay');
  f.state.arrived = f.state.at;
  const reader = mailbox(f, true);
  assert.throws(() => f.cold(reader)); // Inheriting even the fixture sender is unsafe.
  const peer = f.cold({ submit: undefined, ...reader });
  assert.deepEqual(Object.keys(peer).sort(), ['rows', 'tablet']);
  assert.deepEqual(Object.keys(peer.tablet), ['readResult']);
  const result = await peer.tablet.readResult(device.scope, link, undefined, true);
  assert.equal(result.delivery.status, 'uncertain');
  assert.equal(result.delivery.receivedAt, f.state.arrived);
  assert.equal(f.state.submitted.length, 1);
  assert.equal(f.commands.filter(c => c.action === 'hangup').length, 0);
});

test('a project mismatch or missing send role cannot consume a fresh notification', async t => {
  const { f, device, link } = await separateWorkers(t);
  assert.throws(() => f.cold({ mailProjectId: '202' }));
  const options = { submit: undefined, ...mailbox(f, true) };
  for (const method of ['readAnsweredCall', 'readProgress', 'readProgressBatch', 'recordProgress',
    'reserveInboxCheck', 'readInboxClosed']) {
    assert.throws(() => f.cold(options, { [method]: undefined }), method);
  }
  const peer = f.cold(options);
  assert.deepEqual(await peer.tablet.readResult(device.scope, link), {
    revision: device.scope.revision, linkedUntil: device.state.authority.expiresAt, request: null,
  });
  assert.equal(f.state.submitted.length, 0);
  assert.equal([...f.provider.rows.values()].some(row => row.KIND === 'notification'), false);
});

test('an authenticated invalid replacement stops a staged intake across workers without retaining the correction', async t => {
  for (const change of [{ zip: '00012' }, { service_address: undefined }, { requested_action: 'dispatch' }]) {
    const { f, device, link } = await separateWorkers(t);
    const rejected = f.tool({ ...change, issue: 'Discard this replacement' });
    const original = f.tool();
    assert.equal(await f.cold().tool(original), 'waiting');
    const peer = f.cold();
    assert.equal(await peer.tool(rejected), 'hold');
    assert.doesNotMatch(JSON.stringify(peer.rows('DemoVoiceSteps')), /Discard this replacement/);
    assert.equal(await f.cold().tool(original), 'hold');
    assert.equal(await f.cold().receive(f.ended()), 'hold');
    const hangup = f.hangup();
    for (let i = 0; i < 2; i++) assert.equal(await f.cold().receive(hangup), 'hold');
    await assert.rejects(f.cold().tablet.readResult(device.scope, link));
    assert.equal(f.state.submitted.length, 0);
    assert.ok(!f.provider.state.attempts.some(kind => ['request', 'notification', 'submission'].includes(kind)));
  }
});

test('invalid first input can be corrected and untrusted replacements cannot veto the final intake', async t => {
  const { f, next } = await separateWorkers(t);
  const invalid = { zip: '00012' };
  assert.equal(await f.cold().tool(f.tool(invalid)), 'hold');
  assert.equal(await f.cold().tool(f.tool({ service_address: undefined })), 'hold');
  assert.equal(await f.cold().tool(f.tool()), 'waiting');
  const tampered = f.tool(invalid);
  tampered.body = Buffer.concat([tampered.body, Buffer.from(' ')]);
  const before = f.provider.state.attempts.length;
  for (const packet of [tampered, f.tool(invalid, 'wrong'), f.tool({ ...invalid, visit_ref: '0'.repeat(64) }),
    f.tool({ ...invalid, destination: 'other' }), f.tool({ zip: undefined }, 'wrong')]) {
    assert.equal(await f.cold().tool(packet), 'hold');
  }
  assert.equal(f.provider.state.attempts.length, before);
  await next(f.ended(), 'waiting');
  await next(f.hangup(), 'created');
  assert.equal(f.state.submitted.length, 1);
});

test('a route lookup outage cannot hide a bad replacement or turn a valid replay into a veto', async t => {
  for (const invalid of [true, false]) {
    const { f, device, next } = await separateWorkers(t);
    assert.equal(await f.cold().tool(f.tool()), 'waiting');
    const readApproval = device.state.readApproval;
    device.state.readApproval = () => [];
    if (invalid) f.provider.state.rejectKind = 'call_progress';
    assert.equal(await f.cold().tool(f.tool(invalid ? { zip: '00012' } : {})), 'hold');
    delete f.provider.state.rejectKind;
    device.state.readApproval = readApproval;
    await next(f.ended(), invalid ? 'hold' : 'waiting');
    await next(f.hangup(), invalid ? 'hold' : 'created');
    assert.equal(f.state.submitted.length, invalid ? 0 : 1);
  }
});

test('a valid replacement during a route outage stops the original across workers but a duplicate survives', async t => {
  for (const [change, duplicate] of [[{ service_address: '19 Example Lane 00010' }, false],
    [{ callback_number: '+12025550107' }, false], [{ service: 'Heating' }, false], [{ service: 'drains' }, true]]) {
    const { f, device, link, next } = await separateWorkers(t);
    assert.equal(await f.cold().tool(f.tool()), 'waiting');
    const readApproval = device.state.readApproval;
    device.state.readApproval = () => [];
    assert.equal(await f.cold().tool(f.tool(change)), 'hold');
    device.state.readApproval = readApproval;
    await next(f.ended(), duplicate ? 'waiting' : 'hold');
    await next(f.hangup(), duplicate ? 'created' : 'hold');
    assert.equal(f.state.submitted.length, duplicate ? 1 : 0);
    if (!duplicate) {
      await assert.rejects(f.cold().tablet.readResult(device.scope, link));
      assert.ok(!f.provider.state.attempts.includes('request'));
    }
  }
});

test('two competing intake writers retain a shared stop when the conflict record cannot be stored', async t => {
  const { f, device, link, next } = await separateWorkers(t);
  const effects = f.provider.open();
  let winner, blocks = 0;
  const late = f.cold({}, {
    async recordProgress(input, signal) {
      if (input.stage === 'intake') winner = await f.cold().tool(f.tool());
      if (input.stage === 'blocked') {
        blocks++;
        throw new Error('block storage unavailable');
      }
      return effects.recordProgress(input, signal);
    },
  });
  assert.equal(await late.tool(f.tool({ issue: 'Different fictional problem' })), 'hold');
  assert.equal(winner, 'waiting');
  assert.equal(blocks, 1);
  await next(f.ended(), 'hold');
  await next(f.hangup(), 'hold');
  await assert.rejects(f.cold().tablet.readResult(device.scope, link));
  assert.equal(f.state.submitted.length, 0);
  assert.ok(!f.provider.state.attempts.includes('request'));
});

test('an invalid address correction during the notification claim prevents the original send', async t => {
  const { f, device, link, next } = await separateWorkers(t);
  assert.equal(await f.cold().tool(f.tool()), 'waiting');
  await next(f.ended(), 'waiting');
  f.provider.state.pauseAction = 'notification';
  let correction;
  f.provider.state.pauseCommand = async () => {
    correction = await f.cold().tool(f.tool({ zip: '00012' }));
  };
  const terminal = f.hangup();
  assert.equal(await f.cold().receive(terminal), 'hold');
  assert.equal(correction, 'hold');
  assert.equal(await f.cold().receive(terminal), 'hold');
  assert.equal(f.state.submitted.length, 0);
  await assert.rejects(f.cold().tablet.readResult(device.scope, link));
});

test('a cold tablet never sends or publishes details after a competing intake or damaged progress', async t => {
  const { f, device, link } = await separateWorkers(t);
  await f.cold().tool(f.tool());
  assert.equal(await f.cold().tool(f.tool({ issue: 'Another fictional issue' })), 'conflict');
  assert.equal(await f.cold().receive(f.ended()), 'hold');
  assert.equal(await f.cold().receive(f.hangup()), 'hold');
  await assert.rejects(f.cold().tablet.readResult(device.scope, link));
  assert.equal(f.state.submitted.length, 0);
  assert.equal([...f.provider.rows.values()].some(r => r.KIND === 'request'), false);
});

test('a signed sensitive flag holds the call across restarts without saving the flagged fields', async t => {
  const f = await setup(t);
  await f.admit();
  const warning = f.tool({ sensitive_data_detected: true, summary: 'Never store this warning', callback_confirmed: false });
  assert.equal(await f.app.telnyx.tool(warning), 'hold');
  const peer = f.restart().telnyx;
  assert.equal(await peer.tool(warning), 'hold');
  assert.equal(await peer.tool(f.tool()), 'hold');
  await peer.receive(f.ended());
  await peer.receive(f.hangup());
  const steps = f.rows('DemoVoiceSteps');
  assert.equal(steps.filter(row => row.stage === 'blocked').length, 1);
  assert.ok(!steps.some(row => row.stage === 'intake'));
  assert.doesNotMatch(JSON.stringify(steps), /Never store this warning/);
  assert.equal(f.rows('DemoCalls')[0].conflict, 1);
  empty(f);
});

test('a negative final readback stops intake in either order across cold workers', async t => {
  for (const positiveFirst of [true, false]) {
    const { f, device, link } = await separateWorkers(t);
    const positive = f.tool();
    const negative = f.tool({ callback_confirmed: false, summary: positiveFirst ? undefined : 'Discard this rejected readback' });
    if (positiveFirst) assert.equal(await f.cold().tool(positive), 'waiting');
    const before = f.provider.state.attempts.length;
    assert.equal(await f.cold().tool(negative), 'hold');
    assert.equal(await f.cold().tool(negative), 'hold');
    assert.equal(f.provider.state.attempts.slice(before).filter(kind => kind === 'call_progress').length, 1);
    assert.equal(await f.cold().tool(positive), 'hold');
    assert.equal(await f.cold().receive(f.ended()), 'hold');
    assert.equal(await f.cold().receive(f.hangup()), 'hold');
    await assert.rejects(f.cold().tablet.readResult(device.scope, link));
    assert.ok(!f.provider.state.attempts.some(kind => ['request', 'notification', 'submission'].includes(kind)));
    assert.equal(f.state.submitted.length, 0);
  }
});

test('a negative final readback survives a restart without storing the rejected intake', async t => {
  const f = await setup(t);
  await f.admit();
  assert.equal(await f.app.telnyx.tool(f.tool({ callback_confirmed: false, issue: 'Discard this rejection' })), 'hold');
  const peer = f.restart().telnyx;
  assert.equal(await peer.tool(f.tool()), 'hold');
  await peer.receive(f.hangup());
  await peer.receive(f.ended());
  const steps = f.rows('DemoVoiceSteps');
  assert.equal(steps.filter(row => row.stage === 'blocked').length, 1);
  assert.ok(!steps.some(row => row.stage === 'intake'));
  assert.doesNotMatch(JSON.stringify(steps), /Discard this rejection/);
  empty(f);
});

test('invalid signatures, tool credentials and unbound warnings cannot veto a different call', async t => {
  const { f, next } = await separateWorkers(t);
  const attempts = f.provider.state.attempts.length;
  for (const warning of [{ sensitive_data_detected: true }, { callback_confirmed: false }]) {
    const tampered = f.tool(warning);
    tampered.body = Buffer.concat([tampered.body, Buffer.from(' ')]);
    for (const packet of [tampered, f.tool(warning, 'wrong'), f.tool({ ...warning, visit_ref: '0'.repeat(64) })]) {
      assert.equal(await f.cold().tool(packet), 'hold');
    }
  }
  assert.equal(f.provider.state.attempts.length, attempts);
  assert.equal(await f.cold().inspect(), 'watching');
  assert.equal(await f.cold().tool(f.tool()), 'waiting');
  await next(f.ended(), 'waiting');
  await next(f.hangup(), 'created');
  assert.equal(f.state.submitted.length, 1);
});

test('a privacy warning before creation blocks clean intake even while the assistant start reply is pending', async t => {
  for (const pending of [false, true]) {
    const { f, device, link } = await beginHandoff(t);
    await f.notice();
    const resume = pending && await pauseAssistantStart(f);
    if (!pending) assert.equal(await f.send('gather.ended', 6700, f.gathered()), 'started');
    const clean = f.tool();
    const warning = f.tool({ sensitive_data_detected: true });
    const attempts = f.provider.state.attempts;
    const before = attempts.length;
    assert.equal(await f.cold().tool(clean), 'hold');
    assert.equal(attempts.length, before);
    assert.equal(await f.cold().tool(warning), 'hold');
    assert.ok(attempts.slice(before).includes('call_progress'));
    if (pending) await resume();
    const created = f.packet('conversation.created', 6800, { conversation_id: f.record.conversation });
    assert.equal(await f.cold().receive(created), 'hold');
    assert.equal(await f.cold().tool(clean), 'hold');
    assert.equal(await f.cold().receive(f.ended()), 'hold');
    assert.equal(await f.cold().receive(f.hangup()), 'hold');
    await assert.rejects(f.cold().tablet.readResult(device.scope, link));
    assert.ok(!attempts.some(kind => ['request', 'notification', 'submission'].includes(kind)));
    assert.equal(f.state.submitted.length, 0);
  }
});

test('a privacy warning during an unavailable tablet approval still vetoes prior clean intake', async t => {
  const { f, device, link } = await separateWorkers(t);
  assert.equal(await f.cold().tool(f.tool()), 'waiting');
  device.state.readApproval = () => [];
  assert.equal(await f.cold().tool(f.tool({ sensitive_data_detected: true })), 'hold');
  delete device.state.readApproval;
  assert.equal(await f.cold().receive(f.ended()), 'hold');
  assert.equal(await f.cold().receive(f.hangup()), 'hold');
  await assert.rejects(f.cold().tablet.readResult(device.scope, link));
  assert.ok(!f.provider.state.attempts.some(kind => ['request', 'notification', 'submission'].includes(kind)));
  assert.equal(f.state.submitted.length, 0);
});

test('a cold privacy stop survives lost replies, a missing block and a prior clean intake', async t => {
  for (const fault of ['lost', 'missing', 'prior']) {
    const { f, device, link } = await separateWorkers(t);
    const { state } = f.provider;
    if (fault !== 'lost') assert.equal(await f.cold().tool(f.tool()), 'waiting');
    const warning = f.tool({ sensitive_data_detected: true, issue: 'Private dummy content' });
    const offset = state.attempts.length;
    if (fault === 'missing') state.rejectKind = 'call_progress';
    state.lose = fault === 'lost';
    const worker = f.cold();
    assert.equal(await worker.tool(warning), 'hold');
    state.lose = false;
    delete state.rejectKind;
    assert.equal(await worker.tool(f.tool()), 'hold');
    assert.equal(await f.cold().tool(warning), 'hold');
    assert.equal(await f.cold().tool(f.tool()), 'hold');
    assert.equal(state.attempts.slice(offset).filter(kind => kind === 'call_progress').length, 1);
    assert.equal(state.attempts.slice(offset).filter(kind => kind === 'call_stop').length, fault === 'missing' ? 2 : 1);
    assert.doesNotMatch(JSON.stringify(worker.rows('DemoVoiceSteps')), /Private dummy content/);
    f.state.loseCommand = 'hangup';
    assert.equal(await f.cold().inspect(), 'hold');
    assert.equal(await f.cold().inspect(), 'hold');
    assert.equal(f.commands.filter(c => c.action === 'hangup').length, 1);
    assert.equal(state.attempts.slice(offset).filter(kind => kind === 'call_progress').length, 2); // Block and disconnect.
    assert.equal(await f.cold().receive(f.ended()), 'hold');
    assert.equal(await f.cold().receive(f.hangup()), 'hold');
    await assert.rejects(f.cold().tablet.readResult(device.scope, link));
    assert.ok(![...f.provider.rows.values()].some(row => ['request', 'notification', 'submission'].includes(row.KIND)));
    assert.equal(f.state.submitted.length, 0);
  }
});

test('a privacy stop during final authority or request storage prevents any later effect', async t => {
  for (const boundary of ['confirmation', 'assignment', 'request', 'notification']) {
    const { f, device, link, next } = await separateWorkers(t);
    assert.equal(await f.cold().tool(f.tool()), 'waiting');
    await next(f.ended(), 'waiting');
    let blocked;
    async function warn() {
      blocked = await f.cold().tool(f.tool({ sensitive_data_detected: true }));
    }
    if (boundary === 'confirmation' || boundary === 'assignment') {
      let reads = 0;
      device.state.readApproval = async () => {
        if (f.state.confirmation && ++reads === (boundary === 'confirmation' ? 1 : 2)) await warn();
        return [device.state.authority];
      };
    } else {
      f.provider.state.pauseAction = boundary;
      f.provider.state.pauseCommand = warn;
    }
    const worker = f.cold();
    const terminal = f.hangup();
    assert.equal(await worker.receive(terminal), 'hold');
    assert.equal(blocked, 'hold');
    assert.equal(await f.cold().receive(terminal), 'hold');
    if (boundary === 'confirmation') assert.equal(worker.rows('DemoRequests').length, 0);
    const attempts = f.provider.state.attempts;
    assert.equal(attempts.includes('request'), ['request', 'notification'].includes(boundary));
    assert.equal(attempts.includes('notification'), boundary === 'notification');
    assert.ok(!attempts.includes('submission'));
    await assert.rejects(f.cold().tablet.readResult(device.scope, link));
    assert.equal(f.state.submitted.length, 0);
  }
});

test('a cold worker needs exact answer redelivery after a delayed POST and cannot reopen an early hangup', async t => {
  for (const stopped of [false, true]) {
    const { f, init } = await beginHandoff(t);
    const peer = f.cold();
    let packet;
    const observations = [];
    f.state.pauseAnswer = async () => {
      packet = f.packet('answered', 100);
      observations.push(await peer.receive(packet));
      if (stopped) observations.push(await peer.receive(f.packet('hangup', 120, { hangup_cause: 'normal_clearing' })));
    };
    assert.equal(await f.app.telnyx.receive(init), stopped ? 'hold' : 'observed');
    assert.deepEqual(observations, stopped ? ['hold', 'hold'] : ['hold']);
    assert.equal(await peer.receive(packet), stopped ? 'hold' : 'observed');
    assert.equal(f.commands.filter(c => c.action === 'answer').length, 1);
    assert.equal(f.commands.filter(c => c.action === 'playback_start').length, stopped ? 0 : 1);
    assert.equal([...f.provider.rows.values()].some(r => r.KIND === 'answer_receipt'), !stopped);
  }
});

test('a cold worker holds the prior answer after a new business takes the tablet', async t => {
  const { f, init, device } = await beginHandoff(t);
  assert.equal(await f.app.telnyx.receive(init), 'observed');
  device.stop();
  f.state.at++;
  const { companyName, hours, services, serviceArea } = company('b');
  device.changeVisit({ companyName, hours, preset: 'drain', services, serviceArea, expiresAt: f.state.at + 900000 });
  const peer = f.cold();
  assert.equal(await peer.receive(f.packet('answered', 100)), 'hold');
  assert.equal(peer.rows('DemoVisits').length, 0);
  assert.deepEqual(f.commands.map(c => c.action), ['answer']);
});

test('a pre-playback hangup survives a lost reply and cold replay without reopening the answered leg', async t => {
  const { f, init } = await beginHandoff(t);
  assert.equal(await f.app.telnyx.receive(init), 'observed');
  const answer = f.packet('answered', 100);
  const stop = f.packet('hangup', 130, { hangup_cause: 'normal_clearing' });
  const peer = f.cold();
  const offset = f.provider.state.attempts.length;
  f.provider.state.lose = true;
  assert.equal(await peer.receive(stop), 'stopped');
  f.provider.state.lose = false;
  const terminal = worker => worker.rows('DemoVoiceSteps').filter(row => row.stage === 'call.hangup');
  const [stamp] = terminal(peer);
  assert.equal(JSON.parse(stamp.observation).at, NOW + 130);
  const saved = await f.provider.open().readProgress({ callKey: stamp.callKey, stage: 'hangup' });
  assert.ok(saved);
  for (const worker of [peer, f.cold()]) {
    assert.equal(await worker.receive(stop), 'replay');
    assert.deepEqual(terminal(worker), [stamp]);
    assert.deepEqual(await f.provider.open().readProgress({ callKey: stamp.callKey, stage: 'hangup' }), saved);
    assert.equal(worker.rows('DemoCalls').length, 0);
    empty({ rows: worker.rows, state: f.state });
  }
  assert.deepEqual(f.provider.state.attempts.slice(offset), ['call_stop', 'call_progress']);
  assert.equal([...f.provider.rows.values()].filter(r => r.KIND === 'call_stop').length, 1);
  assert.equal(await f.cold().receive(answer), 'hold');
  assert.deepEqual(f.commands.map(c => c.action), ['answer']);
});

test('a pre-playback hangup for another leg cannot close or release the answered leg', async t => {
  const { f, init } = await beginHandoff(t);
  assert.equal(await f.app.telnyx.receive(init), 'observed');
  const offset = f.provider.state.attempts.length;
  const wrong = f.packet('hangup', 90, { call_leg_id: 'other-leg', hangup_cause: 'normal_clearing' });
  assert.equal(await f.cold().receive(wrong), 'hold');
  assert.equal(f.provider.state.attempts.length, offset);
  assert.equal(await f.cold().receive(f.packet('answered', 100)), 'observed');
  assert.deepEqual(f.commands.map(c => c.action), ['answer', 'playback_start']);
});

test('blocked, conflicting and damaged pre-playback hangups stay held across restarts', async t => {
  for (const fault of ['blocked', 'conflict', 'damaged']) {
    const { f, init } = await beginHandoff(t);
    assert.equal(await f.app.telnyx.receive(init), 'observed');
    const [{ callKey }] = f.rows('DemoVoiceCalls');
    const original = f.packet('hangup', 130, { hangup_cause: 'normal_clearing' });
    const store = f.provider.open();
    if (fault === 'blocked') {
      await store.stopCall(callKey);
    } else {
      assert.equal(await f.cold().receive(original), 'stopped');
      const terminal = [...f.provider.rows.values()].at(-1);
      assert.equal(terminal.KIND, 'call_progress');
      if (fault === 'damaged') terminal.SEAL = '0'.repeat(64);
      else {
        const before = await store.readProgress({ callKey, stage: 'hangup' });
        const conflict = f.packet('hangup', 130, { hangup_cause: 'user_busy' });
        assert.equal(await f.cold().receive(conflict), 'hold');
        assert.deepEqual(await store.readProgress({ callKey, stage: 'hangup' }), before);
      }
    }
    const restarted = f.cold();
    assert.equal(await restarted.receive(original), 'hold', fault);
    if (fault === 'blocked') assert.equal(await store.readProgress({ callKey, stage: 'hangup' }), null);
    assert.equal(await f.cold().receive(f.packet('answered', 100)), 'hold');
    assert.deepEqual(f.commands.map(c => c.action), ['answer']);
    empty({ rows: restarted.rows, state: f.state });
  }
});

test('a cold worker cannot begin notice playback if the tablet stops during its command claim', async t => {
  const { f, init, device } = await beginHandoff(t);
  assert.equal(await f.app.telnyx.receive(init), 'observed');
  f.provider.state.pauseAction = 'playback_start';
  f.provider.state.pauseCommand = device.stop;
  assert.equal(await f.cold().receive(f.packet('answered', 100)), 'hold');
  assert.deepEqual(f.commands.map(c => c.action), ['answer', 'hangup']);
  empty(f);
});

test('only a fresh, matching, live call and original current approval can restore an answer', async t => {
  for (const fault of ['stopped', 'revoked', 'different setup', 'receipt', 'pair', 'wrong leg', 'wrong caller',
    'inactive', 'different active call', 'deadline', 'terminal', 'route']) {
    const { f, init, device, watch } = await beginHandoff(t);
    assert.equal(await f.app.telnyx.receive(init), 'observed');
    const edits = {};
    const fields = {};
    if (fault === 'stopped') device.stop();
    if (fault === 'revoked') device.state.authority.status = 'revoked';
    if (fault === 'different setup') edits.plans = [company('b')];
    if (fault === 'receipt') f.provider.state.hideKind = 'answer_receipt';
    if (fault === 'pair') f.provider.state.hideKind = 'reservation';
    if (fault === 'wrong leg') fields.call_leg_id = 'leg-other';
    if (fault === 'wrong caller') fields.from = '+12025550188';
    if (fault === 'inactive') watch.state.alive = false;
    if (fault === 'different active call') watch.leg.call_session_id = 'session-other';
    if (fault === 'deadline') f.state.at = NOW + 3010;
    if (fault === 'terminal') await f.app.telnyx.receive(f.hangup());
    if (fault === 'route') f.pin.recording = true;
    const peer = f.cold(edits);
    assert.equal(await peer.receive(f.packet('answered', 100, fields)), 'hold', fault);
    assert.equal(peer.rows('DemoVisits').length, 0, fault);
    assert.deepEqual(f.commands.map(c => c.action), ['answer'], fault);
  }
});

test('an answer claim without an acknowledged command never authorizes another worker', async t => {
  for (const fault of ['lost answer', 'missing receipt', 'stop before dispatch']) {
    const { f, device, init } = await beginHandoff(t);
    if (fault === 'lost answer') f.state.loseCommand = 'answer';
    if (fault === 'missing receipt') f.provider.state.rejectKind = 'answer_receipt';
    if (fault === 'stop before dispatch') {
      f.provider.state.pauseAction = 'reservation';
      f.provider.state.pauseCommand = device.stop;
    }
    assert.equal(await f.app.telnyx.receive(init), 'hold', fault);
    assert.equal(await f.cold().receive(f.packet('answered', 100)), 'hold');
    assert.ok(![...f.provider.rows.values()].some(r => r.KIND === 'answer_receipt'));
    assert.equal(f.commands.filter(c => c.action === 'answer').length, fault === 'stop before dispatch' ? 0 : 1);
    assert.equal(f.commands.filter(c => c.action === 'playback_start').length, 0);
    empty(f);
  }
});

test('a tablet stop during the last consent observation prevents AI start', async t => {
  const { f, device } = await beginHandoff(t);
  await f.notice();
  let reads = 0;
  f.state.pauseConsent = () => { if (++reads === 2) device.stop(); };
  assert.equal(await f.send('gather.ended', 6700, f.gathered()), 'hold');
  assert.equal(reads, 2);
  assert.deepEqual(f.commands.map(c => c.action), ['answer', 'playback_start', 'gather', 'hangup']);
  empty(f);
});

test('a changed keypad opening on the same receipt stops admission before assistant start', async t => {
  const { f } = await beginHandoff(t);
  await f.notice();
  let reads = 0;
  // Both times fall between the command and the lone press. The second
  // reading contradicts the first without changing the receipt reference.
  f.state.pauseConsent = () => { if (++reads === 2) f.consent.gatherOpenedAt = NOW + 5450; };
  const packet = f.packet('gather.ended', 6700, f.gathered());
  assert.equal(await f.app.telnyx.receive(packet), 'hold');
  assert.equal(reads, 2);
  f.consent.gatherOpenedAt = NOW + 5350;
  assert.equal(await f.cold().receive(packet), 'hold');
  assert.deepEqual(f.commands.map(c => c.action), ['answer', 'playback_start', 'gather', 'hangup']);
  assert.equal(f.provider.state.attempts.filter(kind => kind === 'admission').length, 1);
  empty(f);
});

test('a cold worker cannot settle a request with a changed keypad opening', async t => {
  const { f, next } = await separateWorkers(t);
  assert.equal(await f.cold().tool(f.tool()), 'waiting');
  await next(f.ended(), 'waiting');
  const reads = f.state.conversationReads.length;
  f.consent.gatherOpenedAt = NOW + 5450;
  await next(f.hangup(), 'hold');
  assert.equal(f.state.conversationReads.length, reads);
  assert.ok(!f.provider.state.attempts.includes('request'));
  assert.equal(f.state.submitted.length, 0);
});

async function pauseAssistantStart(f) {
  const worker = f.restart({ timeoutMs: 3000 });
  const start = Promise.withResolvers();
  const reply = Promise.withResolvers();
  f.state.pauseStart = () => { start.resolve(); return reply.promise; };
  const pending = worker.telnyx.receive(f.packet('gather.ended', 6700, f.gathered()));
  await start.promise;
  return async () => {
    reply.resolve();
    const result = await pending;
    f.stop(worker);
    return result;
  };
}

test('signed creation racing the start response binds one private index across workers and restarts', async t => {
  const f = await setup(t, false, monitor().settings);
  await f.notice();
  const peer = f.restart();
  const resume = await pauseAssistantStart(f);
  const packet = f.packet('conversation.created', 6800, { conversation_id: f.record.conversation,
    messages: [{ text: 'never index this' }] });
  const results = await Promise.all([f.app.telnyx.receive(packet), peer.telnyx.receive(packet)]);
  assert.equal(await resume(), 'started');
  assert.deepEqual(results, ['waiting', 'waiting']);
  const rows = f.rows('DemoVoiceSteps').filter(r => r.stage === 'conversation_lookup');
  assert.equal(rows.length, 1);
  for (const value of [f.record.session, f.record.leg, f.record.conversation, 'never index this',
    f.telnyx.callIndex.key.toString('base64url')]) assert.equal(JSON.stringify(rows).includes(value), false);
  f.stop(f.app);
  f.stop(peer);
  const restarted = f.restart();
  assert.equal(await restarted.telnyx.inspect(), 'watching');
  assert.equal(f.state.conversationReads.at(-1), '/v2/ai/conversations/conversation-a');
  assert.equal(f.commands.filter(c => c.action === 'ai_assistant_start').length, 1);
});

test('signed creation alone cannot extend the watchdog when the start acknowledgment stalls', async t => {
  const f = await setup(t, false, monitor().settings);
  await f.notice();
  const resume = await pauseAssistantStart(f);
  assert.equal(await f.send('conversation.created', 6800, { conversation_id: f.record.conversation }), 'waiting');
  f.state.at = NOW + 9800;
  const peer = f.restart();
  assert.equal(await peer.telnyx.inspect(), 'hold');
  assert.equal(await resume(), 'hold');
  assert.equal(f.commands.filter(c => c.action === 'hangup').length, 1);
  assert.equal(f.commands.filter(c => c.action === 'ai_assistant_start').length, 1);
  empty(f);
});

test('a changed key, altered index, missing hosted admission or changed consent prevents a conversation GET', async t => {
  for (const fault of ['key', 'ciphertext', 'admission', 'receipt', 'stale', 'call']) {
    const f = await setup(t, false, monitor().settings);
    await f.admit();
    if (fault === 'key') f.telnyx.callIndex.key = randomBytes(32);
    if (fault === 'ciphertext') {
      const db = new DatabaseSync(f.database);
      try {
        const old = f.rows('DemoVoiceSteps').find(row => row.stage === 'conversation_lookup').observation;
        const bytes = Buffer.from(old, 'base64url');
        bytes[bytes.length - 1] ^= 1;
        db.prepare("UPDATE DemoVoiceSteps SET observation=? WHERE stage='conversation_lookup'").run(bytes.toString('base64url'));
      } finally { db.close(); }
    }
    if (fault === 'admission') f.provider.state.hideKind = 'admission';
    if (fault === 'receipt') f.consent.receiptRef = 'different';
    if (fault === 'stale') f.consent.observedAt = NOW;
    if (fault === 'call') f.consent.callKey = 'call_' + 'f'.repeat(64);
    const peer = f.restart();
    assert.equal(await peer.telnyx.inspect(), 'hold', fault);
    assert.equal(f.state.conversationReads.length, 1, fault);
    assert.equal(f.commands.filter(c => c.action === 'hangup').length, 1, fault);
    empty(f);
  }
});

test('a conversation claimed by A cannot be looked up or committed for B', async t => {
  const f = await setup(t);
  await f.admit();
  await f.app.telnyx.receive(f.hangup());
  assert.equal((await f.post('close', 0, 'operations', f.app)).status, 303);
  assert.equal((await f.post('prepare', 0, 'operations', f.app)).status, 303);
  Object.assign(f.record, { session: 'session-b', leg: 'leg-b', start: NOW + 10000 });
  f.consent.receiptRef = 'receipt-b';
  for (const name of ['playbackStartedAt', 'playbackCompletedAt', 'gatherOpenedAt']) f.consent[name] += 10000;
  f.consent.digits[0].at += 10000;
  f.consent.digits[0].releasedAt += 10000;
  await f.notice();
  assert.equal(await f.send('gather.ended', 6700, f.gathered()), 'started');
  assert.equal(await f.send('conversation.created', 6800, { conversation_id: f.record.conversation }), 'hold');
  assert.equal(f.state.conversationReads.length, 1);
  for (const stage of ['conversation_lookup', 'call.conversation.created']) {
    assert.equal(f.rows('DemoVoiceSteps').filter(r => r.stage === stage).length, 1);
  }
  empty(f);
});

test('monitor requires the original signed identity and rejects partial lists or contradictory call status', async t => {
  const { settings, state, leg } = monitor();
  const f = await setup(t, false, settings);
  const inspect = f.app.telnyx.inspect;
  state.data = [];
  assert.equal(await inspect(), 'idle');
  state.data = [leg];
  assert.equal(await inspect(), 'hold');
  assert.equal(state.lookups, 0);
  await f.send('initiated', 10, f.initial);
  assert.equal(await inspect(), 'watching');
  f.state.at = NOW + 5000;
  for (const data of [[], [leg, leg], [{ ...leg, call_session_id: 'another' }],
    [{ ...leg, call_leg_id: 'other' }], [{ ...leg, call_control_id: 'wrong' }]]) {
    state.data = data;
    assert.equal(await inspect(), 'hold');
  }
  state.data = [leg];
  for (const meta of [{ next: '/more' }, { previous: '/previous' }, { total_items: 2 }, { total_pages: 2 }]) {
    state.meta = meta;
    assert.equal(await inspect(), 'hold');
  }
  state.meta = {};
  state.patch = { call_leg_id: 'wrong' };
  assert.equal(await inspect(), 'hold');
  state.patch = {};
  state.status = 503;
  assert.equal(await inspect(), 'hold');
  assert.deepEqual(f.commands.map(x => x.action), ['answer']);
  empty(f);
});

test('monitor contains stale pre-agent stages and shares the one hangup claim across restarts', async t => {
  const { settings, state } = monitor();
  const f = await setup(t, false, settings);
  await f.notice();
  f.state.at = NOW + 10400;
  f.state.loseCommand = 'hangup';
  const peer = f.restart();
  await Promise.all([peer.telnyx.inspect(), f.app.telnyx.inspect()]);
  assert.equal(await f.restart().telnyx.inspect(), 'hold');
  assert.equal(f.commands.filter(c => c.action === 'hangup').length, 1);
  assert.equal(await f.send('gather.ended', 6700, f.gathered()), 'hold');
  state.data = [];
  assert.equal(await peer.telnyx.inspect(), 'hold');
  assert.equal(await f.send('hangup', 10500, { hangup_cause: 'normal_clearing' }), 'stopped');
  assert.equal(await peer.telnyx.inspect(), 'idle');
  assert.ok(!f.commands.some(c => c.action === 'ai_assistant_start'));
  empty(f);
});

test('a removed visit can still be contained on the original verified leg after restart', async t => {
  const { settings } = monitor();
  const f = await setup(t, false, settings);
  await f.admit();
  const peer = f.restart({ plans: [company('b')] });
  assert.equal(await peer.telnyx.inspect(), 'hold');
  assert.equal(await peer.telnyx.inspect(), 'hold');
  assert.equal(f.commands.filter(c => c.action === 'hangup').length, 1);
  assert.equal(await f.app.telnyx.tool(f.tool()), 'hold');
  empty(f);
});

test('monitor stops an overdue, withdrawn or closed call and needs separate physical readback', async t => {
  for (const fault of ['withdraw', 'duration', 'close', 'route']) {
    const { settings, state } = monitor();
    const f = await setup(t, false, settings);
    await f.admit();
    assert.equal(await f.app.telnyx.inspect(), 'watching');
    if (fault === 'withdraw') f.state.conversationPatch = { consentStatus: 'withdrawn' };
    if (fault === 'duration') f.state.at = NOW + 30010;
    if (fault === 'close') await f.post('close', 0, 'operations', f.app);
    if (fault === 'route') f.pin.fallback = true;
    Object.defineProperty(state, 'alive', { get: () => !f.commands.some(c => c.action === 'hangup') });
    assert.equal(await f.app.telnyx.inspect(), 'disconnect_observed');
    assert.equal(await f.app.telnyx.inspect(), 'hold');
    assert.equal(f.commands.filter(c => c.action === 'hangup').length, 1);
    assert.equal(await f.app.telnyx.tool(f.tool()), 'hold');
    assert.doesNotMatch(JSON.stringify(f.rows('DemoVoiceSteps')), /v3:synthetic/);
    empty(f);
  }
});

test('signed Telnyx call to shared intake, Catalyst claims and send, independent Zoho Mail receipt on tablet', async t => {
  const f = await setup(t, true);
  assert.equal(await f.app.receive({}), 'hold');
  await f.admit();
  assert.deepEqual(f.commands.map(c => c.action), ['answer', 'playback_start', 'gather', 'ai_assistant_start']);
  assert.equal(f.commands[3].body.assistant.dynamic_variables.company_name, 'Harbor Plumbing');
  assert.equal(await f.app.telnyx.tool(f.tool()), 'waiting');
  assert.equal(await f.app.telnyx.receive(f.ended()), 'waiting');
  assert.equal(f.commands.at(-1).action, 'hangup');
  empty(f);
  assert.equal(await f.app.telnyx.receive(f.hangup()), 'created');
  assert.equal(f.state.submitted.length, 1);
  assert.ok(f.state.submitted[0].content.includes(finalNumber));
  assert.equal(f.rows('DemoNotifications')[0].status, 'accepted');
  assert.equal(f.rows('DemoNotifications')[0].inboxRef, null);
  f.state.arrived = f.state.at;
  const html = await (await f.get(f.result, 'operations', f.app)).text();
  assert.match(html, /Verified/);
  assert.ok(html.includes(finalNumber));
  assert.ok(f.rows('DemoNotifications')[0].inboxRef);
  assert.equal(f.rows('DemoNotifications')[0].officeRef, null);
  const metricsUrl = '/operations/analytics';
  const response = await f.get(metricsUrl, 'operations', f.app);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  const metrics = await response.json();
  assert.equal(metrics.aiDurationMs, 1900);
  assert.equal(metrics.connectedCalls, 1);
  assert.equal(metrics.serviceRequests, 1);
  assert.equal(metrics.inboxVerified, true);
  assert.equal(metrics.officeAcknowledged, false);
  assert.equal(metrics.billable, false);
  assert.equal(metrics.customerSyncAllowed, false);
  assert.doesNotMatch(JSON.stringify(metrics), /5550109|Alex|Harbor|00010|visitKey|callKey|inboxRef/);
  for (const role of ['other', 'operator']) assert.equal((await f.get(metricsUrl, role, f.app)).status, 404);
  assert.equal(f.state.submitted.length, 1);
  assert.deepEqual([...f.provider.rows.values()].map(r => r.KIND), ['answer', 'reservation',
    'playback_start', 'reservation', 'gather', 'reservation', 'admission', 'reservation',
    'ai_assistant_start', 'reservation', 'request', 'notification', 'submission', 'inbox']);
  assert.doesNotMatch(JSON.stringify(['DemoVoiceSteps', 'DemoEvents', 'DemoRequests'].map(f.rows)),
    /202\) 555-0107|private fixture|v3:synthetic|Bearer /);
});

test('no active line or fallback for bad caller, connection, stale route, wrong release or changed line', async t => {
  const f = await setup(t);
  for (const change of [{ from: '+12025550107' }, { to: '+12025550106' }, { direction: 'outgoing' },
    { connection_id: 'elsewhere' }]) assert.equal(await f.send('initiated', 10, { ...f.initial, ...change }), 'hold');
  for (const name of ['fallback', 'retention', 'autoAnswerAgent', 'crossCallMemory', 'recording', 'immutableRelease']) {
    f.pin[name] = !f.pin[name];
    assert.equal(await f.send('initiated', 10, f.initial), 'hold');
    f.pin[name] = !f.pin[name];
  }
  assert.equal(f.commands.length, 0);
  empty(f);
});

test('raw Fetch ingress separates operator, carrier and intake credentials and only acknowledges validated events', async t => {
  const f = await setup(t, true);
  function post(path, packet, extra = {}) {
    const headers = new Headers(packet.headers);
    headers.set('content-type', 'application/json');
    for (const [key, value] of Object.entries(extra)) headers.set(key, value);
    return f.app.handle(new Request(origin + path, { method: 'POST', headers, body: packet.body }));
  }
  const init = f.packet('initiated', 10, f.initial);
  assert.equal((await post('/admit', init, { cookie: '__Host-demo=' + f.tokens.operations })).status, 409);
  assert.equal((await post('/admit', { ...init, body: Buffer.concat([init.body, Buffer.from(' ')]) })).status, 409);
  assert.equal((await post('/final-intake', init)).status, 409);
  assert.equal((await post('/admit', { body: Buffer.alloc(256 * 1024 + 1) })).status, 409);
  assert.equal(f.commands.length, 0);
  await f.admit();
  assert.equal((await post('/admit', init)).status, 200);
  assert.equal(f.commands.filter(c => c.action === 'answer').length, 1);
  const unsigned = f.tool();
  unsigned.headers.delete('telnyx-signature-ed25519');
  assert.equal((await post('/final-intake', unsigned)).status, 409);
  const changed = f.tool();
  changed.body = Buffer.concat([changed.body, Buffer.from(' ')]);
  assert.equal((await post('/final-intake', changed)).status, 409);
  const stale = f.tool();
  const timestamp = String(Math.floor(f.state.at / 1000) - 301);
  stale.headers.set('telnyx-timestamp', timestamp);
  stale.headers.set('telnyx-signature-ed25519',
    sign(null, Buffer.concat([Buffer.from(timestamp + '|'), stale.body]), privateKey).toString('base64'));
  assert.equal((await post('/final-intake', stale)).status, 409);
  assert.equal((await post('/final-intake', f.tool({}, 'wrong'))).status, 409);
  assert.equal(f.rows('DemoVoiceSteps').some(row => row.stage === 'intake'), false);
  assert.equal((await post('/final-intake', f.tool())).status, 200);
  assert.equal((await post('/admit', f.ended())).status, 200);
  f.state.confirmationPending = true;
  const deferred = await post('/admit', f.hangup());
  assert.equal(deferred.status, 503);
  assert.deepEqual(await deferred.json(), { accepted: false });
  assert.equal(f.state.submitted.length, 0);
  f.state.confirmationPending = false;
  const response = await post('/admit', f.hangup());
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { accepted: true });
  assert.equal(f.state.submitted.length, 1);
});

test('mismatched template and a changed release after consent cannot deliver', async t => {
  const f = await setup(t);
  f.pin.templateDigest = 'f'.repeat(64);
  assert.equal(await f.send('initiated', 10, f.initial), 'hold');
  assert.equal(f.commands.length, 0);
  const g = await setup(t);
  await g.admit();
  await g.app.telnyx.tool(g.tool());
  await g.app.telnyx.receive(g.ended());
  g.pin.model = 'moonshotai/Kimi-K2.6';
  assert.equal(await g.app.telnyx.receive(g.hangup()), 'hold');
  assert.equal(g.state.submitted.length, 0);
});

test('early digits and incomplete playback close the owned call before AI', async t => {
  for (const invalid of [['dtmf.received', 210, { digit: '1' }],
    ['playback.ended', 5199, { media_name: noticeMediaName, status: 'completed', overlay: false }],
    ['playback.ended', 5300, { media_name: noticeMediaName, status: 'completed', overlay: true }],
    ['playback.ended', 5300, { media_name: noticeMediaName, status: 'completed' }],
    ['playback.ended', 5300, { media_name: 'other', status: 'completed', overlay: false }]]) {
    const f = await setup(t);
    await f.start();
    assert.equal(await f.send(...invalid), 'hold');
    assert.deepEqual(f.commands.map(c => c.action), ['answer', 'playback_start', 'hangup']);
    empty(f);
  }
});

test('wrong, missing, repeated, held and buffered keys and expired authority never start AI', async t => {
  for (const patch of [{ digits: '2' }, { digits: '11' }, { digits: '' }, { gather_id: 'wrong' },
    { proof: { buffered: true } }, { proof: { held: true } }, { proof: { at: NOW + 5300 } },
    { expired: true }, { revoked: true }]) {
    const f = await setup(t);
    await f.notice();
    const { proof, expired, revoked, ...fields } = patch;
    if (proof) Object.assign(f.consent.digits[0], proof);
    if (expired) f.state.at = NOW + 120000;
    if (revoked) f.pin.status = 'withdrawn';
    assert.equal(await f.send('gather.ended', 6700, { ...f.gathered(), ...fields }), 'hold');
    assert.ok(!f.commands.some(c => c.action === 'ai_assistant_start'));
    empty(f);
  }
});

test('a single 1 in the gather summary cannot override incomplete or conflicting keypad evidence', async t => {
  // A provider can summarize a gather with just the accepted digit. Keep
  // the independently observed press history separate from that summary.
  for (const scenario of ['21', '11', '1#', 'incomplete', 'timeout', 'invalid']) {
    const f = await setup(t);
    await f.notice();
    const summary = f.gathered();
    const [press] = f.consent.digits;
    if (scenario === 'incomplete') f.consent.fullHistory = false;
    else if (scenario === 'timeout' || scenario === 'invalid') summary.status = scenario;
    else if (scenario === '21') {
      f.consent.digits.unshift({ ...press, digit: '2', at: NOW + 5400, releasedAt: NOW + 5450 });
    } else {
      f.consent.digits.push({ ...press, digit: scenario[1], at: NOW + 5700, releasedAt: NOW + 5800 });
    }
    assert.equal(await f.send('gather.ended', 6700, summary), 'hold', scenario);
    assert.deepEqual(f.commands.map(c => c.action), ['answer', 'playback_start', 'gather', 'hangup'], scenario);
    assert.ok(!f.provider.state.attempts.includes('admission'), scenario);
    empty(f);
  }
});

test('a refused digit survives restart even when a later gather reports only a valid 1', async t => {
  const f = await setup(t);
  await f.notice();
  assert.equal(await f.send('dtmf.received', 5400, { digit: '2' }), 'hold');
  const peer = f.restart();
  assert.equal(await peer.telnyx.receive(f.packet('gather.ended', 6700, f.gathered())), 'hold');
  assert.deepEqual(f.commands.map(c => c.action), ['answer', 'playback_start', 'gather', 'hangup']);
  assert.ok(!f.provider.state.attempts.includes('admission'));
  empty(f);
});

test('two workers, hangup first, late intake, ambiguous mail and restart never duplicate the effect', async t => {
  const f = await setup(t, true);
  await f.notice();
  const other = f.restart();
  const gather = f.packet('gather.ended', 6700, f.gathered());
  await Promise.all([f.app.telnyx.receive(gather), other.telnyx.receive(gather)]);
  assert.equal(f.commands.filter(c => c.action === 'ai_assistant_start').length, 1);
  await f.send('conversation.created', 6800, { conversation_id: f.record.conversation });
  assert.equal(await other.telnyx.receive(f.hangup()), 'waiting');
  assert.equal(await f.app.telnyx.receive(f.ended()), 'waiting');
  f.state.lost = true;
  await Promise.all([f.app.telnyx.tool(f.tool()), other.telnyx.tool(f.tool())]);
  assert.equal(f.rows('DemoNotifications')[0].status, 'uncertain');
  const peer = f.restart();
  f.state.arrived = f.state.at;
  await peer.telnyx.receive(f.hangup());
  await peer.telnyx.tool(f.tool());
  await f.get(f.result, 'operations', peer);
  assert.equal(f.rows('DemoRequests').length, 1);
  assert.equal(f.state.submitted.length, 1);
  assert.ok(f.rows('DemoNotifications')[0].inboxRef);
});

test('reject untrusted intake, wrong callback, mismatched conversation and template drift', async t => {
  const f = await setup(t);
  await f.admit();
  for (const tool of [f.tool({}, 'wrong'), f.tool({ visit_ref: '0'.repeat(64) }),
    f.tool({ transcript: 'never save this' }),
    f.tool({ callback_confirmed: 'false' }), f.tool({ requested_action: 'dispatch' }), f.tool({ zip: '00012' })]) {
    assert.equal(await f.app.telnyx.tool(tool), 'hold');
  }
  assert.equal(await f.app.telnyx.tool(f.tool({ callback_number: '+12025550107' })), 'waiting');
  await f.app.telnyx.receive(f.hangup());
  assert.equal(await f.app.telnyx.receive(f.ended()), 'hold');
  empty(f);
  for (const patch of [{ assistantVersionId: 'other' }, { conversationId: 'other' }, { consentStatus: 'withdrawn' }]) {
    const g = await setup(t);
    await g.admit();
    g.state.conversationPatch = patch;
    await g.app.telnyx.tool(g.tool());
    await g.app.telnyx.receive(g.ended());
    assert.equal(await g.app.telnyx.receive(g.hangup()), 'hold');
    empty(g);
  }
});

test('A settles privately while B owns the line, with no exposure or send to B', async t => {
  const f = await setup(t);
  await f.admit();
  await f.app.telnyx.receive(f.hangup());
  assert.equal((await f.post('close', 0, 'operations', f.app)).status, 303);
  const b = await f.post('prepare', 0, 'operations', f.app);
  assert.equal(b.status, 303);
  await f.app.telnyx.receive(f.ended());
  assert.equal(await f.app.telnyx.tool(f.tool()), 'private_settlement');
  const html = await (await f.get(b.headers.get('location'), 'operations', f.app)).text();
  assert.match(html, /Pine &amp; Vale/);
  assert.doesNotMatch(html, /Harbor|Alex Sample/);
  assert.equal(f.state.submitted.length, 0);
});

test('two completed visits reuse the assistant and line with isolated facts, claims and views', async t => {
  const f = await setup(t);
  const { telnyx } = f.app;
  await f.admit();
  await telnyx.tool(f.tool());
  await telnyx.receive(f.ended());
  const late = f.hangup();
  assert.equal(await telnyx.receive(late), 'created');
  assert.equal((await f.post('close', 0, 'operations', f.app)).status, 303);
  const b = await f.post('prepare', 0, 'operations', f.app);
  assert.equal(b.status, 303);
  Object.assign(f.record, { session: 'session-b', leg: 'leg-b', conversation: 'conversation-b', start: NOW + 10000 });
  f.consent.receiptRef = 'receipt-b';
  for (const name of ['playbackStartedAt', 'playbackCompletedAt', 'gatherOpenedAt']) f.consent[name] += 10000;
  f.consent.digits[0].at += 10000;
  f.consent.digits[0].releasedAt += 10000;
  f.state.confirmed = '+12025550106';
  await f.admit();
  assert.equal(await telnyx.receive(late), 'replay');
  const agents = f.commands.filter(c => c.action === 'ai_assistant_start').map(c => c.body.assistant);
  assert.deepEqual(agents.map(a => a.id), [assistantId, assistantId]);
  for (const [index, id] of ['a', 'b'].entries()) {
    const { companyName, services, hours, serviceArea } = company(id);
    const { visit_ref, ...personalization } = agents[index].dynamic_variables;
    assert.match(visit_ref, /^[a-f0-9]{64}$/);
    assert.deepEqual(personalization, { company_name: companyName, services: services.join(', '),
      business_hours: hours, service_area: serviceArea.join(', '), trade: 'plumbing' });
  }
  assert.notEqual(agents[1].dynamic_variables.visit_ref, agents[0].dynamic_variables.visit_ref);
  const corrected = { caller_name: 'Casey Example', callback_number: f.state.confirmed,
    service_address: '10 Fiction Lane 00012', zip: '00012', issue: 'Small drip', summary: 'Water heater is dripping' };
  for (const service of ['water heaters', 'Water Heaters']) {
    assert.equal(await telnyx.tool(f.tool({ ...corrected, service })), 'waiting');
  }
  await telnyx.receive(f.ended());
  assert.equal(await telnyx.receive(f.hangup()), 'created');
  assert.equal(f.rows('DemoRequests').length, 2);
  assert.equal(f.state.submitted.length, 2);
  assert.notEqual(f.state.submitted[0].operationKey, f.state.submitted[1].operationKey);
  const html = await (await f.get(b.headers.get('location'), 'operations', f.app)).text();
  for (const view of [html, f.state.submitted[1].message.content]) {
    assert.match(view, /Casey Example/);
    assert.match(view, /Water heaters/);
    assert.ok(view.includes(f.state.confirmed));
    assert.doesNotMatch(view, /Harbor|Alex Sample|Drains|5550109/);
  }
  assert.notEqual((await f.get(f.result, 'operations', f.app)).status, 200);
});

test('a conflicting final confirmation stays held even when the tool is the last input', async t => {
  const f = await setup(t);
  await f.admit();
  await f.app.telnyx.receive(f.ended());
  await f.app.telnyx.receive(f.hangup());
  f.state.confirmed = '+12025550106';
  assert.equal(await f.app.telnyx.tool(f.tool()), 'hold');
  f.state.confirmed = finalNumber;
  assert.equal(await f.restart().telnyx.tool(f.tool()), 'hold');
  empty(f);
});

test('conversation call references must agree with the signed leg before the first index write', async t => {
  for (const metadataPatch of [{ call_control_id: 'v3:synthetic-other' }, { call_control_id: null },
    { call_leg_id: 'leg-b' }, { call_session_id: 'session-b' }]) {
    const f = await setup(t);
    await f.notice();
    assert.equal(await f.send('gather.ended', 6700, f.gathered()), 'started');
    f.state.metadataPatch = metadataPatch;
    assert.equal(await f.send('conversation.created', 6800, { conversation_id: f.record.conversation }), 'hold');
    assert.ok(!f.rows('DemoVoiceSteps').some(row => row.stage === 'conversation_lookup'));
    empty(f);
  }
});

test('a recovered conversation rejects a different control handle even with valid version evidence', async t => {
  for (const changed of [true, false]) {
    const f = await setup(t);
    const original = 'v3:synthetic-' + f.record.leg;
    f.state.metadataPatch = { call_control_id: original, call_session_id: f.record.session,
      call_leg_id: f.record.leg, assistant_version_id: assistantVersionId };
    await f.admit();
    assert.equal(await f.app.telnyx.tool(f.tool()), 'waiting');
    await f.app.telnyx.receive(f.ended());
    f.stop(f.app);
    if (changed) f.state.metadataPatch.call_control_id = 'v3:synthetic-other';
    const worker = f.restart();
    assert.equal(await worker.telnyx.receive(f.hangup()), changed ? 'hold' : 'created');
    assert.equal(f.rows('DemoRequests').length, changed ? 0 : 1);
    assert.equal(f.state.submitted.length, changed ? 0 : 1);
    assert.ok(!JSON.stringify(f.rows('DemoVoiceSteps')).includes(original));
  }
});

test('signed terminal model must agree with the reviewed assistant even after hangup', async t => {
  for (const used of [model, 'other/model', '']) {
    const f = await setup(t);
    await f.admit();
    await f.app.telnyx.tool(f.tool());
    const end = f.packet('conversation.ended', 9000,
      { assistant_id: assistantId, conversation_id: f.record.conversation, llm_model: used });
    await f.app.telnyx.receive(f.hangup());
    assert.equal(await f.app.telnyx.receive(end), used === model ? 'created' : 'hold');
    if (used !== model) {
      assert.equal(await f.app.telnyx.receive(f.ended()), 'hold');
      empty(f);
    }
  }
});

test('metadata cannot certify the per-call version, ownership or measured AI usage', async t => {
  for (const patch of [{ missingProof: true }, { doubleProof: true },
    { metadataPatch: { assistant_version_id: undefined } }, { metadataPatch: { assistant_version_id: null } },
    { metadataPatch: { assistant_version_id: 'other' } }, { conversationPatch: { aiDurationMs: 0 } },
    { conversationPatch: { callKey: 'call_' + 'f'.repeat(64) } }]) {
    const f = await setup(t);
    await f.admit();
    await f.app.telnyx.tool(f.tool());
    await f.app.telnyx.receive(f.ended());
    Object.assign(f.state, { metadataPatch: { assistant_version_id: assistantVersionId, duration_ms: 1900 } }, patch);
    assert.equal(await f.app.telnyx.receive(f.hangup()), 'hold');
    assert.ok(f.state.conversationReads.every(path => path === '/v2/ai/conversations/conversation-a'));
    empty(f);
  }
});

test('a second press before gather completion contradicts the independent receipt', async t => {
  const f = await setup(t);
  await f.notice();
  await f.send('dtmf.received', 5700, { digit: '1' });
  assert.equal(await f.send('gather.ended', 6700, f.gathered()), 'hold');
  assert.ok(!f.commands.some(c => c.action === 'ai_assistant_start'));
  empty(f);
});

test('Catalyst sole winner and independent readback survive lost insert replies and reject conflicts', async () => {
  const c = cloud();
  const key = 'a'.repeat(64);
  const binding = 'b'.repeat(64);
  assert.throws(() => createCatalystEffects({ ...c.options, environment: 'production' }));
  assert.throws(() => createCatalystEffects({ ...c.options, auditor: c.options.writer.app }));
  assert.throws(() => createCatalystEffects({ ...c.options,
    writer: { ...c.options.writer, projectId: '999' } }));
  c.state.lose = true;
  const input = { operationKey: key, payloadDigest: binding, report: '{"issue":"test"}', messageKey: key };
  const claim = () => c.open().claimNotification(input);
  await assert.rejects(claim());
  assert.equal(c.rows.size, 0);
  await c.store.commit('request', key, binding, input.report);
  await assert.rejects(c.store.claimNotification({ ...input, report: '{"issue":"different"}' }));
  assert.equal(c.rows.size, 1);
  const contenders = await Promise.all([claim(), claim()]);
  assert.equal(contenders.filter(c => c === null).length, 1);
  const authorize = contenders.find(Boolean);
  const results = await Promise.allSettled([authorize(), authorize()]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(await claim(), null);
  assert.equal(await c.store.verifyNotification(input), results.find(r => r.status === 'fulfilled').value);
  await assert.rejects(c.store.claimNotification({ ...input, messageKey: binding }));
  await assert.rejects(c.store.verifyNotification({ ...input, payloadDigest: key }));
  const grant = { provider: 'telnyx', callKey: 'call_' + '1'.repeat(64), admissionKey: binding,
    carrierLegRef: '2'.repeat(64), consentReceiptRef: '3'.repeat(64) };
  assert.equal(await c.store.commit('admission', key, binding, null, grant), true);
  const before = c.rows.size;
  await c.store.verify('admission', key, binding, null, grant);
  await assert.rejects(c.store.verify('admission', key, binding, null, { ...grant, carrierLegRef: key }));
  assert.equal(c.rows.size, before);
  await assert.rejects(c.store.commit('admission', 'f'.repeat(64), binding, null, grant));
  await assert.rejects(c.store.commit('notification', key, 'c'.repeat(64)));
  c.state.mismatch = true;
  await assert.rejects(claim());
  c.state.hide = true;
  await assert.rejects(claim());
});

test('a missing, replaced or mismatched request cannot support a paired notification read', async () => {
  const c = cloud();
  const operationKey = 'a'.repeat(64);
  const payloadDigest = 'b'.repeat(64);
  const report = '{"issue":"test"}';
  const input = { operationKey, payloadDigest, report, messageKey: 'c'.repeat(64) };
  await c.store.commit('request', operationKey, payloadDigest, report);
  const authorize = await c.store.claimNotification(input);
  const winner = await authorize();
  const [request, notification] = c.rows.values();
  const read = () => c.open().verifyNotification(input);
  for (const [row, change] of [[request, { ROWID: '97' }], [request, { ROWID: notification.ROWID }],
    [request, { SEAL: payloadDigest }], [notification, { BINDING: payloadDigest }],
    [notification, { SEAL: request.SEAL }], [notification, { OPERATION_KEY: request.OPERATION_KEY }]]) {
    c.rows.set(row.OPERATION_KEY, { ...row, ...change });
    const before = c.state.reads;
    await assert.rejects(read());
    assert.equal(c.state.reads - before, 1);
    c.rows.set(row.OPERATION_KEY, row);
  }
  for (const kind of ['request', 'notification']) {
    c.state.hideKind = kind;
    await assert.rejects(read());
  }
  delete c.state.hideKind;
  await assert.rejects(c.open().verifyNotification({ ...input, messageKey: payloadDigest }));
  assert.equal(await read(), winner);
  assert.equal(c.rows.size, 2);
  await assert.rejects(authorize());
});

test('a cancellation between receipt commit and scheduled insert starts no write or fallback read', async () => {
  const c = cloud();
  for (const kind of ['inbox', 'office']) {
    const stop = new AbortController();
    const evidence = kind === 'office' ? { officeRef: 'staff-proof' } : null;
    const pending = c.store.commit(kind, 'a'.repeat(64), 'b'.repeat(64), null, evidence, false, stop.signal);
    stop.abort();
    await assert.rejects(pending, { name: 'AbortError' });
  }
  assert.equal(c.rows.size, 0);
  assert.equal(c.state.reads, 0);
});

test('a stop during the final notification read prevents dispatch even after restart', async t => {
  const f = await setup(t, true);
  const { tablet, stop, scope, visitKey } = await linkedTablet(f);
  await tablet.bind(scope, visitKey);
  await f.admit();
  await f.app.telnyx.tool(f.tool());
  await f.app.telnyx.receive(f.ended());
  let reads = 0;
  f.provider.state.onNotificationRead = () => { if (++reads === 2) stop(); };
  assert.equal(await f.app.telnyx.receive(f.hangup()), 'hold');
  assert.equal(reads, 2);
  await f.restart().telnyx.receive(f.hangup());
  assert.equal(f.state.submitted.length, 0);
  assert.ok(![...f.provider.rows.values()].some(r => r.KIND === 'submission'));
});

test('a replacement claim cannot inherit acceptance and a missing claim cannot rearm dispatch', async t => {
  const f = await setup(t, true);
  const { tablet, page, scope, visitKey } = await linkedTablet(f);
  await tablet.bind(scope, visitKey);
  await f.admit();
  await f.app.telnyx.tool(f.tool());
  await f.app.telnyx.receive(f.ended());
  assert.equal(await f.app.telnyx.receive(f.hangup()), 'created');
  const find = kind => [...f.provider.rows.values()].find(r => r.KIND === kind);
  const claim = find('notification');
  claim.ROWID = '999';
  assert.match((await page('/request')).body, /verification on hold/);
  assert.equal(await f.restart().telnyx.receive(f.hangup()), 'hold');
  f.provider.rows.delete(claim.OPERATION_KEY);
  const input = { operationKey: f.rows('DemoNotifications')[0].operationKey, payloadDigest: find('request').BINDING,
    report: find('request').CONTENT, messageKey: claim.BINDING };
  await assert.rejects(f.provider.open().claimNotification(input));
  assert.equal(find('notification'), undefined);
  assert.equal(f.state.submitted.length, 1);
});

test('two independent workers cannot attribute one office event to different requests', async () => {
  const c = cloud();
  const evidence = { officeRef: 'one-independent-ack' };
  const inputs = ['a', 'b'].map(k => ['office', k.repeat(64), k.repeat(64), null, evidence]);
  const outcomes = await Promise.allSettled(inputs.map(args => c.open().commit(...args)));
  assert.equal(outcomes.filter(r => r.status === 'fulfilled' && r.value === true).length, 1);
  const winner = outcomes.findIndex(r => r.status === 'fulfilled');
  assert.equal(outcomes[1 - winner].status, 'rejected');
  await c.open().verify(...inputs[winner]);
  await assert.rejects(c.open().verify(...inputs[1 - winner]));
  const args = inputs[winner].slice(0, 4);
  await assert.rejects(c.open().verify(...args, { officeRef: 'different' }));
  await assert.rejects(c.open().commit(...args));
  assert.equal(c.rows.size, 1);
  assert.doesNotMatch(JSON.stringify([...c.rows.values()]), /one-independent-ack/);
});

test('stored receipt progress prevents stale workers from spending a check before a fresh restore', async () => {
  for (const stage of ['mail_inbox', 'mail_office']) {
    const c = cloud();
    const row = { operationKey: 'a'.repeat(64), payloadDigest: 'b'.repeat(64), claimed: NOW,
      report: '{"issue":"test"}', messageKey: 'c'.repeat(64), callKey: 'call_' + 'd'.repeat(64) };
    await c.store.commit('request', row.operationKey, row.payloadDigest, row.report);
    const winner = await (await c.store.claimNotification(row))();
    const peer = c.open();
    await c.store.recordProgress({ callKey: row.callKey, stage, content: randomBytes(40).toString('base64url') });
    assert.deepEqual(await peer.reserveInboxCheck(row, winner, () => NOW), { closed: true });
    assert.equal([...c.rows.values()].some(r => r.KIND === 'inbox_check'), false);
  }
});

test('one notification permits at most twelve spaced reservations across restarts and holds damaged history', async () => {
  const c = cloud();
  const row = { operationKey: 'd'.repeat(64), payloadDigest: 'b'.repeat(64),
    report: '{"issue":"test"}', messageKey: 'c'.repeat(64), callKey: 'call_' + 'a'.repeat(64), claimed: NOW };
  await c.store.commit('request', row.operationKey, row.payloadDigest, row.report);
  const authorize = await c.store.claimNotification(row);
  const winner = await authorize();
  let at = NOW;
  const attempt = (input = row, ref = winner) => c.open().reserveInboxCheck(input, ref, () => at);
  const closed = () => c.open().readInboxClosed(row, winner, () => at);
  const history = () => [...c.rows.values()].filter(record => record.KIND === 'inbox_check');
  let edge = NOW + 60_000;
  assert.equal(await c.open().readInboxClosed(row, winner, () => edge++), true);
  assert.equal(history().length, 0);
  for (let i = 0; i < 12; i++) {
    const slot = await attempt();
    assert.deepEqual(slot, { at, until: at + 300, closed: i === 11 });
    assert.equal(history().length, i + 1);
    if (i < 11) {
      at += 5299;
      assert.equal(await attempt(), null);
      at++;
    }
  }
  at = NOW + 60_000;
  assert.equal(await closed(), true);
  assert.deepEqual(await attempt(), { closed: true });
  assert.equal(history().length, 12);
  await assert.rejects(attempt({ ...row, claimed: NOW + 1 }));
  await assert.rejects(attempt({ ...row, messageKey: 'e'.repeat(64) }));
  await assert.rejects(attempt(row, 'f'.repeat(64)));
  const [first, second] = history();
  for (const invalid of [[second], [first, first], [first, { ...second, ROWID: first.ROWID }],
    [{ ...first, CONTENT: '{}' }], [{ ...first, SEAL: '0'.repeat(64) }],
    [{ ...first, ROWID: '999' }, second], [...history(), first]]) {
    c.state.history = invalid;
    await assert.rejects(closed());
    await assert.rejects(attempt());
  }
  c.state.history = [];
  assert.equal(await attempt(), null); // A hidden history cannot recreate slot zero.
  delete c.state.history;
  c.state.historyUnavailable = true;
  await assert.rejects(attempt());
  assert.equal(history().length, 12);
  // Even a single surviving check blocks dispatch after a damaged restore.
  for (const [key, entry] of c.rows) {
    if (entry.KIND !== 'request' && entry !== second) c.rows.delete(key);
  }
  await assert.rejects(c.open().claimNotification(row));
  assert.equal(c.rows.size, 2);
});

test('independent outcome records or an unavailable outcome audit block a fresh send claim', async () => {
  for (const kind of ['inbox', 'office', 'unavailable']) {
    const c = cloud();
    const input = { operationKey: 'd'.repeat(64), payloadDigest: 'b'.repeat(64),
      report: '{"issue":"test"}', messageKey: 'c'.repeat(64) };
    await c.store.commit('request', input.operationKey, input.payloadDigest, input.report);
    if (kind === 'unavailable') c.state.outcomesUnavailable = true;
    else await c.store.commit(kind, input.operationKey, input.messageKey, null,
      kind === 'office' ? { officeRef: 'existing-office-record' } : null);
    await assert.rejects(c.open().claimNotification(input));
    assert.ok(![...c.rows.values()].some(r => r.KIND === 'notification'));
  }
});

test('changed, missing or replaced rows consume the sole authorization before dispatch', async () => {
  for (const kind of ['request', 'notification']) {
    for (const change of ['ROWID', 'OWNER', 'hidden']) {
      const c = cloud();
      const input = { operationKey: 'a'.repeat(64), payloadDigest: 'b'.repeat(64),
        report: '{"issue":"test"}', messageKey: 'c'.repeat(64) };
      await c.store.commit('request', input.operationKey, input.payloadDigest, input.report);
      const authorize = await c.store.claimNotification(input);
      const row = [...c.rows.values()].find(r => r.KIND === kind);
      const original = { ...row };
      if (change === 'hidden') c.state.hideKind = kind;
      else row[change] = '90';
      await assert.rejects(authorize());
      Object.assign(row, original);
      c.state.hideKind = undefined;
      await assert.rejects(authorize());
      assert.equal(await c.open().claimNotification(input), null);
      assert.equal(c.rows.size, 2);
    }
  }
});

test('an independent notification loser cannot occupy the winner’s submission slot', async t => {
  const f = await setup(t, true);
  await f.admit();
  await f.app.telnyx.tool(f.tool());
  await f.app.telnyx.receive(f.ended());
  const winner = f.provider.open();
  let authorize;
  const effects = { ...f.provider.store, async claimNotification(input) {
    authorize = await winner.claimNotification(input);
    return f.provider.store.claimNotification(input);
  } };
  const peer = f.restart({ telnyx: { ...f.telnyx, effects } });
  assert.equal(await peer.telnyx.receive(f.hangup()), 'created');
  assert.equal(f.rows('DemoNotifications')[0].status, 'pending');
  assert.equal(await f.restart().telnyx.receive(f.hangup()), 'replay');
  assert.equal(f.state.submitted.length, 0);
  assert.ok(![...f.provider.rows.values()].some(r => r.KIND === 'submission'));
  await authorize();
  assert.equal(await winner.commit('submission', f.rows('DemoNotifications')[0].operationKey,
    'c'.repeat(64)), true);
});

test('unreadable notification ownership never produces a submission or a resend', async t => {
  const f = await setup(t, true);
  await f.admit();
  await f.app.telnyx.tool(f.tool());
  await f.app.telnyx.receive(f.ended());
  f.provider.state.hideKind = 'notification';
  assert.equal(await f.app.telnyx.receive(f.hangup()), 'hold');
  assert.equal(f.rows('DemoNotifications')[0].status, 'pending');
  assert.equal(await f.restart().telnyx.receive(f.hangup()), 'hold');
  f.provider.state.hideKind = undefined;
  assert.equal(await f.restart().telnyx.receive(f.hangup()), 'replay');
  assert.equal(f.state.submitted.length, 0);
  assert.ok(![...f.provider.rows.values()].some(r => r.KIND === 'submission'));
});

test('two command writers share one durable winner per visit, physical leg and call across restarts', async () => {
  const c = cloud();
  c.state.lose = true;
  const claim = { action: 'answer', visitKey: '1'.repeat(64), callKey: 'call_' + '2'.repeat(64),
    legRef: '3'.repeat(64), binding: '4'.repeat(64) };
  const retry = patch => c.open().claimCommand({ ...claim, ...patch });
  const winners = await Promise.all([c.store.claimCommand(claim), retry()]);
  assert.equal(winners.filter(Boolean).length, 1);
  assert.equal(winners.find(Boolean), [...c.rows.values()][0].OWNER);
  assert.equal(await retry(), null);
  await assert.rejects(retry({ binding: '5'.repeat(64) }));
  await assert.rejects(retry({ visitKey: '6'.repeat(64), callKey: 'call_' + '7'.repeat(64) }));
  await assert.rejects(retry({ visitKey: '6'.repeat(64), legRef: '7'.repeat(64) }));
  await assert.rejects(retry({ action: 'transfer' }));
  // One complete pair and a permanently held primary from the reused leg.
  assert.equal(c.rows.size, 3);
});

test('a partial admission is spent, and a restart cannot fill in a missing reservation', async () => {
  const c = cloud();
  const binding = 'b'.repeat(64);
  const args = ['admission', 'a'.repeat(64), binding, null, { provider: 'telnyx',
    callKey: 'call_' + '1'.repeat(64), admissionKey: binding, carrierLegRef: '2'.repeat(64),
    consentReceiptRef: '3'.repeat(64) }];
  c.state.rejectKind = 'reservation';
  await assert.rejects(c.store.commit(...args));
  c.state.rejectKind = null;
  const restarted = c.open();
  assert.equal(await restarted.commit(...args), false);
  await assert.rejects(restarted.verify(...args));
  assert.equal(c.rows.size, 1);
});

test('distinct visits cannot reuse either a leg or a consent receipt across owners', async () => {
  for (const field of ['carrierLegRef', 'consentReceiptRef']) {
    const c = cloud();
    const binding = 'b'.repeat(64);
    const claim = (key, digit) => ['admission', key.repeat(64), binding, null, { provider: 'telnyx',
      callKey: 'call_' + digit.repeat(64), admissionKey: binding, carrierLegRef: digit.repeat(64),
      consentReceiptRef: digit.repeat(64), [field]: 'e'.repeat(64) }];
    const a = claim('a', '1');
    const b = claim('c', '2');
    const outcomes = await Promise.allSettled([c.store.commit(...a), c.open().commit(...b)]);
    assert.equal(outcomes.filter(r => r.value === true).length, 1);
    const [winner, held] = outcomes[0].value ? [a, b] : [b, a];
    await c.store.verify(...winner);
    await assert.rejects(c.store.verify(...held));
    assert.equal(c.rows.size, 3);
  }
});

test('provider command IDs match the independently verified claims even after every insert reply is lost', async t => {
  const f = await setup(t);
  f.provider.state.lose = true;
  await f.admit();
  for (const { action, body } of f.commands) {
    const entries = [...f.provider.rows.values()].filter(row => row.KIND === action);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].OWNER, body.command_id);
    assert.equal(entries[0].CONTENT, entries[0].BINDING);
    assert.doesNotMatch(JSON.stringify(entries), /Harbor|synthetic-leg|session-a|notice-1/);
  }
  assert.equal(f.commands.length, 4);
});

test('an unreadable command reservation consumes the attempt without dispatch or redelivery', async t => {
  const f = await setup(t);
  f.provider.state.hideKind = 'answer';
  const packet = f.packet('initiated', 10, f.initial);
  assert.equal(await f.app.telnyx.receive(packet), 'hold');
  f.provider.state.hideKind = null;
  assert.equal(await f.restart().telnyx.receive(packet), 'replay');
  assert.deepEqual(f.commands.map(c => c.action), ['hangup']);
  assert.equal(f.provider.rows.size, 1);
  empty(f);
});

test('expiry, route drift or consent withdrawal during command ownership prevent AI dispatch', async t => {
  for (const change of ['expired', 'drift', 'revoked']) {
    const f = await setup(t);
    await f.notice();
    const entered = Promise.withResolvers();
    const resume = Promise.withResolvers();
    f.provider.state.pauseAction = 'ai_assistant_start';
    f.provider.state.pauseCommand = () => { entered.resolve(); return resume.promise; };
    const pending = f.send('gather.ended', 6700, f.gathered());
    await entered.promise;
    if (change === 'expired') f.state.at = NOW + 120000;
    if (change === 'drift') f.pin.recording = true;
    if (change === 'revoked') f.consent.status = 'revoked';
    resume.resolve();
    assert.equal(await pending, 'hold');
    assert.deepEqual(f.commands.map(c => c.action), ['answer', 'playback_start', 'gather', 'hangup']);
    assert.equal([...f.provider.rows.values()].filter(r => r.KIND === 'ai_assistant_start').length, 1);
    empty(f);
  }
});

test('terminal redelivery closes a pending read after restart without a second provider action', async t => {
  const f = await setup(t);
  await f.admit();
  await f.app.telnyx.tool(f.tool());
  await f.app.telnyx.receive(f.ended());
  f.state.confirmationPending = true;
  assert.equal(await f.app.telnyx.receive(f.hangup()), 'hold');
  empty(f);
  f.state.confirmationPending = false;
  const peer = f.restart();
  assert.equal(await peer.telnyx.receive(f.hangup()), 'created');
  assert.equal(await peer.telnyx.receive(f.ended()), 'replay');
  assert.equal(f.commands.filter(c => c.action === 'hangup').length, 1);
  assert.equal(f.state.submitted.length, 1);
});

test('lost hangup acknowledgment and a delayed observation of the one verified press still settle once', async t => {
  const f = await setup(t);
  await f.notice();
  assert.equal(await f.send('gather.ended', 6700, f.gathered()), 'started');
  await f.send('conversation.created', 6800, { conversation_id: f.record.conversation });
  f.state.loseCommand = 'hangup';
  await f.app.telnyx.tool(f.tool());
  assert.equal(await f.app.telnyx.receive(f.ended()), 'waiting');
  assert.equal(await f.restart().telnyx.receive(f.hangup()), 'created');
  assert.equal(await f.send('dtmf.received', 5500, { digit: '1' }), 'observed');
  assert.equal(await f.app.telnyx.receive(f.ended()), 'replay');
  assert.equal(f.commands.filter(c => c.action === 'hangup').length, 1);
  assert.equal(f.rows('DemoCalls')[0].conflict, 0);
  assert.equal(f.state.submitted.length, 1);
});

test('a digit racing the consent read or admission insert must match the single verified press', async t => {
  for (const pause of ['pauseConsent', 'pauseAdmission']) {
    for (const time of [5500, 5700]) {
      const f = await setup(t);
      const other = f.restart();
      const state = pause === 'pauseConsent' ? f.state : f.provider.state;
      const entered = Promise.withResolvers();
      const resume = Promise.withResolvers();
      state[pause] = () => { entered.resolve(); return resume.promise; };
      await f.notice();
      const decision = f.send('gather.ended', 6700, f.gathered());
      await entered.promise;
      const digit = f.packet('dtmf.received', time, { digit: '1' });
      assert.equal(await other.telnyx.receive(digit), 'observed');
      resume.resolve();
      assert.equal(await decision, time === 5500 ? 'started' : 'hold');
      assert.equal(f.commands.filter(c => c.action === 'ai_assistant_start').length, time === 5500 ? 1 : 0);
      empty(f);
    }
  }
});

test('a delayed second digit outside the authenticated press blocks the handoff', async t => {
  const f = await setup(t);
  await f.notice();
  await f.send('gather.ended', 6700, f.gathered());
  assert.equal(await f.send('dtmf.received', 5700, { digit: '1' }), 'hold');
  assert.equal(f.commands.at(-1).action, 'hangup');
  empty(f);
});

test('a delayed Catalyst read after request or submission can recover without a second insert or email', async t => {
  for (const hideKind of ['request', 'submission']) {
    const f = await setup(t, true);
    const { tablet, scope, visitKey, page, restart } = await linkedTablet(f);
    const link = await tablet.bind(scope, visitKey);
    await f.admit();
    await f.app.telnyx.tool(f.tool());
    await f.app.telnyx.receive(f.ended());
    f.provider.state.hideKind = hideKind;
    assert.equal(await f.app.telnyx.receive(f.hangup()), 'hold');
    assert.equal(f.state.submitted.length, hideKind === 'request' ? 0 : 1);
    assert.match((await page('/operations')).body, /verification on hold/);
    const firstAttemptAt = f.state.at;
    f.state.at += 100;
    f.provider.state.hideKind = null;
    const peer = f.restart();
    assert.equal(await peer.telnyx.receive(f.hangup()), 'replay');
    f.state.arrived = f.state.at;
    // The rehearsal session cannot consume a linked visit's inbox grant.
    await f.get(f.result, 'operations', peer);
    assert.equal(f.state.inboxReads || 0, 0);
    await page('/operations', peer.telnyx.tablet.readResult);
    assert.equal(f.state.inboxReads || 0, 0);
    const pending = await page('/request', peer.telnyx.tablet.readResult);
    await checkReceipt(page, pending.body, peer.telnyx.tablet.readResult);
    assert.equal(f.rows('DemoCalls')[0].conflict, 0);
    assert.equal(f.state.submitted.length, 1);
    assert.ok(f.rows('DemoNotifications')[0].inboxRef);
    assert.equal(f.provider.rows.size, 15);
    const recovered = await restart().readResult(scope, link);
    assert.equal(recovered.delivery.providerAcceptedAt, hideKind === 'submission' ? firstAttemptAt : f.state.at);
    assert.equal(recovered.delivery.receivedAt, f.state.at);
    assert.equal(f.state.submitted.length, 1);
  }
});

test('uncertain AI start, pre-start conversation or abnormal release cannot create a request', async t => {
  const f = await setup(t);
  await f.notice();
  f.state.loseCommand = 'ai_assistant_start';
  assert.equal(await f.send('gather.ended', 6700, f.gathered()), 'hold');
  await f.restart().telnyx.receive(f.packet('gather.ended', 6700, f.gathered()));
  assert.equal(f.commands.filter(c => c.action === 'ai_assistant_start').length, 1);
  assert.equal(f.commands.at(-1).action, 'hangup');
  empty(f);
  const g = await setup(t);
  await g.notice();
  assert.equal(await g.send('conversation.created', 6000, { conversation_id: g.record.conversation }), 'hold');
  assert.equal(g.commands.at(-1).action, 'hangup');
  empty(g);
  const h = await setup(t);
  await h.admit();
  await h.app.telnyx.tool(h.tool());
  await h.app.telnyx.receive(h.ended());
  assert.equal(await h.send('hangup', 9100, { hangup_cause: 'call_rejected' }), 'hold');
  empty(h);
});

test('expiry allows private settlement only. Unverified cloud ownership cannot start an assistant', async t => {
  const f = await setup(t);
  await f.admit();
  await f.app.telnyx.tool(f.tool());
  await f.app.telnyx.receive(f.hangup());
  f.state.at = NOW + 120000;
  assert.equal(await f.app.telnyx.receive(f.ended()), 'private_settlement');
  assert.equal(f.rows('DemoRequests').length, 1);
  assert.equal(f.state.submitted.length, 0);
  const g = await setup(t);
  await g.notice();
  g.provider.state.hide = true;
  assert.equal(await g.send('gather.ended', 6700, g.gathered()), 'hold');
  assert.equal(g.commands.at(-1).action, 'hangup');
  assert.ok(!g.commands.some(c => c.action === 'ai_assistant_start'));
  empty(g);
});

test('uncertain or absent intake never sends and unsupported, informational and urgent cases stay separate', async t => {
  for (const [patch, disposition] of [[{ urgency: 'urgent' }, 'urgent_unresolved'],
    [{ requested_action: 'information' }, 'no_callback'], [{ service: 'Other' }, 'outside_scope']]) {
    const f = await setup(t);
    await f.admit();
    await f.app.telnyx.receive(f.ended());
    assert.equal(await f.app.telnyx.receive(f.hangup()), 'waiting');
    empty(f);
    assert.equal(await f.app.telnyx.tool(f.tool(patch)), 'created');
    assert.equal(JSON.parse(f.rows('DemoRequests')[0].report).action, disposition);
    assert.equal(f.state.submitted.length, 0);
  }
});

// Hold the real worker at an asynchronous boundary. Resolve it only after
// the operator has returned, as a late SDK response would do.
async function afterOperatorDeadline(t, open, resume, timeoutMs = 4500) {
  const waiting = Promise.withResolvers();
  const release = Promise.withResolvers();
  const done = Promise.withResolvers();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const page = open(async (...args) => {
      waiting.resolve(args.at(-1));
      await release.promise;
      const result = resume(...args);
      done.resolve(assert.rejects(result, { name: 'AbortError' }));
      return result;
    });
    const signal = await Promise.race([waiting.promise, page]);
    assert.ok(signal instanceof AbortSignal);
    t.mock.timers.tick(timeoutMs - 1);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(signal.aborted, false);
    t.mock.timers.tick(1);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(signal.aborted, true);
    const response = await page;
    release.resolve();
    await done.promise;
    return response;
  } finally {
    release.resolve();
    t.mock.timers.reset();
  }
}

test('the linked GET deadline stops new reservations, preserves spent slots and drops late Mail', async t => {
  const { f, link, device, next } = await separateWorkers(t);
  await f.cold().tool(f.tool());
  await next(f.ended(), 'waiting');
  await next(f.hangup(), 'created');
  f.state.arrived = f.state.at;
  const options = { submit: undefined, ...mailbox(f, true) };
  const count = kind => [...f.provider.rows.values()].filter(row => row.KIND === kind).length;
  const pending = await device.page('/request', f.cold(options).tablet.readResult);
  const proof = receiptProof(pending.body);
  const open = reserveInboxCheck =>
    device.page('/check-inbox', f.cold(options, { reserveInboxCheck }).tablet.readResult, undefined, proof);
  const result = await afterOperatorDeadline(t, open, f.provider.store.reserveInboxCheck);
  assert.equal(result.statusCode, 503);
  assert.doesNotMatch(result.body, /Alex|5550109/);
  const revisited = await device.page('/request', f.cold(options).tablet.readResult);
  assert.match(revisited.body, /Fictional slow drain/);
  assert.equal(receiptProof(revisited.body), proof);
  assert.equal(count('inbox_check'), 0);

  const reserved = new AbortController();
  f.provider.state.pauseAction = 'inbox_check';
  f.provider.state.pauseCommand = () => reserved.abort();
  const read = signal => f.cold(options).tablet.readResult(device.scope, link, signal, true);
  await assert.rejects(read(reserved.signal), { name: 'AbortError' });
  delete f.provider.state.pauseAction;
  await read();
  assert.equal(count('inbox_check'), 1);
  assert.equal(f.state.inboxReads || 0, 0);

  f.state.at += 5300;
  const inFlight = new AbortController();
  let transport;
  const slow = f.cold({ ...options, async readInbox(subject, context) {
    transport = context.signal;
    const found = await options.readInbox(subject, context);
    inFlight.abort();
    return found;
  } });
  await assert.rejects(slow.tablet.readResult(device.scope, link, inFlight.signal, true), { name: 'AbortError' });
  assert.ok(transport.aborted);
  assert.equal(count('inbox_check'), 2);
  assert.equal(f.state.inboxReads, 1);
  assert.equal(count('inbox'), 0);
  assert.equal(slow.rows('DemoNotifications')[0].inboxRef, null);
  f.state.at += 5300;
  assert.equal((await read()).delivery.receivedAt, f.state.arrived);
  assert.equal(count('inbox'), 1);
  assert.equal(f.state.submitted.length, 1);
});

test('the office cancellation signal uses the shorter remaining telephone lifetime', async t => {
  const { f, office, peer, open, proof, device } = await officeVisit(t);
  const remaining = 50;
  f.state.at = device.state.authority.expiresAt - remaining;
  const result = await afterOperatorDeadline(t, reconcileOffice => open(proof, { reconcileOffice }),
    peer.tablet.reconcileOffice, remaining);
  assert.equal(result.statusCode, 503);
  assert.equal(office.checks, 0);
  assert.equal([...f.provider.rows.values()].some(row => row.KIND === 'office'), false);
});

test('the office deadline stops a delayed check and cannot convert a late observation to an acknowledgment', async t => {
  const { f, office, peer, args, open, proof } = await officeVisit(t);
  office.records = [office.ack];
  const result = await afterOperatorDeadline(t, reconcileOffice => open(proof, { reconcileOffice }),
    peer.tablet.reconcileOffice);
  assert.equal(result.statusCode, 503);
  assert.equal(office.checks, 0);
  const controller = new AbortController();
  const started = Promise.withResolvers();
  office.onCheck = ({ signal }) => new Promise(resolve => {
    signal.addEventListener('abort', resolve, { once: true });
    started.resolve(signal);
  });
  const checking = peer.tablet.reconcileOffice(...args, f.state.arrived, controller.signal);
  const transport = await Promise.race([started.promise, checking]);
  assert.notEqual(transport, controller.signal);
  assert.equal(transport.aborted, false);
  controller.abort();
  assert.equal(transport.aborted, true);
  await assert.rejects(checking, { name: 'AbortError' });
  assert.equal(office.checks, 1);
  assert.equal([...f.provider.rows.values()].some(row => row.KIND === 'office'), false);
  assert.equal(peer.rows('DemoNotifications')[0].officeRef, null);
  assert.equal(f.state.submitted.length, 1);
});

// The Job and signed callback open independent workers against the same
// synthetic assignment and effect journal. The scheduler supplies identity.
function privateJob({ projectId, poolId, functionId, jobName }, jobId, target, mode) {
  const project = { id: projectId, environment: 'Development' };
  const pool = { id: poolId, type: 'Function' };
  const params = { mode };
  const meta = { params, source_type: 'API', target_type: 'Function', jobpool_id: poolId,
    job_config: { number_of_retries: 0 },
    target_details: { id: functionId, target_name: target } };
  const details = { job_id: jobId, parent_job_id: jobId, retried_count: null, job_meta_details: meta };
  const job = { getAllJobParams: () => params, getProjectDetails: () => project, getJobpoolDetails: () => pool,
    getJobMetaDetails: () => meta, getJobDetails: () => details };
  const record = { job_id: jobId, parent_job_id: jobId, retried_count: 0, job_status: 'RUNNING',
    job_meta_details: { ...structuredClone(meta), id: '99', job_name: jobName, headers: {},
      jobpool_details: { ...pool, project_details: project }, source_details: { source_name: 'API' } } };
  const state = { record, reads: 0, closes: [], remaining: 120000, inserts: [] };
  const context = { headers: { 'x-zc-projectid': projectId, 'x-zc-environment': 'Development' },
    getRemainingExecutionTimeMs: () => state.remaining,
    closeWithSuccess(...args) { state.closes.push(['success', ...args]); },
    closeWithFailure(...args) { state.closes.push(['failure', ...args]); } };
  const app = { config: { projectId, environment: 'Development' },
    credential: { strictScope: true, getCurrentUser: () => 'admin', getCurrentUserType: () => 'admin' },
    jobScheduling: () => ({ job: () => ({ getJob(id) {
      assert.equal(id, record.job_id);
      state.reads++;
      state.onRead?.(state.reads);
      return structuredClone(record);
    } }) }) };
  return { state, app, job, context };
}

function settlementJob({ settings }, f, monitor = false) {
  const { createTerminalJob } = require('./development-job/terminal');
  const { createMonitorJob } = require('./development-job/monitor');
  const createJob = monitor ? createMonitorJob : createTerminalJob;
  const { state, app, job, context } = monitor
    ? privateJob(settings.monitor, '78', 'demo_call_watch', 'watch_visit')
    : privateJob(settings.terminal, '77', 'demo_terminal_check', 'settle_visit');
  const handler = createJob(settings, { ready: () => true, version: '24.24.0',
    insert(target, row, ...args) {
      state.inserts.push(row.OPERATION_KEY);
      return f.provider.insert(target, row, ...args);
    },
    initialize(host, options) {
      assert.equal(host.headers, context.headers);
      assert.deepEqual(options, { scope: 'admin' });
      return app;
    } });
  return Object.assign(state, { run: () => handler(job, context) });
}

async function settlementFixture(t, monitored = false) {
  const worker = await unassignedWorker(t, undefined, true);
  const voice = privateVoice(worker);
  const client = managedInventory(worker, voice, 'development_voice_v04');
  voice.settings.terminal = Object.freeze({ projectId: '101', poolId: '22', functionId: '33',
    jobName: 'test_settlement', opensAt: NOW, expiresAt: NOW + 120000 });
  if (monitored) voice.settings.monitor = Object.freeze({ ...voice.settings.terminal,
    functionId: '34', jobName: 'test_watch' });
  const decision = signedDecision(voice);
  captureVoiceTransport(t, worker.f, undefined, [client]);
  worker.voice = voice.open();
  const { f, init, post } = await callbackFixture(t, undefined, true, worker);
  const scheduler = settlementJob(voice, f);
  const { projectId, visitKey, revision } = voice.settings.selector;
  const address = 'call_' + keyedDigest(keySecret, 'telnyx-demo-v1', ['demo-progress/1', 'visit', projectId, visitKey, revision]);
  const { callOperation, digest } = createEffectRows(keySecret);
  const owner = callOperation(projectId, 'progress/terminal_worker', address);
  const command = action => digest('command', action, visitKey);
  const answer = command('answer');
  const proofs = {
    answer: callOperation(projectId, 'progress/terminal_answer', address),
    ai_assistant_start: callOperation(projectId, 'progress/terminal_start', address),
  };
  async function start() {
    // The worker must have claimed the visit and begun looking for the
    // answer command before the first callback arrives.
    const poll = Promise.withResolvers();
    f.provider.state.onRead = key => {
      if (key === answer && f.provider.rows.has(owner)) poll.resolve(true);
    };
    const done = scheduler.run();
    t.after(async () => { scheduler.remaining = 0; await done; });
    assert.equal(await Promise.race([poll.promise, done]), true);
    delete f.provider.state.onRead;
    assert.ok(!f.provider.rows.has(answer));
    return { done };
  }
  const supervisor = monitored && settlementJob(voice, f, true);
  const watchOwner = callOperation(projectId, 'progress/monitor_worker', address);
  async function startWatch() {
    const ready = Promise.withResolvers();
    f.provider.state.onRead = key => {
      if (key === answer && f.provider.rows.has(watchOwner)) ready.resolve(true);
    };
    const done = supervisor.run();
    t.after(async () => { supervisor.remaining = 0; await done; });
    assert.equal(await Promise.race([ready.promise, done]), true);
    delete f.provider.state.onRead;
    return { done };
  }
  return { f, voice, decision, scheduler, start, init, post, owner, command, proofs, device: worker.device,
    supervisor, startWatch, watchOwner, watch: worker.watch,
    watchAnswer: callOperation(projectId, 'progress/monitor_answer', address) };
}

test('monitored pickup requires its own signed Job and independent command reply', async t => {
  for (const fault of ['missing', 'wrong function', 'retry', 'stopped']) await t.test(fault, async child => {
    const { f, scheduler, supervisor, startWatch, start, init, post } = await settlementFixture(child, true);
    await start();
    if (fault === 'stopped') {
      const { done } = await startWatch();
      supervisor.remaining = 0;
      await done;
    } else if (fault !== 'missing') {
      if (fault === 'retry') supervisor.record.retried_count = 1;
      else supervisor.record.job_meta_details.target_details.target_name = 'demo_terminal_check';
      await supervisor.run();
    }
    if (fault !== 'missing') assert.deepEqual(supervisor.closes, [['failure']]);
    assert.ok([409, 503].includes(await post(init)));
    // A spent reservation still permits the one defensive disconnect.
    assert.deepEqual(f.commands.map(c => c.action), fault === 'stopped' ? ['hangup'] : []);
    assert.equal(f.state.submitted.length, 0);
    scheduler.remaining = 0;
  });
});

test('monitored AI start requires a fresh second reply and cannot replay a missed approval', async t => {
  for (const offline of [true, false]) await t.test(offline ? 'exited' : 'running', async child => {
    const { f, supervisor, startWatch, start, init, post, voice } = await settlementFixture(child, true);
    await start();
    const { done } = await startWatch();
    assert.equal(await post(init), 200);
    assert.equal(await post(f.packet('answered', 100)), 200);
    assert.equal(await post(f.packet('playback.started', 200, noticeStart)), 200);
    assert.equal(await post(f.packet('playback.ended', 5300, f.playback)), 200);
    assert.equal(await post(f.packet('dtmf.received', 5500, { digit: '1' })), 200);
    if (offline) {
      supervisor.remaining = 0;
      await done;
    }
    const packet = f.packet('gather.ended', 6700, f.gathered());
    assert.equal(await post(packet), offline ? 409 : 200);
    if (offline) assert.equal(await post(packet, { voice: voice.open() }), 409);
    assert.deepEqual(f.commands.map(c => c.action), ['answer', 'playback_start', 'gather',
      offline ? 'hangup' : 'ai_assistant_start']);
    assert.equal(f.state.submitted.length, 0);
  });
});

test('monitored pickup contains the original leg while Answer is in flight and never hangs up twice', async t => {
  const { f, start, startWatch, init, post, watch, supervisor } = await settlementFixture(t, true);
  await start();
  const observer = await startWatch();
  const entered = Promise.withResolvers();
  const resumed = Promise.withResolvers();
  f.state.pauseAnswer = () => { entered.resolve(true); return resumed.promise; };
  const answering = post(init);
  try {
    assert.equal(await Promise.race([entered.promise, answering]), true);
    f.state.at += watch.settings.maxStepMs + 1;
    const pause = require('node:timers/promises').setTimeout;
    for (let count = 0; count < 40 && f.commands.length < 2; count++) await pause(50);
    assert.deepEqual(f.commands.map(c => c.action), ['answer', 'hangup']);
  } finally {
    resumed.resolve();
  }
  assert.equal(await answering, 409);
  assert.deepEqual(f.commands.map(c => c.action), ['answer', 'hangup']);
  assert.ok(!f.provider.state.attempts.includes('answer_receipt'));
  const key = 'call_' + keyedDigest(f.config.eventSecret, 'telnyx-session/1', [f.record.session]);
  const receipt = createEffectRows(keySecret).callOperation('101', 'progress/monitor_hangup', key);
  const wrong = f.packet('hangup', 90, { call_leg_id: 'other-leg', hangup_cause: 'normal_clearing' });
  assert.equal(await post(wrong), 409);
  assert.ok(!f.provider.rows.has(receipt));
  assert.equal(await post(f.hangup()), 200);
  assert.ok(f.provider.rows.has(receipt));
  watch.state.data = [];
  await waitForClosure(observer, supervisor);
  assert.ok(!f.provider.state.attempts.includes('request'));
  assert.equal(f.state.submitted.length, 0);
});

async function waitForClosure(observer, supervisor) {
  const timer = AbortSignal.timeout(4000);
  await Promise.race([observer.done, new Promise(resolve => timer.addEventListener('abort', resolve, { once: true }))]);
  assert.deepEqual(supervisor.closes, [['success']]);
}

test('monitored pickup survives a lost proof readback and a temporary audit outage', async t => {
  const { f, decision, startWatch, start, init, post, watchAnswer } = await settlementFixture(t, true);
  await start();
  await startWatch();
  let lost = false;
  f.provider.state.onRead = key => {
    if (key === watchAnswer && f.provider.rows.has(key) && !lost) {
      lost = true;
      throw new Error('synthetic monitor read unavailable');
    }
  };
  assert.equal(await post(init), 200);
  assert.ok(lost);
  const pause = require('node:timers/promises').setTimeout;
  f.provider.state.unavailable = true;
  await pause(650);
  decision.withdraw();
  f.provider.state.unavailable = false;
  for (let count = 0; count < 50 && f.commands.length < 2; count++) await pause(50);
  assert.deepEqual(f.commands.map(c => c.action), ['answer', 'hangup']);
  assert.equal(f.state.submitted.length, 0);
});

test('monitored visit contains a withdrawal independently of a stopped settlement worker', async t => {
  const { f, scheduler, supervisor, decision, startWatch, start, init, post, watch: carrier } = await settlementFixture(t, true);
  const { done } = await start();
  const watch = await startWatch();
  assert.equal(await post(init), 200);
  scheduler.remaining = 0;
  await done;
  decision.withdraw();
  const pause = require('node:timers/promises').setTimeout;
  for (let count = 0; count < 80 && f.commands.length < 2; count++) await pause(50);
  assert.deepEqual(f.commands.map(c => c.action), ['answer', 'hangup']);
  assert.deepEqual(supervisor.closes, []);
  assert.equal(await post(f.packet('hangup', 6000, { call_control_id: 'v3:other' })), 409);
  carrier.state.data = [];
  await pause(600);
  assert.deepEqual(supervisor.closes, []);
  assert.equal(await post(f.hangup()), 200);
  await waitForClosure(watch, supervisor);
  assert.ok(!f.provider.state.attempts.includes('request'));
  assert.equal(f.state.submitted.length, 0);
});

test('monitored visit requires signed hangup and independent leg absence to finish', async t => {
  const { f, supervisor, startWatch, start, init, post, watch } = await settlementFixture(t, true);
  await start();
  const { done } = await startWatch();
  assert.equal(await post(init), 200);
  watch.state.data = [];
  await require('node:timers/promises').setTimeout(620);
  assert.deepEqual(supervisor.closes, []);
  assert.equal(await post(f.hangup()), 200);
  const timer = AbortSignal.timeout(4500);
  await Promise.race([done, new Promise(resolve => timer.addEventListener('abort', resolve, { once: true }))]);
  assert.deepEqual(supervisor.closes, [['success']]);
  assert.deepEqual(f.commands.map(c => c.action), ['answer']);
  assert.equal(f.state.submitted.length, 0);
});

test('monitored visit honors the original call ceiling even with a missing playback receipt', async t => {
  const { f, start, startWatch, init, post, watch, supervisor } = await settlementFixture(t, true);
  await start();
  const observer = await startWatch();
  assert.equal(await post(init), 200);
  assert.equal(await post(f.packet('answered', 100)), 200);
  const { callOperation } = createEffectRows(keySecret);
  const key = 'call_' + keyedDigest(f.config.eventSecret, 'telnyx-session/1', [f.record.session]);
  const playback = callOperation('101', 'progress/playback', key);
  assert.ok(f.provider.rows.delete(playback));
  f.state.at += watch.settings.maxCallMs;
  const pause = require('node:timers/promises').setTimeout;
  for (let count = 0; count < 50 && f.commands.length < 3; count++) await pause(50);
  assert.deepEqual(f.commands.map(c => c.action), ['answer', 'playback_start', 'hangup']);
  assert.deepEqual(supervisor.closes, []);
  assert.equal(f.state.submitted.length, 0);
  supervisor.remaining = 0;
  await observer.done;
});

async function beforeAssistant(t, onStarted, monitored = false) {
  const fixture = await settlementFixture(t, monitored);
  const { start, post, init, f } = fixture;
  const { done } = await start();
  const observer = monitored && await fixture.startWatch();
  onStarted?.(fixture);
  assert.equal(await post(init), 200);
  assert.ok(f.provider.rows.has(fixture.proofs.answer));
  assert.ok(!f.provider.rows.has(fixture.proofs.ai_assistant_start));
  assert.equal(await post(f.packet('answered', 100)), 200);
  assert.equal(await post(f.packet('playback.started', 200, noticeStart)), 200);
  assert.equal(await post(f.packet('playback.ended', 5300, f.playback)), 200);
  assert.equal(await post(f.packet('dtmf.received', 5500, { digit: '1' })), 200);
  return { ...fixture, done, observer };
}

async function pendingSettlement(t, last, onStarted, monitored = false) {
  const fixture = await beforeAssistant(t, onStarted, monitored);
  const { f, voice, post } = fixture;
  assert.equal(await post(f.packet('gather.ended', 6700, f.gathered())), 200);
  assert.ok(f.provider.rows.has(fixture.proofs.ai_assistant_start));
  assert.equal(await post(f.packet('conversation.created', 6800, { conversation_id: f.record.conversation })), 200);
  const events = { intake: f.tool(), ended: f.ended(), hangup: f.hangup() };
  const deliver = name => post(events[name], { voice: voice.open(), path: name === 'intake' ? '/final-intake' : '/admit' });
  for (const name of Object.keys(events)) if (name !== last) assert.equal(await deliver(name), 200);
  assert.equal(f.state.submitted.length, 0);
  assert.ok(!f.provider.state.attempts.includes('request'));
  const admission = [...f.provider.rows.values()].find(row => row.KIND === 'admission');
  const pickup = createEffectRows(keySecret).callOperation(voice.settings.selector.projectId,
    'progress/terminal_pickup', 'call_' + admission.CALL_KEY);
  assert.ok(!f.provider.rows.has(pickup));
  return { ...fixture, pickup, finish: () => deliver(last) };
}

test('a conversation disconnect alone cannot turn a monitor observation into a hangup acknowledgment', async t => {
  const { f, scheduler, done, supervisor, observer, finish, watch } = await pendingSettlement(t, 'hangup', undefined, true);
  const key = 'call_' + keyedDigest(f.config.eventSecret, 'telnyx-session/1', [f.record.session]);
  const { callOperation } = createEffectRows(keySecret);
  const has = stage => f.provider.rows.has(callOperation('101', 'progress/' + stage, key));
  assert.ok(has('disconnect') && !has('blocked'));
  f.provider.state.hideKind = 'answer_receipt';
  assert.equal(await finish(), 409);
  assert.ok(has('monitor_hangup') && !has('hangup'));
  assert.equal(f.state.submitted.length, 0);
  delete f.provider.state.hideKind;
  watch.state.data = [];
  assert.equal(await finish(), 200);
  await waitForClosure(observer, supervisor);
  await done;
  assert.deepEqual(scheduler.closes, [['success']]);
  assert.equal(f.state.submitted.length, 1);
});

test('monitored visit settles one request and notification while the observer confirms closure', async t => {
  const { f, scheduler, supervisor, done, observer, finish, watch } = await pendingSettlement(t, 'hangup', undefined, true);
  assert.equal(await finish(), 200);
  watch.state.data = [];
  const timer = AbortSignal.timeout(5000);
  await Promise.race([Promise.all([done, observer.done]),
    new Promise(resolve => timer.addEventListener('abort', resolve, { once: true }))]);
  assert.deepEqual(supervisor.closes, [['success']]);
  assert.deepEqual(scheduler.closes, [['success']]);
  assert.equal(await finish(), 200);
  for (const kind of ['request', 'notification']) {
    assert.equal(f.provider.state.attempts.filter(k => k === kind).length, 1);
  }
  assert.equal(f.state.submitted.length, 1);
});

test('a signed terminal Job must own the visit before answer and still own it at assistant dispatch', async t => {
  for (const fault of ['missing', 'wrong Job', 'missing claim at consent']) {
    await t.test(fault, async child => {
      if (fault === 'missing claim at consent') {
        const { f, scheduler, done, owner, post } = await beforeAssistant(child);
        scheduler.remaining = 0;
        await done;
        assert.deepEqual(scheduler.closes, [['failure']]);
        assert.ok(f.provider.rows.delete(owner));
        assert.equal(await post(f.packet('gather.ended', 6700, f.gathered())), 409);
        assert.deepEqual(f.commands.map(row => row.action), ['answer', 'playback_start', 'gather', 'hangup']);
        assert.equal(f.state.submitted.length, 0);
        return;
      }
      const { f, scheduler, init, post } = await settlementFixture(child);
      if (fault === 'wrong Job') {
        scheduler.record.job_meta_details.job_name = 'other_visit';
        await scheduler.run();
        assert.deepEqual(scheduler.closes, [['failure']]);
      }
      assert.ok([409, 503].includes(await post(init)));
      assert.deepEqual(f.commands, []);
      assert.ok(!f.provider.state.attempts.some(kind => ['request', 'notification'].includes(kind)));
      assert.equal(f.state.submitted.length, 0);
    });
  }
});

test('a signed terminal Job claim alone cannot release a new command or its replay', async t => {
  for (const action of ['answer', 'ai_assistant_start']) {
    for (const fault of ['exited', 'failed status', 'withdrawn', 'Stop']) {
      await t.test(action + ' / ' + fault, async child => {
        const answer = action === 'answer';
        const run = answer ? await settlementFixture(child) : await beforeAssistant(child);
        const { f, post, owner, scheduler, decision, voice, command, proofs } = run;
        const done = run.done ?? (await run.start()).done;
        const claim = structuredClone(f.provider.rows.get(owner));
        assert.ok(claim);
        const packet = answer ? run.init : f.packet('gather.ended', 6700, f.gathered());
        const receipt = proofs[action];
        const target = command(action);
        const reads = scheduler.reads;
        let revoked = false;
        if (fault === 'exited') {
          scheduler.remaining = 0;
          await done;
        } else if (fault === 'failed status') {
          scheduler.onRead = () => {
            if (f.provider.rows.has(target)) scheduler.record.job_status = 'FAILED';
          };
        } else {
          // The worker has written its proof. Withdraw at first readback
          // to ensure that proof never supersedes the final permit check.
          f.provider.state.onRead = key => {
            if (key !== receipt || !f.provider.rows.has(key) || revoked) return;
            revoked = true;
            if (fault === 'withdrawn') decision.withdraw();
            else decision.stopped = true;
          };
        }
        assert.equal(await post(packet), 409);
        delete f.provider.state.onRead;
        assert.ok(f.provider.rows.has(target));
        assert.deepEqual(f.provider.rows.get(owner), claim);
        const proven = fault === 'withdrawn' || fault === 'Stop';
        assert.equal(revoked, proven);
        assert.equal(f.provider.rows.has(receipt), proven);
        if (fault === 'failed status') assert.equal(scheduler.record.job_status, 'FAILED');
        assert.equal(scheduler.reads, reads + (fault === 'exited' ? 0 : 1));
        scheduler.remaining = 0;
        await done;
        assert.deepEqual(scheduler.closes, [['failure']]);
        const effects = structuredClone(f.commands);
        assert.deepEqual(effects.map(row => row.action), answer
          ? ['hangup'] : ['answer', 'playback_start', 'gather', 'hangup']);
        assert.equal(await post(packet, { voice: voice.open() }), 409);
        assert.deepEqual(f.commands, effects);
        assert.deepEqual(f.provider.rows.get(owner), claim);
        assert.ok(!f.provider.state.attempts.some(kind => ['request', 'notification'].includes(kind)));
        assert.equal(f.state.submitted.length, 0);
      });
    }
  }
});

test('signed terminal Job proof readback recovers once without another insert or command', async t => {
  for (const action of ['answer', 'ai_assistant_start']) {
    await t.test(action, async child => {
      let lost = false;
      const run = await pendingSettlement(child, 'hangup', ({ f, proofs }) => {
        f.provider.state.onRead = key => {
          if (key !== proofs[action] || !f.provider.rows.has(key) || lost) return;
          lost = true;
          throw new Error('synthetic readback unavailable');
        };
      });
      const { f, proofs, finish, scheduler, done } = run;
      delete f.provider.state.onRead;
      assert.ok(lost);
      assert.equal(await finish(), 200);
      await done;
      assert.deepEqual(scheduler.closes, [['success']]);
      assert.equal(scheduler.inserts.filter(key => key === proofs[action]).length, 1);
      assert.deepEqual(f.commands.map(row => row.action),
        ['answer', 'playback_start', 'gather', 'ai_assistant_start', 'hangup']);
      assert.equal(f.state.submitted.length, 1);
    });
  }
});

test('signed terminal Job proof and command pair must remain present and fresh until dispatch', async t => {
  for (const action of ['answer', 'ai_assistant_start']) {
    for (const fault of ['missing command', 'missing leg', 'missing proof', 'frozen clock']) {
      await t.test(action + ' / ' + fault, async child => {
        const answer = action === 'answer';
        const run = answer ? await settlementFixture(child) : await beforeAssistant(child);
        const { f, decision, post, proofs, scheduler } = run;
        const done = run.done ?? (await run.start()).done;
        const packet = answer ? run.init : f.packet('gather.ended', 6700, f.gathered());
        const receipt = proofs[action];
        let reads = 0, delayed = false, removed = false;
        f.provider.state.onRead = key => {
          if (key !== receipt || !f.provider.rows.has(key)) return;
          reads++;
          if (fault === 'missing command' || fault === 'missing leg') {
            if (reads !== 1) return;
            const command = run.command(action);
            const leg = createEffectRows(keySecret).digest('reserved-leg', f.provider.rows.get(command).LEG_KEY);
            removed = f.provider.rows.delete(fault === 'missing command' ? command : leg);
            return;
          }
          // The first read confirms the worker write. The next has already
          // taken its snapshot, so the callback can still see a vanished row.
          if (reads !== 2) return;
          if (fault === 'missing proof') removed = f.provider.rows.delete(key);
          else decision.onQuery = async () => {
            delete decision.onQuery;
            const at = f.state.at;
            const start = performance.now();
            await new Promise(resolve => setTimeout(resolve, 1600));
            delayed = f.state.at === at && performance.now() - start >= 1500;
          };
        };
        assert.equal(await post(packet), 409);
        delete f.provider.state.onRead;
        assert.ok(reads >= 2);
        assert.equal(removed, fault !== 'frozen clock');
        assert.equal(delayed, fault === 'frozen clock');
        assert.equal(f.provider.rows.has(receipt), fault !== 'missing proof');
        scheduler.remaining = 0;
        await done;
        assert.deepEqual(scheduler.closes, [['failure']]);
        assert.equal(scheduler.inserts.filter(key => key === receipt).length, 1);
        assert.deepEqual(f.commands.map(row => row.action), answer
          ? ['hangup'] : ['answer', 'playback_start', 'gather', 'hangup']);
        assert.equal(f.state.submitted.length, 0);
      });
    }
  }
});

test('the signed terminal Job alone settles one call in any final delivery order', async t => {
  for (const last of ['hangup', 'ended', 'intake']) {
    await t.test(last + ' last', async child => {
      const { f, voice, scheduler, done, finish, pickup } = await pendingSettlement(child, last);
      assert.equal(await finish(), 200);
      await done;
      assert.deepEqual(scheduler.closes, [['success']]);
      assert.ok(f.provider.rows.has(pickup));
      assert.ok(scheduler.reads >= 6);
      const reads = scheduler.reads;
      await scheduler.run();
      assert.deepEqual(scheduler.closes, [['success'], ['failure']]);
      assert.equal(scheduler.reads, reads);
      const duplicate = settlementJob(voice, f);
      await duplicate.run();
      assert.deepEqual(duplicate.closes, [['failure']]);
      assert.equal(await finish(), 200);
      assert.equal(await voice.open().reconcileTerminal(), 'replay');
      for (const kind of ['request', 'notification']) {
        assert.equal(f.provider.state.attempts.filter(k => k === kind).length, 1);
      }
      assert.equal(f.state.submitted.length, 1);
    });
  }
});

test('late terminal replies retain the original Job and a fresh delivery cannot send twice', async t => {
  for (const last of ['hangup', 'intake']) {
    await t.test(last, async child => {
      let tick = 0;
      child.mock.method(performance, 'now', () => tick);
      const { f, voice, scheduler, done, finish, pickup } = await pendingSettlement(child, last, ({ voice }) => {
        const field = last === 'intake' ? 'intakeReplyBudgetMs' : 'eventReplyBudgetMs';
        voice.source.approval[field] = 100;
      });
      // Simulate time spent recovering the authenticated call before pickup.
      f.provider.state.onRead = () => { delete f.provider.state.onRead; tick += 100; };
      assert.equal(await finish(), last === 'intake' ? 409 : 503);
      await done;
      assert.deepEqual(scheduler.closes, [['success']]);
      assert.equal(await finish(), 200);
      assert.equal(await voice.open().reconcileTerminal(), 'replay');
      assert.equal(scheduler.inserts.filter(key => key === pickup).length, 1);
      for (const kind of ['request', 'notification']) {
        assert.equal(f.provider.state.attempts.filter(key => key === kind).length, 1);
      }
      assert.equal(f.state.submitted.length, 1);
    });
  }
});

test('the scheduled worker rechecks one missing final confirmation without repeating pickup or settlement', async t => {
  const { f, voice, scheduler, done, finish, pickup } = await pendingSettlement(t, 'hangup');
  const calls = [];
  f.state.voiceConfirmation = (key, result) => {
    calls.push(key);
    return calls.length === 1 ? [] : [result];
  };
  assert.equal(await finish(), 200);
  await done;
  assert.deepEqual(scheduler.closes, [['success']]);
  assert.ok(calls.length > 2 && calls.every(key => key === calls[0]));
  assert.equal(scheduler.inserts.filter(key => key === pickup).length, 1);
  assert.equal(await finish(), 200);
  assert.equal(await voice.open().reconcileTerminal(), 'replay');
  for (const kind of ['request', 'notification']) {
    assert.equal(f.provider.state.attempts.filter(value => value === kind).length, 1);
  }
  assert.equal(f.state.submitted.length, 1);
  assert.ok(f.state.submitted[0].content.includes(finalNumber));
});

test('a late scheduled confirmation cannot extend time, replace authority or hide a conflict', async t => {
  for (const fault of ['empty', 'error', 'conflict', 'recheck missing', 'withdrawal', 'stop', 'worker', 'owner',
    'reserve', 'deadline', 'frozen clock', 'late receipt', 'outside conversation']) {
    await t.test(fault, async child => {
      const { f, voice, decision, scheduler, device, done, finish, pickup, owner } = await pendingSettlement(child, 'hangup');
      let reads = 0;
      f.state.voiceConfirmation = (key, result) => {
        reads++;
        if (reads === 1) {
          if (fault === 'error') throw new Error('synthetic temporary outage');
          if (fault === 'conflict') return [{ ...result, callbackNumber: '+12025550107' }];
          if (fault === 'recheck missing') return [result];
          if (fault === 'withdrawal') decision.withdraw();
          if (fault === 'stop') device.stop();
          if (fault === 'worker') scheduler.record.job_status = 'FAILED';
          if (fault === 'owner') f.provider.rows.delete(owner);
          if (fault === 'reserve') scheduler.remaining = 15000;
          if (fault === 'deadline') f.state.at += voice.settings.timeoutMs;
          if (fault === 'frozen clock') {
            const tick = performance.now.bind(performance);
            child.mock.method(performance, 'now', () => tick() + voice.settings.timeoutMs);
          }
          return [];
        }
        if (fault === 'late receipt') f.state.at += voice.settings.timeoutMs;
        if (fault === 'outside conversation') return [{ ...result, confirmedAt: f.record.start + 9050 }];
        if (['empty', 'recheck missing'].includes(fault)) return [];
        return [result];
      };
      await finish();
      await done;
      assert.deepEqual(scheduler.closes, [['failure']]);
      assert.equal(scheduler.inserts.filter(key => key === pickup).length, 1);
      assert.equal(reads, ['empty', 'recheck missing', 'late receipt', 'outside conversation'].includes(fault) ? 2 : 1);
      if (fault === 'empty') {
        assert.equal(await voice.open().reconcileTerminal(), 'hold');
        assert.equal(reads, 3); // An independent recovery gets a single read.
      }
      assert.ok(!f.provider.state.attempts.some(kind => ['request', 'notification'].includes(kind)));
      assert.equal(f.state.submitted.length, 0);
    });
  }
});

test('an incomplete handoff cannot fall back to an inline request or Mail send', async t => {
  for (const fault of ['lost worker', 'lost tool worker', 'expired', 'withdrawn']) {
    await t.test(fault, async child => {
      const tool = fault === 'lost tool worker';
      const { f, voice, decision, scheduler, done, finish, pickup } = await pendingSettlement(child, tool ? 'intake' : 'hangup');
      const pickupRead = scheduler.reads + 1;
      if (fault.startsWith('lost')) {
        scheduler.remaining = 0;
        await done;
      } else {
        scheduler.onRead = count => {
          if (count !== pickupRead) return;
          if (fault === 'expired') f.state.at = voice.settings.terminal.expiresAt;
          else decision.withdraw();
        };
      }
      assert.equal(await finish(), tool || fault === 'expired' ? 409 : 503);
      await done;
      assert.deepEqual(scheduler.closes, [['failure']]);
      assert.ok(!f.provider.rows.has(pickup));
      if (fault === 'expired' || fault === 'withdrawn') assert.equal(scheduler.reads, pickupRead);
      else assert.equal(await voice.open().reconcileTerminal(), 'hold');
      assert.ok(!f.provider.state.attempts.some(kind => ['request', 'notification'].includes(kind)));
      assert.equal(f.state.submitted.length, 0);
    });
  }
});

test('the final signed settlement permit cannot hide a privacy stop from a second worker', async t => {
  for (const edge of ['request', 'Mail', 'Mail with missing block']) {
    await t.test(edge, async child => {
      const { f, decision, done, finish, pickup, post, voice, scheduler } = await pendingSettlement(child, 'hangup');
      const request = edge === 'request';
      const fallback = edge === 'Mail with missing block';
      let reads = 0, warning;
      async function warn() {
        // Both paths read the permit before rechecking authority and again
        // afterward. Inject the signed veto during the second read.
        if (!f.provider.rows.has(pickup) || ++reads !== 2) return;
        delete decision.onQuery;
        if (fallback) f.provider.state.rejectKind = 'call_progress';
        try {
          warning = await post(f.tool({ sensitive_data_detected: true }), {
            path: '/final-intake', voice: voice.open(),
          });
        } finally { delete f.provider.state.rejectKind; }
      }
      if (request) decision.onQuery = warn;
      else f.state.mailLookup = () => { decision.onQuery = warn; };
      await finish();
      await done;
      assert.equal(warning, 409);
      const veto = await f.provider.open().readProgress({ callKey: f.state.confirmation.callKey, stage: 'blocked' });
      assert.ok(veto);
      assert.equal(veto.sessionStopped === true, fallback);
      assert.deepEqual(scheduler.closes, [['failure']]);
      assert.equal(await voice.open().reconcileTerminal(), 'hold');
      for (const kind of ['request', 'notification']) {
        assert.equal(f.provider.state.attempts.filter(k => k === kind).length, request ? 0 : 1);
      }
      assert.equal(f.state.submitted.length, 0);
    });
  }
});

test('the final privacy lookup preserves the permit window, withdrawal and dispatch Stop', async t => {
  for (const edge of ['expiry', 'withdrawal', 'Mail Stop', 'late permit']) {
    await t.test(edge, async child => {
      const worker = await unassignedWorker(child, undefined, true);
      const { f } = worker;
      const voice = privateVoice(worker);
      const client = managedInventory(worker, voice, 'development_voice_v04');
      const expiresAt = NOW + 15_000;
      voice.settings.mail.approval = Object.freeze({ ...voice.settings.mail.approval, expiresAt });
      voice.permit.expiresAt = expiresAt;
      const decision = signedDecision(voice);
      captureVoiceTransport(child, f, undefined, [client]);
      worker.voice = voice.open();
      const { post, terminal } = await callbackRequest(child, { worker, aliasOnly: true, deferTerminal: true });
      let reads = 0, changed = false;
      const mail = edge === 'Mail Stop';
      function changeDuringLookup() {
        if (++reads !== 2) return;
        const { callKey } = f.state.confirmation;
        const blocked = createEffectRows(keySecret).callOperation('101', 'progress/blocked', callKey);
        f.provider.state.onRead = key => {
          if (key !== blocked) return;
          delete f.provider.state.onRead;
          changed = true;
          if (edge === 'expiry') f.state.at = expiresAt;
          else if (edge === 'withdrawal') decision.withdraw();
          else if (mail) decision.stopped = true;
          else {
            const tick = performance.now.bind(performance);
            let elapsed = voice.settings.timeoutMs * 0.6;
            child.mock.method(performance, 'now', () => tick() + elapsed);
            decision.onQuery = () => { reads++; elapsed *= 2; };
          }
        };
      }
      if (mail) f.state.mailLookup = () => { decision.onQuery = changeDuringLookup; };
      else decision.onQuery = changeDuringLookup;
      const status = await post(terminal);
      assert.ok(changed);
      assert.equal(f.provider.state.attempts.filter(k => k === 'request').length, mail ? 1 : 0);
      assert.equal(f.state.submitted.length, 0);
      assert.equal(status, 409);
      assert.equal(reads, edge === 'expiry' ? 2 : 3);
    });
  }
});

test('signed terminal Job pickup does not override later withdrawal before a request or Mail send', async t => {
  for (const edge of ['request', 'Mail', 'request owner', 'Mail owner', 'Mail scheduler']) {
    await t.test(edge, async child => {
      const { f, decision, done, finish, pickup, owner, scheduler } = await pendingSettlement(child, 'hangup');
      let withdrawn = false;
      function withdraw() {
        if (!f.provider.rows.has(pickup) || withdrawn) return;
        if (edge.endsWith('owner')) assert.ok(f.provider.rows.delete(owner));
        else if (edge.endsWith('scheduler')) scheduler.record.job_status = 'FAILED';
        else decision.withdraw();
        withdrawn = true;
      }
      const request = edge.startsWith('request');
      if (request) decision.onQuery = withdraw;
      else f.state.mailLookup = withdraw;
      await finish();
      await done;
      assert.ok(f.provider.rows.has(pickup));
      assert.equal(withdrawn, true);
      assert.equal(f.provider.state.attempts.filter(kind => kind === 'request').length, request ? 0 : 1);
      assert.equal(f.state.submitted.length, 0);
    });
  }
});
