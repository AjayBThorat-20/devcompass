// src/shared/utils/read-secret.js
// Safe secret ingestion helpers (`P3-02`): prefer stdin or masked interactive
// TTY prompts over command-line argv flags that leak into `ps` and shell history.

const fs = require('fs');
const chalk = require('chalk');

function warnArgvSecret(flagName, stdinHint) {
  console.error(
    chalk.yellow(
      `⚠️  Passing secrets via "${flagName}" exposes them in shell history and process lists. Prefer ${stdinHint} or an environment variable.`
    )
  );
}

async function readSecretFromStdin(input = process.stdin) {
  if (input === process.stdin && process.stdin.isTTY) {
    throw new Error('Cannot read from --*-stdin while stdin is an interactive terminal; pipe the secret on stdin instead.');
  }
  const chunks = [];
  for await (const chunk of input) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'));
  }
  return Buffer.concat(chunks).toString('utf8').trim();
}

async function promptHiddenSecret(promptText = 'Enter secret: ', input = process.stdin, output = process.stderr) {
  if (!input.isTTY) {
    if (input === process.stdin && !input.readableEnded) {
      try {
        const text = fs.readFileSync(0, 'utf8').trim();
        return text || null;
      } catch {
        return null;
      }
    }
    return null;
  }

  return new Promise((resolve) => {
    output.write(promptText);
    const chars = [];
    const wasRaw = Boolean(input.isRaw);
    if (typeof input.setRawMode === 'function') input.setRawMode(true);
    input.resume();

    const onData = (buf) => {
      const str = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf);
      for (const ch of str) {
        if (ch === '\r' || ch === '\n') {
          input.off('data', onData);
          if (typeof input.setRawMode === 'function') input.setRawMode(wasRaw);
          input.pause();
          output.write('\n');
          resolve(chars.join('').trim());
          return;
        }
        if (ch === '\u0003') {
          input.off('data', onData);
          if (typeof input.setRawMode === 'function') input.setRawMode(wasRaw);
          input.pause();
          output.write('\n');
          resolve(null);
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          if (chars.length > 0) chars.pop();
          continue;
        }
        chars.push(ch);
      }
    };
    input.on('data', onData);
  });
}

async function resolveCliSecret({ explicitValue = null, fromStdin = false, promptText = 'Enter secret: ', flagName = '--token', stdinHint = '--token-stdin' } = {}) {
  if (explicitValue) {
    warnArgvSecret(flagName, stdinHint);
    return String(explicitValue).trim();
  }
  if (fromStdin) {
    const val = await readSecretFromStdin();
    if (!val) throw new Error('No secret received on stdin');
    return val;
  }
  if (process.stdin.isTTY) {
    const val = await promptHiddenSecret(promptText);
    return val || null;
  }
  return null;
}

module.exports = {
  warnArgvSecret,
  readSecretFromStdin,
  promptHiddenSecret,
  resolveCliSecret
};
