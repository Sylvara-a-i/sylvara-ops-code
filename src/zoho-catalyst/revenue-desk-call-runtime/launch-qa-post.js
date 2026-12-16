'use strict';

const https = require('node:https');

// Launch providers use one fresh socket, a bounded response and the Launch deadline.
// No redirect or retry may replay a POST whose effect is unknown.
function postOnce(hostname, path, headers, body, signal, allowedStatuses, parse) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname, path, method: 'POST', agent: false, signal,
      headers: { ...headers, 'Content-Length': body.length },
    }, res => {
      res.once('error', () => reject(new Error('Launch QA submission is unconfirmed.')));
      res.once('aborted', () => reject(new Error('Launch QA submission is unconfirmed.')));
      if (!allowedStatuses.includes(res.statusCode) || !/^application\/json\b/i.test(res.headers['content-type'] || '')) {
        res.destroy();
        reject(new Error('Launch QA submission is unconfirmed.'));
        return;
      }
      const chunks = [];
      let size = 0;
      res.on('data', chunk => {
        size += chunk.length;
        if (size > 16384) {
          res.destroy();
          reject(new Error('Launch QA submission is unconfirmed.'));
          return;
        }
        chunks.push(chunk);
      });
      res.once('end', () => {
        try {
          const bytes = Buffer.concat(chunks);
          resolve(parse ? parse(bytes) : JSON.parse(bytes.toString('utf8')));
        }
        catch { reject(new Error('Launch QA submission is unconfirmed.')); }
      });
    });
    req.once('error', () => reject(new Error('Launch QA submission is unconfirmed.')));
    req.end(body);
  });
}

module.exports = { postOnce };
