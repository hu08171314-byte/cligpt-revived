'use strict';

class ApiError extends Error {
  constructor(message, { status = 0, body = '', hint = '' } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.body = body;
    this.hint = hint;
  }
}

function extractErrorMessage(status, text) {
  let detail = '';
  try {
    const parsed = JSON.parse(text);
    detail =
      parsed?.error?.message ||
      parsed?.error?.error?.message ||
      parsed?.message ||
      (typeof parsed?.error === 'string' ? parsed.error : '');
  } catch (_) {
    detail = String(text || '').slice(0, 300);
  }
  return detail.trim();
}

function hintForStatus(status, message = '') {
  switch (status) {
    case 401:
      return 'Key rejected. Check it with `cligpt -k <key>` or set OPENAI_API_KEY.';
    case 402:
      return 'Key is valid but the account is out of credit.';
    case 403:
      return looksModelScoped(message)
        ? 'This key cannot use that model. Switch model (`-m`) or list what is offered (`--models`).'
        : 'This key is not allowed to use that model or endpoint.';
    case 404:
      return looksModelScoped(message)
        ? 'Model id not found on this endpoint. Check it with `--models`, or let the fallback chain take over.'
        : 'Endpoint not found. If you are on a proxy, check --base-url (it usually ends in /v1).';
    case 429:
      return 'Rate limited or out of quota. Wait a moment, or switch model/provider.';
    case 500:
    case 502:
    case 503:
    case 504:
      return 'The upstream service is failing right now. Retry in a moment.';
    default:
      return '';
  }
}

/**
 * True when the failure is about this particular model id (the model was
 * delisted, is not offered to this key, or does not exist) rather than about
 * the endpoint or the key. Free model pools rotate models in and out, so these
 * failures are exactly the ones another model can fix.
 */
function looksModelScoped(message) {
  const text = String(message || '');
  if (!/model|模型/i.test(text)) return false;
  return /not found|does not exist|no such|unknown|unsupported|not supported|invalid|不存在|不支持|无权|not allowed|not permitted/i.test(text);
}

async function readErrorBody(response) {
  try {
    return await response.text();
  } catch (_) {
    return '';
  }
}

function timeoutSignal(ms, outer) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('timeout')), ms);
  if (outer) {
    if (outer.aborted) controller.abort(outer.reason);
    else outer.addEventListener('abort', () => controller.abort(outer.reason), { once: true });
  }
  return { signal: controller.signal, controller, clear: () => clearTimeout(timer) };
}

function chatUrl(baseUrl) {
  return `${String(baseUrl).replace(/\/+$/, '')}/chat/completions`;
}

function modelsUrl(baseUrl) {
  return `${String(baseUrl).replace(/\/+$/, '')}/models`;
}

function buildPayload({ model, messages, temperature, maxTokens, stream }) {
  const payload = { model, messages, stream: Boolean(stream) };
  if (temperature != null) payload.temperature = temperature;
  if (maxTokens) payload.max_tokens = maxTokens;
  return payload;
}

function headers(apiKey) {
  const h = {
    'content-type': 'application/json',
    accept: 'text/event-stream',
    'user-agent': 'cligpt-revived/1.0.0',
  };
  if (apiKey) h.authorization = `Bearer ${apiKey}`;
  return h;
}

/**
 * Stream a chat completion, yielding { type: 'content' | 'reasoning', text }.
 * Falls back to a single non-streamed body if the server ignores stream:true
 * and answers with plain JSON.
 */
async function* streamChat(options) {
  const {
    baseUrl,
    apiKey,
    model,
    messages,
    temperature,
    maxTokens,
    timeoutMs,
    firstTokenMs,
    signal,
  } = options;
  const { signal: requestSignal, controller, clear } = timeoutSignal(timeoutMs || 120000, signal);

  // Worst failure mode there is: the host accepts the socket and then says
  // nothing. It looks exactly like a slow model, and the user just watches a
  // spinner. Give up quickly instead, so the caller can try another model.
  const firstMs = firstTokenMs || 20000;
  let quiet = false;
  let gotFirst = false;
  const guard = setTimeout(() => {
    quiet = true;
    controller.abort(new Error('first-token timeout'));
  }, firstMs);

  const firstToken = () => {
    if (gotFirst) return;
    gotFirst = true;
    clearTimeout(guard);
  };

  const quietError = () =>
    new ApiError(`no answer within ${Math.round(firstMs / 1000)}s`, {
      hint: 'The model took the request and went quiet. Try another model, or raise --first-token.',
    });

  let response;
  try {
    response = await fetch(chatUrl(baseUrl), {
      method: 'POST',
      headers: headers(apiKey),
      body: JSON.stringify(buildPayload({ model, messages, temperature, maxTokens, stream: true })),
      signal: requestSignal,
    });
  } catch (err) {
    clear();
    clearTimeout(guard);
    if (quiet) throw quietError();
    if (err?.name === 'AbortError') {
      throw new ApiError('Request was cancelled or timed out.', { hint: 'Try a shorter prompt or raise --timeout.' });
    }
    throw new ApiError(`Could not reach ${baseUrl}: ${err.message}`, {
      hint: 'Check the address and your network. For a local server, make sure it is running.',
    });
  }

  if (!response.ok) {
    const text = await readErrorBody(response);
    clear();
    clearTimeout(guard);
    const detail = extractErrorMessage(response.status, text);
    throw new ApiError(
      `HTTP ${response.status}${detail ? `: ${detail}` : ''}`,
      { status: response.status, body: text, hint: hintForStatus(response.status, detail) },
    );
  }

  const contentType = String(response.headers.get('content-type') || '');

  // Some gateways ignore stream:true and return one JSON document.
  if (contentType.includes('application/json')) {
    const text = await response.text();
    clear();
    clearTimeout(guard);
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (_) {
      throw new ApiError('Upstream returned malformed JSON.', { body: text });
    }
    const message = parsed?.choices?.[0]?.message || {};
    if (message.reasoning_content) yield { type: 'reasoning', text: message.reasoning_content };
    yield { type: 'content', text: message.content || parsed?.choices?.[0]?.text || '' };
    return;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let sawContent = false;

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let newlineIndex;
      while ((newlineIndex = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newlineIndex).replace(/\r$/, '');
        buffer = buffer.slice(newlineIndex + 1);
        if (!line || line.startsWith(':')) continue;

        if (!line.startsWith('data:')) {
          // Non-SSE junk (e.g. a keepalive banner) is ignored on purpose.
          continue;
        }
        const data = line.slice(5).trim();
        if (!data) continue;
        firstToken();
        if (data === '[DONE]') return;

        let chunk;
        try {
          chunk = JSON.parse(data);
        } catch (_) {
          continue;
        }

        if (chunk?.error) {
          const detail = chunk.error.message || JSON.stringify(chunk.error);
          throw new ApiError(`Upstream error: ${detail}`, { body: data });
        }

        const delta = chunk?.choices?.[0]?.delta || {};
        if (delta.reasoning_content) yield { type: 'reasoning', text: delta.reasoning_content };
        if (delta.content) {
          sawContent = true;
          yield { type: 'content', text: delta.content };
        }
      }
    }
  } catch (err) {
    if (err instanceof ApiError) throw err;
    if (quiet) throw quietError();
    throw new ApiError(`The connection dropped mid-answer: ${err.message}`, {
      hint: 'Try again, or switch model with -m.',
    });
  } finally {
    clear();
    clearTimeout(guard);
    try {
      await reader.cancel();
    } catch (_) {
      /* stream already closed */
    }
  }

  if (!sawContent) {
    // A 200 with no content at all usually means the model refused quietly.
    yield { type: 'content', text: '' };
  }
}

async function listModels({ baseUrl, apiKey, timeoutMs, signal }) {
  const { signal: requestSignal, clear } = timeoutSignal(timeoutMs || 30000, signal);
  try {
    const response = await fetch(modelsUrl(baseUrl), {
      headers: headers(apiKey),
      signal: requestSignal,
    });
    if (!response.ok) {
      const text = await readErrorBody(response);
      throw new ApiError(`HTTP ${response.status}`, {
        status: response.status,
        body: text,
        hint: hintForStatus(response.status),
      });
    }
    const parsed = await response.json();
    const rows = Array.isArray(parsed?.data) ? parsed.data : Array.isArray(parsed) ? parsed : [];
    return rows
      .map((row) => (typeof row === 'string' ? row : row?.id))
      .filter(Boolean)
      .sort();
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(`Could not list models from ${baseUrl}: ${err.message}`, {
      hint: 'Not every OpenAI-compatible server implements GET /models. You can still pass -m <model>.',
    });
  } finally {
    clear();
  }
}

module.exports = { ApiError, streamChat, listModels, chatUrl, modelsUrl, hintForStatus, looksModelScoped };
