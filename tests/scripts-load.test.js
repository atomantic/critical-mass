const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);

// Every scripts/*.js guarded by `require.main === module` must load without
// throwing (catches stale imports of removed exports). Loading happens in a
// child process so any import-time side effect cannot touch this process.
// Scripts that run on import (no guard) are listed here with the reason.
const EXECUTES_ON_IMPORT = {};
// Matches a real top-level guard statement, not a comment or string mentioning it.
const MAIN_GUARD = /^\s*if\s*\(\s*require\.main\s*===\s*module\s*\)/m;

const scriptsDir = path.join(__dirname, '..', 'scripts');
const guarded = fs.readdirSync(scriptsDir)
  .filter((name) => name.endsWith('.js'))
  .filter((name) => MAIN_GUARD.test(fs.readFileSync(path.join(scriptsDir, name), 'utf8')))
  .filter((name) => !(name in EXECUTES_ON_IMPORT))
  .sort();

// Each load waits on its own child process, so they run side by side.
describe('scripts load', { concurrency: os.availableParallelism() }, () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scripts-load-'));
  after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  it('finds guarded scripts to check', () => {
    assert.ok(guarded.length > 0);
  });

  it('every top-level script is guarded or listed in EXECUTES_ON_IMPORT', () => {
    const unguarded = fs.readdirSync(scriptsDir)
      .filter((name) => name.endsWith('.js'))
      .filter((name) => !MAIN_GUARD.test(fs.readFileSync(path.join(scriptsDir, name), 'utf8')))
      .filter((name) => !(name in EXECUTES_ON_IMPORT));
    assert.deepEqual(unguarded, [], 'scripts run on import; add a require.main === module guard or list them in EXECUTES_ON_IMPORT');
  });

  for (const name of guarded) {
    it(`${name} loads without throwing`, async () => {
      const file = path.join(scriptsDir, name);
      await execFileAsync(process.execPath, ['-e', `require(${JSON.stringify(file)})`], {
        timeout: 30000,
        cwd: path.join(__dirname, '..'),
        env: { ...process.env, CRITICAL_MASS_DATA_DIR: dataDir },
      }).catch((error) => assert.fail(`${name} failed to load:\n${error.stderr || error.message}`));
    });
  }
});
