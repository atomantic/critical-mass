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
 * (without waiting) for a ladder. Admission is captured through the engine's
 * own `captureEntryAdmission` / `captureReactiveEntryAdmission`, and an
 * unresolved placement intent still holds every new entry
 * (`blockingPlacementIntents`). Sizing, the risk-cap check, the balance
 * preflight and the executor call run in the same order.
 *
 * `ctx` (FundContext) holds fund identity, config, durable/runtime state,
 * caches, locks, and live runtime views (`ctx.marketState`, `ctx.macroRegime`,
 * `ctx.cycleResetGeneration`, `ctx.flashCancelSweep`). The entry log / alert
 * latches (`loggedEntryBlockKinds`, `budgetExhaustedWarningLogged`,
 * `announcedCaps`, `lowBalancePauseLogged`) and the insufficient-funds and
 * rejection cooldowns live here in their owning module; the engine resets the
 * latches on cycle turnover and reads/restores `announcedCaps` with persisted
 * episode state.
 */

const { getQuoteCurrency } = require('../config/config-utils');
const { getDeployedCapitalRatio } = require('./auto-aggressiveness');
const { isDefiniteRejectionError } = require('../engine/health-monitor');
const { LIFECYCLE } = require('./regime-state-store');
const { applyCycleBuysAutoReset } = require('../ledger/cycle-buys-baseline');
const { tradeEvents } = require('../trade-events');
const { fmtCurrency: fmtPrice, ENTRY_NOT_ADMITTED } = require('../shared-utils');
const { computeAdaptiveStaleMs } = require('./volatility-utils');
const { allowsMacroLadderEntries, checkLadderCycleAndMacro, isLadderHistoryLoaded, planAdmittedLadder } = require('./ladder-admission');
const {
  resolveEntryBudget, isInsufficientFundsMessage, sizeEntry, entryOffsetBps,
  getLadderAutoSwitch, resolveEffectiveEntryMode, endOneOffLadderIfDone, floorToCent, spendableQuote,
  createQuoteBalanceReader,
} = require('./regime-pure-helpers');

/** Dwell with the auto-switch trigger false before an unfilled auto ladder is cancelled (~5 metrics ticks). */
const AUTO_LADDER_CALM_MS = 5 * 60 * 1000;

/** Pause after the exchange cleanly rejects an entry, so the next ticker does not send it again. */
const ENTRY_REJECTION_COOLDOWN_MS = 30 * 1000;

/**
 * Risk-manager block-reason prefixes that are cap conditions, mapped to the
 * label a cap_reached notification shows. Drawdown pauses are not caps.
 */
const CAP_ALERT_LABELS = {
  asset_cap_exceeded: 'Asset',
  usdc_cap_exceeded: 'USDC',
  cycle_buys_limit_reached: 'Cycle buys',
};

/**
 * @typedef {import('./regime-engine-context').FundContext} FundContext
 * @typedef {Pick<import('../types').OrderExecutor, 'getPendingCounts'|'placeEntryBid'|'placeLadderOrders'>} EntryExecutor
 * @typedef {Pick<FundContext, 'exchange'|'productId'|'isDryRun'|'config'|'logger'|'positionState'|
 *   'marketState'|'engineLocks'|'getPriceIncrement'|'lookupOrNull'|'saveLiveState'|'fillLedger'|
 *   'macroRegime'|'cycleResetGeneration'|'flashCancelSweep'> & {
 *   getAdapter: () => {getAccountBalance: (currency: string) => Promise<{available: number}>},
 *   getOrderExecutor: () => EntryExecutor,
 *   positionSizer: Pick<FundContext['positionSizer'], 'calculateBTCQuantity'> & {
 *     calculateEntrySize: (...args: Parameters<FundContext['positionSizer']['calculateEntrySize']>) => {sizeUsdc: number}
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
 * @property {(market: import('../types').MarketState, budget: number, priceIncrement: number, allocatedCapital?: number) => import('./ladder-calculator').LadderResult} buildLadderFromMarket
 * @property {(generation: number, label: string) => Promise<boolean>} abandonLadderPlacedAcrossReset
 * @property {(placedOrders: Array<any>, label: string) => Promise<boolean>} [abandonLadderPlacedDuringDrain]
 * @property {() => Promise<{success: boolean, message: string}>} [cancelAutoSwitchedLadder] Locked ladder cancel that leaves the entry mode unset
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
  let lowBalancePauseLogged = false;
  let insufficientFundsCooldownUntil = 0; // Cooldown after InsufficientFunds to prevent rapid retry spam
  let rejectionCooldownUntil = 0; // Cooldown after any other clean rejection
  let autoSwitchLogged = false; // One 'Auto-switch' line per switch; cleared when the trigger goes false
  let autoLadderCalmSince = 0; // When the trigger last went false over an unfilled auto-switched ladder

  /**
   * Evaluate volatility-based entry trigger (mode-aware)
   * Delegates to either reactive or ladder entry evaluation based on config
   */
  const evaluateEntryTrigger = async () => {
    // Prevent concurrent entry evaluations (race condition from rapid ticker updates)
    if (engineLocks.isEntryInProgress()) return;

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
   */
  const evaluateReactiveEntry = async () => {
    // A manual ladder can now start in single-order mode. Its balance read
    // and first placement both precede the switch to ladder mode.
    if (engineLocks.isLadderBusy()) return;
    const now = Date.now();

    // Fund lifecycle guard: when draining/closed, never place new entries
    if (positionState.lifecycle && positionState.lifecycle !== LIFECYCLE.ACTIVE) return;
    // A flash-cancel sweep is pulling reactive bids (#1028): placing one now
    // would race it. The next tick after the sweep settles re-evaluates.
    if (ctx.flashCancelSweep) return;
    const isAdmitted = captureReactiveEntryAdmission();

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

    const timeSinceLastEntry = now - positionState.lastEntryTime;

    // Minimum interval guard
    if (timeSinceLastEntry < config.minIntervalMs) return;

    // Check health
    const healthCheck = healthMonitor.canPlaceEntry();
    if (!healthCheck.allowed) return;

    // Check tail events
    const tailCheck = tailEvents.canPlaceEntry(positionState.cycleBuys);
    if (!tailCheck.allowed) return;

    // Check regime allows entries
    if (!regimeDetector.allowsEntries()) return;

    // Calculate price move from anchor
    const priceMove = positionState.anchorPrice > 0
      ? Math.abs(ctx.marketState.lastPrice - positionState.anchorPrice)
      : Infinity;

    const volTrigger = ctx.marketState.atr1m > 0 && priceMove >= config.kFactor * ctx.marketState.atr1m;
    const timeTrigger = timeSinceLastEntry >= config.maxIntervalMs;

    if (volTrigger || timeTrigger) {
      await engineLocks.withEntryLock(() =>
        executeEntry(volTrigger ? 'volatility' : 'timer', isAdmitted)
      );
    }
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
    if (Date.now() < Math.max(insufficientFundsCooldownUntil, rejectionCooldownUntil)) return;

    // Skip if any ladder orders are still pending (live rungs or unbooked
    // cancel-time fills awaiting polling).
    if (/** @type {any[]} */ (positionState.pendingLadderOrders).length > 0) {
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
      remainingBudget = Math.min(remainingBudget, spendableQuote(availableQuote));

      // Quick sanity check - need at least 1 order worth of budget
      if (remainingBudget < config.baseSizeUsdc) {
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
          if (plan.riskCheck) reportEntryRiskCheck(plan.riskCheck);
          else if (plan.reason === 'empty_ladder' && !budgetExhaustedWarningLogged) {
            logger.info(`ℹ️ [${exchange}] Ladder build produced 0 levels for budget $${remainingBudget.toFixed(2)}`);
            budgetExhaustedWarningLogged = true;
          }
          return;
        }
        const ladder = /** @type {import('./ladder-calculator').LadderResult} */ (plan.ladder);

        // Every ladder-level cap passed (the cycle-buys check above, the asset cap here)
        reportEntryRiskCheck({ allowed: true, reason: null });

        logger.info(`📊 [${exchange}] Building ladder: ${ladderCalculator.getSummary(ladder)}`);

        // Place ladder orders
        const generationAtPlace = ctx.cycleResetGeneration;
        const result = await getOrderExecutor().placeLadderOrders(ladder.levels, { isAdmitted });
        if (await abandonLadderPlacedAcrossReset(generationAtPlace, 'Ladder placement')) return;
        if (await abandonLadderPlacedDuringDrain(result.orders, 'Ladder placement')) return;
        // Admission closed before any rung went out: nothing to track. Rungs
        // that DID go out are recorded below like any ladder, so their fills
        // and cancels reconcile normally.
        if (result.notAdmitted && result.orders.length === 0) {
          logger.info(`🚦 [${exchange}] Ladder not placed — ${ENTRY_NOT_ADMITTED}`);
          return;
        }
        // Nothing rests, so there is no ladder to record or announce. An
        // unresolved first rung is already held by its placement intent.
        if (result.orders.length === 0) {
          if (!result.pending) pauseAfterRejection(`all ${result.failedCount} ladder orders were rejected`);
          return;
        }

        // Update position state
        positionState.ladderActive = true;
        positionState.ladderPlacedAt = Date.now();
        positionState.ladderLowerBound = ladder.lowerBound;
        positionState.pendingLadderOrders = result.orders;

        logger.info(`📊 [${exchange}] Ladder placed: ${result.orders.length} levels from ${fmtPrice(ctx.marketState.lastPrice)} to ${fmtPrice(ladder.lowerBound)}${result.failedCount > 0 ? ` (${result.failedCount} failed)` : ''}`);

        tradeEvents.emitTradeEvent('ladder_placed', exchange, `${result.orders.length} levels to ${fmtPrice(ladder.lowerBound)}`, {
          levels: result.orders.length,
          topPrice: ctx.marketState.lastPrice,
          bottomPrice: ladder.lowerBound,
          lowerBoundPct: ladder.lowerBoundPct,
          totalBudget: ladder.totalBudget,
          failedCount: result.failedCount,
        });

        // Persist state
        saveLiveState();
      };

      await placeLadder();
    }, { wait: false }));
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
      }
    }
    announcedCaps = new Set(blocking.keys());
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

  const allowsMacroEntries = () => allowsMacroLadderEntries(() => ctx.macroRegime);

  /**
   * Execute entry
   * @param {string} triggerType - What triggered the entry
   * @param {() => boolean} isFundAdmitted - Entry admission captured when the evaluation began (#1009)
   */
  const executeEntry = async (triggerType, isFundAdmitted) => {
    const isAdmitted = () => isFundAdmitted() && allowsMacroEntries();
    const regime = regimeDetector.getMode();

    // Calculate size (apply macro multiplier to sizing)
    const sizing = positionSizer.calculateEntrySize({
      regime,
      cycleBuys: positionState.cycleBuys,
      totalCostBasis: positionState.totalCostBasis,
      currentPrice: ctx.marketState.bid,
      avgCostBasis: positionState.avgCostBasis,
    });

    const macroRegime = ctx.macroRegime;
    // Apply macro regime size multiplier, then the minimum-size floor / last-order rule
    const macroMult = macroRegime ? macroRegime.getMultipliers() : { sizeMult: 1.0, tpMult: 1.0, offsetMult: 1.0 };
    if (macroMult.sizeMult === 0) return;
    const minSize = config.minOrderSizeUsdc || exchangeConfig.minOrderSize || 1;
    // Rounded down: a fraction of a cent too much is refused by the capital cap check below.
    const remainingBudget = floorToCent(Math.max(0, config.maxUsdcDeployed - positionState.totalCostBasis));
    // Auto-aggressiveness (Phase 3): depression-score multiplier damped by the capital governor
    const deployedRatio = getDeployedCapitalRatio(positionState.totalCostBasis, config.maxUsdcDeployed);
    const autoMult = macroRegime?.getAutoSizeMult ? macroRegime.getAutoSizeMult(deployedRatio) : { active: false, multiplier: 1 };
    const entryMult = { ...macroMult, sizeMult: macroMult.sizeMult * autoMult.multiplier };
    sizing.sizeUsdc = sizeEntry({ sizing, macroMult: entryMult, minSize, remainingBudget });
    // A boost must never push a buy past the remaining budget
    if (autoMult.active && remainingBudget >= minSize) sizing.sizeUsdc = Math.min(sizing.sizeUsdc, remainingBudget);

    // Check risk caps
    const assetQty = positionSizer.calculateBTCQuantity(sizing.sizeUsdc, ctx.marketState.bid);
    const riskCheck = riskManager.canPlaceEntry(positionState, assetQty, sizing.sizeUsdc);

    if (!reportEntryRiskCheck(riskCheck)) return;

    // Handle cycle buys auto-reset (time-based reset after being at max limit).
    // Runs only after the risk check passes so a drawdown pause or exposure cap
    // never resets cycleBuys while entries are blocked (mirrors ladder mode).
    if (riskCheck.shouldResetCycleBuys) {
      logger.info(`🔄 [${exchange}] Cycle buys auto-reset triggered, resetting buys ${positionState.cycleBuys} -> 0`);
      // Record the ledger's buy count so a restart's re-derive keeps the reset (#2487)
      applyCycleBuysAutoReset(positionState, fillLedger);
    }

    // Check for zero/budget-exhausted (with spam protection)
    if (sizing.sizeUsdc <= 0) {
      if (!budgetExhaustedWarningLogged) {
        logger.info(`ℹ️ [${exchange}] Budget exhausted`);
        budgetExhaustedWarningLogged = true;
      }
      return;
    }

    // Balance preflight (see resolveEntryBudget): cap entries at the available
    // quote balance (the paper balance in dry-run) so a maxUsdcDeployed cap above
    // funded capital can't make the engine hot-loop on unfundable orders.
    // Mirror the ladder path.
    const quoteCurrency = getQuoteCurrency(productId);
    const quoteBalance = await readQuoteBalance(quoteCurrency);
    const availableQuote = quoteBalance ? (quoteBalance.available || 0) : null;
    const budget = resolveEntryBudget(sizing.sizeUsdc, availableQuote, minSize);
    if (budget.action === 'skip') {
      // Balance unverifiable — skip this entry rather than risk an unfundable order.
      return;
    }
    if (budget.action === 'cooldown') {
      const cooldownMs = startInsufficientFundsCooldown();
      // Log once per low-balance episode, not on every cooldown re-trigger — the
      // pause re-fires each cycle while the wallet stays underfunded (#187). The
      // flag resets below once an entry can be funded again.
      if (!lowBalancePauseLogged) {
        logger.info(`⏸️ [${exchange}] Wallet ${quoteCurrency} balance $${(availableQuote || 0).toFixed(2)} leaves $${spendableQuote(availableQuote || 0).toFixed(2)} after fee headroom, below min order $${minSize} — pausing entries for ${cooldownMs / 1000}s`);
        lowBalancePauseLogged = true;
      }
      return;
    }
    lowBalancePauseLogged = false;
    sizing.sizeUsdc = /** @type {number} */ (budget.sizeUsdc);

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

    // Place entry with dynamic offset
    let result;
    try {
      result = await getOrderExecutor().placeEntryBid(sizing.sizeUsdc, ctx.marketState.bid, ctx.marketState.ask, 0, effectiveOffsetBps, entryStaleMs, { isAdmitted });
    } catch (err) {
      if (isInsufficientFundsMessage(err.message) || err.status === 406) {
        logInsufficientFundsPause();
        return;
      }
      // Crypto.com throws its rejections, and Gemini and Coinbase throw on a 4xx.
      // The adapter wrapper has already counted the error toward SAFE mode.
      if (isDefiniteRejectionError(err)) {
        pauseAfterRejection(err.message);
        return;
      }
      throw err; // Re-throw other errors
    }

    // Coinbase returns insufficient-funds as {success:false, errorMessage:"INSUFFICIENT_FUND"}
    // rather than throwing — apply the same cooldown so we don't hot-loop on a drained wallet.
    if (result && result.success === false && isInsufficientFundsMessage(result.errorMessage)) {
      logInsufficientFundsPause();
      return;
    }

    if (result.notAdmitted) {
      logger.info(`🚦 [${exchange}] Entry not placed — ${ENTRY_NOT_ADMITTED}`);
      return;
    }

    // An accepted bid is tracked even if admission closed while its response
    // was pending: the order is live on the exchange and must reconcile.
    if (result.success) {
      positionState.lastEntryTime = Date.now();
      positionState.anchorPrice = ctx.marketState.lastPrice;

      // Persist entry order to state for recovery across restarts
      if (!isDryRun) {
        if (!positionState.pendingEntryOrders) positionState.pendingEntryOrders = [];
        positionState.pendingEntryOrders.push({
          orderId: result.orderId,
          price: result.price,
          assetQty: result.assetQty,
          sizeUsdc: sizing.sizeUsdc,
          placedAt: Date.now(),
          // The adaptive window this bid was placed with, so a restart re-arms
          // the same deadline instead of the orderStaleMs floor.
          staleMs: entryStaleMs,
        });
        saveLiveState();
      }

      const macroLabel = macroRegime ? ` macro=${macroRegime.getMode()}(×${macroMult.sizeMult})` : '';
      const autoLabel = autoMult.active ? ` auto=×${autoMult.multiplier.toFixed(2)}(gov ${autoMult.governor.toFixed(2)})` : '';
      logger.info(`📝 [${exchange}] Entry placed: regime=${regime}${macroLabel}${autoLabel} buys=${positionState.cycleBuys} size=$${sizing.sizeUsdc} price=${fmtPrice(result.price)} trigger=${triggerType} momentum=${momentumDirection} offset=${effectiveOffsetBps}bps`);

      tradeEvents.emitTradeEvent('entry_placed', exchange, `$${sizing.sizeUsdc} @ ${fmtPrice(result.price)}`, {
        regime,
        macroMode: macroRegime ? macroRegime.getMode() : null,
        macroSizeMult: macroMult.sizeMult,
        autoSizeMult: autoMult.multiplier,
        step: positionState.cycleBuys,
        sizeUsdc: sizing.sizeUsdc,
        price: result.price,
        trigger: triggerType,
        momentum: momentumDirection,
        offsetBps: effectiveOffsetBps,
      });
    } else if (!result.pending) {
      // No order exists. A pending outcome is held by its placement intent instead.
      pauseAfterRejection(result.errorMessage || 'no reason given');
    }
  };

  /**
   * Entry gates the dashboard cannot see in the rest of the status payload.
   * Read-only: reports what the paths above would refuse on right now.
   */
  const getEntryGate = () => {
    // A cap is reached once not even a minimum order fits under it.
    const minSize = config.minOrderSizeUsdc || exchangeConfig.minOrderSize || 1;
    const minQty = ctx.marketState.bid > 0 ? minSize / ctx.marketState.bid : 0;
    return {
      assetCapReached: !riskManager.checkAssetCap(positionState.totalAsset, minQty).allowed,
      capitalCapReached: !riskManager.checkUSDCCap(positionState.totalCostBasis, minSize).allowed,
      insufficientFundsUntil: insufficientFundsCooldownUntil > Date.now() ? insufficientFundsCooldownUntil : null,
      rejectedUntil: rejectionCooldownUntil > Date.now() ? rejectionCooldownUntil : null,
      macroPaused: !allowsMacroEntries(),
      // A flash move holds only the buys after a cycle's first.
      scalingDisabled: positionState.cycleBuys > 0 && tailEvents.isScalingDisabled().disabled,
      // Holds only a new ladder; rungs already resting are not waiting for it.
      ladderHistoryPending: !positionState.pendingLadderOrders?.length && !isLadderHistoryLoaded(ctx.marketState),
    };
  };

  /** Reset per-cycle log / alert latches on cycle turnover. */
  const resetCycleLatches = () => {
    loggedEntryBlockKinds = new Set();
    budgetExhaustedWarningLogged = false;
    announcedCaps = new Set();
    // Reset the low-balance pause throttle on cycle reset too (not only on the
    // funded-entry path): an earlier guard (risk/budget) can return before the
    // balance preflight, so without this a recovered-then-redrained wallet could
    // suppress the next distinct low-balance episode's log (#187 review).
    lowBalancePauseLogged = false;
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

module.exports = { createEntryEvaluator, CAP_ALERT_LABELS, AUTO_LADDER_CALM_MS, ENTRY_REJECTION_COOLDOWN_MS };
