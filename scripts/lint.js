#!/usr/bin/env node
// scripts/lint.js
// Zero-dependency syntax, JSON integrity, formatting, and safety-guard checks.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const JS_DIRS = ['bin', 'src', 'test/unit', 'test/integration', 'scripts'];
const JSON_DIRS = ['data', 'schema'];

function collectFiles(relDir, ext) {
  const fullDir = path.join(ROOT, relDir);
  if (!fs.existsSync(fullDir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(fullDir, { withFileTypes: true })) {
    if (entry.name === 'vendor' || entry.name === 'node_modules') continue;
    const relPath = path.join(relDir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFiles(relPath, ext));
    } else if (entry.isFile() && entry.name.endsWith(ext)) {
      results.push(relPath);
    }
  }
  return results;
}

function main() {
  const errors = [];
  const jsFiles = JS_DIRS.flatMap(d => collectFiles(d, '.js'));
  const jsonFiles = ['package.json', ...JSON_DIRS.flatMap(d => collectFiles(d, '.json'))];

  for (const rel of jsonFiles) {
    try {
      const content = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      if (content.charCodeAt(0) === 0xFEFF) errors.push(`${rel}: UTF-8 BOM is not allowed`);
      JSON.parse(content);
    } catch (err) {
      errors.push(`${rel}: invalid JSON (${err.message})`);
    }
  }

  for (const rel of jsFiles) {
    const abs = path.join(ROOT, rel);
    const content = fs.readFileSync(abs, 'utf8');

    if (content.charCodeAt(0) === 0xFEFF) errors.push(`${rel}: UTF-8 BOM is not allowed`);
    if (content.includes('\r\n')) errors.push(`${rel}: CRLF line endings are not allowed (use LF)`);

    try {
      execFileSync(process.execPath, ['--check', abs], { stdio: 'pipe' });
    } catch (err) {
      errors.push(`${rel}: syntax error (${err.stderr?.toString() || err.message})`);
    }

    if (rel.startsWith('src/') || rel.startsWith('bin/')) {
      if (/\brequire\s*\(\s*['"]axios['"]\s*\)/.test(content)) {
        errors.push(`${rel}: banned dependency require('axios') — use shared http-client.js`);
      }
      if (/\brequire\s*\(\s*['"]child_process['"]\s*\)[\s\S]*\.exec\s*\(/.test(content)) {
        errors.push(`${rel}: banned child_process.exec() — use cross-spawn / execFileSync`);
      }
      if (/\beval\s*\(/.test(content) || /\bnew\s+Function\s*\(/.test(content)) {
        errors.push(`${rel}: banned dynamic code evaluation (eval / new Function)`);
      }
    }
  }

  if (errors.length > 0) {
    console.error('Lint check failed:\n' + errors.map(e => `  - ${e}`).join('\n'));
    process.exit(1);
  }

  console.log(`Lint OK: checked ${jsFiles.length} JS file(s) and ${jsonFiles.length} JSON file(s).`);
}

if (require.main === module) {
  main();
}

module.exports = { main };
