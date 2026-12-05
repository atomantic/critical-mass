# Recovery Targets Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** When the market leaves a body far behind, the regime engine moves that body's sell to the 200-hour, 20-day or 50-day EMA (never below its minimum profitable price), lowers it in steps as the averages fall, and merges stranded bodies aiming at the same average. It runs with no human in the loop, per fund, off by default.

**Architecture:** The rules live in a pure module, `src/recovery-targets.js`, which the existing TP pricing path (`planBodyTp`) consults at a new precedence slot, so every placement path agrees. A new engine satellite, `src/regime-recovery-pass.js`, runs after each reconcile pass. It adopts, re-targets and auto-collapses through the existing `cancelBodyTpForReplace`, `placeBodyTp` and merge primitive. Levels come from the macro regime's new `getRecoveryLevels()`.

**Tech Stack:** Node 26 CommonJS with `// @ts-check` JSDoc types, `node:test` through `npm test`, shared ESM `.mjs` modules, React 19 admin with Vitest.

**Spec:** `docs/superpowers/specs/2026-12-04-recovery-targets-design.md` (read it with this plan; section numbers below are the spec's).

## Global Constraints

- Work only in the worktree `/Users/antic/github.com/atomantic/critical-mass-recovery-targets` on branch `feat/recovery-targets`. Never start, stop or restart PM2 engines. Never touch live state files. Never use `git stash`. Stage files by path (never `git add -A`). Do not push.
- Run backend tests only through `npm test -- tests/<file>.test.js`, never bare `node --test`. Run admin tests through `npm run test:admin`.
- New `src/` files begin with `// @ts-check`. `npm run typecheck` must exit 0 with no `@ts-ignore`, `@ts-nocheck` or `@ts-expect-error`.
- With `recoveryTargetsEnabled` off, behavior is unchanged: `planBodyTp` returns byte-identical plans, and the pass does nothing.
- No sell is ever placed below the body's floor: `planBodyTp(body, { overrideTpPct: 0 }).tpPrice`, computed with the same code and never a second formula.
- A body with `manualTpPct` is never stranded, re-targeted or auto-merged.
- P&L is untouched: no edits to `fill-ledger*.js` or `closed-trades.js`. Merges go only through `_mergeBodyImpl` / `manualMergeBody`.
- Dry-run: the feature is inert (my call per spec §5.10). The pass runs only from the live-only reconcile loop, and the `planBodyTp` branch requires `!isDryRun`.
- Settings, exact: `recoveryTargetsEnabled` boolean, default `false`. `recoveryStrandedPct` number, default `10`, range 2–50. `recoveryRetargetPct` number, default `1.5`, range 0.25–10.
- UI copy never names internal `docs/*.md` paths.
- One changelog fragment, `.changelogs/next-recovery-targets.md`. Never edit `CHANGELOG.md`.

## Review Focus

1. **No price yet** (`marketState.lastPrice` is 0 before the first ticker after a restart). `0 ≤ avg × 0.9` is true, so a naive rule strands every body. Expected: nothing is stranded. Tests: Task 2 (`isStranded`), Task 4 (`planBodyTp`), Task 6 (pass skipped `'no-price'`).
2. **Restart with restored but stale macro EMAs.** `restoreState` brings back `h200` older than the 6-hour stale floor. Expected:
   - that level is unavailable, so nothing is newly stranded;
   - a reconcile or startup re-place of an already-stranded body keeps its recorded target and never raises it.

   Tests: Task 3 (stale level is `null`), Task 4 (stranded body re-placed with no levels keeps its target).
3. **A tracked body's source level goes missing while others are present.** Expected: the target holds and can only move down to another available level. It never jumps up. Test: Task 2 (`trackTarget`).
4. **An operator's manual edit of a stranded body fails to place.** Expected: `manualTpPct` and `recovery` both revert, so the body stays stranded. Test: Task 7.
5. **The operator rolls a stranded body up into a body that has a manual target.** Expected: the result stays manual and carries no `recovery`. Test: Task 5.

---

## Shared types (defined in Task 2, used everywhere)

In `src/recovery-targets.js`:

```js
/** @typedef {'ema200h'|'ema20d'|'ema50d'} RecoveryLevelName */
/** @typedef {RecoveryLevelName|'floor'} RecoverySource */
/** @typedef {{ source: RecoverySource, targetPrice: number, strandedAt: number, updatedAt: number, reshapePending?: true }} RecoveryState */
/** @typedef {{ ema200h: number|null, ema20d: number|null, ema50d: number|null, asOf?: number|null }} RecoveryLevels */
/** @typedef {{kind: 'none'} | {kind: 'adopt', recovery: RecoveryState} | {kind: 'replace', recovery: RecoveryState|null}} RecoveryAction */
```

`reshapePending: true` is the spec's persisted reshape cap (§5.2). While it is set, `targetPrice` *is* the cap. A level is **available** when it is a finite number > 0.

---

### Task 1: Settings and config validation

**Files:**
- Modify: `shared/regime-fields.mjs` (insert after the `holdbackRatio` entry on the `takeProfit` card)
- Modify: `src/config-validator.js`
- Test: `tests/config-validator.test.js`

**Interfaces:**
- Produces: config keys `recoveryTargetsEnabled`, `recoveryStrandedPct`, `recoveryRetargetPct` on `RegimeStrategyConfig` (derived automatically from `REGIME_FIELDS`).
- Field groups on card `takeProfit`: `'recovery'` (the toggle) and `'recoveryTuning'` (the two numbers). Task 9 renders them.

- [ ] **Step 1: Link the main checkout's installs into the worktree**

```bash
cd /Users/antic/github.com/atomantic/critical-mass-recovery-targets
REPO_ROOT=/Users/antic/github.com/atomantic/critical-mass
ln -s "$REPO_ROOT/node_modules" node_modules && ln -s "$REPO_ROOT/admin/node_modules" admin/node_modules
git status --short
```
Expected: no output from `git status` (the links are ignored).

- [ ] **Step 2: Write the failing tests** (append to `tests/config-validator.test.js`, importing `REGIME_DEFAULTS` from `../shared/regime-fields.mjs` if the file does not already)

```js
describe('recovery targets settings', () => {
  it('defaults to off with a 10% stranded threshold and a 1.5% step', () => {
    assert.equal(REGIME_DEFAULTS.recoveryTargetsEnabled, false);
    assert.equal(REGIME_DEFAULTS.recoveryStrandedPct, 10);
    assert.equal(REGIME_DEFAULTS.recoveryRetargetPct, 1.5);
  });

  it('rejects out-of-range thresholds and steps', () => {
    for (const bad of [{ recoveryStrandedPct: 1 }, { recoveryStrandedPct: 51 },
      { recoveryRetargetPct: 0.2 }, { recoveryRetargetPct: 11 }]) {
      assert.equal(validateRegimeConfig(bad).valid, false, JSON.stringify(bad));
    }
  });

  it('rejects turning recovery targets on without macro regime', () => {
    const result = validateRegimeConfig({ recoveryTargetsEnabled: true, macroEnabled: false });
    assert.equal(result.valid, false);
    assert.match(result.errors.join(' '), /recoveryTargetsEnabled requires macroEnabled/);
    assert.equal(validateRegimeConfig({ recoveryTargetsEnabled: true, macroEnabled: true }).valid, true);
  });

  it('checks a one-sided update against the current config', () => {
    assert.equal(validateAndSanitizeRegimeConfig({ recoveryTargetsEnabled: true }, { macroEnabled: false }).valid, false);
    assert.equal(validateAndSanitizeRegimeConfig({ macroEnabled: false }, { recoveryTargetsEnabled: true }).valid, false);
    const ok = validateAndSanitizeRegimeConfig({ recoveryTargetsEnabled: true }, { macroEnabled: true });
    assert.equal(ok.valid, true);
    assert.deepEqual(ok.value, { recoveryTargetsEnabled: true });
  });
});
```

- [ ] **Step 3: Run the tests to verify they fail**

Run: `npm test -- tests/config-validator.test.js`
Expected: FAIL (`REGIME_DEFAULTS.recoveryTargetsEnabled` is `undefined`).

- [ ] **Step 4: Add the three `REGIME_FIELDS` entries**

| key | entry |
|---|---|
| `recoveryTargetsEnabled` | `default: false, type: 'boolean', card: 'takeProfit', group: 'recovery', input: 'toggle', editable: true, label: 'Recovery Targets', errorLabel: 'Recovery Targets'` |
| `recoveryStrandedPct` | `default: 10, type: 'number', min: 2, max: 50, card: 'takeProfit', group: 'recoveryTuning', input: 'number', editable: true, label: 'Stranded Below Cost %'` |
| `recoveryRetargetPct` | `default: 1.5, type: 'number', min: 0.25, max: 10, card: 'takeProfit', group: 'recoveryTuning', input: 'number', editable: true, label: 'Re-target Step %'` |

Hints (exact copy):
- `recoveryTargetsEnabled`: "When the price falls well below a body's cost, move its sell to the 200-hour, 20-day or 50-day EMA (never below a profit) and merge bodies aiming at the same average. Needs Macro Regime. Live trading only."
- `recoveryStrandedPct`: "How far the price must fall below a body's average cost before it gets a recovery target"
- `recoveryRetargetPct`: "Minimum drop before a recovery sell is moved lower"

- [ ] **Step 5: Add the dependency rule in `src/config-validator.js`**

Add `REGIME_REQUIRED_PARTNERS = [['recoveryTargetsEnabled', 'macroEnabled']]`. When the first key is `true` and the second is present and not `true`, push the error `recoveryTargetsEnabled requires macroEnabled (turn on Macro Regime first)`. When the second is absent, skip, as the ordering rules skip a missing side. In `validateAndSanitizeRegimeConfig`, fill a missing partner from `currentConfig` in both directions, exactly as the loop over `REGIME_CROSS_FIELD_PARTNERS` does. Filled partners stay out of `result.value`.

- [ ] **Step 6: Run the tests to verify they pass, plus the suites that enumerate regime keys**

Run: `npm test -- tests/config-validator.test.js tests/config-utils.test.js`
Expected: PASS. If `config-utils.test.js` pins the full key list, add the three keys there.

- [ ] **Step 7: Commit**

```bash
git add shared/regime-fields.mjs src/config-validator.js tests/config-validator.test.js
git commit -m "feat(recovery): add Recovery Targets settings and macro dependency check"
```

---

### Task 2: Pure planner `src/recovery-targets.js`

**Files:**
- Create: `shared/recovery-sources.mjs`
- Create: `src/recovery-targets.js`
- Test: `tests/recovery-targets.test.js`

**Interfaces:**
- Produces, from `shared/recovery-sources.mjs` (exact):

```js
export const RECOVERY_LEVEL_NAMES = /** @type {const} */ (['ema200h', 'ema20d', 'ema50d']);
export const RECOVERY_SOURCE_LABELS = Object.freeze({ ema200h: '200h EMA', ema20d: '20d EMA', ema50d: '50d EMA', floor: 'Min profit' });
```

- Produces, from `src/recovery-targets.js` (CommonJS, typedefs above):
  - `expectedRecoveryLevels(config: {longTermBiasEnabled?: boolean}) → RecoveryLevelName[]`: `['ema200h']` when `longTermBiasEnabled === false`, otherwise all three.
  - `hasLevels(levels: RecoveryLevels|null|undefined, names: readonly RecoveryLevelName[]) → boolean`: true when every named level is available.
  - `anyLevel(levels: RecoveryLevels|null|undefined) → boolean`
  - `isStranded({avgPrice, lastPrice, strandedPct}: {avgPrice: number, lastPrice: number, strandedPct: number}) → boolean`: true when `lastPrice > 0 && avgPrice > 0 && lastPrice <= avgPrice * (1 - strandedPct / 100)`.
  - `pickFromScratch(levels: RecoveryLevels|null, floor: number) → {source: RecoverySource, targetPrice: number}`
  - `trackTarget({recovery, levels, floor}: {recovery: RecoveryState, levels: RecoveryLevels|null, floor: number}) → {source: RecoverySource, targetPrice: number}`
  - `isWithinStep(price: number, restingPrice: number, stepPct: number) → boolean`: `Math.abs(price - restingPrice) <= restingPrice * stepPct / 100`.
  - `isRetargetStep(nextPrice: number, restingPrice: number, stepPct: number) → boolean`: `nextPrice <= restingPrice * (1 - stepPct / 100)`.
  - `planRecoveryTp({recovery, avgPrice, lastPrice, levels, expected, floor, strandedPct, now}) → {targetPrice: number, recovery: RecoveryState} | null`
  - `decideRecoveryAction({recovery, avgPrice, restingTpPrice, lastPrice, levels, expected, floor, strandedPct, retargetPct, now}) → RecoveryAction`
  - `reshapeRecovery(recoveries: Array<RecoveryState|null|undefined>, now: number) → RecoveryState|null`
  - `markReshaped(body: {recovery?: RecoveryState}, now: number) → void` (mutates)
  - `pickCollapseGroup(bodies: Array<{id: string, costBasis: number, tpOrderId?: string|null, manualTpPct?: number, recovery?: RecoveryState}>) → {source: RecoveryLevelName, targetId: string, mergeIds: string[]} | null`
  - `handBackRecoveryBodies(bodies: Array<{avgPrice: number, tpOrderId?: string|null, tpPrice?: number, manualTpPct?: number, recovery?: RecoveryState}>) → number` (mutates; returns the count converted)
  - `computeDailyRecoveryEmas(candles: Array<{close: number}>) → {ema20d: number|null, ema50d: number|null}`

**Rules the tests do not pin completely:**

`pickFromScratch`: among available levels with price ≥ `floor`, take the lowest. If there is none, return `{source: 'floor', targetPrice: floor}`.

`trackTarget` builds candidates, takes the lowest, then clamps the result to `floor` (source `'floor'` when clamped):
- If `recovery.source` is `'floor'`, add `{floor}`. Otherwise, when that source level is available, add `{source, max(floor, level)}`, using source `'floor'` when the level is below the floor.
- Add every available level ≥ `floor`.
- Add `{recovery.source, recovery.targetPrice}` (the "never rises" member). On a price tie it wins.

`planRecoveryTp` (planner decisions, spec §5.6):

| state | condition | result |
|---|---|---|
| no `recovery` | `hasLevels(levels, expected)` and `isStranded` | `fs = pickFromScratch`, giving `{targetPrice: fs.targetPrice, recovery: {source: fs.source, targetPrice: fs.targetPrice, strandedAt: now, updatedAt: now}}` |
| no `recovery` | otherwise | `null` |
| `recovery`, no pending | `floor <= recovery.targetPrice` | `{targetPrice: recovery.targetPrice, recovery}` (same object) |
| `recovery`, no pending | `floor > recovery.targetPrice` | `{targetPrice: floor, recovery: {...recovery, source: 'floor', targetPrice: floor, updatedAt: now}}` |
| `reshapePending` | `hasLevels(levels, expected)` | Take `fs` when `fs.targetPrice <= recovery.targetPrice`, else `{recovery.source, recovery.targetPrice}`. Clamp to `floor` (source `'floor'`). Result `{source, targetPrice, strandedAt: recovery.strandedAt, updatedAt: now}`, with no `reshapePending`. |
| `reshapePending` | otherwise | `{targetPrice: max(floor, recovery.targetPrice), recovery}` (unchanged, still pending) |

`decideRecoveryAction` (pass decisions, spec §5.4):

| state | condition | action |
|---|---|---|
| no `recovery` | not (`hasLevels(expected)` and `isStranded`) | `none` |
| no `recovery` | from scratch `isWithinStep(fs.targetPrice, restingTpPrice, retargetPct)` | `adopt`, `{source: fs.source, targetPrice: restingTpPrice, strandedAt: now, updatedAt: now}` |
| no `recovery` | otherwise | `replace`, `recovery: null` (the planner strands it on re-place) |
| `reshapePending` | not `hasLevels(expected)` | `none` |
| `reshapePending` | recompute (as in `planRecoveryTp`) is within step of resting | `adopt`, `{source, targetPrice: restingTpPrice, strandedAt: recovery.strandedAt, updatedAt: now}` |
| `reshapePending` | otherwise | `replace`, `recovery: null` |
| tracking | `next = trackTarget(...)` and `isRetargetStep(next.targetPrice, restingTpPrice, retargetPct)` | `replace`, `{...recovery, source: next.source, targetPrice: next.targetPrice, updatedAt: now}` |
| tracking | otherwise | `none` |

`reshapeRecovery`: take the non-null states. If there are none, return `null`. Otherwise use the one with the highest `targetPrice` and return `{source: top.source, targetPrice: top.targetPrice, strandedAt: min(strandedAt), updatedAt: now, reshapePending: true}`.

`markReshaped`: when `body.recovery` exists, replace it with `{...body.recovery, reshapePending: true, updatedAt: now}`. Otherwise do nothing; never add the key.

`pickCollapseGroup`: keep bodies with a truthy `tpOrderId`, no `manualTpPct`, a `recovery` that is not `reshapePending`, and `source !== 'floor'`. Group by source and keep groups with ≥ 2 members. Pick the group whose lowest `targetPrice` is lowest. The target is the member with the largest `costBasis` (ties go to the lower `id`). `mergeIds` holds the others, sorted by `costBasis` ascending.

`handBackRecoveryBodies`: for each body with `recovery`, take `price = body.tpOrderId && body.tpPrice > 0 ? body.tpPrice : body.recovery.targetPrice`. Set `manualTpPct = (price / body.avgPrice - 1) * 100` and `delete body.recovery`.

`computeDailyRecoveryEmas`: `calculateEMA` from `src/volatility-utils.js`. A period with fewer candles than its length, or a non-positive result, gives `null`.

- [ ] **Step 1: Write the failing tests** in `tests/recovery-targets.test.js`. Values are the spec's worked example. Where floating point matters, use `approx = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} ≈ ${b}`)`.

```js
const LEVELS = { ema200h: 56500, ema20d: 58700, ema50d: 66400, asOf: 1 };
const ALL = ['ema200h', 'ema20d', 'ema50d'];
const rec = (over = {}) => ({ source: 'ema200h', targetPrice: 56500, strandedAt: 10, updatedAt: 10, ...over });

describe('stranding', () => {
  it('needs the price at least strandedPct under cost', () => {
    assert.equal(isStranded({ avgPrice: 49675, lastPrice: 44000, strandedPct: 10 }), true);
    assert.equal(isStranded({ avgPrice: 49675, lastPrice: 44800, strandedPct: 10 }), false);
    assert.equal(isStranded({ avgPrice: 50000, lastPrice: 45000, strandedPct: 10 }), true);
  });
  it('never strands without a price or a cost', () => {
    assert.equal(isStranded({ avgPrice: 49675, lastPrice: 0, strandedPct: 10 }), false);
    assert.equal(isStranded({ avgPrice: 0, lastPrice: 44000, strandedPct: 10 }), false);
  });
  it('expects the daily levels only with the long-term store on', () => {
    assert.deepEqual(expectedRecoveryLevels({}), ALL);
    assert.deepEqual(expectedRecoveryLevels({ longTermBiasEnabled: false }), ['ema200h']);
    assert.equal(hasLevels({ ...LEVELS, ema20d: null }, ALL), false);
    assert.equal(hasLevels({ ...LEVELS, ema20d: null }, ['ema200h']), true);
  });
});

describe('from-scratch target', () => {
  it('takes the lowest level at or above the floor', () => {
    assert.deepEqual(pickFromScratch(LEVELS, 64900), { source: 'ema50d', targetPrice: 66400 });
    assert.deepEqual(pickFromScratch(LEVELS, 51600), { source: 'ema200h', targetPrice: 56500 });
  });
  it('falls back to the floor and skips unavailable levels', () => {
    assert.deepEqual(pickFromScratch(LEVELS, 67000), { source: 'floor', targetPrice: 67000 });
    assert.deepEqual(pickFromScratch({ ...LEVELS, ema200h: null }, 51600), { source: 'ema20d', targetPrice: 58700 });
  });
});

describe('tracking', () => {
  it('follows its level down, with full or partial levels', () => {
    assert.deepEqual(trackTarget({ recovery: rec(), levels: { ema200h: 55000, ema20d: 58000, ema50d: 66000 }, floor: 51600 }),
      { source: 'ema200h', targetPrice: 55000 });
    assert.deepEqual(trackTarget({ recovery: rec(), levels: { ema200h: 55000, ema20d: null, ema50d: null }, floor: 51600 }),
      { source: 'ema200h', targetPrice: 55000 });
  });
  it('never rises', () => {
    assert.deepEqual(trackTarget({ recovery: rec(), levels: { ema200h: 57500, ema20d: 58000, ema50d: 66000 }, floor: 51600 }),
      { source: 'ema200h', targetPrice: 56500 });
  });
  it('parks at the floor when its level sinks below it', () => {
    assert.deepEqual(trackTarget({ recovery: rec(), levels: { ema200h: 50000, ema20d: 58000, ema50d: 66000 }, floor: 51600 }),
      { source: 'floor', targetPrice: 51600 });
  });
  it('switches to a lower level that clears the floor', () => {
    const recovery = rec({ source: 'ema50d', targetPrice: 66400 });
    assert.deepEqual(trackTarget({ recovery, levels: { ema200h: 65200, ema20d: 58700, ema50d: 66300 }, floor: 64900 }),
      { source: 'ema200h', targetPrice: 65200 });
  });
  it('holds when its source level is unavailable', () => {
    const recovery = rec({ source: 'ema50d', targetPrice: 66400 });
    assert.deepEqual(trackTarget({ recovery, levels: { ema200h: null, ema20d: null, ema50d: null }, floor: 64900 }),
      { source: 'ema50d', targetPrice: 66400 });
  });
  it('clamps to a floor that rose above the target', () => {
    assert.deepEqual(trackTarget({ recovery: rec({ targetPrice: 51500 }), levels: { ema200h: null, ema20d: null, ema50d: null }, floor: 51600 }),
      { source: 'floor', targetPrice: 51600 });
  });
  it('moves only past the step', () => {
    assert.equal(isRetargetStep(55000, 56500, 1.5), true);
    assert.equal(isRetargetStep(55700, 56500, 1.5), false);
    assert.equal(isWithinStep(56500, 57000, 1.5), true);
    assert.equal(isWithinStep(56500, 50900, 1.5), false);
  });
});

describe('planRecoveryTp', () => {
  const base = { avgPrice: 51405, lastPrice: 44000, levels: LEVELS, expected: ALL, floor: 51600, strandedPct: 10, now: 99 };
  it('strands with every expected level and records the from-scratch target', () => {
    assert.deepEqual(planRecoveryTp({ ...base, recovery: undefined }),
      { targetPrice: 56500, recovery: { source: 'ema200h', targetPrice: 56500, strandedAt: 99, updatedAt: 99 } });
  });
  it('does not strand above the threshold, without a price, or with an expected level missing', () => {
    assert.equal(planRecoveryTp({ ...base, recovery: undefined, lastPrice: 50000 }), null);
    assert.equal(planRecoveryTp({ ...base, recovery: undefined, lastPrice: 0 }), null);
    assert.equal(planRecoveryTp({ ...base, recovery: undefined, levels: { ...LEVELS, ema50d: null } }), null);
  });
  it('keeps a recorded target without needing levels', () => {
    const recovery = rec({ targetPrice: 55000 });
    assert.deepEqual(planRecoveryTp({ ...base, recovery, levels: null }), { targetPrice: 55000, recovery });
  });
  it('clamps a recorded target to a higher floor', () => {
    assert.deepEqual(planRecoveryTp({ ...base, recovery: rec({ targetPrice: 51500 }) }),
      { targetPrice: 51600, recovery: { ...rec({ targetPrice: 51500 }), source: 'floor', targetPrice: 51600, updatedAt: 99 } });
  });
  it('recomputes a reshape under its cap, and only with every expected level', () => {
    const pending = rec({ source: 'ema50d', targetPrice: 60000, reshapePending: true });
    assert.deepEqual(planRecoveryTp({ ...base, recovery: pending }),
      { targetPrice: 56500, recovery: { source: 'ema200h', targetPrice: 56500, strandedAt: 10, updatedAt: 99 } });
    const capped = planRecoveryTp({ ...base, recovery: rec({ source: 'ema50d', targetPrice: 56000, reshapePending: true }) });
    assert.deepEqual(capped.recovery, { source: 'ema50d', targetPrice: 56000, strandedAt: 10, updatedAt: 99 });
    const waiting = planRecoveryTp({ ...base, recovery: pending, levels: { ...LEVELS, ema20d: null } });
    assert.equal(waiting.targetPrice, 60000);
    assert.equal(waiting.recovery.reshapePending, true);
  });
});

describe('decideRecoveryAction', () => {
  const base = { avgPrice: 51405, lastPrice: 44000, levels: LEVELS, expected: ALL, floor: 51600, strandedPct: 10, retargetPct: 1.5, now: 99 };
  it('adopts a resting sell already within the step of its target', () => {
    assert.deepEqual(decideRecoveryAction({ ...base, recovery: undefined, restingTpPrice: 57000 }),
      { kind: 'adopt', recovery: { source: 'ema200h', targetPrice: 57000, strandedAt: 99, updatedAt: 99 } });
  });
  it('re-places a newly stranded sell far from its target', () => {
    assert.deepEqual(decideRecoveryAction({ ...base, avgPrice: 49675, floor: 49900, recovery: undefined, restingTpPrice: 50900 }),
      { kind: 'replace', recovery: null });
  });
  it('re-targets a tracked sell past the step and leaves it inside the step', () => {
    const levels = { ...LEVELS, ema200h: 55000 };
    assert.deepEqual(decideRecoveryAction({ ...base, levels, recovery: rec(), restingTpPrice: 56500 }),
      { kind: 'replace', recovery: { ...rec(), targetPrice: 55000, updatedAt: 99 } });
    assert.deepEqual(decideRecoveryAction({ ...base, levels: { ...LEVELS, ema200h: 55700 }, recovery: rec(), restingTpPrice: 56500 }),
      { kind: 'none' });
  });
  it('waits on a pending reshape until every expected level is available', () => {
    const pending = rec({ source: 'ema50d', targetPrice: 66400, reshapePending: true });
    assert.deepEqual(decideRecoveryAction({ ...base, levels: { ...LEVELS, ema20d: null }, recovery: pending, restingTpPrice: 66400 }),
      { kind: 'none' });
  });
});

describe('reshape', () => {
  it('keeps the highest member target as the cap and the earliest stranding time', () => {
    assert.equal(reshapeRecovery([undefined, null], 1000), null);
    assert.deepEqual(reshapeRecovery([rec({ strandedAt: 100 }), rec({ source: 'ema50d', targetPrice: 66400, strandedAt: 50 })], 1000),
      { source: 'ema50d', targetPrice: 66400, strandedAt: 50, updatedAt: 1000, reshapePending: true });
  });
  it('marks only bodies that were stranded', () => {
    const stranded = { recovery: rec() };
    markReshaped(stranded, 1000);
    assert.deepEqual(stranded.recovery, { ...rec(), updatedAt: 1000, reshapePending: true });
    const working = {};
    markReshaped(working, 1000);
    assert.equal('recovery' in working, false);
  });
});

describe('collapse grouping', () => {
  const body = (id, source, targetPrice, costBasis, over = {}) =>
    ({ id, costBasis, tpOrderId: `tp-${id}`, recovery: rec({ source, targetPrice }), ...over });
  it('merges a same-source group into its largest body, smallest first', () => {
    assert.deepEqual(pickCollapseGroup([body('a', 'ema200h', 56500, 100), body('b', 'ema200h', 56400, 900),
      body('c', 'ema200h', 56600, 300), body('d', 'ema50d', 66400, 5000)]),
    { source: 'ema200h', targetId: 'b', mergeIds: ['a', 'c'] });
  });
  it('takes one group per call, lowest target first', () => {
    assert.equal(pickCollapseGroup([body('a', 'ema50d', 66000, 1), body('b', 'ema50d', 66100, 2),
      body('c', 'ema200h', 56500, 1), body('d', 'ema200h', 56400, 2)]).source, 'ema200h');
  });
  it('never groups floor, manual, pending or TP-less bodies, or a lone body', () => {
    assert.equal(pickCollapseGroup([body('a', 'floor', 51600, 1), body('b', 'floor', 51600, 2)]), null);
    assert.equal(pickCollapseGroup([body('a', 'ema200h', 56500, 1), body('b', 'ema200h', 56500, 2, { manualTpPct: 5 })]), null);
    assert.equal(pickCollapseGroup([body('a', 'ema200h', 56500, 1),
      body('b', 'ema200h', 56500, 2, { recovery: rec({ reshapePending: true }) })]), null);
    assert.equal(pickCollapseGroup([body('a', 'ema200h', 56500, 1), body('b', 'ema200h', 56500, 2, { tpOrderId: null })]), null);
  });
});

describe('hand back', () => {
  it('turns each stranded sell into a manual target at its resting price', () => {
    const resting = { avgPrice: 50000, tpOrderId: 'tp', tpPrice: 56500, recovery: rec() };
    const noTp = { avgPrice: 50000, tpOrderId: null, tpPrice: 0, recovery: rec({ targetPrice: 55000 }) };
    const working = { avgPrice: 50000, tpOrderId: 'tp2', tpPrice: 50500 };
    assert.equal(handBackRecoveryBodies([resting, noTp, working]), 2);
    approx(resting.manualTpPct, 13);
    approx(noTp.manualTpPct, 10);
    assert.equal('recovery' in resting, false);
    assert.equal('manualTpPct' in working, false);
  });
});

describe('daily EMAs', () => {
  const candles = (n) => Array.from({ length: n }, (_, i) => ({ close: 50000 + i * 100 }));
  it('needs 20 and 50 candles', () => {
    assert.deepEqual(computeDailyRecoveryEmas(candles(19)), { ema20d: null, ema50d: null });
    assert.equal(computeDailyRecoveryEmas(candles(20)).ema50d, null);
    assert.deepEqual(computeDailyRecoveryEmas(candles(60)),
      { ema20d: calculateEMA(candles(60), 20), ema50d: calculateEMA(candles(60), 50) });
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test -- tests/recovery-targets.test.js`
Expected: FAIL with "Cannot find module '../src/recovery-targets'".

- [ ] **Step 3: Create both modules** with the signatures and rules above. `src/recovery-targets.js` takes `RECOVERY_LEVEL_NAMES` from `require('../shared/recovery-sources.mjs')`, as `config-validator.js` does for `regime-fields.mjs`.

- [ ] **Step 4: Run the tests and the typecheck to verify they pass**

Run: `npm test -- tests/recovery-targets.test.js && npm run typecheck`
Expected: PASS; typecheck exits 0.

- [ ] **Step 5: Commit**

```bash
git add shared/recovery-sources.mjs src/recovery-targets.js tests/recovery-targets.test.js
git commit -m "feat(recovery): add pure recovery-target planner"
```

---

### Task 3: Recovery levels from the macro regime

**Files:**
- Modify: `src/macro-regime.js` (new `getRecoveryLevels` beside `isLongTermFresh`; add it to the returned object)
- Test: `tests/macro-regime.test.js`

**Interfaces:**
- Consumes: `computeDailyRecoveryEmas` (Task 2).
- Produces: `macroRegime.getRecoveryLevels() → RecoveryLevels`:
  - `ema200h` = `emas.h200` when `config.macroEnabled !== false`, `!isStale()` and `h200 > 0`, else `null`;
  - `ema20d` and `ema50d` from `computeDailyRecoveryEmas(longTermStore.getCandles())` when the store exists and `isLongTermFresh()`, else `null`;
  - `asOf` = `lastUpdate || null`.

  Cache the daily pair by candle-array reference. The store replaces its array on every load, trim and refresh, so a reference change means new candles. Do not compute the daily EMAs in `update()`. Do not use `emas.d20`.

- [ ] **Step 1: Write the failing tests** (use product id `'RCV-USDC'` so no other test shares the disk cache)

```js
describe('getRecoveryLevels', () => {
  const restored = (lastUpdate) => ({ mode: 'RANGING', score: 0, emas: { h21: 1, h50: 1, h200: 56500, d20: 1 }, lastUpdate });

  it('reports the restored 200h EMA while fresh and null once stale', () => {
    const regime = createMacroRegime('test', defaultConfig({ longTermBiasEnabled: false }), createMockAdapter(), 'RCV-USDC');
    regime.restoreState(restored(Date.now()));
    const fresh = regime.getRecoveryLevels();
    assert.deepEqual({ ema200h: fresh.ema200h, ema20d: fresh.ema20d, ema50d: fresh.ema50d }, { ema200h: 56500, ema20d: null, ema50d: null });
    regime.restoreState(restored(Date.now() - 7 * 3600_000));
    assert.equal(regime.getRecoveryLevels().ema200h, null);
  });

  it('reports nothing with macro disabled', () => {
    const regime = createMacroRegime('test', defaultConfig({ macroEnabled: false, longTermBiasEnabled: false }), createMockAdapter(), 'RCV-USDC');
    regime.restoreState(restored(Date.now()));
    assert.equal(regime.getRecoveryLevels().ema200h, null);
  });

  it('computes the daily EMAs from the long-term store, today included', async () => {
    // Build 60 daily candles ending today in the shape tests/long-term-candle-store.test.js uses.
    const daily = /* 60 candles, close 50_000 + i * 100, last timestamp today */;
    const regime = createMacroRegime('test', defaultConfig(), createMockAdapter({ dailyCandles: daily }), 'RCV-USDC');
    regime.start();
    try {
      // Poll up to 2s for the store's first refresh.
      const levels = /* await until regime.getRecoveryLevels().ema50d !== null */;
      assert.equal(levels.ema20d, calculateEMA(daily, 20));
      assert.equal(levels.ema50d, calculateEMA(daily, 50));
    } finally { regime.stop(); }
  });
});
```

The two `/* */` placeholders are the only places where the implementer writes the fixture builder and the poll helper.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test -- tests/macro-regime.test.js --test-name-pattern="getRecoveryLevels"`
Expected: FAIL with "regime.getRecoveryLevels is not a function".

- [ ] **Step 3: Implement `getRecoveryLevels`** as specified in Interfaces.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npm test -- tests/macro-regime.test.js && npm run typecheck`
Expected: PASS; typecheck exits 0.

- [ ] **Step 5: Commit**

```bash
git add src/macro-regime.js tests/macro-regime.test.js
git commit -m "feat(recovery): expose 200h/20d/50d recovery levels from the macro regime"
```

---

### Task 4: Recovery precedence in `planBodyTp`, persistence, startup reprice exemption

**Files:**
- Modify: `src/regime-tp-placement.js`: `planBodyTp` (lines ~145-231), the `BodyTpPlan` typedef, `adoptTpOrder` (~332)
- Modify: `src/celestial-hierarchy.js`: `CelestialBody` typedef (~32-50) gains `@property {import('./recovery-targets').RecoveryState} [recovery]`
- Modify: `src/regime-startup-recovery.js`: the `overpriced` test in `repriceStartupBodyTakeProfits` (~718)
- Test: `tests/regime-tp-placement.test.js`, `tests/startup-tp-reprice.test.js`

**Interfaces:**
- Consumes: `planRecoveryTp` and `expectedRecoveryLevels` (Task 2); `getMacroRegime()?.getRecoveryLevels()` (Task 3).
- Produces: a successful `BodyTpPlan` carries `recovery: RecoveryState` only when the recovery branch priced it. Otherwise the plan has no `recovery` key. `placeBodyTp` writes `body.recovery = plan.recovery` inside `adoptTpOrder`, so only when the exchange accepted the order.

**Branch (precedence 3, between `manualTpPct` and `mergeMaxTpPct`):**
1. Active only when `config.recoveryTargetsEnabled === true && !isDryRun`.
2. Floor: `planBodyTp(body, { overrideTpPct: 0 })`. If that plan has `skip`, the branch is not taken.
3. Call `planRecoveryTp({ recovery: body.recovery, avgPrice: body.avgPrice, lastPrice: getMarketState().lastPrice, levels: getMacroRegime()?.getRecoveryLevels() ?? null, expected: expectedRecoveryLevels(config), floor: floorPlan.tpPrice, strandedPct: config.recoveryStrandedPct ?? 10, now: Date.now() })`. If it returns `null`, fall through to the merge cap and markup.
4. Otherwise `finalTpPct = Math.max((result.targetPrice / body.avgPrice - 1) * 100, minTpPct)`. Do not apply `effectiveMax`. Rounding and the bump loop run unchanged.

**Startup:** `overpriced = body.manualTpPct == null && !body.recovery && currentTpPct > bEffectiveMax * 1.01`.

- [ ] **Step 1: Write the failing tests** in `tests/regime-tp-placement.test.js`, using the file's `make()` harness. It uses holdbackRatio 0.5, feeRate 0.001, tpMaxPercent 5 and lastPrice 100, so the satellite floor is ≈ 100.42.

```js
describe('recovery targets in planBodyTp', () => {
  const LEVELS = { ema200h: 103, ema20d: 104, ema50d: 120, asOf: 1 };
  const withLevels = (levels = LEVELS) => ({ getMacroRegime: () => ({ getRecoveryLevels: () => levels }) });
  const body = (over = {}) => ({ id: 'body-r', tier: 'satellite', assetQty: 1, costBasis: 100, avgPrice: 100,
    tpOrderId: null, tpPrice: 0, assetOnOrder: 0, buyOrders: [], sourceOrderIds: [], ...over });
  const rec = (over = {}) => ({ source: 'ema20d', targetPrice: 112, strandedAt: 1, updatedAt: 1, ...over });
  const on = (h) => { h.config.recoveryTargetsEnabled = true; h.config.recoveryStrandedPct = 10; h.live.marketState.lastPrice = 85; return h; };

  it('leaves plans byte-identical with the setting off', () => {
    const h = make(withLevels());
    h.live.marketState.lastPrice = 85;
    const baseline = h.api.planBodyTp(body());
    const plan = h.api.planBodyTp(body({ recovery: rec() }));
    assert.deepEqual(plan, baseline);
    assert.equal('recovery' in plan, false);
  });

  it('strands a body at the lowest level above its floor', () => {
    const plan = on(make(withLevels())).api.planBodyTp(body());
    assert.equal(plan.tpPrice, 103);
    assert.deepEqual({ ...plan.recovery, strandedAt: 0, updatedAt: 0 }, { source: 'ema200h', targetPrice: 103, strandedAt: 0, updatedAt: 0 });
  });

  it('ignores the tier max TP', () => {
    const plan = on(make(withLevels({ ema200h: 99, ema20d: 112, ema50d: 130 }))).api.planBodyTp(body());
    assert.equal(plan.tpPrice, 112);
  });

  it('lets a manual target win', () => {
    const plan = on(make(withLevels())).api.planBodyTp(body({ manualTpPct: 2, recovery: rec() }));
    assert.equal(plan.tpPrice, 102);
    assert.equal('recovery' in plan, false);
  });

  it('beats the merge cap', () => {
    assert.equal(on(make(withLevels())).api.planBodyTp(body({ recovery: rec() }), { mergeMaxTpPct: 1 }).tpPrice, 112);
  });

  it('never prices below the floor', () => {
    const h = on(make(withLevels()));
    const floor = h.api.planBodyTp(body(), { overrideTpPct: 0 }).tpPrice;
    const plan = h.api.planBodyTp(body({ recovery: rec({ source: 'ema200h', targetPrice: 100.05 }) }));
    assert.equal(plan.tpPrice, floor);
    assert.equal(plan.recovery.source, 'floor');
  });

  it('keeps a stranded target on a re-place with no fresh levels', () => {
    const plan = on(make(withLevels({ ema200h: null, ema20d: null, ema50d: null }))).api.planBodyTp(body({ recovery: rec() }));
    assert.equal(plan.tpPrice, 112);
  });

  it('does not strand with an expected level missing, without a price, or in dry-run', () => {
    const missing = on(make(withLevels({ ...LEVELS, ema20d: null })));
    assert.equal('recovery' in missing.api.planBodyTp(body()), false);
    missing.config.longTermBiasEnabled = false;
    assert.equal(missing.api.planBodyTp(body()).recovery.source, 'ema200h');
    const noPrice = on(make(withLevels()));
    noPrice.live.marketState.lastPrice = 0;
    assert.equal('recovery' in noPrice.api.planBodyTp(body()), false);
    assert.equal('recovery' in on(make({ ...withLevels(), isDryRun: true })).api.planBodyTp(body()), false);
  });

  it('recomputes a reshape without rising above its cap', () => {
    const pending = rec({ source: 'ema50d', targetPrice: 110, reshapePending: true });
    const lower = on(make(withLevels({ ema200h: 99, ema20d: 104, ema50d: 115 }))).api.planBodyTp(body({ recovery: pending }));
    assert.equal(lower.tpPrice, 104);
    assert.equal(lower.recovery.source, 'ema20d');
    assert.equal('reshapePending' in lower.recovery, false);
    const capped = on(make(withLevels({ ema200h: 99, ema20d: 99.5, ema50d: 115 }))).api.planBodyTp(body({ recovery: pending }));
    assert.equal(capped.tpPrice, 110);
    const waiting = on(make(withLevels({ ema200h: 103, ema20d: null, ema50d: null }))).api.planBodyTp(body({ recovery: pending }));
    assert.equal(waiting.tpPrice, 110);
    assert.equal(waiting.recovery.reshapePending, true);
  });

  it('persists the recovery state only when the exchange accepts the TP', async () => {
    const h = on(make(withLevels()));
    const accepted = body();
    h.positionState.celestialBodies = [accepted];
    assert.equal(await h.api.placeBodyTp(accepted), true);
    assert.equal(accepted.recovery.source, 'ema200h');
    assert.equal(accepted.tpPrice, 103);
    const rejected = body({ id: 'body-x' });
    h.positionState.celestialBodies.push(rejected);
    h.live.orderExecutor.placeBodyTpOrder = async () => ({ success: false, error: 'rejected' });
    assert.equal(await h.api.placeBodyTp(rejected), false);
    assert.equal('recovery' in rejected, false);
  });
});
```

Also add the startup exemption to `tests/startup-tp-reprice.test.js`. Use the setup of "cancels and re-places the TP at the grown assetQty, reapplies manualTpPct, and clears the flag". Set `needsTpReprice: false` and no `manualTpPct`. Put the saved TP 40% above `avgPrice` (over `tpMaxPercent × tier tpMaxScale × 1.01`) and set `recovery: { source: 'ema50d', targetPrice: <that TP>, strandedAt: 1, updatedAt: 1 }`. Save the config with `recoveryTargetsEnabled: true`, so Task 7's turn-off conversion does not apply. Leave `macroEnabled` off, so no live macro feed starts in the harness; the engine does not re-check that pairing (only config saves do).
- Test `'startup reprice leaves a stranded body's TP alone'`: no cancel is issued, and the body keeps its `tpOrderId`.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test -- tests/regime-tp-placement.test.js tests/startup-tp-reprice.test.js`
Expected: the new tests FAIL (plans carry no `recovery`, and startup cancels the stranded TP).

- [ ] **Step 3: Implement the branch, the typedefs, the `adoptTpOrder` write and the startup condition** as specified.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npm test -- tests/regime-tp-placement.test.js tests/startup-tp-reprice.test.js && npm run typecheck`
Expected: PASS, with the existing exported-keys test unchanged; typecheck exits 0.

- [ ] **Step 5: Commit**

```bash
git add src/regime-tp-placement.js src/celestial-hierarchy.js src/regime-startup-recovery.js tests/regime-tp-placement.test.js tests/startup-tp-reprice.test.js
git commit -m "feat(recovery): price stranded bodies at recovery targets in planBodyTp"
```

---

### Task 5: Reshapes keep a stranded body stranded

**Files:**
- Modify: `src/regime-operator-actions.js`, in `_mergeBodyImpl`: compute the recovery before `celestialHierarchy.mergeBodies` (~327) and apply it after. Also `extendBodyLocked`, right after `mergeIntoBody` (~1031).
- Modify: `src/regime-buy-booking.js`: `commitBuyIntoBody` merge arm, right after `mergeIntoBody` (~385)
- Modify: `src/regime-fill-annotations.js`: orphan-buy merge, right after `mergeIntoBody` (~104)
- Modify: `src/manual-trade-import.js`: `extendPersistedBody`, right after `mergeIntoBody` (~899)
- Test: `tests/regime-operator-actions.test.js`, `tests/buy-merge-partial-guard.test.js`, `tests/manual-trade-import.test.js`

**Interfaces:**
- Consumes: `reshapeRecovery` and `markReshaped` (Task 2). The planner's pending branch (Task 4) then prices the re-placed TP.
- In `_mergeBodyImpl`:
  - before the merge: `const reshaped = reshapeRecovery([source.recovery, target.recovery], Date.now())`;
  - after it: if `merged.manualTpPct != null`, `delete merged.recovery`; else if `reshaped`, `merged.recovery = reshaped`.

  The existing `_maxTpPct` line stays; `planBodyTp` ranks recovery above it.
- Each fold-in site calls `markReshaped(body, Date.now())` on the grown body, before any TP placement. The orphan-annotation site has no test harness: it is covered by Task 2's `markReshaped` test and by review.

- [ ] **Step 1: Write the failing tests**
  - `tests/regime-operator-actions.test.js`, using the harness setup of the existing merge tests (for example, "Collapse All holds the merge lock once…"):
    - `'a roll-up involving a stranded body keeps the result stranded at no more than the higher target'`: the source has `recovery {source:'ema200h', targetPrice:56500, strandedAt:10, updatedAt:10}` and the target has `recovery {source:'ema50d', targetPrice:66400, strandedAt:5, updatedAt:5}`. After `manualMergeBody(source.id, { targetId: target.id })`, the merged body's `recovery` (with `updatedAt` normalized) deep-equals `{source:'ema50d', targetPrice:66400, strandedAt:5, reshapePending:true}`.
    - `'a roll-up into a manual target stays manual with no recovery'`: the target has `manualTpPct: 12` and the source is stranded. Result: `merged.manualTpPct === 12` and `'recovery' in merged === false`.
    - `'a roll-up of working bodies adds no recovery state'`: `'recovery' in merged === false`.
    - `'extendBody marks a stranded body reshapePending and keeps its cap'`: after a successful extend, `body.recovery.reshapePending === true` and `body.recovery.targetPrice === 56500`.
  - `tests/buy-merge-partial-guard.test.js`, using the engine setup of its existing merge tests with an unfilled target TP so the buy folds in:
    - `'a buy folded into a stranded body keeps it stranded at its cap'`: set `eng._getConfig().recoveryTargetsEnabled = true`. The target has `avgPrice 64577` and `recovery {source:'ema50d', targetPrice:66400, …}`. With no macro the levels are missing, so the re-placed TP goes out at 66400 and `body.recovery.reshapePending === true`.
  - `tests/manual-trade-import.test.js`, using its existing `extendPersistedBody` setup:
    - `'extendPersistedBody marks a stranded saved body reshapePending'`.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test -- tests/regime-operator-actions.test.js tests/buy-merge-partial-guard.test.js tests/manual-trade-import.test.js`
Expected: the new tests FAIL (no `reshapePending`; the merged source's recovery is dropped).

- [ ] **Step 3: Add the hooks** at the five sites listed under Files.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npm test -- tests/regime-operator-actions.test.js tests/buy-merge-partial-guard.test.js tests/manual-trade-import.test.js tests/merge-fill-concurrency.test.js && npm run typecheck`
Expected: PASS; typecheck exits 0.

- [ ] **Step 5: Commit**

```bash
git add src/regime-operator-actions.js src/regime-buy-booking.js src/regime-fill-annotations.js src/manual-trade-import.js tests/regime-operator-actions.test.js tests/buy-merge-partial-guard.test.js tests/manual-trade-import.test.js
git commit -m "feat(recovery): keep stranded bodies stranded through merges and fold-ins"
```

---

### Task 6: The recovery pass and its engine wiring

**Files:**
- Create: `src/regime-recovery-pass.js`
- Modify: `src/regime-engine.js`:
  - `let lastMetricsFetchFailed = false;`, set from `fetchFailed` in `updateMetrics` (~1693-1704);
  - build the pass right after the `createOperatorActions(...)` destructure (~2885);
  - `reconcileThenEnsureTp` (~2145);
  - four `_test` hooks.
- Modify: `shared/notification-events.mjs` (two Trading entries)
- Test: `tests/regime-recovery-pass.test.js` (unit), `tests/recovery-pass-engine.test.js` (integration)

**Interfaces:**
- Consumes: `decideRecoveryAction`, `pickCollapseGroup`, `anyLevel` and `expectedRecoveryLevels` (Task 2); `planBodyTp`, `placeBodyTp` and `cancelBodyTpForReplace` (existing); `manualMergeBody` (existing; re-enters a held merge lock).
- Produces:

```js
/**
 * @param {{
 *   core: import('./regime-engine-context').RegimeEngineCore,
 *   planBodyTp: ReturnType<typeof import('./regime-tp-placement').createTpPlacement>['planBodyTp'],
 *   getMacroRegime: () => ({ getRecoveryLevels: () => import('./recovery-targets').RecoveryLevels } | null),
 *   getMarketState: () => { lastPrice: number },
 *   tpPlacementInFlight: Set<string>,
 *   manualMergeBody: (bodyId: string, opts: {targetId?: string, label?: string}) => Promise<{success: boolean, message: string}>,
 *   getIsRunning: () => boolean,
 *   isSafeMode: () => boolean,
 *   didLastMetricsFetchFail: () => boolean,
 *   now?: () => number,
 * }} deps
 * @returns {{ runRecoveryPass: () => Promise<RecoveryPassResult>, getCollapseRetryAfter: () => number }}
 */
const createRecoveryPass = (deps) => { /* … */ };
// RecoveryPassResult: { skipped?: 'disabled'|'dry-run'|'not-running'|'in-flight'|'busy'|'safe-mode'|'metrics-fetch-failed'|'no-levels'|'no-price',
//                      adopted: string[], retargeted: string[], collapsed: {source, targetId, mergeIds} | null }
```

**Pass algorithm (spec §5.4, §5.5, §5.10):**
1. Guards, in order, each returning `{skipped}` with empty results:
   - setting off: `'disabled'`
   - `core.isDryRun`: `'dry-run'`
   - `!getIsRunning()`: `'not-running'`
   - a pass in flight: `'in-flight'`
   - `engineLocks.isMutatingPosition()`: `'busy'`
   - `isSafeMode()`: `'safe-mode'`
   - `didLastMetricsFetchFail()`: `'metrics-fetch-failed'`
   - `!anyLevel(levels)`: `'no-levels'`
   - `!(lastPrice > 0)`: `'no-price'`
2. **Re-place phase**, under `engineLocks.withReconcileLock(async () => …)`. A busy lock returns `undefined`; report that as `{skipped: 'busy'}`. Use the reconcile lock, not the merge lock: it blocks merges but lets fills proceed, and the reconcile pass already re-places TPs under it.
   - Eligible bodies are, in array order: no `manualTpPct`; `tpOrderId` set and `tpPrice > 0`; not `orphanGate.blocks(id)`; not in `tpPlacementInFlight`; and not `pendingTpCancelExecution?.orderId === tpOrderId`.
   - For each eligible body:
     - get the floor from `planBodyTp(body, { overrideTpPct: 0 })` (skip the body if that plan has `skip`);
     - call `decideRecoveryAction({..., restingTpPrice: body.tpPrice, strandedPct: config.recoveryStrandedPct ?? 10, retargetPct: config.recoveryRetargetPct ?? 1.5})`.
   - `adopt`: set `body.recovery`.
   - `replace`: when `action.recovery` is non-null, set `body.recovery` first. Then `cancelBodyTpForReplace(body, 'Recovery retarget')`. Only on `'cancelled'`, `placeBodyTp(body)`. Any other outcome is left to its existing handling.
   - After the loop, call `saveLiveState()` if anything changed.
3. **Collapse phase.** Skip while `now() < collapseRetryAfter`. Apply the runtime filters from step 2, then `pickCollapseGroup`. Run under `engineLocks.withMergeLock(async () => { ran = true; … })`:
   - Look up each member's TP with `lookupOrNull('getOrder', tpOrderId, getAdapter().getOrder(tpOrderId))`. Drop members whose lookup is null or shows `filledSize > 0`, then re-pick among the remaining members.
   - Call `manualMergeBody(id, { targetId, label: 'Auto-collapse' })` for each `mergeId` in order.
   - On the first failure: `collapseRetryAfter = now() + 300_000`, log a warning, and stop.
   - If `ran` stays false (lock busy), set no backoff.
4. **Events:**
   - `tradeEvents.emitTradeEvent('body_recovery_target', exchange, message, { bodyId, tier, source, fromPrice, toPrice, kind: 'adopt'|'retarget' })` for each adopt and successful re-place;
   - `'body_auto_collapse'` with `{ count, source, targetBodyId, tpPrice }` after a fully successful group.

   Message text uses `RECOVERY_SOURCE_LABELS`.

**Catalog entries** (exact): `{ key: 'body_recovery_target', label: 'Recovery Target', group: 'Trading', emoji: '🧭', defaultEnabled: false }` and `{ key: 'body_auto_collapse', label: 'Auto-collapse', group: 'Trading', emoji: '🧲', defaultEnabled: true }`. Retargets can happen several times a day, so they stay out of default notifications.

**Engine wiring:**
- `createRecoveryPass({ core, planBodyTp, getMacroRegime: () => macroRegime, getMarketState: () => marketState, tpPlacementInFlight, manualMergeBody, getIsRunning: () => isRunning, isSafeMode: () => healthMonitor.getState().mode === 'SAFE', didLastMetricsFetchFail: () => lastMetricsFetchFailed })`.
- In `reconcileThenEnsureTp`, after `await ensureTakeProfitPlaced();`, add `if (!isRunning) return;`, then `await runRecoveryPass()`, catching and logging `❌ [${exchange}] Recovery pass failed: …`.
- `_test` gains:
  - `setMacroRegime: (v) => { macroRegime = v; }`
  - `reconcileThenEnsureTp: () => reconcileThenEnsureTp()`
  - `runRecoveryPass: () => runRecoveryPass()`
  - `setLastMetricsFetchFailed: (v) => { lastMetricsFetchFailed = v; }`

- [ ] **Step 1: Write the failing unit tests** in `tests/regime-recovery-pass.test.js`:
  - Build a `make({ bodies, levels, lastPrice, floors, over })` factory around `createRecoveryPass` with spy fakes:
    - config `{ recoveryTargetsEnabled: true, recoveryStrandedPct: 10, recoveryRetargetPct: 1.5 }`;
    - `engineLocks` `{ isMutatingPosition: () => false, withReconcileLock: (fn) => fn(), withMergeLock: (fn) => fn() }`;
    - `orphanGate.blocks → false`;
    - `getAdapter().getOrder → { filledSize: 0 }`;
    - `lookupOrNull: (_n, _id, p) => p`;
    - `cancelBodyTpForReplace → 'cancelled'`;
    - `placeBodyTp → true`;
    - `planBodyTp: (body) => ({ tpPrice: floors[body.id] })`;
    - `now: () => clock.t` with `clock.t = 1_000_000`.
  - Levels: `{ ema200h: 56500, ema20d: 58700, ema50d: 66400, asOf: 1 }`; lastPrice 44000.

```js
it('adopts a newly stranded sell within the step without touching the order', async () => {
  // planet: avgPrice 51405, tpOrderId 'tp-p', tpPrice 57000, costBasis 5140.5; floor 51600
  // → result.adopted deepEquals ['planet']; cancel not called;
  //   planet.recovery deepEquals { source: 'ema200h', targetPrice: 57000, strandedAt: 1_000_000, updatedAt: 1_000_000 }
});
it('cancels and re-places a newly stranded sell far from its target', async () => {
  // satellite: avgPrice 49675, tpPrice 50900; floor 49900
  // → cancel called once with (satellite, 'Recovery retarget'); placeBodyTp called once; result.retargeted deepEquals ['satellite']
});
it('lowers a tracked target past the step, never below the floor', async () => {
  // recovery { source:'ema200h', targetPrice:56500 }, tpPrice 56500, floor 51600
  // levels.ema200h 55000 → body.recovery.targetPrice === 55000 when cancel is called
  // levels.ema200h 50000 → body.recovery deepEquals {..., source:'floor', targetPrice:51600}
});
it('leaves a tracked target alone inside the step', async () => {
  // levels.ema200h 55700 → no cancel, no place, result.retargeted deepEquals []
});
it('does nothing when busy, in SAFE mode, after a failed metrics fetch, without levels or without a price', async () => {
  // table: isMutatingPosition true → 'busy'; isSafeMode true → 'safe-mode'; didLastMetricsFetchFail true → 'metrics-fetch-failed';
  // levels all null → 'no-levels'; lastPrice 0 → 'no-price'; setting off → 'disabled'; isDryRun → 'dry-run'
  // each: result.skipped equals the reason; cancel, place and merge never called
});
it('skips gated, in-flight and pending-cancel bodies', async () => {
  // three otherwise-strandable bodies: orphanGate blocks 'g'; tpPlacementInFlight has 'f';
  // 'p' has pendingTpCancelExecution { orderId: its tpOrderId } → none gets recovery, no calls
});
it('merges a same-source group of three into the largest, smallest first', async () => {
  // a/b/c source 'ema200h', costBasis 100/900/300, tpPrice === recovery.targetPrice so nothing re-targets;
  // d source 'ema50d' → manualMergeBody calls deepEqual
  // [['a', { targetId: 'b', label: 'Auto-collapse' }], ['c', { targetId: 'b', label: 'Auto-collapse' }]]
  // and result.collapsed deepEquals { source: 'ema200h', targetId: 'b', mergeIds: ['a', 'c'] }
});
it('drops a member whose TP is partially filled', async () => {
  // getOrder returns filledSize 0.001 for c's TP → only ['a', { targetId: 'b', … }] is merged
});
it('backs off five minutes after a failed merge', async () => {
  // manualMergeBody → { success: false, message: 'x' } → getCollapseRetryAfter() === 1_300_000;
  // clock.t = 1_100_000 → no merge call; clock.t = 1_300_001 → merge called again
});
it('does not back off when the merge lock is busy', async () => {
  // withMergeLock: async () => ({ success: false, message: 'busy' }) (fn never runs) → getCollapseRetryAfter() === 0
});
it('waits on a pending reshape until every expected level is available', async () => {
  // recovery { source:'ema50d', targetPrice:66400, reshapePending:true }, levels.ema20d null → no calls
});
```

  Integration tests in `tests/recovery-pass-engine.test.js`: copy the isolated-data, `makeAdapter`, `makeExecutor` and `makeEngine` harness from `tests/merge-fill-concurrency.test.js` with a fresh `TEST_PAIR`. Set `eng._getConfig().macroEnabled = true` and `recoveryTargetsEnabled = true`. Call `eng._test.setMacroRegime({ getRecoveryLevels: () => LEVELS, stop: () => {}, updateConfig: () => {} })` and set `eng._getMarketState().lastPrice = 44000`.
  - `'the reconcile tick runs the recovery pass after the TP safety net'`: body `makeBody('planet', 51405, 0.01, 'tp-old')`, whose resting TP is avg × 1.01. After `await eng._test.reconcileThenEnsureTp()`:
    - the executor's `cancelBodyTpOrder` was called for `planet`;
    - `placeBodyTpOrder` was called with `tpPrice` 56500;
    - `planet.recovery.source === 'ema200h'`.
  - `'stranded state survives a save and reload'`: set `recovery` on a body, call `eng._test.saveLiveStateGuarded('test')`, then `delete` it in memory. After `eng._test.reloadStateFromDisk() === true`, the reloaded body's `recovery` deep-equals the original.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test -- tests/regime-recovery-pass.test.js tests/recovery-pass-engine.test.js`
Expected: FAIL with "Cannot find module '../src/regime-recovery-pass'".

- [ ] **Step 3: Implement the module, the catalog entries and the engine wiring** as specified.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npm test -- tests/regime-recovery-pass.test.js tests/recovery-pass-engine.test.js tests/notification-events-catalog.test.js tests/merge-fill-concurrency.test.js && npm run typecheck`
Expected: PASS; typecheck exits 0.

- [ ] **Step 5: Commit**

```bash
git add src/regime-recovery-pass.js src/regime-engine.js shared/notification-events.mjs tests/regime-recovery-pass.test.js tests/recovery-pass-engine.test.js
git commit -m "feat(recovery): run the recovery pass after each reconcile tick"
```

---

### Task 7: Manual targets, "back to auto", and turning the setting off

**Files:**
- Modify: `src/regime-operator-actions.js`:
  - `setBodyTpPercent` (~499): clear `recovery`, and restore it on failure;
  - new `clearBodyManualTp`, added to the returned object.
- Modify: `src/regime-engine.js`:
  - destructure and expose `clearBodyManualTp`;
  - `updateConfig` runs the turn-off conversion.
- Modify: `src/regime-startup-recovery.js`: conversion right after a successful `loadLiveState()` (~1326)
- Modify: `src/ipc/ipc-protocol.js` (`REGIME_CLEAR_BODY_TP: 'regime:clear-body-tp'`), `src/ipc/regime-ipc-handlers.js`, `src/routes/regime-routes.js`
- Test: `tests/regime-operator-actions.test.js`, `tests/regime-ipc-handlers.test.js`, `tests/regime-routes-control.test.js`, `tests/ipc-channel-classification.test.js`, `tests/recovery-pass-engine.test.js`, `tests/startup-tp-reprice.test.js`

**Interfaces:**
- Consumes: `handBackRecoveryBodies` (Task 2).
- Produces:
  - engine method `clearBodyManualTp(bodyId: string) → Promise<{success: boolean, message: string, status?: Object}>`;
  - IPC channel `REGIME_CLEAR_BODY_TP`;
  - route `POST /api/:exchange/regime/clear-body-tp` with body `{ bodyId }`. Task 9 calls it as `post('clear-body-tp', { bodyId })`.
- `setBodyTpPercent`: next to its `manualTpPct` save and restore, keep `prevRecovery = body.recovery` and `delete body.recovery` before placing. On failure, put it back. (`setBodyTpPrice` delegates, so it is covered.)
- `clearBodyManualTp` mirrors `setBodyTpPercent`, step for step:
  1. Guards: the engine is running; the body id is valid; the body exists; it is not gated. A body without `manualTpPct` gets `{ success: false, message: 'Body … has no manual target' }`.
  2. Cancel with `cancelBodyTpForReplace(body, 'Back to auto')`, using the same failure mapping. Extract the existing reason map into a helper shared by both actions.
  3. `delete body.manualTpPct`, then `placeBodyTp(body)`. On failure, restore `manualTpPct` and return `{ success: false, message: 'Could not place an automatic TP — the manual target is kept', status }`.
  4. On success: log, `saveLiveState()`, emit a status update, and return `{ success: true, message: 'TP for body … is automatic again at $…', status }`.
- Turn-off conversion:
  - **In `updateConfig`:** after `Object.assign(config, updates)`, when `config.recoveryTargetsEnabled !== true`, run `handBackRecoveryBodies(positionState.celestialBodies || [])`. If it converted any, log `Recovery Targets off: N stranded bodies keep their sells as manual targets` and save (live: `saveLiveState()`, dry-run: `saveDryRunState()`).
  - **At startup:** when `hasSavedState && config.recoveryTargetsEnabled !== true`, run the same conversion and log line. The repricing pass comes later, so a converted body is treated as manual.
- Route: `proxyRegime(IPC_CHANNELS.REGIME_CLEAR_BODY_TP, { timeoutMs: BODY_TP_REPLACE_TIMEOUT_MS, payload: (req) => { const bodyId = trimBodyId(req.body?.bodyId); return bodyId ? { bodyId } : rejectRequest('bodyId is required'); } })`.
- Handler: `onRunningEngine(IPC_CHANNELS.REGIME_CLEAR_BODY_TP, (engine, payload) => engine.clearBodyManualTp(payload.bodyId))`.

- [ ] **Step 1: Write the failing tests**
  - `tests/regime-operator-actions.test.js`:
    - add `'clearBodyManualTp'` to the exposed-keys list;
    - `'clearBodyManualTp removes the manual target, cancels with Back to auto, and re-places'`: a body with `manualTpPct 12` and `tpOrderId 'tp-1'`. Result: `success === true`, `'manualTpPct' in body === false`, the cancel spy saw `'Back to auto'`, and `placeBodyTp` ran once;
    - `'clearBodyManualTp refuses a body without a manual target'`: `success === false`, message matches `/no manual target/`;
    - `'clearBodyManualTp keeps the manual target when the re-place fails'`: with `placeBodyTp → false`, `body.manualTpPct === 12` and `success === false`;
    - `'setBodyTpPercent clears recovery'`: after success, `'recovery' in body === false`;
    - `'setBodyTpPercent restores recovery when the placement fails'`: with `placeBodyTp → false`, `body.recovery` deep-equals the original and `manualTpPct` is absent.
  - `tests/regime-ipc-handlers.test.js`: add the case `{ channel: IPC_CHANNELS.REGIME_CLEAR_BODY_TP, method: 'clearBodyManualTp', payload: { bodyId: 'body-1' }, args: ['body-1'], result: updated, reply: { ...updated, status } }`.
  - `tests/regime-routes-control.test.js`:
    - `'forwards clear-body-tp with a trimmed bodyId and a 60-second timeout'`: `bodyId: ' body-1 '` gives the IPC call `['regime:clear-body-tp', { bodyId: 'body-1' }, 'cryptocom', 'CRO_USD', 60_000]`;
    - `'rejects clear-body-tp without a bodyId'`: status 400, matching `/bodyId is required/`.
  - `tests/ipc-channel-classification.test.js`: add `'REGIME_CLEAR_BODY_TP'` to `MUTATING_CHANNELS`.
  - `tests/recovery-pass-engine.test.js`, test `'turning the setting off hands stranded bodies to the operator at their resting price'`:
    - body: avg 51405, `tpPrice 56500`, with `recovery`;
    - action: `eng.updateConfig({ recoveryTargetsEnabled: false })`;
    - expect: `Math.abs(body.manualTpPct - (56500 / 51405 - 1) * 100) < 1e-9`, `'recovery' in body === false`, and no executor cancel.
  - `tests/startup-tp-reprice.test.js`, test `'a stranded body saved while the setting is off starts as a manual target and keeps its TP'`:
    - setup: as in Task 4's exemption test, but save the config with `recoveryTargetsEnabled: false`;
    - expect: `manualTpPct` ≈ 40, no `recovery`, no cancel.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test -- tests/regime-operator-actions.test.js tests/regime-ipc-handlers.test.js tests/regime-routes-control.test.js tests/ipc-channel-classification.test.js tests/recovery-pass-engine.test.js tests/startup-tp-reprice.test.js`
Expected: the new tests FAIL.

- [ ] **Step 3: Implement the action, wiring and conversion** as specified.

- [ ] **Step 4: Run the tests to verify they pass**

Run: the Step 2 command, then `npm run typecheck`.
Expected: PASS; typecheck exits 0. If a test pins the engine's public API keys, add `clearBodyManualTp` there.

- [ ] **Step 5: Commit**

```bash
git add src/regime-operator-actions.js src/regime-engine.js src/regime-startup-recovery.js src/ipc/ipc-protocol.js src/ipc/regime-ipc-handlers.js src/routes/regime-routes.js tests/regime-operator-actions.test.js tests/regime-ipc-handlers.test.js tests/regime-routes-control.test.js tests/ipc-channel-classification.test.js tests/recovery-pass-engine.test.js tests/startup-tp-reprice.test.js
git commit -m "feat(recovery): back-to-auto action and hand-back when the setting turns off"
```

---

### Task 8: Status payload

**Files:**
- Modify: `src/celestial-hierarchy.js`: `buildCelestialPayload` (~565)
- Modify: `src/regime-engine-status.js`: the `macro` block (~158)
- Test: `tests/celestial-hierarchy.test.js`, `tests/regime-engine-status.test.js`

**Interfaces:**
- Produces, on each payload body:
  - `targetMode: 'manual'|'recovery'|'markup'`: `'manual'` when `manualTpPct != null`, else `'recovery'` when `recovery` is set, else `'markup'`;
  - `recovery: {source, targetPrice, strandedAt} | null` (no `updatedAt` or `reshapePending`).
- Produces `status.macro.recoveryLevels = macroRegime.getRecoveryLevels()`. Task 9 reads it.

- [ ] **Step 1: Write the failing tests**
  - `'buildCelestialPayload reports each body's target mode'`, three bodies:
    - manual (`manualTpPct: 12`) gives `targetMode 'manual'` and `recovery null`;
    - stranded gives `'recovery'` and `{ source: 'ema200h', targetPrice: 56500, strandedAt: 10 }`;
    - plain gives `'markup'` and `null`.
  - `'status macro carries the recovery levels'`: with the file's status harness and a fake `macroRegime` that adds `getRecoveryLevels: () => ({ ema200h: 1, ema20d: 2, ema50d: 3, asOf: 4 })`, `status.macro.recoveryLevels` deep-equals that object.

  Update any existing deep-equal on payload bodies to include the two new keys.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test -- tests/celestial-hierarchy.test.js tests/regime-engine-status.test.js`
Expected: the new tests FAIL.

- [ ] **Step 3: Implement both fields.**

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npm test -- tests/celestial-hierarchy.test.js tests/regime-engine-status.test.js && npm run typecheck`
Expected: PASS; typecheck exits 0.

- [ ] **Step 5: Commit**

```bash
git add src/celestial-hierarchy.js src/regime-engine-status.js tests/celestial-hierarchy.test.js tests/regime-engine-status.test.js
git commit -m "feat(recovery): report target mode and recovery levels in status"
```

---

### Task 9: Dashboard and settings UI

**Files:**
- Create: `admin/src/components/regime/TargetModeBadge.jsx`
- Modify: `admin/src/components/regime/OpenOrdersTable.jsx`:
  - render `<TargetModeBadge body={bodyLookup.get(order.orderId)} />` beside the body-TP price (~201-205);
  - add `targetMode: bd.targetMode` to the `setTpEditModal(...)` state (~65).
- Modify: `admin/src/components/regime/TpEditDialog.jsx`: new prop `onClearManual`
- Modify: `admin/src/components/regime/useRegimeDashboardActions.js`: `handleClearManualTp`, returned with the other handlers
- Modify: `admin/src/components/RegimeDashboard.jsx`:
  - pass `onClearManual={handleClearManualTp}` to `TpEditDialog`;
  - pass `recoveryTargetsEnabled={macroConfig?.recoveryTargetsEnabled === true}` to `CollapseAllConfirmation`.
- Modify: `admin/src/components/regime/RegimeActionConfirmations.jsx` (`CollapseAllConfirmation` copy, new prop)
- Modify: `admin/src/components/regime/MacroRegimePanel.jsx` (recovery levels block)
- Modify: `admin/src/components/regime/deriveDashboardStatus.js` (`macroConfig.recoveryTargetsEnabled`)
- Modify: `admin/src/components/config/RegimeConfigCards.jsx`: `TakeProfitCard` renders `fields('recovery')`, plus `fields('recoveryTuning')` when `fv('recoveryTargetsEnabled') === true`, in a bordered block below the existing copy
- Test: `admin/tests/recovery-targets-ui.test.jsx` (new), `admin/tests/regime-status-freshness.test.jsx`

**Interfaces:**
- Consumes: `RECOVERY_SOURCE_LABELS` (Task 2), the payload fields (Task 8), and the route (Task 7).
- `TargetModeBadge({ body })`:
  - recovery: renders `RECOVERY_SOURCE_LABELS[body.recovery.source]` with title `Recovery target: <label>`;
  - manual: renders `Manual` with title `Target set by hand`;
  - markup or no body: renders `null`.
- `handleClearManualTp()`: `post('clear-body-tp', { bodyId: tpEditModal.bodyId })`, with the same busy flag (`settingTp`), error, toast and refresh handling as `handleSetTp`. The toast title on failure is `Use automatic target failed`.

**Copy (exact):**
- Dialog button: `Use automatic target`. It shows only when `tp.targetMode === 'manual'`. The helper line under it reads `Hands this sell back to the engine.`
- Collapse All paragraph when enabled: `Aborts if any TP has a partial fill. A combined body far below cost gets a recovery target from the moving averages instead, never below a profit. Otherwise the final TP% is capped at the highest body's pre-merge TP%, so the combined sell price can only move down.` When disabled, the paragraph is unchanged.
- Macro panel block, shown only when `config.recoveryTargetsEnabled` is true:
  - heading `Recovery levels`;
  - rows `200h EMA`, `20d EMA`, `50d EMA` from `m.recoveryLevels`, formatted with `formatPrice`, or `—` when `null`.

- [ ] **Step 1: Write the failing tests** in `admin/tests/recovery-targets-ui.test.jsx`:

```jsx
it.each([
  [{ targetMode: 'recovery', recovery: { source: 'ema200h' } }, '200h EMA'],
  [{ targetMode: 'recovery', recovery: { source: 'floor' } }, 'Min profit'],
  [{ targetMode: 'manual', recovery: null }, 'Manual'],
])('labels a body TP by its target mode', (body, text) => {
  render(<TargetModeBadge body={body} />)
  expect(screen.getByText(text)).toBeTruthy()
})
it('labels nothing for markup bodies', () => {
  const { container } = render(<TargetModeBadge body={{ targetMode: 'markup', recovery: null }} />)
  expect(container.textContent).toBe('')
})
it('offers Use automatic target only for a manual target', () => {
  const onClearManual = vi.fn()
  const tp = { bodyId: 'b1', bodyLabel: 'b1', mode: 'pct', inputValue: '12', priceValue: '57000', avgPrice: 51405, targetMode: 'manual' }
  const { rerender } = render(<TpEditDialog tp={tp} setTp={() => {}} busy={false} onSubmit={() => {}} onClearManual={onClearManual} />)
  fireEvent.click(screen.getByRole('button', { name: 'Use automatic target' }))
  expect(onClearManual).toHaveBeenCalledTimes(1)
  rerender(<TpEditDialog tp={{ ...tp, targetMode: 'recovery' }} setTp={() => {}} busy={false} onSubmit={() => {}} onClearManual={onClearManual} />)
  expect(screen.queryByRole('button', { name: 'Use automatic target' })).toBeNull()
})
it('shows recovery levels in the macro panel when the setting is on', () => {
  const macro = { mode: 'RANGING', stale: false, score: 0, recoveryLevels: { ema200h: 56500, ema20d: null, ema50d: 66400 } }
  const { rerender } = render(<MacroRegimePanel config={{ macroEnabled: true, recoveryTargetsEnabled: true }} macro={macro} />)
  expect(screen.getByText('Recovery levels')).toBeTruthy()
  expect(screen.getAllByText('—').length).toBeGreaterThan(0)
  rerender(<MacroRegimePanel config={{ macroEnabled: true, recoveryTargetsEnabled: false }} macro={macro} />)
  expect(screen.queryByText('Recovery levels')).toBeNull()
})
it('explains recovery targets in the Collapse All confirmation when enabled', () => {
  render(<CollapseAllConfirmation open busy={false} bodyCount={3} recoveryTargetsEnabled onClose={() => {}} onConfirm={() => {}} />)
  expect(screen.getByText(/gets a recovery target/)).toBeTruthy()
})
```

  In `admin/tests/regime-status-freshness.test.jsx`:
  - add `'POST /api/coinbase/regime/clear-body-tp?pair=BTC-USDC'` to the route list;
  - add `['TP back to auto', 'handleClearManualTp', []]` to the `it.each` table;
  - open the modal for that action the same way the `handleSetTp` rows do.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm run test:admin -- recovery-targets-ui regime-status-freshness`
Expected: FAIL (`TargetModeBadge` missing, no button, no levels block).

- [ ] **Step 3: Implement the components, the handler and the wiring** as specified.

- [ ] **Step 4: Run the tests and lint to verify they pass**

Run: `npm run test:admin && npm run lint:admin`
Expected: PASS; lint clean.

- [ ] **Step 5: Commit**

```bash
git add admin/src/components/regime/TargetModeBadge.jsx admin/src/components/regime/OpenOrdersTable.jsx admin/src/components/regime/TpEditDialog.jsx admin/src/components/regime/useRegimeDashboardActions.js admin/src/components/RegimeDashboard.jsx admin/src/components/regime/RegimeActionConfirmations.jsx admin/src/components/regime/MacroRegimePanel.jsx admin/src/components/regime/deriveDashboardStatus.js admin/src/components/config/RegimeConfigCards.jsx admin/tests/recovery-targets-ui.test.jsx admin/tests/regime-status-freshness.test.jsx
git commit -m "feat(recovery): dashboard labels, back-to-auto button, levels and settings"
```

---

### Task 10: Docs, changelog, full gate

**Files:**
- Create: `docs/recovery-targets.md`
- Modify: `CLAUDE.md` (the P&L Model sentence; a Reference Docs entry under "Strategy & tuning")
- Modify: `docs/pnl-architecture.md` (the matching Collapse All sentence: find it with `grep -n "Collapse All" docs/pnl-architecture.md`)
- Create: `.changelogs/next-recovery-targets.md` (format per `.changelogs/README.md`)

**Content:**
- `docs/recovery-targets.md` covers these engineering facts, one short section each, mirroring spec §5:
  - terms and the floor;
  - the stranding rule and its stickiness, plus the reshape rule with `reshapePending`;
  - levels and expected levels;
  - from-scratch, adopt and tracking rules;
  - auto-collapse;
  - `planBodyTp` precedence;
  - manual targets, back-to-auto, and the turn-off hand-back;
  - persistence (`body.recovery` shape);
  - settings;
  - pass wiring (after `ensureTakeProfitPlaced` in `reconcileThenEnsureTp`; reconcile lock for re-places; merge lock for collapses);
  - dry-run inertness;
  - events;
  - payload fields.

  It ends with the invariants: never below the floor; never touches manual bodies; targets only fall, except a from-scratch pick capped by the reshape rule; off means no behavior change.
- `CLAUDE.md`: replace `(the one cross-cycle exception is the operator-triggered "Collapse All" merge action)` with `(body merges — operator roll-up / Collapse All, dust consolidation, recovery auto-collapse — are the designed cross-cycle exception)`. Add `docs/recovery-targets.md` to the "Strategy & tuning" line.
- `docs/pnl-architecture.md`: the same replacement, worded to fit that sentence.
- Changelog bullet (user-facing; no internal paths): `Recovery Targets (per fund, off by default, needs Macro Regime): when the price falls well below a body's cost, its sell moves to the 200-hour, 20-day or 50-day moving average — never below a profit — follows that average down in steps, and bodies aiming at the same average are merged automatically. Targets you set by hand are left alone, and a new "Use automatic target" button hands one back.`

- [ ] **Step 1: Write the doc, the two sentence edits and the fragment.**

- [ ] **Step 2: Run the full gate**

Run: `npm run check`
Expected: exits 0 (backend and admin tests, admin lint, typecheck, build).

- [ ] **Step 3: Commit**

```bash
git add docs/recovery-targets.md CLAUDE.md docs/pnl-architecture.md .changelogs/next-recovery-targets.md
git commit -m "docs(recovery): document recovery targets and auto-collapse"
```
