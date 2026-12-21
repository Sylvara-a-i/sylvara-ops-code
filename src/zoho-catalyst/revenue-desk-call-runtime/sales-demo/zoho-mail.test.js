'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { keyedDigest } = require('../functions/revenue_desk_call_gateway/lib/security');
const { messageContent } = require('../functions/revenue_desk_call_gateway/lib/catalyst-mail');
const { readOfficeInbox } = require('../functions/revenue_desk_call_gateway/lib/zoho-inbox');
const { createZohoMailAdapter } = require('./zoho-mail');
const { catalystSender, originalMail, mailTarget, fixture, complete, NOW, keySecret, qaMailbox, mailFrom } = require('./demo-fixture');

const operationKey = 'demo_' + 'a'.repeat(64);
const payloadDigest = 'b'.repeat(64);
const subject = 'Demo internal QA request ' + operationKey;
const content = 'Synthetic & internal · QA\nSecond line\nThird line';
const message = { from_email: mailFrom, to_email: [qaMailbox], subject, content, html_mode: false };
const messageKey = keyedDigest(keySecret, 'demo-envelope/1', [operationKey, payloadDigest, JSON.stringify(message)]);
const packet = { operationKey, messageKey, message };
const context = { operationKey, messageKey, payloadDigest, claimed: NOW };
const options = { projectId: mailTarget.projectId, signal: new AbortController().signal, payloadDigest };
const held = { message: 'Demo mail evidence unconfirmed.' };
// Intentionally exceed Number.MAX_SAFE_INTEGER to exercise lossless JSON IDs.
const inboxId = '1'.padStart(19, '7');
const sentId = '2'.padStart(19, '7');
const status = { code: 200, description: 'success' };
const success = data => Response.json({ status, data });
const raw = body => new Response(body, { headers: { 'Content-Type': 'application/json;charset=UTF-8' } });
const base = 'https://mail.zoho.com/api/accounts/';
const hit = { messageId: inboxId, subject, folderId: '300', fromAddress: mailFrom,
  toAddress: '&quot;Internal QA&quot;&lt;' + qaMailbox + '&gt;', ccAddress: 'Not Provided',
  receivedTime: String(NOW + 12000), hasAttachment: '0', hasInline: 'false' };
const row = n => ({ messageId: String(n), folderId: '300', subject: 'Unrelated' });

// Mock only the managed HTTP boundary. Provision the audit response independently
// even when testing a lost send response, without treating a POST as delivery.
function clients() {
  const calls = [];
  const identity = { environment: 'Development', dataCenter: 'US', expiresAt: NOW + 120000 };
  const state = {
    send: data => Response.json({ status: 'success', data }),
    list: () => success([hit]),
    content: () => raw(JSON.stringify({ status, data: { messageId: inboxId, content: originalMail(message) } })
      .replace('"' + inboxId + '"', inboxId)),
  };
  const outbound = catalystSender(identity, (data, url, init) => {
    calls.push({ url, ...init, data });
    return state.send(data);
  });
  const audit = { ...identity, retries: 0, connectionId: 'audit', accountId: '200', address: qaMailbox,
    scope: 'ZohoMail.messages.READ', dedicated: true, inboxFolderId: '300', forwardingDisabled: true,
    fetch(url, init) {
      calls.push({ url, ...init });
      if (url.endsWith('/originalmessage')) return state.content(url);
      if (url.endsWith('/header?raw=true')) return state.header(url);
      return state.list(Number(new URL(url).searchParams.get('start')));
    } };
  const config = { enabled: true, environment: 'Development', dataCenter: 'US', keySecret, mailFrom, qaMailbox,
    ...mailTarget, inboxAccountId: '200', inboxFolderId: '300', now: () => NOW + 12000, outbound, audit };
  return { calls, state, config, outbound, audit, adapter: () => createZohoMailAdapter(config) };
}

test('defaults off and refuses unpinned, expired, shared or unrestricted identities', async () => {
  const { config, outbound, audit, calls } = clients();
  for (const disabled of [createZohoMailAdapter(), createZohoMailAdapter({ ...config, enabled: 'true' })]) {
    await assert.rejects(disabled.submit(packet, options), held);
    await assert.rejects(disabled.readInbox(subject, context), held);
  }
  for (const change of [{ environment: 'Production' }, { dataCenter: 'EU' }, { keySecret: '' },
    { timeoutMs: 0 }, { timeoutMs: 6000 }, { inboxFolderId: '../300' }, { senderAccountId: '200' },
    { qaMailbox: mailFrom }, { mailFrom: mailFrom + '\r\nBcc: ' + qaMailbox },
    { qaMailbox: qaMailbox + ',' + mailFrom }, { outbound: audit },
    { orgId: '902' }, { projectId: '109' }, { readerOnly: true }, { outbound: undefined },
    ...[{ scope: 'ZohoMail.messages.CREATE' }, { scope: 'ZohoMail.messages.ALL' },
      { domainVerified: false }, { senderVerified: false }, { builtIn: false }, { retries: 1 }, { connectionId: audit.connectionId }, { fetch: audit.fetch },
      { fetch: globalThis.fetch }, { soleRecipient: mailFrom }, { address: qaMailbox },
      { expiresAt: NOW }].map(p => ({ outbound: { ...outbound, ...p } })),
    ...[{ retries: undefined }, { accountId: '100' }, { inboxFolderId: '301' }, { scope: outbound.scope }, { forwardingDisabled: false },
      { dedicated: false }, { environment: 'Production' }].map(p => ({ audit: { ...audit, ...p } }))]) {
    assert.throws(() => createZohoMailAdapter({ ...config, ...change }), held);
  }
  const adapter = createZohoMailAdapter(config);
  audit.address = mailFrom;
  await assert.rejects(adapter.submit(packet, options), held);
  await assert.rejects(adapter.readInbox(subject, context), held);
  assert.equal(calls.length, 0);
});

function aliasSender() {
  const { config, outbound, calls, state } = clients();
  const { audit, inboxAccountId, inboxFolderId, ...sender } = config;
  sender.aliasOnly = true;
  return { config: sender, outbound, calls, state, adapter: () => createZohoMailAdapter(sender) };
}

test('the explicit alias sender has only Catalyst submission and returns no delivery observation', async () => {
  const { config, adapter, calls } = aliasSender();
  for (const enabled of [false, undefined, 'true']) {
    const off = createZohoMailAdapter({ ...config, enabled });
    assert.equal(off.readInbox, undefined);
    assert.equal(off.verifyInbox, undefined);
    await assert.rejects(off.submit(packet, options), held);
  }
  const sender = adapter();
  assert.ok(Object.isFrozen(sender));
  assert.deepEqual(Object.keys(sender).sort(), ['mailAliasOnly', 'mailProjectId', 'submit']);
  assert.equal(sender.mailAliasOnly, true);
  assert.equal(sender.mailProjectId, mailTarget.projectId);
  const result = await sender.submit(packet, options);
  assert.deepEqual(result, { operationKey, messageKey, status: 'accepted',
    receiptRef: 'mail_' + keyedDigest(keySecret, 'demo-catalyst-acceptance/1', ['901', '101', operationKey, messageKey]) });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].headers.Environment, 'Development');
  assert.equal(calls[0].headers['CATALYST-ORG'], '901');
  assert.equal(calls[0].data.from_email, mailFrom);
  assert.deepEqual(calls[0].data.to_email, [qaMailbox]);
});

test('alias mode rejects mailbox access, mixed modes and any unverified or unbound sender', () => {
  const { config, outbound, calls } = aliasSender();
  const { audit } = clients();
  for (const change of [{ audit }, { audit: undefined }, { inboxAccountId: '200' }, { inboxFolderId: '300' },
    { readerOnly: true }, { readerOnly: undefined }, { senderAccountId: '100' }, { readInbox: audit.fetch },
    { aliasOnly: false }, { aliasOnly: 'true' }, { aliasOnly: undefined }, { outbound: undefined },
    { environment: 'Production' }, { dataCenter: 'EU' }, { projectId: '999' }, { orgId: '902' },
    { mailFrom: 'other@example.invalid' }, { qaMailbox: mailFrom.toUpperCase() }, { qaMailbox: 'other@example.invalid' },
    ...[{ scope: 'ZohoMail.messages.CREATE' }, { scope: 'ZohoCatalyst.email.ALL' }, { audit }, { fetch: globalThis.fetch },
      { retries: 1 }, { builtIn: false }, { senderVerified: false }, { domainVerified: false }, { expiresAt: NOW },
      { soleRecipient: mailFrom }, { address: qaMailbox }, { projectId: '102' }, { orgId: '902' },
      { environment: 'Production' }].map(p => ({ outbound: { ...outbound, ...p } }))]) {
    assert.throws(() => createZohoMailAdapter({ ...config, ...change }), held);
  }
  assert.throws(() => createZohoMailAdapter({ ...clients().config, aliasOnly: true }), held);
  assert.equal(calls.length, 0);
});

test('alias mode blocks changed configuration or envelope and holds an uncertain submission without retry', async () => {
  for (const edit of [
    c => { c.enabled = false; }, c => { delete c.aliasOnly; }, c => { c.environment = 'Production'; },
    c => { c.dataCenter = 'EU'; }, c => { c.keySecret += 'x'; }, c => { c.projectId = '102'; }, c => { c.orgId = '902'; },
    c => { c.mailFrom = 'new@example.invalid'; }, c => { c.qaMailbox = 'new@example.invalid'; },
    c => { c.outbound = { ...c.outbound }; }, c => { c.now = () => NOW; }, c => { c.timeoutMs = 1; },
    c => { c.audit = clients().audit; }, c => { c.outbound.scope = 'ZohoMail.messages.ALL'; },
    c => { c.outbound.connectionId = 'replacement'; }, c => { c.outbound.soleRecipient = mailFrom; },
    c => { c.outbound.senderVerified = false; }, c => { c.outbound.fetch = clients().outbound.fetch; },
  ]) {
    const f = aliasSender();
    const sender = f.adapter();
    edit(f.config);
    await assert.rejects(sender.submit(packet, options), held);
    assert.equal(f.calls.length, 0);
  }
  const { config, adapter, state, calls } = aliasSender();
  const sender = adapter();
  for (const change of [{ cc: [] }, { to_email: [qaMailbox, mailFrom] }, { from_email: qaMailbox },
    { html_mode: true }, { content: 'changed' }]) {
    await assert.rejects(sender.submit({ ...packet, message: { ...message, ...change } }, options), held);
  }
  for (const change of [{ projectId: '102' }, { signal: AbortSignal.abort() }, { payloadDigest: messageKey }]) {
    await assert.rejects(sender.submit(packet, { ...options, ...change }), held);
  }
  assert.equal(calls.length, 0);
  state.send = data => {
    config.enabled = false;
    return Response.json({ status: 'success', data });
  };
  await assert.rejects(sender.submit(packet, options), held);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].signal.aborted, true);
  const mismatch = aliasSender();
  mismatch.state.send = data => Response.json({ status: 'success', data: { ...data, bcc: [mailFrom] } });
  await assert.rejects(mismatch.adapter().submit(packet, options), held);
  assert.equal(mismatch.calls.length, 1);
});

test('one pinned plaintext send returns only opaque correlated acceptance', async () => {
  const { adapter, calls } = clients();
  const result = await adapter().submit(packet, options);
  assert.deepEqual(result, { operationKey, messageKey, status: 'accepted',
    receiptRef: 'mail_' + keyedDigest(keySecret, 'demo-catalyst-acceptance/1', ['901', '101', operationKey, messageKey]) });
  assert.equal(calls.length, 1);
  const [post] = calls;
  assert.equal(post.url, 'https://api.catalyst.zoho.com/baas/v1/project/101/email/send');
  assert.equal(post.method, 'POST');
  assert.equal(post.redirect, 'error');
  assert.equal(post.headers.Environment, 'Development');
  assert.equal(post.headers['CATALYST-ORG'], '901');
  assert.match(post.headers['Content-Type'], /^multipart\/form-data; boundary=demo-/);
  assert.deepEqual(post.data, { ...message, isAsync: false, project_details: { id: 101, project_type: 'Live' } });
});

test('invalid envelopes stop before any mailbox request', async () => {
  const { adapter, calls } = clients();
  const a = adapter();
  for (const change of [{ messageKey: payloadDigest }, { operationKey: 'launch_' + 'a'.repeat(64) },
    { extra: true }, ...[{ to_email: [qaMailbox, mailFrom] }, { from_email: qaMailbox }, { html_mode: true },
      { cc: [] }, { subject: subject + '\n' }, { content: content + '!' }].map(p => ({ message: { ...message, ...p } }))]) {
    await assert.rejects(a.submit({ ...packet, ...change }, options), held);
  }
  for (const opts of [{}, { ...options, projectId: '999' }, { ...options, payloadDigest: messageKey }, { ...options, signal: AbortSignal.abort() }]) {
    await assert.rejects(a.submit(packet, opts), held);
  }
  await assert.rejects(a.readInbox(subject, { ...context, claimed: NOW + 12001 }), held);
  await assert.rejects(a.readInbox(subject + '!', context), held);
  assert.equal(calls.length, 0);
});

test('ambiguous submissions abort without leaked errors, retries or positive receipts', async () => {
  for (const send of [() => { throw new Error('provider body ' + qaMailbox); }, () => new Promise(() => {}),
    () => new Response('busy', { status: 429 }), () => new Response('moved', { status: 302 }),
    () => success({ messageId: sentId }), () => success('x'.repeat(16384)), () => raw('{'),
    data => Response.json({ status: 'failure', data }),
    data => Response.json({ status: 'success', error: 'wrong account', data }),
    data => Response.json({ status: 'success', data: { ...data, project_details: { id: 101, environment: 'Production' } } }),
    data => Response.json({ status: 'success', data }, { status: 202 }),
    data => raw(JSON.stringify({ status: 'success', data }).replace('"id":', '"id":999,"id":')),
    ...[{ bcc: [mailFrom] }, { cc: [qaMailbox] }, { reply_to: [qaMailbox] }, { attachments: ['file'] },
      { html_mode: true }, { to_email: [mailFrom] }, { to_email: [qaMailbox, qaMailbox] }, { subject: 'wrong' },
      { from_email: qaMailbox }, { content: 'wrong' }, { isAsync: true }, { project_details: { id: 102 } },
      { bccAddress: qaMailbox }].map(p => body => Response.json({ status: 'success', data: { ...body, ...p } }))]) {
    const { adapter, calls, config, state } = clients();
    state.send = send;
    config.timeoutMs = 30;
    await assert.rejects(adapter().submit(packet, options), held);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].signal.aborted, true);
  }
});

test('only the inbox reader is required to recover after sender expiry', async () => {
  const { config, adapter, calls, outbound } = clients();
  const full = adapter();
  outbound.expiresAt = NOW;
  await assert.rejects(full.submit(packet, options), held);
  const [receipt] = await full.readInbox(subject, context);
  const reader = createZohoMailAdapter({ ...config, readerOnly: true, outbound: undefined });
  assert.equal(reader.mailReaderOnly, true);
  assert.equal(reader.submit, undefined);
  assert.deepEqual(await reader.readInbox(subject, context), [receipt]);
  assert.ok(calls.length === 6 && calls.every(c => c.method === 'GET' && c.url.startsWith(base)));
});

test('folder scans are complete, stable and bound to independent content with a lossless numeric ID', async () => {
  const { adapter, calls, state } = clients();
  state.list = start => success(start === 1 ? Array.from({ length: 50 }, (_, i) => row(i + 1)) : [hit]);
  assert.deepEqual(await adapter().readInbox(subject, context), [{
    inboxRef: 'inbox_' + keyedDigest(keySecret, 'demo-mail-inbox/1', ['200', '300', inboxId]),
    receivedAt: NOW + 12000, from: mailFrom, to: [qaMailbox], cc: [], bcc: [], subject, content }]);
  for (const call of calls) {
    assert.equal(call.method, 'GET');
    assert.equal(call.redirect, 'error');
    assert.equal(call.cache, 'no-store');
    assert.ok(!call.body);
  }
  const page = start => base + '200/messages/view?folderId=300&start=' + start
    + '&limit=50&sortBy=messageId&sortorder=false&includeto=true&includesent=false&includearchive=true&status=all';
  assert.deepEqual(calls.map(r => r.url), [page(1), page(51), base + '200/messages/' + inboxId
    + '/originalmessage', page(1), page(51)]);
});

test('original message verifies folded headers and transfer encoding without rendering HTML', async () => {
  const plain = content.replaceAll('\n', '\r\n');
  const encoded = Buffer.from(plain).toString('base64');
  for (const source of [
    originalMail(message).replace('To: ' + qaMailbox, 'To: "QA" <' + qaMailbox + '>')
      .replace('Subject: Demo internal', 'Subject: Demo\r\n internal')
      .replace('charset="UTF-8"', 'charset=UTF-8'),
    originalMail(message).replace(qaMailbox, '"' + qaMailbox + '" <' + qaMailbox + '>'),
    originalMail(message).replace('8bit', 'quoted-printable').replace('·', '=C2=\r\n=B7'),
    originalMail(message).replace('8bit', 'base64').replace(plain, encoded.slice(0, 16) + '\r\n' + encoded.slice(16)),
  ]) {
    const f = clients();
    f.state.content = () => success({ messageId: inboxId, content: source });
    const [receipt] = await f.adapter().readInbox(subject, context);
    assert.equal(receipt.content, content);
    assert.ok(f.calls.length === 3 && f.calls.every(c => c.method === 'GET'));
  }
});

test('plain ASCII mail can use 7bit while preserving the signed line breaks', async () => {
  const ascii = { ...message, content: 'Test request\nReview only.' };
  const messageKey = keyedDigest(keySecret, 'demo-envelope/1', [operationKey, payloadDigest, JSON.stringify(ascii)]);
  const f = clients();
  f.state.content = () => success({ messageId: inboxId, content: originalMail(ascii).replace('8bit', '7bit') });
  const [receipt] = await f.adapter().readInbox(subject, { ...context, messageKey });
  assert.equal(receipt.content, ascii.content);
});

test('only the complete single-part original with matching sender, recipient, subject and body is evidence', async () => {
  const raw = originalMail(message);
  for (const source of [
    ...['Cc: ' + mailFrom, 'Bcc: ' + mailFrom, 'Reply-To: ' + mailFrom, 'Resent-To: ' + qaMailbox,
      'cOntent-Type: text/plain; charset=UTF-8', 'Content-Disposition: attachment', 'From: ' + mailFrom,
      'Subject: ' + subject, 'To: ' + qaMailbox, 'broken header'].map(h => h + '\r\n' + raw),
    raw.replace(mailFrom, qaMailbox), raw.replace(qaMailbox, mailFrom + ', ' + qaMailbox),
    raw.replace(qaMailbox, '"' + mailFrom + '" <' + qaMailbox + '>'),
    raw.replace(subject, subject + 'x'), raw.replace('text/plain', 'text/html'),
    raw.replace('text/plain', 'multipart/alternative'), raw.replace('UTF-8', 'UTF-16'),
    raw.replace('8bit', '7bit'), raw.replace('8bit', 'unknown'), raw.replace('8bit', 'base64'),
    raw.replace('8bit', 'quoted-printable').replace('·', '=FF'),
    raw.replace('8bit', 'quoted-printable').replace('·', '=ZZ'),
    raw.replace('·', '&middot;'), raw.replace('line', 'line '), raw + '\r\n', raw.replace('\r\n', '\n'),
    raw.replace('From: ', 'From: ' + ' '.repeat(1000)), raw + 'x'.repeat(65536),
  ]) {
    const f = clients();
    f.state.content = () => success({ messageId: inboxId, content: source });
    await assert.rejects(f.adapter().readInbox(subject, context), held);
    assert.equal(f.calls.length, 2);
  }
});

test('rejects bad delivery metadata, stale or ambiguous matches and changing scans', async () => {
  const page = [hit, ...Array.from({ length: 49 }, (_, i) => row(i + 1))];
  let reads = 0;
  for (const list of [() => success([]), () => success([hit, row(5), row(5)]),
    start => success(start === 1 ? page : [{ ...hit, messageId: sentId }]), () => success(page),
    () => success(++reads === 1 ? [hit] : [row(7), hit]), () => success([...page, row(50)]),
    ...[{ toAddress: qaMailbox + ',' + mailFrom }, { toAddress: hit.toAddress + hit.toAddress },
      { fromAddress: qaMailbox }, { folderId: '301' }, { ccAddress: undefined }, { ccAddress: mailFrom },
      { bccAddress: mailFrom }, { hasAttachment: '1' }, { hasInline: 'true' },
      { receivedTime: String(NOW - 1) }, { receivedTime: String(NOW + 12001) },
      { messageId: '../wrong' }].map(p => () => success([{ ...hit, ...p }]))]) {
    const { adapter, state, calls } = clients();
    state.list = list;
    await assert.rejects(adapter().readInbox(subject, context), held);
    assert.ok(calls.length > 0 && calls.every(c => c.method === 'GET'));
  }
});

test('an unexhausted folder or a changed managed role stops further reads', async () => {
  const f = clients();
  f.state.list = start => success(Array.from({ length: 50 }, (_, i) => start + i === 1 ? hit : row(start + i)));
  await assert.rejects(f.adapter().readInbox(subject, context), held);
  assert.equal(f.calls.length, 4);
  const g = clients();
  g.state.list = () => { g.audit.forwardingDisabled = false; return success([hit]); };
  await assert.rejects(g.adapter().readInbox(subject, context), held);
  assert.equal(g.calls.length, 1);
});

test('aborted, rate-limited or timed out folder reads cannot continue to content or send', async () => {
  const controller = new AbortController();
  for (const list of [() => new Response('busy', { status: 429 }), () => new Promise(() => {}),
    () => { controller.abort(); return success([hit]); }]) {
    const f = clients();
    f.state.list = list;
    f.config.timeoutMs = 30;
    await assert.rejects(f.adapter().readInbox(subject, { ...context, signal: controller.signal }), held);
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].method, 'GET');
    assert.equal(f.calls[0].signal.aborted, true);
  }
});

test('list summaries and matching subjects cannot substitute for exact content and identity', async () => {
  for (const data of [{ messageId: sentId, content: originalMail(message) }, { messageId: inboxId, content: '<div>' + content + '</div>' },
    { messageId: inboxId, content: content + '\n' }, { messageId: inboxId, summary: content }]) {
    const f = clients();
    f.state.content = () => success(data);
    await assert.rejects(f.adapter().readInbox(subject, context), held);
    assert.equal(f.calls.length, 2);
  }
});

const officeSubject = 'Sylvara Development Free Test tel_' + 'c'.repeat(64);
const officeContent = '<p>Review this synthetic call.</p>';
const officeHit = { ...hit, subject: officeSubject };
const officeOriginal = originalMail({ subject: officeSubject, content: officeContent }).replace('text/plain', 'text/html');
const unconfirmed = { message: 'Inbox observation unavailable.' };

function officeReader() {
  const f = clients();
  f.state.list = () => success([officeHit]);
  f.state.content = () => success({ messageId: inboxId, content: officeOriginal });
  const read = change => readOfficeInbox({ client: f.audit, accountId: '200', folderId: '300',
    sender: mailFrom, recipient: qaMailbox, subject: officeSubject, claimed: NOW, now: f.config.now,
    signal: options.signal, ...change });
  return { ...f, read };
}

// Exercise a managed reader that preserves the final URL when Zoho
// returns the MIME source without echoing the numeric mailbox ID.
function originalOnly(f, original) {
  const header = 'Message-ID: <synthetic.77@example.invalid>\r\n';
  const originalContent = header + original;
  const headerContent = originalContent.split('\r\n\r\n')[0] + '\r\n';
  const reply = (url, data) => Object.defineProperty(success(data), 'url', { value: url });
  f.state.content = url => reply(url, { originalContent });
  f.state.header = url => reply(url, { headerContent });
  return { headerContent, originalContent, reply };
}

test('original-only Mail responses require a matching folder header between both scans', async () => {
  const demo = clients();
  originalOnly(demo, originalMail(message));
  const [receipt] = await demo.adapter().readInbox(subject, context);
  assert.equal(receipt.content, content);
  assert.equal(receipt.inboxRef, 'inbox_' + keyedDigest(keySecret, 'demo-mail-inbox/1', ['200', '300', inboxId]));
  const office = officeReader();
  const { headerContent } = originalOnly(office, officeOriginal);
  office.state.header = () => raw(JSON.stringify({ status, data: { messageId: inboxId,
    headerContent: headerContent.slice(0, -2) } }).replace('"' + inboxId + '"', inboxId));
  assert.deepEqual(await office.read(), { messageId: inboxId, receivedAt: NOW + 12000, content: officeContent });
  for (const { calls } of [demo, office]) {
    assert.equal(calls.length, 4);
    assert.equal(calls[1].url, base + '200/messages/' + inboxId + '/originalmessage');
    assert.equal(calls[2].url, base + '200/folders/300/messages/' + inboxId + '/header?raw=true');
    assert.equal(calls[0].url, calls[3].url);
    assert.ok(calls.every(c => c.method === 'GET' && c.redirect === 'error' && c.cache === 'no-store'));
  }
});

test('the last complete inbox page permits exactly ten reads with an original-only response', async () => {
  const f = officeReader();
  originalOnly(f, officeOriginal);
  const rows = Array.from({ length: 198 }, (_, i) => row(i + 1)).concat(officeHit);
  f.state.list = start => success(rows.slice(start - 1, start + 49));
  assert.equal((await f.read()).messageId, inboxId);
  assert.equal(f.calls.length, 10);
  assert.deepEqual(f.calls.slice(0, 4).map(c => c.url), f.calls.slice(-4).map(c => c.url));
});

test('unbound, mixed or disputed original mail never falls back to the documented variant or retries', async () => {
  for (const change of [
    ({ state, originalContent }) => { state.content = () => success({ originalContent }); },
    ({ state, originalContent, reply }) => { state.content = url => reply(url, { originalContent, messageId: sentId }); },
    ({ state, originalContent, reply }) => {
      state.content = url => reply(url, { originalContent, content: officeOriginal, messageId: inboxId });
    },
    ({ state, headerContent }) => { state.header = () => success({ headerContent }); },
    ({ state, headerContent, reply }) => { state.header = url => reply(url, { headerContent, messageId: sentId }); },
    ({ state, headerContent, reply }) => { state.header = url => reply(url.replace('/300/', '/301/'), { headerContent }); },
    ({ state, headerContent, reply }) => {
      state.header = url => reply(url, { headerContent: headerContent.replace('synthetic.77', 'synthetic.88') });
    },
    ({ state, headerContent, reply }) => { state.header = url => reply(url, { headerContent: 'X-Other: 1\r\n' + headerContent }); },
    ({ state }) => { state.header = () => new Response('', { status: 429 }); },
  ]) {
    const f = officeReader();
    change({ state: f.state, ...originalOnly(f, officeOriginal) });
    await assert.rejects(f.read(), unconfirmed);
    assert.ok(f.calls.length <= 3);
  }
  for (const prefix of ['', 'Message-ID: invalid\r\n',
    'Message-ID: <one@example.invalid>\r\nMessage-Id: <two@example.invalid>\r\n']) {
    const f = officeReader();
    const { reply } = originalOnly(f, officeOriginal);
    const rawMail = prefix + officeOriginal;
    f.state.content = url => reply(url, { originalContent: rawMail });
    f.state.header = url => reply(url, { headerContent: rawMail.split('\r\n\r\n')[0] });
    await assert.rejects(f.read(), unconfirmed);
  }
});

test('the extra header lookup honors revocation and abort, and a changed final scan holds the receipt', async () => {
  const demo = clients();
  originalOnly(demo, originalMail(message));
  await assert.rejects(demo.adapter().readInbox(subject, context, () => {
    if (demo.calls.length === 2) throw new Error('Visit withdrawn');
  }), held);
  assert.equal(demo.calls.length, 2);
  const f = officeReader();
  const controller = new AbortController();
  const { reply, headerContent } = originalOnly(f, officeOriginal);
  f.state.header = url => { controller.abort(); return reply(url, { headerContent }); };
  await assert.rejects(f.read({ signal: controller.signal }), unconfirmed);
  assert.equal(f.calls.length, 3);
  const changed = officeReader();
  originalOnly(changed, officeOriginal);
  changed.state.list = () => success(changed.calls.length === 1 ? [officeHit] : [officeHit, row(6)]);
  await assert.rejects(changed.read(), unconfirmed);
  assert.equal(changed.calls.length, 4);
});

test('office reader checks both full folder scans and returns only the original HTML observation', async () => {
  const { read, state, calls } = officeReader();
  const html = messageContent({
    notificationPayloadVersion: 2, businessName: 'Synthetic & Sons', timeZone: 'America/Chicago',
    callTimestamp: new Date(NOW).toISOString(), issueSummary: 'Leaking sink',
  }, { reviewOnly: true });
  const encoded = Buffer.from(html).toString('base64').match(/.{1,76}/g).join('\r\n');
  state.list = start => success(start === 1 ? Array.from({ length: 50 }, (_, i) => row(i + 1)) : [officeHit]);
  state.content = () => raw(JSON.stringify({ status, data: { messageId: inboxId,
    content: officeOriginal.replace('8bit', 'base64').replace(officeContent, encoded) } })
    .replace('"' + inboxId + '"', inboxId));
  assert.deepEqual(await read(), { messageId: inboxId, receivedAt: NOW + 12000, content: html });
  assert.deepEqual(calls.map(call => new URL(call.url).searchParams.get('start')), ['1', '51', null, '1', '51']);
  assert.equal(calls[2].url, base + '200/messages/' + inboxId + '/originalmessage');
  assert.ok(calls.filter(call => call.url.includes('/view?')).every(call =>
    new URL(call.url).searchParams.get('includearchive') === 'true'));
  assert.ok(calls.every(call => call.method === 'GET' && call.url.startsWith(base + '200/messages/')
    && call.cache === 'no-store' && call.redirect === 'error' && !call.body));
});

test('office send and read keep the exact tagged destination and reject malformed labels before transport', async () => {
  const { officeBody } = require('../functions/revenue_desk_call_gateway/lib/catalyst-mail-wire');
  const { read, state, calls } = officeReader();
  const envelope = recipient => ({ from_email: mailFrom, to_email: [recipient], html_mode: true,
    content: officeContent, subject: officeSubject });
  for (const recipient of ['a@-example.invalid', 'x'.repeat(65) + '@example.invalid']) {
    assert.throws(() => officeBody(envelope(recipient), 'boundary'));
    await assert.rejects(read({ recipient }), unconfirmed);
  }
  assert.equal(calls.length, 0);
  const recipient = 'dispatch+urgent@example.invalid';
  assert.ok(officeBody(envelope(recipient), 'boundary').includes(recipient));
  state.list = () => success([{ ...officeHit, toAddress: recipient }]);
  state.content = () => success({ messageId: inboxId, content: officeOriginal.replaceAll(qaMailbox, recipient) });
  assert.equal((await read({ recipient })).content, officeContent);
});

test('office reader cannot accept demo plaintext, multipart mail, changed addressing or duplicate observations', async () => {
  for (const content of [officeOriginal.replace('text/html', 'text/plain'),
    officeOriginal.replace('text/html', 'multipart/alternative'), 'Cc: ' + mailFrom + '\r\n' + officeOriginal,
    officeOriginal.replace(officeSubject, subject), officeOriginal.replace(qaMailbox, mailFrom),
    officeOriginal.replace(mailFrom, qaMailbox), officeOriginal.replace(officeContent, '')]) {
    const f = officeReader();
    f.state.content = () => success({ messageId: inboxId, content });
    await assert.rejects(f.read(), unconfirmed);
    assert.equal(f.calls.length, 2);
  }
  for (const changed of [[row(5), officeHit], [officeHit, { ...officeHit, messageId: sentId }],
    [{ ...officeHit, receivedTime: String(NOW - 1) }], [{ ...officeHit, ccAddress: mailFrom }]]) {
    const f = officeReader();
    let first = true;
    f.state.list = () => { const rows = first ? [officeHit] : changed; first = false; return success(rows); };
    await assert.rejects(f.read(), unconfirmed);
    assert.equal(f.calls.length, 3);
  }
});

test('office reader rejects unbound inputs before access and never retries an interrupted observation', async () => {
  const f = officeReader();
  for (const change of [{ subject }, { subject: officeSubject + 'x' }, { accountId: '../200' }, { folderId: '300&start=2' },
    { recipient: mailFrom }, { claimed: NOW + 13000 }, { signal: AbortSignal.abort() }]) {
    await assert.rejects(f.read(change), unconfirmed);
  }
  assert.equal(f.calls.length, 0);
  f.state.list = () => { throw new Error('private provider error ' + qaMailbox); };
  await assert.rejects(f.read(), unconfirmed);
  assert.equal(f.calls.length, 1);
  const g = officeReader();
  const controller = new AbortController();
  g.state.content = () => { controller.abort(); return success({ messageId: inboxId, content: officeOriginal }); };
  await assert.rejects(g.read({ signal: controller.signal }), unconfirmed);
  assert.equal(g.calls.length, 2);
});

test('demo ledger survives send response loss and restart, then records inbox proof without human acknowledgment', async t => {
  for (const lost of [false, true]) {
    const { state, calls, adapter } = clients();
    if (lost) state.send = () => { throw new Error('response lost'); };
    const demo = fixture(t, adapter());
    await complete(demo);
    const claim = () => demo.rows('DemoNotifications')[0];
    assert.equal(claim().status, lost ? 'uncertain' : 'accepted');
    assert.equal(claim().inboxRef, null);
    assert.equal(await demo.start().receive(demo.ended()), 'replay');
    assert.equal(calls.length, 1);
    const body = calls[0].data;
    state.list = () => success([{ ...hit, subject: body.subject, toAddress: qaMailbox }]);
    state.content = () => success({ messageId: inboxId, content: originalMail(body) });
    assert.equal((await demo.post('reconcile')).status, 303);
    assert.match(claim().inboxRef, /^inbox_[a-f0-9]{64}$/);
    assert.equal(claim().receivedAt, NOW + 12000);
    assert.equal(claim().officeRef, null);
    assert.equal(claim().status, lost ? 'uncertain' : 'accepted');
    assert.equal(calls.filter(c => c.method === 'POST').length, 1);
  }
});
