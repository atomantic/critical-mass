// @ts-check
/**
 * Minimum Buy for one fund: when the buys filled in an interval come to less
 * than the set amount, buy the rest at the ask.
 *
 * Part of the entry evaluator (regime-entry.js), which owns the limits, the
 * wallet reading and the pauses used here. It runs in single-order mode only,
 * under the entry lock. The order is an ordinary `entry`, so booking,
 * take-profits and restart recovery are the usual ones. The window it fills is
 * kept in `positionState.minimumBuy` (minimum-buy-rules.js).
 */

const { computeTakerBuy } = require('../engine/executor-order-math');
const { tradeEvents } = require('../trade-events');
const { fmtCurrency: fmtPrice, ENTRY_NOT_ADMITTED } = require('../shared-utils');
const { settleMinimumBuyWindow, minimumBuyShortfall } = require('./minimum-buy-rules');
const { entrySpacingHold, resolveEffectiveEntryMode } = require('./regime-pure-helpers');
const { LIFECYCLE } = require('./regime-state-store');

/** Wait after an attempt that left the amount unmet: a refused cancel, a partial fill, a rejection. */
const MINIMUM_BUY_RETRY_MS = 60_000;
/**
 * The most that wait grows to. It doubles with each send in a row that fails:
 * an attempt cancels the resting bid, so a fault that lasts would otherwise
 * keep normal bids off the market.
 */
const MINIMUM_BUY_MAX_RETRY_MS = 15 * 60_000;

/**
 * Why a due buy waits. `blocked` is anything that also stops a normal buy.
 * @typedef {'ladder'|'spacing'|'own_take_profit'|'cancel_unconfirmed'|'unrecorded_buy'|'blocked'} MinimumBuyHold
 * @typedef {{hold: MinimumBuyHold, why: string}} Held
 * @typedef {import('./regime-entry').EntryEvaluatorDeps} EntryEvaluatorDeps
 */

/** @type {Held} One hold for the empty wallet and the pause it starts, so the two do not take turns in the log. */
const ENTRIES_PAUSED = { hold: 'blocked', why: 'entries are paused after insufficient funds or a rejected order' };

/** @type {Held} */
const UNRECORDED_BUY = { hold: 'unrecorded_buy', why: 'an earlier buy is still being recorded' };

/**
 * @typedef {Pick<EntryEvaluatorDeps, 'ctx'|'healthMonitor'|'tailEvents'|'regimeDetector'|'blockingPlacementIntents'> & {
 *   cashPacing: import('./aggressiveness-controller').CashPacing,
 *   areEntriesPaused: () => boolean,
 *   allowsMacroEntries: () => boolean,
 *   minOrderSize: () => number,
 *   planReactiveEntry: () => {request: {sizeUsdc: number}},
 *   limitOrderSize: (order: {sizeUsdc: number, sizeMult: number, minSize: number, price: number, position: import('../types').RegimePositionState}) =>
 *     {sizeUsdc: number, riskCheck: {allowed: boolean, reason: string|null, shouldResetCycleBuys: boolean}},
 *   applyCycleBuysReset: (riskCheck: {shouldResetCycleBuys: boolean}) => void,
 *   readAvailableQuote: () => Promise<number|null>,
 *   fundedSize: (sizeUsdc: number, availableQuote: number|null, minSize: number) => number|null,
 *   sendEntry: (send: () => ReturnType<import('../types').OrderExecutor['placeTakerBuy']>) => Promise<{price: number}|null>,
 * }} MinimumBuyDeps
 */

/** @param {MinimumBuyDeps} deps */
const createMinimumBuy = ({
  ctx, healthMonitor, tailEvents, regimeDetector, blockingPlacementIntents, cashPacing,
  areEntriesPaused, allowsMacroEntries, minOrderSize, planReactiveEntry,
  limitOrderSize, applyCycleBuysReset, readAvailableQuote, fundedSize, sendEntry,
}) => {
  const {
    exchange, isDryRun, config, logger, positionState, engineLocks, tpPlacementInFlight,
    getPriceIncrement, getOrderExecutor, saveLiveState,
  } = ctx;

  let retryAt = 0;
  let failedSends = 0; // in a row
  /** @type {MinimumBuyHold|null} */
  let heldBy = null;
  /** @type {Set<string>} */
  const loggedHolds = new Set();

  /** @param {number} now */
  const currentWindow = (now) => settleMinimumBuyWindow(positionState.minimumBuy, {
    enabled: config.minBuyEnabled, amountUsdc: config.minBuyUsdc, minSize: minOrderSize(), now,
  });

  /** @param {{startedAt: number}} window */
  const dueAt = (window) => window.startedAt + config.minBuyIntervalMs;

  /**
   * Start, restart or drop the window. Called on every tick, in every entry mode.
   * @param {number} now
   */
  const settle = (now) => {
    const window = currentWindow(now);
    if (window !== positionState.minimumBuy) {
      failedSends = 0;
      retryAt = Math.min(retryAt, now + MINIMUM_BUY_RETRY_MS);
    }
    positionState.minimumBuy = window;
  };

  const isLadderInUse = () => resolveEffectiveEntryMode(config, ctx.marketState, positionState) === 'ladder'
    || getOrderExecutor().getPendingCounts().ladderEntries > 0
    || (positionState.pendingLadderOrders?.length ?? 0) > 0;

  /**
   * True while a fill, merge, reconcile or ladder change is under way, or a
   * take-profit is on its way to the exchange, where `getLowestBodyTpPrice`
   * cannot see it yet. Each ends within seconds.
   */
  const isPositionBusy = () => engineLocks.isMutatingPosition() || engineLocks.isLadderBusy() || tpPlacementInFlight.size > 0;

  /**
   * Log each hold once, until the buy goes out or its next interval begins. The
   * figures in a risk check's reason move from tick to tick, so they do not make
   * it another hold.
   * @param {Held} held
   */
  const noteHold = ({ hold, why }) => {
    heldBy = hold;
    const kind = `${hold} ${why.replace(/:[^,]*/g, '')}`;
    if (loggedHolds.has(kind)) return;
    loggedHolds.add(kind);
    logger.info(`⏳ [${exchange}] Minimum buy is waiting: ${why}`);
  };

  const clearHold = () => {
    heldBy = null;
    loggedHolds.clear();
  };

  /**
   * What holds the buy at the current ask, or the size every limit leaves it.
   * Synchronous, no I/O, and no cap alert: a smaller normal bid may still fit.
   * @param {import('./minimum-buy-rules').MinimumBuyWindow} window
   * @param {import('../types').RegimePositionState} position - What the limits are judged on
   * @param {number} now
   * @returns {Held | {sizeUsdc: number}}
   */
  const judge = (window, position, now) => {
    const { bid, ask, lastPrice } = ctx.marketState;
    /** @param {string|null} why @returns {Held} */
    const blocked = (why) => ({ hold: 'blocked', why: String(why) });

    if (isLadderInUse()) return { hold: 'ladder', why: 'a ladder is in use' };
    if (areEntriesPaused()) return ENTRIES_PAUSED;
    if (entrySpacingHold({ config, bodies: position.celestialBodies, lastFilledBuy: position.lastFilledBuy, bidPrice: ask, now })) {
      return { hold: 'spacing', why: 'the fund\'s spacing settings' };
    }
    const health = healthMonitor.canPlaceEntry();
    if (!health.allowed) return blocked(health.reason);
    const tail = tailEvents.canPlaceEntry(position.cycleBuys);
    if (!tail.allowed) return blocked(tail.reason);
    // The monitor lets one evaluation through whenever a spread pause runs out,
    // and holds only later buys after a flash move. Both are harmless to a bid,
    // but this buy pays the ask. A missing or crossed quote fails here too.
    const spreadBps = ((ask - bid) / lastPrice) * 10_000;
    if (!(bid > 0 && spreadBps >= 0 && spreadBps <= config.maxSpreadBps)) return blocked('the spread is too wide or unknown');
    if (tailEvents.isScalingDisabled().disabled) return blocked('the price has just moved sharply');
    if (!regimeDetector.allowsEntries()) return blocked('the market regime allows no buys');
    if (!allowsMacroEntries() || !(planReactiveEntry().request.sizeUsdc > 0)) {
      return blocked('the market regime or the capital cap leaves a normal buy no size');
    }
    const buy = computeTakerBuy({
      bestAsk: ask, lowestOwnSell: getOrderExecutor().getLowestBodyTpPrice(), priceIncrement: getPriceIncrement(),
    });
    if ('rejected' in buy) return { hold: buy.ownSell ? 'own_take_profit' : 'blocked', why: buy.rejected };

    const { sizeUsdc, riskCheck } = limitOrderSize({
      sizeUsdc: minimumBuyShortfall(window, config.minBuyUsdc), sizeMult: 1, minSize: minOrderSize(), price: buy.price, position,
    });
    if (!riskCheck.allowed) return blocked(riskCheck.reason);
    applyCycleBuysReset(riskCheck);
    if (!(sizeUsdc > 0)) return blocked('the capital cap leaves no room for a minimum order');
    return { sizeUsdc };
  };

  /**
   * Buy what is missing if it is due and nothing holds it.
   * @param {number} now
   * @param {() => boolean} isFundAdmitted - Entry admission captured when the evaluation began (#1009)
   * @returns {Promise<void>|null} null, before any await, when nothing is done: the normal entry then goes on in the same turn
   */
  const attempt = (now, isFundAdmitted) => {
    const window = positionState.minimumBuy;
    if (!window || now < dueAt(window)) {
      clearHold();
      return null;
    }
    if (now < retryAt || isPositionBusy()) return null;
    // Judged before any cancel, so a held buy never costs the fund its resting
    // bid. A bid the executor tracks would be gone by the time this buys, so it
    // uses no room. Any other saved row may stay for days, until its fill is imported.
    const tracked = getOrderExecutor().getPendingEntries();
    const untracked = (positionState.pendingEntryOrders ?? []).filter((row) => !tracked.has(row.orderId));
    const verdict = !isDryRun && untracked.length > 0
      ? UNRECORDED_BUY
      : judge(window, { ...positionState, pendingEntryOrders: untracked }, now);
    if ('why' in verdict) {
      noteHold(verdict);
      return null;
    }
    return engineLocks.withEntryLock(() => buyMissing(() => isFundAdmitted() && allowsMacroEntries()));
  };

  /** @param {() => boolean} isAdmitted */
  const buyMissing = async (isAdmitted) => {
    retryAt = Date.now() + MINIMUM_BUY_RETRY_MS;
    heldBy = null;
    if (getOrderExecutor().getPendingCounts().entries > 0) {
      // Closed admission ends the wait: a flash sweep needs this lock, and a stop or close must not wait on it.
      await getOrderExecutor().cancelAllEntries({ confirmWhile: isAdmitted });
      if (getOrderExecutor().getPendingCounts().entries > 0) {
        noteHold({ hold: 'cancel_unconfirmed', why: 'the exchange has not confirmed that the resting bid is cancelled' });
        return;
      }
    }
    const availableQuote = await readAvailableQuote();

    // Everything is judged again here, on what the cancel left. Nothing awaits
    // between these checks and the order, so what they allow still holds when it is sent.
    if (!isAdmitted()) {
      logger.info(`🚦 [${exchange}] Minimum buy skipped — ${ENTRY_NOT_ADMITTED}`);
      return;
    }
    if (isPositionBusy()) return;
    // A paper fund keeps no such rows; one left by a live run says nothing about it.
    if (!isDryRun && (positionState.pendingEntryOrders?.length ?? 0) > 0) {
      noteHold(UNRECORDED_BUY);
      return;
    }
    const now = Date.now();
    settle(now);
    const window = positionState.minimumBuy;
    if (!window || now < dueAt(window)) return;
    const verdict = judge(window, positionState, now);
    if ('why' in verdict) {
      noteHold(verdict);
      return;
    }
    const sizeUsdc = fundedSize(verdict.sizeUsdc, availableQuote, minOrderSize());
    if (sizeUsdc === null) {
      noteHold(availableQuote === null ? { hold: 'blocked', why: 'the wallet balance could not be read' } : ENTRIES_PAUSED);
      return;
    }
    await placeBuy(sizeUsdc, isAdmitted);
  };

  /**
   * Send the buy, and wait longer before the next one when it fails. A buy that
   * was not sent, or whose outcome is unknown, is not a failure.
   * @param {number} sizeUsdc
   * @param {() => boolean} isAdmitted
   */
  const sendBuy = async (sizeUsdc, isAdmitted) => {
    let failed = true; // also when the call throws
    try {
      const result = await getOrderExecutor().placeTakerBuy(sizeUsdc, ctx.marketState.ask, {
        isAdmitted, onAccepted: isDryRun ? null : (accepted) => recordAccepted(accepted, sizeUsdc),
      });
      failed = !(result.success || result.pending || result.notAdmitted || result.ownSell);
      if (result.success) failedSends = 0;
      return result;
    } finally {
      if (failed) {
        retryAt = Date.now() + Math.min(MINIMUM_BUY_RETRY_MS * 2 ** failedSends, MINIMUM_BUY_MAX_RETRY_MS);
        failedSends += 1;
      }
    }
  };

  /**
   * @param {number} sizeUsdc
   * @param {() => boolean} isAdmitted
   */
  const placeBuy = async (sizeUsdc, isAdmitted) => {
    const { cycleBuys } = positionState;
    // The order that opens the position decides the cycle's mode. Set first:
    // the fill can be booked, and saved, before the call returns.
    if (!(positionState.totalAsset > 0)) positionState.ladderFallbackOpened = false;

    const result = await sendEntry(() => sendBuy(sizeUsdc, isAdmitted));
    if (!result) return;

    clearHold();
    positionState.lastEntryTime = Date.now();
    positionState.anchorPrice = ctx.marketState.lastPrice;
    cashPacing.noteCommitted(sizeUsdc);

    // The result's price is the order's limit: the most it could pay, not what it paid.
    const regime = regimeDetector.getMode();
    const limit = fmtPrice(result.price);
    const paceLabel = cashPacing.isPacing() ? ' pace=×1.00' : '';
    logger.info(`📝 [${exchange}] Entry placed: regime=${regime}${paceLabel} buys=${cycleBuys} size=$${sizeUsdc} limit=${limit} trigger=minimum`);
    tradeEvents.emitTradeEvent('entry_placed', exchange, `$${sizeUsdc} at up to ${limit}`, {
      regime,
      macroMode: ctx.macroRegime ? ctx.macroRegime.getMode() : null,
      // Nothing scales a minimum buy.
      macroSizeMult: 1,
      paceMult: 1,
      step: cycleBuys,
      sizeUsdc,
      price: result.price,
      trigger: 'minimum',
    });
  };

  /**
   * Save the accepted order as a pending entry, so its fill is booked from the
   * WebSocket and after a restart. If that fails, the placement intent must
   * stay the order's only owner, so the row goes again.
   * @param {{orderId: string, price: number, assetQty: number, staleMs: number}} accepted
   * @param {number} sizeUsdc
   */
  const recordAccepted = ({ orderId, price, assetQty, staleMs }, sizeUsdc) => {
    const row = { orderId, price, assetQty, sizeUsdc, placedAt: Date.now(), staleMs };
    positionState.pendingEntryOrders = [...(positionState.pendingEntryOrders ?? []), row];
    try {
      saveLiveState();
    } catch (err) {
      positionState.pendingEntryOrders = positionState.pendingEntryOrders.filter((other) => other !== row);
      throw err;
    }
  };

  /** What stops the entry evaluation before it reaches `attempt`, or started since the last attempt. */
  const areEntriesClosed = () => (positionState.lifecycle && positionState.lifecycle !== LIFECYCLE.ACTIVE)
    || blockingPlacementIntents().length > 0 || !healthMonitor.canPlaceEntry().allowed || areEntriesPaused();

  /**
   * What the dashboard shows, or null while Minimum Buy is off. Read-only. A
   * ladder is reported at any time, any other hold only while the buy is due.
   * @param {number} now
   * @returns {{dueAt: number, shortfallUsdc: number, hold: MinimumBuyHold|null}|null}
   */
  const describe = (now) => {
    const window = currentWindow(now);
    if (!window) return null;
    /** @returns {MinimumBuyHold|null} */
    const hold = () => {
      if (isLadderInUse()) return 'ladder';
      if (now < dueAt(window)) return null;
      return areEntriesClosed() ? 'blocked' : heldBy;
    };
    return { dueAt: dueAt(window), shortfallUsdc: minimumBuyShortfall(window, config.minBuyUsdc), hold: hold() };
  };

  return { settle, attempt, describe };
};

module.exports = { createMinimumBuy, MINIMUM_BUY_RETRY_MS };
