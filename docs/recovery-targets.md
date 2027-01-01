# Recovery Targets and Auto-collapse

Engineering reference for the per-fund Recovery Targets feature. When the price
falls well below a regime body's cost, the engine moves that body's take-profit
(TP) sell to the 200-hour, 20-day or 50-day EMA, never below a profit. It lets
the target follow the average down in steps and merges stranded bodies that aim
at the same average. Off by default; requires Macro Regime. Sources: `src/regime/recovery-targets.js`
(pure planner), `src/regime/regime-tp-placement.js` (pricing), `src/regime/regime-recovery-pass.js` (the pass).

## Terms and the floor

- **Auto body**: a body without `manualTpPct`. Only auto bodies are ever stranded, re-targeted or auto-merged.
- **Floor** (minimum profitable price): `planBodyTp(body, { overrideTpPct: 0, mayCross: true }).tpPrice`. It is always computed with
  that call, never with a second formula. It includes the fee floor
  `(buyFeeGap + f + $0.01/notional)/((1 − f)(1 − holdbackRatio))`, where `f` is `feeRate`, else the account's maker fee rate
  read from the exchange (`src/regime/account-fee-rate.js`), else 10 bps, or the body's observed buy fee rate when higher (#2915), the 1-satoshi holdback floor, price rounding and the
  P&L bump loop (estimated USD P&L at least $0.01, holdback at least 1 sat). The floor inherits whatever
  `planBodyTp` computes, so a change to those inputs (such as the #2780 holdback-floor fix) moves it with no
  recovery-side change. No sell is ever placed below the floor.
- **Levels**: `ema200h`, `ema20d`, `ema50d`. A level is available when it is a finite number above 0.
- **Stranded body**: an auto body carrying `body.recovery`.

## Stranding rule and stickiness

An auto body becomes stranded when `lastPrice <= avgPrice × (1 − recoveryStrandedPct/100)` and every expected
level is available (see below). Price source is `marketState.lastPrice`. Stranding is sticky: it ends only when
the body sells out or gets a manual target (which clears `recovery`). A TP partial fill keeps the state.

### Reshapes

A reshape changes a body's shape: operator merges (roll-up, Collapse All, dust consolidation, auto-collapse),
a buy folded into a body, `extendBody`, orphan-buy merges and `extendPersistedBody`. If any body involved was
stranded, the result stays stranded and skips the percentage test:

- merges use `reshapeRecovery([source.recovery, target.recovery], now)`: the highest target of the stranded inputs becomes a cap;
- fold-ins and extends use `markReshaped(body, now)` on the body's own state;
- both set `reshapePending: true`. While it is set, `recovery.targetPrice` IS the cap. The target is recomputed from scratch
  when every expected level is available, capped at that value, and the flag clears. A merge result with a manual target drops `recovery`.

Reshapes with no stranded body involved test the stranding rule fresh.

## Levels and expected levels

`getRecoveryLevels()` on the macro regime returns `{ ema200h, ema20d, ema50d, asOf }`, `null` for an unavailable level.

- `ema200h`: the hourly 200 EMA (`emas.h200`); available when macro is enabled, not stale and above 0.
- `ema20d` / `ema50d`: EMAs over the long-term daily candle store (including today's forming candle), available when
  the store is fresh (newest candle at most 3 days old) and holds at least 20 / 50 candles. Cached by candle-array reference.
- **Expected levels** (`expectedRecoveryLevels`): all three, or only `ema200h` when `longTermBiasEnabled === false`.

A from-scratch decision (new stranding, reshape recompute) needs every expected level, because a target picked
from a partial set is permanent (targets never rise). Tracking may use whatever is available. With no level
available at all, the pass does nothing.

## From-scratch, adopt and tracking rules

- **From scratch** (`pickFromScratch`): the lowest available level at or above the floor, labelled by name; if none, the floor (`source: 'floor'`).
- **Planner entry points**:
  - `planRecoveryTp({ recovery, avgPrice, lastPrice, levels, expected, floor, strandedPct, now })` returns `{ targetPrice, recovery } | null`
    for `planBodyTp`. It has no tracking step: with `recovery` set it never raises a target (a floor above the target lifts it to the floor).
  - `decideRecoveryAction(...)` returns `none`, `adopt` or `replace` for the pass.
- **Newly stranded body with a resting TP**: if its from-scratch target is within `recoveryRetargetPct` of the resting price, `adopt` records
  `recovery` at the resting price and leaves the order. Otherwise `replace` with `recovery: null`, so the cancel and re-place strands the body in `planBodyTp`.
- **Pending reshape**: same adopt/replace choice using the capped recompute; no action while an expected level is missing.
- **Tracking** (`trackTarget`): candidates are the current target, the body's own source level (clamped to the floor) and every available level at or above the floor.
  The lowest wins, clamped to the floor. The target never rises. `replace` happens only when `next <= restingTpPrice × (1 − recoveryRetargetPct/100)`.
  When the body's own EMA falls below the floor while the floor stays within `recoveryRetargetPct` of `restingTpPrice` (so no re-place occurs), `decideRecoveryAction` returns `adopt` with `source: 'floor'` at the resting price so the body does not keep a stale EMA source and cannot auto-collapse with active EMA-targeted bodies.
- A re-placed sell is post-only. It never crosses the book, so a target below the best ask is lifted to the ask (`restingSellFloor`).

## Auto-collapse

Each pass, after re-places, `pickCollapseGroup` takes eligible bodies with a resting TP, no manual target, no pending reshape and `source` not `'floor'`,
groups them by source, and picks one group of at least two (lowest current target first). The member with the largest `costBasis` (ties: lower id) is the
merge target; the others merge into it, smallest cost first. Different floors are different targets, so floor bodies never merge.

The collapse runs under one `withMergeLock` hold. Inside the hold each member's TP is looked up with `getOrder`; unknown or partially filled members are
dropped and the group is re-picked. The group is then merged by one `batchRollupBodies` call, the merge every roll-up uses. It re-checks the target and each
member before it cancels their TPs: eligible (as above) with a settled target (no pending reshape) on the group's source. A member that no longer qualifies
(for example, the operator just set its target by hand) is left out; a target that no longer qualifies stops the group. A refused merge or a sell that could
not be placed sets a 5-minute backoff. A busy lock (or `isMutatingPosition()`), a target that no longer qualifies before the cancels, or a pass that is no
longer active (see Pass wiring) before the cancels skips the collapse with no backoff.
`body_auto_collapse` reports only the bodies actually merged. The merged body's TP is re-placed by the merge with the capped recompute. P&L is untouched: merges go only through `batchRollupBodies`.

## `planBodyTp` precedence

1. One-shot override (`overrideTpPct`).
2. Manual target (`manualTpPct`).
3. Recovery: `config.recoveryTargetsEnabled === true` and not dry-run, via `planRecoveryTp`. Ignores the tier `effectiveMax`, keeps the fee/holdback floors and the P&L bump loop.
4. Merge cap (`_maxTpPct`), only when there is no recovery target.
5. Dynamic tier markup.
6. Resting floor: unless `mayCross` or a sell-now edit is set, a price below the best ask is lifted to it (`restingSellFloor`).

The recovery plan carries `recovery`. `placeBodyTp` saves it in `adoptTpOrder`, only on an order the exchange accepted and only when the body has no `manualTpPct` at that moment.
If the setting was turned off while that order was in flight, `adoptTpOrder` hands the body back instead (see below): a manual target at the price just placed.
With the setting off, plans are byte-identical to before. `repriceStartupBodyTakeProfits` exempts bodies with `recovery` from the overpriced test.

## Manual targets, back-to-auto and turn-off hand-back

- `setBodyTpPercent` / `setBodyTpPrice` clear `body.recovery` (restored if the placement fails).
- `clearBodyManualTp(bodyId)` ("Use automatic target"): needs a running engine, an existing, ungated body with a manual target. It cancels the TP ('Back to auto'),
  deletes `manualTpPct` and calls `placeBodyTp`, which applies the stranding rule. On failure the manual target is restored. Wired as route
  `POST /api/:exchange/regime/clear-body-tp`, IPC `REGIME_CLEAR_BODY_TP`, an `onRunningEngine` handler and the engine method.
- **Turn-off hand-back** (`handBackRecoveryBodies`): every body with `recovery` gets `manualTpPct = (price/avgPrice − 1) × 100`, where `price` is the resting TP price, or `recovery.targetPrice` when no TP is resting, and loses `recovery`, so the order stays put.
  It runs in `updateConfig` whenever the setting is not true after the update, at startup (when saved state exists) before the startup TP reprice, and in
  `adoptTpOrder` for a recovery-priced sell that was in flight when the setting turned off.
  Turning the setting back on leaves those bodies manual until the operator hands them back.

## Persistence

`body.recovery` is optional and saved with the body in regime state, no migration:
`{ source: 'ema200h'|'ema20d'|'ema50d'|'floor', targetPrice, strandedAt, updatedAt, reshapePending?: true }`.

## Settings

On the `takeProfit` card (`shared/regime-fields.mjs`), hot-reloadable. Config validation rejects `recoveryTargetsEnabled: true` with `macroEnabled: false`,
whichever side the save changes, with "Recovery Targets needs Macro Regime: turn on Macro Regime, or turn off Recovery Targets first."

| key | default | bounds |
|---|---|---|
| `recoveryTargetsEnabled` | `false` | boolean |
| `recoveryStrandedPct` | `10` | 0–99.9 |
| `recoveryRetargetPct` | `1.5` | 0.25–10 |

## Pass wiring

`createRecoveryPass` returns `runRecoveryPass`, called in `reconcileThenEnsureTp` right after the post-reconcile `ensureTakeProfitPlaced` (live only; not at the end of
`updateMetrics`, whose timer is phase-locked with reconcile, see #2486). Skip reasons: `disabled`, `dry-run`, `not-running`, `in-flight`, `busy` (position mutating or reconcile lock busy),
`safe-mode`, `metrics-fetch-failed`, `no-levels`, `no-price`.

- **Re-place phase**, under the reconcile lock (blocks merges, lets fills proceed): per eligible body (no manual target, resting TP, not orphan-gated, no placement in flight,
  no pending TP cancel execution), compute the floor and `decideRecoveryAction`; `adopt` writes the state, `replace` sets `recovery` first, then `cancelBodyTpForReplace(body, 'Recovery retarget')`
  and `placeBodyTp` only if the cancel returned `cancelled`. State is saved if anything changed.
- **Collapse phase**: one group per pass under the merge lock, as above.
- **Mid-pass re-checks**: every exchange call awaits, so the pass re-checks that it is still active (`recoveryTargetsEnabled === true` and the engine running)
  before each body and before the collapse, and the merge re-checks it around its exchange calls. Once inactive before the cancels it stops quietly: no
  backoff, no warning. Inactive during the cancels, the merge is refused and sets the backoff. A sell the pass already cancelled is still re-placed, so no
  body is left without a TP.

## Dry-run inertness

The pass skips in dry-run and the `planBodyTp` recovery branch requires `!isDryRun`, so dry-run funds never strand, re-target or merge.

## Events and payload

- `body_recovery_target` (default off): adopt or re-target; payload `pair, bodyId, tier, source, fromPrice, toPrice, kind`.
- `body_auto_collapse` (default on): `pair, count, source, targetBodyId, tpPrice`.
- `buildCelestialPayload` adds per body `targetMode` (`'manual' | 'recovery' | 'markup'`) and `recovery`.
- `status.macro.recoveryLevels` carries the three levels; it is absent on the stopped-fund status.
