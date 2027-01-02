// Issue #1594: positionState keeps one object identity for the engine's
// lifetime (replacePositionState clears + assigns instead of rebinding), so
// extracted sub-modules can capture it once.
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createRegimeEngine } = require('../../../src/regime/regime-engine');

const TEST_PAIR = '__test1594__';
const JUNK_DIR = path.join(require('../../../src/config/paths').DATA_DIR, 'coinbase', TEST_PAIR);

const engines = [];
after(() => {
  for (const eng of engines) eng._test.clearTimers();
  fs.rmSync(JUNK_DIR, { recursive: true, force: true });
});

const makeEngine = () => {
  const eng = createRegimeEngine('coinbase', TEST_PAIR, { dryRun: true, productId: 'BTC-USDC' }, {});
  engines.push(eng);
  return eng;
};

describe('positionState identity (issue #1594)', () => {
  it('a captured reference observes resetCycleBuys results', async () => {
    const eng = makeEngine();
    const captured = eng._getPositionState();
    captured.cycleBuys = 2;
    eng._test.setRunning(true);

    const result = await eng.resetCycleBuys();

    assert.equal(result.success, true);
    assert.equal(eng._getPositionState(), captured);
    assert.equal(captured.cycleBuys, 0);
  });

  it('a captured reference observes resetDryRun and drops stale keys', () => {
    const eng = makeEngine();
    const captured = eng._getPositionState();
    captured.cyclesCompleted = 9;
    captured.someStaleExtraField = 'x';

    assert.equal(eng.resetDryRun(), true);

    assert.equal(eng._getPositionState(), captured);
    assert.equal(captured.cyclesCompleted, 0);
    assert.equal('someStaleExtraField' in captured, false);
  });
});
