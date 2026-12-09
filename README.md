# cligpt-revived

A terminal chat client for **any OpenAI-compatible API**: streaming answers, per-folder
conversation history, named provider profiles, zero runtime dependencies.

This is a revival of [cligpt](https://github.com/nandhu-44/CliGPT) by
[@nandhu-44](https://github.com/nandhu-44), which was archived because it depended on the
retired OpenAI v3 SDK and the legacy `/v1/completions` endpoint. The idea and the MIT
license are kept; the client is rewritten. See [NOTICE](NOTICE) for the full list of
changes and the original attribution.

## Why it is useful again

| Original cligpt | cligpt-revived |
| --- | --- |
| `POST /v1/completions` (removed upstream) | `POST /v1/chat/completions` with SSE streaming |
| OpenAI only, hardcoded host | any base URL: OpenAI, DeepSeek, Ollama, LM Studio, gateways |
| key written to `apiKey.json` inside the install dir | `~/.config/cligpt/config.json`, mode `0600` |
| one question per run, no memory | per-folder history, `-c` to continue, `--new` to reset |
| dies when the model errors | automatic failover to the next model in the chain |
| 4 runtime dependencies | none, Node 18+ only |
| no tests | 28 end-to-end tests against a local mock server |

## Install

```bash
git clone https://github.com/<you>/cligpt-revived.git
cd cligpt-revived
node cligpt.js --help      # runs straight from the checkout, no npm install
```

To get a `cligpt` command:

```bash
npm link          # from the checkout
# or
npm install -g .
```

## Use

```bash
# one-shot
cligpt -k sk-your-key          # saved once, 0600
cligpt -a "explain CRLF vs LF in two sentences"

# streaming chat that remembers the conversation in this folder
cligpt -i
# > summarise the file I just pasted
# > and now turn that into bullet points
```

Pipe a prompt in:

```bash
git diff | cligpt -a "review this diff and list the risks"
cat error.log | cligpt -s "you are a Linux troubleshooter"
```

### Other providers

```bash
# DeepSeek
cligpt -p deepseek -k sk-deepseek-key -b https://api.deepseek.com/v1 -m deepseek-chat
cligpt -p deepseek -a "hello"

# local Ollama (no key needed)
cligpt -p ollama -b http://127.0.0.1:11434/v1 -m llama3.1 --api-key none -a "hi"

# a local gateway that speaks OpenAI, e.g. an OpenAI-compatible proxy
cligpt -p local -b http://127.0.0.1:18899/v1 -m some-model -a "hi"

cligpt --providers       # list profiles, * marks the active one
cligpt -p ollama         # switch the active profile
cligpt --models          # what the endpoint offers
cligpt --config          # effective settings, key masked
```

### When a model stops working

Free endpoints run out of quota, rate limits fire, a provider has an outage. Instead of
failing, cligpt walks down a chain of models and answers with the first one that works:

```bash
cligpt -a "hi" -m dead-model -f "backup-model,other-provider:their-model"
# ↳ dead-model returned HTTP 429 — trying backup-model
# Hello!
```

Keep the chain in the config file to get it on every run:

```json
{
  "activeProvider": "free",
  "providers": {
    "free": {
      "baseUrl": "http://127.0.0.1:18899/v1",
      "apiKey": "…",
      "model": "kilo-auto/free",
      "fallbacks": ["mimo-v2.6-flash-free", "iceman-free", "deepseek:deepseek-chat"]
    },
    "deepseek": { "baseUrl": "https://api.deepseek.com/v1", "apiKey": "…", "model": "deepseek-chat" }
  }
}
```

Rules it follows:

- It switches on `429`, `408`, `5xx`, a host it cannot reach, a model that
  stays silent longer than `--first-token` (20s), an answer that comes back empty,
  and a `400`/`403`/`404` that is about the model id itself (delisted from a
  rotating free pool, not offered to this key, misspelled). A server that accepts
  the socket and then says nothing is indistinguishable from a slow model, so it is
  the one failure worth timing out early instead of waiting out `--timeout`.
- It does **not** switch on `401`, on `402`, or on a `404` that is about the
  endpoint: a bad key or a wrong URL fails the same way on every model, so you get
  the real error and the actionable hint instead of a pile of failed attempts.
- It does **not** walk the chain when the pool itself is dry. A free pool shares one
  account and one egress IP, so "free usage limit reached" / "quota window" hits
  every model identically; the run stops on the first one, prints when it comes
  back, and saves you four identical timeouts.
- It never switches mid-answer. If bytes already reached the screen, the error is
  reported rather than restarting and pasting a second reply underneath the first.
- In `-i` mode the model that worked is kept for the rest of the session.
- `-f` applies to one run, `--no-fallback` disables the chain, `fallbacks` in the config
  file is the default.

### The flags that matter

| Flag | Meaning |
| --- | --- |
| `-a, --ask <prompt>` | one-shot question |
| `-i, --interactive` | chat loop; `/exit`, `/new`, `/models` |
| `-m, --model <id>` | model name |
| `-b, --base-url <url>` | API root, `/v1` is added for a bare host |
| `-k, --api-key <key>` | save the key for the active provider |
| `-p, --provider <name>` | use or create a named profile |
| `-c, --continue` | replay the conversation stored for this folder |
| `--new` | forget it |
| `-s, --system <text>` | system prompt |
| `-t, --temperature <n>` | sampling temperature, default 0.7 |
| `--max-tokens <n>` | cap the answer |
| `--timeout <seconds>` | hard cap on one request, default 120 |
| `--first-token <secs>` | give up if the model stays silent this long, default 20 |
| `--no-stream` | wait for the whole answer |
| `-f, --fallback <list>` | models to try next, comma separated |
| `--no-fallback` | fail on the first error |
| `--json` | `{"model": ..., "content": ...}` |

Environment: `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `OPENAI_MODEL`, `CLIGPT_CONFIG_DIR`.

## Where your data lives

```
~/.config/cligpt/config.json          # providers + keys, 0600
~/.config/cligpt/sessions/<hash>.json # history per working directory
```

`--config` never prints a full key. History keeps the last 20 turns and is trimmed to
roughly 40k characters so a pasted log does not silently blow up the context.

## Test

```bash
node test/run-tests.js
```

The suite starts a local mock server and drives the real CLI as a child process:
streaming, JSON-only responses, 401/429 handling, unreachable host, `--json`,
history, `-c`, `--new`, system prompt, model listing, owner-only config permissions,
and the fallback chain (429, 503, silent endpoint, no-switch on 401, `--no-fallback`,
 saved fallbacks).

## Limits worth knowing

- No tokenizer, so `--max-tokens` is passed straight to the provider.
- Reasoning models that emit `reasoning_content` are shown dimmed above the answer,
  but only when the server sends that field.
- History is per folder, not per provider or model: switching `-p` reuses the same
  conversation for that folder. Use `--new` if that is not what you want.

## License

MIT. Original work Copyright (c) 2023 Nandhu Krishnan A. Modifications in this
repository are released under the same license.
