// @ts-check
const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const { createRegimeDetector, createInitialRegimeState } = require('../src/regime/regime-detector');

// ============================================================================
// Helper: default config matching typical production values
// ============================================================================
const createTestConfig = (overrides = {}) => ({
  volExpansionMult: 1.5,
  volContractionMult: 1.0,
  momentumMult: 1.0,
  trendConfirmationPeriods: 3,
  harvestScale: 1.0,
  cautionScale: 0.5,
  trendScale: 0.0,
  ...overrides,
});

/**
 * Build a minimal marketState object with sensible defaults.
 * Override any field by passing it in `overrides`.
 */
const createMarketState = (overrides = {}) => ({
  realizedVol: 0.5,
  volBaseline: 0.5,
  atr1m: 100,
  vwap: 100000,
  lastPrice: 100000,
  tradeImbalance: 0,
  ...overrides,
});

// ============================================================================
// createInitialRegimeState
// ============================================================================
describe('createInitialRegimeState', () => {
  it('returns HARVEST mode by default', () => {
    const s = createInitialRegimeState();
    assert.equal(s.mode, 'HARVEST');
  });

  it('starts with zero transition count', () => {
    const s = createInitialRegimeState();
    assert.equal(s.transitionCount, 0);
  });

  it('has no trend direction initially', () => {
    const s = createInitialRegimeState();
    assert.equal(s.trendDirection, null);
  });

  it('initializes numeric fields to sensible defaults', () => {
    const s = createInitialRegimeState();
    assert.equal(s.lastVolExpansion, 1.0);
    assert.equal(s.lastMomentumMag, 0);
    assert.equal(s.trendConfirmationCount, 0);
  });
});

// ============================================================================
// Factory: createRegimeDetector basics
// ============================================================================
describe('createRegimeDetector - factory and accessors', () => {
  it('returns an object with all expected methods', () => {
    const det = createRegimeDetector('test-exchange', createTestConfig());
    const keys = Object.keys(det);
    for (const k of ['classify', 'forceTransition', 'getState', 'getMode',
      'getSummary', 'getRegimeScale', 'allowsEntries', 'reset', 'restoreState']) {
      assert.ok(keys.includes(k), `missing method: ${k}`);
    }
  });

  it('starts in HARVEST mode', () => {
    const det = createRegimeDetector('test-exchange', createTestConfig());
    assert.equal(det.getMode(), 'HARVEST');
  });

  it('getState returns full regime state object', () => {
    const det = createRegimeDetector('test-exchange', createTestConfig());
    const state = det.getState();
    assert.equal(state.mode, 'HARVEST');
    assert.equal(typeof state.since, 'number');
    assert.equal(state.transitionCount, 0);
  });
});

// ============================================================================
// HARVEST regime detection - staying in HARVEST
// ============================================================================
describe('Regime detection - HARVEST stays HARVEST', () => {
  it('remains HARVEST when volatility and momentum are low', () => {
    const det = createRegimeDetector('test', createTestConfig());
    // vol expansion = 0.5/0.5 = 1.0, below volExpansionMult=1.5
    // momentum = |100000 - 100000| = 0 < momentumMult * 100 = 100
    const mode = det.classify(createMarketState());
    assert.equal(mode, 'HARVEST');
  });

  it('remains HARVEST with zero volatility (baseline and realized both zero)', () => {
    const det = createRegimeDetector('test', createTestConfig());
    // calculateVolExpansion returns 1 when baseline <= 0
    const mode = det.classify(createMarketState({
      realizedVol: 0,
      volBaseline: 0,
      lastPrice: 100000,
      vwap: 100000,
    }));
    assert.equal(mode, 'HARVEST');
  });
});

// ============================================================================
// HARVEST -> CAUTION transition
// ============================================================================
describe('Regime transition - HARVEST to CAUTION', () => {
  it('transitions to CAUTION when vol expansion exceeds threshold', () => {
    const config = createTestConfig({ volExpansionMult: 1.5 });
    const det = createRegimeDetector('test', config);
    // realizedVol/volBaseline = 1.0/0.5 = 2.0, which > 1.5
    const mode = det.classify(createMarketState({
      realizedVol: 1.0,
      volBaseline: 0.5,
      lastPrice: 100000,
      vwap: 100000,
    }));
    assert.equal(mode, 'CAUTION');
  });

  it('transitions to CAUTION when momentum exceeds threshold', () => {
    const config = createTestConfig({ momentumMult: 1.0 });
    const det = createRegimeDetector('test', config);
    // momentum magnitude = |lastPrice - vwap| = |100200 - 100000| = 200
    // threshold = momentumMult * 100 = 100, 200 > 100 -> CAUTION
    const mode = det.classify(createMarketState({
      realizedVol: 0.5,
      volBaseline: 0.5,
      lastPrice: 100200,
      vwap: 100000,
    }));
    assert.equal(mode, 'CAUTION');
  });

  it('increments transitionCount on HARVEST -> CAUTION', () => {
    const det = createRegimeDetector('test', createTestConfig());
    det.classify(createMarketState({
      realizedVol: 1.0,
      volBaseline: 0.5,
    }));
    assert.equal(det.getState().transitionCount, 1);
  });

  it('enters CAUTION within 30 metrics ticks of a sustained doubling in 1-minute volatility (#2913)', () => {
    const { calculateAllMetrics } = require('../src/regime/volatility-utils');
    // Log returns alternate ±r; r doubles at minute 300. Momentum and VWAP
    // distance stay neutral so only the volatility ratio can move the regime.
    const stepAt = 300;
    const start = Date.now() - (stepAt + 30) * 60000;
    let close = 100;
    const series = Array.from({ length: stepAt + 30 }, (_, i) => {
      const r = i >= stepAt ? 0.002 : 0.001;
      close *= Math.exp(i % 2 === 0 ? r : -r);
      return { open: close, high: close, low: close, close, volume: 1, timestamp: start + i * 60000 };
    });
    const det = createRegimeDetector('test', createTestConfig({ volContractionMult: 1.2, momentumMult: 1.5 }));
    const modes = [];
    let volBaseline = 0;
    for (let end = stepAt - 60; end < series.length; end++) {
      const m = calculateAllMetrics(series.slice(Math.max(0, end - 240), end + 1), [], volBaseline);
      volBaseline = m.volBaseline;
      const lastPrice = series[end].close;
      modes.push(det.classify(createMarketState({
        realizedVol: m.realizedVol, volBaseline, atr1m: 1, lastPrice, vwap: lastPrice,
        momentum: { magnitude: 0, direction: 'neutral' },
      })));
    }
    assert.ok(modes.slice(0, 60).every(mode => mode === 'HARVEST'), 'calm volatility stays in HARVEST');
    assert.ok(modes.slice(60).includes('CAUTION'), 'sustained doubled volatility must reach CAUTION');
  });
});

// ============================================================================
// HARVEST -> TREND (sudden spike, bypasses CAUTION)
// ============================================================================
describe('Regime transition - HARVEST to TREND (sudden spike)', () => {
  it('transitions directly to TREND when vol expansion > 2.0 AND momentum > 2x threshold', () => {
    const config = createTestConfig({ momentumMult: 1.0 });
    const det = createRegimeDetector('test', config);
    // volExpansion = 1.5/0.5 = 3.0 > 2.0
    // momentum = |100500 - 100000| = 500, threshold = 2 * 1.0 * 100 = 200 -> 500 > 200
    const mode = det.classify(createMarketState({
      realizedVol: 1.5,
      volBaseline: 0.5,
      lastPrice: 100500,
      vwap: 100000,
    }));
    assert.equal(mode, 'TREND');
  });

  it('does NOT jump to TREND if vol expansion is high but momentum is low', () => {
    const config = createTestConfig({ momentumMult: 1.0 });
    const det = createRegimeDetector('test', config);
    // volExpansion = 1.5/0.5 = 3.0 > 2.0
    // momentum = |100050 - 100000| = 50 < 200 -> not enough for TREND jump
    // but vol expansion > volExpansionMult so -> CAUTION
    const mode = det.classify(createMarketState({
      realizedVol: 1.5,
      volBaseline: 0.5,
      lastPrice: 100050,
      vwap: 100000,
    }));
    assert.equal(mode, 'CAUTION');
  });
});

// ============================================================================
// CAUTION -> HARVEST (calming down)
// ============================================================================
describe('Regime transition - CAUTION to HARVEST', () => {
  it('returns to HARVEST when vol contracts, momentum drops, and VWAP distance < 1', () => {
    const config = createTestConfig({
      volExpansionMult: 1.5,
      volContractionMult: 1.0,
      momentumMult: 1.0,
    });
    const det = createRegimeDetector('test', config);

    // First, move to CAUTION via vol expansion
    det.classify(createMarketState({
      realizedVol: 1.0,
      volBaseline: 0.5,
    }));
    assert.equal(det.getMode(), 'CAUTION');

    // Now calm down: volExpansion = 0.4/0.5 = 0.8 < volContractionMult=1.0
    // momentum = |100010 - 100000| = 10 < momentumMult*50 = 50
    // vwapDistance = (100010 - 100000)/100 = 0.1, abs < 1.0
    const mode = det.classify(createMarketState({
      realizedVol: 0.4,
      volBaseline: 0.5,
      lastPrice: 100010,
      vwap: 100000,
      atr1m: 100,
    }));
    assert.equal(mode, 'HARVEST');
  });

  it('stays in CAUTION if VWAP distance is still high', () => {
    const config = createTestConfig({
      volContractionMult: 1.0,
      momentumMult: 1.0,
    });
    const det = createRegimeDetector('test', config);

    // Move to CAUTION
    det.classify(createMarketState({
      realizedVol: 1.0,
      volBaseline: 0.5,
    }));
    assert.equal(det.getMode(), 'CAUTION');

    // Low vol but VWAP distance > 1.0: (100200 - 100000)/100 = 2.0
    const mode = det.classify(createMarketState({
      realizedVol: 0.4,
      volBaseline: 0.5,
      lastPrice: 100200,
      vwap: 100000,
      atr1m: 100,
    }));
    assert.equal(mode, 'CAUTION');
  });
});

// ============================================================================
// CAUTION -> TREND (confirmed trend)
// ============================================================================
describe('Regime transition - CAUTION to TREND (confirmed)', () => {
  it('confirms on exactly N consecutive aligned readings, including windows beyond ten', () => {
    for (const periods of [3, 12]) {
      const det = createRegimeDetector('test', createTestConfig({ trendConfirmationPeriods: periods }));
      det.forceTransition('CAUTION', 'test setup');
      const trendMarket = createMarketState({ lastPrice: 100300, momentum: { magnitude: 200, direction: 'up' } });
      for (let i = 1; i < periods; i++) assert.equal(det.classify(trendMarket), 'CAUTION');
      assert.equal(det.classify(trendMarket), 'TREND');
      assert.equal(det.getState().trendConfirmationCount, periods);
    }
  });

  it('uses candle momentum and resets confirmation when its direction disagrees with VWAP', () => {
    const det = createRegimeDetector('test', createTestConfig());
    const rising = createMarketState({ lastPrice: 100300, momentum: { magnitude: 200, direction: 'up' } });
    const falling = { ...rising, momentum: { magnitude: 150, direction: 'down' } };
    assert.equal(det.classify(createMarketState({ momentum: { magnitude: 200, direction: 'up' } })), 'CAUTION');
    assert.equal(det.getState().lastMomentumMag, 20);
    assert.equal(det.classify(rising), 'CAUTION');
    assert.equal(det.classify(rising), 'CAUTION');
    assert.equal(det.classify(falling), 'CAUTION');
    assert.equal(det.getState().trendConfirmationCount, 0);
    assert.equal(det.classify(rising), 'CAUTION');
  });

  it('retains direct and forced TREND on the first qualifying reading', () => {
    const trending = createMarketState({ realizedVol: 1.5, lastPrice: 100500 });
    for (const force of [false, true]) {
      const det = createRegimeDetector('test', createTestConfig({ trendConfirmationPeriods: 12 }));
      if (force) det.forceTransition('TREND', 'flash move');
      else assert.equal(det.classify(trending), 'TREND');
      assert.equal(det.getState().trendConfirmationCount, 12);
      assert.equal(det.classify({ ...trending, realizedVol: 0.5 }), 'TREND');
      assert.equal(det.allowsEntries(), false);
      assert.equal(det.classify(createMarketState()), 'CAUTION');
    }
  });
});

// ============================================================================
// TREND -> CAUTION (trend weakening)
// ============================================================================
describe('Regime transition - TREND to CAUTION', () => {
  it('falls back to CAUTION when VWAP distance drops below threshold', () => {
    const config = createTestConfig({ trendConfirmationPeriods: 3 });
    const det = createRegimeDetector('test', config);

    // Force into TREND mode
    det.forceTransition('TREND', 'test setup');
    assert.equal(det.getMode(), 'TREND');

    // VWAP distance < 1.0 triggers TREND -> CAUTION
    const mode = det.classify(createMarketState({
      realizedVol: 1.0,
      volBaseline: 0.5,
      lastPrice: 100050,
      vwap: 100000,
      atr1m: 100,
    }));
    assert.equal(mode, 'CAUTION');
  });
});

// ============================================================================
// forceTransition
// ============================================================================
describe('forceTransition', () => {
  it('changes mode immediately', () => {
    const det = createRegimeDetector('test', createTestConfig());
    det.forceTransition('TREND', 'flash crash');
    assert.equal(det.getMode(), 'TREND');
  });

  it('increments transition count', () => {
    const det = createRegimeDetector('test', createTestConfig());
    det.forceTransition('CAUTION', 'external signal');
    assert.equal(det.getState().transitionCount, 1);
  });

  it('does nothing when forcing to the same mode', () => {
    const det = createRegimeDetector('test', createTestConfig());
    assert.equal(det.getMode(), 'HARVEST');
    det.forceTransition('HARVEST', 'no-op');
    assert.equal(det.getState().transitionCount, 0);
  });

  it('invokes onTransition callback', () => {
    let called = false;
    let cbArgs = {};
    const det = createRegimeDetector('test', createTestConfig(), {
      onTransition: (prev, next, reason) => {
        called = true;
        cbArgs = { prev, next, reason };
      },
    });
    det.forceTransition('CAUTION', 'external');
    assert.ok(called);
    assert.equal(cbArgs.prev, 'HARVEST');
    assert.equal(cbArgs.next, 'CAUTION');
    assert.ok(cbArgs.reason.includes('forced:external'));
  });
});

// ============================================================================
// getRegimeScale
// ============================================================================
describe('getRegimeScale', () => {
  it('returns harvestScale for HARVEST', () => {
    const det = createRegimeDetector('test', createTestConfig({ harvestScale: 1.0 }));
    assert.equal(det.getRegimeScale(), 1.0);
  });

  it('returns cautionScale for CAUTION', () => {
    const det = createRegimeDetector('test', createTestConfig({ cautionScale: 0.5 }));
    det.forceTransition('CAUTION', 'test');
    assert.equal(det.getRegimeScale(), 0.5);
  });

  it('returns trendScale for TREND', () => {
    const det = createRegimeDetector('test', createTestConfig({ trendScale: 0.0 }));
    det.forceTransition('TREND', 'test');
    assert.equal(det.getRegimeScale(), 0.0);
  });
});

// ============================================================================
// allowsEntries
// ============================================================================
describe('allowsEntries', () => {
  it('allows entries in HARVEST', () => {
    const det = createRegimeDetector('test', createTestConfig());
    assert.equal(det.allowsEntries(), true);
  });

  it('allows entries in CAUTION', () => {
    const det = createRegimeDetector('test', createTestConfig());
    det.forceTransition('CAUTION', 'test');
    assert.equal(det.allowsEntries(), true);
  });

  it('blocks entries in TREND when trendScale is 0', () => {
    const det = createRegimeDetector('test', createTestConfig({ trendScale: 0.0 }));
    det.forceTransition('TREND', 'test');
    assert.equal(det.allowsEntries(), false);
  });

  it('allows entries in TREND when trendScale > 0', () => {
    const det = createRegimeDetector('test', createTestConfig({ trendScale: 0.1 }));
    det.forceTransition('TREND', 'test');
    assert.equal(det.allowsEntries(), true);
  });
});

// ============================================================================
// reset
// ============================================================================
describe('reset', () => {
  it('returns detector to initial HARVEST state', () => {
    const det = createRegimeDetector('test', createTestConfig());
    det.forceTransition('TREND', 'test');
    assert.equal(det.getMode(), 'TREND');
    assert.equal(det.getState().transitionCount, 1);

    det.reset();
    assert.equal(det.getMode(), 'HARVEST');
    assert.equal(det.getState().transitionCount, 0);
    assert.equal(det.getState().trendDirection, null);
  });
});

// ============================================================================
// restoreState
// ============================================================================
describe('restoreState', () => {
  it('restores mode and transition count from saved data', () => {
    const det = createRegimeDetector('test', createTestConfig());
    det.restoreState({
      mode: 'CAUTION',
      transitionCount: 5,
      trendDirection: 'up',
      lastVolExpansion: 1.8,
      lastMomentumMag: 120,
      trendConfirmationCount: 2,
    });
    assert.equal(det.getMode(), 'CAUTION');
    assert.equal(det.getState().transitionCount, 5);
    assert.equal(det.getState().trendDirection, 'up');
  });

  it('resets since timestamp to current session', () => {
    const det = createRegimeDetector('test', createTestConfig());
    const before = Date.now();
    det.restoreState({
      mode: 'TREND',
      since: 1000000,
    });
    const after = Date.now();
    assert.ok(det.getState().since >= before);
    assert.ok(det.getState().since <= after);
  });

  it('does nothing when called with null/undefined', () => {
    const det = createRegimeDetector('test', createTestConfig());
    det.restoreState(null);
    assert.equal(det.getMode(), 'HARVEST');
    det.restoreState(undefined);
    assert.equal(det.getMode(), 'HARVEST');
  });
});

// ============================================================================
// getSummary
// ============================================================================
describe('getSummary', () => {
  it('includes mode and transition count', () => {
    const det = createRegimeDetector('test', createTestConfig());
    const summary = det.getSummary();
    assert.ok(summary.includes('mode=HARVEST'));
    assert.ok(summary.includes('transitions=0'));
  });

  it('includes trend direction when in TREND mode', () => {
    const det = createRegimeDetector('test', createTestConfig());
    det.restoreState({
      mode: 'TREND',
      trendDirection: 'up',
      lastVolExpansion: 2.0,
      lastMomentumMag: 300,
      transitionCount: 1,
    });
    const summary = det.getSummary();
    assert.ok(summary.includes('mode=TREND'));
    assert.ok(summary.includes('direction=up'));
  });

  it('does not include direction when in HARVEST', () => {
    const det = createRegimeDetector('test', createTestConfig());
    const summary = det.getSummary();
    assert.ok(!summary.includes('direction='));
  });
});

// ============================================================================
// Edge cases and extreme values
// ============================================================================
describe('Edge cases', () => {
  it('handles very large price divergence without error', () => {
    const det = createRegimeDetector('test', createTestConfig());
    const mode = det.classify(createMarketState({
      realizedVol: 5.0,
      volBaseline: 0.1,
      lastPrice: 200000,
      vwap: 100000,
      atr1m: 100,
    }));
    // Should be TREND (massive spike) - volExpansion=50, momentum=100000 >> 200
    assert.equal(mode, 'TREND');
  });

  it('ignores zero ATR until indicators are usable', () => {
    const det = createRegimeDetector('test', createTestConfig());
    // Unusable ATR must leave the current regime untouched.
    const mode = det.classify(createMarketState({
      realizedVol: 0.5,
      volBaseline: 0.5,
      lastPrice: 100500,
      vwap: 100000,
      atr1m: 0,
    }));
    // Even a large momentum reading is ignored until ATR is available.
    assert.equal(mode, 'HARVEST');
  });

  // 8 bps from VWAP against a 10 bps threshold: only the 1.4x amplification
  // (11.2 bps) reaches CAUTION, so each case fails if the imbalance sign flips.
  // Positive imbalance = taker buying.
  for (const [name, lastPrice, tradeImbalance, expected] of /** @type {const} */ ([
    ['taker buying amplifies an up move', 100080, 0.8, 'CAUTION'],
    ['taker selling does not amplify an up move', 100080, -0.8, 'HARVEST'],
    ['taker selling amplifies a down move', 99920, -0.8, 'CAUTION'],
    ['taker buying does not amplify a down move', 99920, 0.8, 'HARVEST'],
  ])) {
    it(name, () => {
      const det = createRegimeDetector('test', createTestConfig({ momentumMult: 1.0 }));
      const mode = det.classify(createMarketState({
        realizedVol: 0.5,
        volBaseline: 0.5,
        lastPrice,
        vwap: 100000,
        tradeImbalance,
        atr1m: 100,
      }));
      assert.equal(mode, expected);
    });
  }
});

// ============================================================================
// Hysteresis: regime stickiness and rapid oscillation prevention
// ============================================================================
describe('Hysteresis behavior', () => {
  it('CAUTION requires vol to contract BELOW volContractionMult to return to HARVEST', () => {
    const config = createTestConfig({
      volExpansionMult: 1.5,
      volContractionMult: 1.0,
    });
    const det = createRegimeDetector('test', config);

    // Move to CAUTION: volExpansion = 1.0/0.5 = 2.0 > 1.5
    det.classify(createMarketState({ realizedVol: 1.0, volBaseline: 0.5 }));
    assert.equal(det.getMode(), 'CAUTION');

    // Vol between contraction and expansion thresholds: 0.55/0.5 = 1.1
    // 1.1 > volContractionMult=1.0 so doesn't meet criteria for return to HARVEST
    // Also need momentum < 50 and vwapDistance < 1.0 to go to HARVEST
    // Even with low momentum and vwap distance, vol must be below 1.0
    const mode = det.classify(createMarketState({
      realizedVol: 0.55,
      volBaseline: 0.5,
      lastPrice: 100000,
      vwap: 100000,
      atr1m: 100,
    }));
    assert.equal(mode, 'CAUTION');
  });

  it('CAUTION -> HARVEST requires ALL three conditions met simultaneously', () => {
    const config = createTestConfig({
      volContractionMult: 1.0,
      momentumMult: 1.0,
    });
    const det = createRegimeDetector('test', config);

    // Move to CAUTION
    det.classify(createMarketState({ realizedVol: 1.0, volBaseline: 0.5 }));
    assert.equal(det.getMode(), 'CAUTION');

    // Vol is contracted but momentum is too high: |100060 - 100000| = 60 > 50
    const mode = det.classify(createMarketState({
      realizedVol: 0.4,
      volBaseline: 0.5,
      lastPrice: 100060,
      vwap: 100000,
      atr1m: 100,
    }));
    assert.equal(mode, 'CAUTION');
  });

  it('multiple transitions are properly counted', () => {
    const det = createRegimeDetector('test', createTestConfig());
    det.forceTransition('CAUTION', 'step1');
    det.forceTransition('TREND', 'step2');
    det.forceTransition('CAUTION', 'step3');
    det.forceTransition('HARVEST', 'step4');
    assert.equal(det.getState().transitionCount, 4);
  });

  it('TREND -> CAUTION resets trendConfirmationCount', () => {
    const det = createRegimeDetector('test', createTestConfig({ trendConfirmationPeriods: 3 }));

    // Force into TREND
    det.forceTransition('TREND', 'test');
    assert.equal(det.getMode(), 'TREND');

    // VWAP distance < 1.0 -> TREND weakens -> CAUTION
    det.classify(createMarketState({
      realizedVol: 0.5,
      volBaseline: 0.5,
      lastPrice: 100050,
      vwap: 100000,
      atr1m: 100,
    }));
    assert.equal(det.getMode(), 'CAUTION');
    assert.equal(det.getState().trendConfirmationCount, 0);
  });
});

// ============================================================================
// Callback behavior
// ============================================================================
describe('onTransition callback', () => {
  it('is called on classify-driven transitions', () => {
    const transitions = [];
    const det = createRegimeDetector('test', createTestConfig(), {
      onTransition: (prev, next, reason) => {
        transitions.push({ prev, next, reason });
      },
    });

    det.classify(createMarketState({
      realizedVol: 1.0,
      volBaseline: 0.5,
    }));

    assert.equal(transitions.length, 1);
    assert.equal(transitions[0].prev, 'HARVEST');
    assert.equal(transitions[0].next, 'CAUTION');
    assert.ok(transitions[0].reason.includes('vol_exp='));
  });

  it('is NOT called when regime stays the same', () => {
    let callCount = 0;
    const det = createRegimeDetector('test', createTestConfig(), {
      onTransition: () => { callCount++; },
    });

    det.classify(createMarketState());
    det.classify(createMarketState());
    det.classify(createMarketState());

    assert.equal(callCount, 0);
  });
});

// ============================================================================
// Regression: momentum thresholds must be scale-invariant across asset
// prices (issue #683 - thresholds were fixed USD amounts, so a BTC-sized
// $100-$250 threshold was unreachable for lower-priced assets like ETH/CRO).
// ============================================================================
describe('Regression - momentum threshold is basis-points, not fixed USD (#683)', () => {
  it('trips CAUTION on the same relative VWAP divergence at BTC, ETH, and CRO price scales', () => {
    const config = createTestConfig();

    for (const price of [100000, 3000, 0.1]) {
      const det = createRegimeDetector('test', config);
      const vwap = price / 1.003;
      const mode = det.classify(createMarketState({
        realizedVol: 0.5,
        volBaseline: 0.5,
        lastPrice: price,
        vwap,
        atr1m: price * 0.0005,
      }));
      assert.equal(mode, 'CAUTION', `expected CAUTION at price=${price}, got ${mode}`);
    }
  });
});

describe('restored regime warmup (#1298)', () => {
  const trending = () => createMarketState({ lastPrice: 100300 });

  it('keeps TREND and forbids entries through and beyond the fresh window', () => {
    for (const periods of [1, 3, 5, 12]) {
      const transitions = [];
      const det = createRegimeDetector('test', createTestConfig({ trendConfirmationPeriods: periods }), {
        onTransition: (...args) => transitions.push(args),
      });
      det.restoreState({ mode: 'TREND', trendConfirmationCount: 0 });
      for (let i = 0; i < periods + 2; i++) {
        assert.equal(det.classify(trending()), 'TREND', `periods=${periods}, reading=${i + 1}`);
        assert.equal(det.allowsEntries(), false);
      }
      assert.deepEqual(transitions, []);
      assert.equal(det.classify(createMarketState()), 'CAUTION', 'real weakening relaxes after warmup');
      assert.equal(transitions.length, 1);
    }
  });

  it('ignores all non-positive or non-finite required inputs without advancing warmup', () => {
    const det = createRegimeDetector('test', createTestConfig());
    det.restoreState({ mode: 'TREND' });
    const before = { ...det.getState() };
    for (const field of ['lastPrice', 'vwap', 'atr1m']) {
      for (const value of [0, -1, NaN, Infinity, -Infinity, undefined, '100']) {
        assert.equal(det.classify(createMarketState({ [field]: value })), 'TREND');
        assert.deepEqual(det.getState(), before);
      }
    }
    assert.equal(det.classify(createMarketState()), 'TREND');
    assert.equal(det.classify(createMarketState()), 'TREND');
    assert.equal(det.classify(createMarketState()), 'CAUTION');
  });

  it('can relax a restored trend after a window longer than ten readings', () => {
    const det = createRegimeDetector('test', createTestConfig({ trendConfirmationPeriods: 12 }));
    det.restoreState({ mode: 'TREND' });
    for (let i = 0; i < 11; i++) assert.equal(det.classify(createMarketState()), 'TREND');
    assert.equal(det.classify(createMarketState()), 'CAUTION');
  });

  it('discards old closure readings and confirmation counts on every restore', () => {
    const det = createRegimeDetector('test', createTestConfig());
    for (let i = 0; i < 10; i++) det.classify(trending());
    for (let restart = 0; restart < 2; restart++) {
      det.restoreState({ mode: 'TREND', trendConfirmationCount: 99 });
      assert.equal(det.classify(createMarketState()), 'TREND');
      assert.equal(det.classify(createMarketState()), 'TREND');
      assert.equal(det.classify(createMarketState()), 'CAUTION');
    }
  });

  it('holds CAUTION relaxation but allows immediate tightening from restored HARVEST', () => {
    const det = createRegimeDetector('test', createTestConfig());
    det.restoreState({ mode: 'CAUTION' });
    const calm = () => createMarketState({ realizedVol: 0.1 });
    assert.equal(det.classify(calm()), 'CAUTION');
    assert.equal(det.classify(calm()), 'CAUTION');
    assert.equal(det.classify(calm()), 'HARVEST');
    for (const market of [createMarketState({ realizedVol: 0.9 }), trending()]) {
      det.restoreState({ mode: 'HARVEST' });
      assert.equal(det.classify(market), 'CAUTION');
    }
    det.restoreState({ mode: 'HARVEST' });
    assert.equal(det.classify(createMarketState({ realizedVol: 2, lastPrice: 101000 })), 'TREND');
  });

  it('allows CAUTION to tighten to TREND and reset ends restore warmup', () => {
    const det = createRegimeDetector('test', createTestConfig());
    det.restoreState({ mode: 'CAUTION' });
    for (let i = 0; i < 5; i++) det.classify(trending());
    assert.equal(det.getMode(), 'TREND');
    det.restoreState({ mode: 'TREND' });
    det.reset();
    det.forceTransition('TREND', 'test');
    assert.equal(det.classify(createMarketState()), 'CAUTION');
  });
});
