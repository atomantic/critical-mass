// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  expectedRecoveryLevels, hasLevels, isStranded, pickFromScratch, trackTarget, isWithinStep, isRetargetStep,
  planRecoveryTp, decideRecoveryAction, reshapeRecovery, markReshaped, pickCollapseGroup,
  handBackRecoveryBodies, computeDailyRecoveryEmas,
} = require('../src/regime/recovery-targets');
const { calculateEMA } = require('../src/regime/volatility-utils');

/** @param {number} a @param {number} b */
const approx = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} ≈ ${b}`);

const LEVELS = { ema200h: 56500, ema20d: 58700, ema50d: 66400, asOf: 1 };
const ALL = /** @type {const} */ (['ema200h', 'ema20d', 'ema50d']);
/** @param {Partial<import('../src/regime/recovery-targets').RecoveryState>} [over]
 * @returns {import('../src/regime/recovery-targets').RecoveryState}
 */
const rec = (over = {}) => ({ source: 'ema200h', targetPrice: 56500, strandedAt: 10, updatedAt: 10, ...over });

describe('stranding', () => {
  it('needs the price at least strandedPct under cost', () => {
    assert.equal(isStranded({ avgPrice: 49675, lastPrice: 44000, strandedPct: 10 }), true);
    assert.equal(isStranded({ avgPrice: 49675, lastPrice: 44800, strandedPct: 10 }), false);
    assert.equal(isStranded({ avgPrice: 50000, lastPrice: 45000, strandedPct: 10 }), true);
  });
  it('never strands without a price or a cost', () => {
    assert.equal(isStranded({ avgPrice: 49675, lastPrice: 0, strandedPct: 10 }), false);
    assert.equal(isStranded({ avgPrice: 0, lastPrice: 44000, strandedPct: 10 }), false);
  });
  it('expects the daily levels only with the long-term store on', () => {
    assert.deepEqual(expectedRecoveryLevels({}), ALL);
    assert.deepEqual(expectedRecoveryLevels({ longTermBiasEnabled: false }), ['ema200h']);
    assert.equal(hasLevels({ ...LEVELS, ema20d: null }, ALL), false);
    assert.equal(hasLevels({ ...LEVELS, ema20d: null }, ['ema200h']), true);
  });
});

describe('from-scratch target', () => {
  it('takes the lowest level at or above the floor', () => {
    assert.deepEqual(pickFromScratch(LEVELS, 64900), { source: 'ema50d', targetPrice: 66400 });
    assert.deepEqual(pickFromScratch(LEVELS, 51600), { source: 'ema200h', targetPrice: 56500 });
  });
  it('falls back to the floor and skips unavailable levels', () => {
    assert.deepEqual(pickFromScratch(LEVELS, 67000), { source: 'floor', targetPrice: 67000 });
    assert.deepEqual(pickFromScratch({ ...LEVELS, ema200h: null }, 51600), { source: 'ema20d', targetPrice: 58700 });
  });
});

describe('tracking', () => {
  it('follows its level down, with full or partial levels', () => {
    assert.deepEqual(trackTarget({ recovery: rec(), levels: { ema200h: 55000, ema20d: 58000, ema50d: 66000 }, floor: 51600 }),
      { source: 'ema200h', targetPrice: 55000 });
    assert.deepEqual(trackTarget({ recovery: rec(), levels: { ema200h: 55000, ema20d: null, ema50d: null }, floor: 51600 }),
      { source: 'ema200h', targetPrice: 55000 });
  });
  it('never rises', () => {
    assert.deepEqual(trackTarget({ recovery: rec(), levels: { ema200h: 57500, ema20d: 58000, ema50d: 66000 }, floor: 51600 }),
      { source: 'ema200h', targetPrice: 56500 });
  });
  it('parks at the floor when its level sinks below it', () => {
    assert.deepEqual(trackTarget({ recovery: rec(), levels: { ema200h: 50000, ema20d: 58000, ema50d: 66000 }, floor: 51600 }),
      { source: 'floor', targetPrice: 51600 });
    // Even when targetPrice already sits exactly on the floor, sinking below it still transitions to 'floor'.
    assert.deepEqual(trackTarget({ recovery: rec({ targetPrice: 51600 }), levels: { ema200h: 50000, ema20d: 58000, ema50d: 66000 }, floor: 51600 }),
      { source: 'floor', targetPrice: 51600 });
  });
  it('switches to a lower level that clears the floor', () => {
    const recovery = rec({ source: 'ema50d', targetPrice: 66400 });
    assert.deepEqual(trackTarget({ recovery, levels: { ema200h: 65200, ema20d: 58700, ema50d: 66300 }, floor: 64900 }),
      { source: 'ema200h', targetPrice: 65200 });
  });
  it('holds when its source level is unavailable', () => {
    const recovery = rec({ source: 'ema50d', targetPrice: 66400 });
    assert.deepEqual(trackTarget({ recovery, levels: { ema200h: null, ema20d: null, ema50d: null }, floor: 64900 }),
      { source: 'ema50d', targetPrice: 66400 });
  });
  it('clamps to a floor that rose above the target', () => {
    assert.deepEqual(trackTarget({ recovery: rec({ targetPrice: 51500 }), levels: { ema200h: null, ema20d: null, ema50d: null }, floor: 51600 }),
      { source: 'floor', targetPrice: 51600 });
  });
  it('moves only past the step', () => {
    assert.equal(isRetargetStep(55000, 56500, 1.5), true);
    assert.equal(isRetargetStep(55700, 56500, 1.5), false);
    assert.equal(isWithinStep(56500, 57000, 1.5), true);
    assert.equal(isWithinStep(56500, 50900, 1.5), false);
  });
});

describe('planRecoveryTp', () => {
  const base = { avgPrice: 51405, lastPrice: 44000, levels: LEVELS, expected: ALL, floor: 51600, strandedPct: 10, now: 99 };
  it('strands with every expected level and records the from-scratch target', () => {
    assert.deepEqual(planRecoveryTp({ ...base, recovery: undefined }),
      { targetPrice: 56500, recovery: { source: 'ema200h', targetPrice: 56500, strandedAt: 99, updatedAt: 99 } });
  });
  it('does not strand above the threshold, without a price, or with an expected level missing', () => {
    assert.equal(planRecoveryTp({ ...base, recovery: undefined, lastPrice: 50000 }), null);
    assert.equal(planRecoveryTp({ ...base, recovery: undefined, lastPrice: 0 }), null);
    assert.equal(planRecoveryTp({ ...base, recovery: undefined, levels: { ...LEVELS, ema50d: null } }), null);
  });
  it('keeps a recorded target without needing levels', () => {
    const recovery = rec({ targetPrice: 55000 });
    assert.deepEqual(planRecoveryTp({ ...base, recovery, levels: null }), { targetPrice: 55000, recovery });
  });
  it('clamps a recorded target to a higher floor', () => {
    assert.deepEqual(planRecoveryTp({ ...base, recovery: rec({ targetPrice: 51500 }) }),
      { targetPrice: 51600, recovery: { ...rec({ targetPrice: 51500 }), source: 'floor', targetPrice: 51600, updatedAt: 99 } });
  });
  it('recomputes a reshape under its cap, and only with every expected level', () => {
    const pending = rec({ source: 'ema50d', targetPrice: 60000, reshapePending: true });
    assert.deepEqual(planRecoveryTp({ ...base, recovery: pending }),
      { targetPrice: 56500, recovery: { source: 'ema200h', targetPrice: 56500, strandedAt: 10, updatedAt: 99 } });
    const capped = planRecoveryTp({ ...base, recovery: rec({ source: 'ema50d', targetPrice: 56000, reshapePending: true }) });
    assert.deepEqual(capped.recovery, { source: 'ema50d', targetPrice: 56000, strandedAt: 10, updatedAt: 99 });
    const waiting = planRecoveryTp({ ...base, recovery: pending, levels: { ...LEVELS, ema20d: null } });
    assert.equal(waiting.targetPrice, 60000);
    assert.equal(waiting.recovery.reshapePending, true);
  });
});

describe('decideRecoveryAction', () => {
  const base = { avgPrice: 51405, lastPrice: 44000, levels: LEVELS, expected: ALL, floor: 51600, strandedPct: 10, retargetPct: 1.5, now: 99 };
  it('adopts a resting sell already within the step of its target', () => {
    assert.deepEqual(decideRecoveryAction({ ...base, recovery: undefined, restingTpPrice: 57000 }),
      { kind: 'adopt', recovery: { source: 'ema200h', targetPrice: 57000, strandedAt: 99, updatedAt: 99 } });
  });
  it('re-places a newly stranded sell far from its target', () => {
    assert.deepEqual(decideRecoveryAction({ ...base, avgPrice: 49675, floor: 49900, recovery: undefined, restingTpPrice: 50900 }),
      { kind: 'replace', recovery: null });
  });
  it('re-targets a tracked sell past the step and leaves it inside the step', () => {
    const levels = { ...LEVELS, ema200h: 55000 };
    assert.deepEqual(decideRecoveryAction({ ...base, levels, recovery: rec(), restingTpPrice: 56500 }),
      { kind: 'replace', recovery: { ...rec(), targetPrice: 55000, updatedAt: 99 } });
    assert.deepEqual(decideRecoveryAction({ ...base, levels: { ...LEVELS, ema200h: 55700 }, recovery: rec(), restingTpPrice: 56500 }),
      { kind: 'none' });
  });
  it('waits on a pending reshape until every expected level is available', () => {
    const pending = rec({ source: 'ema50d', targetPrice: 66400, reshapePending: true });
    assert.deepEqual(decideRecoveryAction({ ...base, levels: { ...LEVELS, ema20d: null }, recovery: pending, restingTpPrice: 66400 }),
      { kind: 'none' });
  });
  it('adopts floor in place when its EMA drops below floor within retargetPct', () => {
    // Body A: floor = $100.00, restingTpPrice = $100.50, retargetPct = 1.5%, ema200h drops to $60.
    const bodyARecovery = rec({ source: 'ema200h', targetPrice: 100.50 });
    const levels = { ema200h: 60, ema20d: 80, ema50d: 90, asOf: 1 };
    const action = decideRecoveryAction({
      ...base, avgPrice: 99.50, lastPrice: 50, floor: 100.00, levels, recovery: bodyARecovery, restingTpPrice: 100.50,
    });
    assert.deepEqual(action, {
      kind: 'adopt',
      recovery: { source: 'floor', targetPrice: 100.50, strandedAt: 10, updatedAt: 99 },
    });
    // Subsequent pass with source already 'floor' is a no-op (no repeated adopt churn).
    assert.deepEqual(decideRecoveryAction({
      ...base, avgPrice: 99.50, lastPrice: 50, floor: 100.00, levels, recovery: action.recovery, restingTpPrice: 100.50,
    }), { kind: 'none' });
    // Also transitions to 'floor' when restingTpPrice already sits right on the floor.
    assert.deepEqual(decideRecoveryAction({
      ...base, avgPrice: 99.50, lastPrice: 50, floor: 100.00, levels,
      recovery: rec({ source: 'ema200h', targetPrice: 100.00 }), restingTpPrice: 100.00,
    }), {
      kind: 'adopt',
      recovery: { source: 'floor', targetPrice: 100.00, strandedAt: 10, updatedAt: 99 },
    });
  });
  it('does not adopt on EMA-to-EMA drift inside retargetPct above the floor', () => {
    const recovery = rec({ source: 'ema50d', targetPrice: 56500 });
    const levels = { ema200h: 56000, ema20d: 56200, ema50d: 57000, asOf: 1 };
    assert.deepEqual(decideRecoveryAction({ ...base, levels, recovery, restingTpPrice: 56500 }), { kind: 'none' });
  });
  it('does not pin to floor when floor rises past targetPrice while own EMA is still above floor', () => {
    const recovery = rec({ source: 'ema200h', targetPrice: 51500 });
    assert.deepEqual(decideRecoveryAction({ ...base, levels: LEVELS, floor: 51600, recovery, restingTpPrice: 51500 }), { kind: 'none' });
    assert.deepEqual(decideRecoveryAction({ ...base, levels: { ...LEVELS, ema200h: null }, floor: 51600, recovery, restingTpPrice: 51500 }), { kind: 'none' });
  });
});

describe('reshape', () => {
  it('keeps the highest member target as the cap and the earliest stranding time', () => {
    assert.equal(reshapeRecovery([undefined, null], 1000), null);
    assert.deepEqual(reshapeRecovery([rec({ strandedAt: 100 }), rec({ source: 'ema50d', targetPrice: 66400, strandedAt: 50 })], 1000),
      { source: 'ema50d', targetPrice: 66400, strandedAt: 50, updatedAt: 1000, reshapePending: true });
  });
  it('marks only bodies that were stranded', () => {
    const stranded = { recovery: rec() };
    markReshaped(stranded, 1000);
    assert.deepEqual(stranded.recovery, { ...rec(), updatedAt: 1000, reshapePending: true });
    const working = {};
    markReshaped(working, 1000);
    assert.equal('recovery' in working, false);
  });
});

describe('collapse grouping', () => {
  const body = (id, source, targetPrice, costBasis, over = {}) =>
    ({ id, costBasis, tpOrderId: `tp-${id}`, recovery: rec({ source, targetPrice }), ...over });
  it('merges a same-source group into its largest body, smallest first', () => {
    assert.deepEqual(pickCollapseGroup([body('a', 'ema200h', 56500, 100), body('b', 'ema200h', 56400, 900),
      body('c', 'ema200h', 56600, 300), body('d', 'ema50d', 66400, 5000)]),
    { source: 'ema200h', targetId: 'b', mergeIds: ['a', 'c'] });
  });
  it('takes one group per call, lowest target first', () => {
    assert.equal(pickCollapseGroup([body('a', 'ema50d', 66000, 1), body('b', 'ema50d', 66100, 2),
      body('c', 'ema200h', 56500, 1), body('d', 'ema200h', 56400, 2)]).source, 'ema200h');
  });
  it('never groups floor, manual, pending or TP-less bodies, or a lone body', () => {
    assert.equal(pickCollapseGroup([body('a', 'floor', 51600, 1), body('b', 'floor', 51600, 2)]), null);
    assert.equal(pickCollapseGroup([body('a', 'ema200h', 56500, 1), body('b', 'ema200h', 56500, 2, { manualTpPct: 5 })]), null);
    assert.equal(pickCollapseGroup([body('a', 'ema200h', 56500, 1), body('b', 'ema200h', 56500, 2, { manualTpPct: 0 })]), null,
      'any manual target counts, even 0%');
    assert.equal(pickCollapseGroup([body('a', 'ema200h', 56500, 1),
      body('b', 'ema200h', 56500, 2, { recovery: rec({ reshapePending: true }) })]), null);
    assert.equal(pickCollapseGroup([body('a', 'ema200h', 56500, 1), body('b', 'ema200h', 56500, 2, { tpOrderId: null })]), null);
  });
  it('never merges a floor-pinned body with an active EMA-targeted body', () => {
    const bodyA = body('A', 'floor', 100.50, 1000);
    const bodyB = body('B', 'ema200h', 60, 200);
    assert.equal(pickCollapseGroup([bodyA, bodyB]), null);
  });
});

describe('hand back', () => {
  it('turns each stranded sell into a manual target at its resting price', () => {
    const resting = { avgPrice: 50000, tpOrderId: 'tp', tpPrice: 56500, recovery: rec() };
    const noTp = { avgPrice: 50000, tpOrderId: null, tpPrice: 0, recovery: rec({ targetPrice: 55000 }) };
    const working = { avgPrice: 50000, tpOrderId: 'tp2', tpPrice: 50500 };
    assert.equal(handBackRecoveryBodies([resting, noTp, working]), 2);
    approx(resting.manualTpPct, 13);
    approx(noTp.manualTpPct, 10);
    assert.equal('recovery' in resting, false);
    assert.equal('manualTpPct' in working, false);
  });
});

describe('daily EMAs', () => {
  const candles = (n) => Array.from({ length: n }, (_, i) => ({ close: 50000 + i * 100 }));
  it('needs 20 and 50 candles', () => {
    assert.deepEqual(computeDailyRecoveryEmas(candles(19)), { ema20d: null, ema50d: null });
    assert.equal(computeDailyRecoveryEmas(candles(20)).ema50d, null);
    assert.deepEqual(computeDailyRecoveryEmas(candles(60)),
      { ema20d: calculateEMA(candles(60), 20), ema50d: calculateEMA(candles(60), 50) });
  });
});
