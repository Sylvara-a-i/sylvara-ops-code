'use strict';

// Zoho's rendered view can turn a plaintext notification into HTML. Accept
// only the single-part UTF-8 envelope we send. No rendering or MIME fallback.
function requireOriginal(ok) {
  if (!ok) throw new Error('Unconfirmed original notification.');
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
  requireOriginal(lines.every(line => Buffer.byteLength(line) <= 998));
  if (encoding === '7bit' || encoding === '8bit') {
    requireOriginal(encoding === '8bit' || lines.every(line => /^[\x20-\x7e]*$/.test(line)));
    return lines.join('\n');
  }
  let bytes;
  if (encoding === 'base64') {
    requireOriginal(lines.every(line => line.length > 0 && line.length <= 76));
    const encoded = lines.join('');
    bytes = Buffer.from(encoded, 'base64');
    requireOriginal(bytes.toString('base64') === encoded);
  } else {
    requireOriginal(encoding === 'quoted-printable' && !lines.at(-1).endsWith('=')
      && lines.every(line => line.length <= 76 && !/[ \t]$/.test(line)
        && /^(?:[\x20-\x3c\x3e-\x7e]|=[0-9a-f]{2})*=?$/i.test(line)));
    const decoded = lines.join('\r\n').replaceAll('=\r\n', '')
      .replace(/=([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
    bytes = Buffer.from(decoded, 'latin1');
  }
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes).replaceAll('\r\n', '\n');
}

function originalNotification(raw, from, to, subject) {
  const split = raw.indexOf('\r\n\r\n');
  requireOriginal(split > 0 && split <= 16384 && !/[\r\n]/.test(raw.replaceAll('\r\n', '')));
  const fields = new Map();
  const required = ['from', 'to', 'subject', 'mime-version', 'content-type', 'content-transfer-encoding'];
  const headers = raw.slice(0, split);
  requireOriginal(headers.split('\r\n').every(line => line.length <= 998));
  for (const line of headers.replace(/\r\n(?=[ \t])/g, '').split('\r\n')) {
    const match = /^([!-9;-~]+):[ \t]*([\t\x20-\x7e]*)$/.exec(line);
    requireOriginal(match);
    const name = match[1].toLowerCase();
    requireOriginal(!/^(?:resent-|cc$|bcc$|reply-to$|content-disposition$|content-encoding$)/.test(name));
    if (required.includes(name)) {
      requireOriginal(!fields.has(name));
      fields.set(name, match[2]);
    }
  }
  requireOriginal(fields.size === required.length && fields.get('mime-version') === '1.0'
    && fields.get('subject') === subject && sameMailbox(fields.get('from'), from)
    && sameMailbox(fields.get('to'), to)
    && /^text\/plain;[ \t]*charset=(?:"utf-8"|utf-8)$/i.test(fields.get('content-type')));
  return decodeBody(raw.slice(split + 4), fields.get('content-transfer-encoding').toLowerCase());
}

module.exports = { originalNotification };
