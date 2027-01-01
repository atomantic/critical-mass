// @ts-check
/**
 * Recovery pass (Recovery Targets): run after each live reconcile tick, once
 * its TP safety net is done. Two phases:
 *
 * 1. Re-place, under the reconcile lock. That lock blocks merges but lets
 *    fills proceed, and the reconcile pass re-places TPs under it too. Each
 *    eligible stranded body's sell is adopted as its recovery target when it
 *    already sits within the re-target step, or cancelled and re-placed. Only
 *    a clean cancel is followed by a placement; any other outcome keeps its
 *    existing handling. placeBodyTp prices the new sell, never below the
 *    body's floor, and strands a newly stranded body itself.
 * 2. Collapse, under one merge-lock hold. It merges one group of stranded
 *    bodies aiming at the same moving average into the largest of them in one
 *    batchRollupBodies call, as Collapse All does. A refused merge or an
 *    unplaced sell backs off five minutes; a busy lock is not a failure.
 *
 * Decisions come from the pure planner (recovery-targets.js). A body with a
 * manual target, gated by the orphan gate, with a TP placement in flight or
 * with a TP sale pending reconciliation is left alone.
 *
 * Every exchange call awaits, so the pass re-checks that it is still active
 * (setting on, engine running) before each body and before the collapse, and
 * the merge re-checks it around its own exchange calls. Inactive before a sell
 * is cancelled, it stops quietly. A sell it already cancelled is always
 * re-placed.
 */
const { decideRecoveryAction, pickCollapseGroup, anyLevel, expectedRecoveryLevels } = require('./recovery-targets');
const { RECOVERY_SOURCE_LABELS } = require('../../shared/recovery-sources.mjs');
const { tradeEvents } = require('../trade-events');
const { fmtCurrency: fmtPrice } = require('../shared-utils');
const { hasPendingTpExecution } = require('./regime-pure-helpers');
const { fetchOrdersByIds } = require('../adapters/base-adapter');
const { mapWithConcurrencySettled } = require('../concurrency');

/** @typedef {import('./celestial-hierarchy').CelestialBody} CelestialBody */
/** @typedef {'disabled'|'dry-run'|'not-running'|'in-flight'|'busy'|'safe-mode'|'metrics-fetch-failed'|'no-levels'|'no-price'} RecoverySkipReason */
/** @typedef {{source: import('./recovery-targets').RecoveryLevelName, targetId: string, mergeIds: string[]}} CollapseGroup */
/** @typedef {{skipped?: RecoverySkipReason, adopted: string[], retargeted: string[], collapsed: CollapseGroup|null}} RecoveryPassResult */

/** Backoff after a failed auto-collapse merge. */
const COLLAPSE_RETRY_MS = 300_000;
/** Bounded concurrency cap for per-body take-profit exchange operations. */
const BODY_TP_CONCURRENCY = 5;

/** @typedef {import('./regime-engine-context').FundContext} FundContext */
/** @typedef {Pick<FundContext, 'exchange'|'pair'|'isDryRun'|'tpPlacementInFlight'|'isRunning'|
 *   'lastMetricsFetchFailed'|'lookupOrNull'|'saveLiveState'|'placeBodyTp'|'cancelBodyTpForReplace'> & {
 *   config: Pick<FundContext['config'], 'recoveryTargetsEnabled'|'recoveryStrandedPct'|'recoveryRetargetPct'> & Partial<Pick<FundContext['config'], 'longTermBiasEnabled'>>,
 *   logger: Pick<FundContext['logger'], 'info'|'warn'>,
 *   positionState: Pick<FundContext['positionState'], 'celestialBodies'>,
 *   marketState: { lastPrice: number },
 *   macroRegime: { getRecoveryLevels: () => import('./recovery-targets').RecoveryLevels } | null,
 *   engineLocks: Pick<FundContext['engineLocks'], 'isMutatingPosition'|'withMergeLock'|'withReconcileLock'>,
 *   orphanGate: Pick<FundContext['orphanGate'], 'blocks'>,
 *   getAdapter: () => {getOrder: (id: string) => Promise<Pick<import('../types').OrderDetails,'filledSize'>>}
 * }} RecoveryPassContext */
/**
 * @typedef {{
 *   target: CelestialBody,
 *   sources: CelestialBody[],
 *   label?: string,
 *   prefetchedOrders?: Map<string, {filledSize?: number}|null>,
 *   canContinue?: () => boolean,
 *   isTargetEligible?: (body: CelestialBody) => boolean,
 *   isSourceEligible?: (body: CelestialBody) => boolean,
 * }} BatchRollupOpts
 * @typedef {{
 *   success: boolean,
 *   mergedCount: number,
 *   mergedIds: string[],
 *   finalBody: object|null,
 *   refusal: string|null,
 *   unsold: boolean,
 *   targetFailed: boolean,
 * }} BatchRollupResult
 */
/**
 * @param {{
 *   ctx: RecoveryPassContext,
 *   planBodyTp: ReturnType<typeof import('./regime-tp-placement').createTpPlacement>['planBodyTp'],
 *   batchRollupBodies: (opts: BatchRollupOpts) => Promise<BatchRollupResult>,
 *   isSafeMode: () => boolean,
 *   now?: () => number,
 * }} deps
 * @returns {{ runRecoveryPass: () => Promise<RecoveryPassResult>, getCollapseRetryAfter: () => number }}
 */
const createRecoveryPass = ({
  ctx, planBodyTp, batchRollupBodies, isSafeMode, now = Date.now,
}) => {
  const {
    exchange, pair, isDryRun, config, logger, positionState, tpPlacementInFlight,
    engineLocks, orphanGate, getAdapter, lookupOrNull, saveLiveState, placeBodyTp, cancelBodyTpForReplace,
  } = ctx;
  let passInFlight = false;
  let collapseRetryAfter = 0;

  /** @param {RecoverySkipReason} skipped @returns {RecoveryPassResult} */
  const skip = (skipped) => ({ skipped, adopted: [], retargeted: [], collapsed: null });

  const bodies = () => positionState.celestialBodies || [];

  /** The setting is still on and the engine still running. Not active is not a failure: no backoff. */
  const isActive = () => config.recoveryTargetsEnabled === true && ctx.isRunning;

  /**
   * An auto body with a resting TP that nothing else is working on.
   * @param {CelestialBody} body
   */
  const isEligible = (body) => !!body.tpOrderId && body.tpPrice > 0 && body.manualTpPct == null
    && !orphanGate.blocks(body.id)
    && !tpPlacementInFlight.has(body.id)
    && !hasPendingTpExecution(body);

  /**
   * Still fit to merge in a collapse group aiming at `source`: an eligible
   * body whose settled (not pending) recovery target is that level.
   * @param {CelestialBody|undefined} body
   * @param {import('./recovery-targets').RecoveryLevelName} source
   */
  const isCollapsible = (body, source) => !!body && isEligible(body)
    && body.recovery?.source === source && !body.recovery.reshapePending;

  /**
   * @param {CelestialBody} body
   * @param {'adopt'|'retarget'} kind
   * @param {number} fromPrice - The resting sell's price before the pass
   */
  const announceTarget = (body, kind, fromPrice) => {
    const { source } = body.recovery;
    const toPrice = body.tpPrice;
    const id8 = body.id.slice(-8);
    const label = RECOVERY_SOURCE_LABELS[source];
    const message = kind === 'adopt'
      ? `Recovery target: body ${id8} keeps its sell at ${fmtPrice(toPrice)} (${label})`
      : `Recovery target: body ${id8} sell ${fmtPrice(fromPrice)} → ${fmtPrice(toPrice)} (${label})`;
    logger.info(`🧭 [${exchange}] ${message}`, { bodyId: body.id, source, fromPrice, toPrice, kind });
    tradeEvents.emitTradeEvent('body_recovery_target', exchange, message, {
      pair, bodyId: body.id, tier: body.tier, source, fromPrice, toPrice, kind,
    });
  };

  /**
   * Adopt or re-target each eligible body's sell, in array order.
   * @param {import('./recovery-targets').RecoveryLevels} levels
   * @param {number} lastPrice
   */
  const replaceSells = async (levels, lastPrice) => {
    /** @type {string[]} */
    const adopted = [];
    /** @type {string[]} */
    const retargeted = [];
    const expected = expectedRecoveryLevels(config);
    const strandedPct = config.recoveryStrandedPct ?? 10;
    const retargetPct = config.recoveryRetargetPct ?? 1.5;
    let changed = false;
    try {
      const settled = await mapWithConcurrencySettled(
        [...bodies()],
        BODY_TP_CONCURRENCY,
        /**
         * @param {CelestialBody} body
         * @returns {Promise<{kind: 'adopt'|'retarget', id: string}|null>}
         */
        async (body) => {
          if (!bodies().includes(body) || !isEligible(body)) return null;
          const floorPlan = planBodyTp(body, { overrideTpPct: 0, mayCross: true });
          if (floorPlan.skip) return null;
          const action = decideRecoveryAction({
            recovery: body.recovery, avgPrice: body.avgPrice, restingTpPrice: body.tpPrice, lastPrice, levels,
            expected, floor: floorPlan.tpPrice, strandedPct, retargetPct, now: now(),
          });
          if (action.kind === 'none') return null;
          changed = true;
          const fromPrice = body.tpPrice;
          if (action.kind === 'adopt') {
            body.recovery = action.recovery;
            announceTarget(body, 'adopt', fromPrice);
            return { kind: 'adopt', id: body.id };
          }
          // Set before the cancel, so a re-place by the cancel's own outcome
          // handling (a sale booked during the cancel) uses the new target too.
          const previousRecovery = body.recovery;
          const previousOrderId = body.tpOrderId;
          if (action.recovery) body.recovery = action.recovery;
          let outcome;
          try {
            outcome = await cancelBodyTpForReplace(body, 'Recovery retarget');
          } finally {
            // An unresolved cancel leaves the old sell live. Keep its target
            // label, unless a fill or hand-back already changed the body.
            if ((!outcome || outcome === 'unresolved') && body.tpOrderId === previousOrderId
                && body.recovery === action.recovery) {
              if (previousRecovery) body.recovery = previousRecovery;
              else delete body.recovery;
            }
          }
          if (outcome !== 'cancelled') return null;
          // The sell is gone: re-place it even if the pass went inactive during
          // the cancel, so the body is never left without a TP.
          if (await placeBodyTp(body)) {
            if (body.recovery) announceTarget(body, 'retarget', fromPrice);
            return { kind: 'retarget', id: body.id };
          }
          return null;
        },
        isActive
      );
      if (settled.hasError) throw settled.firstError;
      for (const entry of settled.results) {
        if (entry.status !== 'fulfilled' || !entry.value) continue;
        if (entry.value.kind === 'adopt') adopted.push(entry.value.id);
        else retargeted.push(entry.value.id);
      }
    } finally {
      if (changed) saveLiveState();
    }
    return { adopted, retargeted };
  };

  /**
   * Merge one group of stranded bodies aiming at the same level into its
   * largest member.
   * @returns {Promise<CollapseGroup|null>}
   */
  const collapseOneGroup = async () => {
    if (!isActive() || now() < collapseRetryAfter) return null;
    // A fill that started during the re-place phase finishes first: a merge
    // never waits on fills. Busy, not failed: no backoff.
    if (engineLocks.isMutatingPosition()) return null;
    const candidates = bodies().filter(isEligible);
    const group = pickCollapseGroup(candidates);
    if (!group) return null;
    const members = [group.targetId, ...group.mergeIds].map((id) => candidates.find((b) => b.id === id));
    /** @type {CollapseGroup|null} */
    let collapsed = null;
    // A busy lock never runs this callback, so it sets no backoff.
    await engineLocks.withMergeLock(async () => {
      const outcomes = await fetchOrdersByIds(
        getAdapter(),
        members.map((b) => b?.tpOrderId),
        {
          context: 'auto-collapse group',
          onWarn: (msg, meta) => logger.warn(`⚠️ [${exchange}] ${msg}`, meta),
        }
      );
      /** @type {Map<string, {filledSize?: number}|null>} */
      const prefetchedOrders = new Map();
      for (const member of members) {
        if (!member?.tpOrderId) continue;
        const outcome = outcomes.get(member.tpOrderId);
        prefetchedOrders.set(
          member.tpOrderId,
          await lookupOrNull(
            'getOrder',
            member.tpOrderId,
            outcome?.status === 'rejected'
              ? Promise.reject(outcome.reason)
              : Promise.resolve(outcome?.value ?? null),
          ),
        );
      }
      // An unknown or partially filled TP would refuse the merge; the lookups
      // awaited, so the runtime filters are re-checked too.
      const clear = members.filter((b) => {
        const order = b?.tpOrderId ? prefetchedOrders.get(b.tpOrderId) : null;
        return order && !(order.filledSize > 0) && bodies().includes(b) && isEligible(b);
      });
      const pick = pickCollapseGroup(clear);
      // Also stops quietly if the pass went inactive during the lookups.
      if (!pick || !isActive()) return;
      const result = await batchRollupBodies({
        target: /** @type {CelestialBody} */ (clear.find((b) => b.id === pick.targetId)),
        sources: clear.filter((b) => pick.mergeIds.includes(b.id)),
        label: 'Auto-collapse',
        prefetchedOrders,
        canContinue: isActive,
        isTargetEligible: (b) => isCollapsible(b, pick.source),
        isSourceEligible: (b) => isCollapsible(b, pick.source),
      }).catch((err) => ({ mergedIds: /** @type {string[]} */ ([]), refusal: err.message, unsold: false }));
      if (result.refusal) {
        logger.warn(`⚠️ [${exchange}] Auto-collapse stopped: ${result.refusal} — retrying in 5 min`, { source: pick.source, targetId: pick.targetId });
      }
      if (result.refusal || result.unsold) collapseRetryAfter = now() + COLLAPSE_RETRY_MS;
      const merged = result.mergedIds;
      if (!merged.length) return;
      collapsed = { ...pick, mergeIds: merged };
      const tpPrice = bodies().find((b) => b.id === pick.targetId)?.tpPrice || 0;
      const count = merged.length + 1;
      const message = `Auto-collapse: ${count} bodies aiming at the ${RECOVERY_SOURCE_LABELS[pick.source]} merged into ${pick.targetId.slice(-8)}${tpPrice > 0 ? `, sell at ${fmtPrice(tpPrice)}` : ''}`;
      logger.info(`🧲 [${exchange}] ${message}`, { source: pick.source, targetId: pick.targetId, mergeIds: merged, tpPrice });
      tradeEvents.emitTradeEvent('body_auto_collapse', exchange, message, {
        pair, count, source: pick.source, targetBodyId: pick.targetId, tpPrice,
      });
    }, { refuseDuringFill: true });
    return collapsed;
  };

  /** @returns {Promise<RecoveryPassResult>} */
  const runRecoveryPass = async () => {
    if (config.recoveryTargetsEnabled !== true) return skip('disabled');
    if (isDryRun) return skip('dry-run');
    if (!ctx.isRunning) return skip('not-running');
    if (passInFlight) return skip('in-flight');
    if (engineLocks.isMutatingPosition()) return skip('busy');
    if (isSafeMode()) return skip('safe-mode');
    if (ctx.lastMetricsFetchFailed) return skip('metrics-fetch-failed');
    const levels = ctx.macroRegime?.getRecoveryLevels() ?? null;
    if (!anyLevel(levels)) return skip('no-levels');
    const { lastPrice } = ctx.marketState;
    if (!(lastPrice > 0)) return skip('no-price');

    passInFlight = true;
    try {
      // A busy reconcile lock returns undefined without running the phase.
      const replaced = await engineLocks.withReconcileLock(() => replaceSells(levels, lastPrice));
      if (!replaced) return skip('busy');
      return { ...replaced, collapsed: await collapseOneGroup() };
    } finally {
      passInFlight = false;
    }
  };

  return { runRecoveryPass, getCollapseRetryAfter: () => collapseRetryAfter };
};

module.exports = { createRecoveryPass };
