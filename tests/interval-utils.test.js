// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const intervalUtils = require('../src/interval-utils');
const { normalizeConfig } = intervalUtils;

describe('interval-utils exports', () => {
  it('keeps only normalizeConfig', () => {
    assert.deepEqual(Object.keys(intervalUtils), ['normalizeConfig']);
  });
});

// ============================================================================
// normalizeConfig
// ============================================================================
describe('normalizeConfig', () => {
  it('uses intervalsToSpread when provided', () => {
    const config = normalizeConfig({ intervalsToSpread: 30, intervalType: '1hour' });
    assert.equal(config.intervalsToSpread, 30);
    assert.equal(config.intervalType, '1hour');
  });

  it('falls back to daysToSpread for backwards compatibility', () => {
    const config = normalizeConfig({ daysToSpread: 45 });
    assert.equal(config.intervalsToSpread, 45);
  });

  it('defaults to 60 when neither intervalsToSpread nor daysToSpread is set', () => {
    const config = normalizeConfig({});
    assert.equal(config.intervalsToSpread, 60);
  });

  it('defaults intervalType to daily when not provided', () => {
    const config = normalizeConfig({});
    assert.equal(config.intervalType, 'daily');
  });

  it('preserves other config properties via spread', () => {
    const config = normalizeConfig({ totalAllocation: 5000, intervalType: '4hour', intervalsToSpread: 10 });
    assert.equal(config.totalAllocation, 5000);
    assert.equal(config.intervalType, '4hour');
    assert.equal(config.intervalsToSpread, 10);
  });

  it('prefers intervalsToSpread over daysToSpread when both are present', () => {
    const config = normalizeConfig({ intervalsToSpread: 20, daysToSpread: 90 });
    assert.equal(config.intervalsToSpread, 20);
  });
});
