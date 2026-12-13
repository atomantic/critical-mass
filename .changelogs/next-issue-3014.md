## Fixed

- **Arbitrage monitor venue data is now covered by tests** — the public order-book sources for Coinbase, Gemini, Crypto.com and Kraken, and the reference FX rates, have deterministic unit tests for their market filters, depth limits, error responses and rate inversion.
- **Developer scripts** — the React 19 browser smoke script no longer runs when it is imported, and the candle fetcher times out stalled requests and rejects malformed `--from`/`--to` dates instead of exiting silently. Browser perf audits label the arbitrage, BTC feed, gateway and legacy DCA endpoints correctly.
