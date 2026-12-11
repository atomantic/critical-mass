// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { createTailEventsMonitor } = require('../src/regime/tail-events');

const cfg = (over = {}) => ({
  ...require('../shared/regime-fields.mjs').REGIME_DEFAULTS,
  maxSpreadBps: 100,
  spreadPauseMs: 60000,
  minDepthUsdc: 0,
  depthPauseMs: 60000,
  flashMoveMult: 3,
  flashCooldownMs: 60000,
  ...over,
});

// ---------------------------------------------------------------------------
// Flash-move anchor reset on WS disconnect (issue #211-D)
// ---------------------------------------------------------------------------
describe('checkFlashMove anchor reset on disconnect (issue #211-D)', () => {
  it('would flag a flash move on a large jump against a stale anchor', () => {
    const mon = createTailEventsMonitor('test', cfg());
    // Seed the anchor at a pre-gap price.
    assert.equal(mon.checkFlashMove(50000, 60).isFlash, false, 'first tick just seeds the anchor');
    // A $600 jump vs ATR=60, mult=3 → 10x → flash.
    assert.equal(mon.checkFlashMove(50600, 60).isFlash, true, 'large jump against a live anchor is a flash');
    mon.cleanup(); // clear the flash-cooldown timer so the test process can exit
  });

  it('does NOT fire a flash move on the first tick after resetLastPrice (feed gap)', () => {
    const mon = createTailEventsMonitor('test', cfg());
    mon.checkFlashMove(50000, 60); // seed anchor pre-disconnect
    // WS drops; engine clears the anchor.
    mon.resetLastPrice();
    // First post-reconnect tick drifted $600 during the gap (ordinary market move).
    const result = mon.checkFlashMove(50600, 60);
    assert.equal(result.isFlash, false, 'first post-gap tick must only re-seed, not fire a flash');
    assert.equal(mon.isScalingDisabled().disabled, false, 'no scaling lockout from a gap-induced move');
  });

  it('resumes normal flash detection after the first post-gap tick re-seeds the anchor', () => {
    const mon = createTailEventsMonitor('test', cfg());
    mon.checkFlashMove(50000, 60);
    mon.resetLastPrice();
    mon.checkFlashMove(50600, 60); // re-seed at 50600, no flash
    // A genuine flash relative to the NEW anchor still fires.
    assert.equal(mon.checkFlashMove(51300, 60).isFlash, true, 'real flash vs the re-seeded anchor still fires');
    mon.cleanup(); // clear the flash-cooldown timer so the test process can exit
  });
});

// ---------------------------------------------------------------------------
// Flash-move callbacks (issue #1028): the engine hangs its reactive-entry
// cancel on onFlashMove, so it must fire once per detected flash, before the
// forced CAUTION transition, and never on a sub-threshold tick.
// ---------------------------------------------------------------------------
describe('flash-move callbacks (issue #1028)', () => {
  it('fires onFlashMove then onRegimeTransition once per flash, never for a quiet tick', () => {
    const calls = [];
    const mon = createTailEventsMonitor('test', cfg({ flashMoveMult: 2 }), {
      onFlashMove: (delta, multiple) => calls.push(['flash', delta, multiple]),
      onRegimeTransition: (mode, reason) => calls.push(['transition', mode, reason]),
    });
    mon.processTicker({ price: 100, bid: 99.99, ask: 100.01 }, 1); // seeds the anchor
    mon.processTicker({ price: 101, bid: 100.99, ask: 101.01 }, 1); // 1x ATR — quiet
    assert.deepEqual(calls, []);

    const result = mon.processTicker({ price: 90, bid: 89.99, ask: 90.01 }, 1); // 11x ATR
    assert.equal(result.isFlashMove, true);
    assert.deepEqual(calls, [['flash', 11, 11], ['transition', 'CAUTION', 'flash_move']]);
    mon.cleanup();
  });
});

// ---------------------------------------------------------------------------
// Flash-move window (issue #2914): moves are measured across the last 60 s,
// not between consecutive ticker messages.
// ---------------------------------------------------------------------------
describe('flash-move window (issue #2914)', () => {
  const ATR = 10;
  const make = () => {
    const flashes = [];
    const mon = createTailEventsMonitor('test', cfg(), { onFlashMove: (d, m) => flashes.push([d, m]) });
    return { mon, flashes };
  };

  it('flashes exactly once for 50 same-direction ticks of 0.2x ATR within 10 s', () => {
    const { mon, flashes } = make();
    const t0 = 1_000_000;
    mon.checkFlashMove(1000, ATR, t0);
    for (let i = 1; i <= 50; i++) mon.checkFlashMove(1000 - i * 0.2 * ATR, ATR, t0 + i * 200);
    assert.equal(flashes.length, 1);
    mon.cleanup();
  });

  it('still flashes on a single 4x ATR tick', () => {
    const { mon, flashes } = make();
    mon.checkFlashMove(1000, ATR, 1_000_000);
    assert.equal(mon.checkFlashMove(1000 + 4 * ATR, ATR, 1_000_100).isFlash, true);
    assert.equal(flashes.length, 1);
    mon.cleanup();
  });

  it('does not flash when the same cumulative move is spread over 10 minutes', () => {
    const { mon, flashes } = make();
    const t0 = 1_000_000;
    for (let i = 0; i <= 50; i++) mon.checkFlashMove(1000 - i * 0.2 * ATR, ATR, t0 + i * 12_000);
    assert.equal(flashes.length, 0);
    mon.cleanup();
  });

  it('never flashes on the first tick after resetLastPrice', () => {
    const { mon, flashes } = make();
    mon.checkFlashMove(1000, ATR, 1_000_000);
    mon.resetLastPrice();
    assert.equal(mon.checkFlashMove(1000 + 10 * ATR, ATR, 1_000_100).isFlash, false);
    assert.equal(flashes.length, 0);
    mon.cleanup();
  });

  it('can flash again once the window calms down', () => {
    const { mon, flashes } = make();
    mon.checkFlashMove(1000, ATR, 1_000_000);
    mon.checkFlashMove(1000 + 4 * ATR, ATR, 1_000_100);
    mon.checkFlashMove(1000 + 4 * ATR, ATR, 1_000_000 + 120_000); // old ticks aged out
    mon.checkFlashMove(1000 + 9 * ATR, ATR, 1_000_000 + 120_100);
    assert.equal(flashes.length, 2);
    mon.cleanup();
  });
});
