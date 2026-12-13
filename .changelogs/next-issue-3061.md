## Fixed

- **Stopped funds classify their regime once per metrics refresh** — the stopped-fund market data service ran the regime detector on every ticker, so one burst of ticks could satisfy the trend confirmation period and a stopped Gemini BTCUSD fund logged thousands of regime transitions. The regime is now classified once per metrics refresh, matching the running engine.
