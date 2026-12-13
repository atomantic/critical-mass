## Fixed

- **Dry-run funds show their paper lifecycle on the fund list** — the fund list now reads a dry-run fund's simulated state instead of its live state file, so Draining and Closed badges match the paper fund.
- **Adding a fund reports real server errors as server errors** — a disk-full, permission or lock failure while creating a fund now returns a 500 and is logged, instead of a misleading "bad request". Duplicate pairs still return 409 and invalid input still returns 400.
- **One unreadable fund no longer drops the Telegram daily summary** — a corrupt fund state file now shows a warning line for that fund while healthy funds are still reported and the daily counters still reset. Dry-run funds report their paper P&L in the summary.
