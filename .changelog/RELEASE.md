# Release v3.12.0 - Speak Up

Released: 2027-01-01

## Upgrade requirements

Follow the [routine upgrade procedure](https://github.com/atomantic/critical-mass/blob/v3.12.0/UPGRADE.md#routine-upgrade). Native installs still require Node.js 26 or newer.

- **Restart the gateway and engines together, then reload open dashboard tabs.** The fund status format changed.
- **Docker and Umbrel no longer include PM2.** `docker exec ... pm2` commands stop working; use `docker compose logs` or the dashboard. Compose settings, data and logs need no change. Native installs are unaffected.
- **Docker Compose:** create a backup on the **Backups** page before upgrading, so you can [roll back](https://github.com/atomantic/critical-mass/blob/v3.12.0/UPGRADE.md#roll-back-to-the-previous-release).
- **Max Exposure now trims a buy instead of refusing it.** An order or Minimum Buy that does not fit is reduced to the remaining room, if that is still at least a minimum order.
- **Check your default AI provider.** The default now moves to an enabled API provider.
- **Sentinel:** a limit of 0 AI classifications per hour now means none (it previously allowed up to 10), and classification needs a Default Model set on the provider.
- **Old backup archives** may contain hand-made copies of key or config files. Check them before sharing or delete them.

## Highlights

- **You are told when a fund stops buying or fails to start**, and the fund page explains why a buy is not happening instead of showing "Ready".
- **Stuck Gemini and Crypto.com orders now resolve themselves** from trade history.
- **Manual-trade and ledger fixes** close ways to lose a fill, count a buy twice or offer the same asset for sale twice.
- **Safer backups and restores**, with on-demand fund snapshots and a preview of what a restore will change.
- **Bulk fund actions, Transactions search and export, and side-by-side preset comparison.**
- **Much less exchange traffic** and a faster, lighter dashboard.

## Added

- Drawdown Pause and Pause Ended notifications, both on by default; Drawdown Pause is critical and is sent during quiet hours.
- A visible status and an alert when a fund fails to start.
- A **Reconcile Ledger** drawer that puts Manual Trades and Fill Recalculation one click from the coverage warning, Filled Orders and Transactions.
- Selecting several funds to apply Start, Stop and other lifecycle actions at once.
- ID search, date filters, shareable filter links and CSV/JSON export on Transactions.
- Side-by-side comparison of aggressiveness presets, showing which funds an edit affects before you save.
- On-demand fund snapshots, a fund list in the Restore dialog, and a preview of a fund restore before you confirm.
- Testing an AI provider and choosing its models before saving, with warnings when none is ready.
- Alert filtering, bulk dismiss and inline triage for Arbitrage and News Sentinel; Sentinel alerts show which funds they affect.
- Per-setup perp results and the price source in UpDown Scorecard Analysis.

## Changed

- A refused order now sends one alert with the exchange's reason and retries every 10 minutes, instead of alerting every minute.
- Start, Stop, Reactivate, Reopen and Dry Run changes are refused when your screen or the fund is out of date, starting or stopping.
- The ledger relink repair refuses to apply changes while that exchange's engine is running.
- Manual buy imports and recovery links are refused when the buy is already owned or sold; an old pending import of that kind is only logged.
- Signed exchange requests, and AI or news requests that carry data to another origin, no longer follow redirects.
- Gemini volatility now uses the same 4-hour window as other exchanges, so readings can differ slightly.
- Overwriting an unreadable exchange key file now asks for confirmation.
- In Docker, an engine that fails 10 starts in a row stays stopped until the container restarts.
- Confirmations show what will change on config saves, status badges link to the screen that fixes the problem, and API keys open inside the fund workspace.
- UpDown experimental controls have their own tab, and trade history loads newest first in pages.
- Ledger, candle, order-status and balance work makes far fewer exchange requests, and large ledgers, order lists and logs load and save faster.

## Fixed

### Orders, fills and accounting

- Gemini and Crypto.com orders the exchange no longer recognises are settled from trade history after 10 minutes, with safeguards against selling twice.
- Roll up and dust consolidation can no longer lose track of a live sell order and offer the same asset for sale again.
- A failed ledger or manual-trade save no longer loses the fill or reports a retry as saved when it was not.
- A crash during a partial paired import can no longer turn the unsold remainder into free reserves.
- Recovery buys are recorded at the right size, unconfirmed ones are reconciled, and ladder cancels are confirmed against the exchange.
- Manual buys made while a paper engine is running now go to the saved live position.
- Invalid or crossed price quotes are treated as unavailable, so a rejected take-profit is not resubmitted at the same price.
- Interrupted missing-fill scans report failure instead of an all-clear, and ledger drift checks no longer let later fills hide a discrepancy.
- A ladder fund blocked by its asset cap or order limit no longer uses up the exchange rate limit needed for orders.

### Backups, restores and engine safety

- Restoring a single fund no longer lets it resume live trading on its own.
- Restoring certain older backups no longer leaves the app unable to start.
- Failing scheduled backups are shown, and temporary disk, memory or timeout problems no longer mark good backups as corrupt.
- Restores report what failed and which funds were left stopped, and apply the restored backup schedule immediately.
- Removed and closed funds release their exchange connections, and one fund's error no longer blocks the others from shutting down.
- A damaged fund file or sign-in file now gives plain recovery instructions.
- Upgrades that change only container files or other unloaded files no longer stop trading.

### Security and privacy

- Passwords, tokens, cookies and API keys are removed from logs, error messages and on-screen error details.
- Telegram alerts no longer include local folder paths, your account name or state-file text; **Clear token** erases the bot token and queued messages.
- Empty sign-in requests no longer use up login attempts.
- Browser autofill is kept off credential fields, and more screenshot formats have metadata stripped.

### Dashboard and monitors

- A crashing panel no longer takes down the page, and failed pages, charts and panels offer a retry.
- UpDown no longer shows the previous venue's signals after a price source switch, and no longer silently saves an unreadable contract expiry.
- Rejected Crypto.com BTC feed subscriptions reconnect, and Sentinel limits Telegram alerts per poll.
- Keys and a first fund can be added for an exchange missing from the config.
- Keyboard, screen-reader, contrast and narrow-screen layout fixes throughout.

## Full Changelog

[Compare v3.11.1 and v3.12.0](https://github.com/atomantic/critical-mass/compare/v3.11.1...v3.12.0)
