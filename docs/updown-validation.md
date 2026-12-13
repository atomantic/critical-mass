# UpDown validation and scorecard ownership

## Reproduce without production writes

```sh
node scripts/validate-updown.js /absolute/path/to/candles.json 0.15 1 > /tmp/updown-report.json
```

Arguments are input file, USD fee per contract **per side**, adverse slippage in basis points, optional warmup minutes (default 10080), and optional fold count (default 3). The input is an array or `{candles: [...]}` of timestamp/open/high/low/close/volume rows. Timestamps are minute bucket starts. The script reads only that file, has no adapter imports or credential access, and writes only stdout. Store output outside live data. Costs are explicit assumptions, not a quoted broker fee schedule.

It fails on gaps, duplicates, unordered timestamps, nonfinite/malformed OHLCV, or insufficient rows. It does not silently repair data. Partial higher-timeframe buckets are discarded. Each signal sees only completed candles; its earliest fill is the following minute open. Replay has an instance clock, not a process-wide Date.now replacement. Each evaluation starts flat and liquidates at the final close with costs. Dollar drawdown includes unrealized P&L and fees at minute closes. No account-equity percentage, Sharpe ratio or leveraged return is invented.

The initial post-warmup block trains the fixed threshold candidates 0/20/30; each subsequent disjoint block tests the choice made on all earlier blocks. Threshold 0 is the published baseline. Each threshold replays the signal engine on its own: it refuses weak composite entries before they can open a composite hold (entries only: an open long is never closed by the threshold, and flush-setup entries are exempt). A hold that qualified before a fold boundary stays a BUY in the next fold's fresh book, whatever its score has faded to. The direction diagnostic uses the threshold-0 replay and, like the live scorecard, never counts a held long as an UP call. This is a policy experiment, not a live engine setting. Ties favor baseline. Signal state is continuous, but trade books reset at fold boundaries. Every fold also reports baseline, one-contract buy-and-hold, and cash. Non-overlapping 15-minute direction targets report coverage, ties, accuracy and always-up accuracy on the same directional samples. SELL counts as a bearish forecast for that diagnostic, not as a simulated short.

## Limits and promotion criteria

This uses BTC spot candles as a proxy for a 0.01 BTC perpetual contract. [Coinbase specifications](https://help.coinbase.com/en/derivatives/perpetual-style-futures/contract-specifications) confirm the size; [Coinbase examples](https://help.coinbase.com/en/derivatives/perpetual-style-futures/examples) distinguish trading from funding P&L. Funding, futures basis, market closures, liquidity/latency, margin/liquidation and tick momentum are not modeled. Weekly/daily slow indicators may lack warmup; seven days cannot warm a 200-hour EMA or a long daily SMA. Minute sampling is not live five-second execution parity. Net P&L includes the stated fees and slippage only. Production paper-book rounding is retained.

The live paper book defaults to a modeled
$0.50 per contract per side and 2 bps of adverse slippage per fill. Set
`UPDOWN_PERP_FEE_PER_CONTRACT` and `UPDOWN_PERP_SLIPPAGE_BPS` in the gateway
environment to change those assumptions. The open mark
includes the modeled cost of closing. Funding is excluded. Existing closed
rounds keep their original P&L. The dashboard identifies totals that include
pre-cost rounds and offers "Reset book" (archive, then start empty) next to that note.

Do not promote a threshold because aggregate P&L or hit rate looks good. Require independent unseen periods across bullish, bearish and choppy markets, sufficient completed trades, realistic fee/funding and execution sensitivity, stable drawdown/exposure, and prospective paper evaluation of the full live adaptive path. Repeatedly inspecting a holdout makes it development data. Directional observations can remain dependent despite disjoint horizons; these counts are not statistical confidence or calibrated probabilities. No candidate is automatically activated.

## Offline evidence summary (2026-09-05 baseline check)

On 20,162 contiguous 1m candles (Aug 2026, 7d warmup, 3 test folds): at $0.15/contract + 1 bp slippage, baseline netted +$21.48 vs buy-and-hold +$153.85 (45 trades, 2 of 3 folds negative, threshold tuning underperformed at +$15.18); at $0.30/contract + 3 bps slippage, baseline flipped to -$4.83 and selected to -$10.59. Apparent aggregate edge is cost-sensitive; do not promote speculative weight or threshold tweaks without multi-regime unseen validation. Use `scripts/validate-updown.js` for execution-cost comparisons.

## Composite hold rule (2026-12-11)

`src/updown/composite-hold.js` keeps a long the composite opened published as BUY (HOLD) through score fades. It closes when any completed 1m bar since it opened (or was last stepped, so bars missed during a restart still count) reaches +0.5% over the entry (the newest 1m close when BUY published), on a composite SELL, or 48 hours after it opened. Target and time exits publish NEUTRAL with `source: 'composite-hold'`. There is no stop loss. The hold is saved inside the stability state. The flush setup does not take over or close a long the composite holds, and the scorecard does not journal a held long with a faded score as an UP call.

Why: the earlier exit fired when the score fell under 12 against an entry near 15. Replayed on Coinbase BTC-USD 1m (Jan 24 – Nov 16 2026; next-minute-open fills, $0.50 per side plus 2 bps), composite longs lasted a median of 7 minutes. The composite score's correlation with the next 15 to 240 minutes of BTC return was 0.006 to 0.016. The target and limit were chosen on Jan 24 – Jun 30 from a small set and checked on Jul 1 – Nov 16. Net is the sum of per-trade percent returns after costs.

| Composite-opened longs | Train trades | Train win % | Train net | Test trades | Test win % | Test net | Worst trade |
|---|---|---|---|---|---|---|---|
| Close on score fade (before) | 932 | 10% | −159% | 870 | 7% | −145% | −2.1% |
| Hold rule | 137 | 87% | −18% | 133 | 83% | −22% | −7.7% |

The rule removes churn; it does not create an edge. It still loses after costs in both periods, and without a stop its worst trades are larger. A +0.25% target with no stop wins about 89% of the time from random entry minutes too, so the win rate reflects the exit, not the entry. The operator's 51 app trades (median +0.12% BTC move, median 25-minute hold) are not reproduced: 37 of their entries came while the trend gate was closed. The dashboard says the signal is unproven.

## Flush-reversal setup (operator dip buy)

The operator's manually logged UP-option wins were almost never composite BUYs: the engine printed NEUTRAL or NO_TRADE_ZONE at the time. Trades are logged after the exit, so the logged time and price are the exit side. Reconstructed against the 1m chart, the winning days share one shape: a sharp 1m flush (roughly 1-3% off the 2h high) to a fresh 24h low, below the prior daily close, with 1m RSI oversold. A bounce followed. The composite reads that moment as bearish, and the 15m/1h trend gate is closed during it.

`src/updown/flush-setup.js` models it as an explicit rule, independent of the composite. Arm on that flush; enter on a 0.15% bounce off the trailing low within 60 minutes; exit at +1% / -1% or after 12 hours; wait 4 hours between entries. An active setup publishes BUY (`source: 'flush-setup'`) until its own exit, which publishes NEUTRAL (CLOSE). A live contract's no-trade zone still suppresses it. After a restart, restore or price source switch, the tracker replays the seeded 1m history to rebuild its arm state, but an entry on any bar before the newest is dropped (its 4-hour cooldown still applies): its entry price would be stale while its exits traded the current tape. An exit of a trade carried across the restart still publishes.

```sh
node scripts/fetch-updown-candles.js --from 2026-01-15T00:00:00Z --to 2026-11-17T00:00:00Z --out /tmp/flush-1m.json
node scripts/backtest-flush-setup.js /tmp/flush-1m.json \
  --split 2026-02-15:2026-04-05,2026-07-10:2026-07-19,2026-08-08:2026-09-26 \
  feePerContract=0.5 slippageBps=2
```

Further arguments are `feePerContract=N`, `slippageBps=N` (defaults: the live paper book's, $0.50 a side and 2 bps) and `param=value` rule overrides. `--split` takes inclusive UTC date ranges and reports the entries inside them (`inSample`) and outside them (`outOfSample`).

The setup is **unproven**. Replay of Coinbase BTC-USD 1m, 2026-01-15..11-16 (average BTC move per entry):

| Period | Entries | Target / stop / timeout | Gross | Net of costs |
|---|---|---|---|---|
| Inside calibration windows | 63 | 36 / 21 / 6 | +0.251% | +0.067% |
| Outside them | 126 | 57 / 57 / 12 | 0.000% | -0.180% |
| Whole period | 189 | 93 / 78 / 18 | +0.084% | -0.097% |

The thresholds were chosen on the calibration windows (the `--split` ranges above), so that row overstates the rule. The replay fills at the exact stop or target price and does not model funding. This is BTC spot movement, not option P&L. Option premium, spread and time decay are not modeled. The rule does not model breakout-style entries. Record the real buy time with **Bought at** on a trade, so future records can be checked against the chart. Without it, `entryTimeSource: 'logged'` marks the price as log-time.

**Expired contract.** An expiry already in the past no longer holds the engine in NO_TRADE_ZONE. Previously a lapsed expiry muted every signal until the contract was re-entered. The result carries `contractExpired: true`, and the dashboard asks for the contract currently being traded. A future expiry still opens the 8h warning and 6h no-trade zones.

## Scorecard ownership

Put pure outcome interpretation, legacy compatibility, semantic journal deduplication,
and historical aggregation in `src/updown/scorecard-analytics.js`. Reuse the indicator
catalog in `src/updown/indicator-config.js` (`shared/indicator-config.mjs`), signal-engine timeframes, and perp-contract sizing.
`src/updown/scorecard.js` owns prediction/outcome construction, scheduling, hydration/recovery,
retention, journal health, and realtime lifecycle.
`src/routes/updown-routes.js` validates request dates and serves the response.
`src/updown/scorecard-journal-reader.js` reads and caches historical journals and analysis.
Live ring-buffer windows remain distinct from historical date ranges, settlement-hour buckets, and raw trends.
Existing scorecard scoring exports and the route heatmap export remain compatibility aliases.
A flush trade is one UP call: its first sample (keyed by the setup's `enteredAt`, journaled as `flushEnteredAt`) is UP
and later samples of the same trade are neutral. Each live window's `baseline` is the share of all sampled outcomes,
UP call or not, that rose past that window's noise floor.

The composite scores with the fixed indicator weights in `src/updown/indicator-config.js`; no scorecard
metric feeds back into the signal. A sample that is not an UP call journals no timeframe scores and
settles each window as a price-only `baselineOnly` outcome, which only the base rate reads. Older
journals hold `trainingOnly` outcomes and `weights` rows from the removed adaptive weights; readers
treat `trainingOnly` like `baselineOnly` and ignore `weights` rows.
