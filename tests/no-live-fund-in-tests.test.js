// @ts-check
//
// No test may build a path into the repo's own `data/` directory.
//
// Constructing an executor or engine for a pair creates
// `data/<exchange>/<pair>/`, and these suites clean up with
// `fs.rmSync(JUNK_DIR, { recursive: true, force: true })`. Anchor that path at
// the repo's own `data/` and name a live pair, and every `npm test` recursively
// deletes that fund's real fill-ledger.json, regime-state.json and
// closed-trades.json — silently, with nothing in the app logs, and the engine
// recreates the surviving files on its next write so the directory looks merely
// "empty" rather than looted.
//
// tests/executor-contract.test.js used `BTC-USDC`, the production Coinbase
// fund, and destroyed 26,268 fills and $40,987 of realized P&L repeatedly
// before the cause was found. Recovery needed an APFS snapshot; the app's own
// daily backup was 24 hours stale.
//
// The rule is simple and does not depend on which funds are configured: any
// path rooted at `__dirname, '..', ..., 'data'` is flagged. Use the `DATA_DIR`
// that the test wrapper isolates, or a folder under `os.tmpdir()`.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const TESTS_DIR = __dirname;

/**
 * `__dirname`, then `'..'` segments, then `'data'`, whether the segments are
 * separate arguments, one string, or a mix. Either quote style, any whitespace.
 */
const REPO_DATA_RE = /__dirname\s*,\s*['"](?:\.\.(?:[\\/]|['"]\s*,\s*['"]))+data[\\/'"]/;

/**
 * @param {string} source
 * @returns {boolean} true when the source builds a path into the repo's data dir
 */
const touchesRepoData = (source) => REPO_DATA_RE.test(source);

describe('tests never target the repo data directory', () => {
  it('detects the pattern that destroyed coinbase/BTC-USDC', () => {
    // The exact shape tests/executor-contract.test.js shipped with.
    const offending = `
      const TEST_PAIR = 'BTC-USDC';
      const JUNK_DIR = path.join(__dirname, '..', 'data', 'coinbase', TEST_PAIR);
      after(() => { fs.rmSync(JUNK_DIR, { recursive: true, force: true }); });
    `;
    assert.equal(touchesRepoData(offending), true);

    // The inline form: the path is built inside the rmSync call itself.
    const inline = "fs.rmSync(path.join(__dirname, '..', 'data', 'coinbase', 'BTC-USDC'), { recursive: true });";
    assert.equal(touchesRepoData(inline), true);

    // A deeper path, as used from tests/cases/<group>/.
    const deep = "path.join(__dirname, '..', '..', '..', 'data')";
    assert.equal(touchesRepoData(deep), true);

    // One string holding the segments, with a descendant in the same literal.
    assert.equal(touchesRepoData("path.join(__dirname, '../data')"), true);
    assert.equal(touchesRepoData("path.join(__dirname, '../data/coinbase/BTC-USDC')"), true);

    // Separate parent segments joined to a combined data path.
    assert.equal(touchesRepoData("path.join(__dirname, '..', 'data/coinbase')"), true);

    // A line break between arguments still matches.
    assert.equal(touchesRepoData('path.join(__dirname,\n  "..",\n  "data")'), true);

    // A temp-rooted path is not live data and must not be flagged.
    const safe = "const dir = path.join(os.tmpdir(), 'cm-x', 'data', 'coinbase', 'BTC-USDC');";
    assert.equal(touchesRepoData(safe), false);
  });

  it('no file under tests/ builds a path into the repo data directory', () => {
    const offenders = [];
    for (const rel of fs.readdirSync(TESTS_DIR, { recursive: true })) {
      const name = String(rel);
      if (!name.endsWith('.js') || name === path.basename(__filename)) continue;
      const source = fs.readFileSync(path.join(TESTS_DIR, name), 'utf8');
      if (touchesRepoData(source)) offenders.push(name);
    }

    assert.deepEqual(
      offenders,
      [],
      'these test files build a path into the repo\'s data/ directory, where a recursive '
      + 'cleanup can delete a live fund. Use the DATA_DIR the test wrapper isolates, or a '
      + `folder under os.tmpdir():\n  ${offenders.join('\n  ')}`,
    );
  });
});
