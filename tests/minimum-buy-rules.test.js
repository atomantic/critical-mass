const test = require('node:test');
const assert = require('node:assert/strict');
const {
  settleMinimumBuyWindow, minimumBuyShortfall, recordFilledBuy, heldFromLastDay, dailyBuyUsed, dailyBuyAllowance,
} = require('../src/regime/minimum-buy-rules');
const { heldBody } = require('./helpers/held-body');

const T = 1_800_000_000_000;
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

test('filled buys add up in the window', () => {
  const state = { minimumBuy: { startedAt: T, boughtUsdc: 0, lastBuyAt: null } };
  recordFilledBuy(state, { usdc: 30, at: T + 1000 });
  recordFilledBuy(state, { usdc: 12, at: T + 2000 });
  assert.deepEqual(state.minimumBuy, { startedAt: T, boughtUsdc: 42, lastBuyAt: T + 2000 });

  // An old offline fill belongs to an earlier window.
  recordFilledBuy(state, { usdc: 9, at: T - DAY / 2 });
  assert.deepEqual(state.minimumBuy, { startedAt: T, boughtUsdc: 42, lastBuyAt: T + 2000 });
});

test('a late fill does not move the time of the last buy back', () => {
  const state = { minimumBuy: { startedAt: T, boughtUsdc: 0, lastBuyAt: null } };
  recordFilledBuy(state, { usdc: 30, at: T + HOUR });
  recordFilledBuy(state, { usdc: 12, at: T + MINUTE });
  assert.deepEqual(state.minimumBuy, { startedAt: T, boughtUsdc: 42, lastBuyAt: T + HOUR });
});

test('a buy is not recorded while Minimum Buy is off', () => {
  const state = { minimumBuy: null };
  recordFilledBuy(state, { usdc: 30, at: T });
  assert.deepEqual(state, { minimumBuy: null });
});

test('the daily total is what open bodies still hold of the last 24 hours of buys', () => {
  const held = (...bodies) => heldFromLastDay(bodies, T);
  assert.equal(held(heldBody(60, T - HOUR), heldBody(40, T - 2 * HOUR)), 100);
  assert.equal(held(heldBody(60, T - HOUR)), 60, 'a body that sold is gone, and its buys with it');
  assert.equal(held(heldBody(60, T - HOUR, 0.25)), 45, 'a partial sale takes its share off');
  assert.equal(held(heldBody(60, T - HOUR, 1)), 0);
  assert.equal(held(), 0);
  assert.equal(heldFromLastDay(undefined, T), 0);
});

test('a buy counts for exactly 24 hours, also inside an older body', () => {
  const body = heldBody(60, T - DAY);
  assert.equal(heldFromLastDay([body], T - 1), 60);
  assert.equal(heldFromLastDay([body], T), 0);
  body.buyOrders.push(...heldBody(40, T - HOUR).buyOrders);
  assert.equal(heldFromLastDay([body], T), 40, 'only the new buy of a merged body');
});

test('old or damaged entries of a body do not count, and never add room', () => {
  const [entry] = heldBody(60, T - HOUR).buyOrders;
  const held = (patch) => heldFromLastDay([/** @type {any} */ ({ buyOrders: [{ ...entry, ...patch }] })], T);
  assert.equal(held({ filledAt: undefined }), 0, 'saved before buys were dated');
  assert.equal(held({ sizeUsdc: undefined }), 0);
  assert.equal(held({ consumedQty: undefined }), 60, 'no sale recorded');
  assert.equal(held({ consumedQty: 1.5 }), 0, 'sold more than it holds');
  assert.equal(held({ assetQty: 0 }), 60, 'a size of 0 cannot be shared out');
  assert.equal(heldFromLastDay([/** @type {any} */ ({ id: 'no-buys' })], T), 0);
});

test('the allowance is the limit less what is held and what rests', () => {
  const state = { celestialBodies: [heldBody(51, T - HOUR)], pendingEntryOrders: [{ sizeUsdc: 20 }] };
  assert.equal(dailyBuyUsed(state, T), 71);
  assert.equal(dailyBuyAllowance(state, 100, T), 29);
  assert.equal(dailyBuyAllowance(state, 10, T), 0);
  assert.equal(dailyBuyAllowance(state, 0, T), Infinity);
  assert.equal(dailyBuyAllowance({}, 100, T), 100);
});

test('the daily allowance is rounded down to the cent', () => {
  assert.equal(dailyBuyAllowance({ celestialBodies: [heldBody(70.004, T)] }, 100, T), 29.99);
  // Float dust in the sum does not cost a cent.
  assert.equal(dailyBuyAllowance({ celestialBodies: [heldBody(0.1, T), heldBody(0.2, T - HOUR)] }, 100, T), 99.7);
});
