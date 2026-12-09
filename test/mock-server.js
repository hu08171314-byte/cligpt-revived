'use strict';

/**
 * A tiny OpenAI-compatible mock used by the test suite. It can behave like a
 * well-behaved streaming server, a JSON-only server, or a broken one.
 */

const http = require('http');

function start({ port = 0, mode = 'stream' } = {}) {
  const requests = [];

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => {
      body += c;
    });
    req.on('end', () => {
      const url = new URL(req.url, 'http://localhost');
      let payload = null;
      try {
        payload = body ? JSON.parse(body) : null;
      } catch (_) {
        payload = null;
      }
      requests.push({ method: req.method, path: url.pathname, headers: req.headers, body: payload });

      const auth = req.headers.authorization || '';
      const key = auth.replace(/^Bearer\s+/i, '');

      if (url.pathname === '/v1/models') {
        if (key === 'bad-key') {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Incorrect API key provided' } }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-large' }, { id: 'mock-small' }] }));
        return;
      }

      if (url.pathname === '/v1/chat/completions') {
        if (mode === 'unauthorized') {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Invalid API key' } }));
          return;
        }
        if (mode === 'rate-limited') {
          res.writeHead(429, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Rate limit reached' } }));
          return;
        }

        const question = (payload?.messages || [])
          .filter((m) => m.role === 'user')
          .map((m) => m.content)
          .join(' | ');

        if (mode === 'json') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 'mock',
              choices: [{ index: 0, message: { role: 'assistant', content: `json-answer to ${question}` } }],
            }),
          );
          return;
        }

        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });

        const pieces = ['Hello', ', ', 'world', '!'];
        let i = 0;
        const timer = setInterval(() => {
          if (i < pieces.length) {
            res.write(
              `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: pieces[i] } }] })}\n\n`,
            );
            i += 1;
            return;
          }
          clearInterval(timer);
          res.write('data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n');
          res.write('data: [DONE]\n\n');
          res.end();
        }, 5);
        return;
      }

      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'not found' } }));
    });
  });

  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      const address = server.address();
      resolve({
        port: address.port,
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        requests,
        close: () =>
          new Promise((done) => {
            server.closeAllConnections?.();
            server.close(() => done());
          }),
      });
    });
  });
}

module.exports = { start };

if (require.main === module) {
  start({ port: Number(process.env.PORT || 0) }).then((srv) => {
    process.stdout.write(`mock server on ${srv.baseUrl}\n`);
  });
}
