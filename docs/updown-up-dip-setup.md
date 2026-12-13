# UpDown Up-only dip setup (paper)

`src/updown/up-dip-setup.js` turns the operator's manual Crypto.com UpDown method
into explicit ENTER / ADD / EXIT / HOLD / STAND_ASIDE recommendations. It is Up-only
and **paper-only**: `src/updown/up-dip-paper.js` keeps a simulated book on
Crypto.com index candles and `/updown` shows it (Up Dip Setup panel). No code path
places, modifies or cancels an order.

## Data

- Trades: 44 app orders → 51 buy→sell cycles (Feb 19 – Nov 15 2026), 50 wins,
  1 loss, +$3,638.08. Imported into the trade log by
  `scripts/import-updown-app-history.js` (dry run by default).
- Candles: Coinbase BTC-USD 1m, Jan 15 – Nov 16 2026 (439k bars), fetched from the
  public market endpoint by `scripts/fetch-updown-candles.js`. The backtests use these; the
  live book uses Crypto.com (see Live data below).

## Costs: the app's spread

The app quotes Up and Down either side of the market. On $2000 ranges two screenshots
(2026-11-23, 14:58 and 14:59) both showed a $98 gap, $49 a side. Across 124 recorded fills
(Feb-Nov 2026), buys were a median $34 above Coinbase's price and sells $35 below, stable
under clock shifts of up to a minute; eight $500-range fills showed about $0. A $2000
contract moves $0.50 per BTC dollar, so $35 a side costs $17.50 a contract each way on top of
the fee. The operator's recorded trades already include it.

`src/updown/app-pricing.js` charges it when opening and closing, in the paper books, the
operator's contract and the backtests. Knock-outs and expiry settle without it. An open
position closes at the larger of its entry spread and the current one. Shipped rule, out of
sample (May-Nov): +$791 with no spread, −$6,342 at $35, −$7,980 at $49.

`src/updown/app-quotes.js` keeps quotes the operator confirms (`data/updown/app-quotes.json`):
from an Up select screenshot in Contract Setup, or typed in on the Up Dip panel. Nothing is
recorded without **Record quote**. The newest quote for a range applies for 24 hours, then $35
a side ($2000) or $10 a side ($500). Checks catch misread digits (centering on the shown price, Max
Loss, the week's grid, distance from Coinbase, a $2000 spread under $5); an older screenshot needs
the time it was taken. **Remove last quote** takes back a mistake, such as a wrong first floor that
would otherwise set the week's grid.

**Listed contracts.** $2000 floors use one $400 grid per expiry week (all 13 weeks traded),
offset differently each week. One quote for the current expiry teaches it; the rule then picks
the grid floor nearest `price − floorOffset`, between $300 and $1,900 below price. With no
quote for the week the paper books assume the listing (floor rounded down to $100, the spread in
force, $35 without a fresh quote), mark the cycle `assumedListing`, and total those cycles apart
from listed ones (`summary.assumed` / `summary.listed`). A backtest report priced without a spread
is reported as `backtest: {stale: 'pricing'}` and not shown.

**Not established:** which price the app knocks out on, that Down is the Up close price, and
why the spread varies. Each quote stores Coinbase and the index beside the app's shown price;
the panel compares them from ten quotes. Nothing switches automatically.

## Live data

The books read the Crypto.com candles UpDown uses (`src/updown/cryptocom-candles.js`): 1m bars
from the `BTCUSD-INDEX` values the gateway already streams (at least 30 in the minute), seeded
from Crypto.com `BTC_USD` candles and any recorded index minutes. A thinner minute uses its
`BTC_USD` candle, flagged as a substitute, or after two minutes of asking is left out as a gap; so
is an index minute whose volume neither the trade socket nor a `BTC_USD` candle supplies. A
substitute feeds the indicators and can fill a pending EXIT. The books start on the seeded bars
once Coinbase has confirmed them, or after two minutes without its answer. A substitute
opens nothing, and knocks out only if Coinbase touched the same bound in that minute. The
Coinbase witness is the gateway's own 1s bars when they cover the whole minute, else a request
the substitute waits up to two minutes for. If Coinbase stays unknown, a floor touch is taken
as the loss and a ceiling touch is not taken as the gain; such a cycle is marked `uncertain`. A gap
drops a pending ENTER or ADD and keeps a pending EXIT, unless the contract expired inside it:
then it settles there, also `uncertain`. After a gap the candle buffers are filled in again for the
indicators, and the rule gives no advice while more than five minutes of its last hour are missing. The book settles on these bars
(provisional); a bound only one source touched is recorded as `TOUCH_MISMATCH`, and a
knock-out stores `coinbaseTouched`.

## Contract model (verified on every app fill)

- Up value = maxPayout × (BTC − floor) / (ceiling − floor), clamped to
  [0, maxPayout]; maxPayout 1000 on $2000 ranges, 500 on $500 ranges; no time decay.
- $1.99 per contract per side, already inside the app's fill amounts.
- Floor touch → 0, ceiling touch → maxPayout − fee, otherwise settle at the
  expiry price with proceeds floored at $0. Expiry: Saturday 04:00 America/New_York.
- "Widest range, lowest listed floor" is modeled as floor ≈ price − $1,500
  (the operator's $2000-range entries sat a median $1,440 above the floor). That
  puts the ceiling ~$500 above entry and makes one contract a $0.50/BTC-dollar
  long whose round-trip fee equals an $8 BTC move.

## What the operator's trades look like (labels at each fill)

| | n | drop from 60m high | vs 1m EMA20 | vs 15m EMA20 | vs 1d EMA20 | 1m RSI |
|---|---|---|---|---|---|---|
| entry | 51 | median 0.40% | 0.00% | +0.09% | −3.2% | 49 |
| add | 28 | 0.60% | −0.09% | −0.38% | −4.7% | 44 |
| exit | 51 | 0.15% | +0.13% | +0.31% | −3.1% | 63 |

Entries are turns after a dip back to the 1m EMA (35/51 on a green 1m bar), not deep
oversold prints. Exits are recoveries above the 1m EMA. 20 of 51 entries had fewer
than 3 days to expiry; the only loss was entered ~11h before expiry.

## Backtest (`scripts/backtest-up-dip.js`)

The Appendix A results predate the spread (`--spread 0` reproduces them). `--spread` defaults to 35;
`--listing grid` limits floors to the weeks whose grid is known.

The simulation drives the live paper book (`createUpDipPaper`) over precomputed features, so it
records cycle money to the cent as the book does.

Decide at each 1m close, fill at the next 1m open, formula + fees, knock-outs on the
bar's high/low (floor first when both), expiry settlement. Every dip in the period
is eligible, not only the operator's. Train Feb 15 – Apr 30, held out May 1 – Nov 16.
Parameters were selected on train only (pnl / drawdown over a 108-point grid);
`minDaysToEnter` 3 is the operator's stated rule (train preferred 1).

The results table, the monthly split and the operator-entry overlap are in Appendix A.

## Verdict

**The edge is not robust out of sample.** The high win rate is a short-volatility
payoff: ~$30 wins against full-cost floor knock-outs of ~$790, so break-even
needs ~96% wins. Out of sample the train-selected rule lost money. The shipped
3-day variant was slightly positive (+$3.55/cycle with a $3.5K drawdown), but that
is within noise and four of its ten months lost money. Loss stops made it worse.
The dip filter beats random green-bar entries, but in test it earned about the same
per trade. The operator's real record (51 selective trades, 50 wins) implies
discretion the rule does not capture: which weeks to trade, and when not to.
Watch the paper panel for consistency before considering anything live. Do not
automate it.

## Selection research summary (2026-11; script removed)

The research script `scripts/research-up-selection.js` was removed after this investigation finished (last version at commit `a94cb59a`). Findings that still stand, across the operator's 51 entries, 537 stateless rule entries and 3,000 random minutes:

- **Operator vs rule (AUC 0.75–0.83):** the operator enters after a dip stabilizes, while the rule fires mid-dip.
- **Winners vs knock-outs:** no stable out-of-sample separator exists, and copying the stabilization filters lost money or barely traded.
- **Daily-trend filter (post hoc; test visible when chosen):** blocking entries more than 4% below the 1d MA50 would have improved the test period, but it would also have blocked winning operator trades. **Not shipped** in the base rule; it runs only as the shadow paper book below.

## Shadow paper book: daily-trend filter (live test)

Because the daily-trend filter was found after the held-out results were visible,
it runs as a second, separately labelled paper book instead of changing the rule.
`src/updown/up-dip-trend-filter.js` wraps the same `decideUpDip` decision:

- ENTER → STAND_ASIDE and ADD → HOLD while BTC is more than 4% below the simple
  average of the last 50 completed Crypto.com daily closes (sourced via
  `src/updown/cryptocom-candles.js` `getWitnessedCandles`). EXIT, HOLD and
  knock-outs are unchanged, so an open shadow position exits exactly as in the
  base book.
- With fewer than 50 daily candles the book shows "insufficient daily history" and
  blocks new entries rather than guessing.
- Threshold: `UPDOWN_SHADOW_MAX_BELOW_SMA_PCT` (gateway env, default 4; applies to Shadow only).

State: `data/updown/up-dip-paper-shadow.json`, separate from
`data/updown/up-dip-paper.json`; the base book's file and tally are untouched.
`GET /api/updown/up-dip` returns the base book at the top level as before plus
`shadow` (its own position, tally, cycles and `filter`: `sma`, `distancePct`,
`blocking`, `sufficient`, `dailyCandles`). `/updown` shows it under the base panel
as "SHADOW · PAPER ONLY · daily-trend filter". Paper only, BTC Up only; nothing
places orders.

## Swing paper book: flush entry, multi-day hold (live test)

`src/updown/swing-dip-setup.js` runs as a third paper book (`data/updown/up-dip-paper-swing.json`,
`swing` on `GET /api/updown/up-dip`). It enters on the flush-reversal setup (`src/updown/flush-setup.js`)
instead of the small dip rule, with at least 3 days to expiry and the same 50d Crypto.com daily-trend
filter (fixed `DAILY_TREND_PARAMS` 4% threshold; does not read `UPDOWN_SHADOW_MAX_BELOW_SMA_PCT`). It buys one $2000 contract with its floor about `floorOffset` below price: the floor
knock-out is the stop and the ceiling knock-out is the win. Its only rule exit is a sale at the
bid after `maxHoldMin`; it never adds. Each flush entry signal resets the flush tracker, and the
next may come 60 minutes later. With no quote recorded for the week it assumes the listing (floor
rounded to $100, default spread) and marks the cycle `assumedListing`.

`scripts/backtest-swing-dip.js` drives the live book code (`createUpDipPaper` with the swing rule)
over the 1m cache. Weeks in the order history use their real $400 grid; other weeks run at all
four grid positions and the results are averaged. The replay counts every closed cycle.
Selection uses only cycles that closed before the split, with a minimum of 20 average train
trades and a preference for the larger floor offset when it is within $100 of the top train P&L.
Held-out results use cycles that opened at or after the split. A go verdict requires the chosen
setting to earn positive P&L in both periods. Regenerate older Swing reports to display them in
the dashboard with this methodology.

Appendix B contains the method notes and results table for the 2026-12-11 corrected replay.

The rule chose $500 / 72h and the verdict was **go**, but only just: its test P&L is about
break-even and depends on the grid position. $700 did better on test at every grid position. That
was seen only on test, so it was not used to choose (doing so would make the test period
development data). The live book runs $500 / 72h. Treat both as unproven until the live paper
record has enough cycles.

## Market signal vs paper book

`latest.decision` is the paper book's own action given its position and cooldown;
`latest.signal` is the rule evaluated as if flat, and `lastEntrySignal` keeps the most
recent ENTER (usually a one-bar window). Only `decision` fills; the paper book and its
tally are unchanged. An open paper position can mask ENTER signals; the masked signals
are replayed in Appendix C.

Signals can overlap in time, so these are not independent trades. The panel cautions on
an ENTER while the paper book is holding. The paper book's 4% exit applies only to its own position.

## Operator contract

`src/updown/up-dip-held.js` applies the same exit rule to a contract the operator enters
by hand (floor, range, contracts, total cost with fees) on `/updown`, valued at what closing
would pay after the spread:
`PUT` / `DELETE /api/updown/up-dip/held`, reported as `held` on `GET /api/updown/up-dip`.
State: `data/updown/up-dip-held.json`. It answers HOLD or EXIT, never ADD; CHECK APP when
Coinbase or the Crypto.com index touched the floor or ceiling since the fill was saved, naming
which (index and Coinbase touches are both remembered); EXPIRED after expiry; and STALE, with no P&L, when the newest evaluated candle
is over three minutes old. It places no orders and does not feed the paper book.

## Resetting a paper book

A book records how it was priced. One that traded under other pricing, or that cannot be read,
is frozen: it still evaluates the market, so the contract panel keeps its advice, but it trades
and writes nothing until it is reset.

Reset it from the dashboard: the frozen book's alert has a "Reset book" button (behind a
confirmation that names the book and its P&L). The gateway keeps running. The reset archives the
whole state, including any open position and its mark, to `data/updown/archive/<state file name>-<iso>.json`,
then starts the book empty and resumes it; the panel shows the archive in one line. It is also
`POST /api/updown/paper/reset {book}` with `book` set to `main`, `shadow`, `swing` or `perp` (the perp
paper book archives to `perp-<iso>.json`). The route answers 409 and writes nothing during a price
source hold or a backup/restore.

A swing reset also starts its flush tracker over, cooldown included; restarts and restores keep
the tracker (`rule` in the book file). A perp reset also drops the composite hold and any active
flush setup so neither reopens the lot; the perp flush cooldown stays.

## Appendix: dated results

These tables were moved out of the sections above. They are dated evidence, not current configuration.

### Appendix A: Up-only backtest (`scripts/backtest-up-dip.js`; predates the $35 spread)

| params | set | cycles | win rate | P&L | worst | max DD | floor KOs |
|---|---|---|---|---|---|---|---|
| shipped defaults (3 days) | train | 158 | 98.1% | +$5,158 | −$796 | $1,507 | 3 |
| shipped defaults (3 days) | **test** | 223 | 94.6% | **+$791** | −$790 | **$3,473** | 12 |
| train-selected (1 day) | train | 251 | 98.0% | +$8,160 | −$796 | $1,331 | 5 |
| train-selected (1 day) | **test** | 390 | 93.3% | **−$2,295** | −$790 | $4,393 | 26 |
| baseline: any green 1m bar | test | 1,410 | 93.5% | −$7,318 | −$802 | $9,942 | 90 |
| train-selected + 30% stop | test | 451 | 82.9% | −$1,100 | −$347 | $2,559 | 0 |

Monthly (defaults): Feb −$1,398, Mar +$3,498, Apr +$1,788, May +$453, Jun −$1,584,
Jul −$474, Aug +$1,388, Sep +$642, Oct +$387, Nov −$183.

Operator entries caught (a simulated fill within ±30 min): 6 of 43 in train and
2 of 7 in test with defaults; about 95% of simulated entries were not near an
operator entry.

### Appendix B: Swing corrected replay (2026-12-11)

Corrected replay on 2026-12-11 used Coinbase 1m candles from Jan 15 to Nov 16, 2026 and a
Sep 1 split. It applied a $35 spread and $1.99 fee per side. The 50-day filter had enough
history from about Mar 6. P&L is per contract, averaged over grid positions.

| Floor offset | Max hold | Train trades | Train win % | Train P&L | Test trades | Test win % | Test P&L (grid range) |
|---|---|---|---|---|---|---|---|
| **$500** | **72h** | 37.8 | 36.4% | **+$3,402** | 14.3 | 28.1% | **+$51** (−$461 to +$338) |
| $500 | 24h | 37.8 | 35.8% | +$2,086 | 14.3 | 35.1% | +$7 (−$567 to +$238) |
| $700 | 72h | 30.8 | 46.4% | +$2,877 | 12.8 | 47.3% | +$1,040 (+$735 to +$1,471) |
| $700 | 24h | 30.8 | 44.7% | +$1,732 | 12.8 | 47.3% | +$737 (+$385 to +$1,043) |

### Appendix C: Signals masked by an open paper position

Until 2026-11-23 the panel showed only the book decision, so an open paper position displayed HOLD and hid every entry. On Nov 23 the book held a 62,178 entry from 08:59 PT and masked ENTERs at 10:48, 10:50, 10:51 and 10:55 PT (61,338–61,377).

Each masked signal is replayed standalone (spaced at least the stated gap after the paper entry and from each other):

| gap | set | n | win rate | P&L | avg | floor KOs |
|---|---|---|---|---|---|---|
| 30 min | train | 37 | 100% | +$2,036 | +$55.0 | 0 |
| 30 min | **test** | 90 | 94.4% | +$266 | +$3.0 | 5 |
| 60 min | train | 17 | 100% | +$901 | +$53.0 | 0 |
| 60 min | **test** | 37 | 89.2% | **−$1,369** | −$37.0 | 4 |
