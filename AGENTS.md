# Critical Mass — AI Contributor Guide

## System Context & Engineering Principles
- **Single-user local trading system:** Runs on one operator's machine (native PM2 or Docker/Umbrel on localhost / LAN / Tailscale) — **not** a public multi-tenant internet service.
- **Avoid over-engineering:** Do not add enterprise/public-internet defenses (e.g., cloud-metadata SSRF blocking that breaks local Ollama/LM Studio, multi-tenant auth friction, multi-checkbox confirmation rituals, or bespoke multi-job CI harnesses) for scenarios that cannot happen here. Prefer simple, direct, maintainable solutions.
- **Human vs. AI docs:** Only `README.md` and the admin UI (`admin/`) are for humans. `AGENTS.md` (with `CLAUDE.md` as a `@AGENTS.md` compatibility pointer), `UPGRADE.md`, and `docs/*.md` are engineering/AI references — never expose internal `docs/*.md` paths in UI copy.

## Architecture Map
- `server.js` — Gateway entry shim: loads the runtime env, runs `src/layout-preflight.js` (exits `78` on pre-v3.1.0 layouts so PM2 `stop_exit_codes` leaves it stopped), then calls `createGateway()` and `start()` and wires signals and process guards.
- `src/gateway-app.js` — The gateway body behind `createGateway()`: Express 5 API gateway (`:5570`), realtime WebSocket hub (`/realtime`), static admin UI (`admin/dist`), backup/restore and notifications. Construction starts nothing; `start()` binds every listener before it starts `src/backup-scheduler.js` and `src/log-rotator.js`.
- **Gateway features:** Export `createFeature(ctx)` from `src/<feature>/index.js` and add it to the ordered `GATEWAY_FEATURES` list in `src/gateway-app.js`. Return `{ name, room, routes(app), start(), stop(), writers(), health() }`. The gateway registers those routes after operator authentication. Register shared sources before factories that use them. The BTC feed starts before its Up-dip consumers and stops after them. Construct services before bind and start background work only in `start()`. Return fresh writers for each operation, sample running state in `pause()`, and reload restored state in `resume({ reload })`. A feature outside the health roll-up returns `null` from `health()`.
- `engines/exchange-engine.js` — Shared PM2 entry point for the exchanges in `src/exchanges.js`; a thin shim over `src/engine-main.js`, where the engine body lives (`runEngine`). The gateway reaches each engine over loopback IPC WebSockets (`src/ipc/`).
- `src/` — Core backend modules: regime engine (`regime-*.js`, `celestial-hierarchy.js`, `order-executor.js`), fill accounting (`fill-ledger*.js`, `apy-calculator.js`), adapters (`adapters/{coinbase,gemini,cryptocom}/`), HTTP routes (`routes/`), UpDown prediction (`updown/`), Sentinel (`sentinel/`), Arbitrage (`arbitrage/`), BTC 1s feed (`btc-feed/`), legacy Simple DCA records (`dca-converter.js`, `dca-conversion-transaction.js`, `dca-legacy-state.js`, `dca-deprecation.js`: read-only inventory and Convert DCA; the Simple DCA engine itself is removed).
- `shared/` — Pure ESM (`.mjs`) modules shared between Node backend (loaded synchronously) and React admin UI (`cycle-pairing.mjs`, `regime-fill-aggregates.mjs`, `transactions-regime-pnl.mjs`, `transactions-regime-page.mjs`, `celestial-tiers.mjs`, `signal-actions.mjs`, `notification-events.mjs`, `settings-sections.mjs`, `recovery-sources.mjs`, `fee-defaults.mjs`, `indicator-config.mjs`, `legacy-dca.mjs`). `regime-fields.mjs` defines regime defaults, validation, preset values and editor metadata.
- `admin/` — React 19 + Vite + Tailwind + Three.js (`@react-three/fiber`) UI. Owned chart primitives (`admin/src/components/charts/primitives/`, `admin/src/lib/chart-math.js`) and local Three.js helpers (`admin/src/components/celestial/`).
- `scripts/` — Test runner (`test.js`), parallel check gate (`check.js`), PM2/dev launchers (`pm2-stack.js`, `dev.js`), changelog folder (`fold-changelog.js`), and offline backtest/audit tools.

### Module & Code-Path Index (Fast Lookup)
Because `src/` has ~170 flat files alongside feature subdirectories, use this index to jump straight to the right module:
- **Gateway, Auth & Realtime:** `src/gateway-app.js`, `src/gateway-listen.js`, `src/gateway-shutdown.js`, `src/gateway-features.js`, `src/operator-auth.js`, `src/realtime-bus.js`, `src/runtime-health.js`, `src/error-middleware.js`, `src/log-rotator.js`, `src/log-stream-manager.js`, `src/ai-security.js`, `src/ai/provider-store.js`
- **HTTP Routes (`src/routes/`):** `exchange-routes.js`, `regime-routes.js`, `settings-routes.js`, `config-update.js`, `keys-routes.js`, `gateway-routes.js`, `ai-routes.js`, `updown-routes.js`, `sentinel-routes.js`, `arbitrage-routes.js`, `btc-feed-routes.js`, `legacy-dca-routes.js`, `route-utils.js`
- **Engine Lifecycle & IPC:** `engines/exchange-engine.js` → `src/engine-main.js`, `src/engine-shutdown.js`, `src/engine-lifecycle-handlers.js`, `src/engine-stop-all.js`, `src/engine-backup-window.js`, `src/engine-locks.js`, `src/fund-start-supervisor.js`, `src/market-data-service.js`, `src/stopped-fund-order-tracker.js`, `src/ipc/{ipc-protocol,ws-server,ipc-server,ipc-client,realtime-proxy,regime-ipc-handlers}.js`
- **Config & Paths:** `src/paths.js`, `src/fund-paths.js`, `src/exchanges.js`, `src/config-schema.js`, `src/config-reader.js`, `src/config-utils.js`, `src/config-validator.js`, `src/config-snapshot.js`, `src/config-settings/*`, `src/regime-preset-contract.js`, `src/layout-preflight.js`
- **Regime Engine & Strategy:** `src/regime-engine.js`, `src/regime-detector.js`, `src/regime-entry.js`, `src/regime-tp-placement.js`, `src/regime-fill-handler.js`, `src/regime-buy-booking.js`, `src/regime-sell-booking.js`, `src/regime-sell-fill.js`, `src/regime-reconcile.js`, `src/regime-recovery-pass.js`, `src/recovery-targets.js`, `src/regime-startup-recovery.js`, `src/regime-state-persistence.js`, `src/regime-state-store.js`, `src/regime-operator-actions.js`, `src/regime-pure-helpers.js`, `src/celestial-hierarchy.js`, `src/ladder-calculator.js`, `src/position-sizer.js`, `src/tp-optimizer.js`, `src/size-optimizer.js`, `src/macro-regime.js`, `src/auto-aggressiveness.js`, `src/depression-score.js`, `src/volatility-utils.js`, `src/risk-manager.js`
- **Order Execution & Durability:** `src/order-executor.js`, `src/dry-run-executor.js`, `src/order-mailbox.js`, `src/placement-intent-{document,storage}.js`, `src/placement-reconcile.js`, `src/placement-evidence.js`, `src/orphan-gate.js`, `src/orphan-sell-rectifier.js`, `src/file-lock.js`, `src/durable-write.js`, `src/fsync-dir.js`, `src/pending-writes.js`
- **Fill Ledger & Accounting:** `src/fill-ledger.js`, `src/fill-ledger-{booking,realized,recalc,cycle-application,synthetic-coverage}.js`, `src/apy-calculator.js`, `src/deposited-capital.js`, `src/transactions-regime-query.js`, `src/manual-trade-import.js`, `src/manual-trades.js`, `src/unaccounted-fills-jobs.js`, `src/fill-drift-classifier.js`, `src/sync-fills.js`
- **Backups & Restore:** `src/backup-{archive,common,coordinator,layout-translation,restore,scheduler,service}.js`, `src/fund-state-snapshots.js`, `src/restore-{apply,coordinator,maintenance}.js`
- **Prediction & Monitors:** `src/updown/*` (`updown-service.js`, `signal-engine.js`, `signal-stability.js`, `scorecard.js`, `perp-book.js`, `up-dip-*.js`, `flush-setup.js`, `app-pricing.js`, `app-quotes.js`), `src/btc-feed/*`, `src/arbitrage/*`, `src/sentinel/*`
- **Admin UI Entry Hubs (`admin/src/`):** `App.jsx`, `routeChunks.js`, `components/{Overview,RegimeDashboard,TransactionsRegime,ConfigEditor,BackupRestore,KeysConfig,NotificationsConfig,LogViewer}.jsx`, `components/{regime,updown,arbitrage,sentinel,manual-trades,charts,celestial,shell,ui}/`, `hooks/{useFundStatus,useOwnedResource,useRealtimeRefresh,useCandleData,useBtcSeconds}.js`, `lib/realtime.js`, `utils/{format,pnlFormat}.mjs`

## Verification & Development Commands
Node major is pinned in `.nvmrc` (`26`). Always run tests through the repo wrapper (never bare `node --test`, which lacks data-dir isolation and preloads):
- `npm test` — full backend suite (disposable temp `CRITICAL_MASS_DATA_DIR`, quiet-console & skip-fsync preloads); prints failures and a count summary only. Use `npm test -- --test-reporter=spec` for full output.
- `npm test -- tests/<file>.test.js` — run one test file (supports `--test-name-pattern="..."`)
- `npm run test:admin` — Vitest admin UI suite (`admin/tests/`; splits tests across `vmThreads` and `forks` in `admin/vitest.config.js`)
- `npm run lint:admin` — ESLint on `admin/` (`--max-warnings 0`; enforces custom AST rules in `admin/eslint.config.js` banning `setInterval` network reads, raw `<button>`, literal regime fallbacks, `toFixed(8)`, etc.)
- `npm run typecheck` — runs TypeScript on application and script sources, then runs `strictNullChecks` on financial modules, shared modules and their imports via `tsconfig.strict.json`. `tsconfig.tests.json` covers backend test files and helpers that opt in with `// @ts-check`. All checks must exit 0 without adding diagnostic suppression comments.
- `npm run build` — build production admin UI to `admin/dist`
- `npm run check` — full gate (`test:all` + `lint:admin` + `typecheck` + `build`)
- **CI required checks:** `main` ruleset requires `backend-tests` and `admin` from `.github/workflows/ci.yml`. `.github/workflows/docker-check.yml` is packaging-path-filtered and optional.
- **Linked worktrees** (`git worktree add ../<name>`): before running anything, link the main checkout's installs instead of reinstalling — `ln -s "$REPO_ROOT/node_modules" node_modules && ln -s "$REPO_ROOT/admin/node_modules" admin/node_modules`, with `REPO_ROOT` the main checkout. If the branch changes `package.json`, `admin/package.json` or a lockfile, remove that link and run `npm ci` in that directory of the worktree instead. Never run `npm install`, `npm ci` or `npm prune` through a link: other worktrees share it. The links are git-ignored, but stage files by path rather than `git add -A`.

New `src/` files should begin with `// @ts-check`; every change must keep the typecheck at zero errors.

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

**Holdback is the design, not a partial fill.** A body buys X asset, then the engine places a TP for `body.assetOnOrder = X − planned_holdback`. The TP fills 100% of `assetOnOrder` and the remainder (`body.assetQty − summary.totalSize`) is intentionally retained as asset-side profit. This is why `summary.totalSize === body.assetQty` is NEVER true on a healthy fill, and why `classifyTpFill` in `src/regime-sell-booking.js` prorates cost basis: `proratedCostBasis = body.costBasis × (summary.totalSize / body.assetQty)`. The "partial fill" case worth guarding against is `summary.totalSize < body.assetOnOrder` (TP placed for X, exchange filled <X) — distinct from designed holdback.

**Source of truth (`refreshRealizedFromCyclePairs` in `src/regime-state-persistence.js` → `computeRealizedFromCyclePairs` in `src/fill-ledger-realized.js`)** is per-sell `bodyPnl`/`satellitePnl` annotations on the fill ledger, summed once per `orderId` (annotations are written to every partial-fill row of the same `orderId` — taking the value once, not summing across partials, is essential):
- `realizedPnL` = Σ per-sell `bodyPnl` (= sell proceeds − prorated cost)
- `realizedAssetPnL` = Σ per-sell `bodyHoldbackAsset` − Σ `bodyReservesSoldAsset` (zero-cost reserves)
- `heldOpenAssetQty` = per buy order, the open quantity `size − Σ consumedBy` from the per-sell consumption record (sold + booked holdback) that every body sale writes, keyed by sell order; orders with no record fall back to the legacy `sellOrderId` rule. Used only by position coverage, never to value the position.

**Total P&L display** = `realizedPnL` (USD) + `realizedAssetPnL × current_price` (reserves marked-to-market). Reserves are treated as zero-cost: the unattributed cost of the held-back portion is implicitly written off (see `docs/pnl-architecture.md`), and going forward they are pure profit-in-asset. The UI's per-cycle rows and the grand-total header are both derived from this same pairing, so they always agree.

**Unrealized P&L** is computed once, on the server: `valueHeldPosition` in `src/apy-calculator.js` values Σ body `assetQty` against Σ body `costBasis` at the payload's price, for the engine tick and status snapshot, the stopped-fund status and APY (`unrealizedReturn = position.unrealizedPnL + reserves × price`). The admin reads `position.unrealizedPnL` and never recomputes it.

**Don't:** re-introduce FIFO as the source of truth (it ignores cycle boundaries and over-counts), don't sum `bodyPnl` across an `orderId`'s partial fill rows (it multiplies pnl by N), don't conflate `body.assetQty` with the planned TP size, and don't add `+=` accumulators on `positionState.realizedPnL`/`realizedAssetPnL` (R1 inflation bug — see `docs/pnl-architecture.md`).

## Reference Docs (`docs/`)
- **Accounting & execution:** `docs/pnl-architecture.md`, `docs/fill-ledger-sell-linkage.md`, `docs/buy-fill-booking.md`, `docs/regime-fill-read-api.md`
- **Strategy & tuning:** `docs/adaptive-stale-timeout.md`, `docs/auto-aggressiveness.md`, `docs/recovery-targets.md`
- **Prediction & monitors:** `docs/updown-up-dip-setup.md`, `docs/updown-validation.md`, `docs/arbitrage-monitor.md`
- **Process, UI & ops:** `docs/pm2-architecture.md`, `docs/gateway-http-dependency.md`, `docs/admin-rendering.md`, `docs/RELEASING.md`, `UPGRADE.md`
