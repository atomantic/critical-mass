// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { convertThroughBook, normalizeLevels, isUsableBook } = require('../src/arbitrage/book-math');
const { planVenue, analyzeVenue, evaluateRoute } = require('../src/arbitrage/cross-pair-analyzer');
const { splitConcatenatedSymbol, normalizeCurrency } = require('../src/arbitrage/venue-sources');

const QUOTES = ['USD', 'USDT', 'USDC', 'CAD', 'EUR'];

const market = (symbol, base, quote) => ({ symbol, base, quote });
/** @returns {import('../src/arbitrage/book-math').Book} */
const deep = (price, spread, size = 1000) => ({
  bids: [[price * (1 - spread), size]],
  asks: [[price * (1 + spread), size]],
});

// A Kraken-shaped venue: BTC trades against USD, USDT and CAD; USD/CAD and
// USDT/USD convert between the quotes.
const KRAKEN_MARKETS = [
  market('XXBTZUSD', 'BTC', 'USD'),
  market('XXBTZCAD', 'BTC', 'CAD'),
  market('XBTUSDT', 'BTC', 'USDT'),
  market('ZUSDZCAD', 'USD', 'CAD'),
  market('USDTZUSD', 'USDT', 'USD'),
  market('XETHZUSD', 'ETH', 'USD'),
];

/** @returns {Record<string, import('../src/arbitrage/book-math').Book>} */
const healthyBooks = () => ({
  XXBTZUSD: { bids: [[95_990, 2], [95_980, 5]], asks: [[96_010, 2], [96_020, 5]] },
  XXBTZCAD: { bids: [[134_380, 2], [134_370, 5]], asks: [[134_420, 2], [134_430, 5]] },
  XBTUSDT: { bids: [[95_985, 2], [95_975, 5]], asks: [[96_015, 2], [96_025, 5]] },
  ZUSDZCAD: deep(1.4, 0.0002, 10_000_000),
  USDTZUSD: deep(1, 0.0001, 10_000_000),
});

describe('book math', () => {
  it('normalizes, filters and sorts levels best-first', () => {
    assert.deepEqual(normalizeLevels([['10', '1'], ['12', '2'], ['bad', '1'], ['11', '0']], 'bids'), [[12, 2], [10, 1]]);
    assert.deepEqual(normalizeLevels([{ price: '12', amount: '1' }, { price: '10', amount: '3' }], 'asks', (l) => [l.price, l.amount]), [[10, 3], [12, 1]]);
  });

  it('rejects crossed and one-sided books', () => {
    assert.equal(isUsableBook({ bids: [[11, 1]], asks: [[10, 1]] }), false);
    assert.equal(isUsableBook({ bids: [], asks: [[10, 1]] }), false);
    assert.equal(isUsableBook({ bids: [[9, 1]], asks: [[10, 1]] }), true);
  });

  it('walks asks when buying base and bids when selling it, with fees', () => {
    const m = market('BTC-USD', 'BTC', 'USD');
    /** @type {import('../src/arbitrage/book-math').Book} */
    const book = { bids: [[100, 1], [90, 1]], asks: [[110, 1], [120, 1]] };
    // 170 USD buys 1 BTC at 110 then 0.5 at 120.
    assert.deepEqual(convertThroughBook(170, 'USD', m, book), { out: 1.5, spent: 170, exhausted: false });
    // Selling 1.5 BTC: 1 at 100 + 0.5 at 90 = 145, less 100 bps.
    const sold = convertThroughBook(1.5, 'BTC', m, book, 100);
    assert.equal(sold.out, 145 * 0.99);
    // More than the book holds is flagged as exhausted.
    assert.equal(convertThroughBook(5, 'BTC', m, book).exhausted, true);
  });
});

describe('planVenue', () => {
  it('finds BTC pairs and the shortest on-venue conversion to home', () => {
    const plan = planVenue({ markets: KRAKEN_MARKETS, quoteCurrencies: QUOTES });
    assert.deepEqual(plan.assetMarkets.map((m) => m.symbol), ['XBTUSDT', 'XXBTZCAD', 'XXBTZUSD']);
    assert.deepEqual(plan.paths.CAD.map((l) => l.market.symbol), ['ZUSDZCAD']);
    assert.deepEqual(plan.requiredSymbols, ['USDTZUSD', 'XBTUSDT', 'XXBTZCAD', 'XXBTZUSD', 'ZUSDZCAD']);
    assert.deepEqual(plan.unconvertible, []);
  });

  it('uses parity links and two-hop paths, and reports quotes it cannot convert', () => {
    const plan = planVenue({
      markets: [market('BTC-USD', 'BTC', 'USD'), market('BTC-USDC', 'BTC', 'USDC'), market('BTC-EUR', 'BTC', 'EUR'), market('USDC-EUR', 'USDC', 'EUR'), market('BTC-CAD', 'BTC', 'CAD')],
      quoteCurrencies: QUOTES,
      parity: [['USDC', 'USD']],
    });
    assert.deepEqual(plan.paths.USDC.map((l) => l.market.symbol), ['parity:USDC=USD']);
    assert.deepEqual(plan.paths.EUR.map((l) => l.market.symbol), ['parity:USDC=USD', 'USDC-EUR']);
    assert.deepEqual(plan.unconvertible, ['CAD']);
    assert.ok(!plan.requiredSymbols.includes('parity:USDC=USD'));
  });
});

describe('analyzeVenue', () => {
  const plan = planVenue({ markets: KRAKEN_MARKETS, quoteCurrencies: QUOTES });

  it('finds no net-positive loop on a healthy venue', () => {
    const analysis = analyzeVenue({ venue: 'kraken', plan, books: healthyBooks(), feeBps: 40, notionalUsd: 1000 });
    assert.ok(analysis.pairs.every((p) => Math.abs(p.deviationBps) < 10), JSON.stringify(analysis.pairs));
    assert.ok(analysis.routes.length > 0);
    assert.ok(analysis.routes.every((r) => r.best === null && r.atNotional.netBps < 0));
  });

  it('charges the taker fee once per leg: net = gross × (1 − fee)^legs', () => {
    const books = healthyBooks();
    books.XXBTZCAD = { bids: [[67_100, 0.5], [67_000, 1]], asks: [[67_200, 0.5], [134_500, 5]] };
    const notionalUsd = 1000;
    const feeBps = 40;
    const free = analyzeVenue({ venue: 'kraken', plan, books, feeBps: 0, notionalUsd }).routes[0];
    const paid = analyzeVenue({ venue: 'kraken', plan, books, feeBps, notionalUsd }).routes[0];
    assert.equal(paid.legs.length, 3);
    const gross = 1 + free.atNotional.netBps / 10_000;
    const net = 1 + paid.atNotional.netBps / 10_000;
    const expected = gross * (1 - feeBps / 10_000) ** paid.legs.length;
    // Net bps are rounded to 0.1, so the ratio is only exact to about 1e-5.
    assert.ok(Math.abs(net - expected) < 1e-5, `net ${net} expected ${expected}`);
  });

  it('flags a BTC/CAD book trading ~50% under and sizes the loop by real depth', () => {
    const books = healthyBooks();
    // 0.5 BTC offered at half price, then the normal book behind it.
    books.XXBTZCAD = { bids: [[67_100, 0.5], [67_000, 1]], asks: [[67_200, 0.5], [134_500, 5]] };
    const analysis = analyzeVenue({ venue: 'kraken', plan, books, feeBps: 40, notionalUsd: 1000, minEdgeBps: 50 });

    const cad = analysis.pairs.find((p) => p.symbol === 'XXBTZCAD');
    assert.equal(cad.conversionSource, 'venue');
    assert.deepEqual(cad.conversionPath, ['USD/CAD']);
    assert.ok(cad.deviationBps < -4000, `deviation ${cad.deviationBps}`);

    const top = analysis.routes[0];
    assert.equal(top.buyPair, 'BTC/CAD');
    assert.deepEqual(top.legs.map((l) => `${l.from}>${l.to}`), ['USD>CAD', 'CAD>BTC', 'BTC>USD']);
    assert.ok(top.atNotional.netBps > 9000, `net ${top.atNotional.netBps}`);
    // Only ~0.5 BTC (≈ $24k) is cheap; the best size is where that depth runs out.
    assert.equal(top.best.notionalUsd, 25_000);
    assert.ok(top.best.profitUsd > 20_000 && top.best.profitUsd < 25_000, `profit ${top.best.profitUsd}`);
    assert.ok(top.largestProfitableUsd >= top.best.notionalUsd);
  });

  it('leaves exhausted quotes unpriced while sizing a smaller executable loop', () => {
    const books = healthyBooks();
    books.XXBTZCAD = deep(67_200, 0.0001, 0.004);
    const analysis = analyzeVenue({ venue: 'kraken', plan, books, notionalUsd: 1000 });
    const cad = analysis.pairs.find((p) => p.symbol === 'XXBTZCAD');
    assert.equal(cad.buyPrice, null);
    assert.equal(cad.sellPrice, null);
    assert.equal(cad.edgeBps, null);
    assert.equal(cad.depthLimited, true);
    const route = analysis.routes.find((r) => r.buy === 'XXBTZCAD' && r.sell === 'XXBTZUSD');
    assert.deepEqual(route.atNotional, { notionalUsd: 1000, netBps: null, profitUsd: null, exhausted: true });
    assert.equal(route.grossBps, null);
    assert.equal(route.best.notionalUsd, 100);
    assert.ok(route.best.profitUsd > 0);
  });

  it('falls back to reference FX for a quote with no on-venue conversion, marked non-executable', () => {
    const markets = [market('BTC-USD', 'BTC', 'USD'), market('BTC-CAD', 'BTC', 'CAD')];
    const fxPlan = planVenue({ markets, quoteCurrencies: QUOTES });
    const analysis = analyzeVenue({
      venue: 'x',
      plan: fxPlan,
      books: { 'BTC-USD': deep(96_000, 0.0001, 5), 'BTC-CAD': deep(67_200, 0.0001, 5) },
      externalHomePerUnit: { CAD: 1 / 1.4 },
    });
    const cad = analysis.pairs.find((p) => p.quote === 'CAD');
    assert.equal(cad.conversionSource, 'external');
    assert.equal(cad.executable, false);
    assert.ok(Math.abs(cad.impliedMid - 48_000) < 10);
    assert.equal(analysis.routes.length, 0);
  });
});

describe('spread-aware pair edges (Gemini EUR/GBP readings)', () => {
  // Shaped on a live Gemini poll: BTC/GBP converts on venue through a thin
  // GUSD/GBP book, BTC/EUR has no on-venue EUR conversion at all, and both
  // BTC books are very wide, so their mids sit 25-28% over BTC/USD.
  const markets = [
    market('btcusd', 'BTC', 'USD'),
    market('btcusdt', 'BTC', 'USDT'),
    market('btcgbp', 'BTC', 'GBP'),
    market('btceur', 'BTC', 'EUR'),
    market('usdtusd', 'USDT', 'USD'),
    market('gusdgbp', 'GUSD', 'GBP'),
  ];
  const plan = planVenue({ markets, quoteCurrencies: [...QUOTES, 'GUSD', 'GBP'], parity: [['GUSD', 'USD']] });
  /** @type {Record<string, import('../src/arbitrage/book-math').Book>} */
  const books = {
    btcusd: { bids: [[60_176.91, 2]], asks: [[60_176.92, 2]] },
    btcusdt: { bids: [[60_170, 2]], asks: [[60_180, 2]] },
    usdtusd: deep(1, 0.0001, 10_000_000),
    gusdgbp: { bids: [[0.76, 50_000]], asks: [[0.77, 50_000]] },
    btcgbp: { bids: [[43_464.24, 0.05]], asks: [[74_561.97, 0.05]] },
    btceur: { bids: [[59_051.53, 0.02]], asks: [[77_600.11, 0.02]] },
  };
  const analysis = analyzeVenue({ venue: 'gemini', plan, books, feeBps: 40, notionalUsd: 1000, externalHomePerUnit: { EUR: 1.099 } });
  const byPair = Object.fromEntries(analysis.pairs.map((p) => [p.pair, p]));

  it('shows a mid premium for the wide books but a negative executable edge for GBP', () => {
    assert.ok(byPair['BTC/GBP'].deviationBps > 2000, `mid deviation ${byPair['BTC/GBP'].deviationBps}`);
    assert.equal(byPair['BTC/GBP'].priceBasis, 'executable');
    // Its bid converts to well under the BTC/USD ask, so selling via GBP loses.
    assert.ok(byPair['BTC/GBP'].sellPrice < 60_176.92);
    assert.ok(byPair['BTC/GBP'].edgeBps < 0, `edge ${byPair['BTC/GBP'].edgeBps}`);
    assert.ok(analysis.routes.every((r) => r.best === null), 'no executable loop clears fees');
  });

  it('prices EUR from its top of book at reference FX and marks it indicative', () => {
    const eur = byPair['BTC/EUR'];
    assert.equal(eur.conversionSource, 'external');
    assert.equal(eur.priceBasis, 'indicative');
    assert.equal(eur.executable, false);
    assert.ok(eur.edgeBps > 500 && eur.edgeSide === 'sell', `edge ${eur.edgeBps} ${eur.edgeSide}`);
    assert.ok(!analysis.routes.some((r) => r.buy === 'btceur' || r.sell === 'btceur'));
  });

  it('reports spread and top-of-book depth, and lists indicative pairs last', () => {
    assert.ok(byPair['BTC/GBP'].spreadBps > 4000);
    assert.ok(Math.abs(byPair['BTC/EUR'].topBidHome - 59_051.53 * 0.02 * 1.099) < 1);
    assert.equal(analysis.pairs.at(-1).pair, 'BTC/EUR');
  });
});

describe('venue symbol helpers', () => {
  it('splits Gemini-style concatenated symbols', () => {
    const known = new Set(['BTC', 'USD', 'GUSD', 'USDT', 'EUR']);
    assert.deepEqual(splitConcatenatedSymbol('btcgusd', known), { base: 'BTC', quote: 'GUSD' });
    assert.deepEqual(splitConcatenatedSymbol('btcusdt', known), { base: 'BTC', quote: 'USDT' });
    assert.deepEqual(splitConcatenatedSymbol('gusdusd', known), { base: 'GUSD', quote: 'USD' });
    assert.equal(splitConcatenatedSymbol('btcgusdperp', known), null);
  });

  it('maps Kraken legacy asset codes', () => {
    assert.equal(normalizeCurrency('XBT'), 'BTC');
    assert.equal(normalizeCurrency('ZCAD'), 'CAD');
    assert.equal(normalizeCurrency('usdt'), 'USDT');
  });
});

describe('evaluateRoute', () => {
  const plan = planVenue({ markets: KRAKEN_MARKETS, quoteCurrencies: QUOTES });

  it('matches analyzeVenue route output exactly for healthy, profitable, and stale routes', () => {
    const books = healthyBooks();
    books.XXBTZCAD = { bids: [[67_100, 0.5], [67_000, 1]], asks: [[67_200, 0.5], [134_500, 5]] };
    const bookFetchedAt = {
      ZUSDZCAD: 1000,
      USDTZUSD: 2000,
      XXBTZCAD: 3000,
      XBTUSDT: 4000,
      XXBTZUSD: 9000, // 6000ms after XXBTZCAD -> stale
    };
    const opts = {
      plan,
      books,
      bookFetchedAt,
      feeBps: 40,
      notionalUsd: 1000,
      minEdgeBps: 50,
      minAlertNotionalUsd: 750,
    };
    const analysis = analyzeVenue({ venue: 'kraken', ...opts });
    assert.ok(analysis.routes.length > 0);
    for (const expected of analysis.routes) {
      const actual = evaluateRoute({ ...opts, buy: expected.buy, sell: expected.sell });
      assert.deepEqual(actual, expected);
    }
    const fresh = evaluateRoute({
      ...opts,
      buy: 'XXBTZCAD',
      sell: 'XXBTZUSD',
      bookFetchedAt: { ...bookFetchedAt, XXBTZCAD: 8000, XXBTZUSD: 9000, ZUSDZCAD: 7000 },
    });
    assert.equal(fresh.stale, false);
    assert.ok(fresh.alertBest.profitUsd > 0);
  });

  it('returns null for invalid, same-symbol, unconvertible, or unusable-book routes', () => {
    const books = healthyBooks();
    assert.equal(evaluateRoute({ plan, buy: 'XXBTZUSD', sell: 'XXBTZUSD', books }), null);
    assert.equal(evaluateRoute({ plan, buy: 'MISSING', sell: 'XXBTZUSD', books }), null);
    assert.equal(evaluateRoute({ plan, buy: 'XXBTZCAD', sell: 'XXBTZUSD', books: { ...books, XXBTZCAD: { bids: [], asks: [] } } }), null);
    assert.equal(evaluateRoute({ plan, buy: 'XXBTZCAD', sell: 'XXBTZUSD', books: { ...books, ZUSDZCAD: { bids: [], asks: [] } } }), null);
  });

  it('continues scanning larger tiers when tiny positive profit rounds to $0.00 at $100', () => {
    const parityPlan = planVenue({
      markets: [market('BTC-USD', 'BTC', 'USD'), market('BTC-USDC', 'BTC', 'USDC')],
      quoteCurrencies: ['USD', 'USDC'],
      parity: [['USDC', 'USD']],
    });
    /** @type {Record<string, import('../src/arbitrage/book-math').Book>} */
    const books = {
      // +0.4 bps gross/net: at $100 unrounded profit is $0.004 (rounds to $0.00),
      // while at $1,000,000 profit is $40.00.
      'BTC-USDC': { bids: [[99_999, 100]], asks: [[100_000, 100]] },
      'BTC-USD': { bids: [[100_004, 100]], asks: [[100_005, 100]] },
    };
    const route = evaluateRoute({
      plan: parityPlan,
      buy: 'BTC-USDC',
      sell: 'BTC-USD',
      books,
      feeBps: 0,
      minEdgeBps: 0,
    });
    assert.deepEqual(route.best, { notionalUsd: 1_000_000, netBps: 0.4, profitUsd: 40, exhausted: false });
    assert.equal(route.largestProfitableUsd, 1_000_000);
  });

  it('breaks early on thin-book exhaustion mid-grid and preserves the best executable tier', () => {
    const parityPlan = planVenue({
      markets: [market('BTC-USD', 'BTC', 'USD'), market('BTC-USDC', 'BTC', 'USDC')],
      quoteCurrencies: ['USD', 'USDC'],
      parity: [['USDC', 'USD']],
    });
    let askWalks = 0;
    /** @type {import('../src/arbitrage/book-math').BookLevel[]} */
    const thinAsks = [[100_000, 0.006]]; // $600 depth: fills $100, $250, $500; exhausts at $1,000
    const origIter = thinAsks[Symbol.iterator].bind(thinAsks);
    Object.defineProperty(thinAsks, Symbol.iterator, {
      value() {
        askWalks += 1;
        return origIter();
      },
    });
    /** @type {Record<string, import('../src/arbitrage/book-math').Book>} */
    const books = {
      'BTC-USDC': { bids: [[99_999, 10]], asks: thinAsks },
      'BTC-USD': { bids: [[101_000, 10]], asks: [[101_010, 10]] },
    };
    const route = evaluateRoute({
      plan: parityPlan,
      buy: 'BTC-USDC',
      sell: 'BTC-USD',
      books,
      feeBps: 0,
      notionalUsd: 1000,
    });
    assert.equal(route.atNotional.exhausted, true);
    assert.equal(route.best.notionalUsd, 500);
    assert.equal(route.largestProfitableUsd, 500);
    // 2 walks for atNotional/gross + 4 grid tiers ($100, $250, $500, $1000 exhausted) + 1 for alertBest grossBps
    assert.equal(askWalks, 7);
  });

  it('breaks early on unprofitable routes instead of walking remaining size tiers', () => {
    const parityPlan = planVenue({
      markets: [market('BTC-USD', 'BTC', 'USD'), market('BTC-USDC', 'BTC', 'USDC')],
      quoteCurrencies: ['USD', 'USDC'],
      parity: [['USDC', 'USD']],
    });
    const countWalks = (/** @type {import('../src/arbitrage/book-math').BookLevel[]} */ levels) => {
      let walks = 0;
      const origIter = levels[Symbol.iterator].bind(levels);
      Object.defineProperty(levels, Symbol.iterator, {
        value() {
          walks += 1;
          return origIter();
        },
      });
      return () => walks;
    };

    // Deep unprofitable books: without early break this would walk all 13 tiers (15 total walks).
    /** @type {import('../src/arbitrage/book-math').BookLevel[]} */
    const unprofitableAsks = [[100_000, 100]];
    const getUnprofitableWalks = countWalks(unprofitableAsks);
    const unprofitable = evaluateRoute({
      plan: parityPlan,
      buy: 'BTC-USDC',
      sell: 'BTC-USD',
      books: {
        'BTC-USDC': { bids: [[99_990, 100]], asks: unprofitableAsks },
        'BTC-USD': { bids: [[99_995, 100]], asks: [[100_005, 100]] },
      },
      feeBps: 40,
      notionalUsd: 1000,
    });
    assert.equal(unprofitable.best, null);
    assert.equal(unprofitable.largestProfitableUsd, null);
    // 2 walks for atNotional/gross + 1 walk for the first size tier ($100) before breaking.
    assert.equal(getUnprofitableWalks(), 3);

    // Profitable at small sizes ($100, $250, $500) then slips below profitability at $1,000.
    /** @type {import('../src/arbitrage/book-math').BookLevel[]} */
    const slippingAsks = [[98_000, 0.0055], [105_000, 100]];
    const getSlippingWalks = countWalks(slippingAsks);
    const slipping = evaluateRoute({
      plan: parityPlan,
      buy: 'BTC-USDC',
      sell: 'BTC-USD',
      books: {
        'BTC-USDC': { bids: [[97_990, 100]], asks: slippingAsks },
        'BTC-USD': { bids: [[100_000, 100]], asks: [[100_010, 100]] },
      },
      feeBps: 40,
      notionalUsd: 1000,
    });
    assert.equal(slipping.best.notionalUsd, 500);
    assert.equal(slipping.largestProfitableUsd, 500);
    // 2 walks for atNotional/gross + 4 grid tiers ($100, $250, $500, $1000 break) + 1 for alertBest grossBps.
    assert.equal(getSlippingWalks(), 7);
  });

  it('preserves scanning smaller profitable tiers on non-ascending custom sizeGridUsd when minAlertNotionalUsd is 0', () => {
    const parityPlan = planVenue({
      markets: [market('BTC-USD', 'BTC', 'USD'), market('BTC-USDC', 'BTC', 'USDC')],
      quoteCurrencies: ['USD', 'USDC'],
      parity: [['USDC', 'USD']],
    });
    /** @type {Record<string, import('../src/arbitrage/book-math').Book>} */
    const books = {
      // Profitable at $500, unprofitable after slippage at $1,000.
      'BTC-USDC': { bids: [[97_990, 100]], asks: [[98_000, 0.0055], [105_000, 100]] },
      'BTC-USD': { bids: [[100_000, 100]], asks: [[100_010, 100]] },
    };
    const opts = {
      plan: parityPlan,
      books,
      feeBps: 40,
      notionalUsd: 1000,
      sizeGridUsd: [1000, 500],
      minAlertNotionalUsd: 0,
    };

    const route = evaluateRoute({ ...opts, buy: 'BTC-USDC', sell: 'BTC-USD' });
    assert.equal(route.best.notionalUsd, 500);
    assert.equal(route.alertBest.notionalUsd, 500);
    assert.equal(route.largestProfitableUsd, 500);

    const analysis = analyzeVenue({ venue: 'test', ...opts });
    const venueRoute = analysis.routes.find((r) => r.buy === 'BTC-USDC' && r.sell === 'BTC-USD');
    assert.deepEqual(venueRoute, route);
  });

  it('falls back to full size scan when a leg book is unsorted (violates monotonicity)', () => {
    const parityPlan = planVenue({
      markets: [market('BTC-USD', 'BTC', 'USD'), market('BTC-USDC', 'BTC', 'USDC')],
      quoteCurrencies: ['USD', 'USDC'],
      parity: [['USDC', 'USD']],
    });

    // Unsorted asks: tiny expensive level ($525) hides a deep cheap level behind it.
    // $100 and $250 are unprofitable; larger tiers eat into the 95,000 level and profit.
    const unsortedAsksRoute = evaluateRoute({
      plan: parityPlan,
      buy: 'BTC-USDC',
      sell: 'BTC-USD',
      books: {
        'BTC-USDC': { bids: [[94_000, 10]], asks: [[105_000, 0.005], [95_000, 100]] },
        'BTC-USD': { bids: [[100_000, 100]], asks: [[100_010, 100]] },
      },
      feeBps: 40,
      notionalUsd: 1000,
    });
    assert.ok(unsortedAsksRoute.best !== null && unsortedAsksRoute.best.profitUsd > 0);
    assert.equal(unsortedAsksRoute.largestProfitableUsd, 1_000_000);

    // Unsorted bids: tiny cheap top bid hides a deep high bid behind it.
    const unsortedBidsRoute = evaluateRoute({
      plan: parityPlan,
      buy: 'BTC-USDC',
      sell: 'BTC-USD',
      books: {
        'BTC-USDC': { bids: [[99_990, 100]], asks: [[100_000, 100]] },
        'BTC-USD': { bids: [[95_000, 0.005], [105_000, 100]], asks: [[106_000, 100]] },
      },
      feeBps: 40,
      notionalUsd: 1000,
    });
    assert.ok(unsortedBidsRoute.best !== null && unsortedBidsRoute.best.profitUsd > 0);
    assert.equal(unsortedBidsRoute.largestProfitableUsd, 1_000_000);
  });

  it('matches full-scan semantics and preserves rate monotonicity across randomized staircase and duplicate-level books', () => {
    let seed = 0x5eed1234;
    const rand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    const makeLevels = (basePrice, side, count, baseSize) => {
      /** @type {import('../src/arbitrage/book-math').BookLevel[]} */
      const levels = [];
      let price = basePrice;
      for (let i = 0; i < count; i += 1) {
        // Mix staircase jumps and duplicate price levels.
        const step = i === 0 || rand() < 0.3 ? 0 : (0.0005 + rand() * 0.04) * basePrice;
        price = side === 'bids' ? Math.max(0.01, price - step) : price + step;
        const size = baseSize * (0.02 + rand() * 4);
        levels.push([Number(price.toFixed(6)), Number(size.toFixed(6))]);
      }
      return levels;
    };
    const round2 = (v) => Number(v.toFixed(2));
    const round1 = (v) => Number(v.toFixed(1));
    const sizeGrid = [100, 250, 500, 1_000, 2_500, 5_000, 10_000, 25_000, 50_000, 100_000];
    const buyMarket = plan.assetMarkets.find((m) => m.symbol === 'XXBTZCAD');
    const sellMarket = plan.assetMarkets.find((m) => m.symbol === 'XXBTZUSD');
    const legs = [
      ...plan.paths[buyMarket.quote],
      { market: buyMarket, from: buyMarket.quote, to: plan.asset },
      { market: sellMarket, from: plan.asset, to: sellMarket.quote },
    ];

    for (let trial = 0; trial < 60; trial += 1) {
      const fxBid = 1.35 + rand() * 0.1;
      const cadAsk = 80_000 + rand() * 65_000;
      const usdBid = 85_000 + rand() * 20_000;
      /** @type {Record<string, import('../src/arbitrage/book-math').Book>} */
      const books = {
        ZUSDZCAD: {
          bids: makeLevels(fxBid, 'bids', 5, 50_000),
          asks: makeLevels(fxBid * 1.001, 'asks', 5, 50_000),
        },
        XXBTZCAD: {
          bids: makeLevels(cadAsk * 0.998, 'bids', 6, 0.4),
          asks: makeLevels(cadAsk, 'asks', 6, 0.4),
        },
        XXBTZUSD: {
          bids: makeLevels(usdBid, 'bids', 6, 0.4),
          asks: makeLevels(usdBid * 1.002, 'asks', 6, 0.4),
        },
        XBTUSDT: deep(96_000, 0.001, 5),
        USDTZUSD: deep(1, 0.0001, 10_000_000),
      };
      const feeBps = [0, 10, 40][trial % 3];
      const minEdgeBps = [0, 5, 50][trial % 3];
      const minAlertNotionalUsd = [0, 750, 5_000][trial % 3];
      const sizes = minAlertNotionalUsd > 0
        ? [...new Set([...sizeGrid, minAlertNotionalUsd])].sort((a, b) => a - b)
        : sizeGrid;

      // Reference full scan without early break on unprofitability; also verifies monotonicity.
      let refBest = null;
      let refAlertBest = null;
      let refLargest = null;
      let prevRate = Infinity;
      let prevNetBps = Infinity;
      for (const size of sizes) {
        let cur = size;
        let exhausted = false;
        for (const leg of legs) {
          const r = convertThroughBook(cur, leg.from, leg.market, books[leg.market.symbol], leg.market.synthetic ? 0 : feeBps);
          if (!r) { cur = 0; break; }
          if (r.exhausted) exhausted = true;
          cur = r.out;
        }
        if (!(cur > 0) || exhausted) break;
        const rate = cur / size;
        const netBps = round1(((cur - size) / size) * 10_000);
        const profitUsd = round2(cur - size);
        assert.ok(rate <= prevRate + 1e-12, `trial ${trial} size ${size}: rate ${rate} > ${prevRate}`);
        assert.ok(netBps <= prevNetBps, `trial ${trial} size ${size}: netBps ${netBps} > ${prevNetBps}`);
        prevRate = rate;
        prevNetBps = netBps;
        if (netBps < minEdgeBps || profitUsd <= 0) continue;
        const q = { notionalUsd: size, netBps, profitUsd, exhausted: false };
        refLargest = size;
        if (!refBest || q.profitUsd > refBest.profitUsd) refBest = q;
        if (size >= minAlertNotionalUsd && (!refAlertBest || q.profitUsd > refAlertBest.profitUsd)) refAlertBest = q;
      }

      const route = evaluateRoute({
        plan,
        buy: 'XXBTZCAD',
        sell: 'XXBTZUSD',
        books,
        feeBps,
        notionalUsd: 1000,
        sizeGridUsd: sizeGrid,
        minEdgeBps,
        minAlertNotionalUsd,
      });
      assert.deepEqual(route.best, refBest, `trial ${trial} best mismatch`);
      assert.equal(route.largestProfitableUsd, refLargest, `trial ${trial} largestProfitableUsd mismatch`);
      if (refAlertBest === null) {
        assert.equal(route.alertBest, null, `trial ${trial} alertBest should be null`);
      } else {
        assert.equal(route.alertBest.notionalUsd, refAlertBest.notionalUsd, `trial ${trial} alertBest notional mismatch`);
        assert.equal(route.alertBest.profitUsd, refAlertBest.profitUsd, `trial ${trial} alertBest profit mismatch`);
        assert.equal(route.alertBest.netBps, refAlertBest.netBps, `trial ${trial} alertBest netBps mismatch`);
      }
    }
  });
});
