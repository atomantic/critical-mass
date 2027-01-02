// @ts-check
/**
 * Same-venue cross-pair analyzer.
 *
 * On one exchange, BTC trades against several quote currencies (USD, USDT,
 * EUR, CAD, ...). Converted into a common home currency through that same
 * exchange's FX/stablecoin markets, every BTC pair should imply the same price.
 * When one pair slips (Kraken BTC/CAD trading ~50% under BTC/USD for hours),
 * a taker can loop home → quote A → BTC → quote B → home on that one venue.
 *
 * This module is pure: it plans which books a venue needs and, given those
 * books, reports per-pair implied prices plus every buy-via-A / sell-via-B
 * loop walked through real depth with taker fees. Monitoring only; nothing
 * here places orders.
 */

const { convertThroughBook, midRate, midPrice, spreadBps, isUsableBook } = require('./book-math');

/**
 * @typedef {import('./book-math').Book} Book
 * @typedef {import('./book-math').Market} Market
 * @typedef {{ market: Market, from: string, to: string }} Leg
 * @typedef {{
 *   asset: string,
 *   home: string,
 *   assetMarkets: Market[],
 *   paths: Record<string, Leg[]>,
 *   requiredSymbols: string[],
 *   unconvertible: string[],
 * }} VenuePlan
 */

/** Books wider than this do not set the venue reference price. */
const REFERENCE_MAX_SPREAD_BPS = 200;
/** An alerting route's BTC books must be received this close together. */
const MAX_BOOK_SKEW_MS = 5_000;
/**
 * All of an alerting route's books, slower-moving FX legs included. Wide enough
 * for a six-leg route at the slowest venue spacing (Kraken, ~1.1s a book).
 */
const MAX_ROUTE_SKEW_MS = 10_000;

const DEFAULT_SIZE_GRID_USD = [100, 250, 500, 1_000, 2_500, 5_000, 10_000, 25_000, 50_000, 100_000, 250_000, 500_000, 1_000_000];

const pairLabel = (market) => `${market.base}/${market.quote}`;

/**
 * Build the conversion graph and pick, for each quote currency, the shortest
 * on-venue path from the home currency (at most `maxHops` markets). Parity
 * entries add zero-cost 1:1 links (e.g. USDC=USD on Coinbase, GUSD=USD on Gemini).
 *
 * @param {Object} args
 * @param {Market[]} args.markets - every listed market on the venue
 * @param {string} [args.asset='BTC']
 * @param {string} [args.home='USD']
 * @param {string[]} args.quoteCurrencies - fiat/stable currencies to consider
 * @param {Array<[string, string]>} [args.parity] - 1:1 currency pairs
 * @param {number} [args.maxHops=2]
 * @returns {VenuePlan}
 */
const planVenue = ({ markets, asset = 'BTC', home = 'USD', quoteCurrencies, parity = [], maxHops = 2 }) => {
  const quoteSet = new Set([...quoteCurrencies, home]);
  const assetMarkets = markets
    .filter((m) => m.base === asset && quoteSet.has(m.quote))
    .sort((a, b) => a.symbol.localeCompare(b.symbol));

  /** @type {Market[]} */
  const fxMarkets = [
    ...parity
      .filter(([a, b]) => quoteSet.has(a) && quoteSet.has(b))
      .map(([a, b]) => ({ symbol: `parity:${a}=${b}`, base: a, quote: b, synthetic: true })),
    ...markets
      .filter((m) => m.base !== asset && quoteSet.has(m.base) && quoteSet.has(m.quote))
      .sort((a, b) => a.symbol.localeCompare(b.symbol)),
  ];

  // Breadth-first from home; first path found per currency is the shortest,
  // and synthetic parity links are visited first so they win ties.
  /** @type {Record<string, Leg[]>} */
  const paths = { [home]: [] };
  let frontier = [home];
  for (let hop = 0; hop < maxHops && frontier.length; hop++) {
    const next = [];
    for (const ccy of frontier) {
      for (const market of fxMarkets) {
        const to = market.base === ccy ? market.quote : market.quote === ccy ? market.base : null;
        if (!to || paths[to]) continue;
        paths[to] = [...paths[ccy], { market, from: ccy, to }];
        next.push(to);
      }
    }
    frontier = next;
  }

  const required = new Set();
  const unconvertible = [];
  for (const market of assetMarkets) {
    required.add(market.symbol);
    const path = paths[market.quote];
    if (!path) { unconvertible.push(market.quote); continue; }
    for (const leg of path) if (!leg.market.synthetic) required.add(leg.market.symbol);
  }

  return {
    asset,
    home,
    assetMarkets,
    paths,
    requiredSymbols: [...required].sort(),
    unconvertible: [...new Set(unconvertible)].sort(),
  };
};

/**
 * Reverse a home→X path into X→home.
 * @param {Leg[]} path
 * @returns {Leg[]}
 */
const reversePath = (path) => [...path].reverse().map((leg) => ({ market: leg.market, from: leg.to, to: leg.from }));

/**
 * Run `amount` of legs[0].from through every leg as a taker.
 * @param {number} amount
 * @param {Leg[]} legs
 * @param {Record<string, Book>} books
 * @param {number} feeBps
 * @returns {{ out: number, exhausted: boolean } | null}
 */
const simulateLegs = (amount, legs, books, feeBps) => {
  let current = amount;
  let exhausted = false;
  for (const leg of legs) {
    const result = convertThroughBook(current, leg.from, leg.market, books[leg.market.symbol], leg.market.synthetic ? 0 : feeBps);
    if (!result) return null;
    if (result.exhausted) exhausted = true;
    current = result.out;
  }
  return { out: current, exhausted };
};

const median = (values) => {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

const round = (value, digits = 2) => Number.isFinite(value) ? Number(value.toFixed(digits)) : null;

/** Receipt-time span of these books; NaN when one has no receipt time. */
const spanMs = (symbols, bookFetchedAt) => {
  const timestamps = symbols.map((symbol) => bookFetchedAt?.[symbol] ?? NaN);
  return Math.max(...timestamps) - Math.min(...timestamps);
};

const buildAlertSizes = (sizeGridUsd, minAlertNotionalUsd) => (
  minAlertNotionalUsd > 0
    ? [...new Set([...sizeGridUsd, minAlertNotionalUsd])].sort((a, b) => a - b)
    : sizeGridUsd
);

const isNonDecreasing = (sizes) => {
  for (let i = 1; i < sizes.length; i += 1) {
    if (!(sizes[i] >= sizes[i - 1])) return false;
  }
  return true;
};

/**
 * True when every non-synthetic leg's walked book side is ordered best-first
 * (descending bids for base→quote, ascending asks for quote→base) with positive
 * finite prices and non-negative finite sizes. Under that ordering, each leg's
 * average execution rate is non-increasing in input size, so the composed route
 * preserves `out / size` (and rounded `netBps`) monotonicity across sizes.
 * @param {Leg[]} legs
 * @param {Record<string, Book>} books
 * @returns {boolean}
 */
const areLegBooksMonotonic = (legs, books) => {
  for (let i = 0; i < legs.length; i += 1) {
    const leg = legs[i];
    if (leg.market.synthetic) continue;
    const book = books[leg.market.symbol];
    if (!book) return false;
    const isBid = leg.from === leg.market.base;
    const levels = isBid ? book.bids : leg.from === leg.market.quote ? book.asks : null;
    if (!Array.isArray(levels) || levels.length === 0) return false;
    let prevPrice = isBid ? Infinity : 0;
    for (let j = 0; j < levels.length; j += 1) {
      const level = levels[j];
      if (!Array.isArray(level)) return false;
      const price = level[0];
      const size = level[1];
      if (!Number.isFinite(price) || !(price > 0) || !Number.isFinite(size) || !(size >= 0)) return false;
      if (isBid ? price > prevPrice : price < prevPrice) return false;
      prevPrice = price;
    }
  }
  return true;
};

/**
 * Evaluate one buy-via-A / sell-via-B loop on a venue.
 *
 * @param {Object} args
 * @param {VenuePlan} args.plan
 * @param {Market|string} args.buy - buy asset market or its symbol
 * @param {Market|string} args.sell - sell asset market or its symbol
 * @param {Record<string, Book>} args.books - by market symbol
 * @param {Record<string, number>} [args.bookFetchedAt] - receipt times by market symbol
 * @param {number} [args.feeBps=0] - taker fee per (non-parity) leg
 * @param {number} [args.notionalUsd=1000] - the size the route is quoted at
 * @param {number[]} [args.sizeGridUsd] - sizes scanned for the best executable size
 * @param {number} [args.minEdgeBps=0] - net edge a size must clear to count as profitable
 * @param {number} [args.minAlertNotionalUsd=0] - minimum size eligible for an alert
 * @returns {Object|null}
 */
const evaluateRoute = ({
  plan,
  buy,
  sell,
  books,
  bookFetchedAt,
  feeBps = 0,
  notionalUsd = 1000,
  sizeGridUsd = DEFAULT_SIZE_GRID_USD,
  minEdgeBps = 0,
  minAlertNotionalUsd = 0,
}) => {
  const buyMarket = typeof buy === 'string' ? plan.assetMarkets.find((m) => m.symbol === buy) : buy;
  const sellMarket = typeof sell === 'string' ? plan.assetMarkets.find((m) => m.symbol === sell) : sell;
  if (!buyMarket || !sellMarket || buyMarket.symbol === sellMarket.symbol) return null;
  const buyPath = plan.paths[buyMarket.quote];
  const sellPath = plan.paths[sellMarket.quote];
  if (!buyPath || !sellPath) return null;
  if (!isUsableBook(books[buyMarket.symbol]) || !isUsableBook(books[sellMarket.symbol])) return null;

  const { asset } = plan;
  const legs = [
    ...buyPath,
    { market: buyMarket, from: buyMarket.quote, to: asset },
    { market: sellMarket, from: asset, to: sellMarket.quote },
    ...reversePath(sellPath),
  ];
  const formatQuote = (size, result) => ({
    notionalUsd: size,
    netBps: result.exhausted ? null : round(((result.out - size) / size) * 10_000, 1),
    profitUsd: result.exhausted ? null : round(result.out - size),
    exhausted: result.exhausted,
  });
  const quote = (size, fee) => {
    const result = simulateLegs(size, legs, books, fee);
    if (!result || !(result.out > 0)) return null;
    return formatQuote(size, result);
  };
  const atNotional = quote(notionalUsd, feeBps);
  const gross = quote(notionalUsd, 0);
  if (!atNotional || !gross) return null;

  const alertSizes = buildAlertSizes(sizeGridUsd, minAlertNotionalUsd);
  const isAscendingGrid = isNonDecreasing(alertSizes);
  /** @type {boolean | null} */
  let booksMonotonic = null;
  let best = null;
  let alertBest = null;
  let largestProfitableUsd = null;
  for (const size of alertSizes) {
    const result = simulateLegs(size, legs, books, feeBps);
    if (!result || !(result.out > 0) || result.exhausted) break;
    const q = formatQuote(size, result);
    if (q.netBps < minEdgeBps || result.out <= size) {
      // Best-first books with flat proportional fees make result.out / size
      // non-increasing in size, so on a non-decreasing grid no larger tier can recover.
      // Verify leg book ordering lazily so un-normalized callers fall back to continue.
      if (isAscendingGrid) {
        if (booksMonotonic === null) booksMonotonic = areLegBooksMonotonic(legs, books);
        if (booksMonotonic) break;
      }
      continue;
    }
    if (q.profitUsd <= 0) continue;
    largestProfitableUsd = size;
    if (!best || q.profitUsd > best.profitUsd) best = q;
    if (size >= minAlertNotionalUsd && (!alertBest || q.profitUsd > alertBest.profitUsd)) alertBest = q;
  }

  // FX books first and the two BTC books last, so a re-fetch in this order
  // receives the fast-moving books back to back.
  const fxSymbols = legs.filter((leg) => !leg.market.synthetic && leg.market.base !== asset).map((leg) => leg.market.symbol);
  const bookSymbols = [...new Set([...fxSymbols, buyMarket.symbol, sellMarket.symbol])];
  const stale = Boolean(bookFetchedAt)
    && !(spanMs([buyMarket.symbol, sellMarket.symbol], bookFetchedAt) <= MAX_BOOK_SKEW_MS
      && spanMs(bookSymbols, bookFetchedAt) <= MAX_ROUTE_SKEW_MS);

  return {
    id: `${buyMarket.symbol}>${sellMarket.symbol}`,
    buy: buyMarket.symbol,
    sell: sellMarket.symbol,
    buyPair: pairLabel(buyMarket),
    sellPair: pairLabel(sellMarket),
    legs: legs.map((leg) => ({
      market: leg.market.synthetic ? `${leg.market.base}=${leg.market.quote}` : pairLabel(leg.market),
      from: leg.from,
      to: leg.to,
    })),
    grossBps: gross.netBps,
    atNotional,
    best,
    alertBest: alertBest && { ...alertBest, grossBps: quote(alertBest.notionalUsd, 0)?.netBps ?? null },
    largestProfitableUsd,
    bookSymbols,
    stale,
  };
};

/**
 * Analyze one venue snapshot.
 *
 * @param {Object} args
 * @param {string} args.venue
 * @param {VenuePlan} args.plan
 * @param {Record<string, Book>} args.books - by market symbol
 * @param {Record<string, number>} [args.bookFetchedAt] - receipt times by market symbol
 * @param {number} [args.feeBps=0] - taker fee per (non-parity) leg
 * @param {Record<string, number>} [args.externalHomePerUnit] - reference FX: home currency per 1 unit (e.g. { CAD: 0.71 })
 * @param {number} [args.notionalUsd=1000] - the size every route is quoted at
 * @param {number[]} [args.sizeGridUsd] - sizes scanned for the best executable size
 * @param {number} [args.minEdgeBps=0] - net edge a size must clear to count as profitable
 * @param {number} [args.minAlertNotionalUsd] - minimum size eligible for an alert
 * @returns {Object}
 */
const analyzeVenue = ({
  venue,
  plan,
  books,
  bookFetchedAt,
  feeBps = 0,
  externalHomePerUnit = {},
  notionalUsd = 1000,
  sizeGridUsd = DEFAULT_SIZE_GRID_USD,
  minEdgeBps = 0,
  minAlertNotionalUsd = 0,
}) => {
  const { home, asset } = plan;
  const pairs = plan.assetMarkets.map((market) => {
    const book = books[market.symbol];
    const path = plan.paths[market.quote] || null;
    let homePerQuote = null;
    let conversionSource = null;
    if (path) {
      let rate = 1;
      for (const leg of path) {
        // Product of mid rates along home → quote is quote per 1 home.
        const r = midRate(leg.from, leg.market, books[leg.market.symbol]);
        if (!r) { rate = null; break; }
        rate *= r;
      }
      if (rate) {
        homePerQuote = 1 / rate;
        conversionSource = path.length === 0 ? 'home' : path.every((leg) => leg.market.synthetic) ? 'parity' : 'venue';
      }
    }
    const external = market.quote === home ? 1 : externalHomePerUnit[market.quote];
    if (homePerQuote === null && Number.isFinite(external)) {
      homePerQuote = external;
      conversionSource = 'external';
    }
    const mid = midPrice(book);
    const impliedMid = mid && homePerQuote ? mid * homePerQuote : null;
    const externalImplied = mid && Number.isFinite(external) ? mid * external : null;
    return {
      symbol: market.symbol,
      pair: pairLabel(market),
      quote: market.quote,
      bid: isUsableBook(book) ? book.bids[0][0] : null,
      ask: isUsableBook(book) ? book.asks[0][0] : null,
      mid,
      spreadBps: round(spreadBps(book), 1),
      homePerQuote,
      conversionSource,
      conversionPath: path ? path.map((leg) => leg.market.synthetic ? `${leg.market.base}=${leg.market.quote}` : pairLabel(leg.market)) : null,
      impliedMid: round(impliedMid),
      externalImplied: round(externalImplied),
      executable: Boolean(path && isUsableBook(book) && conversionSource !== 'external'),
      /** @type {number|null} */ deviationBps: null,
      /** @type {number|null} */ externalDeviationBps: null,
      /** @type {'executable'|'indicative'|null} */ priceBasis: null,
      /** @type {number|null} */ buyPrice: null,
      /** @type {number|null} */ sellPrice: null,
      /** @type {number|null} */ edgeBps: null,
      /** @type {'buy'|'sell'|null} */ edgeSide: null,
      depthLimited: false,
      /** @type {number|null} */ topBidHome: null,
      /** @type {number|null} */ topAskHome: null,
      /** @type {number|null} */ topBidSize: null,
      /** @type {number|null} */ topAskSize: null,
    };
  });

  // The reference price is the median implied price of the tight books
  // (spread <= REFERENCE_MAX_SPREAD_BPS), so a couple of wide, thin books
  // cannot drag it; with no tight book every priced pair counts. With fewer
  // than three such pairs a median cannot say which one slipped, so anchor to
  // the venue's home-quote pair (BTC/USD) when it is priced.
  const allPriced = pairs.filter((p) => Number.isFinite(p.impliedMid));
  const tight = allPriced.filter((p) => Number.isFinite(p.spreadBps) && p.spreadBps <= REFERENCE_MAX_SPREAD_BPS);
  const priced = tight.length ? tight : allPriced;
  const homePair = priced.find((p) => p.quote === home);
  const medianImplied = priced.length < 3 && homePair ? homePair.impliedMid : median(priced.map((p) => p.impliedMid));
  for (const pair of pairs) {
    pair.deviationBps = medianImplied && pair.impliedMid ? round(((pair.impliedMid - medianImplied) / medianImplied) * 10_000, 1) : null;
    // The venue's own FX market can be the broken leg; compare with reference FX too.
    pair.externalDeviationBps = medianImplied && pair.externalImplied ? round(((pair.externalImplied - medianImplied) / medianImplied) * 10_000, 1) : null;
  }

  // Spread-aware view. A mid hides a wide book: Gemini BTC/GBP can show a mid
  // 28% over BTC/USD while its bid converts to less than the BTC/USD ask. So
  // each pair also gets the price a taker actually gets, walked through the
  // pair's book and its conversion path at `notionalUsd` with fees on every
  // leg: buyPrice (home spent per BTC bought via this pair) and sellPrice
  // (home received per BTC sold via it). A pair without an on-venue path is
  // priced from its top of book at reference FX, fee-free, and stays
  // indicative: it cannot complete a round trip on the venue.
  const referenceSize = medianImplied ? notionalUsd / medianImplied : null;
  for (const pair of pairs) {
    const market = plan.assetMarkets.find((m) => m.symbol === pair.symbol);
    const book = books[pair.symbol];
    pair.priceBasis = null;
    pair.buyPrice = null;
    pair.sellPrice = null;
    pair.depthLimited = false;
    pair.topBidHome = isUsableBook(book) && pair.homePerQuote ? round(book.bids[0][0] * book.bids[0][1] * pair.homePerQuote) : null;
    pair.topAskHome = isUsableBook(book) && pair.homePerQuote ? round(book.asks[0][0] * book.asks[0][1] * pair.homePerQuote) : null;
    pair.topBidSize = isUsableBook(book) ? book.bids[0][1] : null;
    pair.topAskSize = isUsableBook(book) ? book.asks[0][1] : null;
    if (pair.executable && referenceSize) {
      const path = plan.paths[market.quote];
      const bought = simulateLegs(notionalUsd, [...path, { market, from: market.quote, to: asset }], books, feeBps);
      const sold = simulateLegs(referenceSize, [{ market, from: asset, to: market.quote }, ...reversePath(path)], books, feeBps);
      if (bought && !bought.exhausted && bought.out > 0) pair.buyPrice = round(notionalUsd / bought.out);
      if (sold && !sold.exhausted && sold.out > 0) pair.sellPrice = round(sold.out / referenceSize);
      pair.depthLimited = Boolean(bought?.exhausted || sold?.exhausted);
      pair.priceBasis = 'executable';
    } else if (isUsableBook(book) && pair.homePerQuote) {
      pair.buyPrice = round(book.asks[0][0] * pair.homePerQuote);
      pair.sellPrice = round(book.bids[0][0] * pair.homePerQuote);
      pair.priceBasis = 'indicative';
    }
  }
  // Edge against the best executable price on any OTHER pair of the venue:
  // sell here and buy back elsewhere, or buy here and sell elsewhere.
  for (const pair of pairs) {
    const others = pairs.filter((p) => p !== pair && p.priceBasis === 'executable');
    const bestBuyElsewhere = Math.min(...others.map((p) => p.buyPrice).filter(Number.isFinite));
    const bestSellElsewhere = Math.max(...others.map((p) => p.sellPrice).filter(Number.isFinite));
    const sellEdge = Number.isFinite(pair.sellPrice) && Number.isFinite(bestBuyElsewhere) ? ((pair.sellPrice - bestBuyElsewhere) / bestBuyElsewhere) * 10_000 : null;
    const buyEdge = Number.isFinite(pair.buyPrice) && Number.isFinite(bestSellElsewhere) ? ((bestSellElsewhere - pair.buyPrice) / pair.buyPrice) * 10_000 : null;
    const edges = [sellEdge, buyEdge].filter(Number.isFinite);
    pair.edgeBps = edges.length ? round(Math.max(...edges), 1) : null;
    pair.edgeSide = pair.edgeBps === null ? null : pair.edgeBps === round(sellEdge, 1) ? 'sell' : 'buy';
  }
  // Best actionable first; indicative pairs after every executable one.
  pairs.sort((a, b) => (a.priceBasis === 'executable' ? 0 : 1) - (b.priceBasis === 'executable' ? 0 : 1)
    || (b.edgeBps ?? -Infinity) - (a.edgeBps ?? -Infinity));

  const executable = plan.assetMarkets.filter((m) => pairs.find((p) => p.symbol === m.symbol)?.executable);
  const routes = [];
  for (const buy of executable) {
    for (const sell of executable) {
      if (buy.symbol === sell.symbol) continue;
      const route = evaluateRoute({
        plan,
        buy,
        sell,
        books,
        bookFetchedAt,
        feeBps,
        notionalUsd,
        sizeGridUsd,
        minEdgeBps,
        minAlertNotionalUsd,
      });
      if (route) routes.push(route);
    }
  }
  routes.sort((a, b) => (b.best?.profitUsd ?? -Infinity) - (a.best?.profitUsd ?? -Infinity) || (b.atNotional.netBps ?? -Infinity) - (a.atNotional.netBps ?? -Infinity));

  return {
    venue,
    home,
    asset,
    medianImplied: round(medianImplied),
    feeBps,
    notionalUsd,
    pairs,
    routes,
    // Routes that cannot alert from this snapshot without a re-fetch of their legs.
    skewSkippedRoutes: routes.filter((r) => r.stale).length,
    bookSpanMs: Object.keys(bookFetchedAt || {}).length ? spanMs(Object.keys(bookFetchedAt), bookFetchedAt) : null,
    unconvertible: plan.unconvertible,
  };
};

module.exports = { planVenue, analyzeVenue, evaluateRoute, MAX_BOOK_SKEW_MS, MAX_ROUTE_SKEW_MS };
