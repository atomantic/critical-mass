# Auto-Aggressiveness via Long-Term Bias

Extends sizing beyond the ~20-day macro window by coupling aggressiveness to multi-year position-in-range so the engine leans heavier when an asset is depressed while avoiding a "max-buy all the way to zero" death spiral.

## Signal design

- **Percentile-of-range (60% weight)** over the trailing `longTermLookbackDays` daily closes (default 365, range 30–1825) — robust to trend, does not chase price down like an MA
- **Drawdown from the highest daily high in the same lookback window (30% weight)** — 0 at the high, 1.0 at 80% or more below it
- **Z-score vs the trailing lookback mean (10% weight)** — statistical sanity check
- Output: a continuous "depression score" `0–1` plus component breakdown, computed by `computeDepressionScore()` in `src/regime/depression-score.js` and surfaced on `src/regime/macro-regime.js` `getState()` (cached daily on disk at `data/<exchange>/long-term-candles-*.json`)

**Design decisions:**
- **Why not 200d MA distance:** the MA descends with price in sustained downtrends (e.g., CRO spent months below its 200d MA).
- **Why not preset switching:** presets are a human UX abstraction; internally auto mode outputs a smooth scalar (`src/regime/auto-aggressiveness.js`) to avoid threshold whiplash.
- **Deferred:** market-backdrop co-signal (BTC/ETH percentile) is intentionally excluded.

## Observe & Advisory behavior

- Dashboard **Long-Term Bias** panel shows the depression score, component breakdown, `Suggested: <level>` badge, and, when the suggestion differs from the current preset, a one-click **Apply Suggested (<level>)** button.
- **Sustained divergence advisory:** fires once per stable current/suggested preset pair when a suggestion differs by at least one level for `aggressivenessSuggestionHours` (default **6**, range **0.01–720** hours). Tracked server-side (`src/regime/macro-regime.js`); flapping, missing observations, custom sizing, config changes, and restarts reset the dwell timer.
- Optional Telegram notification (**Notifications → Aggressiveness Suggestions**, off by default; respects quiet hours).

## Auto sizing (`autoAggressivenessEnabled`, default `false`)

- Multiplies each entry's size by a smooth linear curve over the depression score on top of the macro-regime multiplier: `autoAggressivenessMinMult` (score `0`, default **0.5**) to `autoAggressivenessMaxMult` (score `1`, default **1.5**).
- **Capital governor (mandatory):** `deployed = totalCostBasis / maxUsdcDeployed`. Boost above `×1.0` fades linearly from `autoAggressivenessGovernorStart` (default **0.4**) to zero at `autoAggressivenessGovernorEnd` (default **0.9**). Only removes boost — never shrinks a below-neutral multiplier further.
- **Freshness guard:** stays neutral (`×1.0`) when data is unavailable, unready, stale, or the newest long-term daily candle is older than 3 days.
- **Scope & ladder allocation:** applies to reactive entries and ladder entries (including `ladderAutoSwitch`), previews, and rebuilds; never resizes existing resting orders. Ladder rungs are scaled nearest-to-farthest with the governor counting `(allocated capital + earlier planned rung commitments) / maxUsdcDeployed` (including unbooked cancel-time fills during rebuild). Sub-minimum scaled rungs are omitted without redistribution; total never exceeds remaining deployed cap or available exchange quote balance.
- **Config keys (`shared/regime-fields.mjs`):** `autoAggressivenessEnabled` (`false`), `longTermLookbackDays` (`365`), `longTermUpdateIntervalMs` (`3600000`), `aggressivenessSuggestionHours` (`6`), `autoAggressivenessMinMult` (`0.5`), `autoAggressivenessMaxMult` (`1.5`), `autoAggressivenessGovernorStart` (`0.4`), `autoAggressivenessGovernorEnd` (`0.9`).
- Each placed entry logs `auto=×<mult>(gov <g>)` and emits `autoSizeMult` on `entry_placed`.
