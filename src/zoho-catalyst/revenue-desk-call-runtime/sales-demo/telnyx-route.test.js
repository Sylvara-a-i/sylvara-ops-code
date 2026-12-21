'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { generateKeyPairSync, randomBytes, randomUUID, sign } = require('node:crypto');
const { bindTelnyxReadback, bindVoiceReadback, createTelnyxRouteReader, routeConfigurationDigest } = require('./telnyx-route');
const { receptionistTemplate, finalIntakeTool } = require('./telnyx-template');
const { preparePlan } = require('./evidence');
const { company, fixture, NOW, keySecret, origin } = require('./demo-fixture');

const template = receptionistTemplate('openai/gpt-5.4-mini');
const route = preparePlan(company('a'), keySecret).route;
const ref = { routeId: route.routeId, visitKey: route.visitKey };
const { routeFixture: setup, isolatedRoute, accountRef, canaryPath } = require('./telnyx-route-fixture');
const updated_at = new Date(route.routeModifiedAt).toISOString();

function reviewInput() {
  return {
    model: template.model, name: 'Synthetic Development', greeting: 'Synthetic {{company_name}}',
    instructions: 'Synthetic {{trade}} {{services}} {{business_hours}} {{service_area}}',
    origin: 'https://demo.development.catalystserverless.com', description: 'Synthetic review',
    voice: 'Telnyx.KokoroTTS.af_heart', transcriptionModel: 'deepgram/flux',
    llmSecretName: 'synthetic_model', integrationSecretName: 'synthetic_tool',
    maxCallSeconds: 90, assistantSeconds: 60, timeoutMs: 5000, intakeReplyBudgetMs: 2500,
  };
}

function noticeReview(mode = 'development_assignment_v04') {
  const { approval, resources, state } = setup({ mode });
  const { assistantCreateBody, reviewDevelopmentRoute } = require('../scripts/build-demo-assistant');
  const input = reviewInput();
  delete approval.noticeBytesVerified;
  delete approval.noticeSha256;
  delete approval.configurationDigest;
  approval.webhookUrl = resources.application.webhook_event_url = input.origin + '/server/demo_voice/admit';
  for (const row of [resources.assistant, resources.version]) {
    Object.assign(row, structuredClone(assistantCreateBody(input)));
    for (const tool of row.tools) tool.shared = false;
  }
  const audio = Buffer.from('synthetic file bytes only');
  const expected = { accountRef, connectionId: 'media-review', noticeVersion: approval.noticeVersion,
    noticeMediaName: resources.media.media_name, contentType: resources.media.content_type,
    updatedAt: resources.media.updated_at, byteLength: audio.length,
    sha256: require('node:crypto').createHash('sha256').update(audio).digest('hex') };
  const url = 'https://api.telnyx.com/v2/media/' + expected.noticeMediaName;
  const calls = [];
  const connection = { enabled: true, readOnly: true, retries: 0, accountRef, environment: 'Development',
    connectionId: expected.connectionId, expiresAt: approval.expiresAt, async fetch(target, init) {
      calls.push(target);
      const media = calls.length === 2;
      assert.equal(target, url + (media ? '/download' : ''));
      assert.equal(init.method, 'GET');
      assert.equal(init.redirect, 'error');
      assert.equal(init.cache, 'no-store');
      assert.equal(init.headers.accept, media ? 'application/octet-stream' : 'application/json');
      assert.equal(init.headers['accept-encoding'], 'identity');
      assert.ok(init.signal instanceof AbortSignal);
      const data = media ? audio : Buffer.from(JSON.stringify({ data: resources.media }));
      const reply = { url: target, status: 200, redirected: false,
        headers: new Headers({ 'content-type': init.headers.accept, 'content-length': String(data.length) }),
        body: new Response(data).body };
      return state.reply?.(reply, calls.length, init) ?? reply;
    } };
  const settings = { connection, now: () => state.at, timeoutMs: 1500, expected };
  return { approval, resources, audio, calls, connection, input, settings, expected, state, url,
    verify: () => reviewDevelopmentRoute(keySecret, resources, input, approval, settings) };
}

test('the private Development review hashes the approved notice between two matching metadata reads', async () => {
  for (const mode of ['development_assignment_v04', 'development_voice_v04']) {
    const f = noticeReview(mode);
    f.expected.noticeVersion = f.approval.noticeVersion = 'notice-1.2';
    f.state.reply = (reply, n) => {
      if (n !== 2) return;
      if (mode === 'development_voice_v04') {
        reply.headers.set('content-type', 'audio/wav');
        reply.headers.delete('content-length');
      }
      reply.body = new ReadableStream({ start(c) {
        c.enqueue(f.audio.subarray(0, 4)); c.enqueue(f.audio.subarray(4)); c.close();
      } });
    };
    const result = await f.verify();
    assert.deepEqual(f.calls, [f.url, f.url + '/download', f.url]);
    assert.ok(Object.isFrozen(result));
    assert.deepEqual(result, { configurationDigest: routeConfigurationDigest(keySecret, f.resources),
      noticeSha256: f.expected.sha256, noticeBytesVerified: true });
    assert.equal(f.approval.noticeBytesVerified, undefined);
    assert.throws(() => require('../scripts/build-demo-assistant').reviewedRouteConfigurationDigest(
      keySecret, f.resources, f.input, { ...f.approval, ...result }));
  }
});

test('private notice verification refuses unbound reviews and prefilled evidence before any GET', async () => {
  for (const change of [
    f => { f.approval.noticeBytesVerified = true; }, f => { f.approval.noticeSha256 = f.expected.sha256; },
    f => { f.expected.noticeVersion = f.approval.noticeVersion = '_invalid'; },
    f => { f.expected.accountRef = f.connection.accountRef = f.approval.accountRef = '_invalid'; },
    f => { f.approval.mode = 'development_receipt_v04'; }, f => { f.approval.observedAt = f.state.at + 1; },
    f => { f.expected.noticeVersion = 'other'; }, f => { f.expected.noticeMediaName = 'other.wav'; },
    f => { f.resources.voice.phone_number = f.approval.testCaller; },
    f => { f.resources.number.caller_id_name_enabled = true; },
    f => { f.resources.voice.usage_payment_method = 'channel'; },
    f => { f.expected.updatedAt = '2025-10-01T00:00:00Z'; }, f => { f.expected.contentType = 'audio/mp3'; },
    f => { f.expected.sha256 = 'invalid'; }, f => { f.expected.byteLength = 0; },
    f => { f.expected.byteLength = 20 * 1024 * 1024; }, f => { f.connection.environment = 'Production'; },
    f => { f.connection.readOnly = false; }, f => { f.connection.accountRef = 'other'; },
    f => { f.connection.retries = 1; }, f => { f.connection.connectionId = 'other'; },
    f => { f.input.instructions += ' changed'; }, f => { f.settings.timeoutMs = 0; },
    f => { f.state.at = f.approval.expiresAt; },
    f => { f.resources.media.media_name = f.expected.noticeMediaName = f.approval.noticeMediaName = '../other'; },
  ]) {
    const f = noticeReview();
    change(f);
    await assert.rejects(f.verify(), { message: 'Demo notice review unavailable.' });
    assert.equal(f.calls.length, 0);
  }
});

test('a partial, changed, redirected or inaccessible notice cannot authorize the original route', async () => {
  for (const change of [
    r => { r.url += '?other'; }, r => { r.url = ''; }, r => { r.status = 206; }, r => { r.redirected = true; },
    r => r.headers.set('content-encoding', 'gzip'), r => r.headers.set('content-range', 'bytes 0-1/2'),
    r => r.headers.set('content-length', '9999'), r => r.headers.set('content-type', 'audio/mp3'),
    r => { r.body = new Response('truncated').body; }, (r, f) => { r.body = new Response(Buffer.alloc(f.audio.length)).body; },
    (r, f) => { r.body = new Response(Buffer.alloc(f.audio.length + 1)).body; },
    (r, f) => { f.connection.enabled = false; }, (r, f) => { f.state.at = f.connection.expiresAt; },
    (r, f) => { f.connection.fetch = async () => r; }, () => { throw Error('private failure detail'); },
  ]) {
    const f = noticeReview();
    f.state.reply = (r, n) => { if (n === 2) change(r, f); };
    await assert.rejects(f.verify(), { message: 'Demo notice review unavailable.' });
    assert.equal(f.calls.length, 2);
  }
});

test('a changed media revision or approved input during notice review is held without retry', async () => {
  for (const step of [1, 3]) for (const change of [
    (r, f) => { r.body = Response.json({ data: { ...f.resources.media, updated_at: '2025-01-01T00:00:00Z' } }).body; },
    r => { r.body = new Response('{"data":{},"data":{}}').body; },
    (r, f) => { f.approval.noticeVersion = 'other'; }, (r, f) => { f.expected.sha256 = 'a'.repeat(64); },
    (r, f) => { f.resources.version.greeting += ' changed'; },
  ]) {
    const f = noticeReview();
    f.state.reply = (r, n) => {
      if (n !== step) return;
      r.headers.delete('content-length');
      change(r, f);
    };
    await assert.rejects(f.verify(), { message: 'Demo notice review unavailable.' });
    assert.equal(f.calls.length, step);
  }
});

test('a stalled notice download is cancelled under the original deadline without a later read', async () => {
  const f = noticeReview();
  let signal, cancelled = false;
  f.settings.timeoutMs = 150;
  f.state.reply = (r, n, init) => {
    if (n !== 2) return;
    signal = init.signal;
    r.body = new ReadableStream({ cancel() { cancelled = true; } });
  };
  await assert.rejects(f.verify(), { message: 'Demo notice review unavailable.' });
  assert.equal(signal.aborted, true);
  assert.equal(cancelled, true);
  assert.equal(f.calls.length, 2);
});

test('assistant creation produces a private request, distinct from both corresponding provider reads', async () => {
  const { assistantCreateBody, reviewedRouteConfigurationDigest } = require('../scripts/build-demo-assistant');
  for (const model of [template.model, 'moonshotai/Kimi-K2.6']) {
    const input = { ...reviewInput(), model };
    if (model !== template.model) delete input.llmSecretName;
    const body = assistantCreateBody(input);
    assert.ok(Object.isFrozen(body) && Object.isFrozen(body.tools[1].webhook.headers));
    assert.equal(body.llm_api_key_ref, input.llmSecretName);
    assert.equal(Object.hasOwn(body, 'llm_api_key_ref'), model === template.model);
    assert.equal(body.transcription.model, input.transcriptionModel);
    assert.equal(body.voice_settings.voice, input.voice);
    assert.deepEqual(body.tools[0], { type: 'hangup', hangup: {} });
    assert.equal(body.tools[1].timeout_ms, input.timeoutMs);
    assert.equal(body.tools[1].webhook.preset_body_fields.visit_ref, '{{visit_ref}}');
    assert.equal(body.tools[1].webhook.url, input.origin + '/server/demo_voice/final-intake');
    assert.equal(body.tools[1].webhook.async, false);
    assert.equal(body.telephony_settings.time_limit_secs, 60);
    assert.deepEqual(body.observability_settings, { status: 'disabled', prompt_sync: 'disabled' });
    assert.deepEqual(body.enabled_features, ['telephony']);
    assert.doesNotMatch(JSON.stringify(body), /"shared"|"id"|"version_id"|"tool_ids"|"dynamic_variables"|"fallback_config"/);
    const { approval, resources, read } = model === template.model ? setup() : isolatedRoute();
    approval.model = model;
    approval.templateDigest = receptionistTemplate(model).digest;
    approval.webhookUrl = resources.application.webhook_event_url = input.origin + '/server/demo_voice/admit';
    for (const row of [resources.assistant, resources.version]) {
      for (const key of Object.keys(row)) if (!['id', 'version_id'].includes(key)) delete row[key];
      Object.assign(row, JSON.parse(JSON.stringify(body)));
      for (const tool of row.tools) tool.shared = false;
      if (approval.isolatedDefaults) {
        row.telephony_settings.default_texml_app_id = approval.isolatedDefaults.texmlAppId;
        row.messaging_settings = { default_messaging_profile_id: approval.isolatedDefaults.messagingProfileId };
      }
    }
    delete resources.version.tools[1].webhook.async;
    resources.version.tools.reverse();
    approval.configurationDigest = reviewedRouteConfigurationDigest(keySecret, resources, input, approval);
    assert.equal(approval.configurationDigest, routeConfigurationDigest(keySecret, resources));
    assert.equal((await read(ref)).length, 1);
    if (approval.isolatedDefaults) {
      const unsafe = { ...resources, texml: { ...resources.texml, active: true } };
      assert.throws(() => reviewedRouteConfigurationDigest(keySecret, unsafe, input, approval));
      const defaults = { ...approval.isolatedDefaults, alternateIngressExcluded: false };
      assert.throws(() => reviewedRouteConfigurationDigest(keySecret, resources, input, { ...approval, isolatedDefaults: defaults }));
    }
    for (const change of [
      row => { row.instructions += ' Changed'; }, row => { row.greeting += ' Changed'; },
      row => { row.voice_settings.voice = 'Telnyx.Ultra.Asher'; },
      row => { row.transcription.model = 'distil-whisper/distil-large-v2'; },
      row => { row.telephony_settings.time_limit_secs = 50; },
      row => { row.llm_api_key_ref = 'different'; },
      row => { row.tools.find(t => t.type === 'webhook').webhook.description += ' Changed'; },
      row => { row.tools.find(t => t.type === 'webhook').webhook.headers[0].value =
        'Bearer {{#integration_secret}}other{{/integration_secret}}'; },
      row => { row.fallback_config = {}; }, row => { row.observability_settings.prompt_sync = 'enabled'; },
    ]) {
      const changed = structuredClone(resources);
      change(changed.assistant);
      change(changed.version);
      assert.throws(() => reviewedRouteConfigurationDigest(keySecret, changed, input, approval),
        { message: 'Demo assistant review unavailable.' });
    }
    for (const overrides of [{ intakeReplyBudgetMs: 1000 }, { maxCallSeconds: 91 }, { mode: 'development_receipt_v04' }]) {
      assert.throws(() => reviewedRouteConfigurationDigest(keySecret, resources, input, { ...approval, ...overrides }));
    }
  }
});

test('assistant creation rejects missing private inputs and unsafe overrides without echoing them', () => {
  const { assistantCreateBody } = require('../scripts/build-demo-assistant');
  const source = reviewInput();
  for (const change of [
    ...Object.keys(source).map(key => ({ [key]: undefined })),
    { model: 'moonshotai/Kimi-K2.6' }, { model: 'other' }, { id: 'synthetic-id' }, { tools: [] },
    { voice: 'Telnyx.Ultra.{{company_name}}' }, { transcriptionModel: 'fallback' },
    { name: 'Synthetic\nName' }, { instructions: 'Unapproved {{visit_ref}}' },
    { greeting: 'Static' }, { description: '{{visit_ref}}' }, { origin: 'https://example.invalid' },
    { integrationSecretName: source.llmSecretName }, { llmSecretName: 'invalid reference' },
    { integrationSecretName: 'sk-example' }, { llmSecretName: 'sk-example' },
    { intakeReplyBudgetMs: source.timeoutMs }, { maxCallSeconds: 59 }, { assistantSeconds: 29 },
    { timeoutMs: 90001 }, { timeoutMs: '5000' }, { maxCallSeconds: 3601 },
  ]) assert.throws(() => assistantCreateBody({ ...source, ...change }), { message: 'Demo assistant configuration unavailable.' });
});

test('matching records with missing speech or model settings cannot admit a new call', async () => {
  for (const change of [
    row => { delete row.llm_api_key_ref; }, row => { row.llm_api_key_ref = ''; },
    row => { delete row.voice_settings; }, row => { row.voice_settings.voice = ''; },
    row => { row.voice_settings.voice = 'Telnyx.Ultra.{{company_name}}'; },
    row => { row.voice_settings.api_key_ref = 'other'; }, row => { delete row.transcription; },
    row => { delete row.transcription.model; }, row => { row.transcription.language = 'auto'; },
    row => { row.transcription.api_key_ref = 'other'; }, row => { delete row.tools[0].hangup; },
    row => { row.tools[0].hangup = null; }, row => { row.tool_ids = ['other']; },
    row => { row.observability_settings.prompt_sync = 'enabled'; }, row => { delete row.observability_settings.prompt_sync; },
    row => { row.telephony_settings.time_limit_secs = 29; }, row => { row.tools[1].timeout_ms = 61000; },
    row => { row.tools[1].webhook.headers[0].value = 'Bearer {{#integration_secret}}sk-example{{/integration_secret}}'; },
  ]) {
    const f = setup();
    for (const row of [f.resources.assistant, f.resources.version]) change(row);
    f.approval.configurationDigest = routeConfigurationDigest(keySecret, f.resources);
    assert.deepEqual(await f.read(ref), []);
  }
});

test('the private final tool adds reviewed provider fields without changing the public schema', () => {
  const input = { model: template.model, origin: 'https://example.development.catalystserverless.com',
    description: 'Synthetic intake fixture', integrationSecretName: 'fixture', timeoutMs: 5000 };
  const tool = finalIntakeTool(input);
  assert.equal(tool.timeout_ms, input.timeoutMs);
  assert.equal(Object.hasOwn(tool.webhook, 'timeout_ms'), false);
  assert.equal(template.finalTool.timeout_ms, undefined);
  for (const timeoutMs of [undefined, null, 0, -1, 0.5, '5000', Infinity]) {
    assert.throws(() => finalIntakeTool({ ...input, timeoutMs }));
  }
  assert.equal(tool.webhook.url, input.origin + '/server/demo_voice/final-intake');
  assert.equal(tool.webhook.description, input.description);
  assert.deepEqual(tool.webhook.headers, [{ name: 'Authorization',
    value: 'Bearer {{#integration_secret}}fixture{{/integration_secret}}' }]);
  assert.ok(Object.isFrozen(tool.webhook.headers[0]));
  assert.equal(template.finalTool.webhook.description, undefined);
  for (const patch of [{ description: '' }, { description: ' ' }, { description: null },
    { integrationSecretName: 'wrong}}' }, { origin: input.origin + '/another-path' }]) {
    assert.throws(() => finalIntakeTool({ ...input, ...patch }));
  }
});

test('Development routing binds both versions of the intake tool to the same isolated Catalyst function', async () => {
  const base = 'https://demo.development.catalystserverless.com';
  const prefix = base + '/server/demo_voice';
  for (const [event, tool, allowed] of [
    [prefix, prefix, true], [base, base, false], [prefix, base, false],
    [prefix, base + '/server/demo_operator', false], [prefix, origin, false],
    ...['https://demo.catalystserverless.com', 'https://demo.development.catalystserverless.com:444']
      .map(url => [url, url, false]),
  ]) {
    const { approval, resources, read } = setup();
    approval.webhookUrl = resources.application.webhook_event_url = event + '/admit';
    resources.assistant.tools[1].webhook.url = prefix + '/final-intake';
    resources.version.tools[1].webhook.url = tool + '/final-intake';
    approval.configurationDigest = routeConfigurationDigest(keySecret, resources);
    assert.equal((await read(ref)).length, allowed ? 1 : 0);
  }
});

test('named playback requires reviewed WAV or MP3 media even when the whole route was re-pinned', async () => {
  for (const contentType of ['audio/wav', 'audio/x-wav', 'audio/mpeg', 'audio/mp3', 'audio/ogg', 'audio/aac',
    'audio/mpegurl', 'audio/wav-invalid', 'video/mp4', null]) {
    const { resources, approval, read } = setup({ noticeMediaName: 'notice' });
    resources.media.content_type = contentType;
    approval.configurationDigest = routeConfigurationDigest(keySecret, resources);
    const accepted = ['audio/wav', 'audio/x-wav', 'audio/mpeg', 'audio/mp3'].includes(contentType);
    assert.equal((await read(ref)).length, accepted ? 1 : 0, contentType);
  }
});

test('reads one application and dedicated line by GET, verifies approval twice and exposes only the runtime fields', async () => {
  const f = setup();
  assert.deepEqual(await f.read(ref), [{ visitKey: ref.visitKey, connectionId: 'app', status: 'verified_active',
    receivingLine: route.receivingLine, testCaller: route.testCaller, modifiedAt: route.routeModifiedAt,
    webhookUrl: route.inboundWebhookUrl, noticeVersion: route.noticeVersion, noticeMediaName: 'notice.wav',
    assistantId: 'agent', assistantVersionId: 'release-7', model: template.model, templateDigest: template.digest,
    autoAnswerAgent: false, fallback: false, immutableRelease: true, crossCallMemory: false,
    recording: false, retention: false, preConsentMediaIsolated: true }]);
  assert.deepEqual(f.observations, [ref, ref]);
  assert.deepEqual(f.calls.map(c => c.path).sort(), Object.keys(f.paths).sort());
  assert.ok(f.calls.every(c => c.method === 'GET' && c.signal.aborted && !c.body));
  const reversed = Object.fromEntries(Object.entries(f.resources).reverse());
  assert.equal(routeConfigurationDigest(keySecret, reversed), f.approval.configurationDigest);
});

function managed(f, transform = response => response) {
  const { request, ...options } = f.options;
  const connection = { enabled: true, readOnly: true, retries: 0, environment: 'Development',
    connectionId: 'audit', accountRef, expiresAt: NOW + 60000,
    async fetch(url, init) {
      const path = url.slice('https://api.telnyx.com'.length);
      assert.equal(url, 'https://api.telnyx.com' + path);
      assert.equal(init.method, 'GET');
      assert.equal(init.redirect, 'error');
      assert.equal(init.cache, 'no-store');
      assert.deepEqual(init.headers, { accept: 'application/json' });
      const result = await request({ path, signal: init.signal });
      const response = Response.json(result.body);
      return path.includes('/media/') ? transform(response) : response;
    } };
  return { ...options, connection };
}

function worker(f) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const { connection, readApproval } = managed(f);
  const commands = [];
  const proofs = [];
  let admission;
  const telnyx = { publicKey, assistantId: 'agent', assistantVersionId: 'release-7',
    toolSecret: 'synthetic-offline-only-tool-access-token', model: template.model, connectionId: 'app',
    noticeVersion: route.noticeVersion, noticeMediaName: 'notice.wav', templateRevision: 7,
    readback: { connection, accountRef, readApproval },
    watchdog: { maxStepMs: 10000, maxCallMs: 60000 },
    callIndex: { key: randomBytes(32), readEvidence(ref) {
      proofs.push(ref);
      return [{ ...ref, assistantId: 'agent', assistantVersionId: 'release-7', status: 'observed' }];
    } },
    readConsent(details) {
      return [{ ...details, observedAt: f.state.at, status: 'verified_active', noticeVersion: route.noticeVersion,
        receiptRef: 'receipt-a', preConsentAudio: 'discarded', fullHistory: true, playbackStartedAt: NOW + 200,
        playbackCompletedAt: NOW + 5300, gatherOpenedAt: NOW + 5350, digits: [{ at: NOW + 5500, releasedAt: NOW + 5600,
          digit: '1', held: false, buffered: false }] }];
    },
    effects: { claimCommand: () => randomUUID(), claimNotification: () => null,
      verifyNotification() { assert.fail('unexpected notification'); },
      commit(...args) { assert.equal(args[0], 'admission'); assert.equal(admission, undefined); admission = args; return true; },
      verify(...args) { assert.deepEqual(args, admission); } },
    request({ method, path, body }) {
      assert.equal(method, 'POST');
      commands.push({ path, body });
      return { status: 200, body: { data: { result: 'ok', conversation_id: 'conversation-a' } } };
    } };
  return { telnyx, connection, commands, privateKey, proofs };
}

function voiceFixture() {
  const mode = 'development_voice_v04';
  const inboundWebhookUrl = 'https://example.development.catalystserverless.com/server/demo_voice/admit';
  const f = setup({ mode, route: { ...route, inboundWebhookUrl } });
  const { telnyx, connection, commands } = worker(f);
  telnyx.tablet = { readApproval: () => [] };
  const options = { mode, keySecret, timeoutMs: 300, now: f.options.now, readConfirmation: () => [], telnyx };
  const send = telnyx.request;
  telnyx.request = async (input, recheck) => {
    await f.state.beforeSend?.();
    await recheck();
    return send(input);
  };
  const bind = () => bindVoiceReadback(options);
  const packet = (action, signal = AbortSignal.timeout(1000)) => ({ method: 'POST',
    path: '/v2/calls/v3%3Asynthetic/actions/' + action, body: { command_id: randomUUID() }, signal });
  return { ...f, options, bind, telnyx, connection, commands, packet };
}

test('Development assignment and voice require the reviewed number with metered usage and no name lookup', async () => {
  const { bindAssignmentReadback } = require('./telnyx-route');
  for (const purpose of ['assignment', 'voice']) {
    for (const [resource, field, value, accepted] of [
      ['voice', 'phone_number', undefined, true],
      ['voice', 'phone_number', route.receivingLine, true],
      ['voice', 'phone_number', route.testCaller, false],
      ['voice', 'phone_number', null, false],
      ['voice', 'usage_payment_method', 'channel', false],
      ['voice', 'usage_payment_method', undefined, false],
      ...['number', 'voice'].flatMap(source =>
        [true, 'false', undefined].map(v => [source, 'caller_id_name_enabled', v, false])),
    ]) {
      const f = voiceFixture();
      f.approval.mode = 'development_' + purpose + '_v04';
      if (value === undefined) delete f.resources[resource][field];
      else f.resources[resource][field] = value;
      f.approval.configurationDigest = routeConfigurationDigest(keySecret, f.resources);
      const reader = purpose === 'assignment' ? bindAssignmentReadback(f.options, () => {}) : f.bind();
      assert.equal((await reader.readRoute(ref)).length, accepted ? 1 : 0, [purpose, resource, field, value].join(' '));
      if (!accepted && purpose === 'voice') await assert.rejects(reader.request(f.packet('answer')));
      assert.deepEqual(f.commands, []);
    }
  }
});

test('a reviewed application must fit both the first command and event reply budgets', async () => {
  for (const [first, webhook, accepted] of [
    [4, 7, true], [4, 30, true], [3, 7, false], [2, 30, false], [10, 6, false], [10, 1, false],
    ...[undefined, null, 0, -1, 6.9, '10', 31].map(value => [5, value, false]),
  ]) {
    const f = voiceFixture();
    const app = f.resources.application;
    app.first_command_timeout_secs = first;
    if (webhook === undefined) delete app.webhook_timeout_secs;
    else app.webhook_timeout_secs = webhook;
    f.approval.configurationDigest = routeConfigurationDigest(keySecret, f.resources);
    const reader = f.bind();
    assert.equal((await reader.readRoute(ref)).length, accepted ? 1 : 0, String([first, webhook]));
    if (!accepted) await assert.rejects(reader.request(f.packet('answer')));
    assert.deepEqual(f.commands, []);
  }
});

test('both assistant versions require one effective synchronous tool window before voice use', async () => {
  for (const [timeout, nested, accepted] of [
    [2501, false, true], [2500, false, false], [1000, false, false], [5000, true, false],
    [undefined, true, false], [undefined, false, false], [null, false, false], [0, false, false],
    ['5000', false, false], [4000.5, false, false], [90001, false, false],
  ]) {
    const f = voiceFixture();
    for (const row of [f.resources.assistant, f.resources.version]) {
      const tool = row.tools.find(t => t.type === 'webhook');
      if (timeout === undefined) delete tool.timeout_ms;
      else tool.timeout_ms = timeout;
      if (nested) tool.webhook.timeout_ms = 5000;
    }
    f.approval.configurationDigest = routeConfigurationDigest(keySecret, f.resources);
    const reader = f.bind();
    assert.equal((await reader.readRoute(ref)).length, accepted ? 1 : 0, String([timeout, nested]));
    if (!accepted) await assert.rejects(reader.request(f.packet('answer')));
    assert.deepEqual(f.commands, []);
  }
});

test('old receipt reviews remain readable without granting another assignment', async () => {
  const { bindAssignmentReadback, bindReceiptReadback } = require('./telnyx-route');
  for (const purpose of ['assignment', 'receipt', 'alias']) {
    const f = voiceFixture();
    f.approval.mode = 'development_' + purpose + '_v04';
    delete f.approval.eventReplyBudgetMs;
    delete f.approval.firstCommandBudgetMs;
    delete f.approval.intakeReplyBudgetMs;
    for (const row of [f.resources.assistant, f.resources.version]) {
      delete row.tools[1].timeout_ms;
      delete row.observability_settings.prompt_sync;
      delete row.voice_settings;
      delete row.transcription;
      delete row.llm_api_key_ref;
      delete row.greeting;
      row.instructions = 'Historical synthetic fixture';
    }
    delete f.resources.application.webhook_timeout_secs;
    delete f.resources.number.caller_id_name_enabled;
    delete f.resources.voice.caller_id_name_enabled;
    delete f.resources.voice.usage_payment_method;
    f.approval.configurationDigest = routeConfigurationDigest(keySecret, f.resources);
    const reader = purpose === 'assignment' ? bindAssignmentReadback(f.options, () => {})
      : bindReceiptReadback(f.options, purpose === 'alias' ? () => {} : undefined);
    assert.equal((await reader.readRoute(ref)).length, purpose === 'assignment' ? 0 : 1);
    assert.deepEqual(f.commands, []);
  }
});

test('a missing, malformed or changed timing approval cannot dispatch a voice command', async () => {
  for (const key of ['firstCommandBudgetMs', 'eventReplyBudgetMs', 'intakeReplyBudgetMs']) {
    for (const value of [undefined, null, '2500', 0, -10, 1.5, Number.MAX_SAFE_INTEGER]) {
      const f = voiceFixture();
      if (value === undefined) delete f.approval[key];
      else f.approval[key] = value;
      assert.deepEqual(await f.bind().readRoute(ref), []);
    }
    const f = voiceFixture();
    const reader = f.bind();
    assert.equal((await reader.readRoute(ref)).length, 1);
    reader.requireAnswerWindow(NOW);
    f.approval[key]--;
    await assert.rejects(reader.request(f.packet('answer')));
    assert.deepEqual(f.commands, []);
  }
});

test('Development voice pins one purpose, one account and separate command and evidence readers', async () => {
  const f = voiceFixture();
  for (const patch of [{ mode: 'offline_synthetic_v04' }, { mailReaderOnly: true },
    { readConfirmation: f.telnyx.readConsent }, { readConfirmation: f.telnyx.tablet.readApproval }]) {
    assert.throws(() => bindVoiceReadback({ ...f.options, ...patch }));
  }
  for (const patch of [{ readRoute: f.read }, { request: f.connection.fetch },
    { readConversation: () => [] }, { watchdog: { ...f.telnyx.watchdog, get: f.read } },
    { callIndex: { ...f.telnyx.callIndex, get: f.read } }]) {
    assert.throws(() => bindVoiceReadback({ ...f.options, telnyx: { ...f.telnyx, ...patch } }));
  }
  for (const mode of ['offline_synthetic_v04', 'development_receipt_v04', 'development_alias_v04',
    'development_assignment_v04']) {
    f.approval.mode = mode;
    assert.deepEqual(await f.bind().readRoute(ref), []);
  }
  assert.deepEqual(f.calls, []);
  const reader = f.bind();
  assert.ok(Object.isFrozen(reader) && Object.isFrozen(reader.callIndex) && Object.isFrozen(reader.watchdog));
  assert.deepEqual(Object.keys(reader).sort(),
    ['callIndex', 'current', 'readConsent', 'readRoute', 'replyDeadline', 'replyStatus', 'request', 'requireAnswerWindow', 'watchdog']);
  assert.throws(() => reader.watchdog.get({ method: 'GET', path: '/v2/connections/other/active_calls' }));
  assert.throws(() => reader.callIndex.get({ method: 'GET', path: '/v2/calls/call' }));
  await assert.rejects(reader.request(f.packet('answer')));
  assert.deepEqual(f.commands, []);
});

test('Development voice rechecks the pinned approval before handoff and again after credential lookup', async () => {
  for (const action of ['answer', 'playback_start', 'gather', 'ai_assistant_start']) {
    const f = voiceFixture();
    const reader = f.bind();
    const [result] = await reader.readRoute(ref);
    assert.equal(result.visitKey, ref.visitKey);
    assert.equal(result.recheckApproval, undefined);
    assert.equal(result.firstCommandBudgetMs, undefined);
    if (action === 'answer') reader.requireAnswerWindow(NOW);
    assert.equal(f.calls.length, 8);
    assert.equal(f.observations.length, 2);
    f.state.beforeSend = () => assert.equal(f.observations.length, 3);
    const { path, body, ...rest } = f.packet(action);
    await reader.request({ path, body, ...rest });
    assert.equal(f.observations.length, 4);
    assert.deepEqual(f.commands, [{ path, body }]);
  }
});

test('a spent or expired reply window cannot cancel a saved intake or acknowledge it as timely', async t => {
  let tick = 0;
  t.mock.method(performance, 'now', () => tick);
  for (const tool of [false, true]) {
    const f = voiceFixture();
    const reader = f.bind();
    assert.equal(reader.replyStatus(tool), 409);
    await reader.readRoute(ref);
    assert.equal(reader.replyDeadline(tool, tick + 10), tick + 10);
    assert.equal(reader.replyStatus(tool), 200);
    tick += 10;
    assert.equal(reader.replyStatus(tool), tool ? 409 : 503);
    assert.equal(reader.replyDeadline(tool, tick + 1000), tick);
    f.state.at = f.approval.expiresAt;
    assert.equal(reader.replyDeadline(tool), null);
    assert.equal(reader.replyStatus(tool), 409);
  }
});

test('a nonterminal callback may not return success at its event deadline', async t => {
  let tick = 0;
  t.mock.method(performance, 'now', () => tick);
  const f = voiceFixture();
  const reader = f.bind();
  await reader.readRoute(ref);
  assert.equal(reader.replyStatus(false), 200);
  tick = f.approval.eventReplyBudgetMs;
  assert.equal(reader.replyStatus(false), 409);
  assert.deepEqual(f.commands, []);
});

test('pickup deadlines retain the original event and tool budgets through route refresh', async t => {
  let elapsed = 700;
  t.mock.method(performance, 'now', () => elapsed);
  const f = voiceFixture();
  f.options.callbackStarted = 100;
  const reader = f.bind();
  assert.equal(reader.replyDeadline(false), null);
  for (const at of [800, 1100]) {
    elapsed = at;
    const [result] = await reader.readRoute(ref);
    assert.equal(result.eventReplyBudgetMs, undefined);
    assert.equal(result.intakeReplyBudgetMs, undefined);
    assert.equal(reader.replyDeadline(false), 100 + f.approval.eventReplyBudgetMs);
    assert.equal(reader.replyDeadline(true), 100 + f.approval.intakeReplyBudgetMs);
  }
});

test('Answer requires the original initiation and cannot reset the budget by refreshing approval', async t => {
  let elapsed = 0;
  t.mock.method(performance, 'now', () => elapsed);
  for (const fault of ['missing initiation', 'elapsed during login', 'within budget']) {
    const f = voiceFixture();
    const reader = f.bind();
    assert.equal((await reader.readRoute(ref)).length, 1);
    if (fault !== 'missing initiation') {
      // Some of the budget was already spent delivering the event.
      reader.requireAnswerWindow(NOW - 1000);
      assert.throws(() => reader.requireAnswerWindow(NOW));
      elapsed += f.approval.firstCommandBudgetMs - 1001;
      assert.equal((await reader.readRoute(ref)).length, 1);
      if (fault === 'elapsed during login') f.state.beforeSend = () => { elapsed++; };
    }
    const answer = reader.request(f.packet('answer'));
    if (fault === 'within budget') {
      await answer;
      assert.equal(f.commands.length, 1);
    } else {
      await assert.rejects(answer);
      assert.deepEqual(f.commands, []);
    }
  }
});

test('Development voice rejects non-call commands, route replacements and stale grants without rearming', async () => {
  const f = voiceFixture();
  const reader = f.bind();
  await reader.readRoute(ref);
  const input = f.packet('answer');
  for (const patch of [{ method: 'GET' }, { path: '/v2/calls' }, { path: input.path + '?redirect=other' },
    { path: '/v2/calls/v3%2Fsynthetic/actions/answer' }, { path: input.path.replace('answer', 'transfer') },
    { path: input.path.replace('answer', 'hangup/extra') }, { signal: AbortSignal.abort() }]) {
    await assert.rejects(reader.request({ ...input, ...patch }));
  }
  assert.equal(f.observations.length, 2);
  const original = f.approval.noticeSha256;
  f.approval.noticeSha256 = 'a'.repeat(64);
  assert.deepEqual(await reader.readRoute(ref), []);
  f.approval.noticeSha256 = original;
  await assert.rejects(reader.request(input));
  assert.deepEqual(f.commands, []);
});

test('revocation, timeout or expiration during a Development voice dispatch still permits containment', async () => {
  for (const failure of ['approval', 'expiry', 'credentials', 'reader', 'timeout', 'cancel']) {
    const f = voiceFixture();
    const controller = new AbortController();
    const late = Promise.withResolvers();
    if (failure === 'expiry') f.approval.expiresAt = NOW + 5000;
    if (failure === 'timeout') {
      f.options.timeoutMs = 200;
      const approval = f.telnyx.readback.readApproval;
      f.telnyx.readback.readApproval = (...args) => f.observations.length < 2 ? approval(...args) : late.promise;
    }
    const reader = f.bind();
    assert.equal((await reader.readRoute(ref)).length, 1);
    if (failure === 'approval') f.approval.status = 'revoked';
    if (failure === 'expiry') f.state.beforeSend = () => { f.state.at = f.approval.expiresAt; };
    if (failure === 'credentials') f.state.beforeSend = () => { f.approval.status = 'revoked'; };
    if (failure === 'reader') f.state.beforeSend = () => { f.connection.enabled = false; };
    if (failure === 'cancel') f.state.beforeSend = () => controller.abort();
    await assert.rejects(reader.request(f.packet('ai_assistant_start', controller.signal)));
    late.resolve([f.approval]);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.commands, []);
    delete f.state.beforeSend;
    const hangup = f.packet('hangup');
    await reader.request(hangup);
    assert.deepEqual(f.commands, [{ path: hangup.path, body: hangup.body }]);
  }
});

test('managed worker rejects mixed transports, foreign approvals and cross-purpose GETs before I/O', async () => {
  const f = setup();
  const { telnyx, connection } = worker(f);
  const config = { mode: 'offline_synthetic_v04', keySecret, timeoutMs: 300, now: f.options.now, telnyx };
  for (const patch of [{ readRoute: f.read }, { readConversation: () => [] }, { request: connection.fetch },
    { callIndex: { ...telnyx.callIndex, get: f.options.request } }, { watchdog: { ...telnyx.watchdog, get: f.options.request } }]) {
    assert.throws(() => bindTelnyxReadback({ ...config, telnyx: { ...telnyx, ...patch } }));
  }
  assert.throws(() => bindTelnyxReadback({ ...config, mailReaderOnly: true }));
  const bound = bindTelnyxReadback(config);
  assert.equal(Object.hasOwn(bound, 'readback'), false);
  f.approval.connectionId = 'other';
  assert.deepEqual(await bound.readRoute(ref), []);
  const signal = AbortSignal.timeout(500);
  for (const [reader, path] of [[bound.watchdog, '/v2/connections/other/active_calls'],
    [bound.watchdog, '/v2/calls/a/actions/answer'], [bound.watchdog, '/v2/ai/conversations/a'],
    [bound.callIndex, '/v2/calls/v3%3Aa'], [bound.callIndex, '/v2/ai/conversations/a%2Fmessages']]) {
    assert.throws(() => reader.get({ method: 'GET', path, signal }));
  }
  assert.equal(f.calls.length, 0);
});

test('the managed connection must remain current at command dispatch and on direct route approval', async () => {
  const f = setup();
  const { telnyx, commands, connection } = worker(f);
  const bound = bindTelnyxReadback({ mode: 'offline_synthetic_v04', keySecret, timeoutMs: 300, now: f.options.now, telnyx });
  const command = action => bound.request({ method: 'POST', path: '/v2/calls/v3%3Asynthetic/actions/' + action, body: {} });
  f.state.at = connection.expiresAt;
  for (const action of ['answer', 'playback_start', 'gather', 'ai_assistant_start']) {
    await assert.rejects(async () => command(action));
  }
  assert.equal(commands.length, 0);
  await command('hangup');
  assert.equal(commands.length, 1);

  const direct = setup();
  const config = managed(direct);
  const read = config.readApproval;
  config.readApproval = async (...args) => {
    const rows = await read(...args);
    if (direct.calls.length === 8) config.connection.enabled = false;
    return rows;
  };
  assert.deepEqual(await createTelnyxRouteReader(config)(ref), []);
  assert.equal(direct.calls.length, 8);
});

test('the monitor must recheck the grant after its final asynchronous evaluation', async () => {
  const { createWatchdog } = require('./telnyx-watchdog');
  const f = setup();
  const { telnyx, connection } = worker(f);
  const bound = bindTelnyxReadback({ mode: 'offline_synthetic_v04', keySecret, timeoutMs: 300, now: f.options.now, telnyx });
  const leg = { record_type: 'call', call_session_id: 'session', call_leg_id: 'leg', call_control_id: 'control' };
  f.paths['/v2/connections/app/active_calls'] = { data: [leg], meta: { total_items: 1 } };
  f.paths['/v2/calls/control'] = { data: { ...leg, is_alive: true } };
  const inspect = createWatchdog({ settings: bound.watchdog, connectionId: 'app', timeoutMs: 300, now: f.options.now,
    evaluate: async () => async () => { connection.enabled = false; return NOW + 1; },
    stop: () => assert.fail('unexpected command'), unresolved: () => false });
  assert.equal(await inspect(), 'hold');
  assert.equal(connection.enabled, false);
});

async function signedWorker(t, configure) {
  const f = setup();
  const desk = fixture(t);
  const candidate = worker(f);
  configure?.(candidate);
  const { telnyx, commands, privateKey } = candidate;
  const app = desk.start({ telnyx });
  assert.equal((await desk.post('prepare', 0, 'operations', app)).status, 303);
  const leg = { call_session_id: 'session-a', call_leg_id: 'leg-a', call_control_id: 'v3:synthetic' };
  const active = '/v2/connections/app/active_calls';
  const status = '/v2/calls/v3%3Asynthetic';
  const conversation = '/v2/ai/conversations/conversation-a';
  f.paths[active] = { data: [{ record_type: 'call', ...leg }], meta: { total_items: 1, next: null, previous: null } };
  f.paths[status] = { data: { record_type: 'call', ...leg, is_alive: true } };
  f.paths[conversation] = { data: { id: 'conversation-a',
    metadata: { assistant_id: 'agent', assistant_version_id: 'release-7' } } };
  async function send(type, ms, fields = {}) {
    const at = f.state.at = desk.state.at = NOW + ms;
    const body = Buffer.from(JSON.stringify({ data: { id: randomUUID(), record_type: 'event', event_type: 'call.' + type,
      occurred_at: new Date(at).toISOString(), payload: { ...leg, connection_id: 'app', ...fields } } }));
    const timestamp = String(Math.floor(at / 1000));
    const signature = sign(null, Buffer.concat([Buffer.from(timestamp + '|'), body]), privateKey);
    const headers = new Headers({ 'telnyx-timestamp': timestamp, 'telnyx-signature-ed25519': signature.toString('base64') });
    return app.telnyx.receive({ body, headers });
  }
  const initiate = () => send('initiated', 10, { direction: 'incoming', from: route.testCaller, to: route.receivingLine });
  async function gather() {
    assert.equal(await initiate(), 'observed');
    assert.equal(await send('answered', 100), 'observed');
    assert.equal(await send('playback.started', 200, { media_name: 'notice.wav', overlay: false }), 'observed');
    assert.equal(await send('playback.ended', 5300, { media_name: 'notice.wav', overlay: false, status: 'completed' }), 'observed');
    assert.equal(await send('dtmf.received', 5500, { digit: '1' }), 'observed');
    return send('gather.ended', 6700, { digits: '1', status: 'valid', gather_id: commands.at(-1).body.gather_id });
  }
  return { ...candidate, app, desk, f, status, send, initiate, gather };
}

test('reader revoked during final route approval cannot answer the signed leg', async t => {
  const { initiate, commands, connection } = await signedWorker(t, ({ telnyx, connection }) => {
    const read = telnyx.readback.readApproval;
    let checks = 0;
    telnyx.readback.readApproval = async (...args) => {
      const rows = await read(...args);
      // The initial route and the claimed answer each check approval before and after the GETs.
      if (++checks === 4) connection.enabled = false;
      return rows;
    };
  });
  assert.equal(await initiate(), 'hold');
  assert.equal(connection.enabled, false);
  assert.deepEqual(commands.map(c => c.path.split('/').at(-1)), ['hangup']);
});

test('reader revoked during the last consent check prevents AI start and permits containment', async t => {
  const { gather, commands, connection } = await signedWorker(t, ({ telnyx, connection }) => {
    const read = telnyx.readConsent;
    let checks = 0;
    telnyx.readConsent = async (...args) => {
      const rows = await read(...args);
      if (++checks === 2) connection.enabled = false;
      return rows;
    };
  });
  assert.equal(await gather(), 'hold');
  assert.equal(connection.enabled, false);
  assert.deepEqual(commands.map(c => c.path.split('/').at(-1)), ['answer', 'playback_start', 'gather', 'hangup']);
});

test('reader revoked during monitor evidence cannot report an active watch', async t => {
  const { app, gather, send, proofs, connection } = await signedWorker(t, ({ telnyx, connection, proofs }) => {
    const read = telnyx.callIndex.readEvidence;
    telnyx.callIndex.readEvidence = async (...args) => {
      const rows = await read(...args);
      if (proofs.length === 2) connection.enabled = false;
      return rows;
    };
  });
  assert.equal(await gather(), 'started');
  assert.equal(await send('conversation.created', 6800, { conversation_id: 'conversation-a' }), 'waiting');
  assert.equal(await app.telnyx.inspect(), 'hold');
  assert.equal(connection.enabled, false);
  assert.equal(proofs.length, 2);
});

test('signed admission, private conversation and monitor share one bounded Development reader', async t => {
  const { f, desk, app, connection, commands, proofs, gather, send, status } = await signedWorker(t);
  assert.equal(await gather(), 'started');
  assert.equal(proofs.length, 0);
  assert.equal(await send('conversation.created', 6800, { conversation_id: 'conversation-a' }), 'waiting');
  assert.equal(await app.telnyx.inspect(), 'watching');
  assert.equal(proofs.length, 2);
  assert.ok(proofs.every(ref => ref.conversationId === 'conversation-a' && !ref.terminal));
  assert.deepEqual(new Set(f.calls.map(c => c.path)), new Set(Object.keys(f.paths)));
  f.paths[status].errors = [{ code: 'partial' }];
  assert.equal(await app.telnyx.inspect(), 'hold');
  const count = f.calls.length;
  connection.enabled = false;
  assert.equal(await app.telnyx.inspect(), 'hold');
  assert.equal(f.calls.length, count);
  assert.deepEqual(commands.map(c => c.path.split('/').at(-1)), ['answer', 'playback_start', 'gather', 'ai_assistant_start']);
  assert.equal(desk.state.submitted.length, 0);
});

test('a managed route connection reads only the approved resources and never accepts broader access', async () => {
  const f = setup();
  const config = managed(f);
  for (const patch of [{ enabled: false }, { accountRef: 'other' }, { environment: 'Production' },
    { readOnly: false }, { retries: 1 }, { fetch: globalThis.fetch }, { expiresAt: NOW }]) {
    assert.throws(() => createTelnyxRouteReader({ ...config, connection: { ...config.connection, ...patch } }));
  }
  assert.throws(() => createTelnyxRouteReader({ ...config, request: f.options.request }));
  assert.equal(f.calls.length, 0);
  const read = createTelnyxRouteReader(config);
  assert.equal((await read(ref)).length, 1);
  assert.deepEqual(f.calls.map(x => x.path).sort(), Object.keys(f.paths).sort());
  config.connection.connectionId = 'changed';
  assert.deepEqual(await read(ref), []);
  assert.equal(f.calls.length, 8);
});

test('route inspection holds on body ambiguity, rate limits, redirects or lost connection identity', async () => {
  const json = { headers: { 'content-type': 'application/json' } };
  for (const transform of [
    () => Response.redirect('https://example.invalid/'),
    () => Response.json({}, { status: 429 }),
    () => new Response('<html/>'),
    () => new Response(Buffer.from([0xff]), json),
    async r => new Response('{"data":null,' + (await r.text()).slice(1), json),
    async r => new Response(' '.repeat(256 * 1024) + await r.text(), json),
    () => { throw new Error('private transport failure'); },
  ]) {
    const f = setup();
    const read = createTelnyxRouteReader(managed(f, transform));
    assert.deepEqual(await read(ref), []);
    assert.equal(f.calls.length, 8);
  }
  const f = setup();
  const config = managed(f, r => { config.connection.readOnly = false; return r; });
  assert.deepEqual(await createTelnyxRouteReader(config)(ref), []);
});

test('approved defaults add exactly four managed GETs without retrieving the messaging profile', async () => {
  const expected = await setup().read(ref);
  assert.equal(expected.length, 1);
  for (const pages of [0, 1]) {
    const f = isolatedRoute();
    for (const path of f.lists) f.paths[path].meta.total_pages = pages;
    assert.deepEqual(await createTelnyxRouteReader(managed(f))(ref), expected);
    assert.deepEqual(f.observations, [ref, ref]);
    assert.equal(f.calls.length, 12);
    assert.deepEqual(f.calls.map(c => c.path).sort(), Object.keys(f.paths).sort());
  }
});

test('both default IDs and independent exclusion are required before any additional read', async () => {
  for (const change of [
    d => delete d.texmlAppId, d => delete d.messagingProfileId, d => d.texmlAppId = '../other',
    d => d.messagingProfileId = 'profile?query', d => d.alternateIngressExcluded = false,
    d => delete d.alternateIngressExcluded, d => d.unexpected = true,
  ]) {
    const f = isolatedRoute();
    change(f.approval.isolatedDefaults);
    assert.deepEqual(await f.read(ref), []);
    assert.equal(f.calls.length, 0);
  }
  const f = isolatedRoute();
  delete f.approval.isolatedDefaults;
  delete f.resources.texml;
  f.approval.configurationDigest = routeConfigurationDigest(keySecret, f.resources);
  assert.deepEqual(await f.read(ref), []);
  assert.equal(f.calls.length, 8);
});

test('both assistant reads must match the approved defaults and the inactive TeXML application', async () => {
  for (const change of [
    r => r.assistant.telephony_settings.default_texml_app_id = '987654321',
    r => delete r.version.telephony_settings.default_texml_app_id,
    r => r.version.messaging_settings.default_messaging_profile_id = 'bbbbbbbb-bbbb-4ccc-8ddd-111111111111',
    r => delete r.assistant.messaging_settings, r => r.texml.active = true, r => delete r.texml.active,
    r => r.texml.id = '987654321', r => r.texml.record_type = 'call_control_application',
    r => r.texml.inbound.sip_subdomain = 'alternate', r => r.texml.outbound.outbound_voice_profile_id = 'profile',
    r => r.texml.voice_fallback_url = origin,
  ]) {
    const f = isolatedRoute();
    change(f.resources);
    f.approval.configurationDigest = routeConfigurationDigest(keySecret, f.resources);
    assert.deepEqual(await f.read(ref), []);
  }
  const f = isolatedRoute();
  f.resources.texml.friendly_name = 'Changed after approval';
  assert.deepEqual(await f.read(ref), []);
});

test('each alternate route list must independently prove an empty first and only page', async () => {
  for (const path of isolatedRoute().lists) {
    for (const change of [
      row => row.data.push({ id: 'assigned' }), row => delete row.data, row => delete row.meta,
      row => row.meta.page_number = 2, row => row.meta.total_pages = 2, row => row.meta.total_results = 1,
    ]) {
      const f = isolatedRoute();
      change(f.paths[path]);
      assert.deepEqual(await f.read(ref), [], path);
    }
  }
});

test('no endpoint is queried on unknown, stale, unbound or unsupported permission', async () => {
  for (const patch of [{ accountRef: 'other' }, { visitKey: 'f'.repeat(64) }, { routeId: 'elsewhere' },
    { mode: 'production' }, { observedAt: NOW + 1 }, { expiresAt: NOW }, { status: 'revoked' },
    { numberId: '../wrong' }, { noticeMediaName: '../notice' }, { connectionId: 'other?bad' },
    { canaryDisabled: false }, { immutableRelease: false }, { preConsentMediaIsolated: undefined },
    { autoAnswerAgent: true }, { fallback: true }, { testCallerVerified: false }, { crossCallMemory: true },
    { noticeBytesVerified: false }, { toolAuthVerified: false }, { withdrawalVerified: false },
    { model: 'default' }, { templateDigest: '0'.repeat(64) }]) {
    const f = setup();
    Object.assign(f.approval, patch);
    assert.deepEqual(await f.read(ref), []);
    assert.equal(f.calls.length, 0);
  }
  const f = setup();
  assert.deepEqual(await f.read({ ...ref, connectionId: 'other' }), []);
  f.state.rows.push(f.approval);
  assert.deepEqual(await f.read(ref), []);
  assert.equal(f.calls.length, 0);
});

test('approved route requires an explicit empty rule list for the same assistant, even after re-pinning', async () => {
  for (const change of [
    c => c.assistant_id = 'different',
    c => delete c.rules,
    c => c.rules = null,
    c => c.rules = {},
    c => c.rules.push({ match: [], serve: { rollout: [{ version_id: 'other', weight: 25 }] } }),
    c => c.default_version = 'other',
    c => delete c.updated_at,
    c => c.created_at = new Date(route.routeModifiedAt + 1).toISOString(),
    c => c.updated_at = new Date(NOW).toISOString(),
  ]) {
    const f = setup();
    change(f.resources.canary);
    f.approval.configurationDigest = routeConfigurationDigest(keySecret, f.resources);
    assert.deepEqual(await f.read(ref), []);
  }
});

test('routing readback cannot be omitted, change since approval or interpret a 404 as disabled', async () => {
  const f = setup();
  const { canary, ...previous } = f.resources;
  assert.throws(() => routeConfigurationDigest(keySecret, previous));
  canary.created_at = new Date(route.routeModifiedAt - 1000).toISOString();
  assert.notEqual(routeConfigurationDigest(keySecret, f.resources), f.approval.configurationDigest);
  assert.deepEqual(await f.read(ref), []);
  canary.created_at = updated_at;
  const read = createTelnyxRouteReader({ ...f.options, async request(input) {
    const response = await f.options.request(input);
    if (input.path === canaryPath) response.status = 404;
    return response;
  } });
  assert.deepEqual(await read(ref), []);
  delete f.paths[canaryPath];
  assert.deepEqual(await f.read(ref), []);
});

test('both reviewed intake tools must wait for the server response', async () => {
  for (const value of [false, true, 'false', 0, null, {}]) {
    const { approval, resources, read } = setup();
    for (const row of [resources.assistant, resources.version]) row.tools[1].webhook.async = value;
    approval.configurationDigest = routeConfigurationDigest(keySecret, resources);
    assert.equal((await read(ref)).length, value === false ? 1 : 0);
  }
  const { approval, resources, read } = setup();
  resources.version.tools[1].webhook.async = false;
  approval.configurationDigest = routeConfigurationDigest(keySecret, resources);
  assert.equal((await read(ref)).length, 1);
});

test('new calls require a personalized greeting and the complete approved business context', async () => {
  for (const change of [
    row => { delete row.greeting; },
    row => { row.greeting = 'Static greeting'; row.instructions += ' {{company_name}}'; },
    row => { row.greeting = '{{company_name_extra}}'; },
    row => { row.greeting = '{{{company_name}}}'; },
    ...template.identity.businessVariables.filter(name => name !== 'company_name').map(name =>
      row => { row.instructions = row.instructions.replace('{{' + name + '}}', name); }),
    row => { row.instructions += ' {{services'; },
    row => { row.instructions += ' {{services_typo}}'; },
    row => { row.instructions += ' {{telnyx_current_time_Unknown/Zone}}'; },
    row => { row.instructions += ' {{telnyx_end_user_target}}'; },
    row => { row.instructions += ' {{call_control_id}}'; },
    row => { row.greeting += ' {{visit_ref}}'; },
    row => { row.instructions += ' {{ visit_ref }}'; },
    row => { row.description = '{{visit_ref}}'; },
    row => { row.telephony_settings.voicemail_detection = { on_voicemail_detected: {
      voicemail_message: { prompt: '{{visit_ref}}' } } }; },
    row => { row.tools[0].hangup = { description: '{{visit_ref}}' }; },
    row => { row.tools[1].webhook.description = '{{visit_ref}}'; },
    row => { row.tools[1].webhook.messages = [{ type: 'request_start', content: '{{visit_ref}}' }]; },
    row => { row.tools[1].webhook.messages = [{ type: 'request_start', content: '{{telnyx_end_user_target}}' }]; },
    row => { row.tools[0].hangup = { description: '{{call_control_id}}' }; },
    row => { row.telephony_settings.voicemail_detection = { on_voicemail_detected: {
      voicemail_message: { prompt: '{{telnyx_end_user_target}}' } } }; },
    row => { row.instructions = row.instructions.replace('{{trade}}', 'trade');
      row.tools[1].webhook.description = '{{trade}}'; },
  ]) {
    const f = voiceFixture();
    for (const row of [f.resources.assistant, f.resources.version]) change(row);
    f.approval.configurationDigest = routeConfigurationDigest(keySecret, f.resources);
    const reader = f.bind();
    assert.deepEqual(await reader.readRoute(ref), []);
    await assert.rejects(reader.request(f.packet('answer')));
    assert.deepEqual(f.commands, []);
  }
});

test('business context can span the greeting and instructions with native time and channel variables', async () => {
  const { approval, resources, read } = setup();
  for (const row of [resources.assistant, resources.version]) {
    row.greeting = 'Synthetic {{ company_name }} {{trade}} {{telnyx_current_weekday}}';
    row.instructions = '{{services}} {{business_hours}} {{service_area}} {{telnyx_conversation_channel}} '
      + '{{telnyx_current_time_of_day_America/Chicago}} {{ telnyx_current_time | date: "%I:%M %p", "America/Chicago" }}';
    row.tools[1].webhook.messages = [{ type: 'request_start', content: 'Synthetic message' }];
  }
  approval.configurationDigest = routeConfigurationDigest(keySecret, resources);
  assert.equal((await read(ref)).length, 1);
});

test('a fresh review cannot pair different call behavior under the same assistant version ID', async () => {
  for (const change of [
    row => { row.instructions += ' Other synthetic instructions'; },
    row => { row.greeting += ' Other synthetic greeting'; },
    row => { row.llm_api_key_ref = 'other-fixture'; },
    row => { row.voice_settings = { voice: 'other-voice' }; },
    row => { row.transcription = { model: 'other-model' }; },
    row => { row.interruption_settings = { enable: false }; },
    row => { row.telephony_settings.time_limit_secs = 45; },
    row => { row.privacy_settings.in_transit_data_locality = true; },
    row => { row.tools[0].hangup = { description: 'Different synthetic stop behavior' }; },
    row => { row.tools[1].timeout_ms = 2000; },
    row => { row.tools[1].webhook.async = true; },
  ]) {
    const { approval, resources, read } = setup();
    change(resources.version);
    approval.configurationDigest = routeConfigurationDigest(keySecret, resources);
    assert.deepEqual(await read(ref), []);
  }
});

test('version labels, timestamps and inline tool order can differ without changing call behavior', async () => {
  const { approval, resources, read } = setup();
  for (const row of [resources.assistant, resources.version]) {
    row.greeting = 'Synthetic greeting {{company_name}}';
    row.voice_settings = { voice: 'Telnyx.Ultra.Asher' };
    row.tools[0].hangup = { description: 'Synthetic stop' };
  }
  resources.version.version_name = 'Synthetic review';
  resources.version.version_created_at = updated_at;
  resources.version.tools.reverse();
  approval.configurationDigest = routeConfigurationDigest(keySecret, resources);
  assert.equal((await read(ref)).length, 1);
});

test('unsafe route, tool or privacy settings cannot be accepted even when included in a review digest', async () => {
  for (const change of [
    r => r.number.status = 'pending', r => r.number.phone_number = route.testCaller,
    r => r.number.call_recording_enabled = true, r => r.number.connection_id = 'elsewhere',
    r => r.voice.call_recording.inbound_call_recording_enabled = true,
    r => r.voice.call_forwarding.forwards_to = route.testCaller, r => r.voicemail.enabled = true,
    r => r.application.first_command_timeout = false, r => r.application.webhook_api_version = '1',
    r => r.application.webhook_event_failover_url = origin, r => r.application.active = false,
    r => delete r.application.inbound, r => r.application.inbound.channel_limit = 2,
    r => r.application.inbound.sip_subdomain = 'alternate',
    r => r.application.outbound = { outbound_voice_profile_id: 'profile' },
    r => r.media.expires_at = new Date(NOW + 1).toISOString(), r => r.media.media_name = 'other.wav',
    r => r.assistant.version_id = 'other', r => delete r.version.version_id, r => r.version.model = 'other',
    r => r.assistant.telephony_settings.recording_settings.enabled = true,
    r => r.assistant.telephony_settings.disable_dtmf = false, r => delete r.version.telephony_settings.disable_dtmf,
    r => delete r.assistant.telephony_settings.disable_dtmf, r => r.version.telephony_settings.disable_dtmf = false,
    r => r.assistant.telephony_settings.send_message_history_updates = true,
    r => r.assistant.telephony_settings.time_limit_secs = 300, r => delete r.version.privacy_settings,
    r => r.assistant.privacy_settings.pii_redaction = 'disabled', r => delete r.version.privacy_settings.pii_redaction,
    r => r.version.mcp_servers = [{}], r => r.assistant.conversation_flow = {},
    r => r.assistant.external_llm = {}, r => r.version.fallback_config = {},
    r => r.assistant.tools[0].shared = true, r => r.version.tools[1].webhook.url = origin,
    r => delete r.assistant.tools[1].webhook.description,
    r => r.version.tools[1].webhook.description = ' ',
    r => r.version.tools[1].webhook.description = 'Different synthetic behavior',
    r => r.version.tools[1].webhook.headers[0].value = 'Bearer {{#integration_secret}}other{{/integration_secret}}',
    r => r.assistant.dynamic_variables = { company_name: 'Other' },
    r => r.version.tools[1].webhook.preset_query_params = { destination: 'elsewhere' },
    r => r.assistant.tools[1].webhook.headers = [], r => r.version.tools[1].webhook.preset_body_fields = {},
    r => r.assistant.tools[1].webhook.body_parameters.additionalProperties = true,
    r => {
      const body = r.assistant.tools[1].webhook.body_parameters;
      body.required = Object.keys(body.properties);
    },
    r => r.version.tools[1].webhook.body_parameters.required = ['callback_confirmed'],
  ]) {
    const f = setup();
    change(f.resources);
    f.approval.configurationDigest = routeConfigurationDigest(keySecret, f.resources);
    assert.deepEqual(await f.read(ref), []);
  }
});

test('configuration drift, pagination, mixed accounts, ambiguous reads or revocation leave no usable route', async () => {
  for (const change of [
    f => f.resources.assistant.instructions = 'changed', f => f.resources.application.dtmf_type = 'Inband',
    f => { for (const name of ['assistant', 'version']) f.resources[name].tools[1].webhook.description = 'Changed'; },
    f => f.meta.total_results = 2, f => f.meta.total_pages = 2, f => f.state.status = 429,
    f => f.state.accountRef = 'other', f => f.state.intercept = () => { throw new Error('private'); },
    f => f.state.intercept = () => { f.state.at = f.approval.expiresAt; },
    f => f.state.intercept = () => { f.approval.status = 'revoked'; },
    f => f.state.intercept = () => { f.approval.noticeSha256 = 'd'.repeat(64); },
    f => delete f.paths['/v2/media/notice.wav'],
    f => f.paths['/v2/phone_numbers/number/voice'].errors = [{}],
  ]) {
    const f = setup();
    change(f);
    assert.deepEqual(await f.read(ref), []);
  }
});

test('an operator cancellation stops the current route read and any final approval', async () => {
  const f = setup();
  const parent = new AbortController();
  assert.deepEqual(await f.read(ref, AbortSignal.abort()), []);
  assert.equal(f.observations.length, 0);
  f.state.intercept = () => parent.abort();
  assert.deepEqual(await f.read(ref, parent.signal), []);
  assert.equal(f.observations.length, 1);
  assert.equal(f.calls.length, 1);
  assert.ok(f.calls[0].signal.aborted);
});

test('one deadline aborts stalled reads without retries or any late approval', async () => {
  const f = setup();
  const release = Promise.withResolvers();
  f.state.intercept = () => release.promise;
  const read = createTelnyxRouteReader({ ...f.options, timeoutMs: 20 });
  assert.deepEqual(await read(ref), []);
  assert.equal(f.calls.length, 8);
  assert.ok(f.calls.every(c => c.signal.aborted));
  release.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.observations.length, 1);
});

test('the actual admission handler answers only when its independent route reader matches the live visit', async t => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  for (const scenario of ['wrong webhook', 'alternate version', 'approved']) {
    const f = setup();
    const commands = [];
    const desk = fixture(t);
    const valid = scenario === 'approved';
    if (scenario === 'wrong webhook') f.resources.application.webhook_event_url = origin + '/wrong';
    if (scenario === 'alternate version') {
      f.resources.canary.rules.push({ match: [{ attribute: 'from', operator: 'in', values: [route.testCaller] }],
        serve: { version_id: 'other' } });
      f.approval.configurationDigest = routeConfigurationDigest(keySecret, f.resources);
    }
    const app = desk.start({ telnyx: { publicKey, assistantId: 'agent', assistantVersionId: 'release-7',
      toolSecret: 'synthetic-offline-only-tool-access-token', model: template.model, connectionId: 'app',
      noticeVersion: route.noticeVersion, noticeMediaName: 'notice.wav', templateRevision: 7,
      readRoute: f.read, readConsent: () => [], readConversation: () => [],
      effects: { commit: () => false, verify: () => false,
        claimNotification: () => null, verifyNotification() { assert.fail('unexpected notification'); },
        claimCommand: () => '00000000-0000-4000-8000-000000000001' },
      request({ path }) { commands.push(path); return { status: 200, body: { data: { result: 'ok' } } }; } } });
    assert.equal((await desk.post('prepare', 0, 'operations', app)).status, 303);
    const body = Buffer.from(JSON.stringify({ data: { id: 'event-1', record_type: 'event', event_type: 'call.initiated',
      occurred_at: new Date(NOW).toISOString(), payload: { connection_id: 'app', call_session_id: 'session-a',
        call_leg_id: 'leg-a', call_control_id: 'v3:synthetic', direction: 'incoming',
        to: route.receivingLine, from: route.testCaller } } }));
    const timestamp = String(Math.floor(NOW / 1000));
    const signature = sign(null, Buffer.concat([Buffer.from(timestamp + '|'), body]), privateKey);
    const headers = new Headers({ 'telnyx-timestamp': timestamp, 'telnyx-signature-ed25519': signature.toString('base64') });
    assert.equal(await app.telnyx.receive({ body, headers }), valid ? 'observed' : 'hold');
    assert.deepEqual(commands, valid ? ['/v2/calls/v3%3Asynthetic/actions/answer'] : []);
  }
});
