'use strict';

const assert = require('node:assert/strict');
const { createHmac, randomBytes } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const { Readable } = require('node:stream');
const test = require('node:test');
const { compileFunction } = require('node:vm');
const { fixture } = require('../direct-voice/test-fixture');
const { devOrigin: origin } = require('./demo-fixture');

const load = compileFunction(readFileSync(require.resolve('./development-direct-authority-entry'), 'utf8'),
  ['module', 'require', 'process', 'performance']);
const carrier = 'demo_direct_carrier', control = 'demo_direct_control', operator = 'demo_direct_link';
const f = fixture('a', undefined, { prepared: false, ingress: origin });
const link = { url: origin + '/server/' + control + '/call', credential: randomBytes(32).toString('hex') };
const operatorLink = { url: origin + '/server/' + operator + '/visit', credential: randomBytes(32).toString('hex') };

function tag(role, key = role.credential) {
  return 'v1=' + createHmac('sha256', Buffer.from(key, 'hex'))
    .update('sylvara-control/1\nPOST\n' + role.url + '\n{}').digest('hex');
}

// Use the real HTTP, signature and invocation checks. Stop at the handoff
// to the authority. A denied request must never consult the visit or act.
async function denied(target, change, afterIngress, status) {
  const env = { SYLVARA_DEMO_AUTHORITY: 'enabled', X_ZOHO_CATALYST_ENVIRONMENT: 'Development' };
  const versions = { node: '24.24.0' };
  const binding = { target, origin, projectId: '101', sourceRevision: '1'.repeat(40) };
  const { source, selector, timeoutMs } = f.options;
  const initial = { source, selector, timeoutMs, carrier: f.options.carrier, link, operatorLink };
  const selected = { origin, sourceRevision: binding.sourceRevision, initial, pathMode: 'public', previousRelease: null };
  const role = target === control ? link : operatorLink;
  const { rawBody, url, headers: incoming } = target === carrier ? f.twilio('inbound')
    : { url: role.url, rawBody: Buffer.from('{}'), headers: new Headers({ 'x-sylvara-signature': tag(role),
      'content-type': 'application/json' }) };
  const headers = { ...Object.fromEntries(incoming), host: new URL(origin).host,
    'x-zc-projectid': '101', 'x-zc-environment': 'development' };
  const req = Object.assign(Readable.from([rawBody]), { url: new URL(url).pathname, method: 'POST', complete: true,
    headers, rawHeaders: Object.entries(headers).flat(),
    headersDistinct: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, [v]])) });
  const res = Object.assign(new EventEmitter(), { headers: {},
    setHeader(key, value) { this.headers[key] = value; }, end(body) { this.body = body; this.emit('finish'); } });
  const state = { req, env, versions, selected, binding, initial, at: 1, opened: 0, invoked: 0, scope: 'admin' };
  change(state);
  Object.freeze(initial);
  const host = Object.freeze({ resolveAuthority: () => Object.freeze(selected) });
  const imports = {
    './development-private-source': { loadPrivateSource: () => ({ binding: Object.freeze(binding), host }) },
    'zcatalyst-sdk-node': { initialize() {
      state.opened++;
      state.duringInit?.();
      return { config: { projectId: '101', environment: 'development', projectKey: 'synthetic' },
        credential: { strictScope: true, getCurrentUser: () => state.scope, getCurrentUserType: () => state.scope } };
    } },
    '../direct-voice/development-authority': { handleDevelopmentInvocation() {
      state.invoked++;
      return new Response(null, { status: 204 });
    } },
  };
  const entry = {};
  load(entry, name => imports[name] ?? require(name), { env, versions }, { now: () => state.at });
  const done = entry.exports(target)(req, res);
  afterIngress?.(state);
  await done;
  assert.equal(state.invoked, 0);
  if (status) assert.equal(res.statusCode, status);
  else assert.ok([400, 403, 405, 503].includes(res.statusCode));
  assert.equal(res.headers['cache-control'], 'no-store');
  if (status === 200) {
    assert.equal(res.headers['content-type'], 'application/xml; charset=utf-8');
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.equal(res.body.toString(), '<Response><Reject/></Response>');
  } else assert.equal(res.body, undefined);
  return state.opened;
}

test('disabled, stale, wrong-project and cross-mounted callbacks never initialize a writer', async () => {
  for (const change of [
    s => { s.env.SYLVARA_DEMO_AUTHORITY = 'true'; },
    s => { s.env.X_ZOHO_CATALYST_ENVIRONMENT = 'Production'; },
    s => { s.env.X_ZOHO_CATALYST_IS_LOCAL = 'true'; },
    s => { s.versions.node = '24.22.0'; },
    s => { s.req.method = 'GET'; },
    s => { s.binding.target = operator; },
    s => { s.selected.sourceRevision = '2'.repeat(40); },
    s => { s.selected.origin = 'https://other.development.catalystserverless.com'; },
    s => { s.initial.selector = { ...s.initial.selector, projectId: '102' }; },
    s => { s.initial.effectWriter = {}; },
    s => {
      s.req.headers.host = 'other.development.catalystserverless.com';
      s.req.headersDistinct.host = [s.req.headers.host];
    },
    s => { s.req.headersDistinct['x-zc-projectid'].push('102'); },
    s => { s.req.headers['x-zc-environment'] = 'production'; },
    s => { s.req.headers.adminToken = 'conflicting'; },
    s => { s.req.url = new URL(operatorLink.url).pathname; },
    s => { s.req.url = '/call'; },
    s => { s.selected.pathMode = 'mounted'; },
  ]) assert.equal(await denied(control, change), 0);
});

test('invalid carrier signatures and private role substitutions fail before SDK use', async () => {
  for (const target of [carrier, control, operator]) {
    assert.equal(await denied(target, ({ req }) => {
      const key = target === carrier ? 'x-twilio-signature' : 'x-sylvara-signature';
      req.rawHeaders[req.rawHeaders.indexOf(key) + 1] = target === carrier
        ? 'invalid' : target === control ? tag(link, operatorLink.credential) : tag(operatorLink, link.credential);
    }, undefined, target === carrier ? 200 : 403), 0);
  }
});

test('only the enabled initial carrier POST rejects before answer on startup and read failures', async () => {
  for (const pathMode of ['public', 'mounted']) {
    const mount = s => {
      s.selected.pathMode = pathMode;
      if (pathMode === 'mounted') s.req.url = '/admit';
    };
    for (const fail of [
      s => { s.selected.sourceRevision = '2'.repeat(40); },
      s => { s.req.rawHeaders.push('Content-Encoding', 'gzip'); },
    ]) assert.equal(await denied(carrier, s => { mount(s); fail(s); }, undefined, 200), 0);
    assert.equal(await denied(carrier, mount, s => { s.at += s.initial.timeoutMs; }, 200), 0);
    assert.equal(await denied(carrier, s => { mount(s); s.scope = 'user'; }, undefined, 200), 1);
    for (const change of [
      s => { s.req.method = 'GET'; },
      s => { s.req.originalUrl = '/other'; },
      s => { s.req.url += '?unknown'; },
      s => { s.req.url += '/notice'; },
      s => { s.req.url += '/closed'; },
      s => { s.req.url += '/live'; },
      s => { s.env.SYLVARA_DEMO_AUTHORITY = 'disabled'; },
      s => { s.env.X_ZOHO_CATALYST_ENVIRONMENT = 'Production'; },
    ]) assert.equal(await denied(carrier, s => { mount(s); change(s); }), 0);
  }
});

test('valid authentication cannot survive a wrong SDK role or a changed invocation during body collection', async () => {
  assert.equal(await denied(control, s => { s.scope = 'user'; }), 1);
  assert.equal(await denied(control, s => { s.duringInit = () => { s.at += s.initial.timeoutMs; }; }), 1);
  for (const change of [
    s => { s.at += s.initial.timeoutMs; },
    s => { s.req.url = '/server/demo_direct_link/visit'; },
    s => { s.req.headers['x-zc-projectid'] = '102'; },
    s => {
      s.req.headers['x-zc-project-domain'] = 'other.invalid';
      s.req.headersDistinct['x-zc-project-domain'] = ['other.invalid'];
    },
    s => { s.env.SYLVARA_DEMO_AUTHORITY = 'disabled'; },
  ]) assert.equal(await denied(control, () => {}, change), 0);
});
