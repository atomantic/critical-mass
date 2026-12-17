const test = require('node:test');
const assert = require('node:assert/strict');
const {
  computeUsedCash, pacedMultiplier, ladderShare, boostLimitedMult,
  uptrendMacroMult, intervalStretch, stretchedInterval, pacedEntryRequest,
} = require('../src/regime/cash-pacing');

test('computeUsedCash takes the larger of cap use and spendable shortfall', () => {
  assert.equal(computeUsedCash({ cap: 1000, allocated: 400, spendable: 500, restingHolds: 100 }), 0.4);
  assert.equal(computeUsedCash({ cap: 1000, allocated: 400, spendable: 200, restingHolds: 0 }), 0.8);
});

test('computeUsedCash never reads missing data as 0% used', () => {
  assert.equal(computeUsedCash({ cap: 1000, allocated: 400, spendable: null, restingHolds: 0 }), 0.4);
  assert.equal(computeUsedCash({ cap: 1000, allocated: 400, spendable: undefined, restingHolds: 0 }), 0.4);
  assert.equal(computeUsedCash({ cap: 1000, allocated: 400, spendable: NaN, restingHolds: 0 }), 0.4);
  for (const cap of [0, -5, NaN, Infinity]) {
    assert.equal(computeUsedCash({ cap, allocated: 0, spendable: 0, restingHolds: 0 }), 1);
  }
});

test('computeUsedCash clamps to 0..1', () => {
  assert.equal(computeUsedCash({ cap: 1000, allocated: 1200, spendable: 50, restingHolds: 0 }), 1);
  assert.equal(computeUsedCash({ cap: 1000, allocated: 0, spendable: 5000, restingHolds: 0 }), 0);
});

test('pacedMultiplier follows the level curve', () => {
  assert.equal(pacedMultiplier('conservative', 0.75), 0.125);
  assert.equal(pacedMultiplier('moderate', 0.75), 0.25);
  assert.equal(pacedMultiplier(null, 0.75), 0.25);
  assert.equal(pacedMultiplier(/** @type {any} */ ('bogus'), 0.75), 0.25);
  assert.equal(pacedMultiplier('aggressive', 0.99), 1);
  assert.equal(pacedMultiplier('maximum', 0.99), 1);
  assert.equal(pacedMultiplier('conservative', 0), 1);
  assert.equal(pacedMultiplier('moderate', 1), 0);
});

test('ladderShare per level, unknown uses moderate', () => {
  assert.equal(ladderShare('conservative'), 0.25);
  assert.equal(ladderShare('moderate'), 0.4);
  assert.equal(ladderShare(null), 0.4);
  assert.equal(ladderShare('aggressive'), 1);
  assert.equal(ladderShare('maximum'), 1);
});

test('uptrendMacroMult lifts only MARKUP values between 0 and 1', () => {
  assert.equal(uptrendMacroMult('MARKUP', 0.7), 1);
  assert.equal(uptrendMacroMult('MARKUP', 1.2), 1.2);
  assert.equal(uptrendMacroMult('MARKUP', 0), 0);
  assert.equal(uptrendMacroMult('DECLINE', 0.4), 0.4);
  assert.equal(uptrendMacroMult('RANGING', 0.7), 0.7);
});

test('boostLimitedMult caps the product at 1 and never raises', () => {
  assert.equal(boostLimitedMult(1.3, 2), 0.5);
  assert.equal(boostLimitedMult(0.4, 1), 0.4);
  assert.equal(boostLimitedMult(0, 3), 0);
  assert.equal(boostLimitedMult(1.3, 1), 1);
  assert.equal(boostLimitedMult(1.3, 0.5), 1.3);
});

test('intervalStretch scales by minimum over desired', () => {
  assert.equal(intervalStretch(5, 25), 5);
  assert.equal(intervalStretch(50, 25), 1);
  assert.equal(intervalStretch(0, 25), Infinity);
  assert.equal(intervalStretch(-1, 25), Infinity);
});

test('stretchedInterval caps at the larger of 24h and the configured wait', () => {
  assert.equal(stretchedInterval(180000, 5), 900000);
  assert.equal(stretchedInterval(3600000, 100), 86400000);
  assert.equal(stretchedInterval(172800000, 5), 172800000);
  assert.equal(stretchedInterval(180000, Infinity), 86400000);
  assert.equal(stretchedInterval(0, Infinity), 0);
});

test('computeUsedCash treats a non-finite allocated as fully used', () => {
  for (const allocated of [undefined, null, NaN, Infinity]) {
    assert.equal(computeUsedCash({ cap: 1000, allocated: /** @type {any} */ (allocated), spendable: null, restingHolds: 0 }), 1);
    assert.equal(computeUsedCash({ cap: 1000, allocated: /** @type {any} */ (allocated), spendable: 900, restingHolds: 0 }), 1);
  }
});

test('computeUsedCash counts a non-finite restingHolds as 0', () => {
  for (const restingHolds of [NaN, Infinity, undefined]) {
    assert.equal(computeUsedCash({ cap: 1000, allocated: 400, spendable: 200, restingHolds: /** @type {any} */ (restingHolds) }), 0.8);
  }
});

test('pacedMultiplier treats a non-finite used as fully used', () => {
  for (const used of [NaN, Infinity, undefined]) {
    const u = /** @type {any} */ (used);
    assert.equal(pacedMultiplier('conservative', u), 0);
    assert.equal(pacedMultiplier('moderate', u), 0);
    assert.equal(pacedMultiplier(null, u), 0);
    assert.equal(pacedMultiplier('aggressive', u), 1);
    assert.equal(pacedMultiplier('maximum', u), 1);
  }
});

test('pacedEntryRequest applies the pace multiplier while the paced size stays above the minimum', () => {
  assert.deepEqual(pacedEntryRequest({ sizeUsdc: 100, sizeMult: 1.2, paceMult: 0.5, minSize: 5 }),
    { request: { sizeUsdc: 100, sizeMult: 0.6 }, stretch: 1 });
  assert.deepEqual(pacedEntryRequest({ sizeUsdc: 100, sizeMult: 1, paceMult: 1, minSize: 5 }),
    { request: { sizeUsdc: 100, sizeMult: 1 }, stretch: 1 });
});

test('pacedEntryRequest raises a paced size below the minimum and stretches only the pacing part', () => {
  // 50 x 0.04 = 2 < 5: buy the minimum, wait 5 / 2 = 2.5x longer.
  assert.deepEqual(pacedEntryRequest({ sizeUsdc: 50, sizeMult: 1, paceMult: 0.04, minSize: 5 }),
    { request: { sizeUsdc: 5, sizeMult: 1 }, stretch: 2.5 });
  // Already 4 < 5 without pacing: only the extra 4 / 2 = 2x counts.
  assert.deepEqual(pacedEntryRequest({ sizeUsdc: 4, sizeMult: 1, paceMult: 0.5, minSize: 5 }),
    { request: { sizeUsdc: 5, sizeMult: 1 }, stretch: 2 });
});

test('pacedEntryRequest keeps a size that rounds to nothing without pacing at nothing', () => {
  assert.deepEqual(pacedEntryRequest({ sizeUsdc: 50, sizeMult: 0, paceMult: 0.5, minSize: 5 }),
    { request: { sizeUsdc: 50, sizeMult: 0 }, stretch: 1 });
});

test('the stretch helpers never stretch on a non-finite input', () => {
  for (const bad of [NaN, undefined, null]) {
    const n = /** @type {any} */ (bad);
    assert.equal(intervalStretch(n, 25), 1);
    assert.equal(intervalStretch(5, n), 1);
    assert.equal(stretchedInterval(180000, n), 180000);
  }
  assert.equal(intervalStretch(Infinity, 25), 1);
  assert.equal(intervalStretch(5, Infinity), 1);
  assert.equal(intervalStretch(-Infinity, 25), 1);
});

test('boostLimitedMult x the factor never exceeds 1 through rounding', () => {
  for (let i = 1; i <= 20000; i++) {
    const factor = 1 + i / 7919;
    assert.ok(boostLimitedMult(1.3, factor) * factor <= 1, String(factor));
  }
});
