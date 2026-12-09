'use strict';

const useColor = process.stdout.isTTY && !process.env.NO_COLOR;

function wrap(open, close) {
  return (text) => (useColor ? `\u001b[${open}m${text}\u001b[${close}m` : String(text));
}

const color = {
  cyan: wrap('36', '39'),
  green: wrap('32', '39'),
  red: wrap('31', '39'),
  yellow: wrap('33', '39'),
  gray: wrap('90', '39'),
  bold: wrap('1', '22'),
  dim: wrap('2', '22'),
};

const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

function spinner(text) {
  if (!process.stderr.isTTY) {
    process.stderr.write(`${text}...\n`);
    return { stop() {} };
  }
  let i = 0;
  const timer = setInterval(() => {
    process.stderr.write(`\r${color.cyan(SPINNER_FRAMES[i % SPINNER_FRAMES.length])} ${color.gray(text)}`);
    i += 1;
  }, 80);
  let stopped = false;
  return {
    stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      process.stderr.write(`\r${' '.repeat(text.length + 4)}\r`);
    },
  };
}

/**
 * Writes the stream to stdout, colouring reasoning separately and making sure
 * the answer ends with exactly one newline.
 */
function createStreamRenderer() {
  let wroteContent = false;
  let wroteReasoning = false;
  let reasoningOpen = false;

  return {
    push({ type, text }) {
      if (!text) return;
      if (type === 'reasoning') {
        if (!reasoningOpen) {
          process.stdout.write(color.gray('[thinking] '));
          reasoningOpen = true;
        }
        process.stdout.write(color.gray(text));
        wroteReasoning = true;
        return;
      }
      if (reasoningOpen) {
        process.stdout.write('\n');
        reasoningOpen = false;
      }
      process.stdout.write(text);
      wroteContent = true;
    },
    finish() {
      if (reasoningOpen) process.stdout.write('\n');
      if (wroteContent) process.stdout.write('\n');
      return { wroteContent, wroteReasoning };
    },
  };
}

function errorLine(message, hint) {
  process.stderr.write(`${color.red('Error:')} ${message}\n`);
  if (hint) process.stderr.write(`${color.gray(hint)}\n`);
}

function infoLine(message) {
  process.stdout.write(`${message}\n`);
}

module.exports = { color, spinner, createStreamRenderer, errorLine, infoLine, useColor };
