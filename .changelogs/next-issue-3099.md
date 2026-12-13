## Fixed

- **Merge take-profit cap holds on retry** — when a merged body's first take-profit placement failed or was deferred, the retry could place it above the cap you were shown (for example a 3% target instead of the 2% merge cap). The cap now carries through to the placement that succeeds.
- **Cycle count no longer includes the open cycle** — Recalculate and startup counted the live cycle as completed once half of it had sold, so "Cycles" read one high until the next restart. The open cycle is counted only once its sells cover all of its buys, and Recalculate's Completed Cycles table no longer lists a half-sold open cycle.
