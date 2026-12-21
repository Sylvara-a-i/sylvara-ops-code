'use strict';

// Keep the wire ID, even when Zoho serializes a 19-digit messageId as a JSON
// number in /content. Reject duplicate fields before trusting any status or ID.
function parseResponse(raw) {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
  let members = 0;
  const result = JSON.parse(text, function revive(key, value, context) {
    if (this !== null && !Array.isArray(this)) members++;
    if (typeof value === 'number' && ['messageId', 'folderId', 'id'].includes(key)) return context.source;
    return value;
  });
  if (members !== text.replace(/"(?:[^"\\]|\\.)*"/g, '').split(':').length) {
    throw new Error('Ambiguous mail evidence.');
  }
  return result;
}

// One recipient. These helpers construct bytes and check a provider
// echo only. Each caller owns its approval, exclusive claim and audit trail.
function multipart(message, boundary, html) {
  const fields = { from_email: message.from_email, to_email: message.to_email[0],
    subject: message.subject, content: message.content, html_mode: String(html) };
  const parts = Object.entries(fields).map(([name, value]) =>
    `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`);
  return Buffer.from(parts.join('') + `--${boundary}--\r\n`);
}

function matchesResponse(response, message, projectId, html) {
  const data = response?.data;
  const id = data?.project_details?.id;
  return response?.status === 'success' && Object.keys(response).length === 2
    && data?.isAsync === false && Object.keys(data.project_details || {})
      .every(k => ['id', 'project_name', 'project_type'].includes(k))
    && (id === projectId || (Number.isSafeInteger(id) && String(id) === projectId))
    && ['from_email', 'to_email', 'content', 'subject', 'html_mode', 'isAsync', 'project_details']
      .every(k => Object.hasOwn(data, k))
    && Object.keys(data).every(k => ['from_email', 'to_email', 'content', 'subject', 'html_mode', 'isAsync',
      'project_details', 'display_name', 'cc', 'bcc', 'reply_to', 'attachments'].includes(k))
    && data.from_email === message.from_email && Array.isArray(data.to_email)
    && data.to_email.length === 1 && data.to_email[0] === message.to_email[0]
    && ['cc', 'bcc', 'reply_to', 'attachments'].every(k => data[k] === undefined
      || (Array.isArray(data[k]) && data[k].length === 0))
    && (!html || !Object.hasOwn(data, 'display_name'))
    && data.html_mode === html && data.subject === message.subject && typeof data.content === 'string'
    && (html ? data.content : data.content.replaceAll('\r\n', '\n')) === message.content;
}

// Demo and Launch QA remain plaintext even if a caller supplies an HTML flag.
function catalystBody(message, boundary) {
  return multipart(message, boundary, false);
}

function verifiedResponse(response, message, projectId) {
  return matchesResponse(response, message, projectId, false);
}

function officeAddress(value) {
  return typeof value === 'string' && value.length <= 254 && value.indexOf('@') <= 64
    && /^[a-z0-9_+-]+(?:\.[a-z0-9_+-]+)*@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(value)
    && value.split('@')[1].split('.').every(label => label.length <= 63 && !/^-|-$/.test(label));
}

function officeEnvelope(message) {
  return message && Object.getPrototypeOf(message) === Object.prototype && Reflect.ownKeys(message).length === 5
    && ['from_email', 'to_email', 'subject', 'content', 'html_mode'].every(name =>
      Object.getOwnPropertyDescriptor(message, name)?.value !== undefined)
    && message.html_mode === true && officeAddress(message.from_email)
    && Array.isArray(message.to_email) && message.to_email.length === 1 && officeAddress(message.to_email[0])
    && typeof message.subject === 'string' && message.subject.trim().length > 0
    && !/[\p{C}\p{Zl}\p{Zp}]/u.test(message.subject)
    && typeof message.content === 'string' && message.content.length > 0 && !message.content.includes('\0');
}

function officeBody(message, boundary) {
  if (!officeEnvelope(message) || typeof boundary !== 'string' || !/^[a-z0-9_-]{1,70}$/i.test(boundary)
    || message.content.includes('--' + boundary)) throw new Error('Invalid office envelope.');
  return multipart(message, boundary, true);
}

// The signed office draft binds the exact rendered HTML. Do not normalize
// line endings, accept a sender display name or infer inbox delivery here.
function verifiedOfficeResponse(response, message, projectId) {
  return typeof projectId === 'string' && /^[1-9][0-9]{0,29}$/.test(projectId)
    && Boolean(officeEnvelope(message)) && matchesResponse(response, message, projectId, true);
}

module.exports = { catalystBody, verifiedResponse, parseResponse, officeBody, verifiedOfficeResponse, officeAddress };
