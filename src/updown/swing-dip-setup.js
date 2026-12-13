// @ts-check
'use strict';

/**
 * Swing dip rule for the SWING Up dip paper book — PAPER recommendations only.
 *
 * Entry is the flush-reversal setup (flush-setup.js): a sharp 1m flush to a fresh
 * 24h low that bounces. Unlike the flush tracker's own +1% / −1% / 12h trade, the
 * swing book holds a $2000-range Up contract for days: the floor knock-out is the
 * stop and the ceiling knock-out is the win (both settled by up-dip-paper.js), with
 * a maxHoldMin timeout as the only rule exit. One contract per cycle, never ADD.
 *
 * Every confirmed flush entry resets the tracker to idle (taken or not), and the
 * next may come entryCooldownMin later. Entries on older bars are dropped
 * during startup and when several completed candles arrive in the same batch.
 * The daily-trend filter is applied by the paper book's entryFilter.
 *
 * With no recorded app quote this week the contract is assumed: the floor nearest
 * floorOffset below price on the $100 grid, marked `assumedListing`.
 * Nothing here places orders.
 */

const { FLUSH_SETUP_PARAMS, STALE_ENTRY_RESET, createFlushSetupTracker } = require('./flush-setup');
const { nextExpiryMs, pickContract, markPosition, ASSUMED_LISTING_REASON } = require('./up-dip-setup');
const { settlementProceeds } = require('./app-order-history');
const { entryCost } = require('./app-pricing');

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const SWING_BACKTEST_METHOD = 'complete-cycles-purged-split';

/**
 * Defaults. floorOffset and maxHoldMin were chosen by scripts/backtest-swing-dip.js on
 * Jan 15 – Aug 31 2026 only; the held-out result was about break-even
 * (docs/updown-up-dip-setup.md, "Swing paper book").
 */
/**
 * @typedef {Readonly<Record<'floorOffset'|'range'|'maxHoldMin'|'minDaysToEnter'|'entryCooldownMin'|'dropWindowMin', number>>} SwingDipParams
 */

/** @type {SwingDipParams} */
const SWING_DIP_PARAMS = Object.freeze({
  /** Planned distance from price to the contract floor: the stop. */
  floorOffset: 500,
  range: 2000,
  /** Sell at the bid after this long without a knock-out. */
  maxHoldMin: 4320,
  minDaysToEnter: 3,
  /** Minutes between flush entry signals. */
  entryCooldownMin: 60,
  /** The flush drop window; the paper book's missing-minute guard reads it. */
  dropWindowMin: 120,
});

/**
 * @typedef {{timestamp: number, price: number, phase: 'idle'|'armed'|'active',
 *   entry: {at: number, price: number, armedMetrics: {dropPct: number, belowDailyPct: number, rsi: number}|null}|null}} SwingFeatures
 */

const r2 = (n) => Math.round(n * 100) / 100;
const fmt = (n) => (n == null ? 'n/a' : n.toFixed(2));

/**
 * @param {{params?: SwingDipParams, flushParams?: typeof FLUSH_SETUP_PARAMS}} [options]
 */
const createSwingDipRule = ({ params = SWING_DIP_PARAMS, flushParams = FLUSH_SETUP_PARAMS } = {}) => {
  // FLUSH_SETUP_PARAMS is frozen with literal types; only the cooldown differs here.
  const trackerParams = /** @type {typeof FLUSH_SETUP_PARAMS} */ (/** @type {unknown} */ ({ ...flushParams, cooldownMin: params.entryCooldownMin }));
  const tracker = createFlushSetupTracker(trackerParams, { dropBatchedEntries: true });

  /**
   * Advance the flush tracker over every new completed 1m bar.
   * @param {Record<string, any[]>} tf completed candles by timeframe
   * @param {unknown} [_params] unused: the params are fixed at creation
   * @param {{voided?: boolean}} [options] `voided`: the book will discard these features, so no cooldown is spent
   * @returns {SwingFeatures|null}
   */
  const computeFeatures = (tf, _params, { voided = false } = {}) => {
    const m1 = tf['1m'] || [];
    const last = m1[m1.length - 1];
    if (!last) return null;
    const { lastEntryAt } = tracker.getState();
    const { state, events } = tracker.update({ getCandles: (k) => tf[k] || [] });
    if (voided && tracker.getState().lastEntryAt !== lastEntryAt) {
      tracker.setState({ ...tracker.getState(), ...STALE_ENTRY_RESET, lastEntryAt });
      return { timestamp: last.timestamp, price: last.close, phase: 'idle', entry: null };
    }
    let entry = null;
    if (events.includes('entered')) {
      entry = { at: /** @type {number} */ (state.enteredAt), price: /** @type {number} */ (state.entryPrice), armedMetrics: state.armedMetrics };
      // The swing book runs its own exits: back to idle so the next flush can arm.
      tracker.setState({ ...tracker.getState(), ...STALE_ENTRY_RESET });
    }
    const phase = entry ? 'idle' : tracker.getState().phase;
    return { timestamp: last.timestamp, price: last.close, phase, entry };
  };

  /**
   * Same contract as decideUpDip.
   * @param {{features: SwingFeatures|null, position: any, now: number, halfSpread: number,
   *   lastExitAt?: number|null, params?: SwingDipParams, pick?: Function|null}} args
   * @returns {{action: 'ENTER'|'EXIT'|'HOLD'|'STAND_ASIDE', reasons: string[], size?: number, contract?: any,
   *   expected?: {costUsd: number, targetPnlUsd: number, targetBtc: number, floorLossUsd: number}}}
   */
  const decide = ({ features: f, position, now, halfSpread, params: p = params, pick }) => {
    if (position) {
      const heldMin = (now - position.openedAt) / MINUTE_MS;
      if (heldMin >= p.maxHoldMin) {
        return { action: 'EXIT', reasons: [`held ${p.maxHoldMin / 60}h (max hold) without a knock-out`] };
      }
      const why = [`${((position.contract.expiry - now) / DAY_MS).toFixed(1)} days to expiry`, `${((p.maxHoldMin - heldMin) / 60).toFixed(1)}h left of max hold`];
      if (f) {
        const m = markPosition(position, f.price, halfSpread);
        why.unshift(`P&L ${m.pnl >= 0 ? '+' : ''}${r2(m.pnl)} (${fmt(m.pnlPct)}%)`);
      }
      return { action: 'HOLD', reasons: why };
    }
    if (!f) return { action: 'STAND_ASIDE', reasons: ['not enough candle history'] };
    const daysLeft = (nextExpiryMs(now) - now) / DAY_MS;
    if (daysLeft < p.minDaysToEnter) {
      return { action: 'STAND_ASIDE', reasons: [`${daysLeft.toFixed(1)} days to expiry (< ${p.minDaysToEnter}) — too late in the week`] };
    }
    if (!f.entry) {
      return { action: 'STAND_ASIDE', reasons: ['no flush entry', ...(f.phase === 'armed' ? ['armed, waiting for bounce'] : [])] };
    }
    const listed = pick ? pick(f.price, now, p) : null;
    const contract = listed ?? { ...pickContract(f.price, now, /** @type {any} */ (p)), assumedListing: true };
    const cost = entryCost(f.price, contract, halfSpread);
    const a = f.entry.armedMetrics;
    return {
      action: 'ENTER', size: 1, contract,
      reasons: [`flush bounce at ${f.entry.price.toLocaleString()}`, ...(a ? [`flushed ${fmt(a.dropPct)}%, RSI ${fmt(a.rsi)}`] : []),
        ...(contract.assumedListing ? [ASSUMED_LISTING_REASON] : [])],
      expected: { costUsd: r2(cost), targetBtc: contract.ceiling, targetPnlUsd: r2(settlementProceeds(contract.ceiling, contract) - cost), floorLossUsd: -r2(cost) },
    };
  };

  /** @param {Parameters<typeof tracker.setState>[0]} saved null starts the tracker over */
  const setState = (saved) => tracker.setState(saved ?? {});

  return { computeFeatures, decide, getState: tracker.getState, setState };
};

module.exports = { SWING_DIP_PARAMS, SWING_BACKTEST_METHOD, createSwingDipRule };
