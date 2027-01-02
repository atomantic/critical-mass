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
  'delete', 'new', 'do', 'else', 'yield', 'await', 'of',
]);
const REGEX_PREV_PUNCTS = new Set([
  '(', '[', '{', ',', ';', ':', '=', '!', '?', '&', '|', '^', '~', '+', '-', '*', '%', '<', '>', '=>',
]);

/** @param {string} ch */
const isIdentStart = (ch) =>
  (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_' || ch === '$';

/** @param {string} ch */
const isIdentPart = (ch) => isIdentStart(ch) || (ch >= '0' && ch <= '9');

/** @param {{ type: string, value: string } | undefined} prevToken */
const canStartRegex = (prevToken) => {
  if (!prevToken) return true;
  if (prevToken.type === 'ident') return REGEX_PREV_KEYWORDS.has(prevToken.value);
  if (prevToken.type === 'punct') return REGEX_PREV_PUNCTS.has(prevToken.value);
  return false;
};

/**
 * Scan JS source code for bare Node.js built-in specifiers in `require(...)`,
 * dynamic `import(...)`, static `import`/`export ... from`, and side-effect `import`.
 * Comments and non-specifier string/template contents are ignored, while `${...}`
 * expressions inside template literals are still scanned.
 *
 * @param {string} source
 * @returns {{ specifier: string, line: number }[]}
 */
function findBareBuiltinSpecifiers(source) {
  /** @type {{ type: string, value: string, line: number }[]} */
  const tokens = [];
  const len = source.length;
  let i = 0;
  let line = 1;
  /** @type {number[]} */
  const templateBraceDepths = [];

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
        return;
      }
      if (ch === '$' && source[i + 1] === '{') {
        i += 2;
        templateBraceDepths.push(0);
        return;
      }
      if (ch === '\n') line += 1;
      i += 1;
    }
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
      const value = source.slice(contentStart, i);
      if (i < len) i += 1;
      tokens.push({ type: 'string', value, line: startLine });
      continue;
    }

    // Template literal
    if (ch === '`') {
      tokens.push({ type: 'template', value: '', line });
      i += 1;
      scanTemplateChunk();
      continue;
    }

    // Brace tracking inside template literal expressions
    if (ch === '{' && templateBraceDepths.length > 0) {
      templateBraceDepths[templateBraceDepths.length - 1] += 1;
      tokens.push({ type: 'punct', value: '{', line });
      i += 1;
      continue;
    }
    if (ch === '}' && templateBraceDepths.length > 0) {
      if (templateBraceDepths[templateBraceDepths.length - 1] === 0) {
        templateBraceDepths.pop();
        i += 1;
        scanTemplateChunk();
        continue;
      }
      templateBraceDepths[templateBraceDepths.length - 1] -= 1;
      tokens.push({ type: 'punct', value: '}', line });
      i += 1;
      continue;
    }

    // Identifier
    if (isIdentStart(ch)) {
      const start = i;
      i += 1;
      while (i < len && isIdentPart(source[i])) i += 1;
      tokens.push({ type: 'ident', value: source.slice(start, i), line });
      continue;
    }

    // Number
    if (ch >= '0' && ch <= '9') {
      i += 1;
      while (i < len && (isIdentPart(source[i]) || source[i] === '.')) i += 1;
      tokens.push({ type: 'number', value: '', line });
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

    // require('builtin') or dynamic import('builtin')
    if (
      tok.type === 'ident' &&
      (tok.value === 'require' || tok.value === 'import') &&
      !(prev && prev.type === 'punct' && (prev.value === '.' || prev.value === '?.')) &&
      t1 && t1.type === 'punct' && t1.value === '(' &&
      t2 && t2.type === 'string' &&
      t3 && t3.type === 'punct' && t3.value === ')'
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
      !(prev && prev.type === 'punct' && (prev.value === '.' || prev.value === '?.')) &&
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
});
