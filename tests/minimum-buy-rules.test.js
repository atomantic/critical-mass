const test = require('node:test');
const assert = require('node:assert/strict');
const {
  settleMinimumBuyWindow, minimumBuyShortfall, recordFilledBuy, seedRecentBuys, boughtInLastDay, dailyBuyAllowance,
} = require('../src/regime/minimum-buy-rules');

const T = 1_800_000_000_000; // on a 5-minute boundary
const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const on = { enabled: true, amountUsdc: 100, minSize: 5 };

test('the window starts when the setting is on and goes away when it is off', () => {
  assert.deepEqual(settleMinimumBuyWindow(null, { ...on, now: T }), { startedAt: T, boughtUsdc: 0, lastBuyAt: null });
  assert.deepEqual(settleMinimumBuyWindow(undefined, { ...on, now: T }), { startedAt: T, boughtUsdc: 0, lastBuyAt: null });
  assert.equal(settleMinimumBuyWindow({ startedAt: T, boughtUsdc: 42, lastBuyAt: T + 1 }, { ...on, enabled: false, now: T }), null);
});

test('a window that is not met stays, with the rest of the amount still due', () => {
  const partly = { startedAt: T, boughtUsdc: 42, lastBuyAt: T + MINUTE };
  assert.equal(settleMinimumBuyWindow(partly, { ...on, now: T + HOUR }), partly);
  assert.equal(minimumBuyShortfall(partly, 100), 58);
  assert.equal(minimumBuyShortfall({ ...partly, boughtUsdc: 41.996 }, 100), 58, 'rounded to the cent');
  assert.equal(minimumBuyShortfall({ ...partly, boughtUsdc: 168 }, 100), 0, 'never negative');
});

test('a met window restarts at the fill that met it', () => {
  // The last one is short by $4, less than the $5 minimum order.
  for (const boughtUsdc of [168, 100, 96]) {
    assert.deepEqual(
      settleMinimumBuyWindow({ startedAt: T, boughtUsdc, lastBuyAt: T + MINUTE }, { ...on, now: T + HOUR }),
      { startedAt: T + MINUTE, boughtUsdc: 0, lastBuyAt: null }, `bought ${boughtUsdc}`,
    );
  }
  // Lowering the amount can meet a window that has no fill to restart at.
  assert.deepEqual(
    settleMinimumBuyWindow({ startedAt: T, boughtUsdc: 100, lastBuyAt: null }, { ...on, now: T + HOUR }),
    { startedAt: T + HOUR, boughtUsdc: 0, lastBuyAt: null },
  );
});

test('a shortfall of one minimum order, or an amount equal to it, is still due', () => {
  const short = { startedAt: T, boughtUsdc: 95, lastBuyAt: T + MINUTE };
  assert.equal(settleMinimumBuyWindow(short, { ...on, now: T + HOUR }), short);
  assert.equal(minimumBuyShortfall(settleMinimumBuyWindow(null, { ...on, amountUsdc: 5, now: T }), 5), 5);
});

test('a fill slightly under the limit price meets a large amount (0.5% tolerance)', () => {
  const large = { ...on, amountUsdc: 10_000, now: T + HOUR };
  const window = (boughtUsdc) => ({ startedAt: T, boughtUsdc, lastBuyAt: T + MINUTE });
  assert.equal(settleMinimumBuyWindow(window(9951), large)?.startedAt, T + MINUTE);
  assert.equal(settleMinimumBuyWindow(window(9950), large)?.startedAt, T);
});

test('filled buys add up in the window and in the 24-hour total', () => {
  const state = { minimumBuy: { startedAt: T, boughtUsdc: 0, lastBuyAt: null }, recentBuys: [], pendingEntryOrders: [] };
  recordFilledBuy(state, { usdc: 30, at: T + 1000 });
  recordFilledBuy(state, { usdc: 12, at: T + 2000 });
  assert.equal(state.recentBuys.length, 1);
  assert.equal(boughtInLastDay(state.recentBuys, T + HOUR), 42);
  assert.equal(boughtInLastDay(state.recentBuys, T + DAY + 600_000), 0);
  assert.deepEqual(state.minimumBuy, { startedAt: T, boughtUsdc: 42, lastBuyAt: T + 2000 });

  // An old offline fill counts for the day, not the window.
  recordFilledBuy(state, { usdc: 9, at: T - DAY / 2 });
  assert.deepEqual(state.minimumBuy, { startedAt: T, boughtUsdc: 42, lastBuyAt: T + 2000 });
  assert.equal(boughtInLastDay(state.recentBuys, T + HOUR), 51);

  assert.equal(dailyBuyAllowance({ ...state, pendingEntryOrders: [{ sizeUsdc: 20 }] }, 100, T + HOUR), 29);
  assert.equal(dailyBuyAllowance(state, 0, T), Infinity);
  assert.equal(dailyBuyAllowance(state, 10, T + HOUR), 0);
});

test('a buy counts for a full 24 hours, and for at most 5 minutes more', () => {
  const state = { recentBuys: [] };
  const at = T + 1000;
  recordFilledBuy(state, { usdc: 10, at });
  assert.equal(boughtInLastDay(state.recentBuys, at + DAY - 1), 10);
  assert.equal(boughtInLastDay(state.recentBuys, at + DAY + 5 * MINUTE), 0);
});

test('only the last 24 hours are kept, whatever order the fills arrive in', () => {
  const state = { recentBuys: [] };
  for (let at = T; at <= T + 3 * DAY; at += MINUTE) recordFilledBuy(state, { usdc: 1, at });
  assert.equal(state.recentBuys.length, 289);

  // A late fill inside the day joins; it does not become the newest one and push others out.
  recordFilledBuy(state, { usdc: 7, at: T + 3 * DAY - HOUR });
  assert.equal(state.recentBuys.length, 289);
  // One older than the day leaves the list alone.
  const before = structuredClone(state.recentBuys);
  recordFilledBuy(state, { usdc: 7, at: T + DAY });
  assert.deepEqual(state.recentBuys, before);

  // Newest is the largest time, not the last one recorded.
  const late = { recentBuys: [] };
  recordFilledBuy(late, { usdc: 1, at: T });
  recordFilledBuy(late, { usdc: 2, at: T - 20 * HOUR });
  recordFilledBuy(late, { usdc: 4, at: T - 30 * HOUR });
  assert.equal(late.recentBuys.reduce((sum, bucket) => sum + bucket.usdc, 0), 3);
});

test('a late fill does not move the time of the last buy back', () => {
  const state = { minimumBuy: { startedAt: T, boughtUsdc: 0, lastBuyAt: null }, recentBuys: null };
  recordFilledBuy(state, { usdc: 30, at: T + HOUR });
  recordFilledBuy(state, { usdc: 12, at: T + MINUTE });
  assert.deepEqual(state.minimumBuy, { startedAt: T, boughtUsdc: 42, lastBuyAt: T + HOUR });
});

test('missing records stay missing: the list waits for its seed, the window for its setting', () => {
  const state = { minimumBuy: null, recentBuys: null };
  recordFilledBuy(state, { usdc: 30, at: T });
  assert.deepEqual(state, { minimumBuy: null, recentBuys: null });
  assert.equal(boughtInLastDay(null, T), 0);
  assert.equal(dailyBuyAllowance(state, 100, T), 100);
});

test('the daily allowance is rounded down to the cent', () => {
  const state = { recentBuys: [{ at: T, usdc: 70.004 }], pendingEntryOrders: [] };
  assert.equal(dailyBuyAllowance(state, 100, T), 29.99);
  // Float dust in the sum does not cost a cent.
  assert.equal(dailyBuyAllowance({ recentBuys: [{ at: T, usdc: 0.1 }, { at: T - HOUR, usdc: 0.2 }] }, 100, T), 99.7);
});

test('seedRecentBuys counts what the fund bought in the last 24 hours', () => {
  const buy = { side: 'buy', isBodyOwned: true, bodyId: 'b1', quoteAmount: 40, netFee: 0.06, feeAsset: 'USDC', timestamp: T - HOUR };
  const total = (fills) => boughtInLastDay(seedRecentBuys(fills, 'BTC', T), T);
  assert.deepEqual(seedRecentBuys([buy], 'BTC', T), [{ at: T - HOUR, usdc: 40.06 }]);
  assert.equal(total([{ ...buy, isBodyOwned: undefined }]), 40.06, 'a body id alone marks it as the fund\'s');
  assert.equal(total([{ ...buy, bodyId: undefined }]), 40.06, 'so does the ownership flag alone');
  assert.equal(total([{ ...buy, netFee: 0.001, feeAsset: 'BTC' }]), 40, 'a fee charged in the asset is not dollars');
  assert.deepEqual(seedRecentBuys([
    { ...buy, side: 'sell' },
    { ...buy, timestamp: T - 25 * HOUR },
    { ...buy, isBodyOwned: undefined, bodyId: undefined },
  ], 'BTC', T), []);
});

test('a seeded list and a recorded one are the same', () => {
  const times = [T - 23 * HOUR, T - HOUR, T - HOUR + MINUTE, T - 1];
  const state = { recentBuys: [] };
  for (const at of times) recordFilledBuy(state, { usdc: 10, at });
  const fills = times.map((timestamp) => ({ side: 'buy', bodyId: 'b1', quoteAmount: 10, netFee: 0, feeAsset: 'USDC', timestamp }));
  assert.deepEqual(seedRecentBuys(fills, 'BTC', T), state.recentBuys);
});
