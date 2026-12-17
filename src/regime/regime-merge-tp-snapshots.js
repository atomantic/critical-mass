// @ts-check
'use strict';

// Bound the history queried at startup while retaining delayed exchange corrections.
const MERGE_TP_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** @typedef {import('./celestial-hierarchy').CelestialBody} CelestialBody */
/** @typedef {NonNullable<CelestialBody['buyOrders']>[number]} BuyTranche */
/** @typedef {import('./regime-engine-context').MergeSnapshot & {retiredAt: number, lateSaleBooked?: boolean, bookedSize?: number}} CompletedMergeTp */
/** @typedef {{bodyId: string, index: number}} TrancheReference */
/** @typedef {{snapshot: CompletedMergeTp, buyReferences: (TrancheReference|null)[]}} SavedMergeTp */

/** @param {Map<string, CompletedMergeTp>} snapshots */
const pruneCompletedMergeTps = (snapshots, now = Date.now()) => {
  for (const [orderId, snapshot] of snapshots) {
    if (snapshot.retiredAt <= now - MERGE_TP_RETENTION_MS) snapshots.delete(orderId);
  }
};

/**
 * The booking path identifies tranches by object identity. Save references
 * into the same state file so that a restored snapshot shares those objects
 * again, even if identical tranches of one buy were added at different times.
 * Detached tranches retain their saved consumption data.
 * @param {Map<string, CompletedMergeTp>} snapshots
 * @param {CelestialBody[]} bodies
 * @returns {SavedMergeTp[]}
 */
const serializeCompletedMergeTps = (snapshots, bodies) => {
  if (!snapshots.size) return [];
  /** @type {Map<BuyTranche, TrancheReference>} */
  const references = new Map();
  for (const body of bodies) {
    body.buyOrders?.forEach((tranche, index) => references.set(tranche, { bodyId: body.id, index }));
  }
  return [...snapshots.values()].map(snapshot => ({
    snapshot,
    buyReferences: snapshot.buyOrders.map(tranche => references.get(tranche) ?? null),
  }));
};

/**
 * @param {Map<string, CompletedMergeTp>} snapshots
 * @param {SavedMergeTp[] | undefined} saved
 * @param {CelestialBody[]} bodies
 */
const restoreCompletedMergeTps = (snapshots, saved, bodies, now = Date.now()) => {
  snapshots.clear();
  if (!Array.isArray(saved)) return;
  const byId = new Map(bodies.map(body => [body.id, body]));
  for (const { snapshot, buyReferences } of saved) {
    if (!snapshot?.tpOrderId || !Number.isFinite(snapshot.retiredAt)
      || snapshot.retiredAt <= now - MERGE_TP_RETENTION_MS) continue;
    const buyOrders = snapshot.buyOrders.map((tranche, index) => {
      const ref = buyReferences[index];
      const liveTranche = ref && byId.get(ref.bodyId)?.buyOrders?.[ref.index];
      return liveTranche && liveTranche.orderId === tranche.orderId ? liveTranche : tranche;
    });
    snapshots.set(snapshot.tpOrderId, { ...snapshot, buyOrders });
  }
};

module.exports = { pruneCompletedMergeTps, serializeCompletedMergeTps, restoreCompletedMergeTps };
