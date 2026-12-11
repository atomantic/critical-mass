# UpDown Swing Dip paper book — design

Date: 2026-12-10. Status: approved by the operator on 2026-12-10, with both open
questions answered as proposed.

## Intent

The operator wants UpDown trades with bigger wins and fewer losses, using longer time
windows. Today's trades are short. The perp paper book (the Open/Close signals) has
lost $29.07 over 15 trades since Nov 30. Its entries come from the flush dip rule
(`src/updown/flush-setup.js`, a +1% / −1% / 12h exit), and the composite score often
closes those trades within minutes. The operator trades Crypto.com UpDown **weekly
Up contracts** and already avoids the last couple of days before expiry.

This adds a third **paper-only** Up Dip book, the **Swing** book. It uses the flush
entry, holds for days, and is priced as a real $2000-range Up contract. Its floor
knock-out is the stop and its ceiling knock-out is the win. It runs beside the
existing books so the idea is proven live on paper before anyone talks about
automating it.

## Evidence (offline recon, 2026-12-10)

Data: Coinbase BTC-USD 1m candles, Jan 15 – Nov 16 2026
(`data/updown/backtest/btc-usd-1m.json`).

- **The flush rule as it runs today:** 188 trades, 53% win rate. It made −$85 at
  0.01 BTC with a $1 round trip (+$103 before fees).
- **Wider targets and longer holds alone** (up to +5% / −2% / 7 days): every
  combination lost money.
- **Priced as app contracts.** The model: $0.50 per BTC dollar, $35 spread a side,
  $1.99 fee a side, floor knock-out = full cost, ceiling knock-out = $1000 max
  payout, and no entries with under 3 days to expiry. Add the daily-trend filter
  (stand aside when price is more than 4% below the 50-day average), choose on
  Jan–Aug and check on Sep 1 – Nov 16. Results per contract:

| Floor below entry | Max hold | Train Jan–Aug | Test Sep–Nov |
|---|---|---|---|
| $700 | 72h | 32 trades, 47% won, +$3,176 | 12 trades, 50% won, +$1,117 (avg +$556 / −$369) |
| $500 | 72h | 37 trades, 35% won, +$3,029 | 15 trades, 40% won, +$1,486 (avg +$652 / −$269) |

Caveats:
- The samples are small.
- A $1000 floor lost money in both periods, so results are sensitive to the floor
  distance.
- The recon did not snap floors to the app's $400 listing grid.
- The trend filter was picked after the up-dip research had seen held-out data.
  Expect live results to be worse than these numbers.

## Goals

- A Swing paper book whose wins are larger than its losses, priced the way the app
  would charge.
- A backtest script that reproduces the table above with the real paper-book
  pricing and the listed-floor grid, and that chooses parameters on train data only.
- A dashboard card showing the Swing book next to the main and shadow Up Dip books.

## Non-goals

- No order placement or automation of any kind. Nothing here talks to the app or an
  exchange.
- No changes to the perp Open/Close book, the composite signal score, the flush
  tracker's live BUY/NEUTRAL publishing, or the main and shadow Up Dip books.
- No ADDs (one contract per cycle) and no Down contracts.

## Anti-goals (a failure even if it works)

- Choosing parameters by looking at Sep–Nov results. Sep–Nov is test data only.
- Showing backtest profit as expected profit in the UI.
- Any code path that could place, change or cancel a real order.

## Approaches considered

1. **Longer-hold dip rule as a new app-priced paper book (picked).** Reuse the flush
   entry and the existing Up Dip paper machinery: app pricing, knock-outs, expiry,
   gaps, reset/archive. Add the daily-trend filter and multi-day exits. It is the
   smallest change with the best evidence.
2. A new swing rule on 4h/daily candles (pullback in an uptrend). Untested; it would
   start from zero.
3. Reweighting the composite score toward longer timeframes. Earlier validation found
   no reliable edge in the composite after costs (`docs/updown-validation.md`), so
   this risks tuning noise.

The operator picked 1. The plan to price it as app contracts rather than as a BTC
long followed from the operator confirming they trade weekly contracts.

## The rule

**Entry** (one position at a time, evaluated on each completed 1m bar):
- A flush entry fires. It uses the flush-setup arm and confirm logic: a sharp drop
  off the 2h high to a fresh 24h low, below the prior daily close, with 1m RSI
  oversold, then a 0.15% bounce within 60 minutes. Same defaults as
  `FLUSH_SETUP_PARAMS`.
- At least 3 days before this week's expiry (Saturday 04:00 New York), matching the
  operator's rule and `UP_DIP_PARAMS.minDaysToEnter`.
- The daily-trend filter passes: price is no more than 4% below the 50-day average.
  Reuse `createDailyTrendEntryFilter` (`src/updown/up-dip-trend-filter.js`).
- A listed contract can be chosen (see the open question below).

**Contract:** a $2000 range with its floor on this week's listed grid, nearest to
`entry − floorOffset`. Use `pickOnGrid` and the same rules the other books use.

**Exits**, first to happen:
- The floor is touched: a knock-out, which loses the full cost.
- The ceiling is touched: a knock-out at the max payout.
- `maxHoldMin` has passed: sell at the bid (spread and fee), like an Up Dip EXIT.
- Expiry: settles at the expiry price.

The composite score plays no part in this book.

**Parameters:** choose `floorOffset` from {500, 700} and `maxHoldMin` from
{24h, 72h} on Jan 15 – Aug 31 only. Report Sep 1 – Nov 16 as test, and write the
chosen values and both results into `docs/updown-up-dip-setup.md`. The recon pointed
to $700 / 72h. The 4% trend threshold stays as shipped (not re-tuned).

**Selection rule** (my call, fixed in the script before any test number is
printed): the highest train net P&L among settings with at least 20 train trades.
If two settings are within $100 of each other, take the larger `floorOffset`,
because its losses are less frequent.

**Flush state after an entry signal** (my call, matching how the recon counted its
trades): every confirmed flush entry signal resets the flush tracker to idle (the
same reset `STALE_ENTRY_RESET` applies after a replay), whether or not the Swing
book takes it. A 60-minute cooldown runs from the signal. While the Swing book holds
a position it takes no new entries. The flush rule's own +1% / −1% / 12h exit and
240-minute cooldown play no part.

**Candles** (my call): the rule arms on the Crypto.com index candles the paper book
already reads (`cryptocomCandles.getWitnessedCandles`), the same feed that prices it
and knocks it out. Swing entries can therefore differ slightly from the flush BUY
the dashboard shows, which runs on Coinbase candles.

**Fills** (my call): like the other Up Dip books, a decision fills at the next bar's
open, not at the confirm bar's close as the recon assumed.

**Trend-filter warm-up:** the filter needs 50 completed daily closes. The backtest
builds them from the same 1m file, so it cannot enter before about Mar 6. The recon
had the same limit, so its train figures already start there.

## How it fits the existing code

- **Rule module:** a new `src/updown/swing-dip-setup.js` (`// @ts-check`). It
  exposes a stateful rule that is fed each 1m bar, because the flush arm state spans
  bars, and that returns the same decision shape as `decideUpDip`: ENTER / EXIT /
  HOLD / STAND_ASIDE, with reasons, contract and expected costs. It should wrap
  `stepFlushSetup`, not copy it.
- **Paper book:** let `createUpDipPaper` take an optional rule (default:
  `decideUpDip` with `computeUpDipFeatures`). The main and shadow books must behave
  exactly as before. The Swing book is a third instance with its own state file,
  `data/updown/up-dip-paper-swing.json`, labelled `up-dip swing`, and it uses the
  shared archive directory. On restart, the rule rebuilds its arm state from the
  buffered 1m history. It must not enter on a replayed bar, the way the flush
  tracker already drops stale entries.
- **Wiring:** `src/updown/index.js` creates it next to the shadow book, adds it to
  `upDipLifecycle` (start/stop/maintenance) and `upDipBooks` (reset). The reset
  route takes `book: 'swing'`. `GET /api/updown/up-dip` returns `swing` beside
  `shadow`. Confirm the new state file is covered by backup/restore the same way the
  shadow book's file is.
- **Backtest:** `scripts/backtest-swing-dip.js`, read-only, writes to stdout like
  `scripts/backtest-up-dip.js`. It drives the same rule and the same pricing
  functions as the live book, and prints train and test separately. Floors snap to
  the $400 grid. In weeks with a known grid (from the operator's order history, as
  `--listing grid` does for `backtest-up-dip.js`), it uses that grid. In other weeks
  it runs all four possible grid positions (floor mod 400 = 0, 100, 200, 300) and
  reports their average, plus the best and worst position (my call), so that a
  lucky grid can't flatter the result. Selection uses the average.
- **UI:** a third card inside the existing collapsed **Up Dip paper books** section,
  under the shadow card. It follows the shadow card's layout:

```
Swing Dip                               [Swing · paper only · up to 3-day hold]
STAND ASIDE   8:41 PM · BTC 46,883
 • daily-trend filter: −29.4% vs 50-day average (stand aside below −4%)
Paper P&L  $0.00     W/L 0/0     Worst ---
[cycles table: opened, closed, contract, reason (floor / ceiling / timeout / expiry), P&L]
Backtest: train +$… (n) · held out +$… (n) — not a forecast
Paper tracking since …                                        [Reset book]
```

## Operator decisions

1. **Backtest first, as a go/no-go gate.** Grid snapping, next-bar fills and the
   filter warm-up will move the numbers away from the recon table. If every setting
   loses on train, or the chosen setting loses on test, stop and report before
   building the live book or the UI.
2. **No recorded quote this week: use an assumed listing.** The app's weekly grid is
   only known once a quote is recorded, and none has ever been recorded (which is why
   the main Up Dip book has never traded). With no quote, the Swing book takes the
   floor nearest the planned offset, rounded to $100 like `pickContract`, prices it
   with the default $35 spread, and marks those cycles `assumedListing: true`. The UI
   shows "assumed listing" on them. With a recorded quote it uses `appQuotes.pick`
   exactly as the other books do. The backtest's four-grid average covers the unknown
   grid position.

## Left to the builder

- Exact module and function names, the test layout, and how the rule's per-bar state
  is held, within the shape above.
- Whether the backtest reuses `replayFlushSetup` or steps the rule directly, as long
  as live and backtest share the decision code.
- Changelog fragment `.changelogs/next-updown-swing-dip-book.md`.

## Done when

- `npm test`, `npm run test:admin`, `npm run lint:admin` and `npm run typecheck`
  pass. The tests cover: no entry within 3 days of expiry, the trend filter
  blocking, a floor knock-out costing the full cost, a ceiling knock-out paying
  $1000, the timeout exit, no ADDs, no entry on replayed bars, and main/shadow
  behaviour unchanged.
- The backtest output is recorded in `docs/updown-up-dip-setup.md`, train and test
  separately.
- The Swing card shows on `/updown` with live STAND ASIDE reasons.
