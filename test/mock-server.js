'use strict';

/**
 * A tiny OpenAI-compatible mock used by the test suite. It can behave like a
 * well-behaved streaming server, a JSON-only server, or a broken one.
 *
 * `models` maps a model id to its own behaviour, so a fallback chain can be
 * tested against one server: { 'dead-model': 'rate-limited' }.
 */

const http = require('http');

function start({ port = 0, mode = 'stream', models = {} } = {}) {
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
        const behaviour = (payload?.model && models[payload.model]) || mode;
        if (behaviour === 'unauthorized') {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Invalid API key' } }));
          return;
        }
        if (behaviour === 'rate-limited') {
          res.writeHead(429, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Rate limit reached' } }));
          return;
        }
        if (behaviour === 'silent') {
          // Accept the request and then say nothing at all, forever. This is
          // the failure that looks like a slow model.
          return;
        }
        if (behaviour === 'server-error') {
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Upstream is down' } }));
          return;
        }
        if (behaviour === 'model-gone') {
          // A rotating free pool delists models: 404 that is about the id, not
          // about the endpoint, so another model can still answer.
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: `model "${payload?.model}" not found` } }));
          return;
        }
        if (behaviour === 'lane-quota') {
          // The pool-level limit: one account and one egress IP are shared by
          // every model, so a fallback would hit the same wall.
          res.writeHead(429, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              error: {
                message:
                  'Free usage limit reached. Free models work in the pool — retry after 2026-12-10T00:00:00.861Z, or switch the lane\'s exit proxy',
                type: 'rate_limit_error',
                code: 'RATE_LIMIT',
              },
            }),
          );
          return;
        }
        if (behaviour === 'empty') {
          // Healthy response, but the model says nothing usable.
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant' } }] })}\n\n`);
          res.end('data: [DONE]\n\n');
          return;
        }

        const question = (payload?.messages || [])
          .filter((m) => m.role === 'user')
          .map((m) => m.content)
          .join(' | ');

        if (behaviour === 'json') {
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
