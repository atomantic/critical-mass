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
 * 2. Collapse, under one merge-lock hold, as rollupAllBodies does. It merges
 *    one group of stranded bodies aiming at the same moving average into the
 *    largest of them, through manualMergeBody (which re-enters the hold). A
 *    failed merge stops the group and backs off five minutes, as
 *    consolidateDustBodies does; a busy lock is not a failure.
 *
 * Decisions come from the pure planner (recovery-targets.js). A body with a
 * manual target, gated by the orphan gate, with a TP placement in flight or
 * with a TP sale pending reconciliation is left alone.
 *
 * Every exchange call awaits, so the pass re-checks that it is still active
 * (setting on, engine running) before each body, before the collapse and
 * before each merge, and stops quietly once it is not. A sell it already
 * cancelled is always re-placed.
 */
const { decideRecoveryAction, pickCollapseGroup, anyLevel, expectedRecoveryLevels } = require('./recovery-targets');
const { RECOVERY_SOURCE_LABELS } = require('../../shared/recovery-sources.mjs');
const { tradeEvents } = require('../trade-events');
const { fmtCurrency: fmtPrice } = require('../shared-utils');

/** @typedef {import('./celestial-hierarchy').CelestialBody} CelestialBody */
/** @typedef {'disabled'|'dry-run'|'not-running'|'in-flight'|'busy'|'safe-mode'|'metrics-fetch-failed'|'no-levels'|'no-price'} RecoverySkipReason */
/** @typedef {{source: import('./recovery-targets').RecoveryLevelName, targetId: string, mergeIds: string[]}} CollapseGroup */
/** @typedef {{skipped?: RecoverySkipReason, adopted: string[], retargeted: string[], collapsed: CollapseGroup|null}} RecoveryPassResult */

/** Backoff after a failed auto-collapse merge. */
const COLLAPSE_RETRY_MS = 300_000;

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
 *   placeBodyTpWithRetry: ReturnType<typeof import('./regime-tp-placement').createTpPlacement>['placeBodyTpWithRetry'],
 *   manualMergeBody: (bodyId: string, opts: {targetId?: string, label?: string, canBegin?: () => boolean, deferPlacement?: boolean}) => Promise<{success: boolean, message: string, skipped?: boolean}>,
 *   batchRollupBodies?: (opts: BatchRollupOpts) => Promise<BatchRollupResult>,
 *   isSafeMode: () => boolean,
 *   now?: () => number,
 * }} deps
 * @returns {{ runRecoveryPass: () => Promise<RecoveryPassResult>, getCollapseRetryAfter: () => number }}
 */
const createRecoveryPass = ({
  ctx, planBodyTp, placeBodyTpWithRetry, manualMergeBody, batchRollupBodies, isSafeMode, now = Date.now,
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
   * Non-TP safety guards shared by resting bodies and a collapse target whose
   * TP placement is deferred across merges.
   * @param {CelestialBody} body
   */
  const hasSharedEligibility = (body) => body.manualTpPct == null
    && !orphanGate.blocks(body.id)
    && !tpPlacementInFlight.has(body.id)
    && !(body.tpOrderId && body.pendingTpCancelExecution?.orderId === body.tpOrderId);

  /**
   * An auto body with a resting TP that nothing else is working on.
   * @param {CelestialBody} body
   */
  const isEligible = (body) => !!body.tpOrderId && body.tpPrice > 0 && hasSharedEligibility(body);

  /**
   * Still fit to merge in a collapse group aiming at `source`: an eligible
   * body whose settled (not pending) recovery target is that level.
   * @param {CelestialBody|undefined} body
   * @param {import('./recovery-targets').RecoveryLevelName} source
   */
  const isCollapsible = (body, source) => !!body && isEligible(body)
    && body.recovery?.source === source && !body.recovery.reshapePending;

  /**
   * After the first deferred merge completes, the target has no resting TP
   * (`tpOrderId == null`) and carries `recovery.reshapePending === true` until
   * `finally` places the combined sell. All other safety guards stay active.
   * @param {CelestialBody|undefined} body
   * @param {import('./recovery-targets').RecoveryLevelName} source
   */
  const isDeferredTargetCollapsible = (body, source) => !!body && hasSharedEligibility(body)
    && (body.tpOrderId == null || body.tpPrice > 0)
    && body.recovery?.source === source;

  /**
   * TP% cap for a merged body from the pre-merge target, matching rollupAllBodies.
   * @param {{tpPrice: number, avgPrice: number}} target
   * @param {number} mergedAvgPrice
   */
  const mergeTpCap = (target, mergedAvgPrice) => (target.tpPrice > 0 && target.avgPrice > 0
    ? (target.tpPrice / Math.max(target.avgPrice, mergedAvgPrice) - 1) * 100
    : null);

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
      for (const body of [...bodies()]) {
        // Re-checked per body: each re-place awaits the exchange. Once the
        // setting is off or the engine stopped, no later body is touched.
        if (!isActive()) break;
        if (!bodies().includes(body) || !isEligible(body)) continue;
        const floorPlan = planBodyTp(body, { overrideTpPct: 0, mayCross: true });
        if (floorPlan.skip) continue;
        const action = decideRecoveryAction({
          recovery: body.recovery, avgPrice: body.avgPrice, restingTpPrice: body.tpPrice, lastPrice, levels,
          expected, floor: floorPlan.tpPrice, strandedPct, retargetPct, now: now(),
        });
        if (action.kind === 'none') continue;
        changed = true;
        const fromPrice = body.tpPrice;
        if (action.kind === 'adopt') {
          body.recovery = action.recovery;
          adopted.push(body.id);
          announceTarget(body, 'adopt', fromPrice);
          continue;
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
        if (outcome !== 'cancelled') continue;
        // The sell is gone: re-place it even if the pass went inactive during
        // the cancel, so the body is never left without a TP.
        if (await placeBodyTp(body)) {
          retargeted.push(body.id);
          if (body.recovery) announceTarget(body, 'retarget', fromPrice);
        }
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
      const orders = await Promise.all(members.map((b) => lookupOrNull('getOrder', b.tpOrderId, getAdapter().getOrder(b.tpOrderId))));
      // An unknown or partially filled TP would refuse the merge; the lookups
      // awaited, so the runtime filters are re-checked too.
      const clear = members.filter((b, i) => orders[i] && !(orders[i].filledSize > 0) && bodies().includes(b) && isEligible(b));
      const pick = pickCollapseGroup(clear);
      if (!pick) return;
      const targetBeforeBody = bodies().find((b) => b.id === pick.targetId);
      /** @type {string[]} */
      let merged = [];
      if (batchRollupBodies && targetBeforeBody) {
        /** @type {Map<string, {filledSize?: number}|null>} */
        const prefetchedOrders = new Map();
        for (let i = 0; i < members.length; i++) {
          const member = members[i];
          if (member?.tpOrderId) prefetchedOrders.set(member.tpOrderId, orders[i]);
        }
        const sourceBodies = pick.mergeIds
          .map((id) => bodies().find((b) => b.id === id))
          .filter(Boolean);
        const result = await batchRollupBodies({
          target: targetBeforeBody,
          sources: sourceBodies,
          label: 'Auto-collapse',
          prefetchedOrders,
          canContinue: () => isActive(),
          isTargetEligible: (b) => isCollapsible(b, pick.source),
          isSourceEligible: (b) => isCollapsible(b, pick.source),
        }).catch((err) => ({
          success: false,
          mergedCount: 0,
          mergedIds: /** @type {string[]} */ ([]),
          finalBody: null,
          refusal: err.message,
          unsold: false,
          targetFailed: true,
        }));
        if (result.refusal) {
          collapseRetryAfter = now() + COLLAPSE_RETRY_MS;
          logger.warn(`⚠️ [${exchange}] Auto-collapse stopped: ${result.refusal} — retrying in 5 min`, { source: pick.source, targetId: pick.targetId });
        }
        if (result.unsold) {
          collapseRetryAfter = now() + COLLAPSE_RETRY_MS;
        }
        merged = result.mergedIds || [];
      } else {
        // Captured before the first merge cancels the target's TP.
        const targetBefore = { tpPrice: targetBeforeBody?.tpPrice ?? 0, avgPrice: targetBeforeBody?.avgPrice ?? 0 };
        /** @param {string} id */
        const stillCollapsible = (id) => isCollapsible(bodies().find((b) => b.id === id), pick.source);
        const targetStillCollapsible = () => {
          const target = bodies().find((b) => b.id === pick.targetId);
          return merged.length > 0
            ? isDeferredTargetCollapsible(target, pick.source)
            : isCollapsible(target, pick.source);
        };
        try {
          for (const id of pick.mergeIds) {
            // Each merge awaits the exchange. Stop quietly (no backoff) once the
            // pass is inactive or the target no longer qualifies; skip a member
            // that no longer does, e.g. one the operator just gave a manual target.
            if (!isActive() || !targetStillCollapsible()) break;
            if (!stillCollapsible(id)) continue;
            const result = await manualMergeBody(id, {
              targetId: pick.targetId,
              label: 'Auto-collapse',
              deferPlacement: true,
              canBegin: () => isActive() && targetStillCollapsible() && stillCollapsible(id),
            })
              .catch((err) => ({ success: false, message: err.message }));
            if (!result.success) {
              if ('skipped' in result && result.skipped) continue;
              collapseRetryAfter = now() + COLLAPSE_RETRY_MS;
              logger.warn(`⚠️ [${exchange}] Auto-collapse stopped: ${result.message} — retrying in 5 min`, { source: pick.source, targetId: pick.targetId, bodyId: id });
              break;
            }
            merged.push(id);
          }
        } finally {
          const target = bodies().find((b) => b.id === pick.targetId);
          // Not gated on merged.length: a merge can throw after cancelling the target's sell.
          if (target && !target.tpOrderId) {
            const cap = mergeTpCap(targetBefore, target.avgPrice);
            if (cap != null) target._maxTpPct = cap;
            await placeBodyTpWithRetry(target, 'Auto-collapse');
            saveLiveState();
            if (!target.tpOrderId) {
              collapseRetryAfter = now() + COLLAPSE_RETRY_MS;
            }
          }
        }
      }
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
