# Recovery targets and auto-collapse for stranded bodies — design

Date: 2026-12-04 · Status: awaiting operator approval · Branch: `feat/recovery-targets`

## 1. Intent

When BTC falls hard, the regime engine is left holding a stack of bodies whose
take-profit (TP) sells sit far above the market. The operator currently cleans
this up by hand, several times a week. They roll up the stranded bodies that
sit close together, then pin each merged body's sell to a level the market is
likely to revisit. This feature makes the engine do that on its own, using fixed
rules with no human or LLM in the loop. Two hard rules apply: **every exit is
profitable**, and **targets the operator sets by hand are left alone**.

### Evidence: the operator's targets sit on moving averages

| When (UTC) | Price | Body (avg cost) | Operator target | Matching EMA |
|---|---|---|---|---|
| Nov 29 00:58 | $59.2K | mwz3c86r ($59.85K) | $63,900 | 20-day $63.7K |
| Dec 1 23:16 | $59.7K | mx5hozz1 ($60.18K) | $63,900 | 20-day $63.1K (engine logged $63.3K) |
| Dec 5 02:12 | $44.5K | planet mx8fz8rf ($51.41K) | $57,000 | 200-hour ~$56.5K |
| Dec 5 03:09 | $43.8K | black hole mudlr8rs ($64.58K) | $66,000 | 50-day $66.4K |

The rule in §5.4 picks each of these EMAs (for Nov 29, provided the 200-hour EMA
that night sat below that body's minimum price; it is not in the logs). The
operator has said the targets need not be optimal, only roughly where they want
them.

The fills confirm the 0.10%/side fee the engine already assumes (`config.feeRate`
unset, so `DEFAULT_FEE_RATE_PER_SIDE`), so the existing profit floor is an
accurate floor.

## 2. Goals, non-goals, anti-goals

**Goals**
- Detect bodies the market has left behind ("stranded").
- Give each stranded body a *recovery target* from the 200-hour, 20-day or
  50-day EMA, never below its minimum profitable price.
- Let those targets follow the averages down, re-placing the sell order in steps.
- Merge stranded bodies that are aiming at the same average (auto-collapse).
- Per-fund opt-in, visible in the dashboard, with a one-click way to hand a
  manually-targeted body back to the engine.

**Non-goals**
- "Rescue" merges that blend a deep bag with a cheaper body to pull its exit
  down. The operator chose same-target merges only.
- Changing the markup TP logic for working bodies near the market.
- Raising a target after it is set (only a merge or a folded-in buy recalculates).
- New market-data feeds, an LLM/agent step, or a backtesting tool.
- UpDown, Arbitrage or Sentinel; P&L accounting changes.

**Anti-goals (failure even if it "works")**
- Any sell placed below the body's minimum profitable price.
- Touching a body whose target the operator set by hand.
- Order churn: re-placing on noise, or merge attempts that fail and retry every tick.
- Acting on stale or missing averages.
- Any behavior change on a fund with the setting off.

## 3. Constraints

- Single-operator local system; keep it simple (CLAUDE.md). No new processes.
- Live engines run from the main checkout; development happens in this worktree.
  The operator deploys and restarts engines themselves (drain per UPGRADE.md).
- P&L model is untouched: merges go through the existing merge primitive, and
  realized P&L still comes only from cycle-pair annotations. Holdback stays the
  design: the TP is sized by the position sizer at whatever price is chosen.
- Every TP price already flows through `planBodyTp` (`src/regime-tp-placement.js`):
  placement, merge re-place, buy fold-in, reconcile, startup recovery. The
  recovery rule must live there so every path agrees.
- Body TPs are not post-only (`src/order-executor.js`), so a sell placed at or
  below the market executes immediately at the best bid, which is at least the target.
- New `src/` files start with `// @ts-check`; typecheck must stay at zero.
- Each PR adds one changelog fragment (`.changelogs/next-recovery-targets.md`).

## 4. Approaches considered

1. **Recovery pass inside each fund's engine** (chosen). Runs right after the
   reconcile pass's TP safety net (§5.10). It reuses the merge primitive and
   `cancelBodyTpForReplace` + `placeBodyTp`, with their locks, partial-fill aborts
   and orphan gate, and reads averages the macro-regime module already fetches.
2. *Gateway-side job calling the operator endpoints.* Rejected: it duplicates the
   safety checks across the IPC boundary and races the engine's own fills.
3. *Target logic only inside TP placement, with no merge pass.* Rejected: it covers
   re-pricing, but stranded bodies never collapse.

Decisions the operator made in conversation:
- Targets **follow** the averages down, re-placed in steps of about 1.5%. "Set once" was rejected.
- "Always sell at a profit" is the only hard restriction. Lower exits are acceptable.
- Merge **only bodies aiming at the same average**. Rescue merges were rejected.
- Targets set by hand win until handed back.
- Working bodies near the price keep today's markup. Stranded bodies get the lowest
  of the 200-hour, 20-day and 50-day EMA that still sells at a profit.

## 5. Design

### 5.1 Terms

- **Auto body**: a body without `manualTpPct`. Only auto bodies are ever stranded,
  re-targeted or auto-merged.
- **Minimum profitable price** ("floor"): the lowest TP price `planBodyTp` would
  place for the body. That is the existing fee floor
  `(2·feeRate + $0.01/costBasis)/(1 − holdbackRatio)` and the 1-sat holdback floor,
  rounded to the price increment, then bumped until estimated USD P&L ≥ $0.01 and
  holdback ≥ 1 sat. Compute it with the same code, for example
  `planBodyTp(body, { overrideTpPct: 0 })`, never with a second formula. It is
  about 0.4–0.6% above average cost on this fund.
- **Recovery levels**: `ema200h`, `ema20d`, `ema50d` (§5.3). A level is
  *available* when fresh.
- **Stranded body**: an auto body that met the stranding rule (§5.2). It carries
  `body.recovery` (§5.8).

### 5.2 Stranding rule

An auto body becomes stranded when **both** hold:
- `lastPrice ≤ avgPrice × (1 − recoveryStrandedPct / 100)` (default 10%: the body
  is at least 10% under water), and
- at least one recovery level is available.

Stranding is **sticky**. A stranded body stays stranded until it sells out or the
operator gives it a manual target, which clears `body.recovery`.

**Reshaping keeps it stranded** (builder review; my call). Reshaping covers:
- merges: operator roll-up, Collapse All, dust consolidation, auto-collapse;
- a buy folded into the body (`commitBuyIntoBody`);
- `extendBody`.

If any body involved was stranded, the result stays stranded and skips the 10% test.
- Its target is recomputed from scratch (§5.4), capped at the highest
  pre-reshape recovery target among the stranded bodies involved.
- Persist that cap with the body until the recompute happens.

Without this rule, a buy folded in during a rally (`findMergeTarget` proximity,
up to 6% for a black hole on this fund) would fail the 10% test. The body would
fall back to its tier markup, at least 12.5% above cost for a black hole, and its
sell would jump from about $66.4K to about $72.6K just as it nears its exit.
Reshaping where no stranded body is involved tests the stranding rule fresh.

A TP partial fill shrinks a body without changing its average cost, so it keeps the stranded state.

Price source: the engine's `marketState.lastPrice`.

### 5.3 Recovery levels (inputs)

- `ema200h`: the macro regime's hourly 200-period EMA (`emas.h200`, from 250
  hourly candles, refreshed every `macroUpdateIntervalMs`). Available when the
  macro regime is enabled, not stale (`isStale()`), and `h200 > 0`.
- `ema20d`, `ema50d`: EMAs over the long-term daily candle store's candles,
  including today's forming candle, computed with `calculateEMA`. Available when
  the store is fresh (the same test as `isLongTermFresh`: newest candle ≤ 3 days
  old) and holds ≥ 20 or ≥ 50 candles respectively. The macro's own `d20` comes
  from only 30 fetched candles; do not use it here.
- Compute the daily EMAs from `store.getCandles()` when they are read, caching
  them until the candles change. Do not compute them in the macro update. The
  store loads its disk cache when it is created, so the daily levels exist
  straight after a restart, as the restored 200-hour EMA does.
- Expose all three from the macro regime as `getRecoveryLevels()` →
  `{ ema200h, ema20d, ema50d }`, with `null` for unavailable, plus an as-of
  timestamp.
- **Expected levels** (builder review; my call): always `ema200h`, plus `ema20d`
  and `ema50d` when the long-term bias store is enabled.
- A **from-scratch** decision needs every expected level: a new stranding, a
  reshape recompute, or a handback to auto. A target picked from a partial set is
  permanent, because targets never rise: the black hole, whose only clearing level
  is the 50-day, would park at its floor for good.
  - While any expected level is missing, no body is newly stranded.
  - A reshaped stranded body is placed at its cap (§5.2), clamped to its floor,
    and recomputed on the first pass with every expected level.
- **Tracking** may use whatever levels are available, since it can only lower a target.
- If no level is available at all, the pass does nothing.
- The feature requires `macroEnabled`. With the long-term bias store off, only
  `ema200h` is expected.

### 5.4 Target rule

**From scratch** (a body becomes stranded, or a stranded body's shape changed):
`target` = the lowest-priced available level ≥ floor, and `source` = that level's
name. If no level is ≥ floor, `target = floor` and `source = 'floor'`.

**Newly stranded** (each tick, for an auto body that has a resting TP, has no
`body.recovery`, and now meets §5.2): compute the from-scratch target.
- If it is within `recoveryRetargetPct` of the resting TP price, record
  `body.recovery = { source, targetPrice: restingTpPrice, … }` and leave the order alone.
- Otherwise cancel and re-place. `planBodyTp` then strands the body as §5.6 describes.

Bodies placed without a resting TP (merges, buy fold-ins, the safety net) are
stranded at placement time by §5.6.

**Tracking** (each tick, for a stranded body with a resting TP):
- Candidates:
  - `max(floor, level[source])` when `source` is a level and that level is
    available (when `source = 'floor'`, the candidate is `floor`);
  - every available level ≥ floor.
- `next = min(candidates ∪ { body.recovery.targetPrice })`. The target **never
  rises** while the body stays stranded. When its average sinks below the floor,
  the target parks at the floor; it never jumps up to a higher average.
- Re-place only when `next ≤ restingTpPrice × (1 − recoveryRetargetPct / 100)`
  (default 1.5%). Then set `recovery.targetPrice = next` and `recovery.source` =
  the candidate that produced it (`'floor'` when clamped), cancel with
  `cancelBodyTpForReplace(body, 'Recovery retarget')`, and call `placeBodyTp(body)`.
- If `cancelBodyTpForReplace` returns anything but `cancelled`, leave the body and
  let the existing outcome handling apply. `booked` and `booking_failed` mean the
  body changed and its re-placed TP follows §5.6. The next tick re-evaluates.
- If the market is already above `next`, the re-placed limit sell executes at
  once at the best bid, at least `next`. That is still a profitable exit and is accepted.

### 5.5 Auto-collapse (same-target merges)

Each tick, after tracking:
- Candidates: stranded auto bodies with a resting TP and `source` ≠ `'floor'`.
  Exclude bodies that the orphan gate blocks, that have a TP placement in flight,
  that have a pending TP cancel execution, or whose TP is partially filled. The
  merge primitive refuses these anyway; pre-filtering avoids failed attempts and backoff.
- Group by `source`. Take **one** group with ≥ 2 bodies per tick, choosing
  deterministically (lowest current target first).
- Merge every other member into the member with the largest `costBasis`,
  smallest first. Use `_mergeBodyImpl` / `manualMergeBody(sourceId, { targetId,
  label: 'Auto-collapse' })`, all under **one** `engineLocks.withMergeLock` hold,
  the same pattern as `rollupAllBodies`.
- On any failure, stop the group, log it, and back off 5 minutes, as
  `consolidateDustBodies` does. Skip the pass, without a backoff, while
  `engineLocks.isMutatingPosition()` is true.
- The merged body's TP is placed by the merge primitive's normal re-place. Its
  target is the from-scratch recompute capped at the members' highest target
  (§5.2), so the result aims at the group's average.

Bodies whose target is their floor are never merged: different floors are different targets.

### 5.6 TP placement precedence (`planBodyTp`)

1. One-shot operator override (`_overrideTpPct`): unchanged.
2. Persisted manual target (`manualTpPct`): unchanged.
3. **Recovery** (setting on, auto body):
   - With `body.recovery` set and no pending reshape recompute:
     `tpPrice = max(floor, recovery.targetPrice)`. There is no from-scratch
     recompute here, so a reconcile or startup re-place cannot raise a tracked target.
   - After a reshape that involved a stranded body (§5.2), with every expected
     level available: `tpPrice = max(floor, min(fromScratch, cap))`. Without them:
     `tpPrice = max(floor, cap)`, and the reshape stays pending.
   - Without `body.recovery`: apply the stranding rule, which needs every expected
     level. If it holds, compute the from-scratch target (§5.4) and return the
     `recovery` state to persist. If it does not hold, fall through.
   - The recovery path **ignores the tier `effectiveMax` cap**, as the override
     path does. It keeps the fee and holdback floors and the P&L bump loop.
4. Merge cap (`_maxTpPct`): unchanged, and only for non-stranded bodies.
5. Dynamic markup: unchanged.

`planBodyTp` stays pure: it returns the recovery decision, and `placeBodyTp`
writes `body.recovery` when the exchange accepts the order (`adoptTpOrder`).

Related adjustments:
- `repriceStartupBodyTakeProfits` treats a non-manual TP above `effectiveMax × 1.01`
  as overpriced. Exempt stranded bodies, or every restart would cancel and
  re-place them for nothing.
- With the setting on, the Collapse All confirmation text ("combined sell price
  can only move down") must say that a stranded result gets a recovery target instead.

### 5.7 Manual targets and "back to auto"

- `setBodyTpPercent` / `setBodyTpPrice` already set `manualTpPct`. They must also
  clear `body.recovery`.
- **Turning the setting off** (builder review; my call) hands every stranded body
  to the operator. Each one gets
  `manualTpPct = (restingTpPrice / avgPrice − 1) × 100` and its `body.recovery`
  is cleared, so the order stays exactly where it is.
  - Nothing reverts later at unpredictable times: startup reprice, a reconcile
    re-size, or the next fill already respect manual targets.
  - Turning the setting back on leaves these bodies manual until the operator
    uses "Use automatic target".
  - The engine does this whenever it sees a body with `recovery` state while the
    setting is off: on the config change, or at start if the setting was changed
    while the engine was stopped.
- New operator action `clearBodyManualTp(bodyId)`. It needs a running engine and a
  body that exists and is not gated. It deletes `manualTpPct`, cancels with
  `cancelBodyTpForReplace(body, 'Back to auto')`, then calls `placeBodyTp(body)`,
  which applies the stranding rule immediately. Wire it like `set-body-tp`:
  - route `POST /api/:exchange/regime/clear-body-tp {bodyId}`;
  - IPC channel `REGIME_CLEAR_BODY_TP`;
  - an `onRunningEngine` handler;
  - an engine method.
- UI: a "Use automatic target" button in `TpEditDialog`, shown when the body has a
  manual target.

### 5.8 Persistence

`body.recovery = { source: 'ema200h'|'ema20d'|'ema50d'|'floor', targetPrice,
strandedAt, updatedAt }` is optional and absent on working bodies. It is saved with
the body in regime state; no migration is needed. Old state has no `recovery`, so
the first tick evaluates it. Confirm the regime-state load path keeps unknown body
fields. It appears to, since `manualTpPct` persists the same way.

### 5.9 Settings

These go in `shared/regime-fields.mjs`, on the `takeProfit` card in a `recovery`
group. All are hot-reloadable: read them from `config` on every tick.

| key | type | default | bounds | label / hint |
|---|---|---|---|---|
| `recoveryTargetsEnabled` | boolean | `false` | — | "Recovery Targets": when the price falls well below a body's cost, move its sell to the 200-hour, 20-day or 50-day EMA (never below a profit) and merge bodies aiming at the same average. Needs Macro Regime. |
| `recoveryStrandedPct` | number | 10 | 2–50 | "Stranded Below Cost %": how far the price must fall below a body's average cost before it gets a recovery target |
| `recoveryRetargetPct` | number | 1.5 | 0.25–10 | "Re-target Step %": minimum drop before a recovery sell is moved lower |

Config validation rejects `recoveryTargetsEnabled: true` with `macroEnabled: false`,
with a clear message.

### 5.10 Engine wiring

- Add a pure planner module, `src/recovery-targets.js` (`// @ts-check`). It holds
  the stranding predicate, the from-scratch target, tracking, and grouping. It
  takes plain inputs (bodies, levels, floors, price, settings) and returns
  decisions.
- The engine pass, `runRecoveryPass`, runs in `reconcileThenEnsureTp` right after
  the post-reconcile `ensureTakeProfitPlaced`, when the setting is on.
  - Not at the end of `updateMetrics`. The metrics and reconcile timers start in
    the same tick and stay phase-locked, so a metrics-tick step that skips while
    the position is being changed almost never runs (#2486; found by the builder
    review). Tests that only drive `updateMetrics` would pass while the feature did
    nothing live.
  - It is guarded the same way as the TP safety net: not while mutating, and one
    pass at a time.
  - It also skips when the engine isn't running, the health monitor is in SAFE
    mode, or the most recent metrics candle fetch failed (a degraded exchange).
  - Order: newly stranded bodies, then tracking re-places, then at most one
    auto-collapse group.
- Dry-run: support it if the dry-run executor handles body TP cancel and re-place,
  as operator TP edits do. Otherwise skip in dry-run, like `consolidateDustBodies`.
  The builder decides.

### 5.11 Status payload and dashboard

- `buildCelestialPayload` adds two fields per body:
  - `targetMode`: `'manual' | 'recovery' | 'markup'`;
  - `recovery`: `{ source, targetPrice, strandedAt }` when stranded.

  `manualTpPct` is not in the payload today, so the UI cannot tell manual from auto.
- Open Orders table: a small label on each body TP: "Manual", "200h EMA",
  "20d EMA", "50d EMA" or "Min profit". Markup bodies show nothing new.
- Macro panel: show the three recovery levels next to the existing EMAs.
- Trade events, which appear in the activity feed:
  - `body_recovery_target` when a body is stranded or re-targeted (old → new price, source);
  - `body_auto_collapse` when a group merges (count, source, resulting target).

### 5.12 Docs and changelog

- New `docs/recovery-targets.md`: the rules, invariants and integration points above.
- CLAUDE.md, P&L Model: the "one cross-cycle exception is the operator-triggered
  Collapse All" sentence becomes "body merges (operator roll-up / Collapse All,
  dust consolidation, recovery auto-collapse) are the designed cross-cycle exception".
  Make the same edit in `docs/pnl-architecture.md`. Add the new doc to the Reference Docs list.
- `.changelogs/next-recovery-targets.md`: a user-facing bullet.

### 5.13 Tests

- **Planner unit tests:**
  - stranding threshold;
  - from-scratch pick: lowest level ≥ floor, floor fallback, unavailable levels;
  - tracking: never rises, clamps to the floor, switches to a lower level, hysteresis;
  - grouping: same source only, floor and manual excluded, ≥ 2 members, the largest-cost body is the target, one group per tick.
- **`planBodyTp` precedence:**
  - manual beats recovery;
  - recovery beats the merge cap;
  - recovery ignores `effectiveMax`;
  - floor and bump loop enforced;
  - setting off gives byte-identical plans to today.
- **Reshape and availability rules:**
  - a fold-in, merge or extend involving a stranded body stays stranded and never raises the target;
  - no new stranding or recompute while an expected level is missing;
  - tracking still lowers with partial levels.
- **Turn-off conversion:** stranded bodies become manual at their resting price,
  both on the config change and at start.
- **Engine integration (existing harness):**
  - the pass runs from `reconcileThenEnsureTp`, not only `updateMetrics`;
  - re-place only past the step, never below the floor;
  - no action on stale or missing levels or while mutating;
  - a 3-body same-source group merges into the largest;
  - gated, in-flight and partially filled bodies are skipped;
  - backoff on failure;
  - startup reprice exemption;
  - back-to-auto action, route and IPC;
  - stranded state survives a save and load.
- **Admin (Vitest):** source labels; "Use automatic target" button and request.

## 6. Worked example (Dec 5 ~03:10 UTC, price ~$44.0K)

Levels: 200-hour EMA ≈ $56.5K, 20-day ≈ $58.7K, 50-day ≈ $66.4K.

- **Black hole** (avg $64,577, floor ≈ $64.9K): only the 50-day EMA clears the
  floor, so its target is about $66.4K (operator: $66.0K).
- **Planet** (avg $51,405, floor ≈ $51.6K): the 200-hour EMA is the lowest level
  above the floor, so its target is about $56.5K (operator: $57.0K).
- **Satellite** (avg $49,675; the price is 11% below cost, so it is stranded):
  - Its target is the 200-hour EMA, so its sell rises from $50.9K to about $56.5K.
  - Same source as the planet, so the two merge into the planet once the planet is
    on auto. The combined average is ≈ $51.2K and the target stays on the 200-hour EMA.
- **If the price holds near $44K:**
  - the 200-hour EMA falls about $3K a day; the 50-day falls about $0.9K a day;
  - both targets step down in roughly 1.5% moves and reach their floors in about two days;
  - they then wait there, about 0.5% above cost, until the market gets back to them.

  That is the "follow" choice in practice: easier exits, smaller profit.

## 7. Rollout

- Ships **off** for every fund.
- After the operator deploys (they drain and restart the engines themselves), they
  turn it on for Coinbase BTC-USDC in fund settings.
- The black hole and the planet keep their manual targets until the operator
  clicks "Use automatic target".
- The satellite is stranded on the first tick if the price is at or below ≈ $44.7K.

## 8. Calls made without the operator (check these)

- Stranded means 10% below average cost, adjustable, and it is sticky.
- A body's first recovery target can sit **above** its old markup sell, as in the
  satellite example. After that, targets only fall.
- Merges and folded-in buys keep a stranded body stranded. Its new target is never
  above its old one (§5.2).
- A new stranding or a recompute waits until all three averages are available.
  Re-targeting downward can proceed with whatever is available (§5.3).
- Turning the feature off turns every stranded body's current sell into a manual
  target, so nothing moves on its own afterwards (§5.7).
- The pass runs after each reconcile pass, not on the metrics tick (§5.10).
- Merges go into the body with the largest cost basis. One group per tick, with a
  5-minute backoff after a failure.
- Missing or stale levels mean no action. Daily EMAs include today's forming candle.
- A re-placed sell that crosses the market executes at once, which is acceptable
  because it is still profitable.
- The setting is per fund, off by default, and requires Macro Regime.

## 9. Left to the builder

- Module and function names beyond those suggested.
- Exact UI layout and copy (no internal doc paths in UI text).
- Event payload shapes and log wording or throttling.
- Test file layout.
- The dry-run decision in §5.10.
