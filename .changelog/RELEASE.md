# Release v3.11.0 - Standing Order

Released: 2026-12-27

## Upgrade requirements

None beyond the [routine upgrade procedure](https://github.com/atomantic/critical-mass/blob/v3.11.0/UPGRADE.md#routine-upgrade). Native installs still require Node.js 26 or newer and upgrade in place, and saved fund configurations and state files load as before.

- **New buying controls start off:** **Minimum Buy** and **Daily Buy Limit** do nothing until you set them on a fund.
- **Optional cleanup:** Two data folders left over from much older releases, one holding UpDown screenshots of your trading account and one holding AI prompt runs, are no longer used. The [upgrade notes](https://github.com/atomantic/critical-mass/blob/v3.11.0/UPGRADE.md#routine-upgrade) name them; they are safe to delete, and the upgrade does not delete them for you.

## Highlights

- **Minimum Buy:** A fund can now keep buying a set amount every interval even when the market climbs away from its bids.
- **Daily Buy Limit:** Cap how much a fund can buy in any 24 hours, counting only what it still holds.
- **Fleet view on Overview:** Search, filter, sort and compare all your funds, as cards or as a compact table.
- **Faster order work:** Placing or cancelling a ladder, **Collapse All** and restarting a fund with many open orders now take a fraction of the time, so take-profits wait less behind them.
- **Calmer, clearer screens:** UpDown, Sentinel and Arbitrage are split into workspace tabs, live pages use less CPU, and double clicks can no longer send a trading action twice.

## Added

### Buying controls

- **Minimum Buy:** When a fund's filled buys in an interval come to less than **Minimum Buy Amount**, it buys the rest at the ask, paying at most 0.10% above the best offer and staying below its own lowest take-profit.
- **Minimum Buy safeguards:** These buys still obey every cap, pause and spacing setting, wait out wide spreads and sudden price jumps, never catch up on missed intervals, and pause while the fund uses a ladder.
- **Daily Buy Limit:** Single buys shrink to fit the limit and then wait; selling gives room back, ladder buys count toward the limit but are not stopped by it, and the alert is sent at most once a day.
- **Live buying status:** **Entry Status** shows when the next minimum buy is due or what is holding it, and how much was bought in 24 hours and is still unsold.
- **Cost note:** The Minimum Buy settings show the most the chosen amount and interval can spend in a day, before fees.

### Overview, logs and monitors

- **Fleet toolbar:** **Overview** gains fund search, status filters with live counts, an exchange filter, sorting, a Cards/Table switch and direct engine controls, and remembers your filters, sorting and view.
- **Log triage:** Log pages gain search, an **Errors only** filter, copy and download, plain service names, and a button that jumps back to the latest line after you scroll up.
- **Arbitrage settings and history:** The Arbitrage Monitor exposes more of its settings and pages through its full alert history.
- **Sentinel bulk dismiss:** **Dismiss all active** clears current alerts in one step, and dismissed alerts sit behind their own toggle.
- **Tracked trades:** The tracked trades table gains filtering, pages and a delete confirmation.

## Changed

- **Presets wait for Save:** Choosing an aggressiveness preset on the Configuration page now fills in the form, and nothing changes until you press **Save Configuration**.
- **Ladder confirmation:** Placing a ladder by hand now asks you to confirm the order count, price range and budget first.
- **Open position spacing:** **Min Gap From Open Positions %** now ignores tiny leftovers, so positions inside the gap hold back a buy only when together they cost at least a quarter of the base buy size.
- **Workspace tabs:** UpDown separates **Manual Trading** from **Experimental Signals**, Sentinel separates alerts from feeds and settings, and Arbitrage separates monitoring from settings.
- **Notifications stay put:** On-screen messages remain until dismissed, with an optional auto-dismiss and a **Dismiss all** button.
- **Unsaved changes are guarded:** API key, gateway password, AI provider and Add Fund forms warn before discarding what you typed.
- **Form errors appear in place:** Settings and dialogs show validation messages beside the field instead of silently adjusting the value.
- **Quicker startup and recovery:** Price history, order checks and fund health checks now run several requests at a time, and Gemini fill lookups make far fewer requests.
- **Smoother operation:** Backups, restores and saved chart data no longer stall the dashboard or trading engines while files are written.
- **Lighter dashboard:** Hidden tabs stop refreshing, off-screen 3D scenes come to rest, and fund, UpDown and log pages do less work on each live update.
- **Smaller backups:** Full backups no longer include old UpDown screenshots.
- **Container base:** The container image now ships Node.js 26.15.1 with its security fixes.

## Fixed

### Trading and recovery

- **Buy spacing after a fill:** A fund with a minimum buy gap or unsold-wait setting could place its next buy seconds after the previous one filled; it now waits until that fill is recorded.
- **Accepted orders survive interruptions:** Ownership of accepted single and ladder buys is saved reliably, and ladder details stay consistent through resets, cancellations and recovery.
- **Collapse All during a buy:** A buy that fills while a roll-up is cancelling take-profits keeps its new take-profit instead of leaving a sell order nobody tracks.
- **Stopped funds:** Changes to a stopped fund's saved state no longer overlap with recovery.
- **Gemini fees:** A fill whose fee has not settled yet is checked again rather than skipped.
- **Rebuild Ladder preview:** The preview now counts the cash its own resting buys will release, so it matches what the rebuild places.
- **Ladder messages:** Refusals now say when **Max Deployed**, not your balance, is the limit, and show amounts in the fund's own currency.
- **Price history gaps:** A failed download can no longer leave a hole in the middle of long-term price history.
- **Restore preview:** A removed paper fund that still has history is now reported as having saved state.

### Dashboard

- **No duplicate actions:** Rapid clicks or repeated Enter presses on trading, take-profit and backup actions send a single request.
- **Pause banners:** Buys-paused and drawdown banners now say when buying restarts on its own.
- **Long-Term Bias notice:** The Configuration page says when Auto-follow and Cash Pacing have no effect because Long-Term Bias is off.
- **Home currency:** The Arbitrage Monitor uses your home currency throughout.
- **UpDown tracker:** Saving a position updates its P&L straight away, and clearing one asks for confirmation.
- **Small screens:** Wide tables, settings grids and fund controls no longer overflow or clip on phones.
- **Log flush wording:** The Flush dialog now says it clears only the current log and leaves older archives in place.

### Accessibility

- **Keyboard and focus:** Tables and logs scroll from the keyboard, focus is always visible, and page changes and UpDown trade edits move focus where you expect.
- **Screen readers:** Charts stop repeating every live price, saves and deletes are announced, and help buttons appear once per table instead of on every row.
- **Not by color alone:** Charts, badges and selected buttons now use patterns, labels or outlines as well as color.

## Security

- **Private feed addresses:** Sentinel no longer writes feed URLs, which can contain keys or passwords, to the gateway log; clear older logs if you use private feeds.
- **Live connection limits:** The dashboard's live connection now rejects messages split into an excessive number of pieces, which could previously exhaust memory.
- **Container process manager:** A bundled package was updated to clear a denial-of-service advisory (GHSA-rfgr-cjwv-66j6).

## Full Changelog

[Compare v3.10.1 and v3.11.0](https://github.com/atomantic/critical-mass/compare/v3.10.1...v3.11.0)
