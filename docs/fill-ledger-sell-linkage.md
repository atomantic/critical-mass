# Fill Ledger: Buy→Sell Linkage

## Overview

The fill ledger tracks all buy and sell fills from the exchange. Each buy fill can be annotated with a `sellOrderId` that links it to the sell order that eventually sold those BTC. This linkage powers the dashboard's Filled Orders view, which shows each sell grouped with its source buys.

## How Linkage Works

```
Buy fill (orderId: "abc123")
  → annotated with { sellOrderId: "xyz789" }
  → Dashboard groups this buy under sell "xyz789"
```

### Annotation Fields

| Field | Purpose |
|---|---|
| `sellOrderId` | Links buy to its sell order (set on buy fills) |
| `bodyId` | Links fill to its celestial body (set on both buy and sell fills) |
| `bodyTier` | Celestial tier (satellite, moon, planet, etc.) |
| `isBodyOwned` | Marks a fill as owned by a celestial body (`isSatellite` is the legacy flag; `isBodyOwnedFill` accepts either, or a `bodyId`) |
| `bodyAvgPrice` | The body's average price at the sale (set on sell fills) |
| `bodyBtcQty` | Body quantity this sale consumed: sold size on a partial, whole body on a close (set on sell fills) |

### Annotation Code Paths

1. **Body TP placement** (`src/regime/regime-tp-placement.js:placeBodyTp`) — When a body's TP order is placed, `linkBodyBuysToTp` stamps `sellOrderId`, `bodyId` and `bodyTier` on all source buy fills
2. **Body TP fill** (`src/regime/regime-fill-handler.js:handleOrderFill` → `src/regime/regime-sell-fill.js`) — When a body's TP fills, source buys get linked to the fill orderId and record `consumedBy`
3. **Retroactive annotation** (`repairHistoricalFillAnnotations` in `src/regime/regime-fill-annotations.js`, called from `restoreAll`) — On startup, ensures the current cycle's body buy fills are annotated
4. **Offline fill detection** (`src/regime/regime-startup-recovery.js:checkOfflineOrderFills`, called from `restoreAll`) — Bodies that filled while offline get annotated
5. **New body creation** (`src/regime/regime-fill-handler.js:handleOrderFill` → `src/regime/regime-buy-booking.js`) — New buy fills get `bodyId` when their body is created

## Stale `sellOrderId` mismapping: rules

Three root causes of wrong or missing sell linkage were fixed. The one-time `repair-sell-linkage.js` script is retired. The rules that remain:

1. **Sentinel `sourceOrderIds: ['core-migration']`:** Iterating only `sourceOrderIds` misses real buy fills on migrated bodies. **Rule:** Always iterate `body.buyOrders` alongside `sourceOrderIds` and skip `'core-migration'`.
2. **Core TP stealing body buys:** Core TP annotation must not claim celestial buys not yet marked `isSatellite`. **Rule:** Exclude both `fill.isSatellite` and `fill.bodyId`.
3. **Stale `sellOrderId` after TP cancel/replace:** A failed re-annotation leaves buys pointing at cancelled TP orderIds. **Rule:** Re-annotating via both `sourceOrderIds` and `buyOrders` overwrites stale links via `Object.assign`.

### Data repair procedure

The engine holds the fill ledger in memory and persists annotation changes. External disk edits can be overwritten while it is running. For a new incident, use the [P&L recovery playbook](pnl-architecture.md#recovery-playbook), drain the gateway before stopping the associated engine, and validate a targeted repair against copies before applying it. Preserve the current `consumedBy` records described below; reassigning `sellOrderId` alone cannot establish how much of a buy has been consumed.

### Prevention Checklist

When modifying annotation code, verify:

- [ ] `body.buyOrders` is iterated alongside `sourceOrderIds` (handles core-migration bodies)
- [ ] `'core-migration'` orderIds are skipped (they don't match real fills)
- [ ] Body TP re-placement annotates with new orderId via both `sourceOrderIds` and `buyOrders`
- [ ] Offline fill detection also links source buys to the sell orderId
- [ ] Repair scripts preserve the affected body's ownership and consumption metadata; do not relabel every repaired buy as a satellite

## What `sellOrderId` is not

`sellOrderId` is a **crash-resilience breadcrumb, not a consumption record.** It is
stamped at TP *placement* over every fill of a buy order, and re-stamped whenever
bodies merge or a TP is cancelled and replaced. It carries no quantity: a buy order
that was only partly sold looks exactly like one that was fully sold. Two rules follow.

**1. Do not derive inventory from `sellOrderId` or the exchange balance.**
`computeRealizedFromCyclePairs` counts a buy as held open through its consumption
record. The binary rule (open when `sellOrderId` is absent or names a sell with no
fills) applies only to buys without a valid record; with one, the unsold remainder
above the dust threshold stays open (`computeBuyOpenQty` in `shared/cycle-pairing.mjs`).
A quantity-aware reading of the link is still wrong, because the link is re-stamped.
The only identity that cannot lie is

```
exchange balance == Σ body.assetQty + realizedAssetPnL (reserves)
```

`checkPositionCoverage` (run at the end of `sweepLedgerDrift`) checks exactly
that, logs `⚖️ Position coverage gap`, and stays detect-only. Repair is per order:
Manual Trades "Import buy" (`importBuy`) re-reads one buy order's fills from the
exchange and books them into a body at their real cost.

**2. A partially filled buy stays tracked.** `handleOrderFill`'s buy branch must not
drop the order from `positionState.pendingEntryOrders` on a partial fill. That list
is the only persisted mirror of order-executor's in-memory `pendingOrders` map, and
Gemini has no order-events WebSocket (`src/adapters/gemini/websocket.js` subscribes
only to public `bookTicker` and `trade` streams), so polling that map is the sole
detector of an order completing. A partially filled buy that is still open stays in
`pendingEntryOrders`/`pendingLadderOrders` (`updatePendingBuyTracking` in
`src/regime/regime-buy-booking.js`) and is removed only once terminal;
`tests/partial-entry-tracking.test.js` pins it.

## Per-buy consumption records (issue #607)

`sellOrderId` still links a buy to its sell for display and for the fallback
P&L of unannotated sells, but it no longer decides whether a buy is *closed*.
Every body sale — full TP fill, partial TP fill, merge-snapshot fill — now
records what it consumed from each buy order:

```
buy fill rows of order "abc123"
  → consumedBy: { "<sellOrderId>": 0.86, ... }   (base quantity per sell)
```

- **What counts as consumed:** sold quantity plus the holdback the sale books
  as reserves (`bodyHoldbackAsset`). A partial books no reserve and consumes
  only what sold. A complete merge-snapshot fill whose live body object
  survives closes the snapshot body the same way: it consumes sold +
  holdback and removes that whole snapshot from the live body, leaving only
  a fold-in the snapshot's TP never covered (issue #718). So for sells booked
  this way,
  `Σ buy size − Σ sell size == heldOpenAssetQty + realizedAssetPnL` holds by
  construction: the coverage identity from the ledger alone.
- **Late fill of a merged-away body (#3167):** when the old TP of a rolled-up
  source fills after its cancel was reported clean, the sale closes nothing. It
  consumes only the sold quantity, first from the source's own buys, then from
  the surviving body's other buys, and books no holdback. The survivor loses that
  quantity and cost, and its TP is re-sized. If those buys were already sold, the
  quantity is `bodyReservesSoldAsset` at zero cost (`planLateMergedSale` in
  `src/regime/regime-sell-booking.js`).
- **How it is attributed:** each `body.buyOrders` entry is a tranche with its
  own `consumedQty`. A sale is spread over the tranches in proportion to their
  open quantity, the same proration the body applies to its `costBasis`
  (`celestialHierarchy.planBodyConsumption`). A tranche folded in after an
  earlier sale starts at 0, so it never inherits that sale's consumption
  (issue #704). Merge snapshots copy `buyOrders`, so a Race-3 fold-in is not
  charged for a TP it was never part of.
- **Held open:** an order with a `consumedBy` record holds
  `size − Σ consumedBy` open, as open quantity. The unsold remainder of
  a partly-sold order — including ledger quantity no body ever attributed,
  like the 1.14 ETH above — stays in `heldOpenAssetQty` instead of vanishing.
- **Idempotent:** entries are keyed by sell order, so re-booking the same sell
  (crash replay) overwrites rather than double-consumes.
- **Full close:** a sale that closes the body consumes every tranche it
  covered in full, so an approximate legacy seed can never strand a sliver of
  a closed body open.
- **Boot seal:** on engine start, every buy order with no record whose
  `sellOrderId` names a sell with fills (closed under the legacy rule) is
  sealed as `consumedBy: { __legacy__: size − open qty in live tranches }`.
  The link must be read while it still says so: the next TP placed for a
  later tranche of the same order re-stamps `sellOrderId` on every row, so
  the seal runs before offline fill recovery or any boot-time TP placement.
  An order a live body references through a tranche it cannot measure (no
  positive `assetQty`, or a `sourceOrderId` with no tranche) is left unsealed.
- **Legacy:** orders no sell has recorded against keep the boolean rule, and
  `consumedCostFraction` is now only stamped on those (composed per order,
  issue #704). The first record on a pre-#607 order seeds `__legacy__` with
  everything the order had already lost: its ledger size minus what its live
  tranches (in any body) still hold open. An order filled in advancing
  partials can be split across bodies, one of them closed long ago under
  `sellOrderId` closure, and that sold part must not come back as open. Orders
  whose tranches were all created under #607 are never seeded this way —
  quantity no tranche holds is genuinely unsold and stays visible. When a
  body holds quantity no tranche accounts for (an adopted body merged in,
  tranches from before `buyOrders` tracked quantities), that share of each
  sale is left unrecorded rather than loaded onto the other tranches, and the
  engine logs the tranche coverage.

`positionCoverage.ledger` on `getState()` reports the ledger-only reading of
the coverage identity (`unmodelled = net − inBodies − reserves`) and the open
buy inventory no body tracks (`untrackedOpen = heldOpen − inBodies`). The drift
sweep warns on the ledger gap (`⚖️ Ledger coverage gap`) when it cannot read
an account balance for the fund.
