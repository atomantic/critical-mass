'use strict';

/**
 * Entry evaluation for one fund: the mode-aware trigger
 * (`evaluateEntryTrigger`), the reactive and ladder entry paths it delegates
 * to, and `executeEntry` with the helpers only it uses (the cap_reached
 * announcer and the insufficient-funds cooldown). Extracted verbatim from
 * regime-engine (issue #1980); the engine wires `createEntryEvaluator({...})`
 * and keeps the same `_test` entries.
 *
 * The engine still owns when an evaluation runs: the ticker handler calls
 * `evaluateEntryTrigger` under its backup fence and tracked write. Every path
 * takes the same locks it took inline, through the engine's own `engineLocks`:
 * the entry lock for a reactive entry, the entry lock then the ladder lock
 * (without waiting) for a ladder. A ladder whose Cash Pacing share is below
 * the base size takes the reactive path instead, holding neither lock when it
 * starts; that single order re-checks the share on its own fresh wallet
 * reading, and one that opens the position keeps the cycle in ladder mode
 * (`positionState.ladderFallbackOpened`). Admission is captured through the engine's
 * own `captureEntryAdmission` / `captureReactiveEntryAdmission`, and an
 * unresolved placement intent still holds every new entry
 * (`blockingPlacementIntents`). Sizing, the risk-cap check, the balance
 * preflight and the executor call run in the same order.
 *
 * A due Minimum Buy (regime-minimum-buy.js) goes before the normal reactive
 * entry on the same tick, with the same admission, limits and pauses.
 *
 * `ctx` (FundContext) holds fund identity, config, durable/runtime state,
 * caches, locks, and live runtime views (`ctx.marketState`, `ctx.macroRegime`,
 * `ctx.cycleResetGeneration`, `ctx.flashCancelSweep`). The entry log / alert
 * latches (`loggedEntryBlockKinds`, `budgetExhaustedWarningLogged`,
 * `announcedCaps`, `lowBalancePauseLogged`) and the insufficient-funds,
 * rejection and refused-ladder (`ladderHold`) pauses live here in their owning
 * module; the engine resets the latches on cycle turnover and reads/restores
 * `announcedCaps` with persisted episode state.
 */

const { getQuoteCurrency } = require('../config/config-utils');
const { boostLimitedMult, uptrendMacroMult, stretchedInterval, pacedEntryRequest } = require('./cash-pacing');
const { NO_CASH_PACING } = require('./aggressiveness-controller');
const { isDefiniteRejectionError } = require('../engine/health-monitor');
const { computeEntryBid } = require('../engine/executor-order-math');
const { LIFECYCLE } = require('./regime-state-store');
const { applyCycleBuysAutoReset } = require('../ledger/cycle-buys-baseline');
const { tradeEvents } = require('../trade-events');
const { fmtCurrency: fmtPrice, ENTRY_NOT_ADMITTED } = require('../shared-utils');
const { computeAdaptiveStaleMs } = require('./volatility-utils');
const { heldFromLastDay, dailyBuyAllowance } = require('./minimum-buy-rules');
const { createMinimumBuy } = require('./regime-minimum-buy');
const { allowsMacroLadderEntries, checkLadderCycleAndMacro, isLadderHistoryLoaded, planAdmittedLadder, placeAndCommitLadder } = require('./ladder-admission');
const {
  resolveEntryBudget, isInsufficientFundsMessage, sizeEntry, entryOffsetBps,
  getLadderAutoSwitch, resolveEffectiveEntryMode, endOneOffLadderIfDone, floorToCent, spendableQuote,
  createQuoteBalanceReader, entrySpacingHold,
} = require('./regime-pure-helpers');

/** Dwell with the auto-switch trigger false before an unfilled auto ladder is cancelled (~5 metrics ticks). */
const AUTO_LADDER_CALM_MS = 5 * 60 * 1000;

/** Least time between two Daily Buy Limit alerts. */
const DAILY_LIMIT_ALERT_GAP_MS = 24 * 60 * 60 * 1000;

/** Pause after the exchange cleanly rejects an entry, so the next ticker does not send it again. */
const ENTRY_REJECTION_COOLDOWN_MS = 30 * 1000;

/** Pause after a ladder plan is refused, so repeated tickers do not re-read the wallet. */
const LADDER_PLAN_COOLDOWN_MS = 30 * 1000;

const NEUTRAL_MACRO = Object.freeze({ sizeMult: 1.0, tpMult: 1.0, offsetMult: 1.0 });

/**
 * Risk-manager block-reason prefixes that are cap conditions, mapped to the
 * label a cap_reached notification shows. Drawdown pauses are not caps (they
 * send drawdown_pause instead).
 */
const CAP_ALERT_LABELS = {
  asset_cap_exceeded: 'Asset',
  usdc_cap_exceeded: 'USDC',
  cycle_buys_limit_reached: 'Cycle buys',
  daily_buy_limit_reached: 'Daily buys',
};

/**
 * @typedef {import('./regime-engine-context').FundContext} FundContext
 * @typedef {Pick<import('../types').OrderExecutor, 'getPendingCounts'|'placeEntryBid'|'placeLadderOrders'|
 *   'cancelAllEntries'|'getPendingEntries'|'placeTakerBuy'|'getLowestBodyTpPrice'>} EntryExecutor
 * @typedef {{orderId: string, price: number, assetQty: number}} AcceptedEntry
 * @typedef {Pick<FundContext, 'exchange'|'productId'|'isDryRun'|'config'|'logger'|'positionState'|
 *   'marketState'|'engineLocks'|'getPriceIncrement'|'lookupOrNull'|'saveLiveState'|'saveLiveStateGuarded'|'fillLedger'|
 *   'macroRegime'|'cycleResetGeneration'|'flashCancelSweep'|'tpPlacementInFlight'> & {
 *   getAdapter: () => {getAccountBalance: (currency: string) => Promise<{available: number}>},
 *   getOrderExecutor: () => EntryExecutor,
 *   positionSizer: Pick<FundContext['positionSizer'], 'calculateBTCQuantity'|'getRegimeScale'> & {
 *     calculateEntrySize: (...args: Parameters<FundContext['positionSizer']['calculateEntrySize']>) => {sizeUsdc: number, factors?: {liquidityFactor?: number}}
 *   }
 * }} EntryContext
 */

/**
 * @typedef {object} EntryEvaluatorDeps
 * @property {EntryContext} ctx
 * @property {Pick<import('../types').ExchangeConfig, 'minOrderSize'>} exchangeConfig
 * @property {{pair: string}} fundEventData
 * @property {ReturnType<typeof import('../engine/health-monitor').createHealthMonitor>} healthMonitor
 * @property {ReturnType<typeof import('./tail-events').createTailEventsMonitor>} tailEvents
 * @property {ReturnType<typeof import('./regime-detector').createRegimeDetector>} regimeDetector
 * @property {ReturnType<typeof import('./risk-manager').createRiskManager>} riskManager
 * @property {ReturnType<typeof import('./ladder-calculator').createLadderCalculator>} ladderCalculator
 * @property {() => ReturnType<typeof import('../storage/placement-intent-storage').getBlockingPlacementIntents>} blockingPlacementIntents
 * @property {() => () => boolean} captureEntryAdmission
 * @property {() => () => boolean} captureReactiveEntryAdmission
 * @property {() => number} getAllocatedCapital
 * @property {(market: import('../types').MarketState, budget: number, priceIncrement: number) => import('./ladder-calculator').LadderResult} buildLadderFromMarket
 * @property {(generation: number, label: string) => Promise<boolean>} abandonLadderPlacedAcrossReset
 * @property {(placedOrders: Array<any>, label: string) => Promise<boolean>} [abandonLadderPlacedDuringDrain]
 * @property {() => Promise<{success: boolean, message: string}>} [cancelAutoSwitchedLadder] Locked ladder cancel that leaves the entry mode unset
 * @property {import('./aggressiveness-controller').CashPacing} [cashPacing] The fund's Cash Pacing answers (off when absent)
 */

/**
 * @param {EntryEvaluatorDeps} deps
 */
const createEntryEvaluator = ({
  ctx,
  exchangeConfig, fundEventData,
  healthMonitor, tailEvents, regimeDetector, riskManager, ladderCalculator,
  blockingPlacementIntents, captureEntryAdmission, captureReactiveEntryAdmission,
  // Ladder helpers shared with the operator's ladder rebuild
  getAllocatedCapital, buildLadderFromMarket, abandonLadderPlacedAcrossReset,
  abandonLadderPlacedDuringDrain = async () => false,
  cancelAutoSwitchedLadder = async () => ({ success: false, message: 'unavailable' }),
  cashPacing = NO_CASH_PACING,
}) => {
  const {
    exchange, productId, isDryRun, config, logger, positionState,
    engineLocks, positionSizer, getAdapter, getOrderExecutor, getPriceIncrement,
    lookupOrNull, saveLiveState, fillLedger,
  } = ctx;
  const readQuoteBalance = createQuoteBalanceReader({
    isDryRun, config, getAllocatedCapital, getOrderExecutor, getAdapter, lookupOrNull,
  });

  // Log / alert latches owned by entry evaluation (cleared on cycle reset).
  let loggedEntryBlockKinds = new Set();
  let budgetExhaustedWarningLogged = false;
  let announcedCaps = new Set();
  let dailyLimitAlertAt = 0;
  let lowBalancePauseLogged = false;
  let insufficientFundsCooldownUntil = 0; // Cooldown after InsufficientFunds to prevent rapid retry spam
  let rejectionCooldownUntil = 0; // Cooldown after any other clean rejection
  /**
   * The last ladder plan's refusal: no new plan before `until`. Kept after that
   * until a ladder rests, so the same refusal is logged once.
   * @type {{reason: string, until: number}|null}
   */
  let ladderHold = null;
  let autoSwitchLogged = false; // One 'Auto-switch' line per switch; cleared when the trigger goes false
  let autoLadderCalmSince = 0; // When the trigger last went false over an unfilled auto-switched ladder

  /**
   * Evaluate volatility-based entry trigger (mode-aware)
   * Delegates to either reactive or ladder entry evaluation based on config
   */
  const evaluateEntryTrigger = async () => {
    // Prevent concurrent entry evaluations (race condition from rapid ticker updates)
    if (engineLocks.isEntryInProgress()) return;

    minimumBuy.settle(Date.now());

    // A placement whose outcome we could not establish (ambiguous response we
    // could not reconcile, or a crash inside the dispatch window) leaves a
    // durable intent on disk. While one is outstanding, an order we cannot see
    // may be resting live against this fund's capital, so no new entry may be
    // submitted — and because the record is on disk, the guard survives a
    // restart. Monitoring, fill processing, TP repair, cancels and lifecycle
    // operations all keep running; only NEW entries are held.
    if (blockingPlacementIntents().length > 0) return;

    // A one-off ladder whose rungs left by any path but a booked fill (startup
    // recovery, a drain sweep) ends here, so it never turns into an ATH ladder.
    // Skipped while a ladder sweep runs: a rebuild empties the list mid-way.
    if (!engineLocks.isLadderBusy() && getOrderExecutor().getPendingCounts().ladderEntries === 0
      && endOneOffLadderIfDone(positionState)) {
      logger.info(`🔄 [${exchange}] One-off ladder has no rungs left — back to single orders`);
      saveLiveState();
    }

    const autoSwitch = getLadderAutoSwitch(config, ctx.marketState);
    const flatOnAutoMode = !positionState.entryModeOverride && !(positionState.totalAsset > 0)
      && config.entryMode !== 'ladder';
    if (!autoSwitch?.wouldTrigger) autoSwitchLogged = false;
    else if (flatOnAutoMode && !autoSwitchLogged) {
      autoSwitchLogged = true;
      const { volExpansion, threshold } = autoSwitch;
      logger.info(`🔀 [${exchange}] Auto-switch: reactive→ladder (volExpansion=${volExpansion.toFixed(2)}x >= ${threshold}x threshold, rVol=${ctx.marketState.realizedVol.toFixed(4)} baseline=${ctx.marketState.volBaseline.toFixed(4)})`);
    }

    // Synchronous unless a cancel is due, so an ordinary tick reaches the entry path in the same turn.
    const calmCancel = cancelCalmAutoLadder(autoSwitch, flatOnAutoMode);
    if (calmCancel) {
      await calmCancel;
      return;
    }

    const effectiveMode = resolveEffectiveEntryMode(config, ctx.marketState, positionState);
    if (effectiveMode === 'ladder') {
      await evaluateLadderEntry();
    } else {
      await evaluateReactiveEntry();
    }
  };

  /**
   * An auto-switched ladder that never fills would hold reactive entries off
   * forever once volatility decays (the reactive path returns while rungs
   * rest). After the trigger has stayed false for AUTO_LADDER_CALM_MS, cancel
   * it through the locked operator cancel so fills found mid-cancel book as
   * usual. Only a ladder the auto-switch placed on a flat fund qualifies: not
   * a configured ladder, a one-off (operator override) or one with a filled rung.
   * @returns {Promise<void>|null} the cancel, or null when none is due
   */
  const cancelCalmAutoLadder = (autoSwitch, flatOnAutoMode) => {
    const hasRungs = getOrderExecutor().getPendingCounts().ladderEntries > 0
      || /** @type {any[]} */ (positionState.pendingLadderOrders).length > 0;
    const anyFilled = /** @type {NonNullable<typeof positionState.pendingLadderOrders>} */ (positionState.pendingLadderOrders).some((o) => (o.knownFilledSize || 0) > 0);
    if (!autoSwitch || autoSwitch.wouldTrigger || !flatOnAutoMode || !hasRungs || anyFilled
      || engineLocks.isLadderBusy()) {
      autoLadderCalmSince = 0;
      return null;
    }
    const now = Date.now();
    if (!autoLadderCalmSince) autoLadderCalmSince = now;
    if (now - autoLadderCalmSince < AUTO_LADDER_CALM_MS) return null;
    autoLadderCalmSince = now; // a refused or partial cancel retries after another dwell
    return engineLocks.withEntryLock(() => cancelAutoSwitchedLadder()).then((result) => {
      // withEntryLock resolves undefined without running the cancel while a backup fence holds.
      if (result) logger.info(`🧹 [${exchange}] Volatility normalized before the auto-switched ladder filled: ${result.message}`);
    });
  };

  /**
   * Evaluate reactive entry trigger (original volatility-based logic)
   * @param {{fallback?: boolean}} [options] - `fallback`: placed instead of a ladder whose Cash Pacing share is too small
   */
  const evaluateReactiveEntry = async ({ fallback = false } = {}) => {
    // A manual ladder can now start in single-order mode. Its balance read
    // and first placement both precede the switch to ladder mode.
    if (engineLocks.isLadderBusy()) return;
    const now = Date.now();

    // Fund lifecycle guard: when draining/closed, never place new entries
    if (positionState.lifecycle && positionState.lifecycle !== LIFECYCLE.ACTIVE) return;
    // A flash-cancel sweep is pulling reactive bids (#1028): placing one now
    // would race it. The next tick after the sweep settles re-evaluates.
    if (ctx.flashCancelSweep) return;
    // A filled order stops being pending before its position and cost are
    // recorded. A buy placed in between is checked against neither, so it can
    // land inside entryMinGapPct. The next tick after the booking re-evaluates.
    if (engineLocks.getFlags().fillInProgress > 0) return;
    const isAdmitted = captureReactiveEntryAdmission();

    // Before the pending-order guard: a due minimum buy replaces a resting bid.
    // Never in place of a ladder. Null, in this same turn, when nothing is done.
    const minimumBuying = fallback ? null : minimumBuy.attempt(now, isAdmitted);
    if (minimumBuying) {
      await minimumBuying;
      return;
    }

    // Don't place a new reactive entry if there's already a pending entry OR a
    // resting ladder rung on the exchange. ladder_entry orders were previously
    // invisible to this guard, so after ladderAutoSwitch reverted to reactive
    // mode (vol dropped before any rung filled, totalAsset still 0) reactive
    // entries stacked on top of the full-budget ladder — over-committing
    // beyond maxUsdcDeployed (issue #107 M5).
    const pending = getOrderExecutor().getPendingCounts();
    if (pending.entries > 0 || pending.ladderEntries > 0) return;

    // Skip if in insufficient funds cooldown (prevents rapid retry spam on 406 errors)
    if (now < insufficientFundsCooldownUntil) return;
    // Same after any other clean rejection
    if (now < rejectionCooldownUntil) return;

    const waits = reactiveWaits();

    // Minimum interval guard
    if (now - positionState.lastEntryTime < waits.minIntervalMs) return;

    // Operator spacing settings: too close to an open position, or waiting for the last buy to sell
    if (spacingHold(now)) return;

    // Check health
    const healthCheck = healthMonitor.canPlaceEntry();
    if (!healthCheck.allowed) return;

    // Check tail events
    const tailCheck = tailEvents.canPlaceEntry(positionState.cycleBuys);
    if (!tailCheck.allowed) return;

    // Check regime allows entries
    if (!regimeDetector.allowsEntries()) return;

    const trigger = dueTrigger(now, waits);
    if (trigger) {
      await engineLocks.withEntryLock(() => executeEntry(trigger, isAdmitted, { fallback }));
    }
  };

  /**
   * The spacing setting that holds the next single buy, or null. Synchronous, no I/O.
   * @param {number} now
   */
  const spacingHold = (now) => {
    let bidPrice = 0;
    if (config.entryMinGapPct > 0) {
      // Where the bid would rest: the same offset executeEntry places it with.
      const macroMult = ctx.macroRegime ? ctx.macroRegime.getMultipliers() : NEUTRAL_MACRO;
      const offsetBps = entryOffsetBps(ctx.marketState.momentum?.direction || 'neutral', config, macroMult);
      bidPrice = ctx.marketState.bid * (1 - offsetBps / 10_000);
    }
    return entrySpacingHold({
      config, bodies: positionState.celestialBodies, lastFilledBuy: positionState.lastFilledBuy, bidPrice, now,
    });
  };

  /**
   * The reactive waits in force. Cash Pacing stretches both for an order it
   * raised to the minimum size. Synchronous, no I/O.
   * @param {{stretch: number}} [plan] - A plan already made; otherwise one is made only while pacing slows buys
   * @returns {{minIntervalMs: number, maxIntervalMs: number}}
   */
  const reactiveWaits = (plan) => {
    const stretch = plan ? plan.stretch : (cashPacing.getPaceMultiplier() < 1 ? planReactiveEntry().stretch : 1);
    return {
      minIntervalMs: stretchedInterval(config.minIntervalMs, stretch),
      maxIntervalMs: stretchedInterval(config.maxIntervalMs, stretch),
    };
  };

  /**
   * The reactive trigger that is due under these waits, or null: after the
   * minimum wait, a price move of kFactor x ATR from the anchor, or the
   * maximum wait on its own.
   * @param {number} now
   * @param {{minIntervalMs: number, maxIntervalMs: number}} waits
   * @returns {'volatility'|'timer'|null}
   */
  const dueTrigger = (now, waits) => {
    const timeSinceLastEntry = now - positionState.lastEntryTime;
    if (timeSinceLastEntry < waits.minIntervalMs) return null;
    // Calculate price move from anchor
    const priceMove = positionState.anchorPrice > 0
      ? Math.abs(ctx.marketState.lastPrice - positionState.anchorPrice)
      : Infinity;
    if (ctx.marketState.atr1m > 0 && priceMove >= config.kFactor * ctx.marketState.atr1m) return 'volatility';
    return timeSinceLastEntry >= waits.maxIntervalMs ? 'timer' : null;
  };

  /**
   * Evaluate ladder entry - pre-position liquidity ladder
   */
  const evaluateLadderEntry = async () => {
    // Fund lifecycle guard: when draining/closed, never place new entries
    if (positionState.lifecycle && positionState.lifecycle !== LIFECYCLE.ACTIVE) return;
    const isFundAdmitted = captureEntryAdmission();
    const isAdmitted = () => isFundAdmitted() && allowsMacroEntries();
    if (!allowsMacroEntries()) return;

    // Skip if in insufficient funds or rejection cooldown
    if (areEntriesPaused()) return;

    // Skip if any ladder orders are still pending (live rungs or unbooked
    // cancel-time fills awaiting polling).
    if (/** @type {any[]} */ (positionState.pendingLadderOrders).length > 0) {
      ladderHold = null; // A ladder rests, so the last refusal is over (the operator may have rebuilt it)
      return;
    }

    // Without the full-history ATH and the candle metrics the floor and first
    // rung would be guesses, and a placed ladder is not re-planned (#3161).
    if (!isLadderHistoryLoaded(ctx.marketState)) return;

    // Check health
    const healthCheck = healthMonitor.canPlaceEntry();
    if (!healthCheck.allowed) return;

    // Skip tail events check — ladder IS the flash event strategy,
    // orders should stay in place regardless of spread/depth/flash conditions

    // Fund drawdown pause blocks NEW ladders too (the reactive path gets it via
    // canPlaceEntry). Already-resting rungs are left alone.
    if (riskManager.getState().isDrawdownPaused) return;

    // Check regime allows entries
    if (!regimeDetector.allowsEntries()) return;

    // Claim the entry lock BEFORE the first await. Ticker events fire many
    // times per second; the balance fetch below is an async gap, and the
    // evaluateEntryTrigger guard (`if (engineLocks.isEntryInProgress()) return`)
    // only blocks re-entry once this flag is set. Setting it after the await
    // (the old bug) let every tick that landed during the balance round-trip
    // place its own full-budget ladder — multi-x budget over-commitment, with
    // only the last ladder's orders tracked (issue #98). All early-returns from
    // here must clear it, so the rest of the function runs under withEntryLock.
    if (engineLocks.isEntryInProgress()) return;

    // Cash Pacing: when the cap headroom or the last wallet reading already
    // leaves a share below the base size, take the reactive path without a
    // lock or a wallet read here; its interval guard runs before any network call.
    const knownBudget = knownLadderBudget();
    if (pacedShareTooSmall(knownBudget)) {
      await evaluateReactiveEntry({ fallback: true });
      return;
    }
    // Not even a minimum order left: nothing can be placed, so a paced fund
    // waits for the next reading (the macro refresh, every few minutes)
    // instead of reading the wallet on every ticker.
    if (cashPacing.isPacing() && knownBudget < minOrderSize()) return;

    // The last plan was refused: wait before reading the wallet for another one.
    // Checked here so it never holds the Cash Pacing single orders above.
    if (ladderHold && Date.now() < ladderHold.until) return;

    let takeReactivePath = false;
    // A rebuild/cancel/cycle-reset sweep in flight owns the ladder (#766): it
    // may have cleared ladderActive mid-sweep, and placing here would stack a
    // second ladder on the one it is about to place. Skip — the next tick
    // re-evaluates — rather than queue: taken without waiting, so held for the
    // whole placement and a sweep requested meanwhile runs after it.
    await engineLocks.withEntryLock(() => engineLocks.withLadderLock(async () => {
      // A reactive bid or unbooked ladder rung already tracked would stack its
      // cost on top of this ladder (reactive entries take the entry lock too,
      // so under it these counts are stable).
      const preCounts = getOrderExecutor().getPendingCounts();
      if (preCounts.entries > 0 || preCounts.ladderEntries > 0) return;

      // Cycle-buys cap, as in reactive mode: each rung that fills is a cycle
      // buy, so the ladder may not plan more rungs than the cap leaves room for.
      const preflight = checkLadderCycleAndMacro({
        exchange, config, positionState, riskManager, fillLedger, logger, allowsMacroEntries,
      });
      if (!preflight.allowed) {
        if (preflight.riskCheck) reportEntryRiskCheck(preflight.riskCheck);
        return;
      }

      // Calculate remaining budget, capped at actual available balance
      let remainingBudget = config.maxUsdcDeployed - getAllocatedCapital();
      // Check in-memory capital headroom before hitting the exchange balance API.
      // Preserve Cash Pacing's reactive fallback when a small share can still place a single order.
      if (isLadderBudgetShort(remainingBudget)) {
        if (!budgetExhaustedWarningLogged) {
          logger.info(`ℹ️ [${exchange}] Insufficient budget for ladder: $${Math.max(0, remainingBudget).toFixed(2)} remaining under cap < $${config.baseSizeUsdc}`);
          budgetExhaustedWarningLogged = true;
        }
        return;
      }
      const quoteCurrency = getQuoteCurrency(productId);
      const quoteBalance = await readQuoteBalance(quoteCurrency);
      if (!quoteBalance) {
        // Can't verify balance — skip ladder to avoid placing orders we can't fund
        return;
      }
      // A stop/close that landed during the balance await closes admission (#1009).
      if (!isAdmitted()) {
        logger.info(`🚦 [${exchange}] Ladder skipped during the balance preflight — ${ENTRY_NOT_ADMITTED}`);
        return;
      }
      const availableQuote = parseFloat(String(quoteBalance.available)) || 0;
      cashPacing.noteSpendable(spendableQuote(availableQuote));
      remainingBudget = Math.min(remainingBudget, spendableQuote(availableQuote));

      // Too small a paced share: single orders instead, once both locks are released.
      if (pacedShareTooSmall(remainingBudget)) {
        takeReactivePath = true;
        return;
      }

      // Quick sanity check - need at least 1 order worth of budget
      if (cashPacing.pacedLadderBudget(remainingBudget) < config.baseSizeUsdc) {
        startInsufficientFundsCooldown();
        if (!budgetExhaustedWarningLogged) {
          logger.info(`ℹ️ [${exchange}] Insufficient budget for ladder: $${remainingBudget.toFixed(2)} available (${quoteCurrency}=${availableQuote.toFixed(2)}) < $${config.baseSizeUsdc}`);
          budgetExhaustedWarningLogged = true;
        }
        return;
      }

      const placeLadder = async () => {
        const plan = planAdmittedLadder({
          exchange,
          config,
          positionState,
          marketState: ctx.marketState,
          priceIncrement: getPriceIncrement(),
          remainingBudget,
          riskManager,
          fillLedger,
          orderExecutor: getOrderExecutor(),
          logger,
          buildLadderFromMarket,
          allowsMacroEntries,
          preCheckedCycle: true,
        });
        if (!plan.admitted) {
          const reason = String(plan.reason);
          // The risk report logs and alerts a cap once; any other refusal is logged when it starts.
          if (plan.riskCheck) reportEntryRiskCheck(plan.riskCheck);
          else if (ladderHold?.reason !== reason) logger.warn(`⚠️ [${exchange}] ${plan.message}`);
          ladderHold = { reason, until: Date.now() + LADDER_PLAN_COOLDOWN_MS };
          return;
        }
        const ladder = /** @type {import('./ladder-calculator').LadderResult} */ (plan.ladder);

        ladderHold = null;
        // Every ladder-level cap passed (the cycle-buys check above, the asset cap here)
        reportEntryRiskCheck({ allowed: true, reason: null });

        const placement = await placeAndCommitLadder({
          exchange, ctx, ladder, ladderCalculator, orderExecutor: getOrderExecutor(),
          cashPacing, logger, tradeEvents, isAdmitted,
          abandonLadderPlacedAcrossReset, abandonLadderPlacedDuringDrain, saveLiveState,
          isDryRun, saveCancellation: ctx.saveLiveStateGuarded, label: 'Ladder placement', logPrefix: 'Building ladder', placedPrefix: 'Ladder placed',
        });
        if (placement.status === 'not_admitted') {
          logger.info(`🚦 [${exchange}] Ladder not placed — ${ENTRY_NOT_ADMITTED}`);
        } else if (placement.status === 'empty_orders' && !placement.result.pending) {
          pauseAfterRejection(`all ${placement.result.failedCount} ladder orders were rejected`);
        }
      };

      await placeLadder();
    }, { wait: false }));
    // The fund's entry mode is unchanged: the next tick tries the ladder again.
    if (takeReactivePath) await evaluateReactiveEntry({ fallback: true });
  };

  /**
   * True while Cash Pacing is on and a ladder budget that still holds a
   * minimum order leaves a share below the base size, whether pacing cut it
   * or the cash left is that small (an uptrend, or Aggressive and above):
   * single orders then spend it. Never while pacing is off.
   * @param {number} budget - Remaining cash after the cap and wallet limits
   * @returns {boolean}
   */
  const pacedShareTooSmall = (budget) => cashPacing.isPacing()
    && cashPacing.pacedLadderBudget(budget) < config.baseSizeUsdc && budget >= minOrderSize();

  const minOrderSize = () => config.minOrderSizeUsdc || exchangeConfig.minOrderSize || 1;

  /** What a new ladder may spend as far as known now: cap headroom, and the last wallet reading. */
  const knownLadderBudget = () => Math.min(config.maxUsdcDeployed - getAllocatedCapital(), cashPacing.getSpendable() ?? Infinity);

  /**
   * True when a budget is too small for a ladder and no Cash Pacing single
   * order goes out instead. `getEntryGate` reports the same answer.
   * @param {number} budget
   */
  const isLadderBudgetShort = (budget) => cashPacing.pacedLadderBudget(budget) < config.baseSizeUsdc
    && !pacedShareTooSmall(budget);

  /**
   * The limit price a single order placed now would rest at; the best bid when
   * the book is unusable (the executor refuses that order).
   */
  const entryPrice = () => {
    const { bid, ask, momentum } = ctx.marketState;
    const macroMult = ctx.macroRegime?.getMultipliers?.() ?? NEUTRAL_MACRO;
    const offsetBps = entryOffsetBps(momentum?.direction || 'neutral', config, macroMult);
    const entry = computeEntryBid({ bestBid: bid, bestAsk: ask, offsetBps, priceIncrement: getPriceIncrement() });
    return 'price' in entry ? entry.price : bid;
  };

  /**
   * The largest order, in quote, that the asset cap still holds at a price.
   * @param {typeof positionState} position
   * @param {number} price
   */
  const assetRoomUsdc = (position, price) => {
    if (!config.maxAssetExposure) return Infinity;
    const usdc = floorToCent(Math.max(0, config.maxAssetExposure - position.totalAsset) * price);
    // Rounding the quantity can pass the cap by a hair: then one cent less.
    const fits = riskManager.checkAssetCap(position.totalAsset, positionSizer.calculateBTCQuantity(usdc, price)).allowed;
    return fits ? usdc : floorToCent(Math.max(0, usdc - 0.01));
  };

  /**
   * The Daily Buy Limit's alert, when it was sent and its episode still runs:
   * for a day, and until a tenth of the limit, and at least a minimum order, is
   * free again. At the limit, room keeps opening and filling: a little as buys
   * pass 24 hours, and a lot with each sale. A new cycle does not end the
   * episode, and a ladder, which never checks the limit, does not either.
   */
  const announcedDailyLimit = () => {
    const now = Date.now();
    const { dailyBuyLimitUsdc: limitUsdc } = config;
    const runs = now - dailyLimitAlertAt < DAILY_LIMIT_ALERT_GAP_MS
      || dailyBuyAllowance(positionState, limitUsdc, now) < Math.max(minOrderSize(), limitUsdc / 10);
    return [...announcedCaps].filter((key) => key === 'daily_buy_limit_reached' && runs);
  };

  /**
   * Publish cap_reached once per cap-block episode (issue #1030). The risk
   * manager re-evaluates every cap on each entry check, so `reason` (its
   * comma-joined block reasons, '' when allowed) is the complete set of caps
   * blocking right now: a newly present cap alerts, and a cap that cleared is
   * forgotten so hitting it again later alerts again.
   * @param {string} reason
   */
  const announceCapTransitions = (reason) => {
    const blocking = new Map();
    for (const part of reason.split(',')) {
      const match = part.trim().match(/^(\w+):(.+?)>=?(.+)$/);
      if (match && CAP_ALERT_LABELS[match[1]]) {
        blocking.set(match[1], { current: Number(match[2]), limit: Number(match[3]) });
      }
    }
    for (const [capKey, { current, limit }] of blocking) {
      if (!announcedCaps.has(capKey)) {
        tradeEvents.capReached(exchange, CAP_ALERT_LABELS[capKey], current, limit, fundEventData);
        if (capKey === 'daily_buy_limit_reached') dailyLimitAlertAt = Date.now();
      }
    }
    announcedCaps = new Set([...blocking.keys(), ...announcedDailyLimit()]);
  };

  /**
   * Announce and log a risk-check outcome, once per block episode. Shared by
   * the reactive and ladder paths so both alert and log through the same
   * latches.
   * @param {{allowed: boolean, reason: string|null}} riskCheck
   * @returns {boolean} true when the entry is allowed
   */
  const reportEntryRiskCheck = (riskCheck) => {
    const reason = riskCheck.allowed ? '' : String(riskCheck.reason);
    announceCapTransitions(reason);
    if (riskCheck.allowed) {
      loggedEntryBlockKinds = new Set();
      return true;
    }
    // Log once per block episode: only when a new block kind appears, not on
    // every tick while the same caps/pauses persist (values like the drawdown
    // % drift tick to tick, so key on the kind, not the full reason).
    const kinds = new Set(reason.split(',').map((part) => part.trim().split(':')[0]));
    if ([...kinds].some((kind) => !loggedEntryBlockKinds.has(kind))) {
      logger.warn(`⚠️ [${exchange}] Entry blocked: ${reason}`);
    }
    loggedEntryBlockKinds = kinds;
    return false;
  };

  /** Arm the insufficient-funds cooldown; returns its duration in ms. */
  const startInsufficientFundsCooldown = () => {
    const cooldownMs = config.insufficientFundsCooldownMs || 60000;
    insufficientFundsCooldownUntil = Date.now() + cooldownMs;
    return cooldownMs;
  };

  const logInsufficientFundsPause = () => {
    const cooldownMs = startInsufficientFundsCooldown();
    logger.info(`⏸️ [${exchange}] Insufficient funds — pausing entries for ${cooldownMs / 1000}s`);
  };

  /** @param {string} what */
  const pauseAfterRejection = (what) => {
    rejectionCooldownUntil = Date.now() + ENTRY_REJECTION_COOLDOWN_MS;
    logger.warn(`⏸️ [${exchange}] Entry rejected (${what}) — pausing entries for ${ENTRY_REJECTION_COOLDOWN_MS / 1000}s`);
  };

  /** True while the pause after insufficient funds or any other clean rejection runs. */
  const areEntriesPaused = () => Date.now() < Math.max(insufficientFundsCooldownUntil, rejectionCooldownUntil);

  const allowsMacroEntries = () => allowsMacroLadderEntries(() => ctx.macroRegime);

  /**
   * The macro size multiplier a reactive entry uses. While Cash Pacing is on,
   * a downtrend caps macro × liquidity boosts at 1 and an uptrend lifts a
   * MARKUP cut to normal size. A multiplier of 0 stays 0 (entries paused).
   * @param {number} sizeMult - The macro regime's multiplier
   * @param {number} liquidityFactor - The position sizer's averaging-down factor
   * @returns {number}
   */
  const pacedMacroSizeMult = (sizeMult, liquidityFactor) => {
    if (!cashPacing.isPacing() || !ctx.macroRegime) return sizeMult;
    if (cashPacing.isDowntrend()) return boostLimitedMult(sizeMult, liquidityFactor);
    if (cashPacing.isUptrend()) return uptrendMacroMult(ctx.macroRegime.getMode(), sizeMult);
    return sizeMult;
  };

  /**
   * Size a reactive entry before the budget limits, and how much Cash Pacing
   * stretches the waits. Synchronous, no I/O: the interval check runs it on
   * every ticker while pacing slows buys, and executeEntry sizes with it.
   *
   * See pacedEntryRequest for how pacing raises a size below the minimum
   * and stretches the waits.
   */
  const planReactiveEntry = () => {
    const regime = regimeDetector.getMode();
    const sizing = positionSizer.calculateEntrySize({
      regime,
      cycleBuys: positionState.cycleBuys,
      totalCostBasis: positionState.totalCostBasis,
      currentPrice: ctx.marketState.bid,
      avgCostBasis: positionState.avgCostBasis,
    });
    const macroMult = ctx.macroRegime ? ctx.macroRegime.getMultipliers() : NEUTRAL_MACRO;
    const sizeMult = pacedMacroSizeMult(macroMult.sizeMult, sizing.factors?.liquidityFactor ?? 1);
    const paceMult = cashPacing.getPaceMultiplier();
    const minSize = minOrderSize();
    // request: the inputs for sizeEntry, which applies the budget limits.
    const { request, stretch } = pacedEntryRequest({ sizeUsdc: sizing.sizeUsdc, sizeMult, paceMult, minSize });
    return { regime, macroMult, sizeMult, paceMult, minSize, request, stretch };
  };

  /**
   * Size an order: the multiplier, the minimum-size floor / last-order rule,
   * the capital cap, the Daily Buy Limit and the asset cap, then the risk caps'
   * answer for that size. Sends no alert and leaves the position alone: the caller reports
   * `riskCheck` and must pass it to `applyCycleBuysReset`.
   * @param {{sizeUsdc: number, sizeMult: number, minSize: number, price: number, position?: typeof positionState}} order
   *   `position`: judge the limits on this instead of the fund's own position
   * @returns {{sizeUsdc: number, riskCheck: ReturnType<typeof riskManager.canPlaceEntry>}}
   */
  const limitOrderSize = ({ sizeUsdc: requestedUsdc, sizeMult, minSize, price, position = positionState }) => {
    // Rounded down: a fraction of a cent too much is refused by the capital cap check below.
    const remainingBudget = floorToCent(Math.max(0, config.maxUsdcDeployed - position.totalCostBasis));
    let sizeUsdc = sizeEntry({
      sizing: { sizeUsdc: requestedUsdc }, macroMult: { sizeMult }, minSize, remainingBudget,
    });
    // With no room for a minimum order the size stays, so the risk check refuses it and names the limit.
    const dailyRoom = dailyBuyAllowance(position, config.dailyBuyLimitUsdc, Date.now());
    if (dailyRoom >= minSize) sizeUsdc = Math.min(sizeUsdc, dailyRoom);
    const assetRoom = assetRoomUsdc(position, price);
    if (assetRoom >= minSize) sizeUsdc = Math.min(sizeUsdc, assetRoom);

    const assetQty = positionSizer.calculateBTCQuantity(sizeUsdc, price);
    return { sizeUsdc, riskCheck: riskManager.canPlaceEntry(position, assetQty, sizeUsdc) };
  };

  /**
   * Handle cycle buys auto-reset (time-based reset after being at max limit).
   * The risk manager says so once per wait, so every caller of `limitOrderSize`
   * applies it. Only for a passed risk check, so a drawdown pause or exposure
   * cap never resets cycleBuys while entries are blocked (mirrors ladder mode).
   * @param {{shouldResetCycleBuys: boolean}} riskCheck
   */
  const applyCycleBuysReset = ({ shouldResetCycleBuys }) => {
    if (!shouldResetCycleBuys) return;
    logger.info(`🔄 [${exchange}] Cycle buys auto-reset triggered, resetting buys ${positionState.cycleBuys} -> 0`);
    // Record the ledger's buy count so a restart's re-derive keeps the reset (#2487)
    applyCycleBuysAutoReset(positionState, fillLedger);
  };

  /**
   * A reactive entry's size after every limit (`limitOrderSize`), or null when
   * no order may go out. Reports the risk check and applies the cycle-buys reset.
   * @param {ReturnType<typeof planReactiveEntry>} plan
   * @returns {number|null}
   */
  const limitedEntrySize = (plan) => {
    if (plan.macroMult.sizeMult === 0) return null;
    const { sizeUsdc, riskCheck } = limitOrderSize({ ...plan.request, minSize: plan.minSize, price: entryPrice() });

    if (!reportEntryRiskCheck(riskCheck)) return null;
    applyCycleBuysReset(riskCheck);

    // Check for zero/budget-exhausted (with spam protection)
    if (sizeUsdc <= 0) {
      if (!budgetExhaustedWarningLogged) {
        const reason = positionSizer.getRegimeScale(plan.regime) === 0 ? `${plan.regime} regime scale is 0` : 'Budget exhausted';
        logger.info(`ℹ️ [${exchange}] ${reason}`);
        budgetExhaustedWarningLogged = true;
      }
      return null;
    }
    return sizeUsdc;
  };

  /**
   * The wallet's quote balance now, noted for Cash Pacing, or null when it
   * cannot be read.
   * @returns {Promise<number|null>}
   */
  const readAvailableQuote = async () => {
    const quoteBalance = await readQuoteBalance(getQuoteCurrency(productId));
    if (!quoteBalance) return null;
    const availableQuote = quoteBalance.available || 0;
    cashPacing.noteSpendable(spendableQuote(Number(availableQuote)));
    return availableQuote;
  };

  /**
   * Balance preflight (see resolveEntryBudget): cap an entry at the available
   * quote balance (the paper balance in dry-run) so a maxUsdcDeployed cap above
   * funded capital can't make the engine hot-loop on unfundable orders. A
   * wallet below the minimum order pauses entries.
   * @param {number} sizeUsdc
   * @param {number|null} availableQuote
   * @param {number} minSize
   * @returns {number|null} the size to place, or null for no order
   */
  const fundedSize = (sizeUsdc, availableQuote, minSize) => {
    const budget = resolveEntryBudget(sizeUsdc, availableQuote, minSize);
    // Balance unverifiable — skip this entry rather than risk an unfundable order.
    if (budget.action === 'skip') return null;
    if (budget.action === 'cooldown') {
      const cooldownMs = startInsufficientFundsCooldown();
      // Log once per low-balance episode, not on every cooldown re-trigger — the
      // pause re-fires each cycle while the wallet stays underfunded (#187). The
      // flag resets below once an entry can be funded again.
      if (!lowBalancePauseLogged) {
        logger.info(`⏸️ [${exchange}] Wallet ${getQuoteCurrency(productId)} balance $${(availableQuote || 0).toFixed(2)} leaves $${spendableQuote(availableQuote || 0).toFixed(2)} after fee headroom, below min order $${minSize} — pausing entries for ${cooldownMs / 1000}s`);
        lowBalancePauseLogged = true;
      }
      return null;
    }
    lowBalancePauseLogged = false;
    return /** @type {number} */ (budget.sizeUsdc);
  };

  /**
   * Send one order, and pause entries when the exchange refuses it. An executor
   * returns some refusals and throws others: both pause the same way. Any other
   * error is rethrown.
   * @param {() => ReturnType<EntryExecutor['placeTakerBuy']>} send
   * @returns {Promise<AcceptedEntry|null>} the accepted order, or null when there is none to record
   */
  const sendEntry = async (send) => {
    let result;
    try {
      result = await send();
    } catch (err) {
      if (isInsufficientFundsMessage(err.message) || err.status === 406) {
        logInsufficientFundsPause();
        return null;
      }
      // Crypto.com throws its rejections, and Gemini and Coinbase throw on a 4xx.
      // The adapter wrapper has already counted the error toward SAFE mode.
      if (isDefiniteRejectionError(err)) {
        pauseAfterRejection(err.message);
        return null;
      }
      throw err; // Re-throw other errors
    }

    if (result.success) return /** @type {AcceptedEntry} */ (result);
    // Coinbase returns insufficient-funds as {success:false, errorMessage:"INSUFFICIENT_FUND"}
    // rather than throwing — apply the same cooldown so we don't hot-loop on a drained wallet.
    if (isInsufficientFundsMessage(result.errorMessage)) {
      logInsufficientFundsPause();
    } else if (result.notAdmitted) {
      logger.info(`🚦 [${exchange}] Entry not placed — ${ENTRY_NOT_ADMITTED}`);
    } else if (!result.pending && !result.ownSell) {
      // No order exists. A pending outcome is held by its placement intent instead,
      // and a buy stopped by the fund's own sell was never sent.
      pauseAfterRejection(result.errorMessage || 'no reason given');
    }
    return null;
  };

  /**
   * Execute entry
   * @param {string} triggerType - What triggered the entry
   * @param {() => boolean} isFundAdmitted - Entry admission captured when the evaluation began (#1009)
   * @param {{fallback?: boolean}} [options] - `fallback`: placed instead of a ladder whose Cash Pacing share is too small
   */
  const executeEntry = async (triggerType, isFundAdmitted, { fallback = false } = {}) => {
    const isAdmitted = () => isFundAdmitted() && allowsMacroEntries();
    let plan = planReactiveEntry();
    const macroRegime = ctx.macroRegime;
    let sizeUsdc = limitedEntrySize(plan);
    if (sizeUsdc === null) return;

    const availableQuote = await readAvailableQuote();
    // A single order in place of a ladder: the reading that chose it may be
    // stale (cash came back). When this fresh one no longer calls for a single
    // order, place nothing; the next tick's ladder path decides from it.
    if (fallback && availableQuote !== null
      && !pacedShareTooSmall(Math.min(config.maxUsdcDeployed - getAllocatedCapital(), spendableQuote(Number(availableQuote))))) {
      logger.info(`📊 [${exchange}] Cash Pacing single order skipped: the fresh wallet reading leaves the ladder to decide`);
      return;
    }
    // Cash Pacing sized the order and its waits from the last reading, which
    // may be missing (just after a start, or a failed refresh) or stale. Plan
    // again from this one, with the same limits and risk checks, and place
    // nothing while its waits are not over: the noted reading stops the next
    // ticks at the interval guard, before any wallet read.
    if (cashPacing.isPacing() && availableQuote !== null) {
      plan = planReactiveEntry();
      const trigger = dueTrigger(Date.now(), reactiveWaits(plan));
      if (!trigger) return;
      triggerType = trigger;
      sizeUsdc = limitedEntrySize(plan);
      if (sizeUsdc === null) return;
    }
    const { regime, macroMult, minSize } = plan;
    sizeUsdc = fundedSize(sizeUsdc, availableQuote, minSize);
    if (sizeUsdc === null) return;

    // A stop/close that landed during the balance await closes admission (#1009).
    if (!isAdmitted()) {
      logger.info(`🚦 [${exchange}] Entry skipped during the balance preflight — ${ENTRY_NOT_ADMITTED}`);
      return;
    }

    // Dynamic offset based on momentum direction, scaled by the macro offset multiplier
    const momentumDirection = ctx.marketState.momentum?.direction || 'neutral';
    const effectiveOffsetBps = entryOffsetBps(momentumDirection, config, macroMult);

    // Give the bid time proportional to how far below mid it rests: a deep
    // momentum-down bid on the fixed orderStaleMs timer gets cancelled long
    // before price can plausibly reach it (~8% fill at 18bps/120s), defeating
    // the catch-the-dip intent. Floor orderStaleMs, cap maxIntervalMs.
    const entryStaleMs = computeAdaptiveStaleMs(effectiveOffsetBps, ctx.marketState.atr1m, ctx.marketState.lastPrice, config);

    // Read before the placement await: a fill booked during it must not hide
    // that this order opened the position.
    const opensPosition = !(positionState.totalAsset > 0);

    const liveOwnership = {
      onAccepted: (/** @type {{orderId: string, price: number, assetQty: number}} */ accepted) => {
        const previousOrders = positionState.pendingEntryOrders;
        const previousFallback = positionState.ladderFallbackOpened;
        positionState.pendingEntryOrders = [
          ...(previousOrders ?? []),
          { ...accepted, sizeUsdc, placedAt: Date.now(), staleMs: entryStaleMs },
        ];
        // The order that opens the position determines the cycle mode, even
        // when it fills during verification or after a restart.
        if (opensPosition) positionState.ladderFallbackOpened = fallback;
        try {
          saveLiveState();
        } catch (err) {
          positionState.pendingEntryOrders = previousOrders;
          positionState.ladderFallbackOpened = previousFallback;
          throw err;
        }
      },
      onEmptyCancel: (/** @type {string} */ orderId) => {
        const orders = positionState.pendingEntryOrders ?? [];
        const remaining = orders.filter(order => order.orderId !== orderId);
        positionState.pendingEntryOrders = remaining;
        if (opensPosition && remaining.length === 0 && !(positionState.totalAsset > 0)) {
          positionState.ladderFallbackOpened = false;
        }
        // Keep the terminal removal in memory for the periodic save if this write fails.
        if (ctx.saveLiveStateGuarded) ctx.saveLiveStateGuarded('post-only-entry-cancel');
        else saveLiveState();
      },
    };

    const result = await sendEntry(() => getOrderExecutor().placeEntryBid(
      /** @type {number} */ (sizeUsdc), ctx.marketState.bid, ctx.marketState.ask, 0, effectiveOffsetBps, entryStaleMs,
      { isAdmitted, ...(!isDryRun && liveOwnership) }));
    if (!result) return;

    positionState.lastEntryTime = Date.now();
    positionState.anchorPrice = ctx.marketState.lastPrice;
    cashPacing.noteCommitted(sizeUsdc);
    if (isDryRun && opensPosition) positionState.ladderFallbackOpened = fallback;
    if (!isDryRun) saveLiveState();

    const macroLabel = macroRegime ? ` macro=${macroRegime.getMode()}(×${macroMult.sizeMult}${plan.sizeMult !== macroMult.sizeMult ? `→${plan.sizeMult.toFixed(2)}` : ''})` : '';
    const paceLabel = cashPacing.isPacing() ? ` pace=×${plan.paceMult.toFixed(2)}` : '';
    logger.info(`📝 [${exchange}] Entry placed: regime=${regime}${macroLabel}${paceLabel} buys=${positionState.cycleBuys} size=$${sizeUsdc} price=${fmtPrice(result.price)} trigger=${triggerType} momentum=${momentumDirection} offset=${effectiveOffsetBps}bps`);

    tradeEvents.emitTradeEvent('entry_placed', exchange, `$${sizeUsdc} @ ${fmtPrice(result.price)}`, {
      regime,
      macroMode: macroRegime ? macroRegime.getMode() : null,
      macroSizeMult: plan.sizeMult,
      paceMult: plan.paceMult,
      step: positionState.cycleBuys,
      sizeUsdc: sizeUsdc,
      price: result.price,
      trigger: triggerType,
      momentum: momentumDirection,
      offsetBps: effectiveOffsetBps,
    });
  };

  const minimumBuy = createMinimumBuy({
    ctx, healthMonitor, tailEvents, regimeDetector, blockingPlacementIntents, cashPacing,
    areEntriesPaused, allowsMacroEntries, minOrderSize, planReactiveEntry, limitOrderSize, applyCycleBuysReset,
    readAvailableQuote, fundedSize, sendEntry,
  });

  /**
   * What the Daily Buy Limit shows on the dashboard, or null while it is off.
   * Filled buys only: a resting bid that uses the last room has bought nothing.
   */
  const dailyBuyStatus = () => {
    const { dailyBuyLimitUsdc: limitUsdc } = config;
    if (!(limitUsdc > 0)) return null;
    const { celestialBodies } = positionState;
    const now = Date.now();
    return {
      heldUsdc: heldFromLastDay(celestialBodies, now),
      limitUsdc,
      reached: dailyBuyAllowance({ celestialBodies }, limitUsdc, now) < minOrderSize(),
    };
  };

  /**
   * Entry gates the dashboard cannot see in the rest of the status payload.
   * Read-only: reports what the paths above would refuse on right now.
   */
  const getEntryGate = () => {
    // A cap is reached once not even a minimum order fits under it.
    const minSize = minOrderSize();
    const price = entryPrice();
    const isLadder = resolveEffectiveEntryMode(config, ctx.marketState, positionState) === 'ladder';
    // Ladder rungs resting on the exchange: no single order goes out, and no new ladder is needed.
    const hasRestingLadder = Boolean(positionState.pendingLadderOrders?.length);
    // A ladder fund buys single orders while its Cash Pacing share is too small.
    const singleOrders = !hasRestingLadder && (!isLadder || pacedShareTooSmall(knownLadderBudget()));
    // Resting rungs can still buy, whatever a new ladder would need.
    const ladderShort = !hasRestingLadder && !singleOrders
      && isLadderBudgetShort(config.maxUsdcDeployed - getAllocatedCapital());
    return {
      // Single-order rules apply. False while ladder rungs rest: no single order goes out then.
      singleOrders,
      assetCapReached: price > 0
        ? assetRoomUsdc(positionState, price) < minSize
        : !riskManager.checkAssetCap(positionState.totalAsset, 0).allowed,
      capitalCapReached: ladderShort || !riskManager.checkUSDCCap(positionState.totalCostBasis, minSize).allowed,
      // The regime leaves a buy no size. A ladder is not sized by the scales,
      // but a regime that allows no entries still stops it.
      sizeIsZero: !regimeDetector.allowsEntries()
        || (singleOrders && positionSizer.getRegimeScale(regimeDetector.getMode()) === 0),
      // Why the last ladder plan placed nothing, while that answer is fresh and no rungs rest.
      ladderHold: !hasRestingLadder && !singleOrders && ladderHold && ladderHold.until > Date.now() ? ladderHold : null,
      // A paced ladder waits for the next wallet reading without arming the cooldown.
      insufficientFunds: isLadder && !hasRestingLadder && cashPacing.isPacing()
        && (cashPacing.getSpendable() ?? Infinity) < minSize,
      insufficientFundsUntil: insufficientFundsCooldownUntil > Date.now() ? insufficientFundsCooldownUntil : null,
      rejectedUntil: rejectionCooldownUntil > Date.now() ? rejectionCooldownUntil : null,
      // The reactive maximum wait in force (Cash Pacing may stretch it).
      maxIntervalMs: reactiveWaits().maxIntervalMs,
      macroPaused: !allowsMacroEntries(),
      // Holds only single buys.
      spacingHold: spacingHold(Date.now()),
      // A flash move holds only the buys after a cycle's first.
      scalingDisabled: positionState.cycleBuys > 0 && tailEvents.isScalingDisabled().disabled,
      // Holds only a new ladder; rungs already resting are not waiting for it.
      ladderHistoryPending: !hasRestingLadder && !isLadderHistoryLoaded(ctx.marketState),
      dailyBuy: dailyBuyStatus(),
      minimumBuy: minimumBuy.describe(Date.now()),
    };
  };

  /** Reset per-cycle log / alert latches on cycle turnover. */
  const resetCycleLatches = () => {
    loggedEntryBlockKinds = new Set();
    budgetExhaustedWarningLogged = false;
    announcedCaps = new Set(announcedDailyLimit());
    // Reset the low-balance pause throttle on cycle reset too (not only on the
    // funded-entry path): an earlier guard (risk/budget) can return before the
    // balance preflight, so without this a recovered-then-redrained wallet could
    // suppress the next distinct low-balance episode's log (#187 review).
    lowBalancePauseLogged = false;
    ladderHold = null;
    autoSwitchLogged = false;
    autoLadderCalmSince = 0;
  };

  /** @returns {string[]} */
  const getAnnouncedCaps = () => [...announcedCaps];

  /** @param {unknown} saved */
  const restoreAnnouncedCaps = (saved) => {
    announcedCaps = new Set(Array.isArray(saved)
      ? saved.filter(key => Object.hasOwn(CAP_ALERT_LABELS, key))
      : []);
    dailyLimitAlertAt = Date.now(); // not saved, so a restored alert's day starts now
  };

  const clearAnnouncedCaps = () => { announcedCaps.clear(); };

  return {
    evaluateEntryTrigger,
    evaluateLadderEntry,
    getEntryGate,
    resetCycleLatches,
    getAnnouncedCaps,
    restoreAnnouncedCaps,
    clearAnnouncedCaps,
    _test: {
      getLoggedEntryBlockKinds: () => new Set(loggedEntryBlockKinds),
      getBudgetExhaustedWarningLogged: () => budgetExhaustedWarningLogged,
      getAnnouncedCaps: () => new Set(announcedCaps),
      getLowBalancePauseLogged: () => lowBalancePauseLogged,
    },
  };
};

module.exports = { createEntryEvaluator, CAP_ALERT_LABELS, AUTO_LADDER_CALM_MS, ENTRY_REJECTION_COOLDOWN_MS, LADDER_PLAN_COOLDOWN_MS };
