# Adaptive Entry Stale Timeout

## Problem

Reactive entry bids were cancelled on a single fixed timer (`orderStaleMs`),
regardless of how far below mid the bid rested. The engine deliberately varies
that distance — momentum-based offsets (`entryOffsetUpBps` / `entryOffsetDownBps`),
macro-regime multipliers, and aggressiveness presets (5–25 bps neutral offsets) —
but the timer never followed. The time price needs to reach a bid grows
roughly **quadratically** with its depth, so one timer cannot fit all offsets.

Measured on 30 days of Coinbase BTC-USDC 1-minute candles (June–July 2026,
median 1m true range ≈ 6 bps), probability that price touches a bid X bps
below the close within a window:

| Offset | ≤1m | ≤2m | ≤5m | ≤10m | ≤30m | ≤60m |
|---|---|---|---|---|---|---|
| 5 bps  | 28% | 41% | 58% | 69% | 82% | 87% |
| 12 bps | 6%  | 13% | 27% | 41% | 62% | 72% |
| 18 bps | 2%  | 6%  | 14% | 25% | 48% | 61% |
| 25 bps | 1%  | 2%  | 8%  | 15% | 35% | 49% |

Consequences of the fixed timer:

- **Momentum-down bids never worked.** A 15 bps down-offset bid (×1.2 in
  MARKUP → 18 bps) under a 120s timer had ~6–8% fill probability — ~92% of
  the "catch the falling price" bids were pulled before price could reach
  them, then re-anchored below the new mid. In a slow decline the bid chases
  the price down forever and never fills; only a fast crash outruns the timer.
- **TREND regime halved the timer** (0.5×) exactly when the down-offset bids
  are deepest, dropping fills to ~3%.
- **Presets scaled the offset but not the timer.** A pair on the `moderate`
  preset (18 bps) with the default `orderStaleMs: 30000` fills <3% of its
  resting windows — the engine is a cancel/replace loop that only fills on
  flash moves.

## Fix

`computeAdaptiveStaleMs(offsetBps, atr1m, price, config)` in
`src/regime/volatility-utils.js`, applied per order at entry placement
(`src/regime/regime-entry.js` → `placeEntryBid(…, entryStaleMs)`):

```
staleMs = clamp( 4min × (offsetBps / ATRbps)²,  orderStaleMs,  max(orderStaleMs, maxIntervalMs) )
```

- **4min × (offset/ATR)²** — empirical touch-time scale: at median vol a bid
  ≈1×ATR deep reaches ~50–60% fill probability in ~4 minutes, and touch time
  scales quadratically with depth (validated 5→25 bps on the table above).
- **Floor `orderStaleMs`** — the operator's configured repricing cadence.
  High volatility (large ATR) shortens the computed window toward the floor,
  never below it.
- **Cap `maxIntervalMs`** — a resting entry blocks new reactive entries
  (pending-entry guard in `evaluateReactiveEntry`), so a longer window would starve
  the buy cadence the preset promises.
- **No regime multiplier on top.** The old HARVEST/CAUTION/TREND multiplier
  (1.0/0.7/0.5×) is only the fallback for an entry with no per-order window.
  Placed, restored and adopted entries always carry one, so it does not
  shorten them: regime speed is
  already encoded in the ATR term, and applying both would re-shorten exactly
  the deep bids the fix is meant to protect.
- If ATR/price are unavailable (startup), falls back to `orderStaleMs`
  (previous behavior).
- **Restored entries are re-armed.** `restorePendingOrder` (startup restore,
  orphan adoption, reconcile re-arm) arms a fresh stale timer for a resting
  `entry` with only the *remaining* window: `staleMs - (now - placedAt)`, where
  `placedAt` is the exchange creation time when known and `staleMs` is the
  adaptive window the bid was placed with, saved on its `pendingEntryOrders`
  row. A row saved before that field existed, or an orphan adopted at startup,
  uses the cap `max(orderStaleMs, maxIntervalMs)` instead: the offset is
  unknown, and the floor would cancel a deep bid seconds after a restart.
  Entries adopted from a placement intent (crash between placement and
  tracking) keep the adaptive window too: `placeEntryBid` records `staleMs` on
  the intent, and an intent without it uses the same cap.
  An order already past its window is cancelled after a 5 s grace (startup is
  still booking offline partials), and re-restoring an entry whose timer is
  live does not postpone it.
- **Partially filled entries are cancelled too.** At the timeout a resting
  entry that is `OPEN` (any `completionPercentage`) or `PARTIALLY_FILLED` is
  cancelled via `safeCancelOrder`; the filled portion is routed through
  `onFillDetected` so it is booked into a body, and the unfilled remainder stops
  blocking new reactive entries. Without this the one-shot timer would be
  consumed by a partial and the bid would rest until price returned.

Both executors honor the per-order value: the live executor's
`scheduleStaleOrderTimeout` `setTimeout` path (`staleMsOverride ?? getEffectiveStaleMs()`),
and the dry-run executor's `checkEntryFills` (`order.staleMs ?? config.orderStaleMs`),
so live and dry-run regime entries use the same adaptive window. Dry-run fills
are still price-check simulations, not exchange execution guarantees.

Use a dry-run regime fund to observe adaptive entry behavior without placing live orders. Dry-run fills are price-check simulations, so they cannot validate this timeout or predict live entry fill rates.

## Preset changes

`DEFAULT_AGGRESSIVENESS_PRESETS` (`src/config/regime-preset-contract.js`, built from the `preset` values on each field in `shared/regime-fields.mjs`) now pin all three offsets plus the stale
floor per level (previously every level inherited the global 5/15 momentum
offsets, so a conservative fund with up-momentum bid *tighter* than its own
neutral offset — 5 bps vs 25 bps — inverting the intent):

| Level | neutral | up (0.5×) | down (1.5×) | orderStaleMs floor |
|---|---|---|---|---|
| conservative | 25 | 13 | 38 | 300000 |
| moderate     | 18 | 9  | 27 | 180000 |
| aggressive   | 12 | 6  | 18 | 120000 |
| maximum      | 5  | 3  | 8  | 60000  |

Presets are stamped into the pair's regime config when selected on the
dashboard — existing pairs keep their current values until a preset is
re-applied.

## Example (BTC-USDC, `maximum`, ATR ≈ 6 bps)

With the current shipped preset, the floor is 60 seconds and the cap is
20 minutes (`maxIntervalMs: 1200000`). At a price of $100,000 and 1-minute
ATR of $60 (6 bps), the formula gives:

| Situation | offset used for bid | adaptive timeout |
|---|---|---|
| neutral, no macro adjustment | 5 bps | 166.667 s |
| up momentum, no macro adjustment | 3 bps | 60 s (floor) |
| down momentum, no macro adjustment | 8 bps | 426.667 s |
| down momentum with ×1.2 macro offset | 10 bps (8 × 1.2 = 9.6, rounded) | 666.667 s |

These are timeout calculations, not fill-probability predictions. The measured
probabilities above describe the historical sample and its offsets, not a
guarantee for the current preset. Custom or previously saved fund settings can
produce different windows.
