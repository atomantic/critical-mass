// @ts-check
'use strict';
const fs = require('node:fs');
const { setTimeout: delay } = require('node:timers/promises');

/**
 * Wait for a readiness marker another process writes, rather than a fixed sleep.
 * @param {string} file
 * @param {() => string | null} [failure] - Why the marker can no longer arrive
 */
async function waitForFile(file, failure = () => null) {
  const deadline = Date.now() + 30000;
  while (!fs.existsSync(file)) {
    const reason = failure() ?? (Date.now() > deadline ? 'timed out' : null);
    if (reason) throw new Error(`no marker ${file}: ${reason}`);
    await delay(10);
  }
  return fs.readFileSync(file, 'utf8');
}

module.exports = { waitForFile };
