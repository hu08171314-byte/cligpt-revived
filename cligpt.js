#!/usr/bin/env node
'use strict';

const readline = require('readline');

const pkg = require('./package.json');
const config = require('./src/config');
const history = require('./src/history');
const { ApiError, streamChat, listModels, looksModelScoped } = require('./src/api');
const { color, spinner, createStreamRenderer, errorLine } = require('./src/render');

const HELP = `
${color.bold('cligpt')} ${color.gray(`v${pkg.version}`)}
Ask any OpenAI-compatible model from the terminal.

${color.bold('Usage')}
  cligpt -a "your question"          one-shot answer
  cligpt -i                          interactive chat (keeps context)
  echo "question" | cligpt           read the prompt from stdin

${color.bold('Options')}
  -a, --ask <prompt>        ask once and exit; omit the value to be prompted
  -i, --interactive         chat loop, remembers the conversation
  -m, --model <name>        model id (default: ${config.DEFAULT_MODEL})
  -b, --base-url <url>      API root, usually ending in /v1
  -k, --api-key <key>       save the key for the current provider
  -p, --provider <name>     use (or create) a named provider profile
      --providers           list saved provider profiles
      --models              list models offered by the endpoint
  -c, --continue            continue the last conversation in this folder
      --new                 start a fresh conversation
  -s, --system <text>       system prompt for this run
  -t, --temperature <n>     sampling temperature (default 0.7)
      --max-tokens <n>      cap the answer length
      --timeout <seconds>   hard cap on one request (default 120)
      --first-token <secs>  give up if the model stays silent this long (default 20)
      --no-stream           wait for the whole answer instead of streaming
  -f, --fallback <list>     models to switch to when one fails, comma separated
                            (provider:model also works, e.g. deepseek:deepseek-chat)
      --no-fallback         do not switch models, fail on the first error
      --json                print the final text as JSON
      --config              show the effective settings (key is masked)
  -v, --version             print the version
  -h, --help                show this help

${color.bold('Environment')}
  OPENAI_API_KEY, OPENAI_BASE_URL, OPENAI_MODEL, CLIGPT_CONFIG_DIR

${color.bold('Config file')}
  ${config.configPath()}
`.trimStart();

function parseArgs(argv) {
  const flags = {};
  const aliases = {
    a: 'ask',
    i: 'interactive',
    m: 'model',
    b: 'baseUrl',
    k: 'apiKey',
    p: 'provider',
    c: 'continue',
    s: 'system',
    t: 'temperature',
    f: 'fallback',
    v: 'version',
    h: 'help',
  };
  const valued = new Set([
    'ask',
    'model',
    'baseUrl',
    'apiKey',
    'provider',
    'system',
    'temperature',
    'max-tokens',
    'timeout',
    'first-token',
    'fallback',
  ]);
  const booleans = new Set([
    'interactive',
    'providers',
    'models',
    'continue',
    'new',
    'no-stream',
    'no-fallback',
    'json',
    'config',
    'version',
    'help',
  ]);

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('-')) {
      flags.rest = flags.rest || [];
      flags.rest.push(token);
      continue;
    }

    let name;
    let inlineValue;
    if (token.startsWith('--')) {
      const body = token.slice(2);
      const eq = body.indexOf('=');
      name = eq === -1 ? body : body.slice(0, eq);
      inlineValue = eq === -1 ? undefined : body.slice(eq + 1);
    } else {
      const body = token.slice(1);
      const eq = body.indexOf('=');
      const short = eq === -1 ? body : body.slice(0, eq);
      name = aliases[short] || short;
      inlineValue = eq === -1 ? undefined : body.slice(eq + 1);
    }

    if (booleans.has(name)) {
      flags[name] = true;
      continue;
    }
    if (valued.has(name)) {
      if (inlineValue !== undefined) {
        flags[name] = inlineValue;
      } else if (name === 'ask' && (i + 1 >= argv.length || argv[i + 1].startsWith('-'))) {
        // `cligpt -a` with no prompt means "ask me for one".
        flags[name] = true;
      } else if (i + 1 < argv.length) {
        flags[name] = argv[i + 1];
        i += 1;
      } else {
        flags[name] = true;
      }
      continue;
    }
    flags.unknown = flags.unknown || [];
    flags.unknown.push(token);
  }
  return flags;
}

function toNumber(value) {
  if (value === undefined || value === null || value === true) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function maskKey(key) {
  if (!key) return '(none)';
  if (key.length <= 8) return '****';
  return `${key.slice(0, 4)}…${key.slice(-4)}`;
}

function readStdin() {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve('');
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      data += chunk;
    });
    process.stdin.on('end', () => resolve(data.trim()));
    process.stdin.on('error', () => resolve(data.trim()));
  });
}

function askLine(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer);
    });
  });
}

async function runOnce({ settings, messages, stream, jsonOut, fallbacks }) {
  const chain = [settings, ...(fallbacks || [])];

  for (let i = 0; i < chain.length; i += 1) {
    const attempt = chain[i];
    const isLast = i === chain.length - 1;

    const renderer = createStreamRenderer();
    const spin = stream ? spinner(`Asking ${attempt.model}`) : null;
    let firstChunk = true;
    let emitted = false;
    let full = '';

    // In --json mode nothing may reach stdout until the answer is complete,
    // otherwise the output is not parseable.
    const sink = jsonOut ? { push() {}, finish: () => ({ wroteContent: true }) } : renderer;

    try {
      for await (const chunk of streamChat({
        baseUrl: attempt.baseUrl,
        apiKey: attempt.apiKey,
        model: attempt.model,
        messages,
        temperature: settings.temperature,
        maxTokens: settings.maxTokens,
        timeoutMs: settings.timeoutMs,
        firstTokenMs: settings.firstTokenMs,
      })) {
        if (firstChunk) {
          if (spin) spin.stop();
          firstChunk = false;
        }
        sink.push(chunk);
        if (chunk.type === 'content' && chunk.text) {
          emitted = true;
          full += chunk.text;
        }
      }
    } catch (err) {
      if (spin) spin.stop();

      // The whole free pool can run dry at once (one account, one egress IP).
      // Walking the rest of the chain only burns a timeout per model and ends
      // in the same message, so stop here and say when it comes back.
      if (isLaneWideQuota(err)) {
        const reset = laneQuotaReset(err);
        process.stderr.write(
          `${color.gray(
            `  ${attempt.model}: the whole free pool is out of quota${reset ? ` until ${reset}` : ''} — not switching`,
          )}\n`,
        );
        throw err;
      }

      // Never switch models mid-answer: the user would see two replies glued
      // together. Only a request that failed before printing anything is safe
      // to retry somewhere else.
      const canRetry = !emitted && !isLast && isRetryable(err);
      if (!canRetry) {
        if (!emitted && !isLast && !isRetryable(err)) {
          process.stderr.write(
            `${color.gray(`  ${attempt.model}: ${describeError(err)} — not a transient error, not switching`)}\n`,
          );
        }
        throw err;
      }

      process.stderr.write(
        `${color.yellow('↳')} ${color.gray(
          `${attempt.model} ${describeError(err)} — trying ${chain[i + 1].model}`,
        )}\n`,
      );
      continue;
    }

    if (spin) spin.stop();

    // An empty answer is not a usable result: move on to the next model while
    // there is one, instead of making the user notice and retry by hand.
    if (!full.trim() && !isLast) {
      process.stderr.write(
        `${color.yellow('↳')} ${color.gray(
          `${attempt.model} returned an empty answer — trying ${chain[i + 1].model}`,
        )}\n`,
      );
      continue;
    }

    if (jsonOut) {
      process.stdout.write(
        `${JSON.stringify({ model: attempt.model, content: full }, null, 2)}\n`,
      );
    } else {
      const { wroteContent } = sink.finish();
      if (!wroteContent) {
        errorLine('The model returned an empty answer.', 'Try again, or switch model with -m.');
      }
    }
    return { content: full, model: attempt.model, settings: attempt };
  }

  /* istanbul ignore next -- unreachable: the last attempt always throws */
  throw new ApiError('Every model in the fallback chain failed.');
}

/**
 * Worth retrying on another model? Rate limits, server faults, timeouts and
 * plain network failures qualify, and so does a failure that is about this
 * model id itself (delisted from a rotating free pool, not offered to this key).
 * A bad key or a bad endpoint does not: another model id would fail the same way.
 */
function isRetryable(err) {
  if (!(err instanceof ApiError)) return true;
  if (err.status === 0) return true; // could not reach the host
  if (err.status === 408 || err.status === 429) return true;
  if (err.status >= 500) return true;
  // 400/403/404 that名指 the model: the next id in the chain is a real fix.
  if ([400, 403, 404].includes(err.status) && looksModelScoped(err.message)) return true;
  return false;
}

function describeError(err) {
  if (!(err instanceof ApiError)) return `failed (${err && err.message ? err.message : err})`;
  if (err.status) return `returned HTTP ${err.status}`;
  // Status 0 groups every transport problem; the message says which one.
  if (/^Could not reach/.test(err.message)) return 'was unreachable';
  return err.message;
}

/**
 * One account, one egress IP, one quota: when the free pool is dry every model
 * in the chain fails the same way. Recognise that instead of marching through
 * the fallbacks.
 */
function isLaneWideQuota(err) {
  if (!(err instanceof ApiError) || err.status !== 429) return false;
  const text = `${err.message || ''} ${err.body || ''}`;
  return /free usage limit|quota window|switch the lane/i.test(text);
}

/** The reset moment the gateway advertises, in local time, or '' if absent. */
function laneQuotaReset(err) {
  const text = `${err.message || ''} ${err.body || ''}`;
  const m = text.match(/retry after (\d{4}-\d{2}-\d{2}T[\d:.]+Z)/i);
  if (!m) return '';
  const when = new Date(m[1]);
  if (Number.isNaN(when.getTime())) return '';
  return when.toLocaleString([], { hour: '2-digit', minute: '2-digit' });
}

async function ensureKey(settings) {
  if (settings.apiKey) return settings;
  if (!process.stdin.isTTY) {
    throw new ApiError('No API key available.', {
      hint: 'Save one with `cligpt -k <key>`, or export OPENAI_API_KEY. Local servers that need no key: pass `--api-key none`.',
    });
  }
  const key = await askLine(`${color.cyan('API key')} ${color.gray('(saved to the config file)')}: `);
  if (!key.trim()) {
    throw new ApiError('No API key available.', {
      hint: 'Save one with `cligpt -k <key>`, or export OPENAI_API_KEY. Local servers that need no key: pass `--api-key none`.',
    });
  }
  const saved = config.saveProvider({ apiKey: key.trim() }, settings.providerName);
  return { ...settings, apiKey: saved.provider.apiKey };
}

async function main() {
  const flags = parseArgs(process.argv.slice(2));

  if (flags.unknown) {
    errorLine(`Unknown option: ${flags.unknown.join(' ')}`, 'Run `cligpt --help` for the list.');
    process.exitCode = 2;
    return;
  }
  if (flags.version) {
    process.stdout.write(`cligpt revived v${pkg.version}\n`);
    return;
  }
  if (flags.help) {
    process.stdout.write(HELP);
    return;
  }

  // --- configuration-only commands -----------------------------------------
  if (flags.providers) {
    const cfg = config.readConfig();
    const names = Object.keys(cfg.providers);
    if (!names.length) {
      process.stdout.write('No provider saved yet. Create one with `cligpt -p <name> -k <key>`.\n');
      return;
    }
    for (const name of names) {
      const p = config.getProvider(cfg, name);
      const mark = name === cfg.activeProvider ? color.green('*') : ' ';
      process.stdout.write(`${mark} ${color.bold(name)}  ${p.model}  ${p.baseUrl}  ${maskKey(p.apiKey)}\n`);
    }
    return;
  }

  if (flags.models) {
    const settings = config.resolve({
      provider: flags.provider,
      baseUrl: flags.baseUrl,
      apiKey: flags.apiKey,
      model: flags.model,
    });
    const spin = spinner('Fetching models');
    try {
      const ids = await listModels({ baseUrl: settings.baseUrl, apiKey: settings.apiKey });
      spin.stop();
      if (!ids.length) {
        process.stdout.write('The endpoint returned no models.\n');
        return;
      }
      process.stdout.write(`${color.gray(`${ids.length} models at ${settings.baseUrl}`)}\n`);
      for (const id of ids) process.stdout.write(`  ${id}\n`);
    } catch (err) {
      spin.stop();
      errorLine(err.message, err.hint);
      process.exitCode = 1;
    }
    return;
  }

  if (flags.config) {
    const settings = config.resolve({
      provider: flags.provider,
      baseUrl: flags.baseUrl,
      apiKey: flags.apiKey,
      model: flags.model,
    });
    const chain = config.resolveChain(settings, flags.fallback);
    const rows = [
      ['config file', config.configPath()],
      ['provider', settings.providerName],
      ['base url', settings.baseUrl],
      ['model', settings.model],
      ['fallbacks', chain.length ? chain.map((c) => c.model).join(' → ') : '(none)'],
      ['api key', maskKey(settings.apiKey)],
      ['first token', `${Math.round(settings.firstTokenMs / 1000)}s`],
      ['temperature', String(settings.temperature)],
      ['max tokens', settings.maxTokens ? String(settings.maxTokens) : '(provider default)'],
    ];
    for (const [k, v] of rows) process.stdout.write(`${color.gray(k.padEnd(12))} ${v}\n`);
    return;
  }

  // -k saves the key. If a question was also given, keep going and answer it,
  // otherwise stop once the key is stored.
  const chatting = Boolean(flags.ask || flags.interactive || flags.rest || !process.stdin.isTTY);
  if (flags.apiKey && flags.apiKey !== true) {
    const saved = config.saveProvider(
      { apiKey: flags.apiKey, baseUrl: flags.baseUrl, model: flags.model },
      flags.provider,
    );
    process.stderr.write(
      `${color.green('Saved')} key for provider ${color.bold(saved.provider.name)} (${maskKey(saved.provider.apiKey)})\n`,
    );
    if (!chatting) {
      process.stdout.write(`${color.gray(`config: ${saved.file}`)}\n`);
      return;
    }
  }

  if (flags.provider && flags.provider !== true && !flags.ask && !flags.interactive) {
    const cfg = config.readConfig();
    if (cfg.providers[flags.provider]) {
      const saved = config.setActiveProvider(flags.provider);
      process.stdout.write(
        `Active provider: ${color.bold(saved.provider.name)} ${color.gray(`${saved.provider.model} · ${saved.provider.baseUrl}`)}\n`,
      );
      return;
    }
  }

  if (flags.new) {
    history.clear();
    if (!flags.ask && !flags.interactive) {
      process.stdout.write('Conversation history cleared for this folder.\n');
      return;
    }
  }

  // --- chat ----------------------------------------------------------------
  let settings = config.resolve({
    provider: flags.provider,
    baseUrl: flags.baseUrl,
    apiKey: flags.apiKey,
    model: flags.model,
    temperature: toNumber(flags.temperature),
    maxTokens: toNumber(flags['max-tokens']),
    timeoutMs: toNumber(flags.timeout) != null ? toNumber(flags.timeout) * 1000 : null,
    firstTokenMs: toNumber(flags['first-token']) != null ? toNumber(flags['first-token']) * 1000 : null,
  });

  const wantsChat = Boolean(flags.ask || flags.interactive || flags.rest || !process.stdin.isTTY);
  if (!wantsChat) {
    process.stdout.write(HELP);
    return;
  }
  settings = await ensureKey(settings);

  const fallbacks = flags['no-fallback'] ? [] : config.resolveChain(settings, flags.fallback);
  if (flags.fallback && fallbacks.length) {
    process.stderr.write(
      `${color.gray(`fallback chain: ${[settings.model, ...fallbacks.map((f) => f.model)].join(' → ')}`)}\n`,
    );
  }

  const systemPrompt = flags.system && flags.system !== true ? String(flags.system) : '';
  const stored = flags.continue ? history.load() : { messages: [] };
  const messages = Array.isArray(stored.messages) ? stored.messages.slice() : [];
  const baseMessages = () =>
    systemPrompt ? [{ role: 'system', content: systemPrompt }, ...messages] : messages.slice();

  if (flags.interactive) {
    process.stdout.write(`${color.bold('cligpt')} ${color.gray(`${settings.model} · ${settings.baseUrl}`)}\n`);
    process.stdout.write(`${color.gray('Type a message. /exit to quit, /new to reset, /models to list models.')}\n\n`);
    if (stored.messages.length) {
      process.stdout.write(`${color.gray(`resumed a conversation with ${stored.messages.length} messages`)}\n\n`);
    }
    for (;;) {
      const input = await askLine(color.cyan('> '));
      const text = input.trim();
      if (!text) continue;
      if (text === '/exit' || text === '/quit') break;
      if (text === '/new') {
        messages.length = 0;
        history.clear();
        process.stdout.write(`${color.gray('conversation cleared')}\n\n`);
        continue;
      }
      if (text === '/models') {
        try {
          const ids = await listModels({ baseUrl: settings.baseUrl, apiKey: settings.apiKey });
          process.stdout.write(`${ids.join('\n')}\n\n`);
        } catch (err) {
          errorLine(err.message, err.hint);
        }
        continue;
      }
      messages.push({ role: 'user', content: text });
      try {
        const result = await runOnce({
          settings,
          messages: baseMessages(),
          stream: !flags['no-stream'],
          jsonOut: false,
          fallbacks,
        });
        if (result.model !== settings.model) {
          // Keep answering with the model that actually worked, instead of
          // paying for the same failed attempt on every turn.
          settings = { ...settings, model: result.model };
          process.stdout.write(`${color.gray(`using ${result.model} for the rest of this session`)}\n`);
        }
        if (result.content) {
          messages.push({ role: 'assistant', content: result.content });
          history.save(undefined, messages);
        }
      } catch (err) {
        messages.pop();
        if (err instanceof ApiError) errorLine(err.message, err.hint);
        else errorLine(err.message);
      }
      process.stdout.write('\n');
    }
    return;
  }

  // One-shot (or piped) mode.
  let prompt = typeof flags.ask === 'string' ? flags.ask.trim() : '';
  if (!prompt && flags.rest && flags.rest.length) prompt = flags.rest.join(' ');
  if (!prompt) prompt = await readStdin();
  if (!prompt) prompt = await askLine(color.cyan('Prompt: '));
  if (!String(prompt).trim()) {
    errorLine('Nothing to ask.', 'Pass a prompt with -a "question".');
    process.exitCode = 2;
    return;
  }

  messages.push({ role: 'user', content: prompt });

  try {
    const result = await runOnce({
      settings,
      messages: baseMessages(),
      stream: !flags['no-stream'],
      jsonOut: Boolean(flags.json),
      fallbacks,
    });
    if (result.content) {
      messages.push({ role: 'assistant', content: result.content });
      history.save(undefined, messages);
    }
  } catch (err) {
    messages.pop();
    if (err instanceof ApiError) errorLine(err.message, err.hint);
    else errorLine(err.message);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  errorLine(err && err.message ? err.message : String(err));
  process.exitCode = 1;
});
