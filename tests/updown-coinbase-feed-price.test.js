// @ts-check
const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createFeature } = require('../src/updown/index')

/** The feature wired to a fake btc-feed, with no engine IPC events at all. */
const wire = async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) })
  const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'updown-feed-price-'))
  t.after(() => fs.rmSync(DATA_DIR, { recursive: true, force: true }))
  /** @type {((trade: {price: number, size: number, timestamp: number}) => void) | undefined} */
  let onTrade
  const noop = () => () => {}
  const btcFeed = {
    subscribeIndex: noop, subscribeTrades: noop, getTradeCoverage: () => ({}), getCoinbaseMinute: () => null, getLatest: () => null,
    subscribeCoinbaseTrades: (fn) => { onTrade = fn; return () => {} },
  }
  const candleCache = { processTrade: () => {}, processTick: () => {}, isSeeded: () => true, getCandles: () => [] }
  const feature = createFeature({
    io: { to: () => ({ emit: () => {} }) }, candleCache, DATA_DIR, providers: {},
    readJSON: () => null, writeJSON: () => {}, track: (p) => p, log: () => {}, onIpcEvent: () => {},
  }, new Map([['btc-feed', { service: btcFeed }]]))
  feature.start()
  await new Promise((resolve) => setImmediate(resolve))
  t.after(() => feature.stop())
  return { feature, trade: (price) => onTrade?.({ price, size: 1, timestamp: Date.now() }) }
}

describe('UpDown Coinbase live price from the gateway trade stream', () => {
  it('is fresh from btc-feed trades with no engine IPC events', async (t) => {
    const { feature, trade } = await wire(t)
    assert.equal(feature.health().priceFresh, false)
    trade(100_000)
    assert.equal(feature.health().priceFresh, true)
    assert.equal(feature.health().lastPrice, 100_000)
  })

  it('goes stale when the stream stalls', async (t) => {
    const { feature, trade } = await wire(t)
    trade(100_000)
    t.mock.timers.tick(120_000)
    assert.equal(feature.health().priceFresh, false)
  })
})
