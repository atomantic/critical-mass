// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  calculateTrueRange,
  calculateATR,
  calculateRealizedVol,
  calculateVWAP,
  calculateSwingRange,
  calculateVolBaseline,
  VOL_BASELINE_WINDOW,
  calculateMomentum,
  calculateMomentumAcceleration,
  calculateAllMetrics,
  applyMarketMetrics,
  calculateVolExpansion,
  calculateVWAPDistance,
  calculateEMA,
  clamp,
  roundAsset,
  roundUSDC,
  roundPrice,
} = require('../src/regime/volatility-utils');

// ============================================================================
// Helper: create a candle object
// ============================================================================
const mkCandle = (open, high, low, close, volume = 100, timestamp = Date.now()) => ({
  open, high, low, close, volume, timestamp,
});

// ============================================================================
// roundBTC
// ============================================================================
describe('roundAsset', () => {
  it('rounds to 8 decimal places', () => {
    assert.equal(roundAsset(0.123456789), 0.12345679);
  });

  it('returns 0 for 0', () => {
    assert.equal(roundAsset(0), 0);
  });

  it('handles negative values', () => {
    // -0.000000005 * 1e8 = -0.5, Math.round(-0.5) = -0 in JS
    assert.equal(roundAsset(-0.000000005), -0);
  });

  it('handles very small amounts below satoshi threshold', () => {
    assert.equal(roundAsset(0.000000001), 0);
  });

  it('handles whole numbers', () => {
    assert.equal(roundAsset(1), 1);
  });

  it('handles large BTC amounts', () => {
    assert.equal(roundAsset(21000000.123456789), 21000000.12345679);
  });
});

// ============================================================================
// roundUSDC
// ============================================================================
describe('roundUSDC', () => {
  it('rounds to 2 decimal places', () => {
    assert.equal(roundUSDC(1.999), 2);
  });

  it('returns 0 for 0', () => {
    assert.equal(roundUSDC(0), 0);
  });

  it('handles negative values', () => {
    // -5.555 * 100 = -555.5, Math.round(-555.5) = -555 in JS (rounds toward +Infinity)
    assert.equal(roundUSDC(-5.555), -5.55);
  });

  it('rounds standard fractional values', () => {
    // 1.005 * 100 = 100.49999... due to IEEE 754, rounds to 100 => 1.00
    assert.equal(roundUSDC(1.005), 1);
  });

  it('handles large values', () => {
    assert.equal(roundUSDC(1000000.456), 1000000.46);
  });
});

// ============================================================================
// roundPrice
// ============================================================================
describe('roundPrice', () => {
  it('rounds to default increment of 0.01', () => {
    const result = roundPrice(100.456);
    assert.ok(Math.abs(result - 100.46) < 1e-10);
  });

  it('rounds to custom increment of 0.05', () => {
    const result = roundPrice(100.47, 0.05);
    assert.ok(Math.abs(result - 100.45) < 1e-10);
  });

  it('rounds to whole number increment', () => {
    const result = roundPrice(1234.56, 1);
    assert.equal(result, 1235);
  });

  it('handles zero price', () => {
    assert.equal(roundPrice(0), 0);
  });

  it('handles large price increments', () => {
    const result = roundPrice(97500, 500);
    assert.equal(result, 97500);
  });

  it('rounds to 10-dollar increment', () => {
    const result = roundPrice(97543, 10);
    assert.equal(result, 97540);
  });
});

// ============================================================================
// clamp
// ============================================================================
describe('clamp', () => {
  it('returns value when within range', () => {
    assert.equal(clamp(5, 0, 10), 5);
  });

  it('clamps to min when below', () => {
    assert.equal(clamp(-1, 0, 10), 0);
  });

  it('clamps to max when above', () => {
    assert.equal(clamp(15, 0, 10), 10);
  });

  it('handles min equal to max', () => {
    assert.equal(clamp(5, 3, 3), 3);
  });

  it('handles negative range', () => {
    assert.equal(clamp(0, -10, -1), -1);
  });
});

// ============================================================================
// calculateTrueRange
// ============================================================================
describe('calculateTrueRange', () => {
  it('returns high - low when no previous close', () => {
    const candle = mkCandle(100, 110, 90, 105);
    assert.equal(calculateTrueRange(candle), 20);
  });

  it('uses high-low when it is the max component', () => {
    // high-low = 20, |high-prevClose| = 10, |low-prevClose| = 10
    const candle = mkCandle(100, 110, 90, 105);
    assert.equal(calculateTrueRange(candle, 100), 20);
  });

  it('uses |high - prevClose| when it is the max component', () => {
    // Gap up: prevClose was 80, high 110, low 100
    // high-low = 10, |high-prevClose| = 30, |low-prevClose| = 20
    const candle = mkCandle(100, 110, 100, 105);
    assert.equal(calculateTrueRange(candle, 80), 30);
  });

  it('uses |low - prevClose| when it is the max component', () => {
    // Gap down: prevClose was 120, high 105, low 90
    // high-low = 15, |high-prevClose| = 15, |low-prevClose| = 30
    const candle = mkCandle(95, 105, 90, 95);
    assert.equal(calculateTrueRange(candle, 120), 30);
  });

  it('handles zero-range candle (doji)', () => {
    const candle = mkCandle(100, 100, 100, 100);
    assert.equal(calculateTrueRange(candle, 100), 0);
  });
});

// ============================================================================
// calculateATR
// ============================================================================
describe('calculateATR', () => {
  it('returns 0 for null input', () => {
    assert.equal(calculateATR(null), 0);
  });

  it('returns 0 for empty array', () => {
    assert.equal(calculateATR([]), 0);
  });

  it('returns 0 for single candle', () => {
    assert.equal(calculateATR([mkCandle(100, 110, 90, 105)]), 0);
  });

  it('calculates simple average when candles < period', () => {
    const candles = [
      mkCandle(100, 110, 90, 105),
      mkCandle(105, 115, 95, 110),
    ];
    const atr = calculateATR(candles, 14);
    // TR[0] = 110-90 = 20 (no prevClose), TR[1] = max(20, |115-105|, |95-105|) = 20
    // Average = (20+20)/2 = 20
    assert.equal(atr, 20);
  });

  it('applies Wilder smoothing when candles >= period', () => {
    // Create 16 candles with uniform TR of 10
    const candles = [];
    for (let i = 0; i < 16; i++) {
      candles.push(mkCandle(100 + i, 105 + i, 95 + i, 100 + i));
    }
    const atr = calculateATR(candles, 14);
    // All TRs are 10, so ATR should be ~10 after smoothing
    assert.ok(Math.abs(atr - 10) < 0.5);
  });

  it('respects custom period parameter', () => {
    const candles = [
      mkCandle(100, 110, 90, 100),
      mkCandle(100, 115, 85, 100),
      mkCandle(100, 120, 80, 100),
    ];
    // period=2: initial ATR = avg of first 2 TRs, then smooth with 3rd
    const atr = calculateATR(candles, 2);
    assert.ok(atr > 0);
  });
});

// ============================================================================
// calculateRealizedVol
// ============================================================================
describe('calculateRealizedVol', () => {
  it('returns 0 for null input', () => {
    assert.equal(calculateRealizedVol(null), 0);
  });

  it('returns 0 for empty array', () => {
    assert.equal(calculateRealizedVol([]), 0);
  });

  it('returns 0 for single candle', () => {
    assert.equal(calculateRealizedVol([mkCandle(100, 100, 100, 100)]), 0);
  });

  it('returns 0 for two candles with same close (zero variance)', () => {
    const candles = [
      mkCandle(100, 100, 100, 100),
      mkCandle(100, 100, 100, 100),
    ];
    // Only 1 return, need at least 2 for stddev denominator (n-1)
    assert.equal(calculateRealizedVol(candles), 0);
  });

  it('calculates non-zero volatility for varying closes', () => {
    const candles = [
      mkCandle(100, 105, 95, 100),
      mkCandle(100, 110, 90, 110),
      mkCandle(110, 115, 105, 105),
      mkCandle(105, 112, 98, 108),
    ];
    const vol = calculateRealizedVol(candles, 30);
    assert.ok(vol > 0, `Volatility should be > 0, got ${vol}`);
  });

  it('uses only last window returns', () => {
    // 10 candles, window=3 means only last 3 log returns used
    const candles = [];
    for (let i = 0; i < 10; i++) {
      candles.push(mkCandle(100 + i, 105 + i, 95 + i, 100 + i));
    }
    const volSmallWindow = calculateRealizedVol(candles, 3);
    const volLargeWindow = calculateRealizedVol(candles, 30);
    // Both should be > 0 but potentially different values
    assert.ok(volSmallWindow > 0);
    assert.ok(volLargeWindow > 0);
  });

  it('returns percentage (multiplied by 100)', () => {
    // Two candles with 10% move: log(110/100) ~ 0.0953
    // Std dev of single return is 0, but with 3 candles we get a real stddev
    const candles = [
      mkCandle(100, 100, 100, 100),
      mkCandle(100, 110, 100, 110),
      mkCandle(110, 115, 105, 105),
    ];
    const vol = calculateRealizedVol(candles, 30);
    // Should be expressed as percentage
    assert.ok(vol > 0.1, `Volatility should be > 0.1%, got ${vol}`);
  });
});

// ============================================================================
// calculateVWAP
// ============================================================================
describe('calculateVWAP', () => {
  it('returns 0 for null input', () => {
    assert.equal(calculateVWAP(null), 0);
  });

  it('returns 0 for empty array', () => {
    assert.equal(calculateVWAP([]), 0);
  });

  it('uses the last historical bar as the inclusive end of the window', () => {
    const end = Date.UTC(2020, 0, 1);
    const cutoff = end - 4 * 60 * 60 * 1000;
    const candles = [
      mkCandle(90, 90, 90, 90, 999, cutoff - 1),
      mkCandle(100, 100, 100, 100, 1, cutoff),
      mkCandle(120, 120, 120, 120, 3, end),
    ];
    assert.equal(calculateVWAP(candles, 4), 115);
  });

  it('calculates correct VWAP for recent candles', () => {
    const now = Date.now();
    const candles = [
      mkCandle(100, 110, 90, 100, 200, now - 1000),
      mkCandle(100, 120, 80, 110, 300, now - 500),
    ];
    // TP1 = (110+90+100)/3 = 100, volume=200, PV=20000
    // TP2 = (120+80+110)/3 = 103.333, volume=300, PV=31000
    // VWAP = (20000+31000)/(200+300) = 51000/500 = 102
    const vwap = calculateVWAP(candles, 4);
    assert.ok(Math.abs(vwap - 102) < 0.01, `VWAP should be ~102, got ${vwap}`);
  });

  it('falls back to unweighted typical-price mean when total volume is 0', () => {
    const now = Date.now();
    const candles = [
      mkCandle(100, 100, 100, 100, 0, now - 2000),
      mkCandle(110, 110, 110, 110, 0, now - 1000),
    ];
    assert.equal(calculateVWAP(candles, 4), 105);
  });

  it('gives zero-volume bars weight 0 when other bars have volume', () => {
    const now = Date.now();
    const candles = [
      mkCandle(200, 200, 200, 200, 0, now - 2000),
      mkCandle(100, 100, 100, 100, 0.05, now - 1000),
    ];
    assert.equal(calculateVWAP(candles, 4), 100);
  });

  it('extends the window to minBars on coarse timeframes', () => {
    const day = 24 * 60 * 60 * 1000;
    const end = Date.UTC(2020, 0, 30);
    const candles = Array.from({ length: 30 }, (_, i) => {
      const p = 100 + i;
      return mkCandle(p, p, p, p, 1, end - (29 - i) * day);
    });
    // 4h window only matches the last bar.
    assert.equal(calculateVWAP(candles, 4), 129);
    // Last 20 bars: prices 110..129, equal volume => mean 119.5
    assert.equal(calculateVWAP(candles, 4, 20), 119.5);
    // Fewer candles than minBars uses all of them.
    assert.equal(calculateVWAP(candles.slice(-2), 4, 20), 128.5);
  });

  it('does not shrink a time window that already exceeds minBars', () => {
    const min = 60 * 1000;
    const end = Date.UTC(2020, 0, 1);
    const candles = Array.from({ length: 300 }, (_, i) => {
      const p = i < 100 ? 50 : 100;
      return mkCandle(p, p, p, p, 1, end - (299 - i) * min);
    });
    // 4h = 241 bars (inclusive): 100 at 50 is partly outside; window = last 241 bars
    const w = calculateVWAP(candles, 4, 20);
    assert.equal(w, calculateVWAP(candles, 4));
  });
});

describe('calculateMomentumAcceleration', () => {
  const momentum = (closes) => calculateMomentumAcceleration(closes.map(close => mkCandle(close, close, close, close)));

  it('keeps constant price steps steady in both directions', () => {
    const linear = Array.from({ length: 11 }, (_, i) => 100 + i);
    assert.equal(momentum(linear).acceleration, 'neutral');
    assert.equal(momentum(linear.toReversed()).acceleration, 'neutral');
  });

  it('compares per-bar rates and preserves the reported cumulative returns', () => {
    const result = momentum([100, 101, 102, 103, 104, 105, 106, 107, 109, 111, 113]);
    assert.equal(result.direction, 'up');
    assert.equal(result.acceleration, 'accelerating');
    assert.equal(result.roc3, 6 / 107 * 100);
    assert.equal(result.roc10, 13);
    assert.equal(momentum([120, 119, 118, 117, 116, 115, 114, 113, 111, 109, 107]).acceleration, 'accelerating');
    assert.equal(momentum([100, 102, 104, 106, 108, 110, 112, 114, 115, 116, 117]).acceleration, 'fading');
  });
});

// ============================================================================
// calculateSwingRange
// ============================================================================
describe('calculateSwingRange', () => {
  it('returns 0 for null input', () => {
    assert.equal(calculateSwingRange(null), 0);
  });

  it('returns 0 for empty array', () => {
    assert.equal(calculateSwingRange([]), 0);
  });

  it('returns high - low for single candle', () => {
    const candles = [mkCandle(100, 120, 80, 110)];
    assert.equal(calculateSwingRange(candles, 3), 40);
  });

  it('calculates range across multiple candles', () => {
    const candles = [
      mkCandle(100, 110, 90, 100),
      mkCandle(100, 120, 95, 115),
      mkCandle(115, 130, 85, 125),
    ];
    // High=130, Low=85, Range=45
    assert.equal(calculateSwingRange(candles, 3), 45);
  });

  it('only uses last N candles', () => {
    const candles = [
      mkCandle(100, 200, 10, 100), // Should be excluded with periods=2
      mkCandle(100, 110, 90, 100),
      mkCandle(100, 120, 80, 110),
    ];
    // Only last 2: high=120, low=80, range=40
    assert.equal(calculateSwingRange(candles, 2), 40);
  });

  it('handles zero-range candles', () => {
    const candles = [
      mkCandle(100, 100, 100, 100),
      mkCandle(100, 100, 100, 100),
    ];
    assert.equal(calculateSwingRange(candles, 3), 0);
  });
});

// ============================================================================
// Volatility baseline (issue #2913)
// ============================================================================
describe('volatility baseline (issue #2913)', () => {
  const MINUTE = 60000;
  /**
   * 1-minute closes whose log returns alternate ±r, with r doubling from
   * minute `stepAt` on, so true volatility steps from r to 2r.
   */
  const zigzagSeries = (count, stepAt = Infinity, r = 0.001) => {
    const start = Date.now() - count * MINUTE;
    let close = 100;
    return Array.from({ length: count }, (_, i) => {
      const step = i >= stepAt ? 2 * r : r;
      close *= Math.exp(i % 2 === 0 ? step : -step);
      return mkCandle(close, close, close, close, 1, start + i * MINUTE);
    });
  };
  /** What one metrics tick sees: the 4 h of 1-minute candles ending at minute `end`. */
  const fetchedWindow = (series, end) => series.slice(Math.max(0, end - VOL_BASELINE_WINDOW), end + 1);
  /** Replay one metrics tick per minute and return each tick's volExpansion. */
  const replayRatios = (series, from) => {
    const ratios = [];
    let baseline = 0;
    for (let end = from; end < series.length; end++) {
      const m = calculateAllMetrics(fetchedWindow(series, end), [], baseline);
      baseline = m.volBaseline;
      ratios.push(calculateVolExpansion(m.realizedVol, m.volBaseline));
    }
    return ratios;
  };

  it('a sustained doubling of 1-minute volatility reaches 1.5 within 30 updates and holds it for 30 more', () => {
    const stepAt = 300;
    const ratios = replayRatios(zigzagSeries(stepAt + 90, stepAt), stepAt);
    const firstAbove = ratios.findIndex(r => r >= 1.5);
    assert.ok(firstAbove >= 0 && firstAbove < 30, `ratio must reach 1.5 within 30 updates, first at ${firstAbove}: ${ratios.slice(0, 30).map(r => r.toFixed(2))}`);
    const held = ratios.slice(firstAbove, firstAbove + 31);
    assert.ok(held.every(r => r >= 1.5), `ratio must hold 1.5 for 30 more updates: ${held.map(r => r.toFixed(2))}`);
  });

  it('a flat series stays within 0.8–1.2', () => {
    const ratios = replayRatios(zigzagSeries(VOL_BASELINE_WINDOW + 120), VOL_BASELINE_WINDOW);
    assert.ok(ratios.every(r => r >= 0.8 && r <= 1.2), `flat ratios out of band: ${Math.min(...ratios)}–${Math.max(...ratios)}`);
  });

  it('a cold start with 4 h of candles is not forced to 1.0', () => {
    // Volatility doubled 20 minutes ago; the first tick after a restart sees it.
    const series = zigzagSeries(VOL_BASELINE_WINDOW + 1, VOL_BASELINE_WINDOW + 1 - 20);
    const m = calculateAllMetrics(series, [], 0);
    const ratio = calculateVolExpansion(m.realizedVol, m.volBaseline);
    assert.ok(ratio >= 1.5, `cold-start ratio must reflect the 4 h window, got ${ratio}`);
  });

  it('measures the same statistic as realizedVol over the 4 h window', () => {
    const series = zigzagSeries(VOL_BASELINE_WINDOW + 1, 200);
    assert.equal(calculateVolBaseline(series, 0), calculateRealizedVol(series, VOL_BASELINE_WINDOW));
  });

  it('keeps the previous baseline when the window yields no reading', () => {
    assert.equal(calculateVolBaseline([], 0.4), 0.4);
    assert.equal(calculateVolBaseline([mkCandle(1, 1, 1, 1)], 0.4), 0.4);
    assert.equal(calculateVolBaseline([], NaN), 0, 'a non-finite prior must not leak into the baseline');
    assert.equal(calculateVolBaseline([], undefined), 0);
  });
});

// ============================================================================
// calculateMomentum
// ============================================================================
describe('calculateMomentum', () => {
  it('returns neutral for null input', () => {
    const result = calculateMomentum(null);
    assert.equal(result.magnitude, 0);
    assert.equal(result.direction, 'neutral');
  });

  it('returns neutral for empty array', () => {
    const result = calculateMomentum([]);
    assert.equal(result.magnitude, 0);
    assert.equal(result.direction, 'neutral');
  });

  it('returns neutral when insufficient candles for longPeriod', () => {
    const candles = [
      mkCandle(100, 100, 100, 100),
      mkCandle(100, 100, 100, 105),
    ];
    // Default longPeriod=5, need at least 6 candles
    const result = calculateMomentum(candles);
    assert.equal(result.magnitude, 0);
    assert.equal(result.direction, 'neutral');
  });

  it('detects upward momentum when both periods align up', () => {
    const candles = [
      mkCandle(100, 100, 100, 100), // longAgo
      mkCandle(100, 100, 100, 102),
      mkCandle(100, 100, 100, 104),
      mkCandle(100, 100, 100, 106),
      mkCandle(100, 100, 100, 108), // shortAgo
      mkCandle(100, 100, 100, 110), // current
    ];
    const result = calculateMomentum(candles);
    assert.equal(result.direction, 'up');
    assert.ok(result.magnitude > 0);
  });

  it('detects downward momentum when both periods align down', () => {
    const candles = [
      mkCandle(100, 100, 100, 110), // longAgo
      mkCandle(100, 100, 100, 108),
      mkCandle(100, 100, 100, 106),
      mkCandle(100, 100, 100, 104),
      mkCandle(100, 100, 100, 102), // shortAgo
      mkCandle(100, 100, 100, 100), // current
    ];
    const result = calculateMomentum(candles);
    assert.equal(result.direction, 'down');
    assert.ok(result.magnitude > 0);
  });

  it('returns neutral on mixed signals (short up, long down)', () => {
    const candles = [
      mkCandle(100, 100, 100, 110), // longAgo (higher)
      mkCandle(100, 100, 100, 105),
      mkCandle(100, 100, 100, 100),
      mkCandle(100, 100, 100, 98),
      mkCandle(100, 100, 100, 99),  // shortAgo (lower than current)
      mkCandle(100, 100, 100, 105), // current (above shortAgo, below longAgo)
    ];
    const result = calculateMomentum(candles);
    assert.equal(result.direction, 'neutral');
    assert.equal(result.magnitude, 0);
  });

  it('returns neutral when either return is exactly zero', () => {
    const flatCurrent = [100, 100, 100, 100, 100, 100].map(value => mkCandle(value, value, value, value));
    const flatShort = [100, 101, 102, 103, 104, 104].map(value => mkCandle(value, value, value, value));
    const flatLong = [101, 100, 100, 100, 100, 101].map(value => mkCandle(value, value, value, value));

    for (const candles of [flatCurrent, flatShort, flatLong]) {
      assert.deepEqual(calculateMomentum(candles), { magnitude: 0, direction: 'neutral' });
    }
  });
});

// ============================================================================
// calculateVolExpansion
// ============================================================================
describe('calculateVolExpansion', () => {
  it('returns 1 when baseline is 0', () => {
    assert.equal(calculateVolExpansion(5, 0), 1);
  });

  it('returns 1 when baseline is negative', () => {
    assert.equal(calculateVolExpansion(5, -1), 1);
  });

  it('returns ratio > 1 for expanding volatility', () => {
    assert.equal(calculateVolExpansion(10, 5), 2);
  });

  it('returns ratio < 1 for contracting volatility', () => {
    assert.equal(calculateVolExpansion(3, 6), 0.5);
  });

  it('returns 1 when vol equals baseline', () => {
    assert.equal(calculateVolExpansion(5, 5), 1);
  });

  it('handles zero realized vol', () => {
    assert.equal(calculateVolExpansion(0, 5), 0);
  });
});

// ============================================================================
// calculateVWAPDistance
// ============================================================================
describe('calculateVWAPDistance', () => {
  it('returns 0 when ATR is 0', () => {
    assert.equal(calculateVWAPDistance(100, 95, 0), 0);
  });

  it('returns 0 when ATR is negative', () => {
    assert.equal(calculateVWAPDistance(100, 95, -1), 0);
  });

  it('returns positive distance when price above VWAP', () => {
    // (100 - 90) / 5 = 2
    assert.equal(calculateVWAPDistance(100, 90, 5), 2);
  });

  it('returns negative distance when price below VWAP', () => {
    // (90 - 100) / 5 = -2
    assert.equal(calculateVWAPDistance(90, 100, 5), -2);
  });

  it('returns 0 when price equals VWAP', () => {
    assert.equal(calculateVWAPDistance(100, 100, 5), 0);
  });

  it('handles large ATR values correctly', () => {
    const dist = calculateVWAPDistance(100000, 99000, 5000);
    assert.ok(Math.abs(dist - 0.2) < 1e-10);
  });
});

// ============================================================================
// calculateEMA
// ============================================================================
describe('calculateEMA', () => {
  it('returns 0 for null input', () => {
    assert.equal(calculateEMA(null, 10), 0);
  });

  it('returns 0 for empty array', () => {
    assert.equal(calculateEMA([], 10), 0);
  });

  it('returns 0 when candles < period', () => {
    const candles = [mkCandle(100, 100, 100, 100)];
    assert.equal(calculateEMA(candles, 10), 0);
  });

  it('returns SMA when candles length equals period', () => {
    const candles = [
      mkCandle(100, 100, 100, 10),
      mkCandle(100, 100, 100, 20),
      mkCandle(100, 100, 100, 30),
    ];
    // SMA of closes: (10+20+30)/3 = 20, no extra candles for EMA step
    assert.equal(calculateEMA(candles, 3), 20);
  });

  it('applies EMA formula for candles beyond period', () => {
    const candles = [
      mkCandle(100, 100, 100, 10),
      mkCandle(100, 100, 100, 20),
      mkCandle(100, 100, 100, 30),
      mkCandle(100, 100, 100, 40),
    ];
    // period=3, multiplier = 2/(3+1) = 0.5
    // SMA seed = (10+20+30)/3 = 20
    // EMA step: (40 - 20) * 0.5 + 20 = 30
    assert.equal(calculateEMA(candles, 3), 30);
  });

  it('handles constant prices (EMA equals price)', () => {
    const candles = Array.from({ length: 20 }, () => mkCandle(50, 50, 50, 50));
    assert.equal(calculateEMA(candles, 10), 50);
  });

  it('tracks trending prices correctly', () => {
    // Linearly increasing prices
    const candles = Array.from({ length: 20 }, (_, i) => mkCandle(i, i, i, i + 1));
    const ema = calculateEMA(candles, 10);
    // EMA should lag behind the latest close (21) but be above the midpoint
    assert.ok(ema > 10, `EMA should be above midpoint, got ${ema}`);
    assert.ok(ema < 21, `EMA should lag behind latest close, got ${ema}`);
  });
});

// ============================================================================
// calculateAllMetrics (integration)
// ============================================================================
describe('calculateAllMetrics', () => {
  const makeRecentCandles = (count, basePrice = 100) => {
    const now = Date.now();
    return Array.from({ length: count }, (_, i) => {
      const price = basePrice + (i % 3) * 2 - 2; // oscillate around basePrice
      return mkCandle(
        price - 1, price + 3, price - 3, price,
        100 + i * 10,
        now - (count - i) * 60000 // 1-minute intervals
      );
    });
  };

  it('returns all expected metric keys', () => {
    const candles1m = makeRecentCandles(30);
    const candles5m = makeRecentCandles(15);
    const metrics = calculateAllMetrics(candles1m, candles5m, 0);

    assert.ok('atr1m' in metrics);
    assert.ok('atr5m' in metrics);
    assert.ok('realizedVol' in metrics);
    assert.ok('volBaseline' in metrics);
    assert.ok('vwap' in metrics);
    assert.ok('recentSwing' in metrics);
    assert.ok('momentum' in metrics);
  });

  it('returns numeric values for all scalar metrics', () => {
    const candles1m = makeRecentCandles(30);
    const candles5m = makeRecentCandles(15);
    const metrics = calculateAllMetrics(candles1m, candles5m, 2.5);

    assert.equal(typeof metrics.atr1m, 'number');
    assert.equal(typeof metrics.atr5m, 'number');
    assert.equal(typeof metrics.realizedVol, 'number');
    assert.equal(typeof metrics.volBaseline, 'number');
    assert.equal(typeof metrics.vwap, 'number');
    assert.equal(typeof metrics.recentSwing, 'number');
  });

  it('returns valid momentum object', () => {
    const candles1m = makeRecentCandles(30);
    const candles5m = makeRecentCandles(15);
    const metrics = calculateAllMetrics(candles1m, candles5m, 0);

    assert.equal(typeof metrics.momentum.magnitude, 'number');
    assert.ok(['up', 'down', 'neutral'].includes(metrics.momentum.direction));
  });

  it('handles empty candle arrays gracefully', () => {
    const metrics = calculateAllMetrics([], [], 0);
    assert.equal(metrics.atr1m, 0);
    assert.equal(metrics.atr5m, 0);
    assert.equal(metrics.realizedVol, 0);
    assert.equal(metrics.vwap, 0);
    assert.equal(metrics.recentSwing, 0);
  });

  it('accepts custom config parameters', () => {
    const candles1m = makeRecentCandles(30);
    const candles5m = makeRecentCandles(15);
    const metrics = calculateAllMetrics(candles1m, candles5m, 1.0, {
      atrPeriod: 7,
      vwapPeriodHours: 1,
    });
    assert.ok(metrics.atr1m >= 0);
    assert.ok(metrics.vwap >= 0);
  });
});

// ============================================================================
// applyMarketMetrics (issue #584)
// ============================================================================
describe('applyMarketMetrics', () => {
  const makeRecentCandles = (count, basePrice = 100) => {
    const now = Date.now();
    return Array.from({ length: count }, (_, i) => {
      const price = basePrice + (i % 3) * 2 - 2;
      return mkCandle(
        price - 1, price + 3, price - 3, price,
        100 + i * 10,
        now - (count - i) * 60000
      );
    });
  };

  it('returns false without mutating when either candle array is empty or not an array', () => {
    const candles1m = makeRecentCandles(30);
    const candles5m = makeRecentCandles(15);
    const initial = {
      atr1m: 1.5,
      atr5m: 3.0,
      realizedVol: 0.05,
      volBaseline: 0.04,
      vwap: 100.0,
      recentSwing: 2.0,
      momentum: { magnitude: 0.1, direction: 'up' },
      vwapDistance: 0.5,
      lastPrice: 101.0,
    };

    // Empty 1m candles
    const state1 = { ...initial };
    assert.equal(applyMarketMetrics(state1, [], candles5m), false);
    assert.deepEqual(state1, initial, 'state must not be mutated on empty 1m candles');

    // Empty 5m candles
    const state2 = { ...initial };
    assert.equal(applyMarketMetrics(state2, candles1m, []), false);
    assert.deepEqual(state2, initial, 'state must not be mutated on empty 5m candles');

    // Null/undefined/non-array candles
    const state3 = { ...initial };
    assert.equal(applyMarketMetrics(state3, null, candles5m), false);
    assert.equal(applyMarketMetrics(state3, candles1m, undefined), false);
    assert.equal(Reflect.apply(applyMarketMetrics, undefined, [state3, 'not an array', candles5m]), false);
    assert.deepEqual(state3, initial, 'state must not be mutated on non-array candle inputs');

    // Invalid marketState
    assert.equal(applyMarketMetrics(null, candles1m, candles5m), false);
    assert.equal(applyMarketMetrics(undefined, candles1m, candles5m), false);
    assert.equal(applyMarketMetrics(123, candles1m, candles5m), false);
  });

  it('calculates metrics, assigns seven fields, and derives vwapDistance', () => {
    const candles1m = makeRecentCandles(30);
    const candles5m = makeRecentCandles(15);
    const marketState = {
      lastPrice: 102.0,
      volBaseline: 0.02,
      atr1m: 0,
      atr5m: 0,
      realizedVol: 0,
      vwap: 0,
      recentSwing: 0,
      momentum: null,
      vwapDistance: 0,
    };

    const res = applyMarketMetrics(marketState, candles1m, candles5m);
    assert.equal(res, true);

    assert.equal(typeof marketState.atr1m, 'number');
    assert.ok(marketState.atr1m > 0);
    assert.equal(typeof marketState.atr5m, 'number');
    assert.ok(marketState.atr5m > 0);
    assert.equal(typeof marketState.realizedVol, 'number');
    assert.equal(typeof marketState.volBaseline, 'number');
    assert.equal(typeof marketState.vwap, 'number');
    assert.ok(marketState.vwap > 0);
    assert.equal(typeof marketState.recentSwing, 'number');
    assert.ok(marketState.momentum && typeof marketState.momentum.magnitude === 'number');

    const expectedVwapDistance = (marketState.lastPrice - marketState.vwap) / marketState.atr1m;
    assert.equal(marketState.vwapDistance, expectedVwapDistance);
  });

  it('does not compute vwapDistance when lastPrice is 0 or negative', () => {
    const candles1m = makeRecentCandles(30);
    const candles5m = makeRecentCandles(15);
    const marketState = {
      lastPrice: 0,
      volBaseline: 0.02,
      vwapDistance: 42,
    };

    const res = applyMarketMetrics(marketState, candles1m, candles5m);
    assert.equal(res, true);
    assert.equal(marketState.vwapDistance, 42, 'vwapDistance must remain unmutated when lastPrice <= 0');
  });

  it('sorts newest-first adapter candles oldest-first before running calculateAllMetrics', () => {
    const candles1mAsc = makeRecentCandles(30);
    const candles5mAsc = makeRecentCandles(15);
    // Reverse them to simulate newest-first adapter output (Coinbase/Gemini)
    const candles1mDesc = candles1mAsc.slice().reverse();
    const candles5mDesc = candles5mAsc.slice().reverse();

    const stateAsc = { lastPrice: 102.0, volBaseline: 0.02 };
    const stateDesc = { lastPrice: 102.0, volBaseline: 0.02 };

    applyMarketMetrics(stateAsc, candles1mAsc, candles5mAsc);
    applyMarketMetrics(stateDesc, candles1mDesc, candles5mDesc);

    assert.equal(stateDesc.atr1m, stateAsc.atr1m);
    assert.equal(stateDesc.atr5m, stateAsc.atr5m);
    assert.equal(stateDesc.realizedVol, stateAsc.realizedVol);
    assert.equal(stateDesc.volBaseline, stateAsc.volBaseline);
    assert.equal(stateDesc.vwap, stateAsc.vwap);
    assert.equal(stateDesc.recentSwing, stateAsc.recentSwing);
    assert.deepEqual(stateDesc.momentum, stateAsc.momentum);
    assert.equal(stateDesc.vwapDistance, stateAsc.vwapDistance);
  });

  it('passes custom config parameters through to calculateAllMetrics', () => {
    const candles1m = makeRecentCandles(30);
    const candles5m = makeRecentCandles(15);
    const stateA = { lastPrice: 100, volBaseline: 1.0 };
    const stateB = { lastPrice: 100, volBaseline: 1.0 };

    applyMarketMetrics(stateA, candles1m, candles5m, { atrPeriod: 7 });
    applyMarketMetrics(stateB, candles1m, candles5m, { atrPeriod: 14 });

    assert.ok(stateA.atr1m > 0 && stateB.atr1m > 0);
    assert.notEqual(stateA.atr1m, stateB.atr1m);
  });
});

// ============================================================================
// NaN poisoning guards (issue #211-C)
// ============================================================================
describe('NaN/invalid-close guards (issue #211-C)', () => {
  const candle = (close, ts) => ({ timestamp: ts, open: close, high: close, low: close, close, volume: 1 });

  it('calculateRealizedVol skips a zero/negative/non-finite close instead of returning NaN', () => {
    const now = Date.now();
    const good = [];
    for (let i = 0; i < 20; i++) good.push(candle(100 + (i % 2 === 0 ? 0.5 : -0.5), now - (20 - i) * 60000));
    // Inject one poisoned close (0) mid-series — a real "missing close" API hiccup.
    const poisoned = [...good];
    poisoned[10] = candle(0, poisoned[10].timestamp);
    const vol = calculateRealizedVol(poisoned, 30);
    assert.ok(Number.isFinite(vol), `realizedVol must stay finite despite a bad candle, got ${vol}`);
    assert.ok(vol >= 0);
  });

  it('a bad candle in the window keeps volBaseline finite and positive', () => {
    const now = Date.now();
    const series = [];
    for (let i = 0; i < 60; i++) series.push(candle(100 + (i % 2 === 0 ? 0.5 : -0.5), now - (60 - i) * 60000));
    series[10] = candle(NaN, series[10].timestamp);
    series[20] = candle(0, series[20].timestamp);
    const { volBaseline } = calculateAllMetrics(series, [], 2.0);
    assert.ok(Number.isFinite(volBaseline) && volBaseline > 0, `baseline must stay finite, got ${volBaseline}`);
  });

  it('a poisoned (NaN) prior baseline does not survive a good window', () => {
    const now = Date.now();
    const series = [];
    for (let i = 0; i < 60; i++) series.push(candle(100 + (i % 2 === 0 ? 0.5 : -0.5), now - (60 - i) * 60000));
    const { volBaseline } = calculateAllMetrics(series, [], NaN);
    assert.ok(Number.isFinite(volBaseline) && volBaseline > 0, `baseline must heal, got ${volBaseline}`);
  });
});
