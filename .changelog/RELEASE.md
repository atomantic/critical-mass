# Release v3.9.0

## Upgrade requirements

Use the [routine upgrade procedure](https://github.com/atomantic/critical-mass/blob/v3.9.0/UPGRADE.md#routine-upgrade). Native installs still require Node.js 26 or newer. v3.8.1 installs can upgrade in place with their existing ledger. If you previously installed `pm2-logrotate`, retire it before restarting so the gateway is the only process rotating its logs. Realized P&L can change as the dashboard applies the corrected accounting to existing fills. See [what changes after upgrade](https://github.com/atomantic/critical-mass/blob/v3.9.0/UPGRADE.md#realized-pl-counts-only-cash-gained).

## Fund accounting and operator tools

- Realized fund P&L uses the full proceeds of priced sales minus purchases plus the cost of the open position when the ledger balances against bodies and reserves. Filled Orders shows any difference between the fund total and the listed sales. Each cycle and sale shows net proceeds, cost of sold, and P&L. Telegram Daily Summary uses the same realized total as the dashboard.
- A closing take-profit now pays back the whole position cost, including the cost of coins moved to reserves. Open Orders estimates use the same cost basis. Older sales can be repriced from their linked buys when those links account for the full quantity. Asset-denominated fees stay in the asset and reduce the quantity available to sell. Zero holdback can sell the whole available position.
- Young funds use simple annualisation for APY during their first 30 days. Closed funds retain their closing APY, run rate, and running-day count. New DCA conversions record capital in the fund's dated capital history.
- Manual Trades can restore dismissed orders, remove recorded trades without cancelling exchange orders or deleting fills, and start scans from the last ledger drift sweep. A lone sell defaults to **Record Only**. Pairing a larger buy with a smaller sell keeps the unsold portion open by default, and manual recovery buys settle through Manual Trades with fill and cancellation notifications.
- A new ledger repair tool previews a rebuild of buy-to-sell links and can apply a validated plan with a backup. It handles sell-first flips and can consolidate historical sales into one closed cycle. Follow the [ledger recovery procedure](https://github.com/atomantic/critical-mass/blob/v3.9.0/docs/pnl-architecture.md) before using it.

## Trading and reconciliation

- CAUTION, TREND, and macro take-profit multipliers now apply after the minimum is calculated. Merged positions keep their target cap across retries, and tied-target roll-ups place one replacement order. The split preview uses the fees for each half, and invalid manual target edits leave the resting sell in place.
- A stuck buy can no longer prevent take-profits on held positions. Quiet funds can clear an unconfirmed placement after two complete searches, and reconciliation checks fills before replacing a take-profit the exchange can no longer find.
- A stopped fund still shows its market data and open orders. Startup books fills that arrived while it was stopped. Manual writes to a stopped fund run one at a time, with a retry message during a conflicting operation.
- Dry-run funds size entries against their paper balance, retain their simulated state across stops, and keep auto-sizing independent of the real wallet. Live orders sized to available wallet funds leave room for exchange fee holds.
- The macro score follows live market prices and preserves its mode across restarts. Take-profit auto-management ignores small changes, and a fund can recover from a stale REST-latency warning without new requests.
- The fund page and Overview show why buys are blocked. Open Orders and celestial tooltips flag missing take-profits, Open Orders shows average cost under each target, and the completed-cycle count excludes an open, partially sold cycle.

## Dashboard

- Celestial bodies brighten near their take-profit and show recovery or manual-target markers. Tooltips show unrealized P&L, distance to target, and position age. Clicking a body filters Open Orders, and incoming buys appear in frame at a size that reflects their amount.
- Celestial scenes release their graphics context well outside the viewport. Motion is consistent across refresh rates, Pause motion applies across scenes and tabs, and animation, bloom and body-resizing effects render correctly.
- Overview reports totals by quote currency, combining USD-pegged quotes. Fund panels, charts, tooltips and transaction amounts show the pair's quote currency. The fund page moves Cumulative P&L below Position.
- Unapplied settings stay editable and can be saved again. Widened settings limits allow smaller base orders and remove arbitrary caps. The dashboard also avoids duplicate fills and stopped-fund requests, and the gateway compresses and caches built assets.

## UpDown, monitors, and notifications

- UpDown uses fixed indicator weights and records lighter baseline samples when there is no UP call. The scorecard shows accuracy alongside its base rate and sample size, and reports paper-trading results by entry setup.
- Up-dip paper books can trade assumed listings when a quote is missing, with assumed and listed results shown separately. Cost-aware replays share the live candle and paper-book paths. The flush-reversal signal is labeled **unproven**, and pre-spread backtests are hidden until regenerated.
- UpDown charts refresh on new candles and reconnect. Paper resets and restores clear stale signals, swing setup and cooldown state persist appropriately, and screenshot quote recording keeps its preview open when a quote fails. Perp position edits show a preview until saved.
- Sentinel surfaces feed and AI classification failures, chooses an eligible fallback provider, and counts only recent alerts in its banner. Arbitrage rechecks stale books and refreshes reference FX when the home currency changes. A quiet Crypto.com BTC feed can stay connected while heartbeats continue.
- Telegram queues non-critical quiet-hours alerts into a digest. Daily Summary shows activity since the previous report, and alerts cover ledger drift, prolonged engine outages, and repeated Gemini heartbeat failures. Entry and ladder alerts default to off for new notification setups.

## Reliability and upgrades

- The gateway reconnects unresponsive engines, isolates oversized IPC replies, and lets Stop proceed while status reads are busy. Stops flush their running state to disk, and a failed restore rollback keeps trading paused.
- Backup pruning and snapshot checks do less work. Read-only connection and notification tests can run without blocking a backup or restore, and the gateway keeps 90 rotated process log archives per file by default.
- The native upgrade command backs up before updating, skips work when already current, and restarts or reinstalls only what the update needs. Release images pass storage, shutdown, boot, and configuration smoke tests and scans for both supported architectures before the image tags are assigned.

## Umbrel

The Umbrel package stays pinned to the previously published v3.8.0 image for this release PR. A separate manifest update can pin v3.9.0 after the arm64 and amd64 image publication is verified.

## Full changelog

[v3.8.1 to v3.9.0](https://github.com/atomantic/critical-mass/compare/v3.8.1...v3.9.0)
