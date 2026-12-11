// @ts-check
/**
 * Applies planned cycle repairs to one fill ledger (issue #1613).
 * The owner supplies its live maps and scalar state accessors. This module
 * retains the original mutation and persist order: apply, legacy link, save.
 */
const { planCycleRecalculation, planLegacyCycleLinks } = require('./fill-ledger-recalc');

const createCycleApplication = (state) => {
  const { fills, cycleIndex, logger, exchange, cycleCompletionRatio,
    setDirty, bumpLedgerVersion, persist } = state;
  const linkLegacyCycleBuys = (cycleDetails) => {
    // Auto-link buys to sells within completed cycles (planLegacyCycleLinks in
    // fill-ledger-recalc.js decides which, the same decision a preview prices).
    const links = planLegacyCycleLinks(
      fills.values(), new Set(cycleDetails.map(d => d.cycleId)), state.currentCycleId);
    for (const [fill, sellId] of links) {
      fill.sellOrderId = sellId;
      setDirty();
      bumpLedgerVersion();
    }
    const linkedCount = links.size;
    if (linkedCount > 0) {
      logger.info(`🔗 [${exchange}] Linked ${linkedCount} buys to their cycle sells`, {
        linkedCount,
      });
    }
    return linkedCount;
  };

  /**
   * Plan a recalculation against the ledger's fills and live cycle
   * (fill-ledger-recalc.js, issue #1335). Never mutates ledger state.
   * @param {{liveCycleId?: string|null, liveCycleStartedAt?: number|null, includeBodyOwnedBuys?: boolean}} [options]
   * @returns {import('./fill-ledger-recalc').CycleRecalculationPlan}
   */
  const planRecalculation = (options = {}) => planCycleRecalculation({
    fills: fills.values(),
    liveCycleId: state.currentCycleId,
    liveCycleStartedAt: state.currentCycleStartedAt,
    cycleCompletionRatio,
    baseCurrency: state.baseCurrency,
    ...options,
  });

  /**
   * Apply a recalculation plan to the ledger: stamp attributed and recovered
   * fills with their cycles, assign inherited annotations, adopt a recovered
   * live cycle when there was none, renumber, and keep cycleIndex, the
   * dirty flag and the ledger version in step. Does not auto-link or persist.
   * @param {import('./fill-ledger-recalc').CycleRecalculationPlan} plan
   */
  const applyRecalculationPlan = (plan) => {
    const { attributed, patches, liveCycleOrphansAttributed, orphanCycles, orphanFillCount, renumbering } = plan;
    for (const [fill, patch] of patches) {
      Object.assign(fill, patch);
      setDirty();
      bumpLedgerVersion();
    }
    for (const { fill, cycleId, reason } of attributed) {
      fill.cycleId = cycleId;
      // Record HOW the cycle was chosen. A 'timeframe' fold has no linkage to
      // any engine order — sync-fills imports every trade on the pair, manual
      // ones included — so boot's orphan-buy → body merge must not adopt it
      // and place a TP for it (R2 in docs/pnl-architecture.md).
      fill.cycleAttribution = reason;
      if (!cycleIndex.has(cycleId)) cycleIndex.set(cycleId, new Set());
      cycleIndex.get(cycleId).add(fill.tradeId);
      setDirty();
      bumpLedgerVersion();
    }
    if (attributed.length > 0) {
      logger.info(`🔧 [${exchange}] Attributed ${attributed.length} orphan fills to existing cycles (${liveCycleOrphansAttributed} into live cycle ${state.currentCycleId})`, {
        attributed: attributed.length,
        liveCycleOrphansAttributed,
        cycleId: state.currentCycleId,
      });
    }

    if (orphanCycles.length > 0) {
      logger.info(`🔧 [${exchange}] Split ${orphanFillCount} orphan fills into ${orphanCycles.length} cycles`, {
        orphanFillCount,
        orphanCycleCount: orphanCycles.length,
      });
      for (const { cycleId, fills: cycleFills } of orphanCycles) {
        // Assign cycle ID to all fills in this cycle
        if (!cycleIndex.has(cycleId)) cycleIndex.set(cycleId, new Set());
        for (const fill of cycleFills) {
          fill.cycleId = cycleId;
          fills.set(fill.tradeId, fill);
          cycleIndex.get(cycleId).add(fill.tradeId);
          setDirty();
          bumpLedgerVersion();
        }
      }
      // The plan only adopts a recovered cycle when there was no live cycle
      // to preserve (#675).
      if (plan.adoptedCycleId !== null) {
        state.currentCycleId = plan.adoptedCycleId;
        state.currentCycleStartedAt = null;
      }
      const completedCycleCount = orphanCycles.filter(c => c.fills.some(f => f.side === 'sell')).length;
      logger.info(`🔧 [${exchange}] Assigned ${orphanFillCount} orphan fills to recovered cycles, found ${completedCycleCount} completed cycles`, {
        orphansFixed: orphanFillCount,
        completedCycleCount,
      });
    }

    if (renumbering) {
      const { idMap, nextCycleNumber: cycleNum, renumbered } = renumbering;
      if (renumbered > 0) {
        cycleIndex.clear();
        for (const fill of Array.from(fills.values())) {
          if (fill.cycleId && idMap.has(fill.cycleId)) {
            fill.cycleId = idMap.get(fill.cycleId);
            fills.set(fill.tradeId, fill);
            setDirty();
            bumpLedgerVersion();
          }
          if (fill.cycleId) {
            if (!cycleIndex.has(fill.cycleId)) cycleIndex.set(fill.cycleId, new Set());
            cycleIndex.get(fill.cycleId).add(fill.tradeId);
          }
        }
        if (state.currentCycleId && idMap.has(state.currentCycleId)) {
          state.currentCycleId = idMap.get(state.currentCycleId);
        }
        logger.info(`🔢 [${exchange}] Renumbered ${renumbered} cycles to sequential IDs (cycle-1 through cycle-${cycleNum - 1})`, {
          renumbered,
          firstCycleId: 'cycle-1',
          lastCycleId: `cycle-${cycleNum - 1}`,
        });
      }
      state.nextCycleNumber = cycleNum;
    }
  };

  /**
   * Recalculate cycles from fill history: plan (fill-ledger-recalc.js), apply
   * the plan, auto-link legacy core buys within completed cycles, persist.
   * See planCycleRecalculation for the attribution / recovery / renumbering
   * rules.
   * @returns {{cyclesCompleted: number, cycleDetails: Array<{cycleId: string, buys: number, sells: number, pnl: number, holdbackAsset: number}>, orphansFixed: number, orphansAttributed: number, liveCycleOrphansAttributed: number, activeCycleId: string|null, idMap: Object<string, string>}}
   */
  const recalculateCycles = () => {
    const plan = planRecalculation();
    applyRecalculationPlan(plan);
    const { cycleDetails, orphansFixed } = plan;
    const linkedCount = linkLegacyCycleBuys(cycleDetails);

    if (orphansFixed > 0 || linkedCount > 0 || plan.patches.size > 0) {
      persist();
    }

    return {
      cyclesCompleted: cycleDetails.length,
      cycleDetails,
      orphansFixed,
      // Orphans placed into existing cycles / into the live cycle (#705).
      // A non-zero live count changes live-cycle membership: callers must
      // resync their position counters (cycleBuys, totals) from the ledger.
      orphansAttributed: plan.attributed.length,
      liveCycleOrphansAttributed: plan.liveCycleOrphansAttributed,
      activeCycleId: state.currentCycleId,
      // old → new cycle ID for every cycle the renumbering renamed. Callers
      // holding a durable cycle ID (positionState.activeCycleId) must re-point
      // it through this map, or the next restart restores a stale name (#675).
      idMap: plan.idMap,
    };
  };

  return { planRecalculation, recalculateCycles };
};

module.exports = { createCycleApplication };
