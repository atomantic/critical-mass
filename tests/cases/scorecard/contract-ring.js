// @ts-check
const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const os = require('node:os')
const path = require('node:path')
const { createScorecard, pendingContractEntry } = require('../../../src/updown/scorecard')
const { INDICATORS } = require('../../../shared/indicator-config.mjs')

const HOUR_MS = 3_600_000
const T0 = Date.parse('2026-03-01T00:00:00.000Z')
const io = { to: () => ({ emit() {} }) }
const missingDir = path.join(os.tmpdir(), 'scorecard-contract-ring-missing-dir')

const buySignal = () => {
  const scores = Object.fromEntries(INDICATORS.map((ind, i) => [ind, i % 2 ? 30 : -30]))
  return { type: 'BUY', score: 30, timeframes: { '1m': { score: 30, scores }, '5m': { score: 30, scores }, '15m': { score: -30, scores }, '1h': { score: 30, scores } } }
}
// 97..103: every window moves past its noise floor, and never touches a 90/110 contract.
const wavyPrice = () => 100 + (Math.floor(Date.now() / 60_000) % 7) - 3

// Journal writes settle on microtasks, which a synchronous tick loop never yields to.
const runMinutes = async (t, minutes) => {
  for (let i = 0; i < minutes; i++) {
    t.mock.timers.tick(60_000)
    if (i % 60 === 0) await new Promise(resolve => setImmediate(resolve))
  }
  await new Promise(resolve => setImmediate(resolve))
}

describe('contract settlements stay out of the window ring (#2496)', () => {
  it('settles 1,500 contract predictions without evicting window outcomes', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: T0 })
    const samples = 1500
    const expiry = T0 + samples * 60_000 + 2 * HOUR_MS
    const contract = { target: 110, stop: 90, range: 20, direction: 'up', expiry }
    let calls = 0
    const scorecard = createScorecard({
      io, lastPriceFn: wavyPrice, contractFn: () => contract, scorecardDir: missingDir,
      journalWriter: async () => {},
    })
    t.after(() => scorecard.stop())
    await scorecard.start(() => (++calls <= samples ? buySignal() : null))
    await runMinutes(t, samples + 2 * 60 - 1)

    const before = scorecard.getMetrics()
    assert.equal(before.totalEvaluated, 2000, 'the window ring is full before settlement')
    assert.equal(before.contractAware, null)
    scorecard.observePrice(105, expiry)
    const after = scorecard.getMetrics()

    assert.equal(after.contractAware?.total, samples)
    assert.equal(after.contractAware?.wins, samples)
    assert.equal(after.totalEvaluated, before.totalEvaluated)
    assert.deepEqual(
      Object.fromEntries(Object.entries(after.byWindow).map(([w, m]) => [w, m.total])),
      Object.fromEntries(Object.entries(before.byWindow).map(([w, m]) => [w, m.total])),
    )
  })

  it('keeps no timeframes in a pending contract entry', () => {
    const prediction = {
      type: 'prediction', id: 'p1', ts: '2026-03-01T00:00:00.000Z', price: 100,
      compositeScore: 30, compositeDirection: 'up', signalType: 'BUY', timeframes: buySignal().timeframes,
      regime: { trendBias: 1 }, contract: { target: 110, stop: 90, range: 20, direction: 'up', expiry: T0 + HOUR_MS },
    }
    const entry = pendingContractEntry(prediction)
    assert.equal('timeframes' in entry, false)
    assert.deepEqual(entry, {
      id: 'p1', ts: prediction.ts, price: 100, compositeScore: 30, compositeDirection: 'up', contract: prediction.contract,
    })
  })
})
