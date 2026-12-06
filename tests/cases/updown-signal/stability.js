// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  createStabilityState,
  stabilizeSignal,
  preventTickCreatedSignal,
  clampScoreToExistingType,
  MIN_ENTER_MS,
  MIN_EXIT_MS,
  EXIT_BUY_SCORE,
  EXIT_SELL_SCORE,
} = require('../../../src/updown/signal-stability');
const { computeTrendFilter, scoreToSignalDynamic } = require('../../../src/updown/signal-engine');

const T0 = 1_000_000;

const step = (rawType, score, state, now) =>
  stabilizeSignal({ rawType, score, now }, state);

describe('stabilizeSignal — 5s BUY chatter does not publish', () => {
  it('stays HOLD while score kisses 15 every 5 seconds', () => {
    let state = createStabilityState();
    // Today's live pattern: 14.6 HOLD / 15.3 BUY / 14.6 HOLD / 15.1 BUY …
    const ticks = [
      ['NEUTRAL', 14.6],
      ['BUY', 15.3],
      ['NEUTRAL', 14.6],
      ['BUY', 15.1],
      ['NEUTRAL', 14.9],
      ['BUY', 15.8],
      ['NEUTRAL', 14.7],
    ];
    ticks.forEach(([raw, score], i) => {
      const out = step(raw, score, state, T0 + i * 5_000);
      state = out.state;
      assert.equal(out.type, 'NEUTRAL', `tick ${i} (${raw} ${score}) must stay HOLD`);
    });
  });

  it('publishes BUY only after raw BUY persists for MIN_ENTER_MS', () => {
    let state = createStabilityState();
    const first = step('BUY', 16.5, state, T0);
    state = first.state;
    assert.equal(first.type, 'NEUTRAL', 'first 5s BUY is pending, not published');

    const tooSoon = step('BUY', 16.8, state, T0 + MIN_ENTER_MS - 1);
    state = tooSoon.state;
    assert.equal(tooSoon.type, 'NEUTRAL');

    const confirmed = step('BUY', 17.2, state, T0 + MIN_ENTER_MS);
    assert.equal(confirmed.type, 'BUY');
  });

  it('resets the pending BUY timer if a NEUTRAL tick interrupts', () => {
    let state = createStabilityState();
    state = step('BUY', 16.5, state, T0).state;
    state = step('NEUTRAL', 14.9, state, T0 + 10_000).state;
    const again = step('BUY', 16.4, state, T0 + 15_000);
    assert.equal(again.type, 'NEUTRAL', 'timer must restart after the interrupt');
    const stillPending = step('BUY', 16.6, again.state, T0 + 15_000 + MIN_ENTER_MS - 1);
    assert.equal(stillPending.type, 'NEUTRAL');
    const confirmed = step('BUY', 16.7, stillPending.state, T0 + 15_000 + MIN_ENTER_MS);
    assert.equal(confirmed.type, 'BUY');
  });
});

describe('stabilizeSignal — hysteresis keeps a real BUY clip', () => {
  it('stays BUY through 14.x fade until score drops below EXIT_BUY_SCORE or NEUTRAL persists', () => {
    let state = createStabilityState();
    // Confirm the clip
    state = step('BUY', 16.5, state, T0).state;
    const live = step('BUY', 18.0, state, T0 + MIN_ENTER_MS);
    state = live.state;
    assert.equal(live.type, 'BUY');

    // 5s kisses back through 15 — must NOT drop to HOLD
    for (let i = 1; i <= 4; i++) {
      const raw = i % 2 === 0 ? 'NEUTRAL' : 'BUY';
      const score = raw === 'BUY' ? 15.2 : 14.7;
      const out = step(raw, score, state, T0 + MIN_ENTER_MS + i * 5_000);
      state = out.state;
      assert.equal(out.type, 'BUY', `fade tick ${i} must keep BUY`);
    }
  });

  it('drops to HOLD immediately when score collapses below EXIT_BUY_SCORE', () => {
    let state = createStabilityState();
    state = step('BUY', 18, state, T0).state;
    state = step('BUY', 20, state, T0 + MIN_ENTER_MS).state;
    const dumped = step('NEUTRAL', EXIT_BUY_SCORE - 0.5, state, T0 + MIN_ENTER_MS + 5_000);
    assert.equal(dumped.type, 'NEUTRAL');
  });

  it('drops to HOLD after NEUTRAL persists for MIN_ENTER_MS even if score is still 13–14', () => {
    let state = createStabilityState();
    state = step('BUY', 18, state, T0).state;
    state = step('BUY', 19, state, T0 + MIN_ENTER_MS).state;
    const t = T0 + MIN_ENTER_MS + 5_000;
    state = step('NEUTRAL', 13.5, state, t).state;
    const still = step('NEUTRAL', 13.2, state, t + MIN_ENTER_MS - 1);
    assert.equal(still.type, 'BUY');
    const gone = step('NEUTRAL', 13.1, still.state, t + MIN_ENTER_MS);
    assert.equal(gone.type, 'NEUTRAL');
  });
});

describe('stabilizeSignal — SELL/EXIT persistence (not 5s flicker)', () => {
  it('does not publish a 5s SELL at -20', () => {
    let state = createStabilityState();
    const flash = step('SELL', -20, state, T0);
    assert.equal(flash.type, 'NEUTRAL');
    const back = step('NEUTRAL', -10, flash.state, T0 + 5_000);
    assert.equal(back.type, 'NEUTRAL');
  });

  it('publishes SELL after raw SELL persists for MIN_EXIT_MS (faster than BUY confirm)', () => {
    let state = createStabilityState();
    state = step('SELL', -18, state, T0).state;
    const tooSoon = step('SELL', -19, state, T0 + MIN_EXIT_MS - 1);
    assert.equal(tooSoon.type, 'NEUTRAL');
    const confirmed = step('SELL', -19, tooSoon.state, T0 + MIN_EXIT_MS);
    assert.equal(confirmed.type, 'SELL');
  });

  it('holds SELL until the opposite BUY has persisted for the entry window', () => {
    const sell = step('SELL', -20, createStabilityState(), T0);
    const held = step('SELL', -20, sell.state, T0 + MIN_EXIT_MS);
    const start = T0 + MIN_EXIT_MS + 5_000;
    const pending = step('BUY', 20, held.state, start);
    assert.equal(pending.type, 'SELL');
    assert.equal(pending.state.pendingType, 'BUY');
    const early = step('BUY', 20, pending.state, start + MIN_ENTER_MS - 1);
    assert.equal(early.type, 'SELL');
    assert.equal(step('BUY', 20, early.state, start + MIN_ENTER_MS).type, 'BUY');
    assert.equal(step('NEUTRAL', EXIT_SELL_SCORE + 1, pending.state, start + 5_000).type, 'NEUTRAL');
  });

  it('keeps SELL at the exit score until NEUTRAL persists for MIN_EXIT_MS', () => {
    const state = { ...createStabilityState(), publishedType: 'STRONG_SELL', publishedAt: T0 };
    const start = T0 + 5_000;
    const pending = step('NEUTRAL', EXIT_SELL_SCORE, state, start);
    assert.deepEqual(pending.state, { ...state, pendingType: 'NEUTRAL', pendingSince: start });
    const early = step('NEUTRAL', EXIT_SELL_SCORE, pending.state, start + MIN_EXIT_MS - 1);
    assert.deepEqual(early, pending);
    const confirmed = step('NEUTRAL', EXIT_SELL_SCORE, early.state, start + MIN_EXIT_MS);
    assert.deepEqual(confirmed, {
      type: 'NEUTRAL',
      state: { ...createStabilityState(), publishedAt: start + MIN_EXIT_MS },
    });
  });

  it('keeps NO_TRADE_ZONE published while a directional signal is pending confirmation', () => {
    const zoned = step('NO_TRADE_ZONE', 20, createStabilityState(), T0);
    const pendingBuy = step('BUY', 20, zoned.state, T0 + 5_000);
    assert.deepEqual(pendingBuy, {
      type: 'NO_TRADE_ZONE',
      state: { publishedType: 'NO_TRADE_ZONE', publishedAt: T0, pendingType: 'BUY', pendingSince: T0 + 5_000 },
    });
    assert.equal(step('BUY', 20, pendingBuy.state, T0 + 5_000 + MIN_ENTER_MS).type, 'BUY');

    const pendingSell = step('SELL', -20, zoned.state, T0 + 5_000);
    assert.deepEqual(pendingSell, {
      type: 'NO_TRADE_ZONE',
      state: { publishedType: 'NO_TRADE_ZONE', publishedAt: T0, pendingType: 'SELL', pendingSince: T0 + 5_000 },
    });
    assert.equal(step('SELL', -20, pendingSell.state, T0 + 5_000 + MIN_EXIT_MS).type, 'SELL');
    assert.equal(step('NEUTRAL', 0, zoned.state, T0 + 5_000).type, 'NEUTRAL');
  });

  it('publishes STRONG_SELL immediately while requiring MIN_ENTER_MS for STRONG_BUY from flat (#2819)', () => {
    const sell = step('STRONG_SELL', -35, createStabilityState(), T0);
    assert.equal(sell.type, 'STRONG_SELL');

    // A single 5s STRONG_BUY spike from flat must not bypass MIN_ENTER_MS.
    const spike = step('STRONG_BUY', 32, createStabilityState(), T0);
    assert.equal(spike.type, 'NEUTRAL');
    assert.equal(spike.state.pendingType, 'BUY');
    const faded = step('NEUTRAL', 10, spike.state, T0 + 5_000);
    assert.equal(faded.type, 'NEUTRAL');
    assert.equal(faded.state.pendingType, null);

    // Persisting across MIN_ENTER_MS (even mixing BUY and STRONG_BUY) confirms STRONG_BUY.
    const s1 = step('STRONG_BUY', 35, createStabilityState(), T0);
    const s2 = step('BUY', 22, s1.state, T0 + MIN_ENTER_MS - 1);
    assert.equal(s2.type, 'NEUTRAL');
    const confirmed = step('STRONG_BUY', 34, s2.state, T0 + MIN_ENTER_MS);
    assert.equal(confirmed.type, 'STRONG_BUY');

    // Already-confirmed BUY upgrades to STRONG_BUY immediately.
    const buyState = { publishedType: 'BUY', publishedAt: T0, pendingType: null, pendingSince: 0 };
    const upgraded = step('STRONG_BUY', 34, buyState, T0 + 5_000);
    assert.equal(upgraded.type, 'STRONG_BUY');

    // STRONG_BUY from SELL or NO_TRADE_ZONE also requires MIN_ENTER_MS.
    const sellState = { publishedType: 'SELL', publishedAt: T0, pendingType: null, pendingSince: 0 };
    assert.equal(step('STRONG_BUY', 35, sellState, T0 + 5_000).type, 'SELL');
    const ntzState = { publishedType: 'NO_TRADE_ZONE', publishedAt: T0, pendingType: null, pendingSince: 0 };
    assert.equal(step('STRONG_BUY', 35, ntzState, T0 + 5_000).type, 'NO_TRADE_ZONE');
  });

  it('exits BUY immediately without lingering 60s when trendGate closes (#2819)', () => {
    const buyState = { publishedType: 'BUY', publishedAt: T0, pendingType: null, pendingSince: 0 };
    // Score is still >= EXIT_BUY_SCORE (18 >= 12), but applyUpOnlyGate turned BUY -> NEUTRAL
    // because trendGate closed: must exit immediately instead of waiting MIN_ENTER_MS.
    const closed = stabilizeSignal(
      { rawType: 'NEUTRAL', score: 18, now: T0 + 5_000, trendGateOpen: false },
      buyState,
    );
    assert.equal(closed.type, 'NEUTRAL');
    assert.equal(closed.state.publishedType, 'NEUTRAL');
    assert.equal(closed.state.pendingType, null);

    // Same when publishedType is STRONG_BUY.
    const strongBuyState = { publishedType: 'STRONG_BUY', publishedAt: T0, pendingType: null, pendingSince: 0 };
    const closedStrong = stabilizeSignal(
      { rawType: 'NEUTRAL', score: 34, now: T0 + 5_000, trendGateOpen: false },
      strongBuyState,
    );
    assert.equal(closedStrong.type, 'NEUTRAL');
  });

  it('from a held BUY, a persisted SELL becomes EXIT-eligible SELL', () => {
    let state = createStabilityState();
    state = step('BUY', 18, state, T0).state;
    state = step('BUY', 18, state, T0 + MIN_ENTER_MS).state;
    const t = T0 + MIN_ENTER_MS + 5_000;
    state = step('SELL', -16.5, state, t).state;
    const out = step('SELL', -17, state, t + MIN_EXIT_MS);
    assert.equal(out.type, 'SELL');
  });
});

describe('stabilizeSignal — NO_TRADE_ZONE passes through', () => {
  it('publishes NO_TRADE_ZONE immediately', () => {
    const out = step('NO_TRADE_ZONE', 20, createStabilityState(), T0);
    assert.equal(out.type, 'NO_TRADE_ZONE');
  });
});

describe('preventTickCreatedSignal', () => {
  it('does not let tick-momentum promote NEUTRAL to BUY or SELL', () => {
    assert.equal(preventTickCreatedSignal('NEUTRAL', 'BUY'), 'NEUTRAL');
    assert.equal(preventTickCreatedSignal('NEUTRAL', 'STRONG_BUY'), 'NEUTRAL');
    assert.equal(preventTickCreatedSignal('NEUTRAL', 'SELL'), 'NEUTRAL');
    assert.equal(preventTickCreatedSignal('NEUTRAL', 'STRONG_SELL'), 'NEUTRAL');
    assert.equal(preventTickCreatedSignal('NO_TRADE_ZONE', 'NEUTRAL'), 'NO_TRADE_ZONE');
    assert.equal(preventTickCreatedSignal('NO_TRADE_ZONE', 'BUY'), 'NO_TRADE_ZONE');
  });

  it('allows tick-momentum to amplify an already-directional type', () => {
    assert.equal(preventTickCreatedSignal('BUY', 'STRONG_BUY'), 'STRONG_BUY');
    assert.equal(preventTickCreatedSignal('SELL', 'STRONG_SELL'), 'STRONG_SELL');
    assert.equal(preventTickCreatedSignal('BUY', 'BUY'), 'BUY');
  });

  it('does not let tick-momentum cancel a published BUY into HOLD', () => {
    // Type changes from stability, not from a 1s tick boost/damp.
    assert.equal(preventTickCreatedSignal('BUY', 'NEUTRAL'), 'BUY');
    assert.equal(preventTickCreatedSignal('SELL', 'NEUTRAL'), 'SELL');
  });

  it('refuses BUY <-> SELL flips so ticks cannot bypass stabilizer hysteresis', () => {
    assert.equal(preventTickCreatedSignal('BUY', 'SELL'), 'BUY');
    assert.equal(preventTickCreatedSignal('SELL', 'BUY'), 'SELL');
    assert.equal(preventTickCreatedSignal('SELL', 'STRONG_BUY'), 'SELL');
    assert.equal(preventTickCreatedSignal('STRONG_BUY', 'STRONG_SELL'), 'STRONG_BUY');
  });
});

describe('clampScoreToExistingType', () => {
  it('caps a boosted NEUTRAL score so it cannot cross the BUY threshold', () => {
    const atrRatio = 1;
    const raw = 14.5;
    const boosted = 16.2;
    const clamped = clampScoreToExistingType('NEUTRAL', raw, boosted, atrRatio);
    const stillNeutral = scoreToSignalDynamic(clamped, atrRatio);
    assert.equal(stillNeutral, 'NEUTRAL');
    assert.ok(clamped <= 15, `clamped ${clamped} must stay at or under the BUY line`);
  });

  it('shares inclusive neutral edges with classification across ATR regimes', () => {
    const cases = [
      [-0.7, 29, 46],
      [0, 22, 38],
      [0.35, 18.5, 34],
      [0.7, 15, 30],
      [1.5, 15, 30],
      [2.25, 13.5, 27.5],
      [3, 12, 25],
      [Infinity, 12, 25],
      [NaN, 15, 30],
    ];
    for (const [ratio, neutral, strong] of cases) {
      const positive = clampScoreToExistingType('NEUTRAL', 0, 100, ratio);
      const negative = clampScoreToExistingType('NEUTRAL', 0, -100, ratio);
      assert.equal(positive, neutral);
      assert.equal(negative, -neutral);
      assert.equal(scoreToSignalDynamic(positive, ratio), 'NEUTRAL');
      assert.equal(scoreToSignalDynamic(negative, ratio), 'NEUTRAL');
      assert.equal(scoreToSignalDynamic(positive + 0.01, ratio), 'BUY');
      assert.equal(scoreToSignalDynamic(negative - 0.01, ratio), 'SELL');
      assert.equal(scoreToSignalDynamic(strong, ratio), 'BUY');
      assert.equal(scoreToSignalDynamic(-strong, ratio), 'SELL');
      assert.equal(scoreToSignalDynamic(strong + 0.01, ratio), 'STRONG_BUY');
      assert.equal(scoreToSignalDynamic(-strong - 0.01, ratio), 'STRONG_SELL');
    }
  });

  it('does not cap a score that was already BUY', () => {
    assert.equal(clampScoreToExistingType('BUY', 16, 20, 1), 20);
  });
});

describe('createSignalEngine stability snapshot survives a restart', () => {
  it('restores a published BUY so a score-14 tick does not drop to HOLD', () => {
    const { createSignalEngine } = require('../../../src/updown/signal-engine');
    const engine = createSignalEngine({ getCandles: () => [] });
    engine.setStabilityState({
      publishedType: 'BUY',
      publishedAt: 1,
      pendingType: null,
      pendingSince: 0,
    });
    const snap = engine.getStabilityState();
    assert.equal(snap.publishedType, 'BUY');
    // Direct stabilize: restored BUY + raw NEUTRAL at 14 stays BUY (above 12, pending HOLD).
    const out = stabilizeSignal(
      { rawType: 'NEUTRAL', score: 14, now: 1 + 5_000 },
      engine.getStabilityState(),
    );
    assert.equal(out.type, 'BUY');
  });

  it('exits an already-published BUY on the first tick after trendGate closes (#2819)', () => {
    const { createSignalEngine } = require('../../../src/updown/signal-engine');
    const makeCandles = (n, start, step, tfMs) => {
      const out = [];
      let p = start;
      for (let i = 0; i < n; i++) {
        p += step;
        out.push({ open: p, high: p + 10, low: p - 10, close: p, volume: 100, timestamp: i * tfMs });
      }
      return out;
    };
    // 1h EMA bullish, but 15m/1h MACD+OBV bearish closes trendGate while 1m/3m/5m oversold dips keep score >= 12.
    const hourly = [
      ...makeCandles(195, 50_000, 120, 3_600_000),
      ...makeCandles(25, 73_400, -100, 3_600_000).map((c, i) => ({ ...c, timestamp: (195 + i) * 3_600_000 })),
    ];
    const fifteen = makeCandles(80, 72_000, -15, 900_000);
    const dip = (tfMs) => [
      ...makeCandles(40, 70_000, 10, tfMs),
      ...makeCandles(15, 70_400, -120, tfMs).map((c, i) => ({ ...c, timestamp: (40 + i) * tfMs })),
    ];
    let now = T0;
    const engine = createSignalEngine({
      getCandles: (tf) => {
        if (tf === '1h') return hourly;
        if (tf === '15m') return fifteen;
        if (tf === '5m') return dip(300_000);
        if (tf === '3m') return dip(180_000);
        if (tf === '1m') return dip(60_000);
        return [];
      },
    }, { now: () => now });
    engine.setStabilityState({ publishedType: 'BUY', publishedAt: T0 - 120_000, pendingType: null, pendingSince: 0 });
    const result = engine.computeSignals();
    assert.equal(result.trendGate.open, false);
    assert.ok(result.score >= EXIT_BUY_SCORE, `expected score >= ${EXIT_BUY_SCORE}, got ${result.score}`);
    assert.equal(result.type, 'NEUTRAL', 'closed trendGate must exit BUY immediately even when score >= EXIT_BUY_SCORE');

    // Also verify immediate exit from BUY when trendGate is closed and rawType is SELL (pending SELL from NEUTRAL).
    const sellOut = stabilizeSignal(
      { rawType: 'SELL', score: -20, now: T0 + 5_000, trendGateOpen: false },
      { publishedType: 'BUY', publishedAt: T0 - 120_000, pendingType: null, pendingSince: 0 },
    );
    assert.equal(sellOut.type, 'NEUTRAL');
    assert.equal(sellOut.state.pendingType, 'SELL');
  });
});

describe('computeTrendFilter with 199 1h candles (in-progress hour missing)', () => {
  const makeHourly = (n, start, step) => {
    const out = [];
    let p = start;
    for (let i = 0; i < n; i++) {
      p += step;
      out.push({ open: p, high: p + 1, low: p - 1, close: p, volume: 10, timestamp: i * 3_600_000 });
    }
    return out;
  };

  it('does not return FLAT/ema=0 on 199 steadily-rising 1h candles', () => {
    const candles = makeHourly(199, 50_000, 80);
    const trend = computeTrendFilter(candles);
    assert.notEqual(trend.ema50, 0);
    assert.notEqual(trend.ema200, 0);
    assert.equal(trend.trendBias, 'bullish');
  });

  it('still returns FLAT when there is nowhere near enough history', () => {
    const trend = computeTrendFilter(makeHourly(50, 50_000, 80));
    assert.equal(trend.trendBias, 'neutral');
    assert.equal(trend.ema50, 0);
    assert.equal(trend.ema200, 0);
  });
});
