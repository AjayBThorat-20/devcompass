#!/usr/bin/env node
// scripts/sync-docs-metrics.js
// Generates and verifies repository file, test, aggressive-check, and exit-code
// documentation metrics in README.md (`P3-07`).

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const README_PATH = path.join(ROOT, 'README.md');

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

function countUnitTestCases() {
  const unitDir = path.join(ROOT, 'test/unit');
  if (!fs.existsSync(unitDir)) return 0;
  let total = 0;
  for (const file of fs.readdirSync(unitDir)) {
    if (!file.endsWith('.test.js')) continue;
    const text = fs.readFileSync(path.join(unitDir, file), 'utf8');
    const matches = text.match(/^\s*(?:it|test)\s*\(/gm);
    if (matches) total += matches.length;
  }
  return total;
}

function countAggressiveChecks() {
  const aggPath = path.join(ROOT, 'test/integration/aggressive-suite.js');
  if (!fs.existsSync(aggPath)) return 0;
  const text = fs.readFileSync(aggPath, 'utf8');
  const matches = text.match(/^\s*(?:test|await\s+runAsyncTest)\s*\(/gm);
  return matches ? matches.length : 0;
}

function collectMetrics() {
  const jsFiles = JS_DIRS.flatMap(d => collectFiles(d, '.js'));
  const jsonFiles = ['package.json', ...JSON_DIRS.flatMap(d => collectFiles(d, '.json'))];
  return {
    jsCount: jsFiles.length,
    jsonCount: jsonFiles.length,
    unitTestCases: countUnitTestCases(),
    aggressiveChecks: countAggressiveChecks()
  };
}

function updateReadmeContent(readmeText, metrics) {
  let updated = readmeText.replace(
    /^(npm run lint\s+# .*?\()\d+ JS, \d+ JSON(\))/m,
    `$1${metrics.jsCount} JS, ${metrics.jsonCount} JSON$2`
  );
  updated = updated.replace(
    /^(npm run test:aggressive\s+# )\d+( fuzzing,)/m,
    `$1${metrics.aggressiveChecks}$2`
  );
  updated = updated.replace(
    /^(npm run test:coverage\s+# )\d+( unit tests via)/m,
    `$1${metrics.unitTestCases}$2`
  );
  return updated;
}

function verifyReadmeMetrics(readmeText, metrics) {
  const errors = [];
  const lintMatch = readmeText.match(/npm run lint\s+# .*?\((\d+) JS, (\d+) JSON\)/);
  if (!lintMatch) {
    errors.push('README.md is missing the `npm run lint` file-count summary');
  } else {
    if (Number(lintMatch[1]) !== metrics.jsCount || Number(lintMatch[2]) !== metrics.jsonCount) {
      errors.push(`README.md lint counts (${lintMatch[1]} JS, ${lintMatch[2]} JSON) differ from actual (${metrics.jsCount} JS, ${metrics.jsonCount} JSON)`);
    }
  }

  const aggMatch = readmeText.match(/npm run test:aggressive\s+# (\d+) fuzzing,/);
  if (!aggMatch) {
    errors.push('README.md is missing the `npm run test:aggressive` check count');
  } else if (Number(aggMatch[1]) !== metrics.aggressiveChecks) {
    errors.push(`README.md aggressive count (${aggMatch[1]}) differs from actual (${metrics.aggressiveChecks})`);
  }

  if (!/## Exit Codes/i.test(readmeText) || !/\|\s*`?2`?\s*\|/.test(readmeText) || !/\|\s*`?3`?\s*\|/.test(readmeText)) {
    errors.push('README.md is missing the documented Exit Codes table (0, 1, 2, 3)');
  }

  return errors;
}

function main() {
  const args = process.argv.slice(2);
  const modeWrite = args.includes('--write');
  const modeCheck = args.includes('--check');
  const metrics = collectMetrics();
  const readmeText = fs.readFileSync(README_PATH, 'utf8');

  if (modeWrite) {
    const nextText = updateReadmeContent(readmeText, metrics);
    if (nextText !== readmeText) {
      fs.writeFileSync(README_PATH, nextText, 'utf8');
      console.log(`Updated README.md metrics: ${metrics.jsCount} JS, ${metrics.jsonCount} JSON, ${metrics.unitTestCases} unit specs, ${metrics.aggressiveChecks} aggressive checks.`);
    } else {
      console.log('README.md metrics already up to date.');
    }
    return;
  }

  if (modeCheck) {
    const errors = verifyReadmeMetrics(readmeText, metrics);
    if (errors.length > 0) {
      console.error('Docs metrics check failed:\n' + errors.map(e => `  - ${e}`).join('\n'));
      console.error('Run `npm run docs:sync` to refresh README.md metrics.');
      process.exit(1);
    }
    console.log(`Docs metrics OK (${metrics.jsCount} JS, ${metrics.jsonCount} JSON, ${metrics.aggressiveChecks} aggressive checks).`);
    return;
  }

  console.log(JSON.stringify(metrics, null, 2));
}

if (require.main === module) {
  main();
}

module.exports = { collectMetrics, updateReadmeContent, verifyReadmeMetrics };
