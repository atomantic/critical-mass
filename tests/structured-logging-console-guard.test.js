// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// One guard for every backend module: all operator-visible output goes through
// the context logger, so centralized sinks see structured fields. Each new
// module is covered automatically; only the files below may call console.*.
const SRC_DIR = path.join(__dirname, '../src');
const CONSOLE_METHOD = '(?:log|warn|error|info|debug)';
// Dot notation (console.warn), literal bracket notation (console['warn']) and
// dynamic bracket access (console[channel]), which any module but the logger can't use.
const CONSOLE_CALL = new RegExp(`\\bconsole\\s*(?:\\.\\s*${CONSOLE_METHOD}\\b|\\[)`);

/** Modules that must keep direct console calls (the logger itself and two lock-cleanup paths). */
const CONSOLE_ALLOW_LIST = new Set([
  'logger.js',
  'storage/file-lock.js',
  'storage/placement-intent-storage.js',
]);

/**
 * Blank out comments, keeping string literals intact so bracket-notation method
 * names still match. A `//` or `/*` inside a string is not a comment.
 */
const stripComments = source => {
  let code = '';
  let i = 0;
  while (i < source.length) {
    const char = source[i];
    const next = source[i + 1];
    if (char === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') i += 1;
    } else if (char === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end === -1 ? source.length : end + 2;
      code += ' ';
    } else if (char === '"' || char === "'" || char === '`') {
      let end = i + 1;
      while (end < source.length && source[end] !== char) end += source[end] === '\\' ? 2 : 1;
      code += source.slice(i, end + 1);
      i = end + 1;
    } else {
      code += char;
      i += 1;
    }
  }
  return code;
};

const usesConsole = source => CONSOLE_CALL.test(stripComments(source));

const sourceFiles = fs.readdirSync(SRC_DIR, { recursive: true })
  .map(entry => entry.toString().split(path.sep).join('/'))
  .filter(relativePath => relativePath.endsWith('.js'))
  .sort();

describe('structured logging console guard', () => {
  it('finds the backend source tree', () => {
    assert.ok(sourceFiles.length > 100, `only ${sourceFiles.length} src files found`);
  });

  it('keeps every src module off direct console calls except the allow-listed ones', () => {
    const offenders = sourceFiles.filter(relativePath =>
      !CONSOLE_ALLOW_LIST.has(relativePath) &&
      usesConsole(fs.readFileSync(path.join(SRC_DIR, relativePath), 'utf8')));
    assert.deepEqual(offenders, [], 'use createContextLogger instead of console.* in these modules');
  });

  it('keeps the allow-list current so a cleaned-up module drops out of it', () => {
    for (const relativePath of CONSOLE_ALLOW_LIST) {
      assert.ok(sourceFiles.includes(relativePath), `allow-listed file is missing: ${relativePath}`);
      const source = fs.readFileSync(path.join(SRC_DIR, relativePath), 'utf8');
      assert.ok(usesConsole(source), `allow-listed file no longer calls console: ${relativePath}`);
    }
  });

  it('flags console calls in both notations and ignores ones in comments', () => {
    assert.equal(usesConsole("console.warn('x')"), true);
    assert.equal(usesConsole("console['error'](x)"), true);
    assert.equal(usesConsole('console [ "log" ](x)'), true);
    assert.equal(usesConsole('// console.warn is discussed here'), false);
    assert.equal(usesConsole('/* console.log(x) */ const y = 1'), false);
    assert.equal(usesConsole('console[channel](output)'), true);
  });
});
