# P&L Calculation Architecture

This doc describes how realized and unrealized P&L are computed, the
historical regressions we've hit, and the invariants that prevent them from
recurring. **Read this before changing anything that touches `realizedPnL`,
`realizedAssetPnL`, or `fill-ledger.json`.**

See `AGENTS.md` for the short version. This doc is the long form.

## The model

The engine flips buy orders profitably. The accounting unit is the **cycle**:

```
buy(n) → sell(1)
```

Many buys accumulate inside a body; one TP sell closes them. **Cycles are
atomic** — a sell only consumes its own cycle's buys. The designed
exception is body merges (operator roll-up / Collapse All, dust consolidation,
recovery auto-collapse), which deliberately span cycles.

### Holdback is intentional

A body buys `body.assetQty` of asset, then places a TP for
`body.assetOnOrder = body.assetQty − planned_holdback`. When the TP fills:

- `summary.totalSize` (filled qty) **equals `body.assetOnOrder`** on a
  healthy 100% fill — NEVER `body.assetQty`.
- The remainder, `body.assetQty − summary.totalSize`, is intentionally
  retained as asset-side profit (reserves).
- Cost basis attributed to this sell is prorated:
  `proratedCostBasis = body.costBasis × (summary.totalSize / body.assetQty)`.
  Both this proration and the partial-vs-holdback classification below live
  in `classifyTpFill` (`src/regime/regime-sell-booking.js`), shared by the live
  body path and the merge-snapshot path.

The unattributed cost (the cost basis of the held-back portion) is
implicitly written off — reserves carry forward as zero-cost. This is the
design: the bot takes profit in BOTH dollars and asset.

The "partial fill" case worth defending against is
`summary.totalSize < body.assetOnOrder` (TP placed for X, exchange filled <X
before something interrupted) — distinct from designed holdback.

### Reserves sold by an oversized stale TP (issue #770)

A stale TP sized for a larger, pre-deduction body (the #744 merge-snapshot
race) can sell MORE than the body still holds, so
`body.assetQty − summary.totalSize < 0`. The extra asset came out of the
zero-cost reserves. `bodyPnl` already charges the body's whole remaining cost
against the full proceeds, so those proceeds are realized USD at zero cost,
and reserves must shrink by the same quantity or the asset is counted twice.

The engine records this as `bodyHoldbackAsset: 0` plus a separate,
non-negative `bodyReservesSoldAsset`, never as a negative holdback: the pairing clamps
negative holdback annotations to 0 (legacy corrupt rows), and
`fill-ledger.js`'s `load()` rewrites any sell still carrying one — negative
`bodyHoldbackAsset`/`satelliteHoldbackAsset` rows written between #769 and
#770 (neither ever released) into holdback 0 + `bodyReservesSoldAsset` — in
memory, on every load, so every reader (including a read-only diagnostic
script) computes correct P&L immediately (issue #779). It does not persist
the rewrite itself — same reasoning as the pre-existing `netFee` legacy
backfill in the same function — so it never turns a read-only caller into a
second, uncoordinated writer of a live fund's ledger file; the repaired
rows reach disk via the owning engine's own next ordinary persist. The
position-coverage identity `ledgerNetAsset == heldOpenAssetQty +
realizedAssetPnL` holds only with the drawdown subtracted.

## Single source of truth

```
position.realizedPnL       ← Σ per-sell bodyPnl across the fill ledger, over sells
                              not flagged untrackedSell
position.realizedAssetPnL  ← Σ per-sell bodyHoldbackAsset − Σ bodyReservesSoldAsset
                              (same sells)
position.unrealizedPnL     ← held_qty × price − held_cost, where the held
                              position is Σ body.assetQty and Σ body.costBasis
                              (totalAsset/totalCostBasis with no bodies);
                              computed once, on the server, by
                              valueHeldPosition (src/ledger/apy-calculator.js)
```

The held position is valued from its bodies, not from the ledger's open buys:
an open buy no body owns has no coins in the position, so it is not charged
against it (it stays visible as `positionCoverage.ledger.untrackedOpen`). The
engine tick, the running engine's status snapshot, the stopped-fund status
and APY all call `valueHeldPosition` at the payload's price, and the admin reads `position.unrealizedPnL` rather than
recomputing it.

The two realized fields are derived by the pure `computeRealizedFromCyclePairs(fills)` in
`src/ledger/fill-ledger-realized.js`, exposed (memoized on the ledger version) as the
fill ledger's `computeRealizedFromCyclePairs()` method and invoked by
`src/regime/regime-state-persistence.js:refreshRealizedFromCyclePairs()` on every
state save and status emit. It also derives `heldOpenAssetQty` (the open base
quantity per the consumption records), which only position coverage reads; no
open-buy cost is derived, since the held position is valued from the bodies. `closed-trades.json` is a retired audit log: no code reads or writes it, and backups leave it out (issues #2736, #2777).

### Why per-sell annotations

`bodyPnl` and `bodyHoldbackAsset` are written by the engine when a TP fills,
using the body's prorated cost basis at sell time. They reflect the engine's
own ledger of "what this cycle netted." Reading them back is a true cycle-pair
derivation.

**Crucial detail:** `annotateFillsByOrderId` writes the same metadata to
**every partial-fill row** of the same `orderId`. The cycle-pair derivation
takes ONE bodyPnl value per orderId — summing across partials would multiply
the pnl by N. See the dedup logic in `computeRealizedFromCyclePairs`.

For a sell without a P&L annotation, pairing charges linked buy cost only for
the quantity sold. If a sell exceeds its positive linked buy quantity by more
than the one-satoshi recovery tolerance, only the covered share of net proceeds
is realized: `net proceeds × linked size / sold size − linked cost`. The
uncovered quantity counts toward `unpairedSellQty` and the sale books no
holdback. Each additional recovery buy stamped with the same sell order covers
more of the original sale.

### Total P&L display

```
total = realizedPnL + (realizedAssetPnL × current_price)
```

Realized USD profit + reserves marked-to-market. Reserves are zero-cost; their
full mark-to-market value is profit. The UI's per-cycle rows and the grand
total header are derived from the same pairing, so they always agree.

### Foreign sells (issues #672, #750)

A sell the engine did not place is annotated `untrackedSell`: no bodyPnl, no
capital credit, no cycle close. `priceSells` in `shared/cycle-pairing.mjs`
applies this once, to the pairing every surface reads: an order whose folded
`untrackedSell` flag is true is priced `pnl = null`, `holdback = 0`,
`reservesSold = 0`, and is not counted as unpaired, even if its rows still carry
`bodyPnl`/`bodyHoldbackAsset` annotations (the flag is per order, so one flagged
row is enough). Realized P&L, realized asset P&L, Filled Orders, Transactions
and APY therefore all exclude it, and `untrackedSellQty` is the Σ size of the
pairing's flagged sells. Transactions (`shared/transactions-regime-pnl.mjs`)
holds no pricing of its own: each row is the pairing's per-order pnl and net
holdback prorated by the row's share of the order, with no running average. Its source — reserves or managed position — is
unknowable, so the position model (`totalAsset`/`totalCostBasis`,
`realizedAssetPnL`) is **not** adjusted. The ledger carries it instead:
`ledgerNetAsset` already nets it out, `untrackedSellQty` breaks it out, and the
drift sweep surfaces it as `positionCoverage.ledger.untrackedSold` against the
negative `unmodelled` gap it opens. Reconciling it is an operator action.

### Per-cycle rows

Every per-cycle number is the one pairing summed by cycle: a sell order belongs
to the cycle of its first fill, and `sumPairedSellsByCycle`
(`shared/cycle-pairing.mjs`) totals its pnl, holdback less reserves sold, and
linked buy orders. Filled Orders (`aggregateRegimeFills`) and the Recalculate
preview's Completed Cycles rows (`planCycleRecalculation`, over the planned
cycle ids) both call it, so body-owned cycles price from their per-sell
annotations like any other and a cycle's rows plus the live cycle's own sells
equal `realizedPnL`. The planner keeps no P&L accumulator, and neither
`recalculateCycles()` nor `previewRecalculateCycles()` returns one. The planner
prices the rows as apply will leave the ledger, including the legacy auto-link's
stamps on core buys (`planLegacyCycleLinks`, the same decision apply applies), so
preview and apply rows agree. The preview's header
(`realizedPnL` / `realizedAssetPnL` after) is the same derivation
(`computeRealizedFromCyclePairs`) run over the plan's rows (`plannedRows`,
returned by `previewRecalculateCycles` as `plannedRealized`), so it equals what
`getDerivedRealizedPnL()` reads after apply, not the ledger as it stands before
the auto-link.

## Subordinate display sources

These exist for UI/audit purposes. They may briefly diverge from the
source-of-truth values — that's expected. Don't "fix" the source of truth
to match them.

| Source | What it is | When it diverges |
|---|---|---|
| `body.avgPrice` | Weighted average of body's recorded buys | Drifts when bodies consolidate; only meaningful for the current snapshot |

## What is NOT a source of truth

Each of these caused a real accounting regression — see the catalog below.

- **Exchange balance** (`adapter.getAccountBalance()`): includes non-bot
  assets. Never derive bot metrics from it (see [R2](#r2-auto-orphan-startup-recovery-sold-242k-of-btc)).
- **State `totalAsset` as an accumulator**: it's a snapshot, sum of current
  body `assetQty`. Mutating via `+=` during consolidation caused the
  realizedAssetPnL inflation bug (see [R1](#r1-realizedassetpnl-cumulative-inflation)).
- **Closed-trades sum as `realizedPnL`**: was the source until rectification
  cleared the file; engine then used a partial sum. Now always cycle-pair.
- **FIFO replay** (removed): it ignored cycle boundaries and over-counted when
  designed holdback existed. Cycle pairing is the only realized-P&L model.

## Recovery properties

Some derived files can be rebuilt from the annotated fill ledger. Raw exchange
executions alone do not preserve the bot's accounting annotations, so clearing
that ledger is not a self-healing operation and can cause P&L drift.

| Action | Self-heal? | Mechanism |
|---|---|---|
| Delete or truncate a leftover `closed-trades.json` | ✅ (nothing to heal) | Retired: no code reads or writes it (#2736, #2777), and new backups leave it out. Restoring an older backup that holds one copies it back unchanged |
| Rebuild the ledger from raw exchange executions | ❌ | Exchange exports do not contain cycle ownership, buy-to-sell pairing, `consumedBy`, `bodyPnl`, or holdback annotations. Preserve the annotated ledger and relevant state before any rebuild; use the [targeted repair steps](#step-4-prepare-a-targeted-repair) to investigate and verify a recovery |
| Bodies removed/added | ✅ | Cycle-pair derivation reads ledger annotations, not body state |
| WS drops fills | ❌ until ingested | Underlying data integrity problem; rectification scripts pull from exchange API |

## Regression catalog

These all happened in production. Review the relevant entry before changing P&L logic.

### R1: `realizedAssetPnL` cumulative inflation
- **Symptom**: reserves CRO grew to 66,534 when exchange held 38k total.
- **Cause**: body consolidation rolled holdback into a `+=` accumulator
  without deducting the recycled portion.
- **Fix**: derive `realizedAssetPnL` from per-sell `bodyHoldbackAsset`
  annotations summed across the ledger. Never from running totals.
- **Don't**: re-introduce any `position.realizedAssetPnL +=` pattern.

### R2: Auto-orphan startup recovery sold $242K of BTC
- **Symptom**: orphan-detection logic on startup created a body for "non-body
  assets" and placed an immediate-fill sell.
- **Cause**: "non-body asset" detection counted actively-managed BTC as
  orphaned.
- **Fix**: removed auto-recovery; engine only logs untracked positions now.
- **Don't**: re-introduce automatic order placement based on
  balance-vs-state diffs. Manual review + UI button only.

### R3: Closed-trades preferred over derived realizedPnL after clear
- **Symptom**: realizedPnL fell from $2,582 to $120.37 after a rectification
  cleared `closed-trades.json` to `[]`.
- **Cause**: refresh logic had `closedCount > 0 ? closedTrades.sum : derived`.
  Once new sells got logged post-rectify, the partial closed-trades sum became
  preferred.
- **Fix**: always use the ledger-derived value; closed-trades is audit-only.
  (The file is now retired: no code reads or writes it, #2736 and #2777.)
- **Don't**: re-introduce closed-trades as the realizedPnL source.

### R4 (SUPERSEDED, history): UI per-cycle PnL sum shown as totals
- **Original symptom**: cycles 6–9 showed negative thousands after over-broad
  buy re-linking; the visible "total" diverged from FIFO.
- **Original fix**: UI Summary read `position.realizedPnL` (FIFO) directly.
- **Why superseded**: the rationale was "sells span cycles; FIFO is the only
  honest answer." The engine actually enforces atomic cycles (verified
  2026-05-14: 99.8% atomicity across all live ledgers; the cross-cycle
  cases are body merges: operator roll-up / Collapse All, dust consolidation,
  recovery auto-collapse). FIFO actively diverges from
  the cycle-pair sum because of designed holdback, so it's wrong as a
  summary.
- **Current rule**: UI summary sums per-cycle pnl. Engine summary derives
  the same way. They agree by construction.

### R5: Synthetic DCA-convert buys double-counted
- **Symptom**: ledger net +515K CRO when exchange held 38K.
- **Cause**: DCA→regime migration emitted `dca-convert-*` synthetic buy fills
  representing pre-migration position, but the actual exchange fills that
  built that position were ALSO in the ledger.
- **Fix**: rectification rebuilds ledger purely from exchange truth;
  synthetics get dropped.
- **Don't**: insert synthetic position-snapshot fills into the ledger. Use a
  separate state field if you need a starting balance.

### R6 (HISTORY, FIFO-era; the FIFO replay is deleted): inflation from uncovered sells
- **Symptom**: coinbase `realizedAssetPnL` showed 2.486 BTC; correct value
  was 2.054 BTC. Inflation of exactly 0.432 BTC.
- **Cause**: a 1 BTC manual sell on 2026-02-08 happened before bot ledger had
  1 BTC of buys. The old `computeFifoRealized()` silently added full
  proceeds without cost basis for the uncovered portion.
- **Fix (historical)**: the FIFO replay derived `remainingAssetQty` from
  `totalBuyQty − totalSellQty` and prorated each sell's `realizedPnL`
  contribution by the covered fraction. The replay has since been deleted.
- **Note**: cycle-pair derivation is immune to this bug because it relies on
  the explicit `sellOrderId` linkage, not chronological ordering.

### R7: APY math and return-decomposition errors
- **Symptom**: coinbase showed `estimatedApy: 1397%` and
  `totalLiquidValuePercent: 117%`.
- **Cause(s)**, all in `src/ledger/apy-calculator.js`:
  - Return percentages used `initialCapital` (= `config.maxUsdcDeployed`,
    the budget cap) as denominator instead of `depositedCapital` (actual
    user deposit).
  - `totalLiquidValue = realizedPnL + reserves_value_at_current_price`
    double-counted: it treated the full market value of held BTC as
    "return" instead of subtracting cost.
  - APY math compounded a linearly-extrapolated daily rate:
    `(1 + dailyPct)^365`. Right formula for "return r over y years" is
    `(1 + r)^(1/y) − 1`.
- **Fix**: switch denominator to `depositedCapital`. Decompose (now the pure
  `decomposeReturns` in `src/ledger/apy-calculator.js`; the status payload no longer
  carries these return keys) into
  `realizedReturn` (USD profit), `unrealizedReturn`
  (`position.unrealizedPnL + reserves × current_price`), and
  `totalReturn = realized + unrealized`. Use time-weighted APY formula.
- **Don't**: re-introduce
  `totalLiquidValue = realizedPnL + assetValueUsd` as a return metric.

## Recovery playbook

Run diagnostics from the repository root. Select the configured exchange, pair,
and base asset explicitly; the example below is for Coinbase BTC-USDC. Set
`OPERATOR_PASSWORD` in your local shell to the gateway operator password, and
use your configured gateway URL if it differs. Do not put the password in a URL
or commit it to a script.

```bash
export EXCHANGE=coinbase PAIR=BTC-USDC ASSET=BTC
export GATEWAY_URL=http://localhost:5570
```

### Step 1: Compare authoritative numbers
```bash
# What the gateway reports for this fund (requires operator authentication)
curl --fail-with-body --silent --show-error --get \
  "$GATEWAY_URL/api/$EXCHANGE/regime/status" \
  --data-urlencode "pair=$PAIR" \
  -H "Authorization: Bearer $OPERATOR_PASSWORD" \
  | jq -e '.status.position | select(type == "object") | {realizedPnL, realizedAssetPnL, totalAsset}'

# What cycle-pair derivation says for the same fund on disk
node -e '
const { EXCHANGE, PAIR } = process.env;
const fl = require("./src/ledger/fill-ledger").createFillLedger(EXCHANGE, PAIR, PAIR);
console.log(fl.computeRealizedFromCyclePairs());'
```
The gateway can serve persisted status when engine IPC is disconnected; check
`engineDown` and `status.health.mode` in the full response before treating it as
live evidence. Compare during a quiet interval: new fills can change the ledger
between these reads. A persistent disagreement needs investigation of
`refreshRealizedFromCyclePairs` or stale state, not an automatic ledger rebuild.

### Step 2: Check exchange truth
```bash
NODE_OPTIONS="--dns-result-order=ipv4first" node -e '
const a = require("./src/adapters").createAdapter(process.env.EXCHANGE);
a.getAccountBalance(process.env.ASSET)
  .then(b => console.log(b))
  .catch(error => { console.error(error.message); process.exitCode = 1; });'
```
The adapter uses this install's exchange keys and returns the **account-wide**
asset balance. Compare it with all live funds sharing that asset and account,
including reserves and any holdings outside the bot. One fund's bodies plus
reserves need not equal the entire account balance. A difference alone does not
establish missing fills or justify rewriting state.

### Step 3: Establish the missing or misattributed fills

Export the affected product's trade history from the exchange and compare trade
IDs, order IDs, quantities, fees and buy-to-sell consumption records with
`data/<exchange>/<pair>/fill-ledger.json`. Confirm the export covers the required
dates and includes every page and partial fill before using it as repair input.

### Step 4: Prepare a targeted repair

There is no general-purpose rectification command in this playbook.

For a new repair:

1. Identify the exact affected fund, exchange fills and annotations to change.
   Preserve cycle ownership, consumption records and intentional holdback.
2. Drain the gateway, then stop the associated exchange engine and any manual
   writers before editing files. Follow the ordered shutdown in
   [UPGRADE.md](../UPGRADE.md#routine-upgrade); stopping just the gateway leaves engines
   writing, and each engine owns every fund on its exchange.
3. Preserve copies of the affected fund files and export. Validate a targeted
   repair on disposable copies first, reviewing the diff and cycle-pair totals.
4. Apply only that validated repair while writers remain stopped. Restart the
   engine before the gateway, then repeat the diagnostics and verify open orders
   against the exchange. For a Gemini key with **Requires Heartbeat** enabled,
   open orders can auto-cancel ~5 minutes after the last heartbeat.

## Invariants — code review checklist

When reviewing changes that touch P&L code, verify:

1. **`position.realizedPnL` is set only from `computeRealizedFromCyclePairs`**.
   No other source. No `closedCount > 0` branching back to it.
2. **`position.realizedAssetPnL` has no `+=` mutations.** It's a derived
   value, reset every refresh.
3. **bodyPnl/bodyHoldbackAsset/bodyReservesSoldAsset are read ONCE per orderId**, not summed across
   partial-fill rows of the same order. Summing multiplies the value by N.
   The accumulation for a SECOND booking of the same sell order (a partial
   then its remainder, a cancel-race execution beyond an in-flight fill)
   happens at annotation-write time instead — `fillLedger.commitSellBooking`
   adds it onto the order's committed values and advances the per-order
   `bodyBookedSize` commit marker; `consumedBy[sell]` and the capital credit
   (`claimCapitalCredit(orderId, bookedSize)`) add the same way (issue #777).
   Rows a booking covered are stamped `bodyBooked` (row-level), so a row that
   reached the ledger another way (startup recovery) is booked as new
   execution; a pass with no unbooked rows (a crash replay) still replaces.
4. **Exchange balance is never used to compute bot metrics.** Only for
   reality-check logging or by rectification scripts.
5. **`closed-trades.json` is retired** (issues #2736, #2777). No code reads or
   writes it, and new backups leave it out; a leftover copy stays on disk
   untouched. Entry-tranche recovery no longer takes a closed-trade record as
   proof: an entry order it cannot prove from the ledger and live bodies is
   reported for manual review and left unbooked.
6. **UI summary totals are summed from per-cycle pnl**, not sourced
   independently. Cycle rows and grand total agree by construction.
7. **No synthetic fills in the ledger** (DCA-convert, consolidated, dry-run-buy
   were all sources of bugs). Use a separate state field for baselines.
8. **Return percentages use `depositedCapital` as denominator**, not
   `initialCapital`/`maxUsdcDeployed`/`currentCapital`.
9. **`totalReturn = realizedReturn + unrealizedReturn`**, where
   `unrealizedReturn = position.unrealizedPnL + reserves × current_price`
   and `position.unrealizedPnL` comes from `valueHeldPosition`.
   Never `realizedReturn + asset_market_value`.
10. **APY uses time-weighted compounding**: `(1 + totalReturn)^(1/years) − 1`,
    not `(1 + daily_rate)^365`.
11. **Don't conflate `body.assetQty` with the planned TP size.** The TP is
    placed for `body.assetOnOrder = body.assetQty − planned_holdback`. A
    healthy 100% fill has `summary.totalSize === body.assetOnOrder`, never
    equal to `body.assetQty`.
12. **A fee charged in the base asset is never quote dollars.** `isBaseAssetFee` / `quoteFeeOf` in `shared/cycle-pairing.mjs` is the one rule (the same one `baseFeeCashflow` uses, so it needs the fund's `baseCurrency`): such a row contributes its fee to reserves only. Cycle pairing (buy cost, sell proceeds), fee totals, position rebuild and `getBuyOrderConsumption` read it. Not yet converted: the synthetic-coverage buy correction (`buy-fill-correction.js`), manual-trade import cost sums and entry-tranche recovery, which still add `netFee` as dollars and only matter for a legacy base-fee row that is corrected or imported. Stored `bodyPnl` annotations written before this rule are frozen history and are not rewritten; only the unannotated pairing path and displays change.
