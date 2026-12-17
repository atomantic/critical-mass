# Trend-Led Aggressiveness and Cash Pacing

The **Recommended Aggressiveness** panel on the fund page recommends an aggressiveness level from the long-term price trend and from how much of the fund's cash is used. Two per-fund switches act on it, both off by default:

- **Auto-follow Recommendation** (`aggressivenessAutoFollow`): the running engine applies the recommended level.
- **Cash Pacing** (`autoAggressivenessEnabled`): buys shrink, then space out, as cash runs low.

This replaced the depression-score suggestion, the Auto Aggressiveness size multiplier (which bought more as price fell) and its capital governor. The depression score is still computed (`src/regime/depression-score.js`) and shown in the panel's details, but it no longer affects the level or any order.

Both switches need **Macro Regime** and **Long-Term Bias** on. While either is off, the recommendation, both switches and the advisory are inactive and the panel says why. With both switches off, order sizes and timing are the same as before this feature.

## Recommended level

`computeTrendLevel` in `src/regime/trend-level.js` reads completed daily closes only (the still-forming UTC day is excluded). It needs 220 closes, and the newest completed close must be at most 3 days old. With fewer closes, or older data, there is no recommendation, and Auto-follow holds the fund's level. The long-term store keeps at least 365 days, so a `longTermLookbackDays` below 365 does not shorten this signal.

Three trend votes, one each: close above SMA200; SMA50 above SMA200; SMA200 above its value 20 days earlier.

| Condition | Target |
|---|---|
| 0 votes, or close at or below 90% of SMA200 | Conservative |
| 1 or 2 votes | Moderate |
| 3 votes | Aggressive |
| 3 votes, close above SMA20, and SMA20 above SMA50 | Maximum |

The recommended level is a fold over the candle history, starting at the first day with 220 closes:

- **Down at once.** A lower target is taken on the first completed close.
- **Up after 7 closes.** The level rises one step after 7 consecutive closes whose target is above it, and the count restarts after each step.
- It is not stored, so a restart gives the same answer from the same candles.

**Cash adjustment** (`createCashGate`): while the target has fewer than 3 votes, the recommendation drops one level once used cash reaches 75% and returns when used cash falls below 65%. A 3-vote trend never lowers the level for cash. The gate's state is in memory and starts released after a restart. If the wallet cannot be read, the last gate state applies and it does not step.

Used cash (`computeUsedCash` in `src/regime/cash-pacing.js`) is the larger of the share of `maxUsdcDeployed` already allocated, and 1 minus (spendable wallet quote plus this fund's resting buy holds) over `maxUsdcDeployed`. Resting buys are added back because the wallet balance excludes them. Without a wallet reading it is the allocated share alone. An unusable cap counts as fully used.

## Auto-follow

`createAggressivenessController` (`src/regime/aggressiveness-controller.js`) refreshes after every macro update. With Auto-follow on and the fund running, it applies the recommended level's preset values and sets `aggressiveness`, in memory and through the config save (memory only in dry-run). A stopped fund does not follow and catches up on its next start.

- It writes only the preset keys (`PRESET_KEYS`) and `aggressiveness`. `baseSizeUsdc` is retired from presets, so each fund keeps its own base size.
- With no recommendation, a following fund keeps its level, and reapplies that level's values if the global presets were edited.
- Without a wallet reading it may lower the level but raises it only in an uptrend.
- Each automatic change is logged with its reason and sent as an `aggressiveness_changed` trade event (a notification on by default).
- Every save re-checks under the config write lock that Auto-follow is still on, so a manual save wins.
- `lastError` in the status holds a failed save or an invalid preset, logged once.
- With Auto-follow off, the sustained-divergence advisory runs instead: the recommendation must differ from the current level for `aggressivenessSuggestionHours` (default 6) before one notice (Telegram, off by default), and the dashboard offers **Apply Suggested**. Auto-follow suppresses the advisory.

**What turns Auto-follow off or refuses it** (`applyAutoFollowRules` in `src/routes/config-update.js`):

- A saved change to `aggressiveness` or any preset value turns it off in the same save (the editor shows a notice), unless the same save sets Auto-follow itself.
- It cannot be turned on for a fund whose values match no level: apply a level first. The fund's values decide, not the stored label.

## Cash Pacing

Let `r` = 1 − used cash. The level is the fund's current level; a customized fund uses Moderate's values.

| Level | Reactive size multiplier | Share of remaining cash per ladder |
|---|---|---|
| Conservative | r^1.5 | 25% |
| Moderate, or customized | r | 40% |
| Aggressive | 1 | 100% |
| Maximum | 1 | 100% |

- **Uptrend** (target Aggressive or Maximum): pacing does nothing at any level. Size multiplier 1, normal waits, whole ladder budget. A MARKUP macro multiplier above 0 and below 1 is raised to 1. A multiplier of 0 still pauses entries.
- **Downtrend** (target Conservative): the macro size multiplier is lowered so that macro times the liquidity factor is at most 1, so averaging-down boosts cannot enlarge a buy. This cap applies at every level while Cash Pacing is on, including a hand-set Aggressive or Maximum.
- **Minimum order:** a size that pacing pushed below the minimum order is placed at the minimum, and `minIntervalMs` and `maxIntervalMs` are multiplied by the minimum over the paced size. Neither wait goes past the larger of 24 hours and its configured value. A size that is below the minimum without pacing keeps its normal wait.
- **Ladders:** the share applies to the budget before the ladder is built, for automatic placement, previews and rebuilds. After a ladder's rungs fill, the next may use the same share of what is left, even in the same cycle. Resting ladders are never resized.
- **Single-order fallback:** when the share is below `baseSizeUsdc`, the budget still holds a minimum order, and the share is smaller than the budget, a ladder fund places one reactive order on the stretched wait instead (`evaluateReactiveEntry({ fallback: true })` in `src/regime/regime-entry.js`). The order re-checks on a fresh wallet reading and is skipped if the ladder should decide. If it opens the position, `ladderFallbackOpened` keeps the cycle in ladder mode until the cycle resets. Preview and manual rebuild report that the share is too small.
- With no trend reading (short or stale history, failed update), pacing applies by the fund's level, without the downtrend boost cap.
- Existing caps, risk checks, wallet limits and the one-third-of-remaining limit per order still apply.

While Cash Pacing is on, every entry logs `pace=×<multiplier>` (×1.00 when pacing did not slow it). `entry_placed` always carries `paceMult` (1 while Cash Pacing is off).

## Limits

- Pacing alone never stops buys: a size it cuts below the minimum order is raised to the minimum, on a longer wait. Buys still stop when the cash is gone, when a regime or macro size of 0 pauses entries, or when another guard (caps, risk checks, wallet limits) blocks them.
- It is not a spending cap. Repeated ladders can still spend most of the cash in a long fall.
- A confirmed uptrend uses cash freely, so little may be left when a bear market starts.
- Aggressive and Maximum set by hand are not slowed in a downtrend: their size multiplier is 1 and their ladder share 100%. Only the downtrend boost cap applies to them.
- The 90% rule was chosen after seeing one price fall, in under five months of history. The 7-close delay is a design choice. Both produce false starts and late turns, and nothing here predicts a bottom or a top.
- It does not change accounting, resting orders or take-profits, though a level change applies `mergeProximityScale` like a manual change.

## Retired settings

`autoAggressivenessMinMult`, `autoAggressivenessMaxMult`, `autoAggressivenessGovernorStart` and `autoAggressivenessGovernorEnd` are retired (`RETIRED_REGIME_SETTINGS` in `src/config/config-schema.js`). They are ignored on load, dropped on save, and accepted in old backups. `baseSizeUsdc` is retired from presets (`RETIRED_PRESET_FIELD_RULES` in `src/config/regime-preset-contract.js`); a stored value is ignored and dropped on the next save.

## Where each decision lives

| Decision | Code |
|---|---|
| Votes, targets, fold, stale and short history, cash gate | `src/regime/trend-level.js` |
| Used cash, pace multiplier, ladder share, boost limit, MARKUP lift, wait stretch | `src/regime/cash-pacing.js` |
| Refresh, recommendation text, Auto-follow apply, advisory, status | `src/regime/aggressiveness-controller.js` |
| Paced entry size, stretched waits, ladder budget, single-order fallback | `src/regime/regime-entry.js` |
| Auto-follow save rules | `src/routes/config-update.js` |
| Field defaults, preset keys, level detection | `shared/regime-fields.mjs`, `src/config/regime-preset-contract.js` |

## Replay

`scripts/replay-aggressiveness.js` compares three ways of choosing the level on past daily prices for one fund: a fixed Moderate level, the old depression-score suggestion, and the new rules with Auto-follow and Cash Pacing on.

```
node scripts/replay-aggressiveness.js --exchange <coinbase|gemini|cryptocom> --pair <PAIR> [--days 1095] [--candles FILE]
```

It is read-only and needs no API keys. It reads the fund's saved config (cap, base buy, minimum order, presets) and public daily candles, or a JSON file with `--candles`. `--days` (default 1095, at most 3650) applies to the exchange fetch. It reports how many days of history it covered, and it starts after the trend's 220-day warm-up. For each mode it prints level over time, estimated cash used and lowest cash left (`src/regime/aggressiveness-replay.js`).

Its figures are estimates. What it leaves out that matters most:

- **Macro multipliers.** Live buys are smaller in the macro DECLINE mode (0.4× by default), so the replay can overstate spending in a fall, for the new rules most of all.
- **CAUTION and TREND size scaling.** A level changes only the wait between buys in the replay. Live, it also scales buy size in CAUTION and TREND (at the shipped presets, Conservative buys nothing in TREND).
- **`maxCycleBuys`.** The replay has no limit on buys per cycle.

It also leaves out intraday fills, fees, ladders and volatility scaling. Buys are priced at the day's close, and each lot sells whole at +1.5% on the first later day whose high reaches it. Review it before turning either switch on.
