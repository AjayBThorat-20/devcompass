// src/core/utils/spdx.js
//
// Recursive-descent parser and evaluator for SPDX 2.x license expressions
// (parentheses, `AND`, `OR`, `WITH`, and `+` suffixes). Keeps policy-gate
// license blocking and dynamic-license risk scoring consistent on nested
// expressions such as `MIT AND (Apache-2.0 OR GPL-3.0-only)`.

const VALID_SPDX_ID_RE = /^(?:LicenseRef-[A-Za-z0-9.-]+|DocumentRef-[A-Za-z0-9.-]+:LicenseRef-[A-Za-z0-9.-]+|[A-Za-z0-9][A-Za-z0-9.-]*\+?)$/;
const VALID_EXCEPTION_RE = /^[A-Za-z0-9][A-Za-z0-9.-]*$/;
const MAX_SPDX_CACHE = 2000;
const spdxAstCache = new Map();

function isValidSpdxId(id) {
  return typeof id === 'string' && VALID_SPDX_ID_RE.test(id);
}

function tokenizeSpdx(expression) {
  const tokens = [];
  let i = 0;
  while (i < expression.length) {
    const ch = expression[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '(' || ch === ')') {
      tokens.push({ type: 'paren', value: ch });
      i++;
      continue;
    }
    let start = i;
    while (i < expression.length && !/[\s()]/.test(expression[i])) {
      i++;
    }
    const word = expression.slice(start, i);
    const upper = word.toUpperCase();
    if (upper === 'AND' || upper === 'OR' || upper === 'WITH') {
      tokens.push({ type: upper, value: word });
    } else {
      tokens.push({ type: 'id', value: word });
    }
  }
  return tokens;
}

function parseSpdxExpression(expression) {
  if (typeof expression !== 'string') return null;
  const trimmed = expression.trim();
  if (!trimmed) return null;

  if (spdxAstCache.has(trimmed)) {
    return spdxAstCache.get(trimmed);
  }

  const tokens = tokenizeSpdx(trimmed);
  if (tokens.length === 0) return null;

  let pos = 0;
  const peek = () => tokens[pos] || null;
  const consume = () => tokens[pos++];

  function parseOr() {
    let left = parseAnd();
    while (peek()?.type === 'OR') {
      consume();
      const right = parseAnd();
      left = { type: 'or', left, right };
    }
    return left;
  }

  function parseAnd() {
    let left = parsePrimary();
    while (peek()?.type === 'AND') {
      consume();
      const right = parsePrimary();
      left = { type: 'and', left, right };
    }
    return left;
  }

  function parsePrimary() {
    const tok = peek();
    if (!tok) throw new Error('Unexpected end of SPDX expression');

    if (tok.type === 'paren' && tok.value === '(') {
      consume();
      const inner = parseOr();
      const close = peek();
      if (!close || close.type !== 'paren' || close.value !== ')') {
        throw new Error('Unmatched opening parenthesis in SPDX expression');
      }
      consume();
      return inner;
    }

    if (tok.type !== 'id' || !isValidSpdxId(tok.value)) {
      throw new Error(`Unexpected token "${tok.value}" in SPDX expression`);
    }
    consume();

    let exception = null;
    if (peek()?.type === 'WITH') {
      consume();
      const exc = peek();
      if (!exc || exc.type !== 'id' || !VALID_EXCEPTION_RE.test(exc.value)) {
        throw new Error('Expected exception identifier after WITH');
      }
      consume();
      exception = exc.value;
    }

    return { type: 'license', id: tok.value, exception };
  }

  let resultAst;
  try {
    const ast = parseOr();
    if (pos !== tokens.length) {
      throw new Error(`Unexpected trailing token "${tokens[pos].value}"`);
    }
    resultAst = ast;
  } catch {
    // Graceful fallback for malformed/non-SPDX strings like "SEE LICENSE IN LICENSE"
    resultAst = { type: 'license', id: trimmed, exception: null, malformed: true };
  }

  if (spdxAstCache.size >= MAX_SPDX_CACHE) {
    spdxAstCache.delete(spdxAstCache.keys().next().value);
  }
  spdxAstCache.set(trimmed, resultAst);
  return resultAst;
}

function evaluateSpdxAst(ast, { onLicense, onAnd, onOr }) {
  if (!ast) return null;
  if (ast.type === 'license') return onLicense(ast);
  if (ast.type === 'and') return onAnd(evaluateSpdxAst(ast.left, { onLicense, onAnd, onOr }), evaluateSpdxAst(ast.right, { onLicense, onAnd, onOr }));
  if (ast.type === 'or') return onOr(evaluateSpdxAst(ast.left, { onLicense, onAnd, onOr }), evaluateSpdxAst(ast.right, { onLicense, onAnd, onOr }));
  return null;
}

module.exports = { parseSpdxExpression, evaluateSpdxAst, isValidSpdxId };
