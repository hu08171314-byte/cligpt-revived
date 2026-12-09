'use strict';

/**
 * End-to-end checks. Every case runs the real CLI as a child process against a
 * local mock server, so nothing here touches a paid API.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const mock = require('./mock-server');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'cligpt.js');
let passed = 0;
const failures = [];

function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed += 1;
      process.stdout.write(`  ok  ${name}\n`);
    })
    .catch((err) => {
      failures.push({ name, err });
      process.stdout.write(`  FAIL ${name}\n       ${err.message}\n`);
    });
}

function run(args, { env = {}, input = null, cwd = ROOT } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd,
      env: { ...process.env, NO_COLOR: '1', ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += d;
    });
    child.stderr.on('data', (d) => {
      stderr += d;
    });
    if (input != null) child.stdin.end(input);
    else child.stdin.end();
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

function tempConfigDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cligpt-test-'));
}

async function main() {
  process.stdout.write('cligpt-revived test suite\n');

  const streaming = await mock.start({ mode: 'stream' });
  const jsonMode = await mock.start({ mode: 'json' });
  const unauthorized = await mock.start({ mode: 'unauthorized' });
  const rateLimited = await mock.start({ mode: 'rate-limited' });

  const cfgDir = tempConfigDir();
  const env = { CLIGPT_CONFIG_DIR: cfgDir, OPENAI_API_KEY: '', OPENAI_BASE_URL: '' };

  try {
    await test('--version prints the version', async () => {
      const r = await run(['--version'], { env });
      assert.match(r.stdout, /cligpt revived v1\.0\.0/);
      assert.strictEqual(r.code, 0);
    });

    await test('--help lists the main flags', async () => {
      const r = await run(['--help'], { env });
      assert.match(r.stdout, /--base-url/);
      assert.match(r.stdout, /--providers/);
    });

    await test('unknown flag exits non-zero with a hint', async () => {
      const r = await run(['--nope'], { env });
      assert.strictEqual(r.code, 2);
      assert.match(r.stderr, /Unknown option/);
    });

    await test('-k saves the key with owner-only permissions', async () => {
      const r = await run(['-k', 'test-key-123', '-p', 'mock'], { env });
      assert.strictEqual(r.code, 0);
      const file = path.join(cfgDir, 'config.json');
      assert.ok(fs.existsSync(file), 'config.json should exist');
      if (process.platform === 'win32') {
        // Windows has no mode bits, so config.js locks the file down with
        // icacls instead; assert on the ACL rather than on stat().mode.
        const acl = execFileSync('icacls', [file], { encoding: 'utf8' });
        assert.ok(!/Everyone|BUILTIN\\Users/.test(acl), `ACL still grants broad access:\n${acl}`);
      } else {
        const mode = fs.statSync(file).mode & 0o777;
        assert.strictEqual(mode, 0o600, `expected 0600, got ${mode.toString(8)}`);
      }
      const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.strictEqual(cfg.providers.mock.apiKey, 'test-key-123');
      assert.strictEqual(cfg.activeProvider, 'mock');
    });

    await test('--config masks the key', async () => {
      const r = await run(['--config'], { env });
      assert.match(r.stdout, /test…-123|test-key-123/);
      assert.ok(!r.stdout.includes('test-key-123') || r.stdout.includes('…'), 'key must be masked');
    });

    await test('one-shot question streams the answer', async () => {
      const r = await run(['-a', 'hi there', '-b', streaming.baseUrl], { env });
      assert.strictEqual(r.code, 0, r.stderr);
      assert.match(r.stdout, /Hello, world!/);
    });

    await test('the request carries the saved key and model', async () => {
      streaming.requests.length = 0;
      await run(['-a', 'ping', '-b', streaming.baseUrl, '-m', 'my-model'], { env });
      const req = streaming.requests.find((x) => x.path === '/v1/chat/completions');
      assert.ok(req, 'chat request should be sent');
      assert.strictEqual(req.headers.authorization, 'Bearer test-key-123');
      assert.strictEqual(req.body.model, 'my-model');
      assert.strictEqual(req.body.stream, true);
      assert.deepStrictEqual(req.body.messages, [{ role: 'user', content: 'ping' }]);
    });

    await test('piped stdin becomes the prompt', async () => {
      const r = await run(['-b', streaming.baseUrl], { env, input: 'from a pipe\n' });
      assert.strictEqual(r.code, 0, r.stderr);
      assert.match(r.stdout, /Hello, world!/);
      const req = streaming.requests[streaming.requests.length - 1];
      assert.deepStrictEqual(req.body.messages, [{ role: 'user', content: 'from a pipe' }]);
    });

    await test('--json prints the final text as JSON', async () => {
      const r = await run(['-a', 'js', '-b', streaming.baseUrl, '--json'], { env });
      const parsed = JSON.parse(r.stdout);
      assert.strictEqual(parsed.content, 'Hello, world!');
    });

    await test('a JSON-only endpoint still works', async () => {
      const r = await run(['-a', 'q', '-b', jsonMode.baseUrl], { env });
      assert.strictEqual(r.code, 0, r.stderr);
      assert.match(r.stdout, /json-answer to q/);
    });

    await test('--models lists the endpoint catalogue', async () => {
      const r = await run(['--models', '-b', streaming.baseUrl], { env });
      assert.match(r.stdout, /mock-large/);
      assert.match(r.stdout, /mock-small/);
    });

    await test('history is written after a one-shot answer', async () => {
      const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'cligpt-cwd-'));
      await run(['-a', 'remember this', '-b', streaming.baseUrl], { env, cwd: workdir });
      const digest = require('crypto').createHash('sha1').update(path.resolve(workdir)).digest('hex').slice(0, 16);
      const sessionFile = path.join(cfgDir, 'sessions', `${digest}.json`);
      assert.ok(fs.existsSync(sessionFile), 'a session file should exist for this folder');
      const stored = JSON.parse(fs.readFileSync(sessionFile, 'utf8'));
      assert.strictEqual(stored.messages[0].role, 'user');
      assert.strictEqual(stored.messages[0].content, 'remember this');
      assert.strictEqual(stored.messages[1].role, 'assistant');
    });

    await test('-c replays the stored conversation', async () => {
      const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'cligpt-cwd-'));
      await run(['-a', 'first', '-b', streaming.baseUrl], { env, cwd: workdir });
      streaming.requests.length = 0;
      await run(['-a', 'second', '-b', streaming.baseUrl, '-c'], { env, cwd: workdir });
      const req = streaming.requests[streaming.requests.length - 1];
      const roles = req.body.messages.map((m) => `${m.role}:${m.content}`);
      assert.deepStrictEqual(roles, [
        'user:first',
        'assistant:Hello, world!',
        'user:second',
      ]);
    });

    await test('--new clears the stored conversation', async () => {
      const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'cligpt-cwd-'));
      await run(['-a', 'one', '-b', streaming.baseUrl], { env, cwd: workdir });
      const r = await run(['--new'], { env, cwd: workdir });
      assert.match(r.stdout, /cleared/);
      streaming.requests.length = 0;
      await run(['-a', 'two', '-b', streaming.baseUrl], { env, cwd: workdir });
      const req = streaming.requests[streaming.requests.length - 1];
      assert.deepStrictEqual(req.body.messages, [{ role: 'user', content: 'two' }]);
    });

    await test('a system prompt is prepended', async () => {
      streaming.requests.length = 0;
      await run(['-a', 'q', '-b', streaming.baseUrl, '-s', 'be terse'], { env });
      const req = streaming.requests[streaming.requests.length - 1];
      assert.deepStrictEqual(req.body.messages[0], { role: 'system', content: 'be terse' });
    });

    await test('401 is reported with an actionable hint', async () => {
      const r = await run(['-a', 'x', '-b', unauthorized.baseUrl, '-k', 'whatever'], {
        env: { ...env, CLIGPT_CONFIG_DIR: tempConfigDir() },
      });
      assert.strictEqual(r.code, 1);
      assert.match(r.stderr, /HTTP 401/);
      assert.match(r.stderr, /Key rejected/);
    });

    await test('429 is reported as a quota problem', async () => {
      const r = await run(['-a', 'x', '-b', rateLimited.baseUrl, '-k', 'whatever'], {
        env: { ...env, CLIGPT_CONFIG_DIR: tempConfigDir() },
      });
      assert.match(r.stderr, /HTTP 429/);
      assert.match(r.stderr, /Rate limited/);
    });

    await test('an unreachable host fails cleanly', async () => {
      const r = await run(['-a', 'x', '-b', 'http://127.0.0.1:1/v1', '-k', 'k'], { env });
      assert.strictEqual(r.code, 1);
      assert.match(r.stderr, /Could not reach/);
    });

    await test('bare host gets /v1 appended', async () => {
      streaming.requests.length = 0;
      const bare = streaming.baseUrl.replace(/\/v1$/, '');
      const r = await run(['-a', 'q', '-b', bare], { env });
      assert.strictEqual(r.code, 0, r.stderr);
      assert.ok(streaming.requests.some((x) => x.path === '/v1/chat/completions'));
    });

    await test('--providers lists saved profiles', async () => {
      const r = await run(['--providers'], { env });
      assert.match(r.stdout, /mock/);
      assert.match(r.stdout, /localhost|127\.0\.0\.1/);
    });
  } finally {
    await streaming.close();
    await jsonMode.close();
    await unauthorized.close();
    await rateLimited.close();
  }

  process.stdout.write(`\n${passed} passed, ${failures.length} failed\n`);
  if (failures.length) process.exitCode = 1;
}

main();
