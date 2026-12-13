// @ts-check
const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const { runSwing, select, summarizePeriods, verdictFor, positionPicker } = require('../scripts/backtest-swing-dip')
const { SWING_DIP_PARAMS } = require('../src/updown/swing-dip-setup')

const MIN = 60_000
const DAY = 86_400_000

const setting = (/** @type {number} */ floorOffset, /** @type {number} */ trainPnl, cycles = 25, testPnl = 10) => ({
  floorOffset, maxHoldMin: 4320, train: { pnl: trainPnl, cycles }, test: { pnl: testPnl },
})

describe('swing backtest selection', () => {
  it('picks the best train P&L among settings with at least 20 train trades', () => {
    const chosen = select([setting(500, 900), setting(700, 400), setting(500, 5000, 19)])
    assert.equal(chosen?.train.pnl, 900)
  })

  it('prefers the larger floor offset within $100', () => {
    assert.equal(select([setting(500, 1000), setting(700, 920)])?.floorOffset, 700)
    assert.equal(select([setting(500, 1000), setting(700, 890)])?.floorOffset, 500)
  })

  it('returns null when no setting has enough train trades', () => {
    assert.equal(select([setting(500, 900, 5)]), null)
  })

  it('says no-go when every setting lost on train or the chosen one lost on test', () => {
    assert.equal(verdictFor([setting(500, -1), setting(700, 0)], null).verdict, 'no-go')
    const loser = setting(700, 500, 25, -3)
    assert.equal(verdictFor([loser], loser).verdict, 'no-go')
    const nearlyBest = [setting(500, 10), setting(700, -5)]
    assert.equal(select(nearlyBest)?.floorOffset, 700)
    assert.equal(verdictFor(nearlyBest, select(nearlyBest)).verdict, 'no-go')
    const winner = setting(700, 500, 25, 3)
    assert.equal(verdictFor([winner], winner).verdict, 'go')
  })
})

describe('swing backtest split', () => {
  it('keeps settlement prices from the test period out of train selection', () => {
    const cycle = (/** @type {number} */ openedAt, /** @type {number} */ closedAt, /** @type {number} */ pnl) =>
      ({ openedAt, closedAt, pnl, reason: 'exit' })
    const { train, test } = summarizePeriods([
      cycle(1, 2, 10),
      cycle(3, 5, 100),
      cycle(4, 6, 200),
      cycle(5, 7, 20),
    ], 5)

    assert.equal(train.cycles, 1)
    assert.equal(train.pnl, 10)
    assert.equal(test.cycles, 1)
    assert.equal(test.pnl, 20)
  })
})

describe('swing backtest listing', () => {
  it('uses floors on the given grid position in weeks without an order', () => {
    const now = Date.parse('2026-03-03T01:00:00Z')
    for (const position of [0, 100, 200, 300]) {
      const c = positionPicker([], position)(98_650, now, SWING_DIP_PARAMS)
      assert.equal(((c.floor % 400) + 400) % 400, position)
      assert.ok(c.floor <= 98_650 - 300)
    }
  })
})

describe('swing backtest replay', () => {
  it('books a ceiling knock-out after a flush on the live book code', () => {
    // 57 flat days at 100k (warms the 50-day filter), then a Tuesday flush to
    // 98.5k, a bounce, and a run up through the contract ceiling.
    const D0 = Date.UTC(2026, 0, 5)
    const flushAt = 57 * 1440 + 60
    const candles = []
    let prev = 100_000
    for (let m = 0; m < flushAt + 600; m++) {
      let close
      if (m < flushAt) close = 100_000 + (m % 2 ? 5 : -5)
      else if (m < flushAt + 20) close = 100_000 - (1500 * (m - flushAt + 1)) / 20
      else close = Math.min(100_500, 98_500 + (m - flushAt - 19) * 20)
      candles.push({ timestamp: D0 + m * MIN, open: prev, high: Math.max(prev, close) + 2, low: Math.min(prev, close) - 2, close, volume: 1 })
      prev = close
    }
    const { cycles } = runSwing(candles, { params: SWING_DIP_PARAMS, pick: positionPicker([], 0), halfSpread: 35 })
    assert.equal(cycles.length, 1)
    assert.equal(cycles[0].reason, 'knock_out_ceiling')
    assert.ok(cycles[0].openedAt > D0 + 57 * DAY)
  })

  it('keeps a day whose last minute is missing (#2999)', () => {
    // The same flush with every 23:59 UTC minute missing: the daily bars must still
    // roll over, or the flush has no prior close and no 50-day average.
    const D0 = Date.UTC(2026, 0, 5)
    const flushAt = 57 * 1440 + 60
    const candles = []
    let prev = 100_000
    for (let m = 0; m < flushAt + 600; m++) {
      let close
      if (m < flushAt) close = 100_000 + (m % 2 ? 5 : -5)
      else if (m < flushAt + 20) close = 100_000 - (1500 * (m - flushAt + 1)) / 20
      else close = Math.min(100_500, 98_500 + (m - flushAt - 19) * 20)
      if (m % 1440 !== 1439) candles.push({ timestamp: D0 + m * MIN, open: prev, high: Math.max(prev, close) + 2, low: Math.min(prev, close) - 2, close, volume: 1 })
      prev = close
    }
    const { cycles } = runSwing(candles, { params: SWING_DIP_PARAMS, pick: positionPicker([], 0), halfSpread: 35 })
    assert.equal(cycles.length, 1)
  })
})
