// @ts-check
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/**
 * A temp directory whose removal hook can never throw. A throwing `t.after` hook skips the
 * hooks registered after it (Node 26), and a skipped `scorecard.stop()` leaves its timers
 * running until the test wrapper kills the run. A leftover directory is harmless because the
 * wrapper deletes its whole temp root at the end of every run.
 * @param {import('node:test').TestContext} t
 * @param {string} prefix
 */
const tempDir = (t, prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }); } catch {}
  });
  return dir;
};

/**
 * Stop a started scorecard when the test ends, whether or not an assertion threw first.
 * @param {import('node:test').TestContext} t
 * @param {{ stop: () => void }} scorecard
 */
const stopOnExit = (t, scorecard) => { t.after(() => scorecard.stop()); };

module.exports = { tempDir, stopOnExit };
