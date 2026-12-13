const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { parseBound, missingRanges } = require('../scripts/fetch-updown-candles');

describe('fetch-updown-candles date bounds', () => {
  it('parses a valid ISO date to epoch milliseconds', () => {
    assert.equal(parseBound('2026-01-15T00:00:00Z', 'from'), Date.UTC(2026, 0, 15));
  });

  it('rejects malformed or missing dates instead of returning NaN', () => {
    assert.throws(() => parseBound('not-a-date', 'from'), /--from must be a valid date/);
    assert.throws(() => parseBound(undefined, 'to'), /--to must be a valid date/);
  });

  it('rejects impossible calendar days that Date.parse would roll over', () => {
    assert.throws(() => parseBound('2026-02-30', 'from'), /not a real calendar date|valid date/);
    assert.throws(() => parseBound('2026-2-30', 'from'), /not a real calendar date|valid date/);
  });

  it('accepts a valid offset timestamp whose UTC date differs from its written date', () => {
    assert.equal(parseBound('2026-01-15T00:30:00+02:00', 'from'), Date.UTC(2026, 0, 14, 22, 30));
  });
});

describe('fetch-updown-candles missingRanges', () => {
  it('returns the minute-aligned gaps between cached candles', () => {
    const MIN = 60_000;
    const have = new Set([0, 3 * MIN]);
    assert.deepEqual(missingRanges(have, 0, 5 * MIN), [[MIN, 3 * MIN], [4 * MIN, 5 * MIN]]);
  });
});
