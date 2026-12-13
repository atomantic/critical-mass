// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { detectPresetLevel } = require('../../../shared/regime-fields.mjs');

const presets = {
  conservative: { size: 1, intervalMs: 1000 },
  moderate: { size: 2, intervalMs: 2000 },
  aggressive: { size: 3, intervalMs: 3000 },
  maximum: { size: 4, intervalMs: 4000 },
};

describe('detectPresetLevel (#2637)', () => {
  it('matches numeric preset values within 0.01', () => {
    assert.equal(detectPresetLevel({ size: 3.005, intervalMs: 3000 }, presets), 'aggressive');
    assert.equal(detectPresetLevel({ size: 3.02, intervalMs: 3000 }, presets), null);
  });
  it('matches *Ms keys exactly and rejects a differing one', () => {
    assert.equal(detectPresetLevel({ size: 2, intervalMs: 2000 }, presets), 'moderate');
    assert.equal(detectPresetLevel({ size: 2, intervalMs: 2001 }, presets), null);
  });
  it('returns null when nothing matches', () => {
    assert.equal(detectPresetLevel({ size: 2.5, intervalMs: 2500 }, presets), null);
  });
  it('falls back to a known stored level only when a preset key is missing', () => {
    assert.equal(detectPresetLevel({ aggressiveness: 'maximum', size: 1 }, presets), 'maximum');
    assert.equal(detectPresetLevel({ aggressiveness: 'bogus', size: 1 }, presets), null);
    assert.equal(detectPresetLevel({ aggressiveness: 'custom' }, presets), null);
  });
  it('returns the stored level check when presets are empty', () => {
    assert.equal(detectPresetLevel({ aggressiveness: 'moderate' }, {}), 'moderate');
  });
});
