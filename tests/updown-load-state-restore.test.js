// @ts-check
const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const { updownLifecycle } = require('../src/updown/gateway-lifecycle')
const { createUpDownService } = require('../src/updown/updown-service')
const { scorecardDirection } = require('../src/updown/scorecard')
const { createPriceSources } = require('../src/updown/price-source')

const io = { to: () => ({ emit: () => {} }) }

// Real signal engine (stability/flush state) with a fake file store, so loadState is exercised.
const makeService = (files, options = {}) => {
  let priceSource = options.priceSource ?? 'coinbase'
  /** @type {{resets: number, metrics: Record<string, any>}} */
  const scorecardState = { resets: 0, metrics: { byWindow: { '1m': { total: 7 } } } }
  const service = createUpDownService(io, {
  readJSON: (file, fallback) => (file in files ? structuredClone(files[file]) : fallback),
  writeJSON: (file, state) => { files[file] = structuredClone(state) },
  DATA_DIR: '/tmp/updown-load-state-restore',
  priceSources: createPriceSources({ candleCache: { getCandles: () => [], isSeeded: () => true }, cryptocomCandles: { getCandles: () => [], isSeeded: () => true, isSubstituteLatest: () => false, getStatus: () => ({ substitutesLastHour: 0 }) } }),
  getPriceSource: () => priceSource,
  setPriceSource: (next) => { priceSource = next },
  createScorecard: () => ({
    start: () => Promise.resolve(),
    stop: () => {},
    getMetrics: () => scorecardState.metrics,
    resetHistory: () => { scorecardState.resets++; scorecardState.metrics = { byWindow: {} } },
    recordPrediction: () => {},
    recordPerpFill: () => {},
  }),
  })
  return { service, scorecardState, setPriceSource: (next) => { priceSource = next } }
}

const seed = (service) => {
  service.setContract({ expiry: Date.now() + 60_000, target: 120, stop: 90, range: 5, direction: 'up' })
  service.setPosition({ entryPrice: 100, contracts: 2, direction: 'up' })
}

describe('UpDown loadState replaces in-memory state (restore reload)', () => {
  it('loads the restored position without starting a stopped service', async (t) => {
    const files = {}
    const { service } = makeService(files)
    t.after(() => service.stop())
    seed(service)
    const [writer] = updownLifecycle(service, { isMaintenanceActive: () => false, log: () => {}, track: task => task }).writers()

    await writer.pause()
    files['/tmp/updown-load-state-restore/updown-state.json'] = {
      position: { entryPrice: 200, contracts: 3, direction: 'down' },
    }
    await writer.resume({ reload: true })

    assert.equal(service.getStatus().running, false)
    assert.equal(service.getStatus().position.entryPrice, 200)
  })

  it('restores and clears the flush override, and the scorecard journals the live result', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.UTC(2026, 0, 1) })
    /** @type {{flushSetup?: {armed: boolean}}} */
    let state = { flushSetup: { armed: true } }
    const flushStates = []
    let sample
    const service = createUpDownService(io, {
      readJSON: () => state,
      writeJSON: () => {},
      DATA_DIR: '/tmp/updown-load-state-restore',
      priceSources: createPriceSources({ candleCache: { getCandles: () => [], isSeeded: () => true }, cryptocomCandles: null }),
      getPriceSource: () => 'coinbase',
      createSignalEngine: () => {
        const i = flushStates.push({}) - 1
        return {
          setStabilityState() {},
          getStabilityState: () => ({}),
          setFlushSetupState: (next) => { flushStates[i] = next },
          computeSignals: () => ({ type: 'BUY', source: flushStates[i].armed ? 'flush-setup' : 'composite',
            score: 30, confidence: 0.5, timeframes: {}, trendGate: { open: false }, timestamp: Date.now() }),
        }
      },
      createScorecard: () => ({
        start: (next) => { sample = next },
        stop() {},
        getMetrics: () => ({}),
        recordPrediction() {},
        recordPerpFill() {},
      }),
    })
    const cycle = () => {
      service.handlePriceTick(100, Date.now(), 'coinbase')
      t.mock.timers.tick(5_000)
    }
    try {
      await service.start()
      assert.deepEqual(flushStates, [state.flushSetup], 'one engine serves the live cycle and the scorecard')
      assert.equal(sample(), null, 'nothing to journal before the first live cycle')
      cycle()
      assert.equal(scorecardDirection(sample()), 'up')
      service.stop()
      state = {}
      await service.start()
      assert.deepEqual(flushStates, [{}])
      cycle()
      assert.equal(scorecardDirection(sample()), 'neutral')
    } finally {
      service.stop()
    }
  })

  for (const [name, restore] of /** @type {const} */ ([
    ['restored archive has no state file', (files, key) => { delete files[key] }],
    ['restored file lacks position, book and contract', (files, key) => { files[key] = { signalHistory: [] } }],
  ])) {
    it(`clears pre-restore state when the ${name}`, async () => {
      const files = {}
      const { service } = makeService(files)
      seed(service)
      assert.ok(service.getStatus().position)

      service.stop() // quiesce persists the live (pre-restore) state
      const [key] = Object.keys(files)
      assert.ok(files[key].position)
      restore(files, key)

      await service.start()
      const status = service.getStatus()
      assert.equal(status.position, null)
      assert.equal(status.contract.target, null)
      assert.equal(status.perp.contracts, 0)

      service.stop() // next persist must not resurrect pre-restore values
      const persisted = files[Object.keys(files)[0]]
      assert.equal(persisted.position, null)
      assert.equal(persisted.contract.target, null)
      assert.equal(persisted.perpBook.lots.length, 0)
      assert.equal(persisted.perpBook.open, false)
    })
  }

  it('applies a restored position over a different in-memory one', async () => {
    const files = {}
    const { service } = makeService(files)
    seed(service)
    service.stop()
    const [key] = Object.keys(files)
    files[key] = { ...files[key], position: { entryPrice: 50, contracts: 1, direction: 'up', entryTime: 1 } }

    await service.start()
    assert.equal(service.getStatus().position.entryPrice, 50)
    service.stop()
  })

  it('reloads a restored source, clears source ticks and scorecard history while stopped', async (t) => {
    const files = {}
    const { service, scorecardState, setPriceSource } = makeService(files)
    t.after(() => service.stop())
    seed(service)
    service.stop()
    files['/tmp/updown-load-state-restore/updown-state.json'] = {
      priceSource: 'cryptocom',
      position: { entryPrice: 200, contracts: 1, direction: 'down' },
    }
    // Simulate a config.json restored alongside the state file.
    setPriceSource('cryptocom')
    service.reloadState()

    assert.equal(service.getStatus().running, false)
    assert.equal(service.getStatus().priceSource, 'cryptocom')
    assert.equal(service.getSourceInfo().stateSource, 'cryptocom')
    assert.equal(service.getStatus().position.entryPrice, 200)
    assert.equal(scorecardState.resets, 1)
    assert.deepEqual(scorecardState.metrics, { byWindow: {} })
  })

  it('re-reads the configured source when the restored backup has no UpDown state file', async (t) => {
    const files = {}
    const { service, setPriceSource } = makeService(files)
    t.after(() => service.stop())
    seed(service)
    service.stop()
    delete files['/tmp/updown-load-state-restore/updown-state.json']

    setPriceSource('cryptocom')
    service.reloadState()
    service.setPosition({ entryPrice: 80, contracts: 1, direction: 'up' })

    assert.equal(service.getStatus().priceSource, 'cryptocom')
    assert.equal(service.getSourceInfo().stateSource, 'cryptocom')
    assert.equal(files['/tmp/updown-load-state-restore/updown-state.json'].priceSource, 'cryptocom')
  })
})

describe('UpDown state format version (#1397)', () => {
  it('stamps the persisted state and reloads it', () => {
    const files = {}
    const { service } = makeService(files)
    seed(service)
    service.stop()
    const [key] = Object.keys(files)
    assert.equal(files[key].formatVersion, 2)
    assert.equal(files[key].priceSource, 'coinbase')
    assert.doesNotThrow(() => makeService(files))
  })

  it('loads a pre-versioning state file', () => {
    assert.doesNotThrow(() => makeService({ '/tmp/updown-load-state-restore/updown-state.json': { signalHistory: [] } }))
  })

  it('refuses a state file written by a newer build', () => {
    const files = { '/tmp/updown-load-state-restore/updown-state.json': { formatVersion: 99, signalHistory: [] } }
    assert.throws(() => makeService(files), /written by a newer build \(format v99/)
  })
})
