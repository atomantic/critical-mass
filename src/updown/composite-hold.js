// @ts-check
'use strict';

const { isBuyType, isSellType } = require('./signal-actions');

/**
 * Hold rule for a long the composite opened.
 *
 * The composite used to close a long as soon as its score faded: entry needs a
 * score above ~15 and the exit fired under 12, so replayed longs lasted a median
 * of 6-8 minutes and paid a round trip of costs each time. A composite long now
 * stays published as BUY (HOLD on the banner) until one of:
 *   - a completed 1m bar reaches the profit target above the entry price,
 *   - the composite publishes SELL / STRONG_SELL,
 *   - the time limit passes.
 * Target and time exits publish NEUTRAL (CLOSE). There is no stop loss.
 *
 * Pure: the signal engine owns the state and passes the newest completed 1m bar.
 * The flush-reversal setup has its own exits and never uses this rule.
 */

const HOLD_TARGET_PCT = 0.5;
const HOLD_MAX_MS = 48 * 60 * 60 * 1000;
const HOLD_SOURCE = 'composite-hold';

/** @typedef {{entryPrice: number, targetPrice: number, since: number}} CompositeHold */
/** @typedef {{timestamp: number, high: number, close: number}} HoldBar */

/**
 * A saved hold, or null when it is missing or malformed.
 * @param {any} saved
 * @returns {CompositeHold|null}
 */
const normalizeHold = (saved) => {
  if (!saved || typeof saved !== 'object') return null;
  const { entryPrice, targetPrice, since } = saved;
  if (![entryPrice, targetPrice, since].every(Number.isFinite) || entryPrice <= 0 || targetPrice <= entryPrice) return null;
  return { entryPrice, targetPrice, since };
};

/**
 * Advance the hold by one signal cycle.
 * @param {CompositeHold|null} hold
 * @param {{type: string, now: number, bar: HoldBar|null|undefined}} input - stabilized composite type and newest completed 1m bar
 * @returns {{type: string, hold: CompositeHold|null, holding: boolean, exit: null|'target'|'time'|'sell'}}
 */
const stepCompositeHold = (hold, { type, now, bar }) => {
  if (!hold) {
    if (!isBuyType(type) || !bar || !(bar.close > 0)) return { type, hold: null, holding: false, exit: null };
    const entryPrice = bar.close;
    return {
      type,
      hold: { entryPrice, targetPrice: entryPrice * (1 + HOLD_TARGET_PCT / 100), since: now },
      holding: false,
      exit: null,
    };
  }
  if (isSellType(type)) return { type, hold: null, holding: false, exit: 'sell' };
  // Only bars that began after the entry count: the entry bar's high predates it.
  if (bar && bar.timestamp >= hold.since && bar.high >= hold.targetPrice) {
    return { type: 'NEUTRAL', hold: null, holding: false, exit: 'target' };
  }
  if (now - hold.since >= HOLD_MAX_MS) return { type: 'NEUTRAL', hold: null, holding: false, exit: 'time' };
  // Near expiry the book already keeps an open long through NO_TRADE_ZONE.
  if (isBuyType(type) || type === 'NO_TRADE_ZONE') return { type, hold, holding: false, exit: null };
  return { type: 'BUY', hold, holding: true, exit: null };
};

module.exports = { stepCompositeHold, normalizeHold, HOLD_TARGET_PCT, HOLD_MAX_MS, HOLD_SOURCE };
