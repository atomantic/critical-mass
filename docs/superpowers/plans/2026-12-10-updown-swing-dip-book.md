# UpDown Swing Dip Paper Book Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A third paper-only Up Dip book ("Swing") that enters on the flush dip, holds for up to days, and is priced as a real $2000-range app contract. A backtest gates it: no live book unless the backtest says go.

**Architecture:** A new rule module wraps the existing flush tracker and decides ENTER / EXIT / HOLD / STAND_ASIDE. `createUpDipPaper` gains an injectable rule (default unchanged), so the Swing book reuses all app pricing, knock-out, expiry, gap and reset code. The backtest drives the very same `createUpDipPaper` instance over historical candles, so live and backtest share every decision and price.

**Tech Stack:** Node 26 CommonJS (`// @ts-check`), `node:test` via `npm test`, React 19 + Vitest for the admin.

**Spec:** `docs/superpowers/specs/2026-12-10-updown-swing-dip-book-design.md`

## Global Constraints

- Paper only: no code path may place, modify or cancel an order.
- Main and shadow Up Dip books, the perp Open/Close book, the composite score and the flush tracker's live BUY/NEUTRAL publishing stay behaviourally unchanged.
- One contract per cycle; no ADD; Up contracts only.
- Entries need ≥ 3 days to the weekly expiry (Saturday 04:00 New York) and must pass `createDailyTrendEntryFilter` (50-day SMA, stand aside below −4%).
- Exits: floor knock-out (lose cost), ceiling knock-out (max payout), `maxHoldMin` timeout (sell at bid), expiry settlement. The composite score has no part.
- Train Jan 15 – Aug 31 2026, test Sep 1 – Nov 16 2026 (by cycle `openedAt`). Never choose anything from test numbers.
- New `src/` files begin with `// @ts-check`. `npm run typecheck` stays at zero errors with no suppression comments.
- Admin: no raw `<button>` (use `Button`), `npm run lint:admin` with `--max-warnings 0`.
- Changelog: one fragment, `.changelogs/next-updown-swing-dip-book.md`, plain sentences (no bullets), matching existing fragments.
- Run tests only through `npm test -- <file>` and `npm run test:admin`.

## Review Focus

1. **Gateway restart mid-week:** the tracker replays the buffered 1m bars; an entry on any bar but the newest must not open a position. (Task 1 test.)
2. **No quote recorded:** ENTER still happens on an assumed listing, and the cycle carries `contract.assumedListing === true` through to the API and UI. (Tasks 1, 5 tests.)
3. **Flush signal while already holding:** the book keeps holding and takes no second contract. (Task 1 test.)
4. **A frozen book (`needsReset`) still evaluates without trading.** The rule's `computeFeatures` side effects (tracker updates) must not open positions. (Task 2 test.)
5. **Main/shadow unchanged:** the existing Up Dip test files all pass untouched after the injection. (Task 2 verification.)

---

### Task 1: Swing rule module

**Files:**
- Modify: `src/updown/flush-setup.js` (export `STALE_ENTRY_RESET`)
- Create: `src/updown/swing-dip-setup.js`
- Test: `tests/updown-swing-dip-setup.test.js`

**Interfaces:**
- Produces:
  - `SWING_DIP_PARAMS` (frozen): `{ floorOffset: 700, range: 2000, maxHoldMin: 4320, minDaysToEnter: 3, entryCooldownMin: 60, dropWindowMin: 120 }`
  - `createSwingDipRule({ params = SWING_DIP_PARAMS, flushParams = FLUSH_SETUP_PARAMS } = {})` → `{ computeFeatures(tf, params): SwingFeatures|null, decide(args): UpDipDecision }`
  - `SwingFeatures`: `{ timestamp: number, price: number, entry: { at: number, price: number, armedMetrics: object|null } | null, phase: 'idle'|'armed' }`
  - `decide({ features, position, now, halfSpread, lastExitAt, params, pick })`: the same signature and return shape as `decideUpDip`. ENTER carries `size: 1`, `contract`, `reasons`, and `expected: { costUsd, targetBtc: contract.ceiling, targetPnlUsd, floorLossUsd }`.

- [ ] **Step 1: Write the failing tests** in `tests/updown-swing-dip-setup.test.js`, using synthetic 1m/15m/1d candles (copy the candle-building helpers style from `tests/updown-flush-setup.test.js`):
  - `computeFeatures` returns `entry` with `at` = the newest bar close time when the flush confirms on the newest bar; `entry === null` on the next call (the tracker was reset to idle, with `lastEntryAt` kept).
  - First `computeFeatures` call on a buffer where the bounce confirmed on bar `newest − 5` → `entry === null` (replay drop).
  - A second flush confirming 30 minutes after the first → `entry === null`; at 61 minutes → entry (cooldown `entryCooldownMin: 60`, passed as `flushParams.cooldownMin`).
  - `decide` flat, `entry` set, 3.5 days to expiry, `pick` returns a contract → `action === 'ENTER'`, `contract.floor` from `pick`, no `assumedListing`.
  - `decide` flat, `entry` set, `pick` returns `null` → ENTER with `contract.assumedListing === true` and `contract.floor === Math.floor((price - 700) / 100) * 100`.
  - `decide` flat, `entry` set, 2.9 days to expiry → `STAND_ASIDE`, reason contains `too late in the week`.
  - `decide` flat, `entry === null` → `STAND_ASIDE`, reasons[0] `no flush entry` (a second reason says `armed, waiting for bounce` when `phase === 'armed'`).
  - `decide` with a position opened 4319 min before `now` → `HOLD`; at 4320 min → `EXIT`, reason contains `held 72h`.
  - `decide` with a position and `entry` set → `HOLD` (never ADD, never a second ENTER).

- [ ] **Step 2: Run and see them fail.** Run: `npm test -- tests/updown-swing-dip-setup.test.js`. Expected: FAIL, `Cannot find module '../src/updown/swing-dip-setup'`.

- [ ] **Step 3: Implement.** Export `STALE_ENTRY_RESET` from `flush-setup.js`. In `swing-dip-setup.js`, `computeFeatures` calls `tracker.update({ getCandles: (k) => tf[k] || [] })`. On an `'entered'` event, record the entry from `getState()` (`enteredAt`, `entryPrice`, `armedMetrics`), then `tracker.setState({ ...tracker.getState(), ...STALE_ENTRY_RESET })`. Use `flushParams = { ...FLUSH_SETUP_PARAMS, cooldownMin: params.entryCooldownMin }`. Return null when the 1m buffer is empty. The assumed-listing fallback is `{ ...pickContract(price, now, params), assumedListing: true }` (`pickContract` from `up-dip-setup.js`, which reads `floorOffset` and `range`). Days to expiry come from `nextExpiryMs`. Compute expected costs with `entryCost` / `settlementProceeds`.

- [ ] **Step 4: Run and pass.** Run: `npm test -- tests/updown-swing-dip-setup.test.js tests/updown-flush-setup.test.js`. Expected: all pass.

- [ ] **Step 5: Commit.** `git add src/updown/flush-setup.js src/updown/swing-dip-setup.js tests/updown-swing-dip-setup.test.js && git commit -m "feat(updown): swing dip rule over the flush entry"`

### Task 2: Injectable rule in the Up Dip paper book

**Files:**
- Modify: `src/updown/up-dip-paper.js` (`createUpDipPaper` options, `evaluate`)
- Test: `tests/updown-up-dip-paper-rule.test.js`

**Interfaces:**
- Consumes: Task 1's `createSwingDipRule`.
- Produces: `createUpDipPaper({ ..., rule })`, where `rule = { computeFeatures(tf, params), decide(args) }`. The default is `{ computeFeatures: computeUpDipFeatures, decide: decideUpDip }`. `evaluate` replaces its two direct calls with `rule.computeFeatures` / `rule.decide`. The missing-minutes guard stays and reads `params.dropWindowMin`.

- [ ] **Step 1: Write the failing tests** (copy the fixture style of `tests/updown-up-dip-paper-costs.test.js`): a book built with `rule: createSwingDipRule()`, `params: SWING_DIP_PARAMS` and a fake `getCandles`:
  - Feed a flush that confirms on the newest bar → after the next bar, `getStatus().position.contract.range === 2000`, `contracts === 1`.
  - The next bar's low ≤ floor → `cycles[0].reason === 'knock_out_floor'`, `pnl === -cost`.
  - In a separate run the high ≥ ceiling → `reason === 'knock_out_ceiling'`, proceeds $1000 minus the $1.99 fee.
  - In a separate run 4320 minutes pass with no touch → an EXIT fills at the next open with `reason === 'exit'`.
  - `pick` returning null → `cycles[0].contract.assumedListing === true`.
  - A book loaded from a state file with a different pricing stamp and trades (`needsReset`) → stepping through a confirming flush leaves `position === null`.

- [ ] **Step 2: Run and see them fail.** Run: `npm test -- tests/updown-up-dip-paper-rule.test.js`. Expected: FAIL (the `rule` option is ignored, so `decideUpDip` never enters on this fixture).

- [ ] **Step 3: Implement** the `rule` option with the default described above.

- [ ] **Step 4: Run new and existing tests.** Run: `npm test -- tests/updown-up-dip-paper-rule.test.js tests/updown-up-dip-paper-costs.test.js tests/updown-up-dip-paper-gap.test.js tests/updown-up-dip-paper-reset.test.js tests/updown-up-dip-signal.test.js tests/updown-up-dip-trend-filter.test.js`. Expected: all pass, and no existing test edited.

- [ ] **Step 5: Commit.** `git commit -m "feat(updown): injectable rule for Up Dip paper books"` (add the files by path).

### Task 3: Backtest script and the go/no-go gate

**Files:**
- Create: `scripts/backtest-swing-dip.js` (`// @ts-check`, read-only, stdout plus optional `--out`)
- Test: `tests/backtest-swing-dip.test.js`
- Modify: `docs/updown-up-dip-setup.md` (a new "Swing book" section with the results)

**Interfaces:**
- Consumes: `createUpDipPaper` with `rule`, `createDailyTrendEntryFilter`, `gridPicker` and `parseSpread` from `scripts/backtest-up-dip.js`, `pickOnGrid` and `DEFAULT_HALF_SPREAD` from `app-quotes.js`, `nextExpiryMs`, and `parseOrderHistory` (as `backtest-up-dip.js` uses it).
- Produces:
  - `runSwing(candles, { params, pick, halfSpread })` → `{ cycles }`. It builds rolling buffers (`1m` 180, `15m` 200, `1d` 365; reuse the bucketing of `buildFeatures`), exposes them via `getCandles`, and calls `book.step()` once per minute on an in-memory `createUpDipPaper` (`writeJSON` is a no-op; `statePath` is a temp path that never exists).
  - `select(results)` → the chosen setting.
  - `main(argv)` prints `{ settings: [...], chosen, defaults: { train, test }, verdict: 'go'|'no-go', reason }`. The `defaults` keys match what `readBacktest` in `up-dip-paper.js` reads (`cycles, winRate, pnl, worst, maxDrawdown`), plus `from`, `split`, `to`, `spread`, `listing: 'grid+4'`.

- [ ] **Step 1: Write the failing tests:**
  - `select` picks the highest average train P&L among settings with ≥ 20 train trades. Two settings within $100 → the larger `floorOffset`. Settings under 20 trades are ignored.
  - The verdict is `'no-go'` when every setting's train P&L ≤ 0, or when the chosen setting's test P&L ≤ 0; otherwise `'go'`.
  - `runSwing` on a short synthetic history containing one flush and a later ceiling touch → exactly one cycle with `reason: 'knock_out_ceiling'`.
  - In a week present in the order history, the pick uses that week's floor grid. In other weeks, each grid position 0/100/200/300 yields a floor with `floor % 400 === position`.

- [ ] **Step 2: Run and see them fail.** Run: `npm test -- tests/backtest-swing-dip.test.js`. Expected: FAIL, module not found.

- [ ] **Step 3: Implement.** The grid is `floorOffset ∈ {500, 700}` × `maxHoldMin ∈ {1440, 4320}`. For each setting, run the 4 grid positions (known weeks always use their real grid) and average train and test P&L, trades and win rate across positions. Report best and worst positions too. The split is `2026-09-01T00:00:00Z`, and the evaluation ends at `2026-11-16T00:00:00Z`.

- [ ] **Step 4: Run and pass.** Run: `npm test -- tests/backtest-swing-dip.test.js`. Expected: pass.

- [ ] **Step 5: Run the gate on real data.** Run: `node scripts/backtest-swing-dip.js --candles /Users/antic/github.com/atomantic/critical-mass/data/updown/backtest/btc-usd-1m.json --orders /Users/antic/github.com/atomantic/critical-mass/data/updown/import/order-history.jsonl --out /Users/antic/github.com/atomantic/critical-mass/data/updown/backtest/swing-dip-report.json`. Record `chosen`, the train/test table and `verdict` in `docs/updown-up-dip-setup.md`.

- [ ] **Step 6: GATE.** If `verdict === 'no-go'`: commit Tasks 1–3, stop, and report the numbers to the operator. Do not start Task 4.

- [ ] **Step 7: Commit.** `git commit -m "feat(updown): swing dip backtest with go/no-go verdict"` (script, test, doc). The report file lives in git-ignored `data/` and is not committed.

### Task 4: Wire the Swing book into the gateway

**Files:**
- Modify: `src/updown/index.js`, `src/updown/gateway-lifecycle.js`, `src/updown/updown-service.js` (`PAPER_BOOKS`), `src/routes/updown-routes.js`
- Test: `tests/updown-routes.test.js`, `tests/updown-up-dip-paper-reset.test.js` (add cases)

**Interfaces:**
- Consumes: Tasks 1–3.
- Produces:
  - `GET /api/updown/up-dip` returns `swing: upDipSwing ? upDipSwing.getStatus() : null` next to `shadow`.
  - `POST /api/updown/paper/reset` accepts `book: 'swing'`.
  - `upDipLifecycle({ upDipPaper, upDipShadow, upDipSwing, cryptocomCandles }, ...)` starts, stops and writes all three; the name is `'UpDown swing book'`.

- [ ] **Step 1: Write the failing tests:** the routes test expects a `swing` key; the reset test resets `'swing'` and expects an archive whose name starts with `up-dip-paper-swing-`; the lifecycle test (with the existing tests for `upDipLifecycle`) expects three writers.
- [ ] **Step 2: Run and see them fail.** Run: `npm test -- tests/updown-routes.test.js tests/updown-up-dip-paper-reset.test.js`.
- [ ] **Step 3: Implement.** Build the instance next to the shadow book: `getCandles: cryptocomCandles.getWitnessedCandles`, `getHalfSpread: getUpDipHalfSpread`, `writeJSON`, `logger: createContextLogger({ module: 'up-dip-swing' })`, `onChange` emitting `updown:up-dip`, `statePath: data/updown/up-dip-paper-swing.json`, `label: 'up-dip swing'`, `params: <chosen SWING_DIP_PARAMS from Task 3>`, `rule: createSwingDipRule({ params })`, `entryFilter: createDailyTrendEntryFilter(DAILY_TREND_PARAMS)`, `pick: appQuotes.pick`, `backtestPath: data/updown/backtest/swing-dip-report.json`, and the shared archive dir. Add it to `upDipBooks`. If Task 3 chose values other than the defaults, update `SWING_DIP_PARAMS` so it holds them.
- [ ] **Step 4: Check backup coverage.** `grep -rn "up-dip-paper-shadow\|updown/" src/backup src/config | head`. If the shadow file is listed explicitly anywhere, add the swing file beside it; if `data/updown/` is covered as a whole, note that in the commit message.
- [ ] **Step 5: Run and pass.** Run: `npm test -- tests/updown-routes.test.js tests/updown-up-dip-paper-reset.test.js` and `npm run typecheck`.
- [ ] **Step 6: Commit.** `git commit -m "feat(updown): run the swing dip paper book in the gateway"`

### Task 5: Swing card on the dashboard

**Files:**
- Modify: `admin/src/components/updown/UpDipPanel.jsx`, `admin/src/components/updown/ResetBookButton.jsx` (if it lists books)
- Test: `admin/tests/updown-up-dip-panel.test.jsx`

**Interfaces:**
- Consumes: `data.swing` from Task 4 (the same `getStatus()` shape as `data.shadow`, plus `backtest`).
- Produces: `ShadowBook` becomes `SideBook({ book, bookKey, title, badge, note, trackingLabel, onReset })`, rendered for shadow (same copy as today) and for swing:
  - title `Swing Dip`
  - badge `Swing · paper only · up to 3-day hold`
  - note `Holds for days: the floor is the stop and the ceiling is the win.`
  - trackingLabel `Swing tracking since`
  - If `book.backtest` is set: `Backtest: train … · held out … — not a forecast`, using the existing `BacktestLine`.

  `CyclesTable` appends ` · assumed listing` when `c.contract?.assumedListing`.

- [ ] **Step 1: Write the failing tests:** the swing card renders `Swing Dip` and its badge inside the collapsed **Up Dip paper books** section; an assumed-listing cycle shows `assumed listing`; the shadow card's existing tests still pass with no copy change; `data.swing === null` renders no swing card.
- [ ] **Step 2: Run and see them fail.** Run: `cd admin && npx vitest run tests/updown-up-dip-panel.test.jsx`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run and pass.** Run: `npm run test:admin && npm run lint:admin && npm run build`.
- [ ] **Step 5: Commit.** `git commit -m "feat(admin): swing dip paper book card"`

### Task 6: Changelog, full gate, PR

- [ ] **Step 1:** Write `.changelogs/next-updown-swing-dip-book.md`: one or two plain sentences describing the paper-only Swing Dip book on the UpDown page.
- [ ] **Step 2:** Run `npm test`, `npm run test:admin`, `npm run lint:admin`, `npm run typecheck`, `npm run build`. Known local flakes: the port-5570 test fails while the live gateway runs. Rerun any failure alone before treating it as real.
- [ ] **Step 3:** Run `/simplify` on the branch, re-run the affected tests, commit, push, `gh pr create`, `gh pr merge --auto --merge`.
