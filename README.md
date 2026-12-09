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
| 4 runtime dependencies | none, Node 18+ only |
| no tests | 20 end-to-end tests against a local mock server |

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
| `--timeout <seconds>` | request timeout, default 120 |
| `--no-stream` | wait for the whole answer |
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
history, `-c`, `--new`, system prompt, model listing, `0600` on the config file.

## Limits worth knowing

- No tokenizer, so `--max-tokens` is passed straight to the provider.
- Reasoning models that emit `reasoning_content` are shown dimmed above the answer,
  but only when the server sends that field.
- History is per folder, not per provider or model: switching `-p` reuses the same
  conversation for that folder. Use `--new` if that is not what you want.

## License

MIT. Original work Copyright (c) 2023 Nandhu Krishnan A. Modifications in this
repository are released under the same license.
