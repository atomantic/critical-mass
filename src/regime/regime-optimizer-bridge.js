// @ts-check
'use strict';

/**
 * The bridge from booked fills and cycle closes to the TP and size
 * optimizers, and from their adjustments back to the fund's config. Extracted
 * verbatim from regime-engine (issue #3015): the fill paths (live sell
 * booking, dry-run fills) call `recordBodyFillForOptimizer` and
 * `recordCycleForSizeOptimizer`, then re-save through
 * `resaveAfterSizeOptimizerLive` / `resaveAfterSizeOptimizerDryRun`; the
 * metrics tick applies volatility adjustments through `handleTpAdjustment`.
 *
 * An adjustment updates the in-memory `config` (the engine's own object) and,
 * outside dry-run, persists it to config.json (#2516). Nothing here books P&L.
 *
 * The adapter is read through `ctx.getAdapter()` because the engine reassigns
 * that binding; `getAllocatedCapital` is an accessor because the engine
 * declares it after this factory runs.
 */

const { updateRegimeConfig, getQuoteCurrency, getConfiguredFunds, loadConfig, normalizeExchangeBlock } = require('../config/config-utils');
const { tradeEvents } = require('../trade-events');
const { validateSizingFields } = require('./regime-sizing-contract');

/** @typedef {import('./regime-engine-context').FundContext} FundContext */

/**
 * @typedef {object} OptimizerBridgeDeps
 * @property {FundContext} ctx
 * @property {Record<string, any>} fundEventData - Fund identity stamped on trade events
 * @property {ReturnType<typeof import('./tp-optimizer').createTpOptimizer>} tpOptimizer
 * @property {ReturnType<typeof import('./size-optimizer').createSizeOptimizer>} sizeOptimizer
 * @property {<T>(label: string, run: () => Promise<T>) => Promise<T>} fencedWrite
 * @property {() => number} getAllocatedCapital
 * @property {(label: string) => void} saveLiveStateGuarded
 * @property {() => void} saveDryRunState
 */

/**
 * @param {OptimizerBridgeDeps} deps
 */
const createOptimizerBridge = ({
  ctx,
  fundEventData, tpOptimizer, sizeOptimizer,
  fencedWrite, getAllocatedCapital, saveLiveStateGuarded, saveDryRunState,
}) => {
  const { exchange, pair, productId, fundLabel, isDryRun, config, logger, positionState, marketState, fillLedger, lookupOrNull } = ctx;

  /**
   * Handle TP optimizer adjustment
   * Updates in-memory config and persists to config.json
   * @param {Object} adjustment - Adjustment from optimizer
   */
  const handleTpAdjustment = (adjustment) => {
    // Update in-memory config
    config.tpMinPercent = adjustment.tpMinPercent;
    config.tpMaxPercent = adjustment.tpMaxPercent;
    config.holdbackRatio = adjustment.holdbackRatio;

    // Persist to config.json — never from dry-run: paper tuning must not
    // leak into the live config the fund reverts to (#2516).
    if (!isDryRun) updateRegimeConfig(exchange, pair, {
      tpMinPercent: adjustment.tpMinPercent,
      tpMaxPercent: adjustment.tpMaxPercent,
      holdbackRatio: adjustment.holdbackRatio,
    });

    tradeEvents.emitTradeEvent('tp_adjusted', exchange, `TP adjusted: ${adjustment.tpMinPercent}%-${adjustment.tpMaxPercent}%`, {
      ...fundEventData,
      tpMinPercent: adjustment.tpMinPercent,
      tpMaxPercent: adjustment.tpMaxPercent,
      holdbackRatio: adjustment.holdbackRatio,
      reason: adjustment.reason,
    });
  };

  /**
   * Handle Size optimizer adjustment
   * Updates in-memory config and persists to config.json
   * @param {Object} adjustment - Adjustment from optimizer
   */
  const handleSizeAdjustment = (adjustment) => {
    // Reject adjustments that manual saves would refuse, before touching
    // memory or persistence (issue #867).
    const sizingErrors = validateSizingFields(adjustment);
    if (sizingErrors.length > 0) {
      logger.warn(`⚠️ [${exchange}] Size adjustment rejected, config unchanged: ${sizingErrors.join("; ")}`);
      return;
    }

    const updates = {
      baseSizeUsdc: adjustment.baseSizeUsdc,
      maxUsdcDeployed: adjustment.maxUsdcDeployed,
    };

    // Optionally update max cycle buys
    if (adjustment.maxCycleBuys !== undefined) {
      updates.maxCycleBuys = adjustment.maxCycleBuys;
      config.maxCycleBuys = adjustment.maxCycleBuys;
    }

    // Update in-memory config
    config.baseSizeUsdc = adjustment.baseSizeUsdc;
    config.maxUsdcDeployed = adjustment.maxUsdcDeployed;

    // Persist to config.json (never from dry-run, #2516)
    if (!isDryRun) updateRegimeConfig(exchange, pair, updates);

    tradeEvents.emitTradeEvent('size_adjusted', exchange, `Size adjusted: base=$${adjustment.baseSizeUsdc}`, {
      ...fundEventData,
      baseSizeUsdc: adjustment.baseSizeUsdc,
      maxUsdcDeployed: adjustment.maxUsdcDeployed,
      maxCycleBuys: adjustment.maxCycleBuys,
      reason: adjustment.reason,
    });
  };

  /**
   * Record a completed body TP for the TP optimizer.
   * @param {{entryPrice: number, fillPrice: number, closesCycle: boolean}} fill
   */
  const recordBodyFillForOptimizer = ({ entryPrice, fillPrice, closesCycle }) => {
    if (!config.tpAutoManaged) return;

    const adjustment = tpOptimizer.recordBodyFill({
      actualTpPct: entryPrice > 0 ? (fillPrice / entryPrice - 1) * 100 : 0,
      closesCycle,
      atr5m: marketState.atr5m,
      lastPrice: marketState.lastPrice,
    });

    if (adjustment) {
      handleTpAdjustment(adjustment);
    }
  };

  /**
   * Record cycle completion for Size optimizer
   *
   * Build the optimizer's equity input from verified free quote and open fund
   * commitments. Feeding the configured cap back in would shrink it on every
   * evaluation (#694).
   *
   * @param {{stepsUsed: number}} cycleData
   * @returns {Promise<void>}
   */
  const recordCycleForSizeOptimizer = (cycleData) => fencedWrite(`engine-size-optimizer:${fundLabel}`, async () => {
    if (!config.sizeAutoManaged) return;

    // getAccountBalance is ACCOUNT-wide, not fund-scoped (same caveat as
    // checkPositionCoverage in regime-drift-monitor). With two+ funds on this
    // exchange sharing
    // a quote currency (e.g. BTC-USDC and ETH-USDC both settling in USDC),
    // each fund's optimizer would otherwise see the WHOLE shared wallet and
    // could independently ratchet its OWN maxUsdcDeployed up toward ~90% of
    // that shared total — over-committing capital across sibling funds
    // (issue #694). Skip the fetch in that case, the same way
    // checkPositionCoverage skips its check, rather than act on unsound data.
    //
    // A fund's configured identity `pair` and its actual traded `productId`
    // can differ by quote currency (a documented, supported override — see
    // productIdMatchesPair in config-utils.js), so comparing raw `f.pair`
    // quote currencies can UNDER-count true sharing.
    // Resolve each candidate's EFFECTIVE traded quote from its RAW per-pair
    // config block, not getFundConfig()/getRegimeConfig() (both DEFAULTS/
    // regime-merged results, so `.productId` is NEVER falsy there — it
    // silently reads back DEFAULTS.productId = 'BTC-USDC' for any fund with
    // no explicit override, making `|| f.pair` dead code and misclassifying
    // every such fund as quoting USDC; this exact trap was already
    // worked around the same way in config-snapshot.js buildConfigSnapshot —
    // the fund's raw `productId`, falling back to its pair).
    const quoteCurrency = getQuoteCurrency(productId);
    const sharingQuote = getConfiguredFunds()
      .filter(f => f.exchange === exchange)
      .filter(f => {
        const rawBlock = normalizeExchangeBlock(loadConfig().exchanges?.[f.exchange] || {}).pairs?.[f.pair];
        return getQuoteCurrency(rawBlock?.productId ?? f.pair) === quoteCurrency;
      });

    // A failed/unavailable/ambiguous fetch (including an adapter with no
    // getAccountBalance at all — some test/legacy adapters) passes 0. When
    // the fetch was skipped for sharing ambiguity specifically, ALSO force
    // sizeOptimizer's cached lastKnownBalance back to unset — a fund that
    // used to be the sole holder of this quote currency (balance previously
    // recorded) but now shares it with a newly-added sibling must not keep
    // evaluating against that now-unscoped stale value forever. A plain
    // fetch failure/missing method is NOT forced this way
    // — sizeOptimizer.recordCycle() already treats availableBalance<=0 there
    // as "no fresh reading" and correctly keeps the last verified balance,
    // since a transient failure is expected to recover on its own.
    // A paper fund has no wallet of its own: the real one must not size it, and
    // its remaining paper balance would shrink the cap on every evaluation
    // (#694). Dry-run takes no reading, so its sizing never moves (#3145).
    const balanceAmbiguous = sharingQuote.length > 1;
    const skipBalance = isDryRun || balanceAmbiguous;
    const quoteBalance = !skipBalance
      ? await lookupOrNull('getAccountBalance', quoteCurrency, ctx.getAdapter().getAccountBalance(quoteCurrency))
      : null;
    const availableQuote = quoteBalance ? Number(quoteBalance.available ?? NaN) : NaN;

    // This now runs AFTER resetCycle() at every call site (issue #694) —
    // every caller awaits resetCycle() but then invokes this
    // function WITHOUT awaiting it (fire-and-forget, .catch()'d at the call
    // site) so its own network round-trip (adapter.getAccountBalance, up to
    // a 30s exchange timeout) never delays the caller's own
    // saveLiveState()/fillLedger.persist()/saveDryRunState() from durably
    // persisting the already-completed cycle close. A
    // crash during this call loses only this one best-effort optimizer stats
    // sample, never P&L-critical state. Any throw here (sizeOptimizer.
    // recordCycle()'s own bookkeeping, or handleSizeAdjustment()'s
    // updateRegimeConfig disk write) is therefore also caught and swallowed
    // internally, so it can never become an unhandled rejection.
    try {
      // Also drops a reading restored from saved state.
      if (skipBalance) {
        sizeOptimizer.invalidateBalance();
      }
      // Open bodies are valued at cost. The wallet's free quote already
      // excludes live buy holds, so add the remaining commitments once.
      let fundEquity = 0;
      if (Number.isFinite(availableQuote) && availableQuote >= 0) {
        fundEquity = availableQuote + getAllocatedCapital();
        // Partial-fill booking shrinks these tracked rows by the cost
        // booked into a body, so sizeUsdc is already the remaining hold.
        for (const order of [...(positionState.pendingEntryOrders || []), ...(positionState.pendingLadderOrders || [])]) {
          fundEquity += order.sizeUsdc || 0;
        }
      }
      const adjustment = sizeOptimizer.recordCycle({
        stepsUsed: cycleData.stepsUsed || 0,
        completedAt: Date.now(),
        availableBalance: fundEquity,
      });

      if (adjustment) {
        handleSizeAdjustment(adjustment);
      }
    } catch (err) {
      logger.warn(`⚠️ [${exchange}] Size optimizer recording failed (non-fatal): ${err.message}`, { error: err.message });
    }
  });

  /**
   * Re-save after recordCycleForSizeOptimizer's detached (fire-and-forget)
   * call resolves, so its result isn't left only in memory (issue #694).
   * Guarded: this runs inside a `.finally()` on a promise
   * chain nobody awaits, so an unguarded throw (e.g. a disk fault —
   * ENOSPC/EACCES/EROFS — surfacing from saveLiveState()/fillLedger.persist())
   * would be a genuinely unhandled promise rejection, which can crash a live
   * trading process with resting orders on the exchange — precisely the
   * hazard saveLiveStateGuarded exists to prevent for every other background
   * caller in the engine.
   */
  const resaveAfterSizeOptimizerLive = () => {
    try {
      saveLiveStateGuarded('size-optimizer-record');
      fillLedger.persist();
    } catch (err) {
      logger.warn(`⚠️ [${exchange}] Post-size-optimizer state save failed (non-fatal): ${err.message}`, { error: err.message });
    }
  };
  const resaveAfterSizeOptimizerDryRun = () => {
    try {
      saveDryRunState();
    } catch (err) {
      logger.warn(`⚠️ [${exchange}] Post-size-optimizer dry-run state save failed (non-fatal): ${err.message}`, { error: err.message });
    }
  };

  return {
    handleTpAdjustment,
    handleSizeAdjustment,
    recordBodyFillForOptimizer,
    recordCycleForSizeOptimizer,
    resaveAfterSizeOptimizerLive,
    resaveAfterSizeOptimizerDryRun,
  };
};

module.exports = { createOptimizerBridge };
