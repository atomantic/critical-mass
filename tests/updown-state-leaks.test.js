// @ts-check
/** Operator reset and backup restore must not leave UpDown signal state behind (#2998). */
const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { createUpDownService } = require('../src/updown/updown-service')
const { createPriceSources } = require('../src/updown/price-source')
const { writeJSON, readJSON } = require('../src/shared-utils')

const T0 = Date.UTC(2026, 0, 1)
const io = { to: () => ({ emit: () => {} }) }

// Real signal engine with empty candles: only held state can publish BUY.
const start = async (t, extra) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: T0 })
  const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'updown-leaks-'))
  const statePath = path.join(DATA_DIR, 'updown-state.json')
  writeJSON(statePath, { priceSource: 'coinbase', ...extra })
  const service = createUpDownService(io, {
    readJSON, writeJSON, DATA_DIR,
    priceSources: createPriceSources({ candleCache: { getCandles: () => [], isSeeded: () => true }, cryptocomCandles: /** @type {any} */ (null) }),
    getPriceSource: () => 'coinbase',
    createScorecard: () => /** @type {any} */ ({
      start: () => Promise.resolve(), stop() {}, getMetrics: () => ({ adaptiveWeights: null, byWindow: {} }),
      recordPrediction() {}, recordPerpFill() {},
    }),
  })
  t.after(() => { service.stop(); fs.rmSync(DATA_DIR, { recursive: true, force: true }) })
  await service.start()
  const cycle = () => {
    service.handlePriceTick(100, Date.now(), 'coinbase')
    t.mock.timers.tick(5_000)
  }
  return { service, statePath, cycle }
}

const openBook = { lots: [{ entryPrice: 100, ts: T0 - 60_000, contracts: 1 }], realizedPnl: 0, closedTrades: [], contractSizeBtc: 0.01 }
const flushActive = {
  phase: 'active', lastBarTs: T0 - 60_000, flushLow: 99, armedAt: T0 - 120_000, entryPrice: 100,
  enteredAt: T0 - 60_000, targetPrice: 101, stopPrice: 99, lastEntryAt: T0 - 60_000,
}
const hold = { entryPrice: 100, targetPrice: 100.5, since: T0 - 60_000, lastBarTs: T0 - 60_000 }

describe('resetPaperBook perp', () => {
  for (const [name, state] of /** @type {const} */ ([
    ['flush setup', { flushSetup: flushActive, stability: { publishedType: 'BUY' } }],
    ['composite hold', { stability: { publishedType: 'BUY', hold } }],
  ])) {
    it(`does not reopen the lot from an active ${name}`, async (t) => {
      const h = await start(t, { ...state, perpBook: openBook })
      h.cycle()
      assert.equal(h.service.getStatus().perp.contracts, 1)
      assert.equal(h.service.getTradeContext().latestSignal?.type, 'BUY')

      h.service.resetPaperBook('perp')
      assert.equal(h.service.getTradeContext().latestSignal, null)
      h.cycle()

      assert.equal(h.service.getStatus().perp.contracts, 0)
      const saved = readJSON(h.statePath, {})
      assert.equal(saved.stability.hold, null)
      assert.notEqual(saved.flushSetup.phase, 'active')
      if ('flushSetup' in state) assert.equal(saved.flushSetup.lastEntryAt, flushActive.lastEntryAt, 'cooldown kept')
    })
  }
})

describe('reloadState', () => {
  it('forgets the signal computed before the restore', async (t) => {
    const h = await start(t, { stability: { publishedType: 'BUY', hold } })
    h.cycle()
    h.service.stop()
    fs.rmSync(h.statePath)

    h.service.reloadState()

    assert.equal(h.service.getTradeContext().latestSignal, null)
    assert.equal(h.service.getStatus().latestSignal, null)
    assert.equal(h.service.getStatus().action, 'HOLD')
  })
})
