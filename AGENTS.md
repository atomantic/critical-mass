# Critical Mass — AI Contributor Guide

## System Context & Engineering Principles
- **Single-user local trading system:** Runs on one operator's machine (native PM2 or Docker/Umbrel on localhost / LAN / Tailscale) — **not** a public multi-tenant internet service.
- **Avoid over-engineering:** Do not add enterprise/public-internet defenses (e.g., cloud-metadata SSRF blocking that breaks local Ollama/LM Studio, multi-tenant auth friction, multi-checkbox confirmation rituals, or bespoke multi-job CI harnesses) for scenarios that cannot happen here. Prefer simple, direct, maintainable solutions.
- **Keep the 3D celestial renders:** The Three.js celestial scenes are a deliberate product feature, not dead weight. That covers the fund dashboard's `CelestialVisualization`, shown in 3D above the fold at the top of the middle column over the Position card, the 3D scene on each Overview fund card, and the `/systems` page (linked as **Systems** in the top nav) with its 3D showcase and per-card Body Types previews. Never remove them, swap them for a 2D SVG stand-in, make 3D opt-in, tuck them into a collapsed section, or drop `three`/`@react-three/fiber` to cut bundle size or GPU use. Changes that did this had to be reverted (#2065, #2066, #2539, #2831, #2833). Fix performance only by rendering less: lazy mounting, `useCanvasActive` visibility gating, `frameloop="demand"` when off-screen or under reduced motion, and lower DPR. Audits and issue filers must not propose removing them.
- **Human vs. AI docs:** `README.md`, `UPGRADE.md` (operator upgrade/recovery runbook), and the admin UI (`admin/`) are operator-facing. `AGENTS.md` (with `CLAUDE.md` as a `@AGENTS.md` compatibility pointer) and `docs/*.md` are engineering/AI references — never expose internal `docs/*.md` paths in UI copy.

## Architecture Map
- `server.js` — Gateway entry shim: loads the runtime env, runs `src/config/layout-preflight.js` (exits `78` on pre-v3.1.0 layouts so PM2 `stop_exit_codes` leaves it stopped), then calls `createGateway()` and `start()` and wires signals and process guards.
- `src/gateway/gateway-app.js` — The gateway body behind `createGateway()`: Express 5 API gateway (`:5570`), realtime WebSocket hub (`/realtime`), static admin UI (`admin/dist`), backup/restore and notifications. Construction starts nothing; `start()` binds every listener before it starts `src/backup/backup-scheduler.js` and `src/gateway/log-rotator.js`.
- **Gateway features:** Export `createFeature(ctx)` from `src/<feature>/index.js` and add it to the ordered `GATEWAY_FEATURES` list in `src/gateway/gateway-app.js`. Return `{ name, room, routes(app), start(), stop(), writers(), health() }`. The gateway registers those routes after operator authentication. Register shared sources before factories that use them. The BTC feed starts before its Up-dip consumers and stops after them. Construct services before bind and start background work only in `start()`. Return fresh writers for each operation, sample running state in `pause()`, and reload restored state in `resume({ reload })`. A feature outside the health roll-up returns `null` from `health()`.
- `engines/exchange-engine.js` — Shared PM2 entry point for the exchanges in `src/config/exchanges.js`; a thin shim over `src/engine/engine-main.js`, where the engine body lives (`runEngine`). The gateway reaches each engine over loopback IPC WebSockets (`src/ipc/`).
- `src/` — Core backend modules grouped by domain (`regime/`, `ledger/`, `backup/`, `config/`, `engine/`, `gateway/`, `storage/`, `dca-legacy/`, `adapters/`, `routes/`, `ipc/`, `updown/`, `sentinel/`, `arbitrage/`, `btc-feed/`, `ai/`) plus thin shared root primitives. Legacy Simple DCA records live in `src/dca-legacy/` (read-only inventory and Convert DCA; the Simple DCA engine itself is removed).
- `shared/` — Pure ESM (`.mjs`) modules shared between Node backend (loaded synchronously) and React admin UI (`cycle-pairing.mjs`, `regime-fill-aggregates.mjs`, `transactions-regime-pnl.mjs`, `celestial-tiers.mjs`, `fee-defaults.mjs`; `ls shared` for the rest). `regime-fields.mjs` defines regime defaults, validation, preset values and editor metadata.
- `admin/` — React 19 + Vite + Tailwind + Three.js (`@react-three/fiber`) UI. Owned chart primitives (`admin/src/components/charts/primitives/`, `admin/src/lib/chart-math.js`) and local Three.js helpers (`admin/src/components/celestial/`).
- `scripts/` — Test runner (`test.js`), parallel check gate (`check.js`), PM2/dev launchers (`pm2-stack.js`, `dev.js`), changelog folder (`fold-changelog.js`), and offline backtest/audit tools.
- `index.js` — Operator CLI (`npm run cli:debug` runs `node index.js debug`). `ecosystem.config.cjs` — PM2 apps and the `PORTS` table: gateway/API + built admin UI `5570`, Vite dev UI `5571`, engine IPC `5572` (coinbase), `5573` (gemini), `5574` (cryptocom), taken from `src/config/exchanges.js`.
- `tests/` — Backend `node:test` files named `tests/<topic>.test.js`. Grouped suites are thin wrappers that `require` case files from `tests/cases/<group>/`. Shared fixtures live in `tests/helpers/` and `tests/fixtures/`; `tests/virtual-clock.js` replaces real sleeps; `scripts/test.js` preloads `quiet-console`, `isolated-data-root` and `skip-fsync` from `tests/`. Admin tests are in `admin/tests/` with fixtures in `admin/tests/fixtures/`. `tests/docs-paths.test.js` fails when a doc, README or this file names a repo path that no longer exists.

### Module & Code-Path Index (Fast Lookup)
Find the rest of a directory with `ls src/<dir>`; this index names only the entry points and the module that owns each decision. Shared root primitives are the `src/*.js` files (`types`, `logger`, `shared-utils`, `async-mutex`, `bounded-fetch`, `jwt`, `runtime-env`, `schema-validate`, `trade-events`, `websocket-*`).
- **`src/gateway/`** (auth, realtime, lifecycle): start at `gateway-app.js`; `gateway-features.js`, `monitor-feature.js`, `gateway-shutdown.js`, `operator-auth.js`, `realtime-bus.js`, `runtime-health.js`, `notifier.js`, `engine-down-alert.js`. AI providers: `src/ai/provider-store.js`.
- **`src/routes/`** (HTTP): 1:1 `src/routes/<area>-routes.js` per area (`exchange`, `regime`, `settings`, `updown`, `sentinel`, `arbitrage`, `btc-feed`, `ai`, `keys`, `gateway`, `legacy-dca`), plus `config-update.js`, `route-utils.js`.
- **`src/engine/`, `src/ipc/`** (engine lifecycle, execution, IPC): `engines/exchange-engine.js` → `engine-main.js`; order placement is `order-executor.js` (live) or `dry-run-executor.js`; `market-data-service.js`, `health-monitor.js`, `fund-start-supervisor.js`, `stopped-fund-order-tracker.js`, `stopped-fund-write-fence.js` (every other writer of a stopped fund's files), `engine-locks.js`, `engine-backup-window.js`, `engine-shutdown.js`; IPC is `ipc-server.js` / `ipc-client.js` over `ws-server.js` with `ipc-secret.js`.
- **`src/adapters/`** (exchanges): shared `base-adapter.js`, `http.js`, `normalize.js`, `increments-cache.js`, `key-validation.js`, `index.js`; each exchange (`coinbase/`, `gemini/`, `cryptocom/`) has `index.js`, `api.js`, `auth.js`, `websocket.js`.
- **`src/config/`** (config and paths): `paths.js`, `fund-paths.js`, `exchanges.js`, `config-schema.js`, `config-reader.js`, `config-validator.js`, `config-snapshot.js`, `settings/*`, `layout-preflight.js`.
- **`src/regime/`** (strategy): `regime-engine.js` → `regime-entry.js` (entries), `regime-tp-placement.js` (take-profits, including `cautionTpMult` from `shared/regime-fields.mjs`), `regime-fill-handler.js` → `regime-buy-booking.js` / `regime-sell-booking.js` / `regime-sell-fill.js`; `regime-operator-actions.js` & `body-split.js` (manual merge, roll-up, split, TP edits); `regime-cycle-lifecycle.js` (cycle reset, drain/close buy-cancel sweeps, `close`/`reactivate`); `regime-drift-monitor.js` (detect-only ledger drift sweep, position coverage); `regime-optimizer-bridge.js` (TP/size optimizer recording and config adjustments); `regime-reconcile.js` & `regime-startup-recovery.js` repair drift; `regime-state-persistence.js` saves state; `celestial-hierarchy.js`, `recovery-targets.js`, `regime-recovery-pass.js`, `macro-regime.js`, `ladder-calculator.js`, `volatility-utils.js` (`calculateVolBaseline` is the volatility baseline over 4 h of 1-minute returns), `auto-aggressiveness.js`, `risk-manager.js`.
- **`src/ledger/`** (fills and accounting): `fill-ledger.js`, `fill-ledger-realized.js` (cycle pairing), `apy-calculator.js` (APY and return percentages divide by the time-weighted `averageCapital` when a fund has `capitalHistory`), `deposited-capital.js`, `sync-fills.js`, `manual-trade-import.js`, `transactions-regime-query.js`, `buy-fill-correction.js`, `sell-fill-correction.js`.
- **`src/storage/`** (durability and candles): `durable-write.js`, `file-lock.js`, `fund-state-storage.js`, `state-file-quarantine.js`, `orphan-gate.js`, `placement-intent-storage.js`, `placement-reconcile.js`, `candle-cache.js`.
- **`src/backup/`**: `backup-service.js`, `backup-coordinator.js`, `backup-scheduler.js`, `backup-restore.js`, `restore-coordinator.js`, `restore-apply.js`, `restore-maintenance.js`, `fund-state-snapshots.js`. **`src/dca-legacy/`**: `dca-converter.js`, `dca-legacy-state.js`.
- **Monitors:** `src/updown/` (start at `updown-service.js`; `signal-engine.js`, `up-dip-setup.js`, `swing-dip-setup.js`, `scorecard.js`; offline tools in `updown/offline/`), `src/btc-feed/` (`btc-feed-service.js`), `src/arbitrage/` (`arbitrage-service.js`), `src/sentinel/` (`sentinel-service.js`).
- **On-disk state (`data/`):** per-fund files live under `data/<exchange>/<pair>/` (canonical list: `PER_FUND_FILES` in `src/config/fund-paths.js`); gateway/feature state lives at `data/config.json`, `data/operator-auth.json`, `data/providers.json`, `data/ipc-secret`, `data/updown-state.json`, `data/updown/*.json`, `data/btc-feed/*.jsonl`, `data/arbitrage-state.json`, `data/sentinel-state.json`, `data/notifier-state.json`.
- **Fees:** read fees through `quoteFeeOf` / `isBaseAssetFee` in `shared/cycle-pairing.mjs`; a fee charged in the base asset is not quote dollars.
- **Admin UI entry hubs (`admin/src/`):** `App.jsx`, `routeChunks.js`, `components/{Overview,Systems,RegimeDashboard,TransactionsRegime,ConfigEditor,BackupRestore,KeysConfig,NotificationsConfig,GatewayAccess,LogViewer}.jsx`, `components/{regime,updown,arbitrage,sentinel,manual-trades,ai,charts,celestial,shell,ui}/`, `hooks/{useFundStatus,useFundController,useOwnedResource,useRealtimeRefresh,useCandleData}.js`, `lib/realtime.js`, `utils/{format,pnlFormat}.mjs`.

### Where to start
| Symptom | First file |
|---|---|
| Order was not placed | `src/regime/regime-entry.js` |
| Take-profit wrong, or a fill booked wrongly | `src/regime/regime-tp-placement.js`, `src/regime/regime-fill-handler.js` |
| Body merge, roll-up, split, or manual TP edit | `src/regime/regime-operator-actions.js`, `src/regime/body-split.js` |
| P&L number looks wrong | `src/ledger/fill-ledger-realized.js`, `docs/pnl-architecture.md` |
| APY or return percentage off | `src/ledger/apy-calculator.js` |
| Fund will not start or engine is down | `src/engine/fund-start-supervisor.js` |
| Backup, restore, or snapshot failure | `src/backup/backup-coordinator.js`, `src/backup/restore-apply.js` |
| Auth, gateway startup, or shutdown | `src/gateway/operator-auth.js`, `src/gateway/gateway-app.js`, `src/gateway/gateway-shutdown.js` |
| Exchange API or WebSocket error | `src/adapters/<exchange>/api.js`, `src/adapters/<exchange>/websocket.js` |
| API route misbehaves | `src/routes/<area>-routes.js` |
| Admin shows stale data | `admin/src/hooks/useFundStatus.js` |
| UpDown signal wrong | `src/updown/signal-engine.js` |

## Verification & Development Commands
Node major is pinned in `.nvmrc` (`26`). Always run tests through the repo wrapper (never bare `node --test`, which lacks data-dir isolation and preloads):
- `npm test` — full backend suite (disposable temp `CRITICAL_MASS_DATA_DIR`, quiet-console & skip-fsync preloads); prints failures and a count summary only. Use `npm test -- --test-reporter=spec` for full output.
- `npm test -- tests/<file>.test.js` — run one test file (supports `--test-name-pattern="..."`)
- `npm run test:admin` — Vitest admin UI suite (`admin/tests/`; splits tests across `vmThreads` and `forks` in `admin/vitest.config.js`)
- `npm run lint:admin` — ESLint on `admin/` (`--max-warnings 0`; enforces custom AST rules in `admin/eslint.config.js` banning `setInterval` network reads, raw `<button>`, literal regime fallbacks, `toFixed(8)`, etc.)
- `npm run typecheck` — runs TypeScript on application and script sources, then runs `strictNullChecks` on financial modules, shared modules and their imports via `tsconfig.strict.json`. `tsconfig.tests.json` covers backend test files and helpers that opt in with `// @ts-check`. All checks must exit 0 without adding diagnostic suppression comments.
- `npm run build` — build production admin UI to `admin/dist`
- `npm run check` — full gate (`test:all` + `lint:admin` + `typecheck` + `build`; its build writes to a temp directory, not `admin/dist`)
- **CI required checks:** `main` ruleset requires `backend-tests` and `admin` from `.github/workflows/ci.yml`. `.github/workflows/docker-check.yml` is packaging-path-filtered and optional.
- **Linked worktrees** (`git worktree add ../<name>`): the recommended setup is a fresh install in the new worktree — `npm run install:all` (`npm ci && npm ci --prefix admin`, about 2 s with a warm npm cache). To save disk instead, link the main checkout's installs — `ln -s "$REPO_ROOT/node_modules" node_modules && ln -s "$REPO_ROOT/admin/node_modules" admin/node_modules`, with `REPO_ROOT` the main checkout. If the branch changes `package.json`, `admin/package.json` or a lockfile, remove that link and run `npm ci` in that directory of the worktree instead. Never run `npm install`, `npm ci` or `npm prune` through a link: other worktrees share it. The links are git-ignored, but stage files by path rather than `git add -A`.

New `src/` files should begin with `// @ts-check`; every change must keep the typecheck at zero errors. `noUnusedLocals` is on for application sources (`jsconfig.json`). `tests/import-updown-app-history-gateway.test.js` skips its apply case while a live gateway holds port 5570.

Git on the maintainer's machine uses `push.default=matching`: push with an explicit refspec (`git push origin <branch>:<branch>`), never a bare `git push`.

## Bug Fixing
When fixing bugs, always verify you're editing the correct code path (e.g., derivatives/UpDown vs. regime vs. the Convert DCA import path, server vs. client) before making changes. Ask for clarification if the affected module is ambiguous.

## GitHub Issue Triage
Do not create, recreate, or apply the `good first issue` label in this repository, including through issue-filing automation. We do not use GitHub's beginner-issue discovery to solicit unsolicited pull requests for this trading application. Use existing triage labels that describe the work and its readiness instead.

## Changelog
Each PR adds one fragment, `.changelogs/next-<slug>.md` (`next-issue-<N>.md` for issue work), with its user-facing bullet(s). Never edit `CHANGELOG.md` (it is a pointer only) or add to another contributor's fragment. The release step runs `scripts/fold-changelog.js`, which folds fragments into `.changelogs/vX.Y.Z.md` and deletes them; see `.changelogs/README.md`.

## Runtime State
**ALWAYS stop the associated engine (PM2) BEFORE modifying any state or data files** (e.g., `regime-state.json`, `fill-ledger.json`). Running engines periodically save state and will silently overwrite your changes. Drain the gateway before stopping the engine, following [UPGRADE.md](UPGRADE.md), then edit and validate state before restarting. For a Gemini key with **Requires Heartbeat** enabled, its open orders can be auto-cancelled about five minutes after the last heartbeat. The adapter shares heartbeat ownership across live funds; a running PM2 process alone does not prove a fund holds it. Account for that window when planning a repair or placing manual orders. Keys without that option do not require heartbeat to keep orders open.

Never delete, rewrite or migrate a fund's Simple DCA `state.json`, `transactions.tsv` or Simple DCA config keys. Convert DCA is the only writer, and the backup snapshot allowlists depend on those keys.

## Financial Calculations
For P&L and APY calculations, always trace the full data flow from raw fills → aggregation → server calculation → client display. Verify denominator values (day counts, cost basis, `depositedCapital`) are correct before fixing numerator/formatting issues.

## P&L Model — Read Before Changing `fill-ledger*.js`, `regime-engine.js`, or Filled Orders UI

This engine flips buy orders profitably. The accounting unit is the **cycle**, structured as **buy(n) → sell(1)**: many buys accumulate, then one TP sell closes them. **Cycles are atomic** — a sell only consumes its own cycle's buys (body merges — operator roll-up / Collapse All, dust consolidation, recovery auto-collapse — are the designed cross-cycle exception). Do NOT model this as FIFO over the global ledger: cycle pairing (`computeRealizedFromCyclePairs` in `fill-ledger-realized.js`) is the only realized-P&L model.

**Holdback is the design, not a partial fill.** A body buys X asset, then the engine places a TP for `body.assetOnOrder = X − planned_holdback`. The TP fills 100% of `assetOnOrder` and the remainder (`body.assetQty − summary.totalSize`) is intentionally retained as asset-side profit. This is why `summary.totalSize === body.assetQty` is NEVER true on a healthy fill, and why `classifyTpFill` in `src/regime/regime-sell-booking.js` prorates cost basis: `proratedCostBasis = body.costBasis × (summary.totalSize / body.assetQty)`. The "partial fill" case worth guarding against is `summary.totalSize < body.assetOnOrder` (TP placed for X, exchange filled <X) — distinct from designed holdback.

**Source of truth (`refreshRealizedFromCyclePairs` in `src/regime/regime-state-persistence.js` → `computeRealizedFromCyclePairs` in `src/ledger/fill-ledger-realized.js`)** is per-sell `bodyPnl`/`satellitePnl` annotations on the fill ledger, summed once per `orderId` (annotations are written to every partial-fill row of the same `orderId` — taking the value once, not summing across partials, is essential):
- `realizedPnL` = Σ per-sell `bodyPnl` (= sell proceeds − prorated cost)
- `realizedAssetPnL` = Σ per-sell `bodyHoldbackAsset` − Σ `bodyReservesSoldAsset` (zero-cost reserves)
- `heldOpenAssetQty` = per buy order, the open quantity `size − Σ consumedBy` from the per-sell consumption record (sold + booked holdback) that every body sale writes, keyed by sell order; orders with no record fall back to the legacy `sellOrderId` rule. Used only by position coverage, never to value the position.

**Total P&L display** = `realizedPnL` (USD) + `realizedAssetPnL × current_price` (reserves marked-to-market). Reserves are treated as zero-cost: the unattributed cost of the held-back portion is implicitly written off (see `docs/pnl-architecture.md`), and going forward they are pure profit-in-asset. The UI's per-cycle rows and the grand-total header are both derived from this same pairing, so they always agree.

**Unrealized P&L** is computed once, on the server: `valueHeldPosition` in `src/ledger/apy-calculator.js` values Σ body `assetQty` against Σ body `costBasis` at the payload's price, for the engine tick and status snapshot, the stopped-fund status and APY (`unrealizedReturn = position.unrealizedPnL + reserves × price`). The admin reads `position.unrealizedPnL` and never recomputes it.

**Don't:** re-introduce FIFO as the source of truth (it ignores cycle boundaries and over-counts), don't sum `bodyPnl` across an `orderId`'s partial fill rows (it multiplies pnl by N), don't conflate `body.assetQty` with the planned TP size, and don't add `+=` accumulators on `positionState.realizedPnL`/`realizedAssetPnL` (R1 inflation bug — see `docs/pnl-architecture.md`).

## Reference Docs (`docs/`)
- **Accounting & execution:** `docs/pnl-architecture.md`, `docs/fill-ledger-sell-linkage.md`, `docs/buy-fill-booking.md`, `docs/regime-fill-read-api.md`
- **Strategy & tuning:** `docs/adaptive-stale-timeout.md`, `docs/auto-aggressiveness.md`, `docs/recovery-targets.md`
- **Prediction & monitors:** `docs/updown-up-dip-setup.md`, `docs/updown-validation.md`, `docs/arbitrage-monitor.md`, [BTC 1s feed](docs/pm2-architecture.md#btc-1s-feed-srcbtc-feed)
- **Process, UI & ops:** `docs/pm2-architecture.md`, `docs/gateway-http-dependency.md`, `docs/admin-rendering.md`, `docs/RELEASING.md`, `UPGRADE.md`
