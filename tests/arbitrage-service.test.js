// @ts-check
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');

const { createArbitrageService } = require('../src/arbitrage/arbitrage-service');
const { fetchReferenceFx } = require('../src/arbitrage/venue-sources');
const { createArbitrageSettings, ARBITRAGE_CONFIG_SCHEMA, ARBITRAGE_DEFAULTS } = require('../src/config/settings/arbitrage');
const { tradeEvents } = require('../src/trade-events');
const { validateConfigUpdate } = require('../src/schema-validate');
const { monitorLifecycle } = require('../src/gateway/monitor-feature');
const registerArbitrageRoutes = require('../src/routes/arbitrage-routes');

const MARKETS = [
  { symbol: 'BTCUSD', base: 'BTC', quote: 'USD' },
  { symbol: 'BTCCAD', base: 'BTC', quote: 'CAD' },
  { symbol: 'USDCAD', base: 'USD', quote: 'CAD' },
];
const HEALTHY = {
  BTCUSD: { bids: [[95_990, 2]], asks: [[96_010, 2]] },
  BTCCAD: { bids: [[134_380, 2]], asks: [[134_420, 2]] },
  USDCAD: { bids: [[1.3998, 1e7]], asks: [[1.4002, 1e7]] },
};
const SLIPPED = { ...HEALTHY, BTCCAD: { bids: [[67_100, 0.5]], asks: [[67_200, 0.5], [134_500, 5]] } };

const makeService = ({ configOverrides = {}, markets = MARKETS, fx = null, usePublicSources = false, savedState = null, beforeFetchBook = null, now = Date.now, spacingMs = 0, sleep = /** @type {(ms: number) => Promise<void>} */ (async () => {}) } = {}) => {
  let books = HEALTHY;
  let fail = false;
  const source = {
    id: 'kraken',
    label: 'Kraken',
    minRequestSpacingMs: spacingMs,
    parity: [],
    listMarkets: async () => markets,
    fetchBook: async (symbol) => {
      await beforeFetchBook?.(symbol);
      if (fail) throw new Error('down');
      return books[symbol];
    },
  };
  const config = {
    ...ARBITRAGE_DEFAULTS,
    enabled: true,
    confirmPolls: 2,
    closeAfterPolls: 2,
    referenceFx: { enabled: Boolean(fx), refreshMs: 3_600_000 },
    venues: {
      coinbase: { enabled: false, takerFeeBps: 60 },
      gemini: { enabled: false, takerFeeBps: 40 },
      cryptocom: { enabled: false, takerFeeBps: 50 },
      kraken: { enabled: true, takerFeeBps: 40 },
    },
    ...configOverrides,
  };
  const emitted = [];
  const writes = [];
  const service = createArbitrageService({ to: (room) => ({ emit: (event, payload) => emitted.push({ room, event, payload }) }) }, {
    readJSON: () => savedState,
    writeJSON: (file, state) => writes.push({ file, state: JSON.parse(JSON.stringify(state)) }),
    DATA_DIR: os.tmpdir(),
    getArbitrageConfig: () => config,
    sources: usePublicSources ? undefined : { kraken: source },
    sleep,
    now,
    fetchReferenceFx: async (home) => (typeof fx === 'function' ? fx(home) : fx || {}),
  });
  return {
    service,
    config,
    emitted,
    writes,
    setBooks: (next) => { books = next; },
    setFail: (value) => { fail = value; },
  };
};

const configEndpoint = (service, config) => {
  let handler;
  registerArbitrageRoutes({
    get: () => {},
    post: () => {},
    delete: () => {},
    put: (route, callback) => {
      assert.equal(route, '/api/arbitrage/config');
      handler = callback;
    },
  }, {
    arbitrageService: service,
    getArbitrageConfig: () => config,
    updateArbitrageConfig: (value) => {
      const { venues, ...updates } = /** @type {{venues?: Record<string, object>}} */ (value);
      Object.assign(config, updates);
      for (const [id, patch] of Object.entries(venues || {})) Object.assign(config.venues[id], patch);
    },
  });
  return async (body, expectedStatus = 200) => {
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(payload) { this.body = payload; return this; },
    };
    await handler({ body }, res, (err) => { throw err; });
    assert.equal(res.statusCode, expectedStatus);
    assert.equal(res.body.success, expectedStatus === 200);
    return res.body;
  };
};

const captureTradeEvents = () => {
  const events = [];
  const listener = (event) => events.push(event);
  tradeEvents.on('trade', listener);
  return { events, stop: () => tradeEvents.off('trade', listener) };
};

describe('arbitrage service episodes', () => {
  let capture;
  afterEach(() => capture?.stop());

  it('opens after confirmPolls, tracks peak, and closes after closeAfterPolls misses', async () => {
    capture = captureTradeEvents();
    const { service, emitted, setBooks } = makeService();

    await service.forcePoll();
    assert.equal(service.getAlerts().length, 0, 'healthy books raise nothing');

    setBooks(SLIPPED);
    await service.forcePoll();
    assert.equal(service.getAlerts().length, 0, 'one poll is not enough to confirm');
    await service.forcePoll();

    const open = service.getAlerts({ status: 'open' });
    const opportunity = open.find((a) => a.type === 'opportunity');
    assert.ok(opportunity, JSON.stringify(open));
    assert.equal(opportunity.venue, 'kraken');
    assert.equal(opportunity.pair, 'BTC/CAD');
    assert.equal(opportunity.current.buyPair, 'BTC/CAD');
    assert.equal(opportunity.current.sellPair, 'BTC/USD');
    assert.ok(opportunity.current.netBps > 50);
    // An executable pair alerts only as an opportunity, never also as a dislocation.
    assert.equal(open.filter((a) => a.type === 'dislocation').length, 0);
    assert.ok(emitted.some((e) => e.room === 'arbitrage' && e.event === 'arbitrage:alert'));

    const ping = capture.events.find((e) => e.type === 'arbitrage_opportunity');
    assert.ok(ping, 'opportunity notifies');
    assert.match(ping.message, /^ARBITRAGE Kraken: buy BTC via BTC\/CAD, sell via BTC\/USD/);
    assert.match(ping.message, /no orders placed/);
    assert.equal(capture.events.filter((e) => e.type === 'arbitrage_dislocation').length, 0);

    setBooks(HEALTHY);
    await service.forcePoll();
    assert.equal(service.getAlerts({ status: 'open' }).length, 1, 'one miss keeps it open');
    await service.forcePoll();
    assert.equal(service.getAlerts({ status: 'open' }).length, 0);
    const closed = service.getAlerts({ status: 'closed' }).find((a) => a.type === 'opportunity');
    assert.ok(closed.closedAt);
    assert.ok(closed.peak.profitUsd >= closed.current.profitUsd);
    assert.ok(capture.events.some((e) => e.type === 'arbitrage_closed'));
  });

  it('alerts once, on the rich pair, when one pair is rich and two healthy pairs would tie with it', async () => {
    const MARKETS_4 = [
      { symbol: 'BTCUSD', base: 'BTC', quote: 'USD' },
      { symbol: 'BTCUSDT', base: 'BTC', quote: 'USDT' },
      { symbol: 'BTCCAD', base: 'BTC', quote: 'CAD' },
      { symbol: 'USDCAD', base: 'USD', quote: 'CAD' },
      { symbol: 'USDTUSD', base: 'USDT', quote: 'USD' },
    ];
    const RICH_FOUR = {
      BTCUSD: HEALTHY.BTCUSD,
      BTCUSDT: HEALTHY.BTCUSD,
      // Rich on the sell side: CAD bids far above the USD-implied price, so the
      // best route buys cheap BTC/USD and sells the rich BTC/CAD bid.
      BTCCAD: { bids: [[150_000, 0.5], [149_000, 5]], asks: [[150_040, 0.5], [151_000, 5]] },
      USDCAD: HEALTHY.USDCAD,
      USDTUSD: { bids: [[0.9999, 1e7]], asks: [[1.0001, 1e7]] },
    };
    const { service, setBooks } = makeService({ configOverrides: { confirmPolls: 1 }, markets: MARKETS_4 });
    setBooks(RICH_FOUR);
    await service.forcePoll();
    await service.forcePoll();
    const open = service.getAlerts({ status: 'open' });
    assert.equal(open.length, 1, JSON.stringify(open.map((a) => `${a.type}:${a.pair}`)));
    assert.equal(open[0].pair, 'BTC/CAD');
    assert.equal(open[0].type, 'opportunity');
  });

  it('uses the saved measure currency in opportunity and closed notifications', async (t) => {
    capture = captureTradeEvents();
    const { service, config, setBooks, writes } = makeService({
      configOverrides: { homeCurrency: 'CAD', confirmPolls: 1, closeAfterPolls: 1 },
    });
    t.after(() => service.stop());
    setBooks(SLIPPED);
    await service.forcePoll();

    const [opened] = service.getAlerts({ status: 'open' });
    assert.equal(opened.current.home, 'CAD');
    assert.equal(opened.peak.home, 'CAD');
    const ping = capture.events.find((event) => event.type === 'arbitrage_opportunity');
    assert.equal(ping.message.match(/ CAD\b/g)?.length, 4);
    assert.doesNotMatch(ping.message, /\$/);

    const savedState = writes.at(-1).state;
    delete savedState.alerts[0].current.home;
    delete savedState.alerts[0].peak.home;
    const legacy = makeService({ savedState, configOverrides: { homeCurrency: 'GBP', closeAfterPolls: 1 } });
    t.after(() => legacy.service.stop());

    await configEndpoint(service, config)({ homeCurrency: 'GBP' });
    setBooks(HEALTHY);
    await service.forcePoll();
    assert.match(capture.events.at(-1).message, /peak .* [\d,]+ CAD\)$/);
    assert.doesNotMatch(capture.events.at(-1).message, /\$/);

    await legacy.service.forcePoll();
    assert.equal(capture.events.at(-1).type, 'arbitrage_closed');
    assert.match(capture.events.at(-1).message, /peak .* \$[\d,]+\)$/);
  });

  it('alerts at the configured minimum when a smaller size would make more profit', async () => {
    const { service, setBooks } = makeService({
      configOverrides: { confirmPolls: 1, minAlertNotionalUsd: 750 },
    });
    setBooks({
      ...HEALTHY,
      BTCCAD: { bids: [[67_100, 0.005]], asks: [[67_200, 0.005], [145_000, 5]] },
    });
    await service.forcePoll();

    const route = service.getSnapshot().venues.kraken.analysis.routes.find((r) => r.id === 'BTCCAD>BTCUSD');
    assert.ok(route.best.notionalUsd < 750);
    assert.equal(route.alertBest.notionalUsd, 750);
    assert.ok(route.best.profitUsd > route.alertBest.profitUsd);
    const [alert] = service.getAlerts({ status: 'open' });
    assert.equal(alert.current.routeId, route.id);
    assert.equal(alert.current.notionalUsd, 750);
    assert.equal(alert.current.profitUsd, route.alertBest.profitUsd);
  });

  // Kraken-shaped pacing on a fake clock: 1100ms between books, and 14 more BTC
  // pairs (reference FX only, so no conversion books) between USDCAD and BTCUSD.
  const slowPoll = ({ onFetch = /** @type {(symbol: string, count: number) => number|void} */ (() => {}), moreMarkets = [] } = {}) => {
    let time = Date.UTC(2026, 0, 1);
    const requests = [];
    const extra = ['AUD', 'CHF', 'DAI', 'EUR', 'EURC', 'GBP', 'GUSD', 'JPY', 'PYUSD', 'RLUSD', 'SGD', 'USDC', 'USDG', 'USDT'];
    const made = makeService({
      markets: [...MARKETS, ...extra.map((quote) => ({ symbol: `BTCM${quote}`, base: 'BTC', quote })), ...moreMarkets],
      configOverrides: { confirmPolls: 1, closeAfterPolls: 1 },
      spacingMs: 1100,
      now: () => time,
      sleep: async (ms) => {
        for (let i = 0; i < 4; i++) await Promise.resolve();
        time += ms;
      },
      beforeFetchBook: (symbol) => {
        requests.push(symbol);
        time += onFetch(symbol, requests.length) || 0;
      },
    });
    return { ...made, requests };
  };

  it('keeps routes and edges on a slow poll, and alerts only from a tight re-fetch of the route', async () => {
    const { service, setBooks, requests } = slowPoll();
    await service.forcePoll();
    const scanned = requests.length;
    let { analysis } = service.getSnapshot().venues.kraken;
    assert.ok(analysis.routes.length > 0);
    assert.ok(analysis.pairs.every((p) => p.priceBasis !== 'executable' || Number.isFinite(p.edgeBps)));
    assert.equal(service.getAlerts().length, 0);
    const [kraken] = service.getStatus().venues.filter((v) => v.id === 'kraken');
    assert.ok(kraken.bookSpanMs > 5000);
    assert.equal(kraken.skewSkippedRoutes, 2);

    requests.length = 0;
    setBooks(SLIPPED);
    await service.forcePoll();
    assert.deepEqual(requests.slice(scanned), ['USDCAD', 'BTCCAD', 'BTCUSD']);
    assert.equal(service.getAlerts({ status: 'open' }).length, 1);
    ({ analysis } = service.getSnapshot().venues.kraken);
    assert.equal(analysis.routes.find((r) => r.id === 'BTCCAD>BTCUSD').stale, true);
  });

  it('alerts on the route that is most profitable after the re-fetch, not before it', async () => {
    let scan = 0;
    const books = { ...SLIPPED, BTCMUSDT: { bids: [[95_000, 2]], asks: [[96_100, 2]] }, USDTUSD: { bids: [[0.9999, 1e7]], asks: [[1.0001, 1e7]] } };
    const made = slowPoll({
      moreMarkets: [{ symbol: 'USDTUSD', base: 'USDT', quote: 'USD' }],
      onFetch: (_symbol, count) => {
        if (scan && count > scan) made.setBooks({ ...books, BTCUSD: { bids: [[49_000, 2]], asks: [[96_010, 2]] } });
      },
    });
    made.setBooks({ ...books, BTCCAD: HEALTHY.BTCCAD });
    await made.service.forcePoll();
    scan = made.requests.length;
    made.requests.length = 0;
    made.setBooks(books);
    await made.service.forcePoll();
    const [alert] = made.service.getAlerts({ status: 'open' });
    assert.equal(alert.current.routeId, 'BTCCAD>BTCMUSDT');
  });

  it('raises nothing when the re-fetch shows the edge is gone', async () => {
    let scan = 0;
    const made = slowPoll({
      onFetch: (_symbol, count) => { if (scan && count > scan) made.setBooks(HEALTHY); },
    });
    await made.service.forcePoll();
    scan = made.requests.length;
    made.requests.length = 0;
    made.setBooks(SLIPPED);
    await made.service.forcePoll();
    assert.ok(made.requests.length > scan, 'the candidate was re-read');
    assert.equal(made.service.getAlerts().length, 0);
  });

  it('neither opens nor closes an episode while the re-fetch is too slow', async () => {
    let scan = 0;
    let delay = 0;
    let gone = false;
    const { service, setBooks, requests } = slowPoll({
      onFetch: (symbol, count) => {
        if (!scan || count <= scan) return 0;
        if (gone) setBooks(HEALTHY);
        return symbol === 'BTCUSD' ? delay : 0;
      },
    });
    await service.forcePoll();
    scan = requests.length;
    setBooks(SLIPPED);
    const poll = async () => { requests.length = 0; await service.forcePoll(); };

    delay = 5000;
    await poll();
    assert.equal(service.getAlerts().length, 0);
    delay = 0;
    await poll();
    assert.equal(service.getAlerts({ status: 'open' }).length, 1);
    // Late and showing no edge: still not a miss.
    delay = 5000;
    gone = true;
    await poll();
    assert.equal(service.getAlerts({ status: 'open' }).length, 1);
  });

  const createVirtualClock = () => {
    let time = Date.UTC(2026, 0, 1);
    let nextId = 1;
    /** @type {Array<{ id: number, at: number, fn: () => void }>} */
    const timers = [];
    const wait = (ms) => new Promise((resolve) => {
      const id = nextId++;
      timers.push({ id, at: time + Math.max(0, ms), fn: () => resolve(undefined) });
      timers.sort((a, b) => a.at - b.at || a.id - b.id);
    });
    const drainUntil = async (promise) => {
      let done = false;
      promise.finally(() => { done = true; });
      while (!done) {
        for (let i = 0; i < 20; i++) await Promise.resolve();
        if (done) break;
        if (!timers.length) {
          await new Promise((r) => setImmediate(r));
          continue;
        }
        const next = timers.shift();
        time = next.at;
        next.fn();
      }
      return promise;
    };
    return { now: () => time, wait, drainUntil };
  };

  it('paces book fetches start-to-start without RTT stacking and carries pacing into confirmRoute', async () => {
    const clock = createVirtualClock();
    const extra = ['AUD', 'CHF', 'DAI', 'EUR', 'EURC', 'GBP', 'GUSD', 'JPY', 'PYUSD', 'RLUSD', 'SGD', 'USDC', 'USDG', 'USDT'];
    const markets = [...MARKETS, ...extra.map((quote) => ({ symbol: `BTCM${quote}`, base: 'BTC', quote }))];
    const spacingMs = 1100;
    const rttMs = 120;
    /** @type {Array<{ symbol: string, at: number }>} */
    const starts = [];
    let totalSleepMs = 0;
    const { service, setBooks } = makeService({
      markets,
      configOverrides: { confirmPolls: 1, closeAfterPolls: 1 },
      spacingMs,
      now: clock.now,
      sleep: async (ms) => {
        totalSleepMs += ms;
        await clock.wait(ms);
      },
      beforeFetchBook: async (symbol) => {
        starts.push({ symbol, at: clock.now() });
        await clock.wait(rttMs);
      },
    });
    setBooks(SLIPPED);
    await clock.drainUntil(service.forcePoll());

    // 17 scan symbols + 3 confirmation legs (USDCAD, BTCCAD, BTCUSD)
    assert.equal(starts.length, markets.length + 3);
    for (let i = 1; i < starts.length; i++) {
      assert.equal(starts[i].at - starts[i - 1].at, spacingMs, `gap before ${starts[i].symbol} (#${i})`);
    }
    const [kraken] = service.getStatus().venues.filter((v) => v.id === 'kraken');
    assert.equal(kraken.bookSpanMs, (markets.length - 1) * spacingMs);
    assert.equal(kraken.durationMs, (starts.length - 1) * spacingMs + rttMs);
    // First confirm leg sleeps (spacingMs - rttMs) after scan drain; overlapped confirm legs sleep full spacingMs like the scan.
    assert.equal(totalSleepMs, (markets.length - 1) * spacingMs + (spacingMs - rttMs) + 2 * spacingMs);
    assert.equal(service.getAlerts({ status: 'open' }).length, 1);
  });

  it('overlaps slow responses with bounded concurrency when minRequestSpacingMs is positive', async () => {
    const clock = createVirtualClock();
    const extra = ['AUD', 'CHF', 'EUR', 'GBP', 'JPY', 'SGD', 'USDC', 'USDT'];
    const markets = [...MARKETS, ...extra.map((quote) => ({ symbol: `BTCM${quote}`, base: 'BTC', quote }))];
    const spacingMs = 100;
    const rttMs = 500;
    let inFlight = 0;
    let maxConcurrent = 0;
    const startTimes = [];
    const { service } = makeService({
      markets,
      spacingMs,
      now: clock.now,
      sleep: (ms) => clock.wait(ms),
      beforeFetchBook: async () => {
        startTimes.push(clock.now());
        inFlight++;
        if (inFlight > maxConcurrent) maxConcurrent = inFlight;
        await clock.wait(rttMs);
        inFlight--;
      },
    });

    await clock.drainUntil(service.forcePoll());
    assert.equal(startTimes.length, markets.length);
    assert.equal(maxConcurrent, 4, 'concurrency is capped at MAX_IN_FLIGHT_BOOKS');
    for (let i = 1; i < startTimes.length; i++) {
      assert.ok(startTimes[i] - startTimes[i - 1] >= spacingMs, `gap #${i} respected spacingMs`);
    }
    assert.equal(service.getSnapshot().venues.kraken.ok, true);
  });

  it('stops launching new symbols and discards late responses when a poll is superseded', async () => {
    const firstStarted = Promise.withResolvers();
    const releaseFirst = Promise.withResolvers();
    const requested = [];
    const { service } = makeService({
      spacingMs: 50,
      sleep: async () => {},
      beforeFetchBook: async (symbol) => {
        requested.push(symbol);
        if (requested.length === 1) {
          firstStarted.resolve(undefined);
          await releaseFirst.promise;
        }
      },
    });
    service.start();
    const poll = service.forcePoll();
    await firstStarted.promise;
    service.stop();
    releaseFirst.resolve(undefined);
    await poll;
    assert.equal(requested.length, 1, 'no remaining symbols launched after stop');
    assert.equal(service.getSnapshot().at, null, 'late response discarded');
  });

  it('fails fast in confirmRoute without fetching remaining legs when an earlier leg fails', async () => {
    let scan = 0;
    const made = slowPoll({
      onFetch: (symbol, count) => {
        if (scan && count > scan && symbol === 'USDCAD') throw new Error('fx book failed');
      },
    });
    await made.service.forcePoll();
    scan = made.requests.length;
    made.requests.length = 0;
    made.setBooks(SLIPPED);
    await made.service.forcePoll();
    assert.deepEqual(made.requests.slice(scan), ['USDCAD'], 'stops after failed FX leg');
    assert.equal(made.service.getAlerts().length, 0);
  });

  it('confirms a stale route with evaluateRoute without reading unrelated pairs', async () => {
    let scan = 0;
    let unrelatedReads = 0;
    const unrelatedBook = {
      get bids() { unrelatedReads++; return [[95_990, 2]]; },
      get asks() { unrelatedReads++; return [[96_010, 2]]; },
    };
    const books = {
      ...SLIPPED,
      BTCMUSDT: unrelatedBook,
      USDTUSD: { bids: [[0.9999, 1e7]], asks: [[1.0001, 1e7]] },
    };
    const made = slowPoll({
      moreMarkets: [{ symbol: 'USDTUSD', base: 'USDT', quote: 'USD' }],
      onFetch: (_symbol, count) => {
        if (scan && count === scan + 1) unrelatedReads = 0;
      },
    });
    made.setBooks({ ...books, BTCCAD: HEALTHY.BTCCAD });
    await made.service.forcePoll();
    scan = made.requests.length;
    made.requests.length = 0;
    made.setBooks(books);
    await made.service.forcePoll();
    assert.deepEqual(made.requests.slice(scan), ['USDCAD', 'BTCCAD', 'BTCUSD']);
    assert.equal(made.service.getAlerts({ status: 'open' }).length, 1);
    assert.equal(unrelatedReads, 0, 'confirmRoute must not re-run analyzeVenue across unrelated pairs');
  });

  it('overlaps confirmRoute legs up to MAX_IN_FLIGHT_BOOKS while preserving spacing and FX-before-BTC order', async () => {
    const clock = createVirtualClock();
    // 6-leg route: USD->EUR->JPY->BTC->GBP->CAD->USD (4 FX legs + 2 BTC legs)
    // Extra pairs sort alphabetically between BTCA_JPY and BTCZ_GBP so the initial scan exceeds MAX_BOOK_SKEW_MS.
    const sixLegMarkets = [
      { symbol: 'EURUSD', base: 'EUR', quote: 'USD' },
      { symbol: 'EURJPY', base: 'EUR', quote: 'JPY' },
      { symbol: 'USDCAD', base: 'USD', quote: 'CAD' },
      { symbol: 'GBPCAD', base: 'GBP', quote: 'CAD' },
      { symbol: 'BTCAJPY', base: 'BTC', quote: 'JPY' },
      { symbol: 'BTCZGBP', base: 'BTC', quote: 'GBP' },
      ...['AUD', 'CHF', 'DAI', 'EUR', 'EURC', 'GUSD', 'PYUSD', 'RLUSD', 'SGD', 'USDC', 'USDG', 'USDT']
        .map((quote) => ({ symbol: `BTCM${quote}`, base: 'BTC', quote })),
    ];
    const spacingMs = 500;
    const rttMs = 1_800;
    const scanCount = sixLegMarkets.length;
    let totalRequests = 0;
    let confirmInFlight = 0;
    let maxConfirmConcurrent = 0;
    /** @type {Array<{ symbol: string, at: number }>} */
    const confirmStarts = [];
    const { service, setBooks } = makeService({
      markets: sixLegMarkets,
      configOverrides: { confirmPolls: 1, closeAfterPolls: 1 },
      spacingMs,
      now: clock.now,
      sleep: (ms) => clock.wait(ms),
      beforeFetchBook: async (symbol) => {
        const idx = ++totalRequests;
        const isConfirm = idx > scanCount;
        if (isConfirm) {
          confirmStarts.push({ symbol, at: clock.now() });
          confirmInFlight++;
          if (confirmInFlight > maxConfirmConcurrent) maxConfirmConcurrent = confirmInFlight;
        }
        await clock.wait(rttMs);
        if (isConfirm) confirmInFlight--;
      },
    });
    setBooks({
      EURUSD: { bids: [[0.9999, 1e7]], asks: [[1.0001, 1e7]] },
      EURJPY: { bids: [[99.99, 1e7]], asks: [[100.01, 1e7]] },
      USDCAD: { bids: [[0.9999, 1e7]], asks: [[1.0001, 1e7]] },
      GBPCAD: { bids: [[0.9999, 1e7]], asks: [[1.0001, 1e7]] },
      // BTCAJPY cheap (~67k USD) vs BTCZGBP normal (~96k USD)
      BTCAJPY: { bids: [[6_700_000, 0.5]], asks: [[6_720_000, 0.5], [9_600_000, 5]] },
      BTCZGBP: { bids: [[95_990, 2]], asks: [[96_010, 2]] },
    });

    await clock.drainUntil(service.forcePoll());
    assert.deepEqual(
      confirmStarts.map((s) => s.symbol),
      ['EURUSD', 'EURJPY', 'GBPCAD', 'USDCAD', 'BTCAJPY', 'BTCZGBP'],
      'preserves FX-before-BTC launch order',
    );
    assert.equal(maxConfirmConcurrent, 4, 'confirmRoute concurrency is capped at MAX_IN_FLIGHT_BOOKS');
    for (let i = 1; i < confirmStarts.length; i++) {
      assert.ok(confirmStarts[i].at - confirmStarts[i - 1].at >= spacingMs, `confirm gap #${i} respects spacingMs`);
    }
    assert.equal(service.getAlerts({ status: 'open' }).length, 1);
  });

  it('keeps confirmRoute strictly sequential when minRequestSpacingMs is 0', async () => {
    const clock = createVirtualClock();
    let inFlight = 0;
    let maxConcurrent = 0;
    let scanCount = 0;
    const { service, setBooks } = makeService({
      configOverrides: { confirmPolls: 1, closeAfterPolls: 1 },
      spacingMs: 0,
      now: clock.now,
      sleep: (ms) => clock.wait(ms),
      beforeFetchBook: async () => {
        scanCount++;
        // Make initial scan stale by spacing out the first 3 fetches via virtual RTT.
        const rtt = scanCount <= 3 ? 6_000 : 100;
        if (scanCount > 3) {
          inFlight++;
          if (inFlight > maxConcurrent) maxConcurrent = inFlight;
        }
        await clock.wait(rtt);
        if (scanCount > 3) inFlight--;
      },
    });
    setBooks(SLIPPED);
    await clock.drainUntil(service.forcePoll());
    assert.equal(scanCount, 6, '3 scan fetches + 3 confirm fetches');
    assert.equal(maxConcurrent, 1, 'unpaced confirmRoute stays sequential');
    assert.equal(service.getAlerts({ status: 'open' }).length, 1);
  });

  it('reuses pass-scoped FX and BTC books across candidates and anomalies, re-fetches expired books, and isolates polls', async () => {
    const clock = createVirtualClock();
    const extra = ['AUD', 'CHF', 'DAI', 'EURC', 'GUSD', 'JPY', 'PYUSD', 'RLUSD', 'SGD', 'USDC', 'USDG'];
    // Put BTCAC (CAD) and BTCAG (GBP) before BTCM* and BTCZE (EUR) / BTCZUSD (USD) after BTCM*
    // so every cross-pair candidate involving CAD/GBP against EUR/USD is stale on initial scan.
    const markets = [
      { symbol: 'BTCAC', base: 'BTC', quote: 'CAD' },
      { symbol: 'BTCAG', base: 'BTC', quote: 'GBP' },
      { symbol: 'BTCZE', base: 'BTC', quote: 'EUR' },
      { symbol: 'BTCZUSD', base: 'BTC', quote: 'USD' },
      { symbol: 'USDCAD', base: 'USD', quote: 'CAD' },
      { symbol: 'EURUSD', base: 'EUR', quote: 'USD' },
      { symbol: 'GBPUSD', base: 'GBP', quote: 'USD' },
      ...extra.map((quote) => ({ symbol: `BTCM${quote}`, base: 'BTC', quote })),
    ];
    const spacingMs = 1_100;
    const rttMs = 350;
    const scanLen = markets.length;
    /** @type {string[]} */
    const requests = [];
    let delayMs = 0;
    let forceDelayOn = /** @type {string|null} */ (null);
    let dropUsdOnConfirm = false;
    const baseBooks = {
      BTCZUSD: { bids: [[95_990, 2]], asks: [[96_010, 2]] },
      // BTCZE slightly lower bid than BTCZUSD so BTCAC>BTCZUSD is candidate #1 and BTCAC>BTCZE is candidate #2
      BTCZE: { bids: [[94_500, 2]], asks: [[94_600, 2]] },
      // Both BTCAC and BTCAG are cheap (~67k USD) so they form two separate anomalies selling into BTCZUSD/BTCZE
      BTCAC: { bids: [[67_100, 0.5]], asks: [[67_200, 0.5], [134_500, 5]] },
      BTCAG: { bids: [[67_100, 0.5]], asks: [[67_200, 0.5], [96_500, 5]] },
      USDCAD: { bids: [[1.3998, 1e7]], asks: [[1.4002, 1e7]] },
      EURUSD: { bids: [[0.9999, 1e7]], asks: [[1.0001, 1e7]] },
      GBPUSD: { bids: [[0.9999, 1e7]], asks: [[1.0001, 1e7]] },
    };
    const { service, setBooks } = makeService({
      markets,
      configOverrides: { confirmPolls: 1, closeAfterPolls: 1 },
      spacingMs,
      now: clock.now,
      sleep: (ms) => clock.wait(ms),
      beforeFetchBook: async (symbol) => {
        requests.push(symbol);
        const isConfirm = requests.length > scanLen;
        if (isConfirm && dropUsdOnConfirm && symbol === 'BTCZUSD') {
          setBooks({ ...baseBooks, BTCZUSD: { bids: [[45_000, 2]], asks: [[96_010, 2]] } });
        }
        await clock.wait(isConfirm && forceDelayOn === symbol ? delayMs : rttMs);
      },
    });

    // Poll 1: candidate 1 (BTCAC>BTCZUSD) drops edge on confirm, so candidate 2 (BTCAC>BTCZE)
    // reuses USDCAD & BTCAC; anomaly 2 (BTCAG) reuses BTCZUSD, EURUSD, and BTCZE.
    dropUsdOnConfirm = true;
    setBooks(baseBooks);
    await clock.drainUntil(service.forcePoll());
    const confirm1 = requests.slice(scanLen);
    // Candidate 1 fetches USDCAD, BTCAC, BTCZUSD; candidate 2 reuses USDCAD & BTCAC and only fetches EURUSD, BTCZE.
    // Anomaly 2 candidate 1 fetches GBPUSD, BTCAG and re-fetches aged BTCZUSD; candidate 2 reuses GBPUSD, EURUSD, BTCAG and re-fetches aged BTCZE (9 vs 14 fetches).
    assert.deepEqual(confirm1, ['USDCAD', 'BTCAC', 'BTCZUSD', 'EURUSD', 'BTCZE', 'GBPUSD', 'BTCAG', 'BTCZUSD', 'BTCZE']);
    assert.equal(service.getAlerts({ status: 'open' }).length, 2, 'both anomalies confirm and open');

    // Poll 2: pass-scoped reuse must NOT leak from Poll 1; all legs of candidate 1 are fetched fresh.
    requests.length = 0;
    dropUsdOnConfirm = false;
    setBooks(baseBooks);
    await clock.drainUntil(service.forcePoll());
    const confirm2 = requests.slice(scanLen);
    // Anomaly 1 (BTCAC>BTCZUSD) fetches USDCAD, BTCAC, BTCZUSD;
    // Anomaly 2 (BTCAG>BTCZUSD) reuses BTCZUSD and fetches GBPUSD, BTCAG;
    // Anomaly 3 (BTCAG>BTCZE) reuses GBPUSD & BTCAG and fetches EURUSD, BTCZE (7 vs 10 fetches).
    assert.deepEqual(confirm2, ['USDCAD', 'BTCAC', 'BTCZUSD', 'GBPUSD', 'BTCAG', 'EURUSD', 'BTCZE']);

    // Poll 3: when a confirmed BTC leg ages past CONFIRM_BTC_REUSE_MS (2500ms), candidate 2 must re-fetch it
    // while USDCAD (within CONFIRM_FX_REUSE_MS = 5000ms) is still reused.
    requests.length = 0;
    dropUsdOnConfirm = true;
    forceDelayOn = 'BTCZUSD';
    delayMs = 2_000;
    setBooks(baseBooks);
    await clock.drainUntil(service.forcePoll());
    const confirm3 = requests.slice(scanLen);
    assert.deepEqual(confirm3.slice(0, 6), ['USDCAD', 'BTCAC', 'BTCZUSD', 'EURUSD', 'BTCAC', 'BTCZE']);

    // Poll 4: when a confirmed FX leg ages past CONFIRM_FX_REUSE_MS (5000ms), candidate 2 must re-fetch it too.
    requests.length = 0;
    dropUsdOnConfirm = true;
    forceDelayOn = 'BTCZUSD';
    delayMs = 4_000;
    setBooks(baseBooks);
    await clock.drainUntil(service.forcePoll());
    const confirm4 = requests.slice(scanLen);
    assert.deepEqual(confirm4.slice(0, 7), ['USDCAD', 'BTCAC', 'BTCZUSD', 'USDCAD', 'EURUSD', 'BTCAC', 'BTCZE']);
  });

  it('stops launching confirmRoute legs immediately when superseded via isCurrent()', async () => {
    const confirmStarted = Promise.withResolvers();
    const releaseConfirm = Promise.withResolvers();
    const extra = ['AUD', 'CHF', 'DAI', 'EUR', 'EURC', 'GBP', 'GUSD', 'JPY', 'PYUSD', 'RLUSD', 'SGD', 'USDC', 'USDG', 'USDT'];
    const markets = [...MARKETS, ...extra.map((quote) => ({ symbol: `BTCM${quote}`, base: 'BTC', quote }))];
    let time = Date.UTC(2026, 0, 1);
    const requests = [];
    const { service, setBooks } = makeService({
      markets,
      configOverrides: { confirmPolls: 1, closeAfterPolls: 1 },
      spacingMs: 1_100,
      now: () => time,
      sleep: async (ms) => {
        for (let i = 0; i < 4; i++) await Promise.resolve();
        time += ms;
      },
      beforeFetchBook: async (symbol) => {
        requests.push(symbol);
        if (requests.length === markets.length + 1) {
          confirmStarted.resolve(undefined);
          await releaseConfirm.promise;
        }
      },
    });
    setBooks(SLIPPED);
    service.start();
    const poll = service.forcePoll();
    await confirmStarted.promise;
    service.stop();
    releaseConfirm.resolve(undefined);
    await poll;
    assert.deepEqual(requests.slice(markets.length), ['USDCAD'], 'no remaining confirm legs launched after stop');
    assert.equal(service.getAlerts().length, 0, 'superseded confirmation opens no alerts');
  });

  it('refetches reference FX as soon as homeCurrency changes, dropping the old rates', async () => {
    const homes = [];
    const { service, config } = makeService({
      fx: (home) => {
        homes.push(home);
        if (home === 'EUR') throw new Error('down');
        return { CAD: 0.7 };
      },
    });
    await service.forcePoll();
    await service.forcePoll();
    assert.deepEqual(homes, ['USD']);
    config.homeCurrency = 'CAD';
    await service.forcePoll();
    assert.deepEqual(homes, ['USD', 'CAD']);
    config.homeCurrency = 'EUR';
    await service.forcePoll();
    assert.equal(service.getStatus().referenceFx.currencies, 0);
    assert.equal(service.getStatus().referenceFx.error, 'down');
  });

  it('runs one queued follow-up after an in-flight poll', async () => {
    const bookStarted = Promise.withResolvers();
    const releaseBook = Promise.withResolvers();
    let bookReads = 0;
    const { service } = makeService({
      beforeFetchBook: async () => {
        if (++bookReads !== 1) return;
        bookStarted.resolve(undefined);
        await releaseBook.promise;
      },
    });
    const first = service.forcePoll();
    await bookStarted.promise;
    const followUp = service.forcePoll();
    try {
      assert.equal(service.forcePoll(), followUp, 'overlapping requests share the queued poll');
      assert.equal(bookReads, 1, 'the queue waits for the active poll');
    } finally {
      releaseBook.resolve(undefined);
      await Promise.all([first, followUp]);
    }
    assert.equal(service.getStatus().pollCount, 2);
  });

  it('does not close an episode while its venue is unreachable', async () => {
    const { service, setBooks, setFail } = makeService();
    setBooks(SLIPPED);
    await service.forcePoll();
    await service.forcePoll();
    assert.ok(service.getAlerts({ status: 'open' }).length > 0);

    setFail(true);
    for (let i = 0; i < 4; i++) await service.forcePoll();
    assert.ok(service.getAlerts({ status: 'open' }).length > 0, 'failed reads are not misses');
    const kraken = service.getStatus().venues.find((v) => v.id === 'kraken');
    assert.equal(kraken.ok, false);
  });

  it('silently closes a disabled venue immediately and requires fresh confirmation after re-enabling it', async (t) => {
    capture = captureTradeEvents();
    const { service, config, emitted, writes, setBooks } = makeService();
    t.after(() => service.stop());
    const update = configEndpoint(service, config);
    setBooks(SLIPPED);
    await service.forcePoll();
    await service.forcePoll();
    const [open] = service.getAlerts({ status: 'open' });

    await update({ pollIntervalMs: 30_000 });
    assert.equal(service.getAlerts({ status: 'open' })[0].id, open.id, 'an interval change keeps the episode open');
    await update({ venues: { kraken: { enabled: false } } });
    const [closed] = service.getAlerts({ status: 'closed' });
    assert.equal(closed.id, open.id);
    assert.equal(closed.closeReason, 'venue disabled');
    assert.ok(closed.closedAt);
    assert.equal(service.getStatus().openOpportunities, 0);
    assert.equal(service.getSnapshot().venues.kraken, undefined);
    assert.equal(writes.at(-1).state.alerts[0].closeReason, 'venue disabled');
    assert.ok(emitted.some(({ event, payload }) => event === 'arbitrage:alert' && payload.closeReason === 'venue disabled'));
    assert.deepEqual(capture.events.map(({ type }) => type), ['arbitrage_opportunity']);
    const writeCount = writes.length;
    await service.forcePoll();
    assert.equal(writes.length, writeCount);

    await update({ venues: { kraken: { enabled: true } } });
    await service.forcePoll();
    assert.equal(service.getStatus().openOpportunities, 0);
    await service.forcePoll();
    assert.notEqual(service.getAlerts({ status: 'open' })[0].id, open.id);
  });

  it('preserves episodes during maintenance and closes them silently when the monitor is disabled', async () => {
    capture = captureTradeEvents();
    const { service, config, writes, setBooks } = makeService();
    setBooks(SLIPPED);
    await service.forcePoll();
    await service.forcePoll();

    service.stop({ preserveAlerts: true });
    assert.equal(service.getStatus().openOpportunities, 1);
    await configEndpoint(service, config)({ enabled: false });

    assert.equal(service.getStatus().running, false);
    assert.equal(service.getStatus().openOpportunities, 0);
    assert.equal(writes.at(-1).state.alerts[0].closeReason, 'monitor stopped');
    assert.deepEqual(capture.events.map(({ type }) => type), ['arbitrage_opportunity']);
  });

  it('closes persisted open episodes even when starting with the monitor already disabled', () => {
    const { service, writes } = makeService({
      configOverrides: { enabled: false },
      savedState: { alerts: [{ venue: 'kraken', status: 'open', type: 'opportunity' }] },
    });
    service.start();
    assert.equal(service.getStatus().openOpportunities, 0);
    assert.equal(writes[0].state.alerts[0].closeReason, 'monitor stopped');
  });

  describe('gateway restart', () => {
    const restart = async (t, { condition, closeAfterPolls = 2 }) => {
      capture = captureTradeEvents();
      const first = makeService();
      t.after(() => first.service.stop());
      first.service.start();
      first.setBooks(SLIPPED);
      await first.service.forcePoll();
      await first.service.forcePoll();
      assert.equal(first.service.getStatus().openOpportunities, 1);
      monitorLifecycle('Arbitrage', first.service, () => false).stop();
      assert.equal(first.service.getStatus().running, false);
      const state = first.writes.at(-1).state;
      assert.equal(state.alerts[0].status, 'open');

      const second = makeService({ savedState: state, configOverrides: { closeAfterPolls } });
      t.after(() => second.service.stop());
      second.service.start();
      second.setBooks(condition ? SLIPPED : HEALTHY);
      for (let poll = 0; poll < closeAfterPolls; poll++) await second.service.forcePoll();
      return { id: state.alerts[0].id, second };
    };

    it('keeps open episodes across a gateway restart without re-announcing', async (t) => {
      const { id, second } = await restart(t, { condition: true });
      const alerts = second.writes.at(-1).state.alerts;
      assert.equal(alerts.length, 1);
      assert.equal(alerts[0].id, id);
      assert.equal(alerts[0].status, 'open');
      assert.deepEqual(capture.events.map(({ type }) => type), ['arbitrage_opportunity']);
    });

    it('closes the restored episode normally once the condition is gone', async (t) => {
      const { id, second } = await restart(t, { condition: false });
      const alerts = second.writes.at(-1).state.alerts;
      assert.equal(alerts[0].id, id);
      assert.equal(alerts[0].status, 'closed');
      assert.notEqual(alerts[0].closeReason, 'monitor stopped');
      assert.deepEqual(capture.events.map(({ type }) => type), ['arbitrage_opportunity', 'arbitrage_closed']);
    });

    it('closes a restored episode on the first miss when configured for one poll', async (t) => {
      const { id, second } = await restart(t, { condition: false, closeAfterPolls: 1 });
      const [closed] = second.service.getAlerts({ status: 'closed' });
      assert.equal(closed.id, id);
      assert.deepEqual(capture.events.map(({ type }) => type), ['arbitrage_opportunity', 'arbitrage_closed']);
    });

    it('still closes saved open episodes when restarting with the monitor disabled', () => {
      const { service, writes } = makeService({
        configOverrides: { enabled: false },
        savedState: { alerts: [{ venue: 'kraken', status: 'open', type: 'opportunity' }] },
      });
      service.start();
      assert.equal(writes[0].state.alerts[0].closeReason, 'monitor stopped');
    });
  });

  it('does not count dismissed open opportunities in the status', async (t) => {
    const { service, setBooks } = makeService();
    t.after(() => service.stop());
    service.start();
    setBooks(SLIPPED);
    await service.forcePoll();
    await service.forcePoll();
    assert.equal(service.getStatus().openOpportunities, 1);
    service.dismissAlert(service.getAlerts()[0].id);
    assert.equal(service.getStatus().openOpportunities, 0);
    assert.equal(service.getStatus().openAlerts, 0);
  });

  it('discovers Gemini home pairs outside quoteCurrencies and refreshes them on a home change', async (t) => {
    let symbolRequests = 0;
    t.mock.method(globalThis, 'fetch', async (url) => {
      const { hostname, pathname } = new URL(url);
      assert.equal(hostname, 'api.gemini.com');
      if (pathname === '/v1/symbols') {
        symbolRequests++;
        return Response.json(['btcusd', 'btceur', 'btcgbp']);
      }
      assert.match(pathname, /^\/v1\/book\/btc(?:usd|eur|gbp)$/);
      return Response.json({ bids: [{ price: '95990', amount: '2' }], asks: [{ price: '96010', amount: '2' }] });
    });
    const { service, config } = makeService({
      usePublicSources: true,
      configOverrides: {
        homeCurrency: 'EUR',
        quoteCurrencies: ['USD'],
        venues: { gemini: { enabled: true, takerFeeBps: 40 } },
      },
    });
    t.after(() => service.stop());
    const pairs = () => service.getSnapshot().venues.gemini.analysis.pairs.map(({ pair }) => pair).sort();
    await service.forcePoll();
    assert.deepEqual(pairs(), ['BTC/EUR', 'BTC/USD']);

    await configEndpoint(service, config)({ homeCurrency: 'GBP' });
    await service.forcePoll();
    assert.deepEqual(pairs(), ['BTC/GBP', 'BTC/USD']);
    assert.equal(symbolRequests, 2);
  });

  it('rebuilds Gemini market discovery when quote currencies change through the config route', async (t) => {
    let symbolRequests = 0;
    const oldRequestStarted = Promise.withResolvers();
    const releaseOldRequest = Promise.withResolvers();
    t.mock.method(globalThis, 'fetch', async (url) => {
      const { hostname, pathname } = new URL(url);
      assert.equal(hostname, 'api.gemini.com');
      if (pathname === '/v1/symbols') {
        symbolRequests++;
        if (symbolRequests === 3) {
          oldRequestStarted.resolve(undefined);
          await releaseOldRequest.promise;
        }
        return Response.json(['btcusd', 'btcgusd']);
      }
      assert.match(pathname, /^\/v1\/book\/btc(?:usd|gusd)$/);
      return Response.json({ bids: [{ price: '95990', amount: '2' }], asks: [{ price: '96010', amount: '2' }] });
    });
    const { service, config } = makeService({
      usePublicSources: true,
      configOverrides: {
        quoteCurrencies: ['USD'],
        venues: { gemini: { enabled: true, takerFeeBps: 40 } },
      },
    });
    t.after(() => service.stop());
    const update = configEndpoint(service, config);
    const pairs = () => service.getSnapshot().venues.gemini.analysis.pairs.map(({ pair }) => pair).sort();
    await service.forcePoll();
    assert.deepEqual(pairs(), ['BTC/USD']);

    await update({ quoteCurrencies: ['USD', 'GUSD'] });
    await service.forcePoll();
    assert.deepEqual(pairs(), ['BTC/GUSD', 'BTC/USD']);
    assert.equal(symbolRequests, 2);

    await update({ pollIntervalMs: 30_000 });
    await service.forcePoll();
    assert.deepEqual(pairs(), ['BTC/GUSD', 'BTC/USD']);
    assert.equal(symbolRequests, 2, 'an unrelated update keeps the market cache');

    await update({ quoteCurrencies: ['USD'] });
    const oldPoll = service.forcePoll();
    try {
      await Promise.race([oldRequestStarted.promise, oldPoll.then(() => assert.fail('a quote removal must refresh markets'))]);
      await update({ quoteCurrencies: ['USD', 'GUSD'] });
      const replacement = service.forcePoll();
      assert.equal(symbolRequests, 3, 'the replacement waits for the old poll');
      releaseOldRequest.resolve(undefined);
      await replacement;
      assert.deepEqual(pairs(), ['BTC/GUSD', 'BTC/USD']);
    } finally {
      releaseOldRequest.resolve(undefined);
      await oldPoll;
    }
    await service.forcePoll();
    assert.deepEqual(pairs(), ['BTC/GUSD', 'BTC/USD']);
    assert.equal(symbolRequests, 4, 'the old request cannot replace the current cache');
  });

  it('clearAlerts keeps open episodes and dismiss marks one alert', async () => {
    const { service, setBooks } = makeService({ configOverrides: { closeAfterPolls: 1 } });
    setBooks(SLIPPED);
    await service.forcePoll();
    await service.forcePoll();
    const [first] = service.getAlerts({ status: 'open' });
    assert.equal(service.dismissAlert(first.id), true);
    assert.equal(service.dismissAlert('missing'), false);
    service.clearAlerts();
    assert.ok(service.getAlerts().every((a) => a.status === 'open'));
    setBooks(HEALTHY);
    await service.forcePoll();
    service.clearAlerts();
    assert.equal(service.getAlerts().length, 0);
  });

  it('raises watch-only alerts only for a no-round-trip pair whose book is tight', async () => {
    capture = captureTradeEvents();
    const markets = [...MARKETS, { symbol: 'BTCEUR', base: 'BTC', quote: 'EUR' }];
    const { service, setBooks } = makeService({ markets, fx: { EUR: 1.1 } });
    // Gemini-shaped: an empty-looking EUR book with a ~27% spread whose bid
    // still converts above the USD ask. No alert of any kind.
    setBooks({ ...HEALTHY, BTCEUR: { bids: [[59_051, 0.02]], asks: [[77_600, 0.02]] } });
    await service.forcePoll();
    await service.forcePoll();
    assert.equal(service.getAlerts().length, 0, JSON.stringify(service.getAlerts()));

    // A tight EUR book 8% rich is worth watching, but never as an opportunity.
    setBooks({ ...HEALTHY, BTCEUR: { bids: [[59_000, 1]], asks: [[59_050, 1]] } });
    await service.forcePoll();
    await service.forcePoll();
    const open = service.getAlerts({ status: 'open' });
    assert.deepEqual(open.map((a) => `${a.type}:${a.pair}`), ['dislocation:BTC/EUR']);
    assert.equal(open[0].severity, 'info');
    assert.match(capture.events.find(({ type }) => type === 'arbitrage_dislocation').message, /^Price dislocation \(watch only\) Kraken BTC\/EUR/);
  });

  for (const home of ['USD', 'USDC']) {
    it(`opens the watch-only BTC/EUR alert with a ${home} home currency`, async () => {
      const markets = [...MARKETS, { symbol: 'USDCUSD', base: 'USDC', quote: 'USD' }, { symbol: 'BTCEUR', base: 'BTC', quote: 'EUR' }];
      const requests = [];
      const fetchJson = async (url) => {
        requests.push(url);
        return { rates: { EUR: 1 / 1.1 } };
      };
      const { service, setBooks } = makeService({
        markets,
        configOverrides: { homeCurrency: home },
        fx: (currency) => fetchReferenceFx(currency, fetchJson),
      });
      setBooks({ ...HEALTHY, USDCUSD: { bids: [[0.9999, 1e7]], asks: [[1.0001, 1e7]] }, BTCEUR: { bids: [[91_000, 1]], asks: [[91_050, 1]] } });
      await service.forcePoll();
      await service.forcePoll();
      assert.deepEqual(requests, ['https://api.frankfurter.app/latest?from=USD']);
      assert.deepEqual(service.getAlerts({ status: 'open' }).map((a) => `${a.type}:${a.pair}`), ['dislocation:BTC/EUR']);
    });
  }

  it('does nothing while disabled', async () => {
    const { service, writes } = makeService({ configOverrides: { enabled: false } });
    await service.forcePoll();
    service.start();
    assert.equal(service.getStatus().running, false);
    assert.equal(service.getStatus().pollCount, 0);
    assert.equal(writes.length, 0);
  });

  it('exposes no order-placing surface', () => {
    const { service } = makeService();
    for (const name of Object.keys(service)) assert.doesNotMatch(name, /order|place|buy|sell|trade/i);
  });
});

describe('arbitrage config', () => {
  it('validates updates and rejects unknown or out-of-range keys', () => {
    assert.deepEqual(validateConfigUpdate(ARBITRAGE_CONFIG_SCHEMA, { enabled: true, alertMinNetBps: 25, venues: { kraken: { takerFeeBps: 26 } } }, { unknown: 'error' }), {
      value: { enabled: true, alertMinNetBps: 25, venues: { kraken: { takerFeeBps: 26 } } },
      errors: [],
    });
    const { errors } = validateConfigUpdate(ARBITRAGE_CONFIG_SCHEMA, { pollIntervalMs: 10, venues: { binance: {} }, quoteCurrencies: ['cad'], placeOrders: true }, { unknown: 'error' });
    assert.equal(errors.length, 4, errors.join('; '));
  });

  it('rejects unknown config fields before changing config or applying updates', async () => {
    const { service, config } = makeService();
    const before = structuredClone(config);
    const res = await configEndpoint(service, config)({
      enabled: !config.enabled,
      venues: { kraken: { typo: true } },
      unknownKey: true,
    }, 400);

    assert.deepEqual(res.errors, ['venues.kraken.typo: unknown field', 'unknownKey: unknown field']);
    assert.deepEqual(config, before);
  });

  it('deduplicates valid quote currencies by first occurrence', async (t) => {
    const { service, config } = makeService();
    t.after(() => service.stop());
    await configEndpoint(service, config)({ quoteCurrencies: ['CAD', 'USD', 'CAD'] });
    assert.deepEqual(config.quoteCurrencies, ['CAD', 'USD']);
  });

  it('accepts only uppercase 2–6 letter home currency codes via PUT', async () => {
    const { service, config } = makeService({ configOverrides: { enabled: false } });
    const update = configEndpoint(service, config);
    for (const homeCurrency of ['EU', 'EUR', 'ABCDEF']) {
      const response = await update({ homeCurrency });
      assert.equal(response.config.homeCurrency, homeCurrency);
    }
    for (const homeCurrency of ['eur', 'E', 'TOOLONG', 'EU2', ' EUR', 'EUR\n', '', 123]) {
      const response = await update({ homeCurrency }, 400);
      assert.match(response.errors[0], /^homeCurrency:/);
      assert.equal(config.homeCurrency, 'ABCDEF');
    }
  });

  it('merges per-venue updates and clamps hand-edited values', async () => {
    let stored = { global: { arbitrage: { homeCurrency: 'eur', pollIntervalMs: 5, venues: { kraken: { takerFeeBps: -1 } } } } };
    const { getArbitrageConfig, updateArbitrageConfigAsync } = createArbitrageSettings({
      loadConfig: () => stored,
      logger: { warn: () => {} },
      mutateConfigAsync: async (fn) => { const next = JSON.parse(JSON.stringify(stored)); fn(next); stored = next; return next; },
    });
    let config = getArbitrageConfig();
    assert.equal(config.homeCurrency, 'USD');
    assert.equal(config.pollIntervalMs, ARBITRAGE_DEFAULTS.pollIntervalMs);
    assert.equal(config.venues.kraken.takerFeeBps, ARBITRAGE_DEFAULTS.venues.kraken.takerFeeBps);

    await updateArbitrageConfigAsync({ homeCurrency: 'EUR', venues: { kraken: { enabled: false } } });
    await updateArbitrageConfigAsync({ venues: { kraken: { takerFeeBps: 26 } } });
    config = getArbitrageConfig();
    assert.equal(config.homeCurrency, 'EUR');
    assert.equal(config.venues.kraken.enabled, false);
    assert.equal(config.venues.kraken.takerFeeBps, 26);
    assert.equal(config.venues.coinbase.enabled, true);
  });
});

describe('arbitrage alertRevision and sorted alert cache', () => {
  it('keeps alertRevision steady on idle polls (including pollCount % 30 checkpoints) and bumps it on alert mutations', async (t) => {
    const { service, config, setBooks, emitted } = makeService({
      configOverrides: { confirmPolls: 1, closeAfterPolls: 1, maxAlerts: 50 },
      savedState: { alerts: [], pollCount: 30, lastPollAt: null },
    });
    t.after(() => service.stop());

    const initialRev = service.getStatus().alertRevision;
    assert.equal(initialRev, 1);

    // pollCount=30 triggers the periodic checkpoint save, but changed=false so alertRevision stays 1.
    await service.forcePoll();
    assert.equal(service.getStatus().pollCount, 31);
    assert.equal(service.getStatus().alertRevision, initialRev);
    const idleStatus = emitted.filter((e) => e.event === 'arbitrage:status').at(-1);
    assert.equal(idleStatus.payload.alertRevision, initialRev);

    // Opening an alert bumps alertRevision.
    setBooks(SLIPPED);
    await service.forcePoll();
    const openRev = service.getStatus().alertRevision;
    assert.ok(openRev > initialRev);
    const [openAlert] = service.getAlerts({ status: 'open' });
    assert.ok(openAlert);

    // Updating the open alert on the next poll bumps alertRevision.
    await service.forcePoll();
    const updatedRev = service.getStatus().alertRevision;
    assert.ok(updatedRev > openRev);

    // Closing the alert bumps alertRevision.
    setBooks(HEALTHY);
    await service.forcePoll();
    const closedRev = service.getStatus().alertRevision;
    assert.ok(closedRev > updatedRev);

    // Another idle poll leaves alertRevision unchanged.
    await service.forcePoll();
    assert.equal(service.getStatus().alertRevision, closedRev);

    // Dismissing bumps alertRevision.
    assert.equal(service.dismissAlert(openAlert.id), true);
    const dismissedRev = service.getStatus().alertRevision;
    assert.ok(dismissedRev > closedRev);

    // Clearing closed alerts bumps alertRevision.
    service.clearAlerts();
    const clearedRev = service.getStatus().alertRevision;
    assert.ok(clearedRev > dismissedRev);

    // Disabling a venue with an open alert via config update bumps alertRevision.
    setBooks(SLIPPED);
    await service.forcePoll();
    const reopenedRev = service.getStatus().alertRevision;
    assert.ok(reopenedRev > clearedRev);
    config.venues.kraken.enabled = false;
    service.applyConfig();
    const disabledVenueRev = service.getStatus().alertRevision;
    assert.ok(disabledVenueRev > reopenedRev);

    // Restoring state bumps alertRevision.
    service.reloadState();
    assert.ok(service.getStatus().alertRevision > disabledVenueRev);
  });

  it('includes alertRevision in GET /api/arbitrage/alerts and caches sorted results per revision', () => {
    const savedAlerts = [
      { id: 'c1', type: 'opportunity', status: 'closed', openedAt: '2026-01-01T00:01:00.000Z', dismissed: false },
      { id: 'o1', type: 'dislocation', status: 'open', openedAt: '2026-01-01T00:02:00.000Z', dismissed: false },
      { id: 'c2', type: 'opportunity', status: 'closed', openedAt: '2026-01-01T00:05:00.000Z', dismissed: false },
      { id: 'o2', type: 'opportunity', status: 'open', openedAt: '2026-01-01T00:04:00.000Z', dismissed: false },
    ];
    const { service, config } = makeService({ savedState: { alerts: savedAlerts, pollCount: 5, lastPollAt: null } });

    // Exact ordering: open first (newest openedAt first), then closed (newest openedAt first).
    const first = service.getAlerts();
    const second = service.getAlerts();
    assert.equal(first, second, 'repeated unfiltered getAlerts at the same revision reuses cached sorted array');
    assert.deepEqual(first.map((a) => a.id), ['o2', 'o1', 'c2', 'c1']);
    assert.deepEqual(service.getAlerts({ status: 'open' }).map((a) => a.id), ['o2', 'o1']);
    assert.deepEqual(service.getAlerts({ type: 'opportunity' }).map((a) => a.id), ['o2', 'c2', 'c1']);
    assert.deepEqual(service.getAlerts({ status: 'closed', type: 'opportunity' }).map((a) => a.id), ['c2', 'c1']);

    // GET /api/arbitrage/alerts includes alertRevision matching status.
    /** @type {Record<string, Function>} */
    const getHandlers = {};
    registerArbitrageRoutes({
      get: (route, fn) => { getHandlers[route] = fn; },
      post: () => {},
      put: () => {},
      delete: () => {},
    }, {
      arbitrageService: service,
      getArbitrageConfig: () => config,
      updateArbitrageConfig: () => {},
    });
    let envelope;
    getHandlers['/api/arbitrage/alerts']({ query: { limit: '2', offset: '0' } }, { json: (body) => { envelope = body; } });
    assert.equal(envelope.alertRevision, service.getStatus().alertRevision);
    assert.equal(envelope.total, 4);
    assert.deepEqual(envelope.items.map((a) => a.id), ['o2', 'o1']);

    // Mutating an alert invalidates the sorted cache and bumps alertRevision in the route envelope.
    service.dismissAlert('o2');
    const afterMutation = service.getAlerts();
    assert.notEqual(afterMutation, first, 'sorted cache invalidates when alertRevision increments');
    getHandlers['/api/arbitrage/alerts']({ query: { limit: '2', offset: '0' } }, { json: (body) => { envelope = body; } });
    assert.equal(envelope.alertRevision, service.getStatus().alertRevision);
    assert.equal(envelope.alertRevision, 2);
  });

  it('bumps alertRevision, invalidates sorted cache, and publishes status if a side effect throws after mutating alerts', async (t) => {
    const restoredOpen = {
      id: 'restored-1',
      key: 'opportunity:kraken:XXBTZCAD',
      type: 'opportunity',
      severity: 'critical',
      venue: 'kraken',
      venueLabel: 'Kraken',
      pair: 'BTC/CAD',
      status: 'open',
      openedAt: '2026-01-01T00:01:00.000Z',
      lastSeenAt: '2026-01-01T00:02:00.000Z',
      closedAt: null,
      polls: 2,
      current: { netBps: 50, profitUsd: 100, home: 'USD' },
      // Simulate a restored alert missing `peak` as well as a throwing side effect on close.
      dismissed: false,
    };
    const newerClosed = {
      id: 'closed-newer',
      key: 'opportunity:kraken:XXBTZEUR',
      type: 'opportunity',
      severity: 'critical',
      venue: 'kraken',
      venueLabel: 'Kraken',
      pair: 'BTC/EUR',
      status: 'closed',
      openedAt: '2026-01-01T00:05:00.000Z',
      lastSeenAt: '2026-01-01T00:06:00.000Z',
      closedAt: '2026-01-01T00:06:00.000Z',
      polls: 2,
      current: { netBps: 40, profitUsd: 80, home: 'USD' },
      peak: { netBps: 40, profitUsd: 80, home: 'USD' },
      dismissed: false,
    };
    const { service, emitted, setBooks } = makeService({
      configOverrides: { confirmPolls: 1, closeAfterPolls: 1 },
      savedState: { alerts: [restoredOpen, newerClosed], pollCount: 2, lastPollAt: null },
    });
    t.after(() => service.stop());

    // Warm the sorted cache: open alert sorts before newer closed alert.
    const before = service.getAlerts();
    assert.deepEqual(before.map((a) => a.id), ['restored-1', 'closed-newer']);
    const initialRev = service.getStatus().alertRevision;

    // Make the arbitrage_closed notification throw after applyConditions marks the alert closed.
    t.mock.method(tradeEvents, 'emitTradeEvent', (type) => {
      if (type === 'arbitrage_closed') throw new Error('notification transport down');
    });

    setBooks(HEALTHY);
    await service.forcePoll();

    // Even though notifyClosed threw before finishPoll, alertRevision bumped, status was published,
    // and the sorted cache invalidated so restored-1 now sorts after newerClosed.
    assert.equal(service.getStatus().errorCount, 1);
    assert.equal(service.getStatus().alertRevision, initialRev + 1);
    assert.equal(service.getStatus().openAlerts, 0);
    const publishedStatus = emitted.filter((e) => e.event === 'arbitrage:status').at(-1);
    assert.ok(publishedStatus);
    assert.equal(publishedStatus.payload.alertRevision, initialRev + 1);
    assert.equal(publishedStatus.payload.openAlerts, 0);

    const after = service.getAlerts();
    assert.notEqual(after, before);
    assert.deepEqual(after.map((a) => a.id), ['closed-newer', 'restored-1']);
    assert.equal(after.find((a) => a.id === 'restored-1').status, 'closed');
  });
});
