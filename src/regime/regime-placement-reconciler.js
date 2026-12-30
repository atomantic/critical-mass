'use strict';

/**
 * Placement-intent reconciliation for one fund.
 *
 * Decides what to do with persisted placement intents (orders dispatched whose
 * outcome was never recorded): adopt the real exchange order into normal
 * tracking, clear it when the exchange proves it never filled, or leave it
 * blocking placements. Extracted verbatim from regime-engine; the engine keeps
 * the engine-lock acquisition at its call sites (reconcileTick and the
 * `regime:reconcile-placement-intent` IPC handler).
 *
 * `ctx` (FundContext) provides `positionState` (stable identity across
 * `replacePositionState`), `getOrderExecutor` and `getAdapter`.
 */

const {
  getBlockingPlacementIntents,
  describePlacementIntents,
  isBlockingPlacementIntent,
  resolvePlacementIntentAsync,
} = require('../storage/placement-intent-storage');
const { isCancelledStatus, isFilledStatus, isOpenStatus, hasOrderExecution } = require('../engine/order-status');
const {
  findPlacementOnExchange,
  createPlacementEvidenceCache,
  CREATED_BEFORE_INTENT_MS,
  MIN_INTENT_AGE_MS,
} = require('../storage/placement-evidence');
const celestialHierarchy = require('./celestial-hierarchy');

// How often a fund that is blocked by an unresolved placement intent repeats
// the reason in its log (the guard itself is evaluated on every tick).
const PLACEMENT_BLOCK_LOG_INTERVAL_MS = 60_000;
// How long the engine-side intent check may be reused between ticker messages.
const PLACEMENT_INTENT_CACHE_MS = 1_000;
// How often one intent may be searched for in open orders and fill history.
const PLACEMENT_EVIDENCE_INTERVAL_MS = 5 * 60_000;

// Optional on the shared executor contract (the dry-run executor omits some), so
// each use names only the method it needs. Adoption is guarded by
// adoptFoundPlacement's capability check.
/** @typedef {Required<Pick<import('../types').OrderExecutor, 'adoptPlacement'>>} AdoptingExecutor */
/** @typedef {Required<Pick<import('../types').OrderExecutor, 'getPendingOrdersList'>>} ListingExecutor */
/** @typedef {Required<Pick<import('../types').OrderExecutor, 'isBodyTpOrder'>>} BodyTpExecutor */

/** @typedef {{success?: true, tracked: boolean, message: string} | {success: false, error: string, tracked?: never, message?: never}} PlacementAdoption */

/**
 * @typedef {object} PlacementReconcilerDeps
 * @property {Pick<import('./regime-engine-context').FundContext, 'exchange'|'pair'|'productId'|'isDryRun'|'positionState'|'getOrderExecutor'|'getAdapter'|'fillLedger'|'logger'|'saveLiveState'>} ctx
 */

/**
 * @param {PlacementReconcilerDeps} deps
 */
const createPlacementReconciler = ({
  ctx: {
    exchange, pair, productId, isDryRun, positionState, getOrderExecutor, getAdapter, fillLedger, logger,
    saveLiveState,
  },
}) => {
  // Rate limit for the "placements blocked by an unresolved intent" log line.
  let placementBlockLoggedAt = 0;
  // Short-lived cache of the intent check. evaluateEntryTrigger runs on every
  // ticker message, and the authoritative refusal is place-with-reconcile's own fresh
  // read immediately before each dispatch — so this can only delay the
  // engine-side skip (and the operator's unblock) by up to a second, never let
  // a duplicate order through.
  /** @type {{at: number, intents: ReturnType<typeof getBlockingPlacementIntents>}} */
  let placementIntentCache = { at: 0, intents: [] };
  // intentId -> last exchange-evidence search, bounding the fill-history scans.
  const placementEvidenceCheckedAt = new Map();
  // intentId -> when the evidence search that was absent only by the
  // settle-window rule finished. A second such search, started a full evidence
  // interval after that, is needed before the intent is cleared.
  /** @type {Map<string, number>} */
  const settleArmedAt = new Map();

  /**
   * Unresolved placement intents for this fund, with rate-limited logging so a
   * blocked engine says why once a minute instead of once a tick.
   * @returns {ReturnType<typeof getBlockingPlacementIntents>} Blocking intents (empty when placements may proceed)
   */
  const blockingPlacementIntents = () => {
    if (isDryRun) return [];
    const now0 = Date.now();
    if (now0 - placementIntentCache.at < PLACEMENT_INTENT_CACHE_MS) return placementIntentCache.intents;

    const blocking = getBlockingPlacementIntents(exchange, pair);
    placementIntentCache = { at: now0, intents: blocking };
    if (blocking.length === 0) {
      placementBlockLoggedAt = 0;
      return blocking;
    }
    const now = Date.now();
    if (now - placementBlockLoggedAt > PLACEMENT_BLOCK_LOG_INTERVAL_MS) {
      placementBlockLoggedAt = now;
      const [oldest] = blocking;
      // Without a client order id, reconcilePendingPlacements matches open orders and fills instead.
      const resolution = oldest.clientOrderId
        ? 'awaiting automatic exchange reconciliation'
        : 'awaiting automatic reconciliation against exchange open orders and fills (no client order id)';
      logger.error(`⏸️ [${exchange}] New entries blocked — ${blocking.length} unresolved placement intent(s); oldest ${oldest.action ?? 'order'} ${oldest.id} ${resolution}`, {
        pendingIntents: blocking.length,
        intentId: oldest.id,
        action: oldest.action ?? null,
        clientOrderId: oldest.clientOrderId ?? null,
      });
    }
    return blocking;
  };

  // Null lookups may reflect bounded history rather than an absent order.
  const classifyAutomaticLookup = (found) => {
    if (!found) return 'absent';
    if (isCancelledStatus(found)) {
      return found.orderId && found.filledSize === 0 && !hasOrderExecution(found) ? 'clear-unfilled-terminal' : 'adoptable';
    }
    return isOpenStatus(found) || isFilledStatus(found) ? 'adoptable' : 'status-unknown';
  };

  const adoptEntryPlacement = (intent, found) => {
    const adopted = /** @type {AdoptingExecutor} */ (getOrderExecutor()).adoptPlacement(found, intent);
    if (!positionState.pendingEntryOrders) positionState.pendingEntryOrders = [];
    if (!positionState.pendingEntryOrders.some(e => e.orderId === found.orderId)) {
      positionState.pendingEntryOrders.push({
        orderId: found.orderId,
        price: intent.price ?? 0,
        assetQty: intent.size ?? 0,
        sizeUsdc: intent.sizeUsdc ?? 0,
        placedAt: intent.createdAt ?? Date.now(),
        ...(Number.isFinite(intent.staleMs) && intent.staleMs > 0 ? { staleMs: intent.staleMs } : {}),
      });
    }
    return adopted;
  };

  const adoptLadderPlacement = (intent, found) => {
    const adopted = /** @type {AdoptingExecutor} */ (getOrderExecutor()).adoptPlacement(found, intent);
    positionState.pendingLadderOrders ||= [];
    if (!positionState.pendingLadderOrders.some(o => o.orderId === found.orderId)) {
      positionState.pendingLadderOrders.push({
        orderId: found.orderId, ladderIndex: intent.ladderIndex,
        price: intent.price ?? 0, assetQty: intent.size ?? 0,
        sizeUsdc: intent.sizeUsdc ?? 0, placedAt: intent.createdAt ?? Date.now(),
      });
    }
    positionState.ladderActive = true;
    positionState.ladderPlacedAt ||= intent.createdAt ?? Date.now();
    return adopted;
  };

  const placementBodySourceIds = (body) => {
    const sourceIds = new Set(body.sourceOrderIds || []);
    for (const buy of (body.buyOrders || [])) {
      if (buy.orderId && buy.orderId !== 'core-migration') sourceIds.add(buy.orderId);
    }
    return sourceIds;
  };

  /**
   * @returns {PlacementAdoption}
   */
  const adoptBodyTpPlacement = (intent, found) => {
    // A kill after the body saved this order but before the intent was released:
    // startup books a sale made while down from the body, so the order has
    // nothing left to own. Only a closed order booked in full qualifies.
    const booking = fillLedger.getSellBooking(found.orderId);
    if (booking?.hasMarker && found.filledSize > 0 && booking.bookedSize + 1e-8 >= found.filledSize
      && (isFilledStatus(found) || isCancelledStatus(found))) {
      return { success: true, tracked: false, message: 'The take-profit already sold and its sale is booked; placements resume' };
    }
    const body = (positionState.celestialBodies || []).find(b => b.id === intent.bodyId);
    if (!body) return { success: false, error: 'No position owner exists for this placement; the intent remains unresolved' };
    if (body.tpOrderId && body.tpOrderId !== found.orderId) return { success: false, error: 'The position already owns another TP; reconcile the exchange orders before adopting this placement' };
    const resolvedSize = (Number.isFinite(found?.originalSize) && found.originalSize > 0 ? found.originalSize : null)
      ?? (Number.isFinite(intent?.baseSize) && intent.baseSize > 0 ? intent.baseSize : null)
      ?? (body.tpOrderId === found.orderId && Number.isFinite(body.assetOnOrder) && body.assetOnOrder > 0 ? body.assetOnOrder : null)
      ?? intent.size
      ?? 0;
    const adopted = /** @type {AdoptingExecutor} */ (getOrderExecutor()).adoptPlacement(found, intent);
    body.tpOrderId = found.orderId;
    body.tpPrice = intent.price ?? 0;
    body.assetOnOrder = resolvedSize;
    celestialHierarchy.syncPositionState(positionState, /** @type {import('./celestial-hierarchy').CelestialBody[]} */ (positionState.celestialBodies));
    const sourceIds = placementBodySourceIds(body);
    fillLedger.annotateFillsByOrderIds(sourceIds, {
      sellOrderId: found.orderId, bodyId: body.id, bodyTier: body.tier,
    });
    return adopted;
  };

  const placementAdopters = new Map(/** @type {[string, (intent: object, found: import('../types').OrderDetails) => PlacementAdoption][]} */ ([
    ['entry_bid', adoptEntryPlacement],
    ['entry_replacement', adoptEntryPlacement],
    ['ladder_entry', adoptLadderPlacement],
    ['body_tp', adoptBodyTpPlacement],
    // A legacy `take_profit*` intent (#2576) has no adopter: it is cleared once
    // the exchange shows the order absent or terminal with nothing filled, and
    // otherwise stays blocking for the operator, like any unknown action.
  ]));

  /** Intents currently committing adoption/removal so concurrent operator requests cannot interleave across async lock waits. */
  const committingIntentIds = new Set();

  /** Remove an intent and drop every engine-side cache of it. */
  const releasePlacementIntent = async (intentId) => {
    const removed = await resolvePlacementIntentAsync(exchange, pair, intentId);
    placementEvidenceCheckedAt.delete(intentId);
    settleArmedAt.delete(intentId);
    placementIntentCache = { at: 0, intents: [] };
    return removed;
  };

  const discardPlacementIntent = async (intentId, intent) => {
    const removed = await releasePlacementIntent(intentId);
    if (!removed) return { success: false, error: `Placement intent ${intentId} was already resolved` };
    logger.warn(`🧹 [${exchange}] Operator discarded placement intent ${intentId} (${intent.action ?? 'order'}) — placements resume`, {
      intentId,
      action: intent.action ?? null,
      clientOrderId: intent.clientOrderId ?? null,
    });
    return { success: true, message: `Discarded ${intent.action ?? 'placement'} intent — placements resume for this fund` };
  };

  /** The blocking intent with this id, or undefined (in-flight dispatches are not reconcilable). */
  const findReconcilableIntent = (intentId) => describePlacementIntents(exchange, pair)
    .find(i => i.id === intentId && isBlockingPlacementIntent(i));

  const noReconcilableIntent = (intentId) => ({
    success: false,
    error: `No unresolved placement intent ${intentId} on this fund (an in-flight dispatch is not reconcilable)`,
  });

  /**
   * Authoritative client-order-id lookup. A rejected lookup resolves to
   * `{ lookupError }` so callers keep the intent instead of reading it as absent.
   * @returns {Promise<{found: Object|null}|{lookupError: Error}>}
   */
  const lookupPlacementByClientOrderId = (intent) => getAdapter().findOrderByClientOrderId(intent.clientOrderId, productId, { placedAt: intent.createdAt })
    .then(found => ({ found }), lookupError => ({ lookupError }));

  const lookupFailed = (lookupError) => ({
    success: false,
    error: `Lookup failed (${lookupError.message}) — the intent stays pending; we must not assume the order is absent`,
  });

  /**
   * Operator reconcile of one unresolved placement intent.
   *
   * `adopt` re-runs the authoritative client-order-id lookup and, only on a
   * positive find, adopts the real exchange order into normal tracking before
   * clearing the intent. `discard` clears an intent the operator has confirmed
   * never became a live order. Both are exactly-once: the disk row is removed
   * as part of the action, so a duplicate call finds nothing to act on.
   * @param {string} intentId - Intent id to reconcile
   * @param {'adopt'|'discard'} action - Operator decision
   * @returns {Promise<{success: boolean, message?: string, error?: string, adoptedOrderId?: string}>} Result
   */
  const reconcilePlacementIntent = async (intentId, action) => {
    if (action !== 'adopt' && action !== 'discard') {
      return { success: false, error: `Unknown reconcile action '${action}' (expected 'adopt' or 'discard')` };
    }
    const intent = findReconcilableIntent(intentId);
    if (!intent) return noReconcilableIntent(intentId);

    if (action === 'discard') return discardPlacementIntent(intentId, intent);

    if (!intent.clientOrderId) {
      return { success: false, error: 'This intent carries no client order id (the process died before the response), so it cannot be looked up. The engine searches open orders and fills for it automatically; otherwise check the exchange, cancel any duplicate, then discard it.' };
    }

    const lookup = await lookupPlacementByClientOrderId(intent);
    if ('lookupError' in lookup) return lookupFailed(lookup.lookupError);
    if (!lookup.found) {
      return { success: false, error: `The exchange reports no order for client id ${intent.clientOrderId}. If you have confirmed that, discard the intent instead — an empty lookup alone is never auto-cleared.` };
    }
    return adoptFoundPlacement(intentId, intent, lookup.found, { automatic: false });
  };

  /**
   * Automatic recovery of one unresolved placement intent, run by the periodic
   * reconciler. Uses the same durable adoption path as the operator, and also
   * clears positively identified terminal orders with zero fills. When there is
   * no client order id, the lookup finds
   * nothing, or the lookup itself fails (e.g. Coinbase's order history is too
   * long to scan within its page budget), it searches open orders and fill
   * history instead (resolveFromExchangeEvidence). A failed lookup must not
   * leave the fund blocked forever: the evidence search is the same standard
   * already trusted for intents that never recorded a client order id.
   * @param {string} intentId
   * @param {{evidenceCache?: import('../storage/placement-evidence').PlacementEvidenceCache}} [options]
   * @returns {Promise<{success: boolean, deferred?: boolean, message?: string, error?: string, adoptedOrderId?: string}>}
   */
  const recoverPlacementIntent = async (intentId, { evidenceCache } = {}) => {
    const intent = findReconcilableIntent(intentId);
    if (!intent) return noReconcilableIntent(intentId);

    if (!intent.clientOrderId) {
      return resolveFromExchangeEvidence(intentId, intent, { evidenceCache });
    }

    const lookup = await lookupPlacementByClientOrderId(intent);
    if ('lookupError' in lookup) {
      const evidence = await resolveFromExchangeEvidence(intentId, intent, { evidenceCache });
      if (evidence.success || evidence.deferred) return evidence;
      return { ...evidence, error: `${lookupFailed(lookup.lookupError).error}; ${evidence.error}` };
    }
    const classification = classifyAutomaticLookup(lookup.found);
    if (classification === 'clear-unfilled-terminal') return clearUnfilledTerminalIntent(intentId);
    if (classification === 'status-unknown') return { success: false, error: 'Exchange order status remains unknown; retrying automatically' };
    // An empty lookup may only reflect bounded history; corroborate it.
    if (classification === 'absent') return resolveFromExchangeEvidence(intentId, intent, { clientIdLookupEmpty: true, evidenceCache });
    return adoptFoundPlacement(intentId, intent, lookup.found, { automatic: true });
  };

  const clearUnfilledTerminalIntent = async (intentId) => ({
    success: Boolean(await releasePlacementIntent(intentId)),
    message: 'Exchange confirmed an unfilled terminal order; placements may resume',
  });

  /**
   * Orders and fills this fund already owns, so evidence matching only
   * considers exchange activity nobody here is tracking.
   * @returns {{isKnownOrder: (orderId: string) => boolean, isKnownTrade: (tradeId: string) => boolean}}
   */
  const ownedExchangeActivity = () => {
    const ledgerOrderIds = new Set(fillLedger.getAllFills().map(f => f.orderId));
    const pendingOrderIds = new Set(/** @type {ListingExecutor} */ (getOrderExecutor()).getPendingOrdersList().map(o => o.orderId));
    return {
      isKnownOrder: (orderId) => pendingOrderIds.has(orderId) || ledgerOrderIds.has(orderId)
        || /** @type {BodyTpExecutor} */ (getOrderExecutor()).isBodyTpOrder(orderId),
      isKnownTrade: (tradeId) => fillLedger.hasProcessedTrade(tradeId),
    };
  };

  /**
   * Settle an intent the client-order-id lookup could not: search open orders
   * and fill history for the placement. A unique match is adopted, no match
   * clears the intent, and an ambiguous or failed search retries later.
   * @param {string} intentId
   * @param {Object} intent
   * @param {{clientIdLookupEmpty?: boolean, evidenceCache?: import('../storage/placement-evidence').PlacementEvidenceCache}} [lookup] - Whether the exchange positively reported no order for the client order id, plus optional pass-scoped cache
   * @returns {Promise<{success: boolean, deferred?: boolean, message?: string, error?: string, adoptedOrderId?: string}>}
   */
  const resolveFromExchangeEvidence = async (intentId, intent, { clientIdLookupEmpty = false, evidenceCache = undefined } = {}) => {
    const lastChecked = placementEvidenceCheckedAt.get(intentId) ?? 0;
    if (Date.now() - lastChecked < PLACEMENT_EVIDENCE_INTERVAL_MS) {
      return { success: false, deferred: true, error: 'Exchange evidence search ran recently; retrying automatically' };
    }
    const searchStartedAt = Date.now();
    placementEvidenceCheckedAt.set(intentId, searchStartedAt);

    // Fence shared snapshot reuse to this intent's recheck and settlement
    // confirmation boundaries so an earlier pass snapshot cannot confirm it.
    const armedAt = settleArmedAt.get(intentId);
    const minSnapshotAt = Math.max(
      lastChecked > 0 ? lastChecked + PLACEMENT_EVIDENCE_INTERVAL_MS : -Infinity,
      armedAt !== undefined && searchStartedAt - armedAt >= PLACEMENT_EVIDENCE_INTERVAL_MS
        ? armedAt + PLACEMENT_EVIDENCE_INTERVAL_MS
        : -Infinity,
    );

    const evidence = await findPlacementOnExchange({
      adapter: getAdapter(),
      productId,
      intent,
      clientIdLookupEmpty,
      evidenceCache,
      ...(Number.isFinite(minSnapshotAt) ? { minSnapshotAt } : {}),
      ...ownedExchangeActivity(),
    })
      .catch(err => ({ verdict: /** @type {const} */ ('inconclusive'), reason: `exchange search failed (${err.message})` }));
    const settled = evidence.verdict === 'absent' && 'settledByClientIdLookup' in evidence && evidence.settledByClientIdLookup === true;
    // Any other outcome restarts the confirmation.
    if (!settled) settleArmedAt.delete(intentId);
    if (evidence.verdict === 'inconclusive') {
      return { success: false, error: `Exchange evidence inconclusive: ${evidence.reason}; retrying automatically` };
    }
    if (!describePlacementIntents(exchange, pair).some(i => i.id === intentId)) {
      return { success: false, error: `Placement intent ${intentId} was already resolved` };
    }
    if (evidence.verdict === 'absent') {
      // No trade dated this pass's fill history, so a fill indexed late could
      // still be missing. Clear only when a search started a full evidence
      // interval after the first one finished agrees; by then a lagging fill
      // would show as a match. A search that overlapped the first never counts.
      if (settled) {
        const armedAt = settleArmedAt.get(intentId);
        if (armedAt === undefined || searchStartedAt - armedAt < PLACEMENT_EVIDENCE_INTERVAL_MS) {
          if (armedAt === undefined) settleArmedAt.set(intentId, Date.now());
          return { success: false, error: 'No matching order on the exchange past the settle window; confirming on a later exchange search before clearing' };
        }
      }
      // Evidence skips orders this fund already tracks, so an adoption that is
      // tracked in memory but failed to save would read as absent here. Make
      // tracking durable first; a failed save throws and keeps the intent.
      if (!isDryRun) {
        saveLiveState();
        fillLedger.persist();
      }
      const removed = await releasePlacementIntent(intentId);
      const why = settled
        ? `the exchange has no order for client id ${intent.clientOrderId} and, past the settle window, two exchange searches of open orders and a complete fill history show no match`
        : 'no matching open order or untracked fill on the exchange';
      logger.warn(`🧹 [${exchange}] Cleared placement intent ${intentId} (${intent.action ?? 'order'}) — ${why}; placements resume`, {
        settledByClientIdLookup: settled,
        intentId,
        action: intent.action ?? null,
        clientOrderId: intent.clientOrderId ?? null,
        side: intent.side ?? null,
        price: intent.price ?? null,
        size: intent.size ?? null,
      });
      return { success: Boolean(removed), message: 'No matching order on the exchange; intent cleared' };
    }
    const classification = classifyAutomaticLookup(evidence.order);
    if (classification === 'clear-unfilled-terminal') {
      // The open-order list just showed this order live; a terminal status
      // read right after may be stale. Retry rather than release the intent:
      // once the order really is gone it drops off the list and settles there.
      if (evidence.resting) {
        return { success: false, error: `Matched resting order ${evidence.order.orderId} but its status reads ${evidence.order.status}; retrying automatically` };
      }
      return clearUnfilledTerminalIntent(intentId);
    }
    if (classification === 'status-unknown') {
      return { success: false, error: `Matched exchange order ${evidence.order.orderId} but its status is unknown; retrying automatically` };
    }
    return adoptFoundPlacement(intentId, intent, evidence.order, { automatic: true });
  };

  /**
   * Adopt a positively identified exchange order into tracking, then clear its intent.
   * @param {string} intentId
   * @param {Object} intent
   * @param {Object} found - Exchange order (OrderDetails shape)
   * @param {{automatic: boolean}} origin - Recovery loop vs operator request (log wording only)
   * @returns {Promise<{success: boolean, message?: string, error?: string, adoptedOrderId?: string}>}
   */
  const adoptFoundPlacement = async (intentId, intent, found, { automatic }) => {
    // Recheck after the lookup await and guard against concurrent adoption of
    // the same intent while waiting on the async intent-file lock.
    // Keep the intent until tracking reaches disk: a failed write must leave
    // placements blocked and allow this adoption to be retried.
    if (committingIntentIds.has(intentId) || !describePlacementIntents(exchange, pair).some(i => i.id === intentId)) {
      return { success: false, error: `Placement intent ${intentId} was already resolved` };
    }

    if (!getOrderExecutor().capabilities?.liveReconciliation) {
      return { success: false, error: 'This executor cannot adopt orders; the placement intent remains unresolved' };
    }
    if (!found.orderId) return { success: false, error: 'Exchange lookup returned no order id; the placement intent remains unresolved' };
    const adopt = placementAdopters.get(intent.action);
    if (!adopt) return { success: false, error: 'No position owner exists for this placement; the intent remains unresolved' };
    committingIntentIds.add(intentId);
    try {
      const adopted = adopt(intent, found);
      if (adopted.success === false) return adopted;
      if (!isDryRun) {
        saveLiveState();
        fillLedger.persist();
      }
      await releasePlacementIntent(intentId);

      logger.info(`ℹ️ ✅ [${exchange}] ${automatic ? 'Automatically adopted' : 'Operator adopted'} exchange order ${found.orderId} for placement intent ${intentId} (${intent.action ?? 'order'})`, {
        intentId,
        orderId: found.orderId,
        clientOrderId: intent.clientOrderId ?? null,
        action: intent.action ?? null,
        tracked: adopted.tracked,
      });
      return { success: true, adoptedOrderId: found.orderId, message: adopted.message };
    } finally {
      committingIntentIds.delete(intentId);
    }
  };

  // Run under the periodic reconciliation lock, before polling fills or TP
  // repair. Sequential lookups avoid bursts and cannot overlap another tick.
  const reconcilePendingPlacements = async () => {
    if (isDryRun) return;
    const blockingIntents = getBlockingPlacementIntents(exchange, pair)
      // An unparseable intent file is a disk problem, not an exchange question.
      .filter(intent => intent.id !== 'unreadable-intent-file');
    if (blockingIntents.length === 0) return;

    const now = Date.now();
    const eligibleCreatedAts = blockingIntents
      .filter(intent => Number.isFinite(intent.createdAt)
        && now - intent.createdAt >= MIN_INTENT_AGE_MS
        && now - (placementEvidenceCheckedAt.get(intent.id) ?? 0) >= PLACEMENT_EVIDENCE_INTERVAL_MS)
      .map(intent => intent.createdAt);
    const earliestCreatedAt = eligibleCreatedAts.length > 0 ? Math.min(...eligibleCreatedAts) : undefined;
    const evidenceCache = createPlacementEvidenceCache(
      earliestCreatedAt === undefined ? {} : { fillsStartAt: earliestCreatedAt - CREATED_BEFORE_INTENT_MS },
    );

    for (const intent of blockingIntents) {
      try {
        const result = await recoverPlacementIntent(intent.id, { evidenceCache });
        if (!result.success && !result.deferred) logger.warn(`⏳ [${exchange}] Placement ${intent.id}: ${result.error}`);
      } catch (err) {
        logger.warn(`⏳ [${exchange}] Placement ${intent.id} recovery will retry: ${err.message}`);
      }
    }
  };

  return { reconcilePlacementIntent, recoverPlacementIntent, reconcilePendingPlacements, blockingPlacementIntents };
};

module.exports = { createPlacementReconciler };
