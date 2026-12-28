# Cross-pair Arbitrage Monitor

The **Arbitrage** page watches for BTC trading at a different implied price
across currency pairs on the *same* exchange, for example BTC/CAD drifting far
below BTC/USD once CAD is converted through that exchange's own USD/CAD market.

**Monitoring only.** The monitor reads public order books. It never reads API
keys, never touches an order path and never places, cancels or sizes an order.

## Venues

| Venue | Public endpoints | 1:1 parity |
|---|---|---|
| Coinbase | `api.exchange.coinbase.com` `/products`, `/products/{id}/book?level=2` | USDC = USD |
| Gemini | `api.gemini.com` `/v1/symbols`, `/v1/book/{symbol}` | GUSD = USD |
| Crypto.com Exchange | `api.crypto.com/exchange/v1/public` `get-instruments`, `get-book` | none |
| Kraken (monitor only) | `api.kraken.com/0/public` `AssetPairs`, `Depth` | none |

Reference FX (indicative only) comes from `api.frankfurter.app` (ECB rates).
It has no stablecoins, so a stablecoin home currency (USDC, USDT, GUSD, PYUSD,
RLUSD, USDG, DAI; EURC) uses its pegged currency's rates (USD; EUR for EURC) at
1:1, for reference only. Executable routes still need real conversion markets or
the venue parity above.

## How a poll works

1. Each venue's market list (cached for an hour) is filtered to BTC pairs whose
   quote is in `quoteCurrencies` or matches `homeCurrency`.
2. For each quote currency the monitor finds the shortest on-venue conversion
   path from the home currency (at most two markets, parity links first).
3. Only the books on those paths are fetched (`bookDepth` levels).
4. Per pair: the price a taker actually gets, walked through the pair's book
   and its conversion path at `notionalUsd` with fees on every leg (buy price
   and sell price), and the **executable edge**: the better of selling here and
   buying back on another pair, or buying here and selling on another pair.
   The dashboard ranks and colors pairs by this edge. The mid deviation from
   the venue reference (median implied mid of books with spread <= 200 bps, or
   BTC/home when fewer than three) is shown muted for context only: a wide
   book's mid can sit far from the reference while neither side trades at a
   profit. A quote with no on-venue path (for example EUR on Gemini, which has
   no EUR conversion market) is priced from its top of book at reference FX,
   greyed out as "no round trip", and never becomes an opportunity.
5. Per ordered pair (buy via A, sell via B): the full loop
   home → A quote → BTC → B quote → home is walked through real depth as a
   taker, paying `takerFeeBps` on every non-parity leg. The monitor scans sizes
   from 100 to 1 million units of the home currency for the most profitable size
   and the largest size that still clears `alertMinNetBps`.

## Book skew

Each venue's book requests start at least its rate-limit spacing apart
(`minRequestSpacingMs`). Up to four (`MAX_IN_FLIGHT_BOOKS`) can overlap; when all
four slots are busy the next start waits for one to finish. The poll then waits
for every outstanding request before it evaluates the snapshot. Pair edges and routes are evaluated on the whole snapshot. A route
may only alert from books that are fresh together: its BTC books within 5s and
all its books within 10s. An alert candidate that is not (`stale`) has just its
own books re-fetched, FX first, and is re-evaluated (up to three candidates per
anomalous pair). If they cannot be re-read in time the episode is neither a hit
nor a miss. The status payload reports each venue's `bookSpanMs` and
`skewSkippedRoutes`.

## Alerts

* **Opportunity** (critical): best route clears `alertMinNetBps` net at a size
  of at least `minAlertNotionalUsd`. One alert per anomalous pair.
* **Dislocation** (watch only): a pair that cannot round-trip on the venue
  whose top-of-book edge at reference FX is at least `dislocationAlertBps`
  and whose own spread is at most `dislocationMaxSpreadBps` (default 200), so
  an empty-looking book never alerts. Shown in a muted "Watch only" section,
  not with the opportunities. Executable pairs alert only as opportunities.

An alert opens after `confirmPolls` polls in a row, tracks its current and
peak edge while it lasts, and closes after `closeAfterPolls` polls without the
condition. A venue that fails to load does not count as a miss. Telegram
events: `arbitrage_opportunity`, `arbitrage_dislocation` (watch only) and `arbitrage_closed` (off by default).

State lives in `data/arbitrage-state.json`; settings in `config.global.arbitrage`.
The monitor is off by default; enable it from the page.

Set **Home currency** in the Settings tab to choose the unit for route sizes,
converted prices and profits. The dashboard and Telegram alerts use the currency
recorded with each measurement. Older alerts without a recorded currency display
in USD. If an opportunity continues after a home currency change, its peak starts
again with the first measurement in the new currency.
