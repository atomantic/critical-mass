// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

describe('fund-summary: buildActiveFundSummary for a regime fund (#2637)', () => {
  it('returns only exchange and the stored (not default-merged) config', () => {
    const { buildActiveFundSummary } = require('../src/fund-summary');
    const summary = buildActiveFundSummary('coinbase', 'NOPE-USDC');
    assert.deepEqual(Object.keys(summary).sort(), ['config', 'exchange']);
    assert.ok(!('kFactor' in (summary.config.regime || {})), 'config.regime stays the stored block');
  });
});
