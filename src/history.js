'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const { configDir } = require('./config');

const MAX_TURNS = 20; // user+assistant pairs kept on disk
const MAX_CHARS = 40000; // rough guard so a huge pasted log does not blow the context

function sessionsDir() {
  return path.join(configDir(), 'sessions');
}

function sessionFile(cwd) {
  const key = crypto.createHash('sha1').update(path.resolve(cwd || process.cwd())).digest('hex').slice(0, 16);
  return path.join(sessionsDir(), `${key}.json`);
}

function load(cwd) {
  try {
    const parsed = JSON.parse(fs.readFileSync(sessionFile(cwd), 'utf8'));
    if (!parsed || !Array.isArray(parsed.messages)) return { cwd: process.cwd(), messages: [] };
    return parsed;
  } catch (_) {
    return { cwd: path.resolve(cwd || process.cwd()), messages: [] };
  }
}

function trim(messages) {
  let kept = messages.filter((m) => m && m.role && typeof m.content === 'string');
  const maxMessages = MAX_TURNS * 2;
  if (kept.length > maxMessages) kept = kept.slice(kept.length - maxMessages);

  let total = kept.reduce((sum, m) => sum + m.content.length, 0);
  while (total > MAX_CHARS && kept.length > 2) {
    const dropped = kept.shift();
    total -= dropped.content.length;
  }
  return kept;
}

function save(cwd, messages) {
  const dir = sessionsDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const payload = {
    cwd: path.resolve(cwd || process.cwd()),
    updatedAt: new Date().toISOString(),
    messages: trim(messages),
  };
  fs.writeFileSync(sessionFile(cwd), `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  return payload;
}

function clear(cwd) {
  try {
    fs.unlinkSync(sessionFile(cwd));
    return true;
  } catch (_) {
    return false;
  }
}

module.exports = { load, save, clear, trim, sessionFile };
