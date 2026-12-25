// @ts-check
/**
 * Orphan gate: the fund's record of its own orphaned sells that may still be
 * live, or that sold without being booked to a body.
 *
 * Each entry names the bodies the orphan's size matched (`matchedBodyIds`,
 * its candidate bodies). An entry blocks only those bodies: no TP is placed,
 * cancelled for replacement or re-priced for them, and they are never merged,
 * because a TP for a candidate beside the orphan could sell the same asset
 * twice. Every other body in the fund trades normally. A zero-candidate entry
 * blocks nothing; it exists so the orphan's cancel is retried and logged.
 *
 * State, persisted with live state:
 *   positionState.orphanGate = { orders: { [orderId]: {matchedBodyIds, maxExecuted, filledWithoutSize?, reason, since} } }
 * Each order keeps its own entry; `maxExecuted` is a high-water mark that
 * never decreases. A filledWithoutSize flag preserves evidence of a fill
 * when the exchange omits the executed quantity.
 *
 * Release (`recheck`, every reconcile tick). An entry leaves only once its
 * order is terminal AND a complete open-orders listing confirms it is not
 * open (an eventually-consistent getOrder can read CANCELLED for a live
 * order), and:
 *   - nothing ever executed; or
 *   - it has no candidate body (its sale reduced no body), with a warning
 *     naming the unbooked quantity; or
 *   - the fund now tracks the order as a TP and nothing executed before that.
 * An entry with a candidate body that executed stays, blocking only those
 * bodies, and warns hourly with the manual remedy. While an untracked order is
 * live its cancel is retried every CANCEL_RETRY_EVERY_RECHECKS rechecks.
 *
 * The sentinel (`unknown:<ms>`) stands for orphans a failed rectification
 * pass could not classify. It blocks the bodies that were without a TP when
 * that pass began, and is removed when a later pass succeeds.
 */

const { isIncomplete } = require('../adapters/base-adapter');
const { isTerminalStatus, isFilledStatus, isOrderNotFoundError } = require('../shared-utils');

const ESCALATION_INTERVAL_MS = 60 * 60 * 1000;
const CANCEL_RETRY_EVERY_RECHECKS = 5;
const UNKNOWN_PREFIX = 'unknown:';

/**
 * @typedef {{matchedBodyIds: string[], maxExecuted: number, filledWithoutSize?: boolean, reason: string, since: number}} GateEntry
 */

/**
 * @param {Object} deps
 * @param {Object} deps.positionState - The fund's position state (one identity for the engine's life)
 * @param {{info: Function, warn: Function}} deps.logger
 * @param {string} deps.exchange
 * @param {string} deps.productId
 * @param {string} deps.baseCurrency
 * @param {() => number} [deps.now]
 */
const createOrphanGate = ({ positionState, logger, exchange, productId, baseCurrency, now = () => Date.now() }) => {
  /** @type {Map<string, number>} orderId -> last escalation */
  const escalatedAt = new Map();
  /** @type {Map<string, number>} orderId -> consecutive not-found-and-not-open checks */
  const absentStreak = new Map();
  /** @type {Map<string, number>} orderId -> rechecks seen live, for the cancel retry */
  const liveChecks = new Map();

  /** @returns {Record<string, GateEntry>} */
  const orders = () => positionState.orphanGate?.orders || {};
  const write = (next) => {
    if (Object.keys(next).length > 0) positionState.orphanGate = { orders: next };
    else delete positionState.orphanGate;
  };

  const isUnknown = (orderId) => String(orderId).startsWith(UNKNOWN_PREFIX);
  /** @returns {GateEntry|null} */
  const get = (orderId) => (Object.hasOwn(orders(), orderId) ? orders()[orderId] : null);
  /** @returns {Array<GateEntry & {orderId: string}>} */
  const entries = () => Object.entries(orders()).map(([orderId, entry]) => ({ orderId, ...entry }));
  const shortIds = (bodyIds) => bodyIds.map(id => id.slice(-8)).join(', ') || 'none';

  /** Whether some entry (the sentinel included) names `bodyId` as a candidate. */
  const blocks = (bodyId) => entries().some(e => e.matchedBodyIds.includes(bodyId));

  /**
   * Gate an order, or widen its entry: candidate bodies are unioned and the
   * executed quantity only ever rises.
   * @param {string} orderId
   * @param {{matchedBodyIds?: string[], executed?: number, filledWithoutSize?: boolean, reason: string}} details
   */
  const add = (orderId, { matchedBodyIds = [], executed = 0, filledWithoutSize = false, reason }) => {
    const prior = get(orderId);
    const entry = {
      matchedBodyIds: [...new Set([...(prior?.matchedBodyIds || []), ...matchedBodyIds])],
      maxExecuted: Math.max(prior?.maxExecuted || 0, Number(executed) || 0),
      ...(filledWithoutSize || prior?.filledWithoutSize ? { filledWithoutSize: true } : {}),
      reason: prior?.reason ?? reason,
      since: prior?.since ?? now(),
    };
    write({ ...orders(), [orderId]: entry });
    if (!prior) {
      logger.warn(
        `🚧 [${exchange}] Orphan gate: ${isUnknown(orderId) ? 'unclassified orphans' : `order ${orderId.slice(0, 8)}`} on ${productId} (${reason}) — ${entry.matchedBodyIds.length > 0 ? `blocks TP placement, TP replacement and merges for bodies ${shortIds(entry.matchedBodyIds)} until it is resolved; the rest of the fund trades normally` : isUnknown(orderId) ? 'no body was without a TP, so no body is held; the rectification pass is retried' : 'sized for no body, so it blocks nothing; its cancel is retried until the order is closed'}`,
        { orderId, reason, matchedBodyIds: entry.matchedBodyIds, maxExecuted: entry.maxExecuted }
      );
    }
  };

  /** @returns {string|null} */
  const unknownId = () => entries().find(e => isUnknown(e.orderId))?.orderId ?? null;

  /**
   * Record that a rectification pass failed while this fund had an untracked
   * tagged sell: the sentinel blocks `matchedBodyIds` (the bodies without a TP
   * when the pass began). A second failure widens the same sentinel.
   * @param {string} reason
   * @param {string[]} matchedBodyIds
   * @returns {string}
   */
  const addUnknown = (reason, matchedBodyIds) => {
    const orderId = unknownId() ?? `${UNKNOWN_PREFIX}${now()}`;
    add(orderId, { matchedBodyIds, reason });
    return orderId;
  };

  /** @param {string} orderId @param {string} why */
  const remove = (orderId, why) => {
    if (!get(orderId)) return;
    const { [orderId]: _removed, ...rest } = orders();
    write(rest);
    escalatedAt.delete(orderId);
    absentStreak.delete(orderId);
    liveChecks.delete(orderId);
    const remaining = entries().length;
    logger.info(
      `🚦 [${exchange}] Orphan ${isUnknown(orderId) ? 'sentinel' : orderId.slice(0, 8)} left the gate: ${why}${remaining > 0 ? ` (${remaining} still gated)` : ' — gate empty'}`,
      { orderId, why, remaining }
    );
  };

  /** Drop the sentinel once a rectification pass has re-planned every orphan. */
  const removeUnknown = (why) => {
    const id = unknownId();
    if (id) remove(id, why);
  };

  /**
   * Whether `bodyId` may be what another gated order is selling. The
   * sentinel is ignored: it stands for exactly the orphans the pass asking
   * this is about to classify.
   */
  const isCandidate = (bodyId, exceptOrderId) => entries()
    .some(e => e.orderId !== exceptOrderId && !isUnknown(e.orderId) && e.matchedBodyIds.includes(bodyId));

  const escalate = (orderId, message, context) => {
    if (now() - (escalatedAt.get(orderId) ?? -Infinity) < ESCALATION_INTERVAL_MS) return;
    escalatedAt.set(orderId, now());
    logger.warn(message, context);
  };

  const remedy = (orderId) => 'Manual remedy: drain the gateway, stop the engine, correct each candidate body\'s assetQty/costBasis for the executed quantity, '
    + `remove orders["${orderId}"] from position.orphanGate (positionState.orphanGate) in regime-state.json, then restart (see UPGRADE.md, "Orphan Gate: Releasing an Entry by Hand").`;

  /** @typedef {{status: string, filledSize?: number, completionPercentage?: number}} OrphanOrderEvidence */

  /**
   * Re-check every gated order. Never throws per entry.
   * @param {Object} args
   * @param {(orderId: string) => Promise<OrphanOrderEvidence|null>} args.getOrder - Raw lookup: throws on failure, not-found included
   * @param {() => Promise<Array<{orderId: string}>>} args.getOpenOrders - A listing marked `incomplete` proves nothing absent
   * @param {(orderId: string) => Promise<{cancelled?: boolean, filled?: boolean, filledSize?: number}>} [args.cancel] - Confirmed cancel (safeCancelOrder); omitted, cancels are not retried
   * @param {(orderId: string) => boolean} [args.isTracked] - Whether the fund now tracks the order as one of its TPs
   * @param {(entry: GateEntry & {orderId: string}) => boolean} [args.skip]
   */
  const recheck = async ({ getOrder, getOpenOrders, cancel, isTracked = () => false, skip = () => false }) => {
    /** @type {Set<string>|null|undefined} */
    let openIds;
    /** @returns {Promise<boolean|null>} null when no complete listing is available */
    const listedOpen = async (orderId) => {
      if (openIds === undefined) {
        try {
          const listing = await getOpenOrders();
          openIds = Array.isArray(listing) && !isIncomplete(listing) ? new Set(listing.map(o => o.orderId)) : null;
        } catch {
          openIds = null;
        }
      }
      return openIds === null ? null : openIds.has(orderId);
    };

    const retryCancel = async (orderId) => {
      if (!cancel) return;
      const seen = (liveChecks.get(orderId) || 0) + 1;
      liveChecks.set(orderId, seen);
      if (seen % CANCEL_RETRY_EVERY_RECHECKS !== 0) return;
      try {
        const result = await cancel(orderId);
        const executed = Number(result?.filledSize) || 0;
        const prior = get(orderId);
        const filledWithoutSize = !!result?.filled && !(executed > 0) && !((prior?.maxExecuted ?? 0) > 0) && !prior?.filledWithoutSize;
        if (executed > (prior?.maxExecuted || 0) || filledWithoutSize) {
          add(orderId, { executed, filledWithoutSize, reason: 'cancel retry found execution' });
        }
        logger.info(
          `🔁 [${exchange}] Retried the cancel of gated orphan ${orderId.slice(0, 8)} on ${productId}: ${result?.cancelled ? 'confirmed' : result?.filled ? 'it filled' : 'not confirmed — retrying later'}${executed > 0 ? ` (${executed} ${baseCurrency} executed)` : ''}`,
          { orderId, cancelled: !!result?.cancelled, filled: !!result?.filled, filledSize: executed }
        );
      } catch (err) {
        logger.warn(`⚠️ [${exchange}] Retrying the cancel of gated orphan ${orderId.slice(0, 8)} on ${productId} failed: ${err.message} — retrying later`, { orderId, error: err.message });
      }
    };

    /** @type {Array<GateEntry & {orderId: string}>} */
    const toCheck = [];
    for (const entry of entries()) {
      const { orderId } = entry;
      if (isUnknown(orderId) || skip(entry)) continue;
      // An order the fund now tracks is that TP's own: never cancel it. With
      // nothing executed before it was tracked, its fills book normally.
      if (isTracked(orderId)) {
        if (!(entry.maxExecuted > 0) && !entry.filledWithoutSize) remove(orderId, 'the fund now tracks it as a TP');
        continue;
      }
      toCheck.push(entry);
    }

    const batchSize = 8;
    for (let start = 0; start < toCheck.length; start += batchSize) {
      const batch = toCheck.slice(start, start + batchSize);
      const settled = await Promise.allSettled(
        batch.map(async ({ orderId }) => getOrder(orderId))
      );

      for (const [index, entry] of batch.entries()) {
        const { orderId } = entry;
        const outcome = settled[index];
        if (outcome.status === 'rejected') {
          const err = outcome.reason;
          if (!isOrderNotFoundError(err)) continue; // could not check: change nothing
          const open = await listedOpen(orderId);
          if (open === null) continue;
          const streak = open ? 0 : (absentStreak.get(orderId) || 0) + 1;
          absentStreak.set(orderId, streak);
          if (streak >= 2) {
            escalate(orderId,
              `🚨 [${exchange}] Gated orphan ${orderId.slice(0, 8)} on ${productId} is not found on the exchange and not listed open (${streak} consecutive checks) — kept; manual review required (candidate bodies: ${shortIds(entry.matchedBodyIds)})${entry.matchedBodyIds.length > 0 && !(entry.maxExecuted > 0) && !entry.filledWithoutSize ? `. Nothing is recorded as executed, so no body correction is needed: once the exchange confirms the order never sold, remove orders["${orderId}"] from position.orphanGate in regime-state.json with the engine stopped (UPGRADE.md, "Orphan Gate: Releasing an Entry by Hand", step 4).` : ''}`,
              { orderId, absentChecks: streak, matchedBodyIds: entry.matchedBodyIds });
          }
          continue;
        }
        /** @type {OrphanOrderEvidence|null} */
        const status = outcome.value;
        absentStreak.delete(orderId);
        const filledNow = Number(status?.filledSize) || 0;
        const filledWithoutSize = isFilledStatus(status) && !(filledNow > 0) && !(entry.maxExecuted > 0) && !entry.filledWithoutSize;
        if (filledNow > entry.maxExecuted || filledWithoutSize) {
          add(orderId, { executed: filledNow, filledWithoutSize, reason: entry.reason });
        }
        let terminal = !!status && isTerminalStatus(status);
        /** @type {boolean|null} */
        let open = null;
        if (terminal) {
          open = await listedOpen(orderId);
          if (open === true) terminal = false; // a false terminal read: still live
        }
        if (!terminal) await retryCancel(orderId);
        const current = get(orderId) ?? entry;
        const { maxExecuted } = current;
        const executed = maxExecuted > 0 || current.filledWithoutSize || isFilledStatus(status);
        const execution = maxExecuted > 0 ? `${maxExecuted} ${baseCurrency} executed` : 'a confirmed fill with quantity unavailable';
        if (current.matchedBodyIds.length > 0 && executed) {
          escalate(orderId,
            `🚨 [${exchange}] Gated orphan ${orderId.slice(0, 8)} on ${productId} has ${execution} (${status?.status ?? 'unknown'}) that no body booked. It blocks only bodies ${shortIds(current.matchedBodyIds)} (no TP, TP replacement or merge for them); the rest of the fund trades normally. ${remedy(orderId)}`,
            { orderId, maxExecuted, status: status?.status, matchedBodyIds: current.matchedBodyIds });
          continue;
        }
        if (!status || !terminal || open !== false) continue; // live, or not confirmed absent
        if (current.matchedBodyIds.length === 0 && executed) {
          logger.warn(
            `⚠️ [${exchange}] Gated orphan ${orderId.slice(0, 8)} on ${productId} is ${status.status} with ${execution} while no body owned it — not booked and attributed to no body; manual review of that sale required`,
            { orderId, maxExecuted, status: status.status }
          );
        }
        remove(orderId, `${status.status}${executed ? '; sized for no body' : ' with nothing executed'}`);
      }
    }
  };

  /**
   * One-line description of the entries (those naming `bodyId` when given),
   * for summaries and operator messages.
   * @param {Array<GateEntry & {orderId: string}>} list
   */
  const describeEntries = (list) => list
    .map(e => `${isUnknown(e.orderId) ? 'unclassified orphans' : e.orderId.slice(0, 8)} (${e.reason}${e.maxExecuted > 0 ? `, ${e.maxExecuted} ${baseCurrency} executed` : e.filledWithoutSize ? ', fill quantity unavailable' : ''}${e.matchedBodyIds.length ? `, bodies ${e.matchedBodyIds.map(id => id.slice(-8)).join('/')}` : ', no body'})`)
    .join('; ');
  const describe = () => describeEntries(entries());
  /** @param {string} bodyId */
  const describeFor = (bodyId) => describeEntries(entries().filter(e => e.matchedBodyIds.includes(bodyId)));

  return {
    get, entries, add, addUnknown, remove, removeUnknown, isUnknown,
    blocks, isCandidate, recheck, describe, describeFor,
  };
};

module.exports = { createOrphanGate, ESCALATION_INTERVAL_MS, CANCEL_RETRY_EVERY_RECHECKS };
