'use strict';

const { parseResponse, officeAddress } = require('./catalyst-mail-wire');

const origin = 'https://mail.zoho.com/api/accounts/';
const pageSize = 50;
const maxPages = 4;
const id = value => typeof value === 'string' && /^[1-9][0-9]{0,29}$/.test(value);
const unavailable = () => new Error('Inbox observation unavailable.');

function requireMatch(condition) {
  if (!condition) throw unavailable();
}

function mailbox(value) {
  return officeAddress(value) && !value.includes('+');
}

// Decode a bounded response. Only the sender may decide to submit a message.
async function readMailJson(response, url, signal, limit) {
  signal.throwIfAborted();
  requireMatch(!response.redirected && (!response.url || response.url === url)
    && /^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(response.headers.get('content-type') || ''));
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    signal.throwIfAborted();
    size += chunk.byteLength;
    requireMatch(size <= limit);
    chunks.push(chunk);
  }
  signal.throwIfAborted();
  return parseResponse(Buffer.concat(chunks));
}

async function read(client, url, signal, limit, messageId) {
  signal.throwIfAborted();
  const response = await client.fetch(url, { method: 'GET', headers: { Accept: 'application/json' },
    signal, redirect: 'error', cache: 'no-store' });
  requireMatch(response.status === 200);
  const result = await readMailJson(response, url, signal, limit);
  requireMatch(result?.status?.code === 200 && result.status.description === 'success');
  if (messageId) {
    // An echoed mailbox ID must always match. Without one the managed
    // reader must preserve the exact authenticated response URL.
    requireMatch(result.data && typeof result.data === 'object' && !Array.isArray(result.data)
      && (Object.hasOwn(result.data, 'messageId') ? result.data.messageId === messageId : response.url === url));
  }
  return result.data;
}

const noCopies = data => ['ccAddress', 'bccAddress', 'replyTo', 'replyToAddress'].every(
  name => data[name] === undefined || data[name] === '' || data[name] === 'Not Provided');

function verifyTarget(hit, sender, recipient, claimed, now) {
  // Zoho can return a single HTML-escaped display name and address. Never
  // split a list or search for the intended recipient as a substring.
  const address = typeof hit.toAddress === 'string' && hit.toAddress.length <= 512
    && /^(?:&quot;[\p{L}\p{N} ._@+'-]{1,128}&quot; ?)?&lt;([^&<>]+)&gt;$/u.exec(hit.toAddress);
  requireMatch(hit.fromAddress === sender && (hit.toAddress === recipient || address?.[1] === recipient)
    && Object.hasOwn(hit, 'ccAddress') && noCopies(hit)
    && hit.hasAttachment === '0' && hit.hasInline === 'false'
    && typeof hit.receivedTime === 'string' && /^[1-9]\d{12}$/.test(hit.receivedTime)
    && Number(hit.receivedTime) >= claimed && Number(hit.receivedTime) <= now);
}

// /messages/view has a 1-based start and no documented snapshot cursor.
// Exhaust the small dedicated folder and require stable membership around the
// content read. A full final page, duplicate ID or changing scan is ambiguous.
async function scan(client, root, folderId, subject, signal) {
  const ids = new Set();
  let match;
  for (let page = 0; page < maxPages; page++) {
    const query = new URLSearchParams({ folderId, start: String(1 + page * pageSize), limit: String(pageSize),
      sortBy: 'messageId', sortorder: 'false', includeto: 'true', includesent: 'false',
      includearchive: 'true', status: 'all' });
    const rows = await read(client, root + '/messages/view?' + query, signal, 262144);
    requireMatch(Array.isArray(rows) && rows.length <= pageSize);
    for (const row of rows) {
      requireMatch(row.folderId === folderId && id(row.messageId) && !ids.has(row.messageId)
        && typeof row.subject === 'string');
      ids.add(row.messageId);
      if (row.subject !== subject) continue;
      requireMatch(!match);
      match = row;
    }
    if (rows.length < pageSize) {
      requireMatch(match);
      return { match, membership: [...ids].join(',') };
    }
  }
  throw unavailable();
}

function sameMailbox(value, expected) {
  // A mailbox may supply its own address as its quoted display name.
  if (value === '"' + expected + '" <' + expected + '>') return true;
  const address = /^(?:(?:"[a-z0-9 ._'-]{1,100}"|[a-z0-9 ._'-]{1,100})[ \t]*)?<([^<>\s]+)>$/i.exec(value);
  return value === expected || address?.[1] === expected;
}

function decodeBody(wire, encoding) {
  // SMTP terminates the final line. Preserve additional blank lines and
  // trailing spaces for the exact envelope comparison by the caller.
  const lines = wire.replace(/\r\n$/, '').split('\r\n');
  requireMatch(lines.every(line => Buffer.byteLength(line) <= 998));
  if (encoding === '7bit' || encoding === '8bit') {
    requireMatch(encoding === '8bit' || lines.every(line => /^[\x20-\x7e]*$/.test(line)));
    return lines.join('\n');
  }
  let bytes;
  if (encoding === 'base64') {
    requireMatch(lines.every(line => line.length > 0 && line.length <= 76));
    const encoded = lines.join('');
    bytes = Buffer.from(encoded, 'base64');
    requireMatch(bytes.toString('base64') === encoded);
  } else {
    requireMatch(encoding === 'quoted-printable' && !lines.at(-1).endsWith('=')
      && lines.every(line => line.length <= 76 && !/[ \t]$/.test(line)
        && /^(?:[\x20-\x3c\x3e-\x7e]|=[0-9a-f]{2})*=?$/i.test(line)));
    const decoded = lines.join('\r\n').replaceAll('=\r\n', '')
      .replace(/=([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
    bytes = Buffer.from(decoded, 'latin1');
  }
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes).replaceAll('\r\n', '\n');
}

function decodeOriginal(raw, from, to, subject, html) {
  const split = raw.indexOf('\r\n\r\n');
  requireMatch(split > 0 && split <= 16384 && !/[\r\n]/.test(raw.replaceAll('\r\n', '')));
  const fields = new Map();
  const required = ['from', 'to', 'subject', 'mime-version', 'content-type', 'content-transfer-encoding'];
  const headers = raw.slice(0, split);
  requireMatch(headers.split('\r\n').every(line => line.length <= 998));
  for (const line of headers.replace(/\r\n(?=[ \t])/g, '').split('\r\n')) {
    const match = /^([!-9;-~]+):[ \t]*([\t\x20-\x7e]*)$/.exec(line);
    requireMatch(match);
    const name = match[1].toLowerCase();
    requireMatch(!/^(?:resent-|cc$|bcc$|reply-to$|content-disposition$|content-encoding$)/.test(name));
    if (required.includes(name)) {
      requireMatch(!fields.has(name));
      fields.set(name, match[2]);
    }
  }
  const media = html ? /^text\/html;[ \t]*charset=(?:"utf-8"|utf-8)$/i
    : /^text\/plain;[ \t]*charset=(?:"utf-8"|utf-8)$/i;
  requireMatch(fields.size === required.length && fields.get('mime-version') === '1.0'
    && fields.get('subject') === subject && sameMailbox(fields.get('from'), from)
    && sameMailbox(fields.get('to'), to)
    && media.test(fields.get('content-type')));
  return decodeBody(raw.slice(split + 4), fields.get('content-transfer-encoding').toLowerCase());
}

// Zoho can render a plaintext notification as HTML. Only the original
// single MIME part is eligible, with no rendering or alternate format.
function originalNotification(raw, from, to, subject) {
  return decodeOriginal(raw, from, to, subject, false);
}

async function readOriginal(client, inbox, folderId, messageId, signal) {
  const path = inbox + '/messages/' + messageId + '/originalmessage';
  const data = await read(client, path, signal, 65536, messageId);
  if (!Object.hasOwn(data, 'originalContent')) {
    requireMatch(data.messageId === messageId && typeof data.content === 'string');
    return data.content;
  }

  // The original-only response has no numeric ID. Bind its entire
  // header block to a separate lookup inside the approved folder.
  // The Internet Message-ID is not Zoho's numeric mailbox ID.
  const raw = data.originalContent;
  requireMatch(Object.keys(data).length === 1 && typeof raw === 'string');
  const split = raw.indexOf('\r\n\r\n');
  requireMatch(split > 0 && split <= 16384);
  const headers = raw.slice(0, split);
  const ids = headers.replace(/\r\n(?=[ \t])/g, '').split('\r\n').filter(line => /^message-id:/i.test(line));
  requireMatch(ids.length === 1 && /^message-id:[ \t]*<[^<>@\s]+@[^<>@\s]+>$/i.test(ids[0]));
  const url = inbox + '/folders/' + folderId + '/messages/' + messageId + '/header?raw=true';
  const check = await read(client, url, signal, 32768, messageId);
  requireMatch(Object.keys(check).every(key => key === 'headerContent' || key === 'messageId')
    && (check.headerContent === headers || check.headerContent === headers + '\r\n'));
  return raw;
}

async function observe({ client, accountId, folderId, sender, recipient, subject, claimed, now, signal }, html, validate) {
  const pattern = html ? /^Sylvara Development Free Test tel_[a-f0-9]{64}$/ : /^Demo internal QA request demo_[a-f0-9]{64}$/;
  const address = html ? officeAddress : mailbox;
  requireMatch(typeof subject === 'string' && pattern.test(subject)
    && id(accountId) && id(folderId) && address(sender) && address(recipient)
    && sender.toLowerCase() !== recipient.toLowerCase() && signal instanceof AbortSignal
    && Number.isSafeInteger(claimed) && claimed > 0 && typeof now === 'function'
    && typeof client?.fetch === 'function' && client.fetch !== globalThis.fetch);
  const started = now();
  requireMatch(Number.isSafeInteger(started) && claimed <= started);
  const inbox = origin + accountId;
  const first = await scan(client, inbox, folderId, subject, signal);
  const hit = first.match;
  const listed = now();
  requireMatch(Number.isSafeInteger(listed) && listed >= started);
  verifyTarget(hit, sender, recipient, claimed, listed);

  // The original is account-scoped. Both surrounding scans must independently
  // place the same single message in the approved recipient's folder.
  const raw = await readOriginal(client, inbox, folderId, hit.messageId, signal);
  const content = html ? decodeOriginal(raw, sender, recipient, subject, true)
    : originalNotification(raw, sender, recipient, subject);
  requireMatch(content.length > 0 && !content.includes('\0'));
  if (validate) validate(content);
  const last = await scan(client, inbox, folderId, subject, signal);
  const finished = now();
  requireMatch(Number.isSafeInteger(finished) && finished >= listed);
  verifyTarget(last.match, sender, recipient, claimed, finished);
  requireMatch(last.membership === first.membership && last.match.messageId === hit.messageId
    && last.match.receivedTime === hit.receivedTime);
  signal.throwIfAborted();
  return { messageId: hit.messageId, receivedAt: Number(hit.receivedTime), content };
}

async function readDemoInbox(options, validate) {
  requireMatch(typeof validate === 'function');
  return observe(options, false, validate);
}

// The private host owns the expiring, read-only grant and compares the
// original HTML with the bound draft. Never log this in-process observation.
async function readOfficeInbox(options) {
  try { return await observe(options, true); }
  catch { throw unavailable(); }
}

module.exports = { mailbox, originalNotification, readMailJson, readDemoInbox, readOfficeInbox };
