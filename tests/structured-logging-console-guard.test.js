// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// One guard for every backend module: all operator-visible output goes through
// the context logger, so centralized sinks see structured fields. Each new
// module is covered automatically; only the files below may call console.*.
const SRC_DIR = path.join(__dirname, '../src');
const CONSOLE_CALL = /\bconsole\.(?:log|warn|error|info|debug)\b/;

/** Modules that must keep direct console calls (the logger itself and two lock-cleanup paths). */
const CONSOLE_ALLOW_LIST = new Set([
  'logger.js',
  'storage/file-lock.js',
  'storage/placement-intent-storage.js',
]);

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
      CONSOLE_CALL.test(fs.readFileSync(path.join(SRC_DIR, relativePath), 'utf8')));
    assert.deepEqual(offenders, [], 'use createContextLogger instead of console.* in these modules');
  });

  it('keeps the allow-list current so a cleaned-up module drops out of it', () => {
    for (const relativePath of CONSOLE_ALLOW_LIST) {
      assert.ok(sourceFiles.includes(relativePath), `allow-listed file is missing: ${relativePath}`);
      const source = fs.readFileSync(path.join(SRC_DIR, relativePath), 'utf8');
      assert.match(source, CONSOLE_CALL, `allow-listed file no longer calls console: ${relativePath}`);
    }
  });
});
