// @ts-check
const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const {
  createUpDownService,
  isFreshPrice,
  computeTickMomentum,
  projectTimeframesForWire,
  PRICE_STALE_MS,
  TICK_SHORT_WINDOW_MS,
  TICK_LONG_WINDOW_MS,
} = require('../src/updown/updown-service')
const { createPriceSources } = require('../src/updown/price-source')
const { summarizeUpDown } = require('../src/updown/health')

const io = { to: () => ({ emit: () => {} }) }
const candleCache = { getCandles: () => [], isSeeded: () => true }
/** Coinbase selected, read through the shared candle cache (the pre-source behavior). */
const coinbase = (cache = candleCache) => ({
  priceSources: createPriceSources({ candleCache: cache, cryptocomCandles: null }),
  getPriceSource: () => 'coinbase',
})

const signalResult = (type) => ({
  type,
  score: type === 'BUY' ? 30 : 0,
  confidence: type === 'BUY' ? 0.5 : 0,
  timestamp: Date.now(),
  timeframes: {},
  trendFilter: { trendBias: /** @type {const} */ ('neutral') },
  volatility: { ratio: 1 },
  trendGate: { open: true },
})

const engineFactory = (computeSignals) => () => ({
  computeSignals,
  getStabilityState: () => ({}),
  setStabilityState: () => {},
})

const scorecardStub = (overrides = {}) => ({
  start: () => Promise.resolve(),
  stop: () => {},
  getMetrics: () => ({ byWindow: {} }),
  recordPrediction: () => {},
  recordPerpFill: () => {},
  ...overrides,
})

describe('UpDown stale-price and lifecycle safety', () => {
  it('classifies only recent, positive marks as fresh', () => {
    assert.equal(isFreshPrice(100, 1_000, 1_000 + PRICE_STALE_MS), true)
    assert.equal(isFreshPrice(100, 1_000, 1_001 + PRICE_STALE_MS), false)
    assert.equal(isFreshPrice(0, 1_000, 1_001), false)
    assert.equal(isFreshPrice(100, 0, 1_001), false)
  })

  it('lets stop win over an in-progress start', async () => {
    let scorecardStops = 0
    /** @type {PromiseWithResolvers<void>} */
    const { promise: deferredStart, resolve: resolveStart } = Promise.withResolvers()
    const service = createUpDownService(io, {
      readJSON: () => null,
      writeJSON: () => {},
      DATA_DIR: '/tmp/updown-service-lifecycle',
      ...coinbase(),
      createSignalEngine: engineFactory(() => signalResult('HOLD')),
      createScorecard: () => scorecardStub({
        start: () => deferredStart,
        stop: () => { scorecardStops++ },
      }),
    })

    const starting = service.start()
    service.stop()
    resolveStart()
    await starting

    assert.equal(service.getStatus().running, false)
    assert.equal(scorecardStops, 1)
  })

  it('announces start and stop to the updown room so pages refresh without polling', async (t) => {
    const states = []
    const recordingIo = { to: (room) => ({ emit: (event, payload) => { if (event === 'updown:state') states.push([room, payload]) } }) }
    const service = createUpDownService(recordingIo, {
      readJSON: () => null,
      writeJSON: () => {},
      DATA_DIR: '/tmp/updown-service-state-events',
      ...coinbase(),
      createSignalEngine: engineFactory(() => signalResult('HOLD')),
      createScorecard: () => scorecardStub(),
    })
    t.after(() => service.stop())
    await service.start()
    service.stop()
    assert.deepEqual(states.slice(0, 2), [['updown', { running: true }], ['updown', { running: false }]])
  })

  it('announces saved contract and position changes after persistence even while stopped', () => {
    const calls = []
    const service = createUpDownService({ to: room => ({ emit: (event, payload) => {
      calls.push({ room, event, payload })
    } }) }, {
      readJSON: () => null,
      writeJSON: (_path, state) => calls.push({ persisted: structuredClone(state) }),
      DATA_DIR: '/tmp/updown-service-change-events',
      ...coinbase(),
      createSignalEngine: engineFactory(() => signalResult('HOLD')),
      createScorecard: () => scorecardStub(),
    })

    service.setContract({ expiry: 1234, target: 105 })
    service.setPosition({ entryPrice: 100, contracts: 2, direction: 'up', entryTime: 1 })
    service.clearPosition()

    assert.equal(service.getStatus().running, false)
    assert.equal(calls.length, 6)
    assert.equal(calls[0].persisted.contract.target, 105)
    assert.deepEqual(calls[1], { room: 'updown', event: 'updown:changed', payload: { field: 'contract' } })
    assert.equal(calls[2].persisted.position.contracts, 2)
    assert.deepEqual(calls[3], { room: 'updown', event: 'updown:changed', payload: { field: 'position' } })
    assert.equal(calls[4].persisted.position, null)
    assert.deepEqual(calls[5], { room: 'updown', event: 'updown:changed', payload: { field: 'position' } })
  })

  it('does not announce contract or position changes when persistence fails', () => {
    const events = []
    const service = createUpDownService({ to: room => ({ emit: (event, payload) => events.push({ room, event, payload }) }) }, {
      readJSON: () => null,
      writeJSON: () => { throw new Error('disk unavailable') },
      DATA_DIR: '/tmp/updown-service-failed-change-events',
      ...coinbase(),
      createSignalEngine: engineFactory(() => signalResult('HOLD')),
      createScorecard: () => scorecardStub(),
    })

    assert.throws(() => service.setContract({ target: 105 }), /disk unavailable/)
    assert.throws(() => service.setPosition({ entryPrice: 100, contracts: 1, direction: 'up' }), /disk unavailable/)
    assert.throws(() => service.clearPosition(), /disk unavailable/)
    assert.deepEqual(events, [])
  })

  it('pauses predictions and paper fills until a stale feed becomes fresh again', async (t) => {
    const startedAt = Date.UTC(2026, 0, 1)
    t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: startedAt })
    let computeCalls = 0
    const service = createUpDownService(io, {
      readJSON: () => null,
      writeJSON: () => {},
      DATA_DIR: '/tmp/updown-service-stale',
      ...coinbase(),
      createSignalEngine: engineFactory(() => {
        computeCalls++
        return signalResult(Date.now() - startedAt >= 40_000 ? 'BUY' : 'HOLD')
      }),
      createScorecard: () => scorecardStub(),
    })

    await service.start()
    service.handlePriceTick(100, startedAt, 'coinbase')
    t.mock.timers.tick(35_000)
    const callsAtStale = computeCalls
    assert.equal(service.getStatus().priceFresh, false)
    assert.equal(service.getStatus().lastPrice, null)
    assert.equal(service.getStatus().perp.contracts, 0)

    t.mock.timers.tick(5_000)
    assert.equal(computeCalls, callsAtStale, 'stale cycles must not run the model')
    assert.equal(service.getStatus().pauseReason, 'stale-price')
    assert.equal(service.getStatus().perp.contracts, 0, 'stale marks must not fill the paper book')

    service.handlePriceTick(101, Date.now(), 'coinbase')
    t.mock.timers.tick(5_000)
    assert.equal(service.getStatus().priceFresh, true)
    assert.equal(service.getStatus().perp.contracts, 1)
    service.stop()
  })

  it('restarts signal confirmation after a pause or a stop, and not between normal cycles (#3176)', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.UTC(2026, 0, 1) })
    const published = { publishedType: 'BUY', publishedAt: 1, hold: null }
    let state = { ...published, pendingType: null, pendingSince: 0 }
    let pendingBefore
    const service = createUpDownService(io, {
      readJSON: () => null,
      writeJSON: () => {},
      DATA_DIR: '/tmp/updown-service-pending',
      ...coinbase(),
      createSignalEngine: () => ({
        getStabilityState: () => ({ ...state }),
        setStabilityState: (next) => { state = { ...state, ...next, pendingType: null, pendingSince: 0 } },
        computeSignals: () => {
          pendingBefore = state.pendingType
          state = { ...state, pendingType: 'SELL', pendingSince: Date.now() }
          return signalResult('HOLD')
        },
      }),
      createScorecard: () => scorecardStub(),
    })
    t.after(() => service.stop())
    const cycle = () => {
      service.handlePriceTick(100, Date.now(), 'coinbase')
      t.mock.timers.tick(5_000)
    }
    await service.start()
    cycle()
    cycle()
    assert.equal(pendingBefore, 'SELL', 'consecutive cycles keep confirming')

    t.mock.timers.tick(3 * 60 * 60_000)
    cycle()
    assert.equal(pendingBefore, null, 'a stale-price pause restarts the confirmation')
    assert.equal(state.publishedType, 'BUY')
    cycle()
    assert.equal(pendingBefore, 'SELL')

    service.stop()
    t.mock.timers.tick(60_000)
    await service.start()
    cycle()
    assert.equal(pendingBefore, null, 'a stop and start restarts it too')
  })

  it('runs no signal cycle or scorecard sample until the candle cache has seeded after a restart', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.UTC(2026, 0, 1) })
    let seeded = false
    let computeCalls = 0
    let sampler
    const service = createUpDownService(io, {
      readJSON: () => null,
      writeJSON: () => {},
      DATA_DIR: '/tmp/updown-service-unseeded',
      ...coinbase({ getCandles: () => [], isSeeded: () => seeded }),
      createSignalEngine: engineFactory(() => {
        computeCalls++
        return signalResult('BUY')
      }),
      createScorecard: () => scorecardStub({
        start: (computeSignals) => { sampler = computeSignals; return Promise.resolve() },
      }),
    })

    await service.start()
    service.handlePriceTick(100, Date.now(), 'coinbase')
    t.mock.timers.tick(5_000)
    assert.equal(computeCalls, 0, 'empty history must not be scored')
    assert.equal(service.getStatus().pauseReason, 'candles-not-seeded')
    assert.equal(sampler(), null, 'the scorecard sampler must not journal an unseeded prediction')
    assert.equal(service.getStatus().perp.contracts, 0)

    seeded = true
    service.handlePriceTick(100, Date.now(), 'coinbase')
    t.mock.timers.tick(5_000)
    assert.ok(computeCalls > 0)
    assert.equal(service.getStatus().perp.contracts, 1)
    service.stop()
  })
})

describe('UpDown scorecard sampling (#2525)', () => {
  it('journals the live cycle result itself, and nothing while the cycle is paused or stalled', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.UTC(2026, 0, 1) })
    const results = []
    let failing = false
    let sampler
    const service = createUpDownService(io, {
      readJSON: () => null,
      writeJSON: () => {},
      DATA_DIR: '/tmp/updown-service-sampler',
      ...coinbase(),
      createSignalEngine: engineFactory(() => {
        if (failing) throw new Error('cycle failed')
        const result = signalResult('BUY')
        results.push(result)
        return result
      }),
      createScorecard: () => scorecardStub({
        start: (computeSignals) => { sampler = computeSignals; return Promise.resolve() },
      }),
    })
    await service.start()
    t.after(() => service.stop())
    const cycle = () => {
      service.handlePriceTick(100, Date.now(), 'coinbase')
      t.mock.timers.tick(5_000)
    }

    assert.equal(sampler(), null, 'no live result yet')
    cycle()
    assert.equal(results.length, 1)
    assert.equal(sampler(), results[0], 'type, score and timeframes all come from one computation')
    assert.equal(results.length, 1, 'sampling never runs a second engine')

    // The cycle keeps failing while prices stay fresh: the last result ages out.
    failing = true
    for (let i = 0; i < 4; i++) cycle()
    assert.equal(service.getStatus().pauseReason, null)
    assert.equal(sampler(), null, 'a result older than three cycles is not journaled')

    failing = false
    cycle()
    assert.equal(sampler(), results[1])
    t.mock.timers.tick(PRICE_STALE_MS)
    assert.equal(service.getStatus().pauseReason, 'stale-price')
    assert.equal(sampler(), null, 'a paused cycle is not journaled')
  })
})

const CYCLE_START = Date.UTC(2026, 0, 1)

// Observe public boundaries without exporting private cycle steps or replacing the book.
// structuredClone retains undefined-valued fields and freezes each write at call time.
/** @param {import('node:test').TestContext} t
 * @param {{saved?: object|null, metrics?: {byWindow: object}, failAt?: string}} [options]
 */
const cycleHarness = async (t, { saved = null, metrics = { byWindow: {} }, failAt } = {}) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: CYCLE_START })
  const calls = []
  const results = []
  let next = {}
  let service
  const record = (name, payload) => {
    calls.push({ name, payload: structuredClone(payload) })
    if (name === failAt) throw new Error(`test failure: ${name}`)
  }
  let metricsReads = 0
  service = createUpDownService({ to: room => ({ emit: (name, payload) => {
    assert.equal(room, 'updown')
    record(name, payload)
  } }) }, {
    readJSON: () => structuredClone(saved),
    writeJSON: (file, state) => record('persist', state),
    DATA_DIR: '/tmp/updown-cycle-in-memory',
    ...coinbase(),
    createSignalEngine: () => {
      return {
        computeSignals: (expiry, position) => {
          record('compute', { expiry, position })
          const result = { ...signalResult('NEUTRAL'), ...next }
          results.push(result)
          return result
        },
        getStabilityState: () => ({ publishedType: 'NEUTRAL' }),
        setStabilityState: () => {},
      }
    },
    createScorecard: () => scorecardStub({
      getMetrics: () => {
        metricsReads++
        return metrics
      },
      recordPerpFill: fill => {
        // A completed fill must already be visible when journaling starts.
        record('fill-book', service.getStatus().perp)
        record('recordPerpFill', fill)
      },
      recordPrediction: (result, source) => {
        assert.equal(result, results.at(-1), 'journal receives the engine result itself')
        record('prediction', { result, source })
      },
    }),
  })
  await service.start()
  t.after(() => { failAt = undefined; service.stop() })
  /** @param {Record<string, any>} [result] @param {Array<number | {price: number, offsetMs: number}>} [prices] */
  const cycle = (result = {}, prices = [100]) => {
    next = result
    prices.forEach((entry, index) => {
      const price = typeof entry === 'number' ? entry : entry.price
      const ts = typeof entry === 'number' ? Date.now() + index * 100 : Date.now() + entry.offsetMs
      service.handlePriceTick(price, ts, 'coinbase')
    })
    calls.length = 0 // tick emissions precede the signal cycle
    t.mock.timers.tick(5_000)
    return calls
  }
  return { service, calls, results, cycle, metricsReads: () => metricsReads }
}

const historyRow = (type, timestamp, score = 0) => ({
  type, action: type === 'BUY' ? 'OPEN' : 'HOLD', score, confidence: 0, timestamp, price: 100,
})
const unfilledHistoryRow = (type, timestamp) => ({ ...historyRow(type, timestamp), filled: false })

describe('UpDown cycle momentum characterization', () => {
  it('marks the open paper position using a numeric-string tick', async t => {
    const { service, calls, cycle } = await cycleHarness(t)
    cycle({ type: 'BUY', score: 30 })
    service.handlePriceTick('120', Date.now(), 'coinbase')
    const tick = calls.find(c => c.name === 'updown:tick').payload
    assert.equal(tick.price, 120)
    assert.equal(tick.perp.contracts, 1)
    assert.equal(tick.perp.markAvailable, true)
    assert.equal(tick.perp.unrealizedPnl, service.getStatus().perp.unrealizedPnl)
  })

  const cases = [
    { name: 'below threshold leaves confidence untouched', input: { score: 4.99, confidence: 0.77 }, prices: [100, 101, 102], score: 4.99, type: 'NEUTRAL' },
    { name: 'zero momentum leaves confidence untouched', input: { type: 'BUY', score: 25, confidence: 0.77 }, prices: [100, 100, 100], score: 25, type: 'BUY' },
    { name: 'threshold score is adjusted', input: { score: 5 }, prices: [100, 101, 102], score: 6.25, type: 'NEUTRAL' },
    { name: 'aligned ticks amplify directional strength', input: { type: 'BUY', score: 30 }, prices: [100, 101, 102], score: 37.5, type: 'STRONG_BUY' },
    { name: 'small momentum scales the boost', input: { type: 'BUY', score: 20 }, prices: [100, 100.05, 100.1], score: 22.5, type: 'BUY' },
    { name: 'opposing ticks damp and round', input: { type: 'BUY', score: 20.01 }, prices: [102, 101, 100], score: 17.01, type: 'BUY' },
    { name: 'damping cannot cancel a published direction', input: { type: 'BUY', score: 16 }, prices: [102, 101, 100], score: 13.6, type: 'BUY' },
    { name: 'missing volatility uses normal threshold', input: { score: 14.5, volatility: undefined }, prices: [100, 101, 102], score: 15, type: 'NEUTRAL' },
    { name: 'low volatility retains its wider clamp', input: { score: 19, volatility: { ratio: 0 } }, prices: [100, 101, 102], score: 22, type: 'NEUTRAL' },
    { name: 'closed trend gate suppresses amplified upgrade', input: { type: 'BUY', score: 30, trendGate: { open: false } }, prices: [100, 101, 102], score: 37.5, type: 'BUY' },
    { name: 'held DOWN exit bypasses closed trend gate and no-trade zone', input: { type: 'BUY', score: 30, trendGate: { open: false }, noTradeZone: true }, position: { direction: 'down', entryPrice: 100, contracts: 1 }, prices: [100, 101, 102], score: 37.5, type: 'STRONG_BUY' },
    { name: 'held UP exit survives no-trade zone', input: { type: 'SELL', score: -30, noTradeZone: true }, position: { direction: 'up', entryPrice: 100, contracts: 1 }, prices: [102, 101, 100], score: -37.5, type: 'STRONG_SELL' },
    { name: 'no-trade zone remains excluded without a held exit', input: { type: 'NO_TRADE_ZONE', score: 14.5, noTradeZone: true }, prices: [100, 101, 102], score: 15, type: 'NO_TRADE_ZONE' },
    { name: 'post-zone NO_TRADE_ZONE bridge is not downgraded to NEUTRAL by live ticks', input: { type: 'NO_TRADE_ZONE', score: 14.5, noTradeZone: false }, prices: [100, 101, 102], score: 15, type: 'NO_TRADE_ZONE' },
    { name: 'maximum engine confidence is preserved', input: { type: 'STRONG_BUY', score: 60, confidence: 1 }, prices: [100, 101, 102], score: 75, type: 'STRONG_BUY' },
    // Long 30s window rises (100 -> 111) while short 10s window falls (120 -> 111): magnitude > 0, direction neutral.
    {
      name: 'neutral direction preserves confidence without boosting',
      input: { type: 'BUY', score: 25, confidence: 0.77 },
      prices: [
        { price: 100, offsetMs: -15_000 },
        { price: 120, offsetMs: -2_000 },
        { price: 115, offsetMs: -1_000 },
        { price: 111, offsetMs: 0 },
      ],
      score: 25,
      type: 'BUY',
    },
  ]
  for (const scenario of cases) {
    it(scenario.name, async t => {
      const { service, cycle, results } = await cycleHarness(t, { saved: { position: scenario.position } })
      const input = { confidence: 0.77, ...scenario.input }
      const calls = cycle(input, scenario.prices)
      const adjusted = { score: scenario.score, type: scenario.type, confidence: input.confidence }
      for (const result of [results[0], calls.find(c => c.name === 'updown:indicators').payload, service.getTradeContext().latestSignal]) {
        assert.deepEqual({ score: result.score, type: result.type, confidence: result.confidence }, adjusted)
      }
      assert.deepEqual(calls.find(c => c.name === 'compute').payload.position, scenario.position ?? null)
      assert.deepEqual(service.getTradeContext().volatility, scenario.input.volatility === undefined && 'volatility' in scenario.input ? null : scenario.input.volatility ?? { ratio: 1 })
    })
  }
})

describe('UpDown cycle history and side-effect characterization', () => {
  it('writes the filled book and signal history together before publishing the events', async t => {
    const metrics = { byWindow: { '1m': { accuracy: 80, total: 10 } } }
    const { cycle, service, metricsReads } = await cycleHarness(t, { metrics })
    const calls = cycle({ type: 'BUY', score: 30, confidence: 0.5, noTradeZone: false, warningZone: null })
    assert.deepEqual(calls.map(c => c.name), [
      'compute', 'fill-book', 'recordPerpFill', 'persist',
      'updown:scorecard', 'updown:indicators', 'prediction', 'updown:signal',
    ])
    const ts = CYCLE_START + 5_000
    const book = calls.find(c => c.name === 'fill-book').payload
    const expectedLots = [{ entryPrice: 100, executionPrice: 100.02, entryFee: 0.5, entryTs: ts, action: 'OPEN', openedBy: 'composite' }]
    assert.equal(book.contracts, 1)
    assert.equal('lots' in book, false)
    assert.equal('closedTrades' in book, false)
    assert.deepEqual(calls.find(c => c.name === 'recordPerpFill').payload, {
      openedBy: 'composite', action: 'OPEN', signalType: 'BUY', price: 100, ts, contracts: 1, side: 'buy', pnl: undefined,
      trade: null, book: { contracts: 1, realizedPnl: 0 },
    })
    const row = { type: 'BUY', action: 'OPEN', filled: true, score: 30, confidence: 0.5, timestamp: ts, price: 100 }
    const writes = calls.filter(c => c.name === 'persist').map(c => c.payload)
    const state = {
      formatVersion: 2,
      priceSource: 'coinbase',
      contract: { expiry: null, target: null, stop: null, range: null, direction: null },
      position: null, signalHistory: [row], stability: { publishedType: 'NEUTRAL' },
      perpBook: { contractSizeBtc: 0.01, lots: expectedLots, realizedPnl: 0, hasLegacyRealizedPnl: false, closedTrades: [], totals: { rounds: 0, wins: 0, losses: 0, winPnlSum: 0, lossPnlSum: 0, bySource: {} }, maxContracts: 1, lastSide: 'BUY', open: true },
    }
    assert.deepEqual(writes, [state])
    assert.deepEqual(service.getStatus().signalHistory, [row])
    assert.deepEqual(calls.find(c => c.name === 'updown:scorecard').payload, metrics)
    const signalPayload = {
      type: 'BUY', action: 'OPEN', score: 30, confidence: 0.5, noTradeZone: false, warningZone: null,
      timestamp: ts,
    }
    assert.deepEqual(calls.find(c => c.name === 'updown:indicators').payload, {
      ...signalPayload,
      timeframes: {}, trendFilter: { trendBias: /** @type {const} */ ('neutral') }, weeklyTrend: undefined,
      dailySMA: undefined, adxRegime: undefined, volatility: { ratio: 1 }, pivotPoints: undefined,
      trendGate: { open: true }, perp: book,
      source: 'composite', flushSetup: null, compositeHold: null,
      tickMomentum: { direction: 'neutral', magnitude: 0, velocity: 0 }, confluence: undefined,
      contractExpired: false,
    })
    assert.deepEqual(calls.find(c => c.name === 'updown:signal').payload, { ...signalPayload, filled: true })
    assert.deepEqual(calls.find(c => c.name === 'prediction').payload, {
      result: { ...signalResult('BUY'), timestamp: ts, noTradeZone: false, warningZone: null }, source: 'signal_change',
    })
    // The signal never reads scorecard metrics (#3069).
    assert.deepEqual(calls[0].payload, { expiry: null, position: null })

    const reads = metricsReads()
    const repeated = cycle({ type: 'BUY', score: 30, confidence: 0.5 })
    assert.deepEqual(repeated.map(c => c.name), ['compute', 'updown:indicators'])
    assert.equal(metricsReads(), reads, 'a cycle without a fill reads no scorecard metrics')
    assert.equal(repeated.at(-1).payload.action, 'HOLD')
    assert.equal(service.getTradeContext().latestSignal.action, 'HOLD')
    assert.equal(service.getStatus().action, 'HOLD', 'live status action reflects perpBook.actionFor rather than stale history OPEN')
    assert.equal(service.getStatus().perp.contracts, 1, 'same-side repeats must not fill')
    assert.deepEqual(service.getStatus().signalHistory, [row])
  })

  it('computes getStatus().action from live perpBook after reload instead of stale history OPEN', async t => {
    const openRow = { type: 'BUY', action: 'OPEN', filled: true, score: 30, confidence: 0.5, timestamp: CYCLE_START, price: 100 }
    const { service } = await cycleHarness(t, {
      saved: {
        signalHistory: [openRow],
        perpBook: {
          contractSizeBtc: 0.01,
          lots: [{ entryPrice: 100, executionPrice: 100.02, entryFee: 0.5, entryTs: CYCLE_START, action: 'OPEN' }],
          realizedPnl: 0,
          hasLegacyRealizedPnl: false,
          closedTrades: [],
          totals: { rounds: 0, wins: 0, losses: 0, winPnlSum: 0, lossPnlSum: 0 },
          maxContracts: 1,
          lastSide: 'BUY',
          open: true,
        },
      },
    })
    assert.equal(service.getStatus().latestSignal.action, 'OPEN')
    assert.equal(service.getStatus().action, 'HOLD')
  })

  for (const age of [299_999, 300_000, 3_600_000]) {
    it(`resumed legacy history (no published type) at age ${age}ms does not append a duplicate HOLD`, async t => {
      const old = historyRow('NEUTRAL', CYCLE_START + 5_000 - age)
      const { service, cycle } = await cycleHarness(t, { saved: { signalHistory: [old] } })
      const calls = cycle()
      assert.deepEqual(calls.map(c => c.name), ['compute', 'persist', 'updown:indicators', 'prediction', 'updown:signal'])
      assert.deepEqual(service.getStatus().signalHistory, [old])
      assert.deepEqual(calls.find(c => c.name === 'persist').payload.signalHistory, [old])
    })

    it(`resumed same-type history at age ${age}ms continues silently from the published type`, async t => {
      const old = historyRow('NEUTRAL', CYCLE_START + 5_000 - age)
      const { service, cycle } = await cycleHarness(t, { saved: { signalHistory: [old], stability: { publishedType: 'NEUTRAL' } } })
      const calls = cycle()
      assert.deepEqual(calls.map(c => c.name), ['compute', 'updown:indicators'])
      assert.deepEqual(service.getStatus().signalHistory, [old])
    })
  }

  it('does not repeat HOLD when internal signal types oscillate while flat or long', async t => {
    const { service, cycle } = await cycleHarness(t)
    cycle({ type: 'NEUTRAL' })
    cycle({ type: 'SELL', score: -20 })
    cycle({ type: 'STRONG_SELL', score: -35 })
    cycle({ type: 'NEUTRAL' })
    assert.deepEqual(service.getStatus().signalHistory.map(r => [r.type, r.action]), [['NEUTRAL', 'HOLD']])

    cycle({ type: 'BUY', score: 25 })
    cycle({ type: 'STRONG_BUY', score: 40 })
    cycle({ type: 'BUY', score: 25 })
    cycle({ type: 'SELL', score: -25 })
    cycle({ type: 'NEUTRAL' })
    cycle({ type: 'SELL', score: -20 })
    assert.deepEqual(
      service.getStatus().signalHistory.map(r => [r.type, r.action]),
      [['NEUTRAL', 'HOLD'], ['BUY', 'OPEN'], ['STRONG_BUY', 'HOLD'], ['SELL', 'CLOSE'], ['NEUTRAL', 'HOLD']],
    )
  })

  it('compacts pre-existing consecutive HOLD rows when loading persisted state', async t => {
    const savedHistory = [
      { type: 'BUY', action: 'OPEN', filled: true, score: 30, confidence: 0.5, timestamp: 1_000, price: 100 },
      { type: 'SELL', action: 'CLOSE', filled: true, score: -25, confidence: 0.5, timestamp: 2_000, price: 101 },
      { type: 'NEUTRAL', action: 'HOLD', filled: false, score: 0, confidence: 0.1, timestamp: 3_000, price: 101 },
      { type: 'SELL', action: 'HOLD', filled: false, score: -20, confidence: 0.4, timestamp: 4_000, price: 100 },
      { type: 'NEUTRAL', action: 'HOLD', filled: false, score: 0, confidence: 0.1, timestamp: 5_000, price: 100 },
    ]
    const { service } = await cycleHarness(t, { saved: { signalHistory: savedHistory } })
    assert.deepEqual(
      service.getStatus().signalHistory.map(r => [r.action, r.timestamp]),
      [['OPEN', 1_000], ['CLOSE', 2_000], ['HOLD', 3_000]],
    )
  })

  it('publishes a resumed same-type BUY fill without duplicating the prediction', async t => {
    const { cycle } = await cycleHarness(t, { saved: { stability: { publishedType: 'BUY' } } })
    const calls = cycle({ type: 'BUY', score: 30 })
    assert.ok(calls.some(c => c.name === 'updown:indicators'))
    assert.ok(!calls.some(c => c.name === 'prediction'))
    const writes = calls.filter(c => c.name === 'persist')
    assert.equal(writes.length, 1)
    assert.equal(writes[0].payload.signalHistory[0].filled, true)
    assert.equal(writes[0].payload.perpBook.lots.length, 1)
    assert.equal(calls.find(c => c.name === 'updown:signal').payload.filled, true)
  })

  it('resuming with a saved published BUY and a different result still emits both', async t => {
    const { cycle } = await cycleHarness(t, { saved: { stability: { publishedType: 'BUY' } } })
    const names = cycle({ type: 'SELL', score: -30 }).map(c => c.name)
    assert.ok(names.includes('prediction') && names.includes('updown:signal'))
  })

  it('excludes NO_TRADE_ZONE rows while still persisting, predicting and publishing changes', async t => {
    const { service, cycle } = await cycleHarness(t)
    const calls = cycle({ type: 'NO_TRADE_ZONE', noTradeZone: true })
    assert.deepEqual(calls.map(c => c.name), ['compute', 'persist', 'updown:indicators', 'prediction', 'updown:signal'])
    assert.deepEqual(service.getStatus().signalHistory, [])
    assert.deepEqual(calls.find(c => c.name === 'persist').payload.signalHistory, [])
    assert.equal(calls.find(c => c.name === 'prediction').payload.result.type, 'NO_TRADE_ZONE')
    assert.equal(calls.at(-1).payload.filled, false)
    assert.deepEqual(cycle({ type: 'NO_TRADE_ZONE' }).map(c => c.name), ['compute', 'updown:indicators'])
  })

  it('an intervening NEUTRAL closes the book and permits another BUY row', async t => {
    const { service, cycle } = await cycleHarness(t)
    cycle({ type: 'BUY', score: 30 })
    cycle({ type: 'NEUTRAL' })
    const calls = cycle({ type: 'BUY', score: 30 })
    assert.deepEqual(service.getStatus().signalHistory.map(r => [r.type, r.action]), [['BUY', 'OPEN'], ['NEUTRAL', 'CLOSE'], ['BUY', 'OPEN']])
    assert.equal(service.getStatus().perp.contracts, 1)
    assert.equal(calls.find(c => c.name === 'recordPerpFill').payload.action, 'OPEN')
  })

  it('NO_TRADE_ZONE keeps an open perp long alive and exposes it for SELL exits', async t => {
    const { service, cycle } = await cycleHarness(t)
    cycle({ type: 'BUY', score: 30 })
    assert.equal(service.getStatus().perp.contracts, 1)

    const ntz = cycle({ type: 'NO_TRADE_ZONE', noTradeZone: true })
    assert.deepEqual(ntz.find(c => c.name === 'compute').payload.position, { direction: 'up' })
    assert.equal(ntz.find(c => c.name === 'updown:indicators').payload.action, 'HOLD')
    assert.equal(ntz.find(c => c.name === 'updown:signal').payload.filled, false)
    assert.equal(service.getStatus().perp.contracts, 1)

    const exit = cycle({ type: 'SELL', score: -30, noTradeZone: true })
    assert.equal(exit.find(c => c.name === 'recordPerpFill').payload.action, 'CLOSE')
    assert.equal(service.getStatus().perp.contracts, 0)
  })

  it('requests both exit sides when perpBook is long while a manual DOWN position is saved', async t => {
    const downPos = { direction: 'down', entryPrice: 100, contracts: 1 }
    const { service, cycle } = await cycleHarness(t, { saved: { position: downPos } })
    cycle({ type: 'BUY', score: 30 })
    assert.equal(service.getStatus().perp.contracts, 1)

    const ntz = cycle({ type: 'NO_TRADE_ZONE', noTradeZone: true })
    assert.deepEqual(ntz.find(c => c.name === 'compute').payload.position, { direction: 'both' })
    assert.equal(service.getStatus().perp.contracts, 1)

    const exit = cycle({ type: 'SELL', score: -30, noTradeZone: true })
    assert.equal(exit.find(c => c.name === 'recordPerpFill').payload.action, 'CLOSE')
    assert.equal(service.getStatus().perp.contracts, 0)

    const afterClose = cycle({ type: 'NO_TRADE_ZONE', noTradeZone: true })
    assert.deepEqual(afterClose.find(c => c.name === 'compute').payload.position, downPos)
  })

  it('NO_TRADE_ZONE does not cause a duplicate HOLD even after 5+ minutes', async t => {
    const { service, cycle } = await cycleHarness(t)
    cycle()
    cycle({ type: 'NO_TRADE_ZONE', noTradeZone: true })
    t.mock.timers.tick(600_000)
    const calls = cycle()
    assert.deepEqual(service.getStatus().signalHistory, [unfilledHistoryRow('NEUTRAL', CYCLE_START + 5_000)])
    assert.deepEqual(calls.map(c => c.name), ['compute', 'persist', 'updown:indicators', 'prediction', 'updown:signal'])
  })

  it('stale cycles do not compute, fill, write, predict or emit until ticks resume', async t => {
    const { service, cycle, calls } = await cycleHarness(t)
    cycle()
    t.mock.timers.tick(30_000)
    calls.length = 0
    t.mock.timers.tick(5_000)
    assert.deepEqual(calls, [])
    assert.equal(service.getTradeContext().lastPrice, null)
    assert.equal(service.getStatus().perp.contracts, 0)
    cycle({ type: 'BUY', score: 30 })
    assert.equal(service.getStatus().perp.contracts, 1)
    assert.equal(calls.at(-1).name, 'updown:signal')
  })

  it('retains the newest 100 history rows on insertion', async t => {
    const history = Array.from({ length: 100 }, (_, i) => ({
      type: i % 2 === 0 ? 'BUY' : 'SELL',
      action: i % 2 === 0 ? 'OPEN' : 'CLOSE',
      filled: true,
      score: i % 2 === 0 ? 30 : -30,
      confidence: 0,
      timestamp: CYCLE_START - (100 - i) * 300_000,
      price: 100,
    }))
    const { service, cycle } = await cycleHarness(t, { saved: { signalHistory: history } })
    const calls = cycle()
    const expected = [...history.slice(1), unfilledHistoryRow('NEUTRAL', CYCLE_START + 5_000)]
    assert.deepEqual(service.getStatus().signalHistory, expected)
    assert.deepEqual(calls.find(c => c.name === 'persist').payload.signalHistory, expected)
  })

  const cycleOrder = ['compute', 'fill-book', 'recordPerpFill', 'persist', 'updown:scorecard', 'updown:indicators', 'prediction', 'updown:signal']
  for (const failAt of ['compute', 'recordPerpFill', 'prediction']) {
    it(`the interval catches ${failAt} failure and stops later cycle effects`, async t => {
      const { cycle, calls, service } = await cycleHarness(t, { failAt })
      assert.doesNotThrow(() => cycle({ type: 'BUY', score: 30 }))
      assert.deepEqual(calls.map(c => c.name), cycleOrder.slice(0, cycleOrder.indexOf(failAt) + 1))
      assert.equal(service.getStatus().perp.contracts, failAt === 'compute' ? 0 : 1)
    })
  }

  it('a failed save after a paper fill still runs the rest of that cycle', async t => {
    const { cycle, calls, service } = await cycleHarness(t, { failAt: 'persist' })
    assert.doesNotThrow(() => cycle({ type: 'BUY', score: 30 }))
    assert.deepEqual(calls.map(c => c.name), cycleOrder)
    assert.equal(calls.find(c => c.name === 'updown:signal').payload.filled, true)
    assert.equal(service.getStatus().perp.contracts, 1)
  })
})

describe('UpDown reload replaces in-memory state', () => {
  it('clears position and paper book when the restored file lacks them, and keeps a full file intact', async () => {
    let file = null
    const writes = []
    const service = createUpDownService(io, {
      readJSON: () => file,
      writeJSON: (_p, data) => writes.push(structuredClone(data)),
      DATA_DIR: '/tmp/updown-service-reload',
      ...coinbase(),
      createSignalEngine: engineFactory(() => signalResult('HOLD')),
      createScorecard: () => scorecardStub(),
    })
    service.setPosition({ entryPrice: 100, contracts: 2, direction: 'up' })
    const book = { lots: [{ entryPrice: 100, contracts: 1, entryTime: 1 }], realizedPnl: 5, open: true }
    file = { position: { entryPrice: 50, contracts: 3, direction: 'up', entryTime: 1 }, perpBook: book }
    await service.start()
    assert.equal(service.getStatus().position.entryPrice, 50, 'full file restores position')
    service.stop()

    file = { contract: {}, signalHistory: [] }
    await service.start()
    assert.equal(service.getStatus().position, null)
    assert.equal(service.getStatus().perp.contracts, 0)
    service.stop()
    const last = writes.at(-1)
    assert.equal(last.position, null)
    assert.equal(last.perpBook.lots.length, 0)
  })
})

describe('computeTickMomentum fixed time windows (#2819)', () => {
  const T0 = Date.UTC(2026, 0, 1)

  it('produces identical momentum across 1/s and 20/s tick rates over the same 10s/30s trajectory', () => {
    const priceAt = (sec) => 100_000 + sec * 10 // +$10/s steady climb
    const build = (stepMs) => {
      const ticks = []
      for (let ms = 0; ms <= TICK_LONG_WINDOW_MS; ms += stepMs) {
        ticks.push({ price: priceAt(ms / 1000), timestamp: T0 + ms })
      }
      return ticks
    }
    const slow = computeTickMomentum(build(1_000), T0 + TICK_LONG_WINDOW_MS)
    const fast = computeTickMomentum(build(50), T0 + TICK_LONG_WINDOW_MS)
    assert.deepEqual(fast, slow)
    assert.equal(slow.direction, 'up')
    assert.equal(slow.velocity, 10)
    // Short window (10s): 100_200 -> 100_300 (+100 / 100_200 * 10_000 ≈ 9.98 bps)
    assert.equal(slow.magnitude, 9.98)
  })

  it('returns neutral/0 when the tick buffer is stale or short window has fewer than 2 ticks', () => {
    const staleTicks = [
      { price: 100, timestamp: T0 },
      { price: 101, timestamp: T0 + 1_000 },
      { price: 102, timestamp: T0 + 2_000 },
    ]
    assert.deepEqual(
      computeTickMomentum(staleTicks, T0 + 2_000 + TICK_SHORT_WINDOW_MS + 1),
      { direction: 'neutral', magnitude: 0, velocity: 0 },
    )
    // Only 1 tick inside the last 10s -> cannot measure 10s momentum.
    const sparse = [
      { price: 100, timestamp: T0 },
      { price: 101, timestamp: T0 + 5_000 },
      { price: 105, timestamp: T0 + 20_000 },
    ]
    assert.deepEqual(
      computeTickMomentum(sparse, T0 + 20_000),
      { direction: 'neutral', magnitude: 0, velocity: 0 },
    )
  })

  it('retains a full 30s long window even under high tick rates (>60 ticks)', async (t) => {
    const { service, calls } = await cycleHarness(t)
    // Feed 100 ticks over 25s: rise from 100 -> 120 in the first 15s, then fall 120 -> 110 in the last 10s.
    // Under the old 60-tick cap, ticks from t=0..10s would be evicted and the long window would turn 'down'.
    const start = Date.now()
    for (let i = 0; i < 100; i++) {
      const ts = start + i * 250
      const price = i < 60 ? 100 + (i / 59) * 20 : 120 - ((i - 60) / 39) * 10
      service.handlePriceTick(price, ts, 'coinbase')
    }
    t.mock.timers.tick(25_000)
    calls.length = 0
    service.handlePriceTick(110, Date.now(), 'coinbase')
    const tick = calls.find(c => c.name === 'updown:tick')?.payload
    assert.ok(tick, 'emitted updown:tick')
    // Long window (30s) is UP (100 -> 110), short window (10s) is DOWN (120 -> 110) => neutral.
    assert.equal(tick.tickMomentum.direction, 'neutral')
    assert.ok(tick.tickMomentum.magnitude > 0)
  })
})

describe('UpDown signal change survives a state save failure (issue #1503)', () => {
  it('still records the prediction and emits updown:signal when persistState throws', async t => {
    const { cycle } = await cycleHarness(t, { failAt: 'persist' })
    const out = cycle({}, [100]) // NEUTRAL: signal change without a paper fill
    assert.ok(out.some(c => c.name === 'persist'), 'persist was attempted')
    assert.ok(out.some(c => c.name === 'prediction' && c.payload.source === 'signal_change'))
    assert.ok(out.some(c => c.name === 'updown:signal'))
  })
})

describe('UpDown WebSocket payload projection', () => {
  it('projects updown:indicators timeframes, omits timeframes from updown:signal, and keeps full result for scorecard', async t => {
    const rawTimeframes = {
      '1m': {
        score: 28.5,
        candleCount: 120,
        scores: { rsi: 50, macd: 40, stochastic: 20, bollinger: 10 },
        indicators: {
          rsi: 34.2,
          stochastic: { k: 18.4, d: 15.1 },
          macd: { macd: 12.3, signal: 8.1, histogram: 4.2 },
          bollingerBands: { upper: 91000, middle: 90000, lower: 89000, percentB: 0.25 },
          atr: 145.6,
          vwap: 89950,
          obv: { value: 12345, slope: 0.4 },
          adx: { adx: 28.1, plusDI: 24, minusDI: 12 },
          williamsR: -78.5,
          cci: -110.2,
          macdDivergence: { type: 'bullish', strength: 0.4 },
          volumeSurge: { surgeRatio: 2.1, multiplier: 1.25, currentVolume: 500, avgVolume: 238 },
          divergence: { type: 'bullish', strength: 0.65, lookback: 14 },
          momentum: { acceleration: 'accelerating', direction: 'up', magnitude: 0.82 },
        },
      },
      '5m': {
        score: -12,
        candleCount: 20,
        scores: { rsi: -10 },
        indicators: {
          rsi: 55,
          volumeSurge: null,
          divergence: undefined,
          momentum: null,
        },
      },
    }
    const { cycle, results } = await cycleHarness(t)
    const calls = cycle({
      type: 'BUY',
      score: 30,
      confidence: 0.72,
      noTradeZone: false,
      warningZone: null,
      timeframes: rawTimeframes,
    })

    const indicatorsPayload = calls.find(c => c.name === 'updown:indicators').payload
    assert.deepEqual(indicatorsPayload.timeframes, {
      '1m': {
        score: 28.5,
        candleCount: 120,
        indicators: {
          volumeSurge: { surgeRatio: 2.1 },
          divergence: { type: 'bullish', strength: 0.65 },
          momentum: { acceleration: 'accelerating', direction: 'up' },
        },
      },
      '5m': {
        score: -12,
        candleCount: 20,
        indicators: {
          volumeSurge: null,
          divergence: null,
          momentum: null,
        },
      },
    })

    // Guard against raw indicator fields leaking back onto the wire.
    const tf1m = indicatorsPayload.timeframes['1m']
    assert.equal('scores' in tf1m, false)
    for (const stripped of ['rsi', 'stochastic', 'macd', 'bollingerBands', 'atr', 'vwap', 'obv', 'adx', 'williamsR', 'cci', 'macdDivergence']) {
      assert.equal(stripped in tf1m.indicators, false, `${stripped} must not be emitted on updown:indicators`)
    }
    assert.deepEqual(Object.keys(tf1m.indicators.volumeSurge), ['surgeRatio'])
    assert.deepEqual(Object.keys(tf1m.indicators.divergence), ['type', 'strength'])
    assert.deepEqual(Object.keys(tf1m.indicators.momentum), ['acceleration', 'direction'])

    // updown:signal omits timeframes and duplicate indicator-regime fields.
    const signalPayload = calls.find(c => c.name === 'updown:signal').payload
    assert.deepEqual(Object.keys(signalPayload).sort(), [
      'action', 'confidence', 'filled', 'noTradeZone', 'score', 'timestamp', 'type', 'warningZone',
    ])
    assert.equal('timeframes' in signalPayload, false)

    // scorecard.recordPrediction still receives the complete unprojected result without mutation.
    const prediction = calls.find(c => c.name === 'prediction').payload
    assert.equal(prediction.source, 'signal_change')
    assert.equal(results[0].timeframes, rawTimeframes)
    assert.deepEqual(prediction.result.timeframes, rawTimeframes)
    assert.equal(prediction.result.timeframes['1m'].indicators.rsi, 34.2)
    assert.deepEqual(prediction.result.timeframes['1m'].scores, { rsi: 50, macd: 40, stochastic: 20, bollinger: 10 })
    assert.equal(prediction.result.timeframes['1m'].indicators.volumeSurge.multiplier, 1.25)
  })

  it('projectTimeframesForWire safely handles null or missing sub-objects', () => {
    assert.deepEqual(projectTimeframesForWire(null), {})
    assert.deepEqual(projectTimeframesForWire(undefined), {})
    assert.deepEqual(projectTimeframesForWire({}), {})
    assert.deepEqual(projectTimeframesForWire({
      '1m': null,
      '3m': undefined,
      '5m': { score: 0, candleCount: 0 },
      '15m': { score: 10, candleCount: 40, indicators: null },
    }), {
      '1m': null,
      '3m': null,
      '5m': { score: 0, candleCount: 0, indicators: { volumeSurge: null, divergence: null, momentum: null } },
      '15m': { score: 10, candleCount: 40, indicators: { volumeSurge: null, divergence: null, momentum: null } },
    })
  })

  it('projects perp on updown:tick and updown:indicators while preserving openedBy on OPEN and CLOSE fills', async t => {
    const { service, calls, cycle } = await cycleHarness(t)

    // First round: OPEN via flush-setup, then CLOSE via composite.
    const openCalls = cycle({ type: 'BUY', score: 30, source: 'flush-setup' }, [100_000])
    const openFill = openCalls.find(c => c.name === 'recordPerpFill').payload
    assert.equal(openFill.action, 'OPEN')
    assert.equal(openFill.openedBy, 'flush-setup')
    const openIndPerp = openCalls.find(c => c.name === 'updown:indicators').payload.perp
    assert.equal(openIndPerp.contracts, 1)
    assert.equal('lots' in openIndPerp, false)
    assert.equal('closedTrades' in openIndPerp, false)

    const closeCalls = cycle({ type: 'SELL', score: -30, source: 'composite' }, [101_000])
    const closeFill = closeCalls.find(c => c.name === 'recordPerpFill').payload
    assert.equal(closeFill.action, 'CLOSE')
    assert.equal(closeFill.openedBy, 'flush-setup')
    const closeIndPerp = closeCalls.find(c => c.name === 'updown:indicators').payload.perp
    assert.equal(closeIndPerp.contracts, 0)
    assert.equal(closeIndPerp.rounds, 1)
    assert.equal('lots' in closeIndPerp, false)
    assert.equal('closedTrades' in closeIndPerp, false)

    // Open a second lot and emit a throttled updown:tick with both open lots and closed trade history present.
    cycle({ type: 'BUY', score: 30, source: 'composite' }, [101_500])
    calls.length = 0
    t.mock.timers.tick(1_500)
    service.handlePriceTick(102_000, Date.now(), 'coinbase')
    const tick = calls.find(c => c.name === 'updown:tick')?.payload
    assert.ok(tick, 'emitted updown:tick')
    assert.equal(tick.perp.contracts, 1)
    assert.equal(tick.perp.rounds, 1)
    assert.equal(tick.perp.markAvailable, true)
    assert.equal('lots' in tick.perp, false)
    assert.equal('closedTrades' in tick.perp, false)
  })

  it('passes a single projected perp snapshot from getStatus() and fills to scorecard.getMetrics()', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: CYCLE_START })
    const metricsArgs = []
    let perpBookRef = null
    let snapshotCalls = 0
    const service = createUpDownService(io, {
      readJSON: () => null,
      writeJSON: () => {},
      DATA_DIR: '/tmp/updown-single-snapshot',
      ...coinbase(),
      createSignalEngine: engineFactory(() => signalResult('BUY')),
      createScorecard: (opts) => {
        perpBookRef = opts.perpBook
        const origSnapshot = perpBookRef.snapshot
        perpBookRef.snapshot = (...args) => {
          snapshotCalls++
          return origSnapshot(...args)
        }
        return scorecardStub({
          getMetrics: (callOpts) => {
            metricsArgs.push(callOpts)
            return { byWindow: {}, perp: callOpts?.perp ?? null }
          },
        })
      },
    })
    t.after(() => service.stop())
    await service.start()

    service.handlePriceTick(100_000, Date.now(), 'coinbase')
    t.mock.timers.tick(5_000)
    assert.equal(metricsArgs.length, 1, 'fill passed perp snapshot to scorecard.getMetrics')
    assert.equal(metricsArgs[0]?.perp?.contracts, 1)
    assert.equal('lots' in metricsArgs[0].perp, false)
    assert.equal('closedTrades' in metricsArgs[0].perp, false)

    snapshotCalls = 0
    metricsArgs.length = 0
    const status = service.getStatus()
    assert.equal(snapshotCalls, 1, 'getStatus() computes perpBook.snapshot() only once')
    assert.equal(metricsArgs.length, 1)
    assert.equal(metricsArgs[0]?.perp, status.perp)
    assert.equal(status.scorecard.perp, status.perp)
    assert.equal('lots' in status.perp, false)
    assert.equal('closedTrades' in status.perp, false)
  })

  it('provides lightweight getSourceInfo() and getHealthStatus() matching getStatus() without calling scorecard.getMetrics()', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: CYCLE_START })
    let metricsCalls = 0
    let activeSource = 'coinbase'
    const service = createUpDownService(io, {
      readJSON: () => ({ priceSource: 'coinbase', signalHistory: [historyRow('BUY', CYCLE_START, 30)] }),
      writeJSON: () => {},
      DATA_DIR: '/tmp/updown-lightweight-getters',
      priceSources: createPriceSources({ candleCache, cryptocomCandles: { getCandles: () => [], isSeeded: () => true, isSubstituteLatest: () => false, getStatus: () => ({ substitutesLastHour: 0 }) } }),
      getPriceSource: () => activeSource,
      createSignalEngine: engineFactory(() => signalResult('HOLD')),
      createScorecard: () => scorecardStub({
        getMetrics: () => {
          metricsCalls++
          return { byWindow: {} }
        },
      }),
    })
    t.after(() => service.stop())

    const assertParity = (label) => {
      const before = metricsCalls
      const sourceInfo = service.getSourceInfo()
      const healthStatus = service.getHealthStatus()
      assert.equal(metricsCalls, before, `${label}: lightweight getters must not read scorecard metrics`)
      const fullStatus = service.getStatus()
      assert.deepEqual(sourceInfo, {
        priceSource: fullStatus.priceSource,
        stateSource: fullStatus.stateSource,
      }, `${label}: getSourceInfo matches getStatus`)
      assert.deepEqual(
        summarizeUpDown(healthStatus),
        summarizeUpDown(fullStatus),
        `${label}: summarizeUpDown(getHealthStatus()) matches summarizeUpDown(getStatus())`,
      )
    }

    assertParity('stopped')

    await service.start()
    service.handlePriceTick(100_000, Date.now(), 'coinbase')
    assertParity('running-fresh')

    t.mock.timers.tick(PRICE_STALE_MS + 1_000)
    assertParity('running-stale')

    service.stop()
    activeSource = 'cryptocom'
    await service.start()
    assertParity('source-mismatch-hold')
  })
})
