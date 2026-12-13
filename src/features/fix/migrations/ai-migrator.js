// src/features/fix/migrations/ai-migrator.js

const path = require('path');
const { spawnSync } = require('child_process');

const MAX_AI_FILE_SIZE_BYTES = 20 * 1024;

const SENSITIVE_PATTERNS = [
  /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bnpm_[A-Za-z0-9]{20,}\b/,
  /\bsk-(?:ant-)?[A-Za-z0-9_-]{20,}\b/,
  /\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}\b/,
  /\b(?:postgres|postgresql|mysql|mongodb(?:\+srv)?|redis):\/\/[^:\s/]+:[^@\s/]+@/i
];

function stripCodeFence(text) {
  const trimmed = text.trim();
  const fenced = trimmed.match(/^```[\w-]*\n([\s\S]*?)\n?```$/);
  return fenced ? fenced[1] : trimmed;
}

function detectSensitiveContent(content) {
  if (typeof content !== 'string' || !content) return false;
  return SENSITIVE_PATTERNS.some(pattern => pattern.test(content));
}

function isLocalAIProvider(provider) {
  if (!provider) return false;
  if (provider.requiresApiKey === false) return true;
  if (typeof provider.name === 'string' && provider.name.toLowerCase() === 'local') return true;
  return provider.constructor?.name === 'LocalProvider';
}

function hasBalancedDelimiters(source) {
  const pairs = { '(': ')', '[': ']', '{': '}' };
  const closeToOpen = { ')': '(', ']': '[', '}': '{' };
  const stack = [];
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let inLineComment = false;
  let inBlockComment = false;
  let escaped = false;

  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    const next = source[i + 1];

    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (inSingle || inDouble || inTemplate) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (inSingle && ch === "'") inSingle = false;
      else if (inDouble && ch === '"') inDouble = false;
      else if (inTemplate && ch === '`') inTemplate = false;
      continue;
    }

    if (ch === '/' && next === '/') {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i++;
      continue;
    }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === '"') { inDouble = true; continue; }
    if (ch === '`') { inTemplate = true; continue; }

    if (pairs[ch]) {
      stack.push(ch);
    } else if (closeToOpen[ch]) {
      if (stack.pop() !== closeToOpen[ch]) return false;
    }
  }

  return !inSingle && !inDouble && !inTemplate && !inBlockComment && stack.length === 0;
}

function runNodeSyntaxCheck(source, inputType) {
  const res = spawnSync(process.execPath, [`--input-type=${inputType}`, '--check'], {
    input: source,
    encoding: 'utf8',
    timeout: 5000
  });
  return res.status === 0;
}

let cachedOxcParser;
function getOxcParser() {
  if (cachedOxcParser !== undefined) return cachedOxcParser;
  try {
    cachedOxcParser = require('oxc-parser');
  } catch {
    try {
      const knipDir = path.dirname(require.resolve('knip'));
      const oxcPath = require.resolve('oxc-parser', { paths: [path.resolve(__dirname, '../../../..'), knipDir] });
      cachedOxcParser = require(oxcPath);
    } catch {
      cachedOxcParser = null;
    }
  }
  return cachedOxcParser;
}

function validateRewriteSyntax(filePath, candidate, { isEsmPackage = null } = {}) {
  if (/^(Here is|Sure[,!]|Certainly[,!]|Below is|I've updated|Updated file)/i.test(candidate.trim())) {
    return false;
  }
  if (/```/.test(candidate)) return false;

  const ext = path.extname(filePath || '').toLowerCase();
  const oxc = getOxcParser();
  if (oxc && typeof oxc.parseSync === 'function') {
    const parserExt = ['.js', '.mjs', '.cjs', '.jsx', '.ts', '.mts', '.cts', '.tsx'].includes(ext) ? ext : '.js';
    const sourceType = (ext === '.mjs' || ext === '.mts' || isEsmPackage === true)
      ? 'module'
      : ((ext === '.cjs' || ext === '.cts') ? 'script' : 'unambiguous');
    try {
      const parsed = oxc.parseSync(`candidate${parserExt}`, candidate, { sourceType });
      return Array.isArray(parsed.errors) && parsed.errors.length === 0;
    } catch {
      return false;
    }
  }

  if (ext === '.mjs') return runNodeSyntaxCheck(candidate, 'module');
  if (ext === '.cjs') return runNodeSyntaxCheck(candidate, 'commonjs');
  if (ext === '.js' || ext === '') {
    if (isEsmPackage === true) return runNodeSyntaxCheck(candidate, 'module');
    if (isEsmPackage === false) {
      if (runNodeSyntaxCheck(candidate, 'commonjs')) return true;
      if (/^\s*(?:import|export)\b/m.test(candidate)) return runNodeSyntaxCheck(candidate, 'module');
      return false;
    }
    return runNodeSyntaxCheck(candidate, 'commonjs') || runNodeSyntaxCheck(candidate, 'module');
  }

  if (['.ts', '.mts', '.cts'].includes(ext)) {
    try {
      const mod = require('module');
      if (typeof mod.stripTypeScriptTypes === 'function') {
        const stripped = mod.stripTypeScriptTypes(candidate);
        return runNodeSyntaxCheck(stripped, ext === '.cts' ? 'commonjs' : 'module');
      }
    } catch {
      return false;
    }
  }

  return hasBalancedDelimiters(candidate);
}

function extractImportedSpecifiers(source) {
  const specs = new Set();
  const re = /(?:require\(\s*['"]([^'"]+)['"]\s*\)|from\s+['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\))/g;
  for (const m of source.matchAll(re)) {
    specs.add(m[1] || m[2] || m[3]);
  }
  return specs;
}

function hasPreservedScope(original, candidate, packageName) {
  const isTargetImport = spec => spec === packageName || spec.startsWith(`${packageName}/`);
  const origSpecs = Array.from(extractImportedSpecifiers(original)).filter(s => !isTargetImport(s));
  if (origSpecs.length > 0) {
    const nextSpecs = extractImportedSpecifiers(candidate);
    const droppedAllUnrelated = origSpecs.every(s => !nextSpecs.has(s));
    if (droppedAllUnrelated) return false;
  }

  const origLines = original.split('\n').map(l => l.trim()).filter(l => l && !l.includes(packageName));
  if (origLines.length >= 6) {
    const nextSet = new Set(candidate.split('\n').map(l => l.trim()).filter(Boolean));
    const preserved = origLines.filter(l => nextSet.has(l)).length;
    if (preserved / origLines.length < 0.3) return false;
  }

  return true;
}

function buildPrompt({ packageName, fromVersion, toVersion, filePath, content }) {
  return [
    `The npm package "${packageName}" is being upgraded from version ${fromVersion} to ${toVersion} in this project, which crosses a major version boundary and may include breaking API changes.`,
    `Update ONLY the call-sites in the file below that use "${packageName}" so they are compatible with ${toVersion}. Leave everything else in the file byte-for-byte unchanged — same formatting, same unrelated code, same imports for other packages.`,
    `If nothing in this file actually needs to change for the new version, return the file completely unchanged.`,
    `Respond with ONLY the complete, updated file content. No explanations, no markdown code fences, no commentary.`,
    ``,
    `File: ${filePath}`,
    `--- BEGIN FILE ---`,
    content,
    `--- END FILE ---`
  ].join('\n');
}

// Sanity-checks the model's rewrite before it's trusted to overwrite a real
// file: reject empty output and output that's wildly shorter/longer than the
// original, since that's a strong signal of truncation or a hallucinated
// rewrite rather than a targeted edit.
function isPlausibleRewrite(original, candidate) {
  if (!candidate || typeof candidate !== 'string' || candidate.trim().length === 0) return false;
  const ratio = candidate.length / Math.max(original.length, 1);
  return ratio >= 0.5 && ratio <= 2;
}

async function migrateWithAI({ provider, packageName, fromVersion, toVersion, filePath, content, isEsmPackage = null, allowSensitive = false }) {
  if (Buffer.byteLength(content, 'utf8') > MAX_AI_FILE_SIZE_BYTES) {
    return { success: false, reason: `File too large for automatic AI migration (>${MAX_AI_FILE_SIZE_BYTES / 1024}KB) — manual review needed` };
  }

  if (!allowSensitive && !isLocalAIProvider(provider) && detectSensitiveContent(content)) {
    return { success: false, reason: 'Skipped external AI migration: sensitive credential/secret pattern detected in file' };
  }

  const prompt = buildPrompt({ packageName, fromVersion, toVersion, filePath, content });

  let result;
  try {
    result = await provider.sendPrompt([{ role: 'user', content: prompt }], { maxTokens: 4000, temperature: 0 });
  } catch (error) {
    return { success: false, reason: `AI request failed: ${error.message}` };
  }

  const candidate = stripCodeFence(result?.content || '');
  if (candidate === content || candidate.trim() === content.trim()) {
    return { success: false, reason: 'No syntax change needed' };
  }
  if (!isPlausibleRewrite(content, candidate)) {
    return { success: false, reason: 'AI response looked unreliable (empty or drastically different size) — manual review needed' };
  }
  if (!detectSensitiveContent(content) && detectSensitiveContent(candidate)) {
    return { success: false, reason: 'AI response rejected: introduced sensitive secret pattern' };
  }
  if (!validateRewriteSyntax(filePath, candidate, { isEsmPackage })) {
    return { success: false, reason: 'AI response failed syntax validation — manual review needed' };
  }
  if (!hasPreservedScope(content, candidate, packageName)) {
    return { success: false, reason: 'AI response changed unrelated code scope excessively — manual review needed' };
  }

  return { success: true, content: candidate };
}

module.exports = {
  migrateWithAI,
  MAX_AI_FILE_SIZE_BYTES,
  isPlausibleRewrite,
  detectSensitiveContent,
  isLocalAIProvider,
  validateRewriteSyntax,
  hasPreservedScope
};
