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

// One plaintext recipient. These helpers construct bytes and check a provider
// echo only. Each caller owns its approval, exclusive claim and audit trail.
function catalystBody(message, boundary) {
  const fields = { from_email: message.from_email, to_email: message.to_email[0],
    subject: message.subject, content: message.content, html_mode: 'false' };
  const parts = Object.entries(fields).map(([name, value]) =>
    `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`);
  return Buffer.from(parts.join('') + `--${boundary}--\r\n`);
}

function verifiedResponse(response, message, projectId) {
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
    && data.html_mode === false && data.subject === message.subject && typeof data.content === 'string'
    && data.content.replaceAll('\r\n', '\n') === message.content;
}

module.exports = { catalystBody, verifiedResponse, parseResponse };
