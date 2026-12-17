# Auto-Aggressiveness via Long-Term Bias

Extends sizing beyond the ~20-day macro window by coupling aggressiveness to multi-year position-in-range so the engine leans heavier when an asset is depressed while avoiding a "max-buy all the way to zero" death spiral.

## Signal design

- **Percentile-of-range (60% weight)** over the trailing `longTermLookbackDays` daily closes (default 365, range 30–1825) — robust to trend, does not chase price down like an MA
- **Drawdown from the highest daily high in the same lookback window (30% weight)** — 0 at the high, 1.0 at 80% or more below it
- **Z-score vs the trailing lookback mean (10% weight)** — statistical sanity check
- Output: a continuous "depression score" `0–1` plus component breakdown, computed by `computeDepressionScore()` in `src/regime/depression-score.js` and surfaced on `src/regime/macro-regime.js` `getState()` (cached daily on disk at `data/<exchange>/long-term-candles-*.json`)

**Design decisions:**
- **Why not 200d MA distance:** the MA descends with price in sustained downtrends (e.g., CRO spent months below its 200d MA).
- **Deferred:** market-backdrop co-signal (BTC/ETH percentile) is intentionally excluded.

## Observe & Advisory behavior

- Dashboard **Long-Term Bias** panel shows the depression score, component breakdown, `Suggested: <level>` badge, and, when the suggestion differs from the current preset, a one-click **Apply Suggested (<level>)** button.
- **Sustained divergence advisory:** fires once per stable current/suggested preset pair when a suggestion differs by at least one level for `aggressivenessSuggestionHours` (default **6**, range **0.01–720** hours). Tracked server-side (`src/regime/macro-regime.js`); flapping, missing observations, custom sizing, config changes, and restarts reset the dwell timer.
- Optional Telegram notification (**Notifications → Aggressiveness Suggestions**, off by default; respects quiet hours).

## Cash Pacing (`autoAggressivenessEnabled`, default `false`)

Replaces the old depression-score size multiplier and its capital governor, which bought more as price fell. Pacing applies only while Macro Regime and Long-Term Bias are on, and never in an uptrend (all three long-term trend signals up). The rules live in `src/regime/cash-pacing.js`; `src/regime/aggressiveness-controller.js` answers for the fund.

- **Reactive size:** sizer size × macro multiplier × pace, where pace is `r^1.5` at Conservative and `r` at Moderate or a customized fund (`r` = 1 − cash used), and 1 at Aggressive and Maximum. A paced size below the minimum order is raised to it, and both waits stretch by how far pacing cut it (at most to the larger of 24 hours and the configured wait). A zero regime or macro size stays zero.
- **Macro multiplier while pacing:** in a downtrend, macro × liquidity boosts are capped at 1; in an uptrend, a MARKUP cut is lifted to normal size.
- **Ladders:** one ladder may use 25% (Conservative) or 40% (Moderate) of the remaining cash, for automatic placement, previews and rebuilds alike. When that share is below `baseSizeUsdc`, automatic entry takes the reactive path instead and the preview or rebuild explains why. Resting ladders are never resized.
- Each placed entry logs `pace=×<mult>` while pacing and emits `paceMult` on `entry_placed`.
- The old `autoAggressivenessMinMult`, `autoAggressivenessMaxMult`, `autoAggressivenessGovernorStart` and `autoAggressivenessGovernorEnd` settings are retired: dropped on load and save, and accepted in old backups.
