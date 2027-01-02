// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { builtinModules } = require('node:module');
const path = require('node:path');

// One guard for every active backend source, script, and test file: all Node.js
// built-in module imports must use the explicit `node:` protocol specifier so
// imports stay uniform and cannot be shadowed by userland packages.
const REPO_ROOT = path.join(__dirname, '..');
const SCANNED_DIRS = ['src', 'scripts', 'tests'];
const EXCLUDED_PREFIXES = ['src/dca-legacy/'];
const FILE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs']);

/** Canonical set of bare Node.js built-in module names (excluding internal `_` and `node:`-only names). */
const BARE_BUILTINS = new Set(
  builtinModules.filter((name) => !name.startsWith('node:') && !name.startsWith('_')),
);

const REGEX_PREV_KEYWORDS = new Set([
  'return', 'throw', 'case', 'in', 'instanceof', 'typeof', 'void',
  'delete', 'new', 'do', 'else', 'yield', 'await', 'of', 'default',
]);
const REGEX_PREV_PUNCTS = new Set([
  '(', '[', '{', '${', ',', ';', ':', '=', '!', '?', '&', '|', '^', '~', '+', '-', '*', '/', '%', '<', '>', '=>', '...',
]);
const CONTROL_HEADER_KEYWORDS = new Set(['if', 'while', 'for', 'with']);
const EXPR_BRACE_PREV_KEYWORDS = new Set([
  'return', 'throw', 'case', 'in', 'instanceof', 'typeof', 'void',
  'delete', 'new', 'yield', 'await', 'of', 'default',
]);
const EXPR_BRACE_PREV_PUNCTS = new Set([
  '(', '[', '${', ',', '=', '!', '?', '&', '|', '^', '~', '+', '-', '*', '/', '%', '<', '>', '...',
]);

/**
 * @typedef {{
 *   type: 'ident' | 'string' | 'static-template' | 'template' | 'regex' | 'number' | 'punct',
 *   value: string,
 *   line: number,
 *   isProperty?: boolean,
 *   closesControlHeader?: boolean,
 *   closesBlock?: boolean,
 * }} Token
 */

/** @param {string} ch */
const isIdentStart = (ch) =>
  (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_' || ch === '$';

/** @param {string} ch */
const isIdentPart = (ch) => isIdentStart(ch) || (ch >= '0' && ch <= '9');

/** @param {Token | undefined} prevToken */
const canStartRegex = (prevToken) => {
  if (!prevToken) return true;
  if (prevToken.type === 'ident') {
    return !prevToken.isProperty && REGEX_PREV_KEYWORDS.has(prevToken.value);
  }
  if (prevToken.type === 'punct') {
    if (prevToken.value === ')') return Boolean(prevToken.closesControlHeader);
    if (prevToken.value === '}') return Boolean(prevToken.closesBlock);
    return REGEX_PREV_PUNCTS.has(prevToken.value);
  }
  return false;
};

/** @param {Token[]} tokens */
const opensControlHeader = (tokens) => {
  const prev = tokens[tokens.length - 1];
  if (!prev || prev.type !== 'ident' || prev.isProperty) return false;
  if (CONTROL_HEADER_KEYWORDS.has(prev.value)) return true;
  if (prev.value === 'await') {
    const prev2 = tokens[tokens.length - 2];
    return Boolean(prev2 && prev2.type === 'ident' && !prev2.isProperty && prev2.value === 'for');
  }
  return false;
};

/**
 * @param {Token | undefined} prevToken
 * @param {('expr' | 'block' | 'template')[]} braceStack
 */
const opensExprBrace = (prevToken, braceStack) => {
  if (!prevToken) return false;
  if (prevToken.type === 'ident') {
    return !prevToken.isProperty && EXPR_BRACE_PREV_KEYWORDS.has(prevToken.value);
  }
  if (prevToken.type === 'punct') {
    if (prevToken.value === ':') {
      return braceStack[braceStack.length - 1] === 'expr';
    }
    return EXPR_BRACE_PREV_PUNCTS.has(prevToken.value);
  }
  return false;
};

/**
 * Decodes standard JavaScript string/template literal escape sequences so
 * escaped built-in specifiers (e.g. `require('\x66s')`, `require('\u0066s')`,
 * `require('\u{66}s')`, or line continuations) resolve to their runtime values.
 * @param {string} raw
 * @param {boolean} allowOctal
 * @returns {string}
 */
function decodeStringEscapes(raw, allowOctal) {
  if (!raw.includes('\\')) return raw;
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch !== '\\' || i + 1 >= raw.length) {
      out += ch;
      continue;
    }
    const next = raw[i + 1];
    // Line continuations
    if (next === '\r' && raw[i + 2] === '\n') {
      i += 2;
      continue;
    }
    if (next === '\n' || next === '\r' || next === '\u2028' || next === '\u2029') {
      i += 1;
      continue;
    }
    // Hex escape \xHH
    if (next === 'x' && i + 3 < raw.length) {
      const hex = raw.slice(i + 2, i + 4);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        out += String.fromCharCode(parseInt(hex, 16));
        i += 3;
        continue;
      }
    }
    // Unicode escape \u{H...} or \uHHHH
    if (next === 'u') {
      if (raw[i + 2] === '{') {
        const close = raw.indexOf('}', i + 3);
        if (close !== -1) {
          const hex = raw.slice(i + 3, close);
          if (/^[0-9a-fA-F]+$/.test(hex)) {
            const cp = parseInt(hex, 16);
            if (cp <= 0x10ffff) {
              out += String.fromCodePoint(cp);
              i = close;
              continue;
            }
          }
        }
      } else if (i + 5 < raw.length) {
        const hex = raw.slice(i + 2, i + 6);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          out += String.fromCharCode(parseInt(hex, 16));
          i += 5;
          continue;
        }
      }
    }
    // Legacy octal escapes in string literals (\0..\377)
    if (allowOctal && next >= '0' && next <= '7') {
      let end = i + 2;
      const maxEnd = next <= '3' ? Math.min(raw.length, i + 4) : Math.min(raw.length, i + 3);
      while (end < maxEnd && raw[end] >= '0' && raw[end] <= '7') end += 1;
      out += String.fromCharCode(parseInt(raw.slice(i + 1, end), 8));
      i = end - 1;
      continue;
    }
    switch (next) {
      case 'n': out += '\n'; break;
      case 'r': out += '\r'; break;
      case 't': out += '\t'; break;
      case 'b': out += '\b'; break;
      case 'f': out += '\f'; break;
      case 'v': out += '\v'; break;
      case '0': out += '\0'; break;
      default: out += next; break;
    }
    i += 1;
  }
  return out;
}

/**
 * Lightweight, zero-dependency static guard that scans JS source code for bare
 * Node.js built-in module specifiers in literal import/require forms:
 * - `require('fs')`, `require('fs',)`, `require(\`fs\`)`
 * - dynamic `import('fs')`, `import('fs', options)`, `import(\`fs\`)`
 * - static `import ... from 'fs'`, `export ... from 'fs'`, and side-effect `import 'fs'`
 *
 * Guard contract:
 * - The root backend workspace intentionally has no JS AST parser dependency
 *   (`backend-tests` runs `npm ci` without `admin/`), so this scanner uses a
 *   context-aware tokenizer rather than a full ECMAScript parser.
 * - It skips comments, string/template text, and regex literals (including
 *   regex statements following control-flow headers like `if (ok) /.../`,
 *   statement blocks, and `${...}` template interpolations), while still
 *   scanning `${...}` template expressions and decoding standard JS escape
 *   sequences in literal specifiers (e.g. `require('\x66s')`).
 * - Computed/dynamic specifiers (e.g. `require('f' + 's')`), aliased `require`
 *   bindings, and exotic ASI/grammar edge cases are intentionally out of scope.
 *
 * @param {string} source
 * @returns {{ specifier: string, line: number }[]}
 */
function findBareBuiltinSpecifiers(source) {
  /** @type {Token[]} */
  const tokens = [];
  const len = source.length;
  let i = 0;
  let line = 1;
  /** @type {('control' | 'expr')[]} */
  const parenStack = [];
  /** @type {('expr' | 'block' | 'template')[]} */
  const braceStack = [];

  /** @returns {boolean} true if the chunk ended at `${`, false if it ended at closing backtick or EOF */
  const scanTemplateChunk = () => {
    while (i < len) {
      const ch = source[i];
      if (ch === '\\') {
        if (source[i + 1] === '\n') line += 1;
        i += 2;
        continue;
      }
      if (ch === '`') {
        i += 1;
        return false;
      }
      if (ch === '$' && source[i + 1] === '{') {
        i += 2;
        braceStack.push('template');
        return true;
      }
      if (ch === '\n') line += 1;
      i += 1;
    }
    return false;
  };

  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];

    if (ch === '\n') {
      line += 1;
      i += 1;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\f' || ch === '\v') {
      i += 1;
      continue;
    }

    // Line comment
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < len && source[i] !== '\n') i += 1;
      continue;
    }

    // Block comment
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') line += 1;
        i += 1;
      }
      i = i < len ? i + 2 : len;
      continue;
    }

    // Regex literal
    if (ch === '/' && canStartRegex(tokens[tokens.length - 1])) {
      const startLine = line;
      i += 1;
      let inClass = false;
      while (i < len) {
        const c = source[i];
        if (c === '\\') {
          i += 2;
          continue;
        }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) {
          i += 1;
          break;
        } else if (c === '\n') {
          break;
        }
        i += 1;
      }
      while (i < len && isIdentPart(source[i])) i += 1;
      tokens.push({ type: 'regex', value: '', line: startLine });
      continue;
    }

    // String literal
    if (ch === "'" || ch === '"') {
      const quote = ch;
      const startLine = line;
      const contentStart = i + 1;
      i += 1;
      while (i < len && source[i] !== quote) {
        if (source[i] === '\\') {
          if (source[i + 1] === '\n') line += 1;
          i += 2;
        } else {
          if (source[i] === '\n') line += 1;
          i += 1;
        }
      }
      const value = decodeStringEscapes(source.slice(contentStart, i), true);
      if (i < len) i += 1;
      tokens.push({ type: 'string', value, line: startLine });
      continue;
    }

    // Template literal
    if (ch === '`') {
      const startLine = line;
      const contentStart = i + 1;
      i += 1;
      const endedWithInterpolation = scanTemplateChunk();
      if (endedWithInterpolation) {
        tokens.push({ type: 'punct', value: '${', line });
      } else {
        const contentEnd = source[i - 1] === '`' ? i - 1 : i;
        tokens.push({
          type: 'static-template',
          value: decodeStringEscapes(source.slice(contentStart, contentEnd), false),
          line: startLine,
        });
      }
      continue;
    }

    // Parenthesis tracking for control-flow headers (if/while/for/for await/with)
    if (ch === '(') {
      parenStack.push(opensControlHeader(tokens) ? 'control' : 'expr');
      tokens.push({ type: 'punct', value: '(', line });
      i += 1;
      continue;
    }
    if (ch === ')') {
      const kind = parenStack.pop();
      tokens.push({ type: 'punct', value: ')', line, closesControlHeader: kind === 'control' });
      i += 1;
      continue;
    }

    // Brace tracking for blocks, object literals, and template `${...}` interpolations
    if (ch === '{') {
      braceStack.push(opensExprBrace(tokens[tokens.length - 1], braceStack) ? 'expr' : 'block');
      tokens.push({ type: 'punct', value: '{', line });
      i += 1;
      continue;
    }
    if (ch === '}') {
      const kind = braceStack.pop();
      if (kind === 'template') {
        i += 1;
        const endedWithInterpolation = scanTemplateChunk();
        if (endedWithInterpolation) {
          tokens.push({ type: 'punct', value: '${', line });
        } else {
          tokens.push({ type: 'template', value: '', line });
        }
        continue;
      }
      tokens.push({ type: 'punct', value: '}', line, closesBlock: kind === 'block' });
      i += 1;
      continue;
    }

    // Identifier
    if (isIdentStart(ch)) {
      const start = i;
      const prev = tokens[tokens.length - 1];
      const isProperty = Boolean(prev && prev.type === 'punct' && (prev.value === '.' || prev.value === '?.'));
      i += 1;
      while (i < len && isIdentPart(source[i])) i += 1;
      tokens.push({ type: 'ident', value: source.slice(start, i), line, isProperty });
      continue;
    }

    // Number
    if (ch >= '0' && ch <= '9') {
      i += 1;
      while (i < len && (isIdentPart(source[i]) || source[i] === '.')) i += 1;
      tokens.push({ type: 'number', value: '', line });
      continue;
    }

    // Multi-character punctuation relevant to regex/property disambiguation
    if (ch === '.' && next === '.' && source[i + 2] === '.') {
      tokens.push({ type: 'punct', value: '...', line });
      i += 3;
      continue;
    }
    if (ch === '?' && next === '.') {
      tokens.push({ type: 'punct', value: '?.', line });
      i += 2;
      continue;
    }
    if (ch === '=' && next === '>') {
      tokens.push({ type: 'punct', value: '=>', line });
      i += 2;
      continue;
    }
    if ((ch === '+' && next === '+') || (ch === '-' && next === '-')) {
      tokens.push({ type: 'punct', value: ch + next, line });
      i += 2;
      continue;
    }

    tokens.push({ type: 'punct', value: ch, line });
    i += 1;
  }

  /** @type {{ specifier: string, line: number }[]} */
  const violations = [];
  for (let t = 0; t < tokens.length; t += 1) {
    const tok = tokens[t];
    const prev = tokens[t - 1];
    const t1 = tokens[t + 1];
    const t2 = tokens[t + 2];
    const t3 = tokens[t + 3];

    // require('builtin'[, ...]) or dynamic import('builtin'[, ...])
    if (
      tok.type === 'ident' &&
      (tok.value === 'require' || tok.value === 'import') &&
      !tok.isProperty &&
      t1 && t1.type === 'punct' && t1.value === '(' &&
      t2 && (t2.type === 'string' || t2.type === 'static-template') &&
      t3 && t3.type === 'punct' && (t3.value === ')' || t3.value === ',')
    ) {
      if (BARE_BUILTINS.has(t2.value)) {
        violations.push({ specifier: t2.value, line: t2.line });
      }
      continue;
    }

    // Side-effect import 'builtin'
    if (
      tok.type === 'ident' &&
      tok.value === 'import' &&
      !tok.isProperty &&
      t1 && t1.type === 'string'
    ) {
      if (BARE_BUILTINS.has(t1.value)) {
        violations.push({ specifier: t1.value, line: t1.line });
      }
      continue;
    }

    // Static import/export ... from 'builtin'
    if (
      tok.type === 'ident' &&
      tok.value === 'from' &&
      !tok.isProperty &&
      prev && ((prev.type === 'punct' && (prev.value === '}' || prev.value === '*')) || prev.type === 'ident') &&
      t1 && t1.type === 'string'
    ) {
      if (BARE_BUILTINS.has(t1.value)) {
        violations.push({ specifier: t1.value, line: t1.line });
      }
    }
  }

  return violations;
}

/**
 * Recursively collect all `.js`, `.mjs`, and `.cjs` files under `SCANNED_DIRS`,
 * excluding `EXCLUDED_PREFIXES` and `node_modules`.
 * @returns {string[]} repo-relative POSIX paths
 */
function collectTargetFiles() {
  /** @type {string[]} */
  const files = [];
  /** @param {string} absDir */
  const walk = (absDir) => {
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue;
      const full = path.join(absDir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (FILE_EXTENSIONS.has(path.extname(entry.name))) {
        const rel = path.relative(REPO_ROOT, full).split(path.sep).join('/');
        if (!EXCLUDED_PREFIXES.some((prefix) => rel.startsWith(prefix))) {
          files.push(rel);
        }
      }
    }
  };
  for (const dir of SCANNED_DIRS) {
    walk(path.join(REPO_ROOT, dir));
  }
  return files.sort();
}

const targetFiles = collectTargetFiles();

describe('node: built-in specifier guard', () => {
  it('scans active src/, scripts/, and tests/ trees while excluding src/dca-legacy/', () => {
    assert.ok(targetFiles.some((f) => f.startsWith('src/')), 'expected src/ files to be scanned');
    assert.ok(targetFiles.some((f) => f.startsWith('scripts/')), 'expected scripts/ files to be scanned');
    assert.ok(targetFiles.some((f) => f.startsWith('tests/')), 'expected tests/ files to be scanned');
    assert.equal(
      targetFiles.some((f) => f.startsWith('src/dca-legacy/')),
      false,
      'src/dca-legacy/ must be excluded from the guard',
    );
  });

  it('requires explicit node: specifiers for all Node.js built-in imports', () => {
    /** @type {string[]} */
    const offenders = [];
    for (const relativePath of targetFiles) {
      const source = fs.readFileSync(path.join(REPO_ROOT, relativePath), 'utf8');
      for (const { specifier, line } of findBareBuiltinSpecifiers(source)) {
        offenders.push(`${relativePath}:${line} uses bare '${specifier}' (use 'node:${specifier}')`);
      }
    }
    assert.deepEqual(
      offenders,
      [],
      'Use explicit node: specifiers for Node.js built-in modules:\n' + offenders.join('\n'),
    );
  });

  it('detects bare built-in specifiers across require, static import/export, dynamic import, and template expressions', () => {
    const sample = [
      "const fs = require('fs');",
      'const cp = require("child_process");',
      "const fsp = require('fs/promises');",
      "import path from 'path';",
      'import { randomUUID } from "crypto";',
      "import 'events';",
      "export { join } from 'path';",
      "async function load() { return await import('os'); }",
      "const id = `${require('crypto').randomUUID()}`;",
    ].join('\n');

    assert.deepEqual(
      findBareBuiltinSpecifiers(sample),
      [
        { specifier: 'fs', line: 1 },
        { specifier: 'child_process', line: 2 },
        { specifier: 'fs/promises', line: 3 },
        { specifier: 'path', line: 4 },
        { specifier: 'crypto', line: 5 },
        { specifier: 'events', line: 6 },
        { specifier: 'path', line: 7 },
        { specifier: 'os', line: 8 },
        { specifier: 'crypto', line: 9 },
      ],
    );
  });

  it('ignores node:-prefixed built-ins, userland packages, comments, strings, regexes, and method calls', () => {
    const clean = [
      "const fs = require('node:fs');",
      "const fsp = require('node:fs/promises');",
      "import path from 'node:path';",
      "const mod = await import('node:os');",
      "const express = require('express');",
      "const local = require('./fs');",
      "// const bare = require('fs');",
      "/* import path from 'path'; require('crypto'); */",
      "const doc = \"require('fs') and import os from 'os'\";",
      "const fixture = `const fs = require('fs'); import path from 'path';`;",
      "const re = /require\\(['\"]fs['\"]\\)/;",
      "const custom = loader.require('fs');",
      "const optional = loader?.require('path');",
    ].join('\n');

    assert.deepEqual(findBareBuiltinSpecifiers(clean), []);
  });

  it('handles regex literals after control-flow headers and blocks without false positives or missed imports', () => {
    const cleanRegexAfterControl = [
      "if (ok) /require('fs')/.test(text);",
      "if ((a && b)) /require('path')/.test(text);",
      "while (ok) /require('os')/.test(text);",
      "for (let i = 0; i < 1; i++) /require('crypto')/.test(text);",
      "for await (const item of items) /require('events')/.test(text);",
      "if (ok) { doWork(); } /require('fs')/.test(text);",
      "function check() { return true; } /require('path')/.test(text);",
      "export default /require('os')/;",
    ].join('\n');

    assert.deepEqual(findBareBuiltinSpecifiers(cleanRegexAfterControl), []);

    const missedImportAfterControlRegex = [
      "if (ok) /[']}]/.test(text);",
      "const fs = require('fs');",
    ].join('\n');

    assert.deepEqual(findBareBuiltinSpecifiers(missedImportAfterControlRegex), [
      { specifier: 'fs', line: 2 },
    ]);

    const missedImportAfterBlockRegex = [
      "if (ok) { work(); } /[']}]/.test(text);",
      "const path = require('path');",
    ].join('\n');

    assert.deepEqual(findBareBuiltinSpecifiers(missedImportAfterBlockRegex), [
      { specifier: 'path', line: 2 },
    ]);
  });

  it('detects trailing-comma calls, dynamic import options, static template specifiers, spread calls, and division contexts', () => {
    const sample = [
      "const fs = require('fs',);",
      "async function load() { return await import('fs', {}); }",
      "async function loadWith() { return await import('path', { with: { type: 'json' } }); }",
      "const spread = { ...require('os') };",
      "const tpl = require(`crypto`);",
      "const dynTpl = async () => import(`events`, {});",
      "const ratio = i++ / 2; const url = require('url');",
      "const propDiv = obj.in / 2; const net = require('net');",
      "const methodDiv = obj.if(ok) / 2; const dns = require('dns');",
    ].join('\n');

    assert.deepEqual(findBareBuiltinSpecifiers(sample), [
      { specifier: 'fs', line: 1 },
      { specifier: 'fs', line: 2 },
      { specifier: 'path', line: 3 },
      { specifier: 'os', line: 4 },
      { specifier: 'crypto', line: 5 },
      { specifier: 'events', line: 6 },
      { specifier: 'url', line: 7 },
      { specifier: 'net', line: 8 },
      { specifier: 'dns', line: 9 },
    ]);
  });

  it('handles regex literals inside template interpolations without false positives or missed imports', () => {
    const cleanTemplateRegexes = [
      "const text = `${/require('fs')/.test(value)}`;",
      "const second = `${a} ${/require('path')/.test(value)}`;",
      "const nested = `${`inner ${/require('crypto')/.test(value)}`}`;",
      "const obj = `${{ re: /require('events')/ }.re.test(value)}`;",
    ].join('\n');

    assert.deepEqual(findBareBuiltinSpecifiers(cleanTemplateRegexes), []);

    const missedAfterTemplateRegex = [
      "const text = `${/[']}]/.test(value)}`;",
      "const fs=require('fs');",
    ].join('\n');

    assert.deepEqual(findBareBuiltinSpecifiers(missedAfterTemplateRegex), [
      { specifier: 'fs', line: 2 },
    ]);

    const missedAfterSecondTemplateRegex = [
      "const text = `${a} ${/[']}]/.test(value)}`;",
      "const os = require('os');",
    ].join('\n');

    assert.deepEqual(findBareBuiltinSpecifiers(missedAfterSecondTemplateRegex), [
      { specifier: 'os', line: 2 },
    ]);
  });

  it('decodes escape sequences in string and static template literal specifiers', () => {
    const sample = [
      "const a = require('\\x66s');",
      "const b = require('\\u0066s');",
      "const c = require('\\u{66}s');",
      "const d = require('\\146s');",
      "const e = require('f\\\ns');",
      "const f = require(`\\x66s`);",
      "import path from '\\x70ath';",
      "const ok = require('node:\\x66s');",
    ].join('\n');

    assert.deepEqual(findBareBuiltinSpecifiers(sample), [
      { specifier: 'fs', line: 1 },
      { specifier: 'fs', line: 2 },
      { specifier: 'fs', line: 3 },
      { specifier: 'fs', line: 4 },
      { specifier: 'fs', line: 5 },
      { specifier: 'fs', line: 7 },
      { specifier: 'path', line: 8 },
    ]);
  });
});
