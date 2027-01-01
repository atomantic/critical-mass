// @ts-check
/**
 * Fill ledger cycle recalculation — the pure planning half (issue #1335).
 *
 * `recalculateCycles` (operator-triggered repair) and
 * `previewRecalculateCycles` (its read-only preview) both run
 * `planCycleRecalculation` below: group fills by cycle, attribute orphan
 * fills to existing cycles (#705), derive the annotation patches attributed
 * rows inherit (#752), classify completed vs active cycles, split the
 * remaining orphans into recovered cycles, and renumber (#675). The planner
 * never mutates a fill or any ledger state, so preview and apply cannot
 * disagree. `fill-ledger-cycle-application.js` applies the plan to the
 * ledger's state, runs the legacy auto-link and persists. Each completed
 * cycle's row (buys, sells, pnl, holdback) is priced from cycle pairing, the
 * same attribution Filled Orders uses; the planner keeps no P&L total of its own.
 *
 * Accounting-adjacent: cycle ids feed `computeRealizedFromCyclePairs`. Read
 * the P&L model in AGENTS.md before changing anything here.
 */

const { roundAsset, roundUSDC } = require('../regime/volatility-utils');
const { isBodyOwnedFill, pairCycleFills, sumPairedSellsByCycle, LEGACY_CONSUMPTION_KEY } = require('../../shared/cycle-pairing.mjs');

/**
 * @typedef {import('../types').Fill} Fill
 */

/**
 * `consumedBy` key for consumption that sells recorded before per-order
 * consumption tracking existed (issue #607) had already taken from a buy.
 * Imported from `shared/cycle-pairing.mjs` and re-exported here (and by `fill-ledger.js`).
 */

/**
 * Sell-ratio completion threshold: a cycle is completed when total sells cover
 * at least this fraction of bought asset volume (body TP sells, core TP sells,
 * or any combination).
 */
const CYCLE_COMPLETE_SELL_RATIO = 0.5;

/**
 * Determine whether a cycle is completed based on total sell size vs buy size.
 * @param {Fill[]} cycleFills - All fills in the cycle
 * @param {number} [threshold=CYCLE_COMPLETE_SELL_RATIO] - Completion threshold
 * @returns {boolean} True if cycle is completed
 */
const isCompletedCycle = (cycleFills, threshold = CYCLE_COMPLETE_SELL_RATIO) => {
  let buys = 0;
  let sells = 0;
  for (const fill of cycleFills) {
    const size = Number(fill.size) || 0;
    if (fill.side === 'buy') buys += size;
    else if (fill.side === 'sell') sells += size;
  }
  return buys > 0 && (sells / buys) >= threshold;
};

/**
 * Group fills by cycleId and collect orphan fills (cycleId: null).
 * @param {Fill[]} allFills - Array of all fills
 * @returns {{ cycleMap: Map<string, Fill[]>, orphanFills: Fill[] }}
 */
const groupFillsByCycle = (allFills) => {
  const cycleMap = new Map();
  const orphanFills = [];
  for (const fill of allFills) {
    if (!fill.cycleId) {
      orphanFills.push(fill);
    } else {
      if (!cycleMap.has(fill.cycleId)) {
        cycleMap.set(fill.cycleId, []);
      }
      cycleMap.get(fill.cycleId).push(fill);
    }
  }
  return { cycleMap, orphanFills };
};

/**
 * Split orphan fills (cycleId: null) into recovered cycles based on buy-sell pattern.
 * A sell ends a cycle; the next buy starts a new cycle.
 * @param {Fill[]} orphanFills - Array of orphan fills
 * @returns {Array<{cycleId: string, fills: Fill[]}>} Recovered cycles with -recovered-N naming
 */
const splitOrphansIntoCycles = (orphanFills) => {
  if (!orphanFills || orphanFills.length === 0) return [];
  const sorted = [...orphanFills].sort((a, b) => Number(a.timestamp) - Number(b.timestamp));
  const rawCycles = [];
  let current = [];
  let lastWasSell = false;

  for (const fill of sorted) {
    if (lastWasSell && fill.side === 'buy') {
      if (current.length > 0) {
        rawCycles.push(current);
      }
      current = [];
    }
    current.push(fill);
    lastWasSell = (fill.side === 'sell');
  }
  if (current.length > 0) {
    rawCycles.push(current);
  }

  const result = [];
  for (let i = 0; i < rawCycles.length; i++) {
    const fills = rawCycles[i];
    const cycleId = `cycle-${fills[0].timestamp}-recovered-${i + 1}`;
    result.push({ cycleId, fills });
  }
  return result;
};

/**
 * Order IDs a fill is linked through: its own order, plus — for a buy — the
 * sell it was paired with (`sellOrderId`, stamped at TP placement) and every
 * sell recorded in its per-buy consumption map (`consumedBy`, issue #607).
 * @param {Fill} fill
 * @returns {string[]}
 */
const linkedOrderIdsOf = (fill) => {
  const ids = [];
  if (fill.orderId) ids.push(fill.orderId);
  if (fill.side === 'buy') {
    if (fill.sellOrderId) ids.push(fill.sellOrderId);
    if (fill.consumedBy && typeof fill.consumedBy === 'object') {
      for (const sellOrderId of Object.keys(fill.consumedBy)) {
        if (sellOrderId !== LEGACY_CONSUMPTION_KEY) ids.push(sellOrderId);
      }
    }
  }
  return ids;
};

/**
 * Attribute orphan fills (cycleId: null) to EXISTING cycles before the
 * leftovers are split into recovered cycles (issue #705). Pure — never
 * mutates a fill — so recalculateCycles and previewRecalculateCycles make the
 * identical decision.
 *
 * Orphans are first grouped into linked components (shared order ID, or a
 * buy's `sellOrderId` / `consumedBy` naming another orphan's sell), and each
 * component moves as a unit, so a linked buy can never be separated from its
 * (partial) sell — cycles are atomic (AGENTS.md P&L model). A component is
 * placed by, in order:
 *   1. same order ID as fills already in a cycle (partial-fill rows of one
 *      order) — exactly one such cycle wins;
 *   2. otherwise buy↔sell linkage to fills already in a cycle — exactly one
 *      such cycle wins;
 *   3. otherwise, when it has NO linkage to any cycled fill, timestamp: a
 *      BUY-ONLY component folds into the live cycle only if every fill in it
 *      is at/after the live cycle's start boundary (a buy the engine missed
 *      during downtime inside the live cycle) AND no orphan sell left
 *      unplaced by linkage follows it (that sell would close it in a
 *      recovered cycle — e.g. an unlinked manual round trip). A component holding a sell
 *      never folds by time: the engine's own TP sells reach their cycle via
 *      linkage above, so an unlinked sell (e.g. a manual-trade import pair)
 *      is not the live cycle's buy(n) → sell(1) close and must not complete
 *      it or reduce its position.
 * Components linked to more than one cycle, holding an unlinked sell,
 * straddling the boundary, or predating it are left for recovered-cycle
 * placement, as before.
 *
 * @param {Object} params
 * @param {Map<string, Fill[]>} params.cycleMap - cycleId -> fills already carrying that cycleId
 * @param {Fill[]} params.orphanFills - Fills with no cycleId
 * @param {string|null} params.liveCycleId - The engine's live cycle
 * @param {number|null} params.liveStartTs - Earliest timestamp that belongs to the live cycle, or null when unknown
 * @returns {{ attributed: Array<{fill: Fill, cycleId: string, reason: 'order'|'link'|'timeframe'}>, remaining: Fill[], liveCount: number }}
 */
const attributeOrphanFills = ({ cycleMap, orphanFills, liveCycleId, liveStartTs }) => {
  if (!orphanFills || orphanFills.length === 0) return { attributed: [], remaining: [], liveCount: 0 };

  // Cycles each order ID appears in, by the fill's own order (strong) and by
  // any linkage (weak — includes strong).
  /** @type {Map<string, Set<string>>} */
  const ownOrderCycles = new Map();
  /** @type {Map<string, Set<string>>} */
  const linkedCycles = new Map();
  const addTo = (map, key, cycleId) => {
    if (!map.has(key)) map.set(key, new Set());
    map.get(key).add(cycleId);
  };
  for (const [cycleId, cycleFills] of cycleMap) {
    for (const fill of cycleFills) {
      if (fill.orderId) addTo(ownOrderCycles, fill.orderId, cycleId);
      for (const id of linkedOrderIdsOf(fill)) addTo(linkedCycles, id, cycleId);
    }
  }

  // Union-find over orphans sharing any linked order ID.
  const parent = orphanFills.map((_, i) => i);
  const find = (i) => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  };
  /** @type {Map<string, number>} */
  const firstByOrderId = new Map();
  orphanFills.forEach((fill, i) => {
    for (const id of linkedOrderIdsOf(fill)) {
      if (firstByOrderId.has(id)) {
        const a = find(i);
        const b = find(firstByOrderId.get(id));
        if (a !== b) parent[a] = b;
      } else {
        firstByOrderId.set(id, i);
      }
    }
  });
  /** @type {Map<number, Fill[]>} */
  const components = new Map();
  orphanFills.forEach((fill, i) => {
    const root = find(i);
    const component = components.get(root);
    if (component) component.push(fill);
    else components.set(root, [fill]);
  });

  // Pass 1: linkage (same order, then buy↔sell links) against cycled fills.
  /** @type {Array<{members: Fill[], target: string|null, reason: 'order'|'link'|'timeframe', linked: boolean}>} */
  const decisions = [];
  for (const members of components.values()) {
    const strong = new Set();
    const weak = new Set();
    for (const fill of members) {
      for (const c of (fill.orderId && ownOrderCycles.get(fill.orderId)) || []) strong.add(c);
      for (const id of linkedOrderIdsOf(fill)) {
        for (const c of linkedCycles.get(id) || []) weak.add(c);
      }
    }
    let target = null;
    /** @type {'order'|'link'|'timeframe'} */
    let reason = 'order';
    if (strong.size > 0) {
      if (strong.size === 1) target = [...strong][0];
    } else if (weak.size > 0) {
      if (weak.size === 1) target = [...weak][0];
      reason = 'link';
    }
    decisions.push({ members, target, reason, linked: strong.size > 0 || weak.size > 0 });
  }

  // Timestamps of orphan sells that linkage could not place. They go on to
  // recovered-cycle splitting, which pairs a sell with the unlinked buys
  // before it — so a buy followed by such a sell (a manual round trip that
  // sync-fills re-imported without links) must stay with it rather than fold
  // into the live cycle, or the pair would be split across cycles.
  const unplacedSellTs = [];
  for (const { members, target } of decisions) {
    if (target) continue;
    for (const fill of members) {
      if (fill.side === 'sell') unplacedSellTs.push(Number(fill.timestamp));
    }
  }

  // Pass 2: fold wholly-unlinked, buy-only components that sit entirely
  // inside the live cycle's timeframe with no unplaced sell after them.
  const hasLiveBoundary = Boolean(liveCycleId) && Number.isFinite(liveStartTs);
  const attributed = [];
  const remaining = [];
  let liveCount = 0;
  for (const decision of decisions) {
    const { members, linked } = decision;
    if (!decision.target && !linked && hasLiveBoundary
      && members.every(f => f.side === 'buy' && Number(f.timestamp) >= /** @type {number} */ (liveStartTs))) {
      const earliest = Math.min(...members.map(f => Number(f.timestamp)));
      if (!unplacedSellTs.some(ts => ts >= earliest)) {
        decision.target = liveCycleId;
        decision.reason = 'timeframe';
      }
    }
    const { target, reason } = decision;
    if (target) {
      for (const fill of members) attributed.push({ fill, cycleId: target, reason });
      if (target === liveCycleId) liveCount += members.length;
    } else {
      remaining.push(...members);
    }
  }
  return { attributed, remaining, liveCount };
};

/**
 * Order-level annotations: written per orderId (annotateFillsByOrderId), so
 * every partial row of one order carries the same values. A recovered row of
 * an annotated order inherits them from a sibling row (#705 buys, #752 sells).
 * Taking a sell's P&L annotation once per orderId (shared/cycle-pairing.mjs)
 * is what makes copying it onto another row of the same order safe.
 */
const ORDER_LEVEL_FIELDS = {
  buy: ['isBodyOwned', 'bodyId', 'bodyTier', 'isSatellite', 'sellOrderId', 'consumedBy', 'consumedCostFraction'],
  sell: [
    'isBodyOwned', 'bodyId', 'bodyTier', 'isSatellite',
    'bodyCostBasis', 'bodyAvgPrice', 'bodyBtcQty', 'bodyHoldbackAsset', 'bodyReservesSoldAsset', 'bodyPnl', 'bodyBookedSize',
    'holdbackCostCharged',
    'satellitePnl', 'satelliteHoldbackAsset', 'sellCorrectionPnlRemainder', 'partialFill', 'mergeSnapshot', 'untrackedSell',
  ],
};

/**
 * Annotation patches for fills attributeOrphanFills placed into existing
 * cycles (issues #705, #752). Pure — returns patches, never mutates — so
 * recalculateCycles (applies them) and previewRecalculateCycles (evaluates
 * patched copies) agree.
 *
 *   1. A row whose order already has rows in the target cycle copies that
 *      sibling's order-level fields it lacks (buy AND sell rows — a body TP
 *      sell row that sync-fills re-imported keeps its bodyPnl /
 *      bodyHoldbackAsset / ownership, instead of reading as a legacy sell).
 *   2. A sell with no sibling row, placed by buy→sell linkage, inherits
 *      OWNERSHIP only (isBodyOwned / bodyId / bodyTier / isSatellite) from the
 *      buys that link to it, when every such buy is owned by the same body.
 *      Its P&L is then priced by cycle pairing's linked-cost proration — the
 *      same numbers the source of truth already derives for it. A sell linked
 *      from any core buy (or from several bodies) is left alone.
 *
 * Without this an attributed body sell reads as a legacy core sell: it
 * enters core position rebuilds, and auto-link can
 * stamp unrelated core buys with it.
 *
 * @param {Array<{fill: Fill, cycleId: string}>} attributed
 * @param {Map<string, Fill[]>} cycleMap - Already holds the attributed fills
 * @returns {Map<Fill, Object>} fill → fields to assign
 */
const deriveAttributedAnnotations = (attributed, cycleMap) => {
  /** @type {Map<Fill, Object>} */
  const patches = new Map();
  if (!attributed || attributed.length === 0) return patches;
  const attributedFills = new Set(attributed.map(a => a.fill));

  // Build per-cycle sibling indexes once per referenced cycle (first non-attributed
  // row per orderId and side, matching Array.prototype.find tie-breaking).
  /** @type {Map<string, { buy: Map<string, Fill>, sell: Map<string, Fill> }>} */
  const siblingsByCycle = new Map();
  for (const { cycleId } of attributed) {
    if (siblingsByCycle.has(cycleId)) continue;
    /** @type {Map<string, Fill>} */
    const buy = new Map();
    /** @type {Map<string, Fill>} */
    const sell = new Map();
    for (const f of cycleMap.get(cycleId) || []) {
      if (attributedFills.has(f) || !f.orderId) continue;
      if (f.side === 'buy') {
        if (!buy.has(f.orderId)) buy.set(f.orderId, f);
      } else if (f.side === 'sell') {
        if (!sell.has(f.orderId)) sell.set(f.orderId, f);
      }
    }
    siblingsByCycle.set(cycleId, { buy, sell });
  }

  // 1. Sibling copy.
  for (const { fill, cycleId } of attributed) {
    const fields = ORDER_LEVEL_FIELDS[fill.side];
    if (!fields || !fill.orderId) continue;
    const siblings = siblingsByCycle.get(cycleId);
    const sideSiblings = siblings ? (fill.side === 'buy' ? siblings.buy : fill.side === 'sell' ? siblings.sell : null) : null;
    const sibling = sideSiblings ? sideSiblings.get(fill.orderId) : undefined;
    if (!sibling) continue;
    const patch = {};
    for (const field of fields) {
      if (sibling[field] !== undefined && fill[field] === undefined) {
        patch[field] = field === 'consumedBy' ? { ...sibling[field] } : sibling[field];
      }
    }
    if (Object.keys(patch).length > 0) patches.set(fill, patch);
  }

  // 2. Linked-buy ownership for sibling-less sells (sees step-1 patches).
  /** @type {Array<{fill: Fill, cycleId: string}>} */
  const candidateSells = [];
  /** @type {Set<string>} */
  const pass2Cycles = new Set();
  for (const entry of attributed) {
    const { fill, cycleId } = entry;
    if (fill.side !== 'sell' || !fill.orderId || patches.has(fill) || isBodyOwnedFill(fill)) continue;
    if (siblingsByCycle.get(cycleId)?.sell.has(fill.orderId)) continue;
    candidateSells.push(entry);
    pass2Cycles.add(cycleId);
  }
  if (candidateSells.length === 0) return patches;

  const view = (f) => (patches.has(f) ? { ...f, ...patches.get(f) } : f);
  /** @type {Map<string, Map<string, Fill[]>>} */
  const linkedBuysByCycle = new Map();
  for (const cycleId of pass2Cycles) {
    /** @type {Map<string, Fill[]>} */
    const bySellOrderId = new Map();
    for (const f of cycleMap.get(cycleId) || []) {
      if (f.side !== 'buy') continue;
      const buyView = view(f);
      const directSellId = buyView.sellOrderId;
      const consumedBy = buyView.consumedBy && typeof buyView.consumedBy === 'object'
        ? buyView.consumedBy
        : null;
      if (!directSellId && !consumedBy) continue;
      if (directSellId) {
        let list = bySellOrderId.get(directSellId);
        if (!list) {
          list = [];
          bySellOrderId.set(directSellId, list);
        }
        list.push(buyView);
      }
      if (consumedBy) {
        for (const sellOrderId of Object.keys(consumedBy)) {
          if (sellOrderId === directSellId) continue;
          let list = bySellOrderId.get(sellOrderId);
          if (!list) {
            list = [];
            bySellOrderId.set(sellOrderId, list);
          }
          list.push(buyView);
        }
      }
    }
    linkedBuysByCycle.set(cycleId, bySellOrderId);
  }

  for (const { fill, cycleId } of candidateSells) {
    if (!fill.orderId || patches.has(fill)) continue;
    const linkedBuys = linkedBuysByCycle.get(cycleId)?.get(fill.orderId);
    if (!linkedBuys || linkedBuys.length === 0 || !linkedBuys.every(isBodyOwnedFill)) continue;
    const bodyIds = new Set(linkedBuys.map(f => f.bodyId || null));
    if (bodyIds.size !== 1) continue;
    const [bodyId] = bodyIds;
    const tiers = new Set(linkedBuys.map(f => f.bodyTier).filter(Boolean));
    const patch = { isBodyOwned: true };
    if (bodyId) patch.bodyId = bodyId;
    if (tiers.size === 1) patch.bodyTier = [...tiers][0];
    if (linkedBuys.every(f => f.isSatellite)) patch.isSatellite = true;
    patches.set(fill, patch);
  }
  return patches;
};

/**
 * Build mapping from old cycle IDs to sequential cycle-1, cycle-2... IDs.
 * Completed cycles are ordered first by timestamp, followed by active cycles.
 * The live cycle (`currentId`) is always numbered LAST, even when it has no
 * fills yet (a fresh post-reset cycle), so renumbering can never hand its ID
 * to a historical cycle or leave it colliding with a renumbered one (#675).
 * @param {Map<string, number>} cycleTimestamps - Map of cycleId -> earliest fill timestamp
 * @param {Set<string>} completedIds - Set of completed cycleIds
 * @param {string|null} [currentId=null] - The engine's live cycle ID
 * @returns {{ idMap: Map<string, string>, nextCycleNumber: number, renumbered: number }}
 */
const buildCycleRenumberingMap = (cycleTimestamps, completedIds, currentId = null) => {
  const completedEntries = [];
  const activeEntries = [];
  for (const [id, ts] of cycleTimestamps) {
    if (currentId && id === currentId) continue;
    if (completedIds.has(id)) completedEntries.push([id, ts]);
    else activeEntries.push([id, ts]);
  }
  completedEntries.sort((a, b) => a[1] - b[1]);
  activeEntries.sort((a, b) => a[1] - b[1]);
  const ordered = [...completedEntries, ...activeEntries];
  if (currentId) ordered.push([currentId]);

  let cycleNum = 1;
  let renumbered = 0;
  const idMap = new Map();
  for (const [oldId] of ordered) {
    const newId = `cycle-${cycleNum}`;
    idMap.set(oldId, newId);
    if (oldId !== newId) renumbered++;
    cycleNum++;
  }
  return { idMap, nextCycleNumber: cycleNum, renumbered };
};

/**
 * Collect the earliest fill timestamp for each cycle across existing cycles and orphan cycles.
 * @param {Map<string, Fill[]>} cycleMap - Map of cycleId -> array of fills
 * @param {Array<{cycleId: string, fills: Fill[]}>} [orphanCycles=[]] - Array of recovered orphan cycles
 * @returns {Map<string, number>} Map of cycleId -> earliest timestamp
 */
const collectCycleTimestamps = (cycleMap, orphanCycles = []) => {
  const cycleTimestamps = new Map();
  for (const [id, cycleFills] of cycleMap) {
    for (const fill of cycleFills) {
      const ts = Number(fill.timestamp) || 0;
      const existing = cycleTimestamps.get(id);
      if (existing === undefined || ts < existing) {
        cycleTimestamps.set(id, ts);
      }
    }
  }
  for (const { cycleId, fills: cycleFills } of orphanCycles) {
    for (const fill of cycleFills) {
      const ts = Number(fill.timestamp) || 0;
      const existing = cycleTimestamps.get(cycleId);
      if (existing === undefined || ts < existing) {
        cycleTimestamps.set(cycleId, ts);
      }
    }
  }
  return cycleTimestamps;
};

/**
 * One Completed Cycles row: the cycle's paired sells priced by cycle pairing
 * (shared/cycle-pairing.mjs sumPairedSellsByCycle), the same numbers Filled
 * Orders and the Recalculate header read. A completed cycle whose sells all
 * priced to nothing (untracked, unpaired) reads zero.
 * @param {string} cycleId - Planned (pre-renumbering) cycle id
 * @param {Map<string, import('../../shared/cycle-pairing.mjs').CycleSellTotals>} totals - sumPairedSellsByCycle result
 * @returns {{cycleId: string, buys: number, sells: number, pnl: number, holdbackAsset: number}}
 */
const buildCycleDetail = (cycleId, totals) => {
  const cycle = totals.get(cycleId);
  return {
    cycleId,
    buys: cycle ? cycle.buys : 0,
    sells: cycle ? cycle.sells : 0,
    pnl: roundUSDC(cycle ? cycle.pnl : 0),
    holdbackAsset: roundAsset(cycle ? cycle.holdbackAsset : 0),
  };
};

/**
 * Which buys the legacy auto-link stamps with their completed cycle's sell.
 * Pure: reads the rows and returns the stamps, never mutating a fill, so
 * `recalculateCycles` applies exactly what `planCycleRecalculation` priced
 * (preview and apply cannot disagree on a cycle's rows).
 *
 * Auto-link buys to sells within completed cycles only (fixes orphaned buys display).
 * Skip active cycles to avoid linking unsold buys to early partial sells.
 *
 * This is legacy-core-only (#677): body/satellite buy linkage is owned by
 * TP placement (regime-engine.js) and boot annotation, not this heuristic.
 * In celestial mode a cycle can hold many bodies and is marked "completed"
 * once the sell ratio crosses CYCLE_COMPLETE_SELL_RATIO while other bodies
 * in the SAME cycle are still open with no TP placed yet (their buy has no
 * sellOrderId for a legitimate reason, not a crash to repair). Stamping
 * those open buys with an unrelated body's sell falsely closes them and
 * zeroes their heldOpenAssetQty. Also never auto-link inside the
 * ledger's current (still-live) cycle — a body there may not even have
 * attempted its TP placement yet.
 * @param {Iterable<Fill>} rows - Ledger fills (planned rows carry their planned cycleId)
 * @param {Set<string>} completedCycleIds - Completed cycles, under the rows' cycle ids
 * @param {string|null} currentCycleId - The live cycle, under the rows' cycle ids
 * @returns {Map<Fill, string>} buy → sell order id to stamp as its `sellOrderId`
 */
const planLegacyCycleLinks = (rows, completedCycleIds, currentCycleId) => {
  const cycleSellIds = new Map(); // cycleId -> first LEGACY (non-body/satellite) sell orderId
  // A sell recalc attributed into a cycle (#705) is a re-imported row. It
  // may serve as the cycle's legacy close only when core buys — and no
  // body/satellite buy — link to it: then it is provably the core TP. A
  // sell nothing links to, or one linked from body buys it could not
  // inherit a single owner from, would stamp unrelated core buys with
  // another order's sell (#752).
  const sellLinkOwnership = new Map(); // sell orderId -> { core, owned }
  // Ownership is tested once per fill; the later passes only see core fills.
  const coreFills = [];
  for (const fill of rows) {
    const owned = isBodyOwnedFill(fill);
    if (!owned) coreFills.push(fill);
    if (fill.side !== 'buy') continue;
    const linkedSellIds = new Set();
    if (fill.sellOrderId) linkedSellIds.add(fill.sellOrderId);
    if (fill.consumedBy && typeof fill.consumedBy === 'object') {
      for (const id of Object.keys(fill.consumedBy)) linkedSellIds.add(id);
    }
    for (const id of linkedSellIds) {
      const entry = sellLinkOwnership.get(id) || { core: false, owned: false };
      if (owned) entry.owned = true; else entry.core = true;
      sellLinkOwnership.set(id, entry);
    }
  }
  for (const fill of coreFills) {
    if (fill.side === 'sell' && fill.cycleAttribution) {
      const links = sellLinkOwnership.get(fill.orderId);
      if (!links || !links.core || links.owned) continue;
    }
    if (fill.side === 'sell' && fill.cycleId && completedCycleIds.has(fill.cycleId) && !cycleSellIds.has(fill.cycleId)) {
      cycleSellIds.set(fill.cycleId, fill.orderId);
    }
  }
  /** @type {Map<Fill, string>} */
  const links = new Map();
  for (const fill of coreFills) {
    if (fill.cycleId && fill.cycleId === currentCycleId) continue;
    // A buy folded in by timestamp alone (#705) was never part of the core
    // position the cycle's TP sold — stamping it would book its cost as
    // consumed by that sell (realized P&L / reserves).
    if (fill.cycleAttribution === 'timeframe') continue;
    if (fill.side === 'buy' && fill.cycleId && !fill.sellOrderId && completedCycleIds.has(fill.cycleId)) {
      const sellId = cycleSellIds.get(fill.cycleId);
      if (sellId) links.set(fill, sellId);
    }
  }
  return links;
};

/**
 * Earliest timestamp that belongs to the live cycle (issue #705): the
 * persisted start time when known; otherwise (legacy state / inferred
 * cycle) the earliest fill already stamped into the live cycle. Null
 * when neither is known — an empty cycle restored without a start time has
 * no safe boundary, so nothing is folded into it by timestamp.
 * @param {Map<string, Fill[]>} cycleMap
 * @param {string|null} liveCycleId
 * @param {number|null} liveCycleStartedAt - Persisted start time of the live cycle
 * @returns {number|null}
 */
const resolveLiveCycleStartTs = (cycleMap, liveCycleId, liveCycleStartedAt) => {
  if (!liveCycleId) return null;
  // A known start time is authoritative: fills stamped into the live cycle
  // with older timestamps (e.g. DCA-merge synthetic pending buys dated at
  // order creation) must not drag the fold boundary back over unrelated
  // history.
  if (liveCycleStartedAt !== null) return liveCycleStartedAt;
  /** @type {number|null} */
  let startTs = null;
  for (const fill of cycleMap.get(liveCycleId) || []) {
    const ts = Number(fill.timestamp);
    if (Number.isFinite(ts) && (startTs === null || ts < startTs)) startTs = ts;
  }
  return startTs;
};

/**
 * @typedef {Object} CycleRecalculationPlan
 * @property {Array<{fill: Fill, cycleId: string, reason: 'order'|'link'|'timeframe'}>} attributed -
 *   Orphans placed into existing cycles (#705); `fill` is the ledger's own row, to be stamped.
 * @property {Map<Fill, Object>} patches - Order-level annotations attributed rows inherit (#752), to be assigned.
 * @property {number} liveCycleOrphansAttributed - How many of `attributed` went into the live cycle.
 * @property {number|null} projectedCycleBuys - Distinct buy orders after attribution, or null if the live counter stays unchanged.
 * @property {number} orphanFillCount - Orphans left over for recovered cycles.
 * @property {Array<{cycleId: string, fills: Fill[]}>} orphanCycles - Recovered cycles, under their
 *   pre-renumbering `-recovered-N` IDs, holding the ledger's own rows.
 * @property {string|null} adoptedCycleId - Latest incomplete recovered cycle (pre-renumbering ID)
 *   adopted as the live cycle; only ever set when there was no live cycle (#675).
 * @property {{idMap: Map<string, string>, nextCycleNumber: number, renumbered: number}|null} renumbering -
 *   buildCycleRenumberingMap output; null when no recovered cycles were created.
 * @property {Array<{cycleId: string, buys: number, sells: number, pnl: number, holdbackAsset: number}>} cycleDetails -
 *   Completed cycles' rows, under final (renumbered) IDs, priced from cycle pairing.
 * @property {Fill[]} plannedRows - Copies of the ledger's rows as apply will leave them (planned cycle ids,
 *   inherited annotations, legacy auto-link stamps): the one pairing input the cycleDetails rows were priced from.
 *   A read-only preview derives its header totals from the same rows. Never write them back.
 * @property {number} orphansFixed - Orphan fills that get a cycle (attributed + recovered).
 * @property {string|null} activeCycleId - Live cycle after adoption and renumbering.
 * @property {Object<string, string>} idMap - old → new ID for every cycle the renumbering renames.
 */

/**
 * Plan a cycle recalculation over a ledger's fills (issue #1335). Pure:
 * never mutates a fill or any ledger state. Completion and stats are
 * evaluated on attributed rows with their inherited patches applied to
 * copies, which matches the ledger applying the patches to its rows.
 *   - Attributes orphan fills (cycleId: null) to existing cycles by order
 *     linkage, then folds unlinked ones that fall inside the live cycle's
 *     timeframe into it (issue #705) — before completion is evaluated
 *   - Splits the remaining orphans into recovered cycles by buy/sell pattern
 *   - Calculates BTC holdback per cycle and total reserves
 *   - Never moves the live cycle: incomplete orphan groups stay in their own
 *     recovered cycles, and the live cycle is only adopted from them when it
 *     was null. Renumbering keeps the live cycle last (#675).
 * @param {Object} params
 * @param {Iterable<Fill>} params.fills - Every fill in the ledger
 * @param {string|null} params.liveCycleId - The engine's live cycle
 * @param {number|null} params.liveCycleStartedAt - Persisted start time of the live cycle, or null when unknown
 * @param {number} [params.cycleCompletionRatio] - Completion threshold override (isCompletedCycle default otherwise)
 * @param {boolean} [params.includeBodyOwnedBuys=true] - Include body-owned buy orders in the projected counter.
 * @param {string} [params.baseCurrency] - Fund base asset; fees charged in it are not quote dollars
 * @returns {CycleRecalculationPlan}
 */
const planCycleRecalculation = ({ fills, liveCycleId, liveCycleStartedAt, cycleCompletionRatio, includeBodyOwnedBuys = true, baseCurrency }) => {
  // Ledger order feeds cycle pairing (as getDerivedRealizedPnL reads it);
  // attribution and recovery work in timestamp order.
  const ledgerFills = Array.from(fills);
  const allFills = [...ledgerFills].sort((a, b) => a.timestamp - b.timestamp);

  // Group fills by cycleId; collect orphans (cycleId: null) separately.
  const { cycleMap, orphanFills: allOrphanFills } = groupFillsByCycle(allFills);

  // Attribute orphans to existing cycles (linkage first, then the live
  // cycle's timeframe) BEFORE completion is evaluated, so a folded sell
  // that completes a cycle is seen by cycleDetails and auto-link (#705).
  const { attributed, remaining, liveCount } = attributeOrphanFills({
    cycleMap,
    orphanFills: allOrphanFills,
    liveCycleId,
    liveStartTs: resolveLiveCycleStartTs(cycleMap, liveCycleId, liveCycleStartedAt),
  });
  for (const { fill, cycleId } of attributed) {
    const cycle = cycleMap.get(cycleId);
    if (cycle) cycle.push(fill);
    else cycleMap.set(cycleId, [fill]);
  }
  // Order-level annotations live on EVERY row of an order (TP placement,
  // body annotation and #607 consumption all write per-orderId), so a
  // recovered partial row of an already-annotated order inherits them —
  // otherwise a body buy row reads as an unowned core buy (core totals,
  // legacy TP linkage, boot orphan adoption), and a body TP sell row as a
  // legacy core sell (core stats, auto-link) (#705, #752).
  // Rows an earlier recalc already attributed (#705 shipped before #752)
  // are re-derived too, so existing ledgers heal; patches only ever fill
  // fields a row lacks, so re-deriving is idempotent. Timestamp folds have
  // no order linkage to inherit from.
  const earlier = [];
  for (const [cycleId, cycleFills] of cycleMap) {
    for (const fill of cycleFills) {
      if (fill.cycleId === cycleId && fill.cycleAttribution && fill.cycleAttribution !== 'timeframe') {
        earlier.push({ fill, cycleId });
      }
    }
  }
  const patches = deriveAttributedAnnotations([...attributed, ...earlier], cycleMap);
  // Evaluate the inherited annotations on copies, so the cycleDetails match
  // what the ledger's rows read once the patches are applied.
  /** @type {Map<Fill, Fill>} */
  const patched = new Map();
  if (patches.size > 0) {
    for (const [fill, patch] of patches) patched.set(fill, { ...fill, ...patch });
    for (const [id, cycleFills] of cycleMap) {
      cycleMap.set(id, cycleFills.map(f => patched.get(f) || f));
    }
  }

  /** @type {number|null} */
  let projectedCycleBuys = null;
  if (liveCycleId && liveCount > 0) {
    const buyOrderIds = new Set();
    for (const fill of cycleMap.get(liveCycleId) || []) {
      if (fill.side === 'buy' && (includeBodyOwnedBuys || !isBodyOwnedFill(fill))) {
        buyOrderIds.add(fill.orderId);
      }
    }
    projectedCycleBuys = buyOrderIds.size;
  }

  // Which planned cycle each row belongs to: the ledger's own rows, or the
  // patched copies the cycles above were evaluated on.
  /** @type {Map<Fill, string>} */
  const plannedCycleOf = new Map();
  for (const [cycleId, cycleFills] of cycleMap) {
    for (const fill of cycleFills) plannedCycleOf.set(fill, cycleId);
  }

  // Assign the remaining orphan fills to recovered cycles by buy-sell
  // pattern: a sell ends a cycle, the next buy starts a new cycle. An
  // incomplete orphan group stays in its own recovered cycle — sync-fills /
  // manual-trade-import null-stamp historical fills on purpose (#108) — and
  // must NEVER displace the engine's live cycle (#675).
  const orphanCycles = splitOrphansIntoCycles(remaining);
  for (const { cycleId, fills: cycleFills } of orphanCycles) {
    for (const fill of cycleFills) plannedCycleOf.set(fill, cycleId);
  }

  // Completed cycles (sells have closed most of the position) get a row.
  const completedCycleIds = [];
  // The live cycle is still open at half sold: it is counted only once its
  // sells cover all of its buys. Below that, Cycles N would read one high
  // until the real close (#3099).
  for (const [cycleId, cycleFills] of cycleMap) {
    const threshold = cycleId === liveCycleId ? 1 : cycleCompletionRatio;
    if (isCompletedCycle(cycleFills, threshold)) completedCycleIds.push(cycleId);
  }
  let orphansFixed = attributed.length;
  /** @type {string|null} */
  let adoptedCycleId = null;
  for (const { cycleId, fills: cycleFills } of orphanCycles) {
    orphansFixed += cycleFills.length;
    if (isCompletedCycle(cycleFills, cycleCompletionRatio)) {
      completedCycleIds.push(cycleId);
    } else if (!liveCycleId) {
      // No live cycle to preserve — adopt the latest incomplete orphan group.
      adoptedCycleId = cycleId;
    }
  }
  let activeCycleId = adoptedCycleId !== null ? adoptedCycleId : liveCycleId;

  // Price every sell once through cycle pairing (pairing ignores cycleId), then
  // read each cycle's pnl, holdback and counts off it, exactly as the Filled
  // Orders view does, so the rows agree with getDerivedRealizedPnL() (the
  // header). Body-owned cycles price from their per-sell annotations like any
  // other; nothing here accumulates a second P&L (docs/pnl-architecture.md).
  // The rows are the ledger's after apply: planned cycle ids and attribution
  // stamped, inherited annotations patched, and the legacy auto-link's stamps
  // on core buys, so a preview prices what apply will leave behind.
  const reasonOf = new Map(attributed.map(a => [a.fill, a.reason]));
  const plannedRows = ledgerFills.map(f => {
    const row = patched.get(f) || f;
    const planned = { ...row, cycleId: plannedCycleOf.get(row) ?? row.cycleId };
    if (reasonOf.has(f)) planned.cycleAttribution = reasonOf.get(f);
    return planned;
  });
  for (const [row, sellId] of planLegacyCycleLinks(plannedRows, new Set(completedCycleIds), activeCycleId)) {
    row.sellOrderId = sellId;
  }
  const cycleTotals = sumPairedSellsByCycle(pairCycleFills(plannedRows, baseCurrency), plannedRows, row => row.cycleId || 'unknown');
  const cycleDetails = completedCycleIds.map(cycleId => buildCycleDetail(cycleId, cycleTotals));

  // Renumber cycles only when orphan fills created new (recovered) cycle
  // IDs that need sequential numbering. Attributing orphans into existing
  // cycles creates no new IDs, so it keeps IDs stable.
  /** @type {ReturnType<typeof buildCycleRenumberingMap>|null} */
  let renumbering = null;
  /** @type {Object<string, string>} */
  const idMap = {};
  if (orphanCycles.length > 0) {
    const cycleTimestamps = collectCycleTimestamps(cycleMap, orphanCycles);
    const completedIds = new Set(cycleDetails.map(d => d.cycleId));
    renumbering = buildCycleRenumberingMap(cycleTimestamps, completedIds, activeCycleId);
    for (const [oldId, newId] of renumbering.idMap) {
      if (oldId !== newId) idMap[oldId] = newId;
    }
    for (const detail of cycleDetails) {
      detail.cycleId = renumbering.idMap.get(detail.cycleId) ?? detail.cycleId;
    }
    if (activeCycleId) {
      activeCycleId = renumbering.idMap.get(activeCycleId) ?? activeCycleId;
    }
  }

  return {
    attributed,
    patches,
    liveCycleOrphansAttributed: liveCount,
    projectedCycleBuys,
    orphanFillCount: remaining.length,
    orphanCycles,
    adoptedCycleId,
    renumbering,
    cycleDetails,
    plannedRows,
    orphansFixed,
    activeCycleId,
    idMap,
  };
};

module.exports = {
  LEGACY_CONSUMPTION_KEY,
  ORDER_LEVEL_FIELDS,
  isCompletedCycle,
  planCycleRecalculation,
  planLegacyCycleLinks,
};
