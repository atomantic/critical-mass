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
- The sale pays back the body's WHOLE cost:
  `bodyPnl = proceeds − body.costBasis`. `bodyPnl` is therefore the quote
  currency actually gained, and the held-back quantity moves to reserves at
  zero cost. The cost charged and the partial-vs-holdback classification below
  live in `classifyTpFill` (`src/regime/regime-sell-booking.js`), shared by the
  live body path and the merge-snapshot path.

This is the design: the bot takes profit in BOTH dollars and asset. The dollar
part is cash gained. The asset part is a quantity with no cost, valued at the
current price wherever it is shown, so Total P&L moves with the market. No
dollar value is recorded for holdback at sell time.

Example: buy 1 at $100, TP sells 0.99 at $102. `bodyPnl` is
`100.98 − 100 = $0.98` and reserves gain 0.01. At $102 the total is
`0.98 + 0.01 × 102 = $2.00`, the whole gain of the trade, counted once.

A true partial fill is the one case that prorates: it is charged
`body.costBasis × (summary.totalSize / body.assetQty)`, books no holdback, and
leaves the rest of the cost in the still-open body.

#### Sales booked before issue #3052

Until #3052 a closing sale was charged only the sold share of the body cost.
The holdback's purchase cost was then charged nowhere, while the holdback
itself was valued in full as reserves, so that part of the profit counted
twice. In the example above the old booking was `100.98 − 99 = $1.98`, and the
total read $3.00.

New sell rows carry `holdbackCostCharged: true`. Rows without it are corrected
when read, never rewritten: when the sale's linked buy quantity equals sold +
holdback − reserves sold, `priceSells` in `shared/cycle-pairing.mjs` prices it
as net proceeds − the linked buys' cost. A sale drawn wholly from reserves (no
links, reserves sold = sold + holdback) is clean too: its cost is zero, so it
prices at its proceeds. A sale whose links do not add up (its buys were later
re-linked to another sale of the same body, or it has no links and only part
of it came from reserves, like some merge-snapshot sales) keeps its booked P&L,
because its true cost cannot be read back from the ledger.

#### The fund total is cash-basis

Per-sale figures are only as good as the buy links. The fund's realized total
does not use them. `cashRealizedPnL` in `src/ledger/fill-ledger-realized.js`
computes

```
realized = Σ net proceeds of priced sales − Σ cost of booked buys + Σ open body cost
```

and `decomposeReturns` reports it as `apy.realizedReturn`, so Total P&L is
exactly sales − buys + everything held at the current price. The per-sale sum
stays in `position.realizedPnL` (the engine's capital and drawdown figures keep
using it), and the difference is `apy.unattributedReturn`, which Filled Orders
shows as one line under the fund total. It is zero when every sale's links add
up.

The cash figure needs a ledger that holds every buy. It is used only when the
ledger's asset (booked buys − tracked sales) equals the open bodies plus
reserves to within 0.1% of everything bought. Otherwise, as on a fund whose
asset arrived without buy rows, the total falls back to the per-sale sum.
Untracked sales and sales with no price stay out of both the cash and the asset.

A manual trade no body owns counts only for its matched quantity (#3171),
because nothing else in the position accounts for the rest:

- A pair whose buy was larger than its sale: the unsold share of the buy stays
  out of the cost and the bought asset. No body holds it, so its cost would
  never be added back. A remainder the operator booked as reserves is not
  affected: that sale pays back the whole buy.
- A sell-first trade whose recovery bought back only part: only the covered
  share of the sale's size and proceeds counts, as in its per-sale P&L.

So such a trade moves the fund total by its own per-sale P&L. A body-owned or
engine-booked sale always counts in full, even when it lost some of its links.

#### Rebuilding lost links

`scripts/relink-fills.js` (planner: `src/ledger/fill-relink.js`) rebuilds a
fund's buy-to-sell links so every bought unit is consumed by exactly one sale
or stays in the open position. It rewrites `consumedBy` (and the
`sellOrderId` stamp of fully closed buys) on buy rows only; sell rows and the
open position's buys are untouched. After it, every sale's links add up, so the
per-sale sum equals the cash-basis total and `apy.unattributedReturn` is zero.

A broken sale keeps its surviving links, then takes the latest earlier buys
that nothing else claims, same body first. That choice is a rule, not a fact:
the fund total does not depend on it, but individual sales' P&L does.

```bash
node scripts/relink-fills.js <exchange> <pair> <baseAsset>           # preview
node scripts/relink-fills.js <exchange> <pair> <baseAsset> --apply   # engine stopped
node scripts/relink-fills.js <exchange> <pair> <baseAsset> --collapse [--apply]
```

`--apply` refuses (exit 1) while the exchange engine accepts connections on
its IPC port (its env `*_IPC_PORT` or the registered default). It holds that
port until the write finishes, so an engine started during the write cannot
bind it, and the plan is built from the ledger it replaces. Preview never
checks or holds the port, so it works with engines live.

Two cases go beyond that rule. Where the ledger holds more quantity open
than the bodies do (a sale reduced its body but recorded no consumption), a
short sale takes that excess, so the ledger's open quantity comes back to the
bodies'. Where a sale took more than the ledger shows bought by then, it takes
the earliest later buys and the preview reports the quantity.

`--collapse` also folds the whole history into one closed cycle, for a fund
whose per-cycle history is not worth keeping (manual recovery trades, early
booking errors). Every sell and every fully consumed buy moves to the oldest
cycle id. The active cycle keeps its own open buys, so the engine's per-cycle
buy count is not inflated; older open buys move to the cycle id just before
it. A sale with no buys left draws the remainder from reserves, which is the
only change made to sell rows.

The preview prints the per-sale realized figure before and after and the
sales that move most. `--apply` refuses a plan that does not close (a sale
with no earlier buy left to take) and copies the ledger beside itself first.
Stop the gateway and then the fund's engine before applying.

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
                              (same sells) + base-asset fee cashflow (negative when
                              the exchange took a fee in the base asset)
position.unrealizedPnL     ← held_qty × price − held_cost, where the held
                              position is Σ body.assetQty and Σ body.costBasis
                              (totalAsset/totalCostBasis with no bodies);
                              computed once, on the server, by
                              valueHeldPosition (src/ledger/apy-calculator.js)
```

The held position is valued from its bodies, not from the ledger's open buys
(AGENTS.md, P&L Model): an open buy no body owns is not charged against it and
stays visible as `positionCoverage.ledger.untrackedOpen`. The engine tick, the
running engine's status snapshot, the stopped-fund status and APY all call
`valueHeldPosition` at the payload's price.

The two realized fields are derived by the pure `computeRealizedFromCyclePairs(fills)` in
`src/ledger/fill-ledger-realized.js`, exposed (memoized on the ledger version) as the
fill ledger's `computeRealizedFromCyclePairs()` method and invoked by
`src/regime/regime-state-persistence.js:refreshRealizedFromCyclePairs()` on every
state save and status emit. It also derives `heldOpenAssetQty` (the open base
quantity per the consumption records), which only position coverage reads; no
open-buy cost is derived, since the held position is valued from the bodies. `closed-trades.json` is a retired audit log: no code reads or writes it, and backups leave it out (issues #2736, #2777).

### Why per-sell annotations

`bodyPnl` and `bodyHoldbackAsset` are written by the engine when a TP fills,
from the body's cost basis at sell time. They reflect the engine's
own ledger of "what this cycle netted." Reading them back is a true cycle-pair
derivation.

**Crucial detail:** `commitSellBooking` (and `annotateFillsByOrderId` in the
startup annotation repair) writes the same order-level values to
**every partial-fill row** of the same `orderId`. The cycle-pair derivation
takes ONE bodyPnl value per orderId — summing across partials would multiply
the pnl by N. See the dedup logic in `computeRealizedFromCyclePairs`.

For a sell without a P&L annotation, pairing charges the whole cost of its
linked buys; any linked quantity beyond the sold size is its zero-cost
holdback. If a sell exceeds its positive linked buy quantity by more
than the one-satoshi recovery tolerance, only the covered share of net proceeds
is realized: `net proceeds × linked size / sold size − linked cost`. The
uncovered quantity counts toward `unpairedSellQty` and the sale books no
holdback. Each additional recovery buy stamped with the same sell order covers
more of the original sale.

### Total P&L display

`total = realizedPnL + (realizedAssetPnL × current_price)`. The formula and the
zero-cost reserve rule are stated in AGENTS.md (P&L Model); per-cycle rows and
the grand total come from the same pairing (Invariant 6 below).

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
| WS drops fills | ❌ until ingested | Underlying data integrity problem; the drift sweep reports them and Manual Trades import ingests them |

## Regression catalog

These all happened in production. Each entry keeps the rule that holds today and
its **Don't** line; the symptom and cause narrative is cut. Review the relevant
entry before changing P&L logic.

### R1: `realizedAssetPnL` cumulative inflation
- **Rule**: derive `realizedAssetPnL` from per-sell `bodyHoldbackAsset`
  annotations summed across the ledger. Never from running totals.
- **Don't**: re-introduce any `position.realizedAssetPnL +=` pattern.

### R2: Auto-orphan startup recovery sold $242K of BTC
- **Rule**: no automatic recovery. Startup only logs untracked positions.
- **Don't**: re-introduce automatic order placement based on
  balance-vs-state diffs. Manual review + UI button only.

### R3: Closed-trades preferred over derived realizedPnL after clear
- **Rule**: always use the ledger-derived value; closed-trades is audit-only.
  The file is retired: no code reads or writes it (#2736 and #2777).
- **Don't**: re-introduce closed-trades as the realizedPnL source.

### R4 (SUPERSEDED, history): UI per-cycle PnL sum vs FIFO
Superseded: atomic cycle pairing is the single source of truth for both the engine summary and UI totals (see "What is NOT a source of truth").

### R5: Synthetic DCA-convert buys double-counted
- **Rule**: the ledger holds only the two synthetic kinds listed in Invariant 7.
  Rebuilds from exchange truth drop any other synthetic fills.
- **Don't**: insert synthetic position-snapshot fills into the ledger. Use a
  separate state field if you need a starting balance.

### R6 (HISTORY, FIFO-era; deleted): inflation from uncovered sells
Superseded: FIFO replay was deleted, and cycle-pair derivation uses explicit `sellOrderId` linkage rather than chronological ordering.

### R7: APY math and return-decomposition errors
- **Rule**: return percentages divide by the time-weighted `averageCapital`
  (from `positionState.capitalHistory` via `averageDepositedCapital` when valid
  and matching the current principal), falling back to `depositedCapital` /
  `initialCapital`. The pure `decomposeReturns` in `src/ledger/apy-calculator.js`
  yields `realizedReturn` (USD profit), `unrealizedReturn`
  (`position.unrealizedPnL + reserves × current_price`) and
  `totalReturn = realized + unrealized`; `status.apy` carries these, and the
  percentage keys stay inside `decomposeReturns`. APY is time-weighted,
  `(1 + r)^(1/y) − 1` for a return `r` over `y` years, not a linearly extrapolated
  daily rate compounded over 365 days.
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
2. Stop the associated exchange engine and any manual writers before editing
   files, in the ordered shutdown of [UPGRADE.md](../UPGRADE.md#routine-upgrade)
   (AGENTS.md, Runtime State). Stopping just the gateway leaves engines writing,
   and each engine owns every fund on its exchange.
3. Preserve copies of the affected fund files and export. Validate a targeted
   repair on disposable copies first, reviewing the diff and cycle-pair totals.
4. Apply only that validated repair while writers remain stopped. Restart the
   engine before the gateway, then repeat the diagnostics and verify open orders
   against the exchange (heartbeat window: AGENTS.md, Runtime State).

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
   reality-check logging (position coverage) and quote-balance checks before
   placing orders.
5. **`closed-trades.json` is retired** (issues #2736, #2777). No code reads or
   writes it, and new backups leave it out; a leftover copy stays on disk
   untouched. Entry-tranche recovery no longer takes a closed-trade record as
   proof: an entry order it cannot prove from the ledger and live bodies is
   reported for manual review and left unbooked.
6. **UI summary totals and per-cycle rows are both sums of the one pairing's
   per-sell pnl.** Cycle rows and grand total agree by construction.
7. **The ledger holds two kinds of synthetic rows**: Convert DCA's
   `dca-convert-*` fills and terminal-order synthetic coverage rows. Do not add
   any other synthetic or position-snapshot fills (consolidated and dry-run-buy
   rows were sources of bugs). Use a separate state field for baselines.
8. **Return percentages use time-weighted `averageCapital` (falling back to `depositedCapital`) as denominator**,
   not `initialCapital`/`maxUsdcDeployed`/`currentCapital`.
9. **`totalReturn = realizedReturn + unrealizedReturn`**, where
   `unrealizedReturn = position.unrealizedPnL + reserves × current_price`
   and `position.unrealizedPnL` comes from `valueHeldPosition`.
   Never `realizedReturn + asset_market_value`.
10. **APY uses time-weighted compounding**: `(1 + totalReturn)^(1/years) − 1`,
    not `(1 + daily_rate)^365`. Below 30 days it is simple annualisation
    (`totalReturn × 365 / days`, `apyBasis: 'simple'`). A closed fund's window
    ends at `lifecycleChangedAt`.
11. **Don't conflate `body.assetQty` with the planned TP size.** The TP is
    placed for `body.assetOnOrder = body.assetQty − planned_holdback`. A
    healthy 100% fill has `summary.totalSize === body.assetOnOrder`, never
    equal to `body.assetQty`.
12. **A fee charged in the base asset is never quote dollars.** `isBaseAssetFee` / `quoteFeeOf` in `shared/cycle-pairing.mjs` is the one rule (the same one `baseFeeCashflow` uses, so it needs the fund's `baseCurrency`): such a row contributes its fee to reserves only. Cycle pairing (buy cost, sell proceeds), fee totals, position rebuild, `getBuyOrderConsumption`, buy-side synthetic-coverage correction (`src/ledger/buy-fill-correction.js`), manual-trade import (`src/ledger/manual-trade-import.js`), and entry-tranche recovery (`src/regime/regime-entry-tranche-recovery.js`) all read it. Stored `bodyPnl` annotations written before this rule are frozen history and are not rewritten; only the unannotated pairing path and displays change.
13. **A manual pair never turns a size mismatch into reserves by default.** `importPair` in `src/ledger/manual-trade-import.js` links the buy to the sell and, when the two sizes differ, records `consumedBy: { [sellOrderId]: min(buy, sell) }` on the buy. A buy larger than its sell keeps the unsold remainder in `heldOpenAssetQty` instead of booking it as zero-cost holdback. Only the operator's explicit `remainderAsReserves` choice keeps the plain link and the reserves outcome; the sale then pays back the buy's whole cost, so its P&L is the cash difference and the remainder is zero-cost reserves. A settled sell-first recovery buy larger than the quantity left to recover records `consumedBy` for that quantity only, and the excess stays held open. The Manual Trades P&L column reads the same per-sell pairing figure as Filled Orders (`getSellRealizedPnL`).
