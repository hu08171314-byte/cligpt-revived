'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const DEFAULT_BASE_URL = 'https://api.openai.com/v1';
const DEFAULT_MODEL = 'gpt-4o-mini';

function configDir() {
  if (process.env.CLIGPT_CONFIG_DIR) return process.env.CLIGPT_CONFIG_DIR;
  const xdg = process.env.XDG_CONFIG_HOME;
  const root = xdg && xdg.trim() ? xdg : path.join(os.homedir(), '.config');
  return path.join(root, 'cligpt');
}

function configPath() {
  return path.join(configDir(), 'config.json');
}

function emptyConfig() {
  return { version: 1, activeProvider: 'default', providers: {} };
}

function readConfig() {
  try {
    const raw = fs.readFileSync(configPath(), 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return emptyConfig();
    if (!parsed.providers || typeof parsed.providers !== 'object') parsed.providers = {};
    if (!parsed.activeProvider) parsed.activeProvider = 'default';
    return parsed;
  } catch (_) {
    return emptyConfig();
  }
}

/**
 * Write the config with owner-only permissions. The key must never land in a
 * world-readable file, which is what the original tool did inside its install
 * directory.
 */
/**
 * Restrict the config file to the current user.
 *
 * POSIX: chmod 0600. Windows has no mode bits, chmod is a no-op there, so the
 * file would stay readable by every local account. Use icacls instead: drop the
 * inherited ACEs and grant only this user.
 */
function restrictToOwner(file) {
  if (process.platform === 'win32') {
    const user = process.env.USERNAME;
    if (!user) return;
    try {
      execFileSync('icacls', [file, '/inheritance:r', '/grant:r', `${user}:F`], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } catch (_) {
      /* icacls missing or blocked: fall through, nothing else to try */
    }
    return;
  }
  try {
    fs.chmodSync(file, 0o600);
  } catch (_) {
    /* best effort on filesystems without POSIX modes */
  }
}

function writeConfig(cfg) {
  const dir = configDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = configPath();
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  restrictToOwner(file);
  return file;
}

function getProvider(cfg, name) {
  const providerName = name || cfg.activeProvider || 'default';
  const stored = cfg.providers[providerName] || {};
  return {
    name: providerName,
    apiKey: stored.apiKey || '',
    baseUrl: stored.baseUrl || DEFAULT_BASE_URL,
    model: stored.model || DEFAULT_MODEL,
    fallbacks: Array.isArray(stored.fallbacks)
      ? stored.fallbacks.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim())
      : [],
  };
}

/**
 * Resolve the effective settings for this run. Explicit flags win, then the
 * saved provider, then the environment, then the built-in default.
 */
function resolve(flags = {}) {
  const cfg = readConfig();
  const providerName = flags.provider || cfg.activeProvider || 'default';
  const saved = getProvider(cfg, providerName);

  const apiKey = flags.apiKey || saved.apiKey || process.env.OPENAI_API_KEY || '';
  const baseUrl = normalizeBaseUrl(
    flags.baseUrl || saved.baseUrl || process.env.OPENAI_BASE_URL || DEFAULT_BASE_URL,
  );
  const model = flags.model || saved.model || process.env.OPENAI_MODEL || DEFAULT_MODEL;

  return {
    cfg,
    providerName,
    apiKey,
    baseUrl,
    model,
    fallbacks: saved.fallbacks,
    temperature: flags.temperature != null ? flags.temperature : 0.7,
    maxTokens: flags.maxTokens != null ? flags.maxTokens : null,
    timeoutMs: flags.timeoutMs != null ? flags.timeoutMs : 120000,
    firstTokenMs: flags.firstTokenMs != null ? flags.firstTokenMs : 20000,
  };
}

/**
 * Build the ordered list of models to try for one request: the chosen model
 * first, then whatever the fallback spec names.
 *
 * A spec entry is either a bare model id (`glm-5-flash`) or `provider:model`
 * (`deepseek:deepseek-chat`). The provider form is only recognised when it
 * names a saved provider, so model ids that legitimately contain a colon
 * (`meta/model:free`) still work.
 */
function resolveChain(settings, spec) {
  const cfg = settings.cfg || readConfig();
  const entries =
    spec != null && spec !== true
      ? String(spec)
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : Array.isArray(settings.fallbacks)
        ? settings.fallbacks
        : [];

  const chain = [];
  const seen = new Set([`${settings.providerName}::${settings.model}`]);

  for (const entry of entries) {
    let target = { ...settings, model: entry };
    const split = entry.indexOf(':');
    if (split > 0) {
      const candidate = entry.slice(0, split);
      if (cfg.providers && cfg.providers[candidate]) {
        const saved = getProvider(cfg, candidate);
        target = {
          ...settings,
          providerName: saved.name,
          apiKey: saved.apiKey || settings.apiKey,
          baseUrl: saved.baseUrl,
          model: entry.slice(split + 1),
        };
      }
    }
    const id = `${target.providerName}::${target.model}`;
    if (seen.has(id)) continue;
    seen.add(id);
    chain.push(target);
  }
  return chain;
}

function normalizeBaseUrl(url) {
  let out = String(url || '').trim();
  if (!out) return DEFAULT_BASE_URL;
  out = out.replace(/\/+$/, '');
  // Accept "https://host" as well as "https://host/v1" and "https://host/v1/".
  if (!/\/v\d+[a-z]*$/i.test(out) && !/\/api$/i.test(out)) {
    // Leave already-complete endpoints alone; only append /v1 for bare hosts.
    try {
      const parsed = new URL(out);
      if (!parsed.pathname || parsed.pathname === '/' || parsed.pathname === '') {
        out = `${out}/v1`;
      }
    } catch (_) {
      /* let the request fail with a clear message */
    }
  }
  return out;
}

function saveProvider(patch = {}, providerName) {
  const cfg = readConfig();
  const name = providerName || cfg.activeProvider || 'default';
  const current = cfg.providers[name] || {};
  const next = { ...current };
  for (const key of ['apiKey', 'baseUrl', 'model']) {
    if (patch[key] !== undefined && patch[key] !== null && patch[key] !== '') {
      next[key] = key === 'baseUrl' ? normalizeBaseUrl(patch[key]) : patch[key];
    }
  }
  cfg.providers[name] = next;
  cfg.activeProvider = name;
  return { cfg, file: writeConfig(cfg), provider: getProvider(cfg, name) };
}

function setActiveProvider(name) {
  const cfg = readConfig();
  if (!cfg.providers[name]) cfg.providers[name] = {};
  cfg.activeProvider = name;
  return { cfg, file: writeConfig(cfg), provider: getProvider(cfg, name) };
}

module.exports = {
  DEFAULT_BASE_URL,
  DEFAULT_MODEL,
  configDir,
  configPath,
  readConfig,
  writeConfig,
  getProvider,
  resolve,
  resolveChain,
  normalizeBaseUrl,
  saveProvider,
  setActiveProvider,
};
