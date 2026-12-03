# UpDown validation and code inventory

## Reproduce without production writes

```sh
node scripts/validate-updown.js /absolute/path/to/candles.json 0.15 1 > /tmp/updown-report.json
```

Arguments are input file, USD fee per contract **per side**, adverse slippage in basis points, optional warmup minutes (default 10080), and optional fold count (default 3). The input is an array or `{candles: [...]}` of timestamp/open/high/low/close/volume rows. Timestamps are minute bucket starts. The script reads only that file, has no adapter imports or credential access, and writes only stdout. Store output outside live data. Costs are explicit assumptions, not a quoted broker fee schedule.

It fails on gaps, duplicates, unordered timestamps, nonfinite/malformed OHLCV, or insufficient rows. It does not silently repair data. Partial higher-timeframe buckets are discarded. Each signal sees only completed candles; its earliest fill is the following minute open. Replay has an instance clock, not a process-wide Date.now replacement. Each evaluation starts flat and liquidates at the final close with costs. Dollar drawdown includes unrealized P&L and fees at minute closes. No account-equity percentage, Sharpe ratio or leveraged return is invented.

The initial post-warmup block trains the fixed threshold candidates 0/20/30; each subsequent disjoint block tests the choice made on all earlier blocks. Threshold 0 is the published baseline. Higher thresholds suppress weak BUY calls (including closing if already long). This is a policy experiment, not a live engine setting. Ties favor baseline. Signal state is continuous, but trade books reset at fold boundaries. Every fold also reports baseline, one-contract buy-and-hold, and cash. Non-overlapping 15-minute direction targets report coverage, ties, accuracy and always-up accuracy on the same directional samples. SELL counts as a bearish forecast for that diagnostic, not as a simulated short.

## Limits and promotion criteria

This uses BTC spot candles as a proxy for a 0.01 BTC perpetual contract. [Coinbase specifications](https://help.coinbase.com/en/derivatives/perpetual-style-futures/contract-specifications) confirm the size; [Coinbase examples](https://help.coinbase.com/en/derivatives/perpetual-style-futures/examples) distinguish trading from funding P&L. Funding, futures basis, market closures, liquidity/latency, margin/liquidation, tick momentum and adaptive live weights are not modeled. Weekly/daily slow indicators may lack warmup; seven days cannot warm a 200-hour EMA or a long daily SMA. Minute sampling is not live five-second execution parity. Net P&L includes the stated fees and slippage only. Production paper-book rounding is retained.

The live paper book and `scripts/updown-pnl-snapshot.js` default to a modeled
$0.50 per contract per side and 2 bps of adverse slippage per fill. Set
`UPDOWN_PERP_FEE_PER_CONTRACT` and `UPDOWN_PERP_SLIPPAGE_BPS` in the gateway and
snapshot command environments to change those assumptions. The open mark
includes the modeled cost of closing. Funding is excluded. Existing closed
rounds keep their original P&L. The dashboard identifies totals that include
pre-cost rounds, and the snapshot reports `MIXED_COST_BASIS` for those books.

Do not promote a threshold because aggregate P&L or hit rate looks good. Require independent unseen periods across bullish, bearish and choppy markets, sufficient completed trades, realistic fee/funding and execution sensitivity, stable drawdown/exposure, and prospective paper evaluation of the full live adaptive path. Repeatedly inspecting a holdout makes it development data. Directional observations can remain dependent despite disjoint horizons; these counts are not statistical confidence or calibrated probabilities. No candidate is automatically activated.

## Observed offline evidence (2026-09-05 audit)

Input SHA-256: `a7e501a23b865253361afd9ae16ea65518aabee96633a94420552e43d52d3bc7`.
20,162 contiguous minute candles, 2026-08-08 04:10 through 2026-08-22 04:11 UTC. These are historical cached data, not current live results. Seven days warmup; three test folds; $0.15 per contract per side and 1 bp slippage.

| Test interval (UTC) | Selected threshold | Selected net USD | Baseline net USD | Buy-and-hold net USD |
| --- | ---: | ---: | ---: | ---: |
| Aug 16 22:10 – Aug 18 16:10 | 0 | -1.21 | -1.21 | 18.45 |
| Aug 18 16:10 – Aug 20 10:10 | 20 | 34.61 | 40.91 | 70.14 |
| Aug 20 10:10 – Aug 22 04:12 | 0 | -18.22 | -18.22 | 65.26 |
| Sum of separate flat-start folds | | 15.18 | 21.48 | 153.85 |

A cost stress run at $0.30 per contract per side and 3 bp slippage produced **-$4.83 baseline / -$10.59 selected** across the same test folds, demonstrating that the apparent aggregate edge is cost-sensitive.

Baseline completed 45 trades. Two of three folds lost money. The threshold candidate underperformed baseline; baseline underperformed buy-and-hold on this rising-price sample, with very different exposure. No return-seeking coefficient changes were promoted. Directional samples numbered only 14/28/9 per fold, with 71.4%/71.4%/44.4% hit rates: insufficient evidence of a reliable edge. A second, larger cache was rejected for invalid continuity at row 12,562 rather than generating a misleading result.

## Flush-reversal setup (operator dip buy)

The operator's manually logged UP-option wins were almost never composite BUYs: the engine printed NEUTRAL or NO_TRADE_ZONE at the time. Trades are logged after the exit, so the logged time and price are the exit side. Reconstructed against the 1m chart, the winning days share one shape: a sharp 1m flush (roughly 1-3% off the 2h high) to a fresh 24h low, below the prior daily close, with 1m RSI oversold. A bounce followed. The composite reads that moment as bearish, and the 15m/1h trend gate is closed during it.

`src/updown/flush-setup.js` models it as an explicit rule, independent of the composite. Arm on that flush; enter on a 0.15% bounce off the trailing low within 60 minutes; exit at +1% / -1% or after 12 hours; wait 4 hours between entries. An active setup publishes BUY (`source: 'flush-setup'`) until its own exit, which publishes NEUTRAL (CLOSE). A live contract's no-trade zone still suppresses it.

```sh
node scripts/backtest-flush-setup.js /absolute/path/to/1m-candles.json [param=value ...]
```

Calibration on Coinbase BTC-USD 1m (2026-02-15..04-05, 07-10..07-19, 08-08..09-26; 107 days): 61 entries, 35 target / 20 stop / 6 timeout. Average +0.27% BTC per entry. Unconditional entries under the same exits averaged -0.05%. Each period was positive on its own (+0.27 / 0.00 / +0.31). This is BTC spot movement, not option P&L. Option premium, spread and time decay are not modeled. The rule does not model breakout-style entries. Record the real buy time with **Bought at** on a trade, so future records can be checked against the chart. Without it, `entryTimeSource: 'logged'` marks the price as log-time.

**Expired contract.** An expiry already in the past no longer holds the engine in NO_TRADE_ZONE. Previously a lapsed expiry muted every signal until the contract was re-entered. The result carries `contractExpired: true`, and the dashboard asks for the contract currently being traded. A future expiry still opens the 8h warning and 6h no-trade zones.

## Inventory and findings

Inventory found 104 source/engine files. This was a focused behavioral audit with a full regression-suite run, not a claim that all code or exchange interactions are defect-free.

| Area | Producer/consumer path inspected | Outcome |
| --- | --- | --- |
| Market data | adapters → candle aggregator → completed timeframe replay | New strict offline input checks and complete-bucket aggregation; live market feed untouched |
| Predictor | indicators/divergence/pivots → signal engine → gates/stability → service | Fixed expired expiry becoming Infinity; added isolated replay clock; no speculative weight tuning |
| Paper execution | signal actions → perp book → service/scorecard | Invalid close previously erased lots; now preserves all state for a valid retry |
| Existing backtest | cached candles → baseline simulation → stats/output | Fixed warmup-only evaluation and backdated fill timestamps; replaced invalid percentage drawdown with `maxDrawdownUsd` (JSON field change) |
| Evaluation | scorecard outcomes → adaptive weights/by-hour metrics → engine | Live adaptive loop remains outside baseline harness; outcome accuracy is not proof of net profitability |
| Active DCA | adapter cancellation → partial fill ingestion → body resizing/tracking | Unconfirmed partial-sell cancellation result is ignored; tracked separately as [issue #316](https://github.com/atomantic/critical-mass/issues/316), no live order mutation in this audit |
| Runtime | PM2 gateway and three exchange engines plus UI | All five online at initial inspection; data/configuration files not modified |

The older `backtest-updown.js` remains a zero-cost, same-close diagnostic; use the new validator for execution-cost comparisons. The active DCA finding needs terminal-status reconciliation and polling/WS/restart race fixtures before rollout. No production orders, balances, grants or state files are edited by this work.

## Scorecard ownership

Put pure outcome interpretation, legacy compatibility, semantic journal deduplication,
and historical aggregation in `src/updown/scorecard-analytics.js`. Reuse the indicator
catalog in `indicator-config.js`, signal-engine timeframes, and perp-contract sizing.
`scorecard.js` owns prediction/outcome construction, scheduling, hydration/recovery,
retention, journal health, adaptive weights, and realtime lifecycle.
`routes/updown-routes.js` validates request dates and serves the response.
`src/updown/scorecard-journal-reader.js` reads and caches historical journals and analysis.
Live ring-buffer windows, prediction-hour buckets, and weighted indicator training
remain distinct from historical date ranges, settlement-hour buckets, and raw trends.
Existing scorecard scoring exports and the route heatmap export remain compatibility aliases.
