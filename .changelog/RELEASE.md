# Release v3.10.0 - Steady Orbit

Released: 2026-12-24

## Upgrade requirements

Use the [routine upgrade procedure](https://github.com/atomantic/critical-mass/blob/v3.10.0/UPGRADE.md#routine-upgrade). Native installs still require Node.js 26 or newer, and v3.9.0 installs upgrade in place without manual migrations.

- **Auto Aggressiveness retired in favor of Cash Pacing:** The previous Auto Aggressiveness switch and its multiplier and governor settings have been retired. Existing values are ignored on load, accepted when restoring older backups, and dropped on the next save. Any fund that had Auto Aggressiveness enabled starts with **Cash Pacing** off and logs a startup notice; turn **Cash Pacing** on in the Recommended Aggressiveness panel if you want paced buying.
- **Post-only take-profits and live account fee tiers:** Take-profit sells now rest as maker orders and size their fee floor from your exchange account's live fee tier (maker rate by default, configurable under Take-Profit settings).

## Highlights

- **Trend-led aggressiveness, Auto-follow, and Cash Pacing:** Each fund now recommends an aggressiveness level from the long-term daily trend and remaining cash, can follow that recommendation automatically without changing base order size, and can slow buys smoothly as cash runs low.
- **Maker take-profits with live fee tiers:** Take-profit orders rest as post-only maker sells priced against your actual exchange fee tier, with an explicit **Sell now** option in manual target edits when you want an immediate taker fill.
- **Entry spacing controls:** Funds can skip single buys priced too close to an existing open position or wait after a buy until that position sells.
- **Tabbed workspaces and calmer error recovery:** **Configuration** and fund dashboards are organized into task-based workspace tabs with cross-tab setting search, unified reconnect and engine-offline banners, guided empty states, and in-place recovery for panel and 3D graphics errors.
- **Accessibility across charts, forms, and 3D scenes:** 3D celestial views gain camera controls, a shared motion pause toggle, and synced data tables, while forms, badges, charts, and log viewers meet WCAG 2.2 Level AA contrast and keyboard standards.
- **Stronger execution safety and multi-arch release verification:** Live Coinbase WebSocket fill booking, crash-safe buy booking, late-fill recovery for merged or split bodies, and native `amd64` and `arm64` smoke tests with signed container provenance strengthen day-to-day reliability.

## Added

### Strategy, take-profits, and entry controls

- **Recommended aggressiveness and Auto-follow:** The fund dashboard now displays a trend-led aggressiveness recommendation with its reasoning, trend signals, distance from the 200-day average, and cash used. Enabling **Auto-follow Recommendation** applies the recommended level's preset values automatically without altering base buy size and sends an **Aggressiveness Changed Automatically** notification.
- **Cash Pacing:** Enabling **Cash Pacing** shrinks single buy sizes and stretches buy intervals as free cash drops outside an uptrend, caps new ladder share at Conservative and Moderate levels, and falls back to paced single orders when the available share is below the base size while leaving Aggressive, Maximum, and uptrend buying at full pace.
- **Offline aggressiveness replay:** A read-only replay command compares Fixed Moderate, the previous depression-score suggestion, and the new trend-led rules with Auto-follow and Cash Pacing against historical daily prices without API keys or writing state.
- **Maker take-profits and live fee tiers:** Take-profit sells now rest as post-only maker orders and re-price above a fresh quote up to three times if the market moves up. Their fee floor reads your live fee tier from Coinbase, Gemini, and Crypto.com (per-pair on Crypto.com) at startup and hourly, with a new **Fee Floor Rate** setting selecting maker (default) or taker while honoring explicit custom fee rates.
- **Immediate manual sell option:** The manual take-profit edit dialog adds **Sell now if the market is already above this price**, crossing the book for that order while checking the taker fee floor.
- **Single-buy spacing controls:** Two optional per-fund settings — **Min Gap From Open Positions %** and **Wait Unless Last Buy Sold** — prevent stacking single buys at nearly the same price or buying again before the previous buy sells, with the fund page showing when either rule is holding entries.

### Dashboard workspaces, recovery, and accessibility

- **Task-based workspace tabs:** **Configuration** and fund dashboards are organized into task-based tabs persisted in the page URL, with cross-tab setting search and per-tab unsaved and validation-error badges.
- **Unified connectivity banners:** A single top-level banner announces real-time disconnects with **Reconnect now** and active engine outages with **Retry connection** and collapsible technical details, replacing stacked page-level banners.
- **Guided setup and loading states:** Unconfigured installs show a getting-started card on **Overview**, newly created funds open directly to an inline readiness checklist showing API key status, unavailable-fund views consolidate into a single recovery banner with **Retry All** and **Check API Keys**, and loading views use structured skeletons and width-stable pending buttons.
- **In-place error recovery:** Dashboard panels, routes, and 3D celestial canvases offer **Retry panel**, **Try again**, and **Reload 3D view** controls to recover cleanly from runtime or graphics context failures.
- **Accessible 3D controls and data tables:** 3D celestial views across **Overview**, fund dashboards, and **Systems** add single-pointer and keyboard camera controls, a shared motion pause button, hoverable Escape-dismissible tooltips, and an expandable **View celestial data** table synced with 3D body highlighting.
- **Charts, logs, and page titles:** Charts support Escape tooltip dismissal and expandable accessible data tables, **Gateway Logs** and **Engine Logs** support keyboard scrolling and fullscreen modal dialogs, and browser tab titles identify the active page, fund, and exchange.

### Container verification

- **Multi-architecture smoke tests and provenance:** Release container builds now run the full smoke test suite natively on both `amd64` and `arm64`, attach a signed GitHub build provenance attestation to the published multi-arch manifest digest, and run weekly scheduled vulnerability scans on `latest`.

## Changed

- **Presets preserve base order size:** Aggressiveness levels no longer overwrite a fund's base buy size, and the previous depression-score suggestion stays visible as informational detail only.
- **Consistent settings and monitoring surfaces:** Settings, backups, notifications, presets, API keys, **Gateway Access**, and **Sentinel** share dirty-gated **Save** bars, standardized confirmation dialogs, and separated service and live-stream status indicators.
- **Contrast, targets, and narrow-screen layout:** Dark-mode form controls, checkboxes, placeholders, status badges, inline links, help tooltips, and desktop action targets meet WCAG 2.2 Level AA standards, and fund navigation tabs wrap on narrow screens instead of clipping behind horizontal scroll.
- **AI provider key safety:** Changing an AI provider's endpoint to a different host, scheme, or port now requires entering a new API key or explicitly clearing it so saved keys are never carried over to another host.
- **Lower gateway and dashboard overhead:** Hourly fund-state snapshots pause live engines only while copying fund files and finish validation and pruning asynchronously, backup maintenance pauses exchanges in parallel, gateway state persistence and stopped-fund reads avoid blocking the event loop, arbitrage fetches order books concurrently with single-route confirmation, and off-screen 3D celestial cards skip price-tick redraws until they return to view.

## Fixed

### Order execution, fills, and exchange reliability

- **Live Coinbase fill booking:** Coinbase fills now book as soon as the live order feed reports them instead of waiting for polling, without double-booking or turning manual trades into engine positions.
- **Crash-safe buys and late take-profit fills:** A hard crash while booking a buy no longer books the purchase twice or blocks future placements, and late fills on cancelled, merged, split, or aborted take-profits accurately adjust the surviving body (or reserves if already sold), retry startup lookups across reconcile ticks, and avoid double-booking after a crash.
- **Concurrent merges and splits:** A buy whose merge target closes or sells out while waiting now gets its own body and take-profit, and roll-ups, **Collapse All**, and splits wait cleanly rather than starting while a fill is mid-processing.
- **Ladders and final budget sizing:** Switching a fund to a ladder cancels its resting single bid instead of refusing, automatic ladders wait until full price history loads (reading paginated all-time-high history on Crypto.com), and the final buy in a budget rounds down to the cent instead of failing over a fraction of a cent.
- **Exchange errors and rejections:** Definite order rejections pause entries for 30 seconds with a visible countdown, post-only rejections on Coinbase and Crypto.com retry at a fresh quote without tripping SAFE mode, Coinbase auth-service timeouts no longer halt trading as an invalid API key, and Crypto.com internal errors retry on private reads and reconcile safely on order placement.

### Fund lifecycle, dry-run, and accounting

- **Draining and closing funds:** Closing a running fund that holds no position now completes and stops its engine instead of draining indefinitely, while draining funds retry failed buy cancellations automatically and clear stale ladder flags.
- **Dry-run resets and re-adds:** Resetting a dry-run fund restores its saved settings and aggressiveness level, clears optimizers, and restarts APY tracking; re-adding a removed dry-run fund is refused until its previous data directory is moved or archived.
- **Manual trades and Convert DCA:** Unmatched asset quantities on manual trades no longer shift Total P&L or APY, re-importing a manual sell that continued filling reopens recovery for the remaining size, and running Convert DCA between cycles keeps a regime fund's capital history, cycle count, and optimizer state.

### Aggressiveness and Cash Pacing

- **Fresh wallet planning and restart continuity:** Cash Pacing re-plans buys from a fresh wallet reading, keeps ladder funds in ladder mode after a paced single order, and spends remaining sub-base cash in single orders; recommendation wallet reads never count toward SAFE mode.
- **Lookback isolation and manual overrides:** Keeping a Long-Term Lookback under a year no longer alters recovery averages, low-cash level adjustments persist across restarts, and applying a level manually reliably turns **Auto-follow Recommendation** off in dry-run funds as well as live funds.

### Dashboard, UpDown, notifications, and scripts

- **Number input validation:** Settings number and duration fields now accept well-formed thousands separators (`25,000`) and reject malformed text instead of silently saving `25,000` as `25`.
- **Stale dashboard states:** The fund page retries failed settings or fills requests every 15 seconds, recovers from startup lifecycle events arriving during initial load, refreshes all fund badges on reconnect, keeps open manual-trade forms open when another import completes, and clears UpDown trade direction or buy time when reset.
- **UpDown signals and scoring:** UpDown discards dip entries triggered in the pre-expiry no-trade zone, resets signal confirmation after skipped cycles, preserves first-day predictions across expiry-day restarts, and matches flat-window RSI chart values to backend scoring.
- **Daily summaries, backups, and scripts:** Telegram Daily Summary sends once per day and returns to its configured hour after clock changes, backup timestamps agree between the backup list and schedule, and maintenance scripts honor a data directory set in `.env`.

## Removed

- Retired the previous Auto Aggressiveness switch and its multiplier and capital-governor settings in favor of **Cash Pacing**.

## Umbrel

The Umbrel package stays pinned to the previously published v3.8.0 image for this release PR. A separate follow-up PR will update the Umbrel manifests after the `v3.10.0` `amd64` and `arm64` image publication and provenance attestation are verified.

## Full Changelog

[Compare v3.9.0 and v3.10.0](https://github.com/atomantic/critical-mass/compare/v3.9.0...v3.10.0)
