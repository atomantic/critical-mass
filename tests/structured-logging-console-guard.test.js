// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// One guard for every backend module: all operator-visible output goes through
// the context logger, so centralized sinks see structured fields. Each new
// module is covered automatically; only the files below may call console.*.
const SRC_DIR = path.join(__dirname, '../src');
// Any member access on `console`: dot, optional-chain and bracket forms, e.g.
// console.warn(...), console?.warn(...), console['warn'](...) and console[channel](...).
const CONSOLE_CALL = /\bconsole\s*(?:\?\.|\.|\[)/;

/** Modules that must keep direct console calls (the logger itself and two lock-cleanup paths). */
const CONSOLE_ALLOW_LIST = new Set([
  'logger.js',
  'storage/file-lock.js',
  'storage/placement-intent-storage.js',
]);

/**
 * Blank out comments and string contents, so only code remains. A `//` or `/*`
 * inside a string is not a comment, and text such as 'console.warn' is not a call.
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
      code += char + char;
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

  it('flags console member access in every notation and ignores comments and string text', () => {
    assert.equal(usesConsole("console.warn('x')"), true);
    assert.equal(usesConsole("console?.warn('x')"), true);
    assert.equal(usesConsole("console['error'](x)"), true);
    assert.equal(usesConsole('console [ "log" ](x)'), true);
    assert.equal(usesConsole('console[channel](output)'), true);
    assert.equal(usesConsole('// console.warn is discussed here'), false);
    assert.equal(usesConsole('/* console.log(x) */ const y = 1'), false);
    assert.equal(usesConsole("const example = 'console.warn'"), false);
    assert.equal(usesConsole('const url = "http://console.example"'), false);
  });
});
