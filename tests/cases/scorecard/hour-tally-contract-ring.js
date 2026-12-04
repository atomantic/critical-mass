// @ts-check
const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs/promises')
const os = require('os')
const path = require('path')
const {
  createScorecard,
  addToHourTally,
  hourTallyAccuracy,
  pendingContractEntry,
} = require('../../../src/updown/scorecard')
const { INDICATORS } = require('../../../src/updown/indicator-config')
const { resolvePerpCorrect } = require('../../../src/updown/scorecard-analytics')
const { tempDir, stopOnExit } = require('./temp-dir')

const HOUR_MS = 3_600_000
const T0 = Date.parse('2026-03-01T00:00:00.000Z')
const io = { to: () => ({ emit() {} }) }
const missingDir = path.join(os.tmpdir(), 'scorecard-hour-tally-missing-dir')

// Indicators disagree so the adaptive weights have real training data.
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

describe('byHour spans days and contract settlements stay out of the window ring (#2496)', () => {
  it('keeps every UTC hour of a 48 h run and re-seeds the same tallies on restart', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: T0 })
    const records = []
    const live = createScorecard({
      io, lastPriceFn: wavyPrice, scorecardDir: missingDir,
      journalWriter: async record => { records.push(record) },
    })
    t.after(() => live.stop())
    await live.start(buySignal)
    // 48 h of samples plus an hour for the last 1h windows to settle.
    await runMinutes(t, 49 * 60 + 1)
    const byHour = live.getMetrics().byHour
    live.stop()

    const outcomes = records.filter(r => r.type === 'outcome')
    assert.deepEqual(Object.keys(byHour).map(Number).sort((a, b) => a - b), Array.from({ length: 24 }, (_, h) => h))
    const tally = {}
    const dayOne = {}
    const dayTwo = {}
    const startOfDayTwo = T0 + 24 * HOUR_MS
    for (const outcome of outcomes) {
      addToHourTally(tally, outcome, resolvePerpCorrect)
      const day = Date.parse(outcome.predictionTs) < startOfDayTwo ? dayOne : dayTwo
      addToHourTally(day, outcome, resolvePerpCorrect)
    }
    assert.deepEqual(byHour, hourTallyAccuracy(tally))
    for (let h = 0; h < 24; h++) {
      assert.ok(dayOne[h].total > 0, `day one has hour ${h}`)
      assert.equal(byHour[h].total, dayOne[h].total + dayTwo[h].total, `hour ${h} includes the previous day`)
    }
    assert.ok(live.getMetrics().totalEvaluated <= 2000, 'the window ring itself stays bounded')

    // Restart from the journals this run wrote, at the moment the run stopped.
    const stoppedAt = Date.now()
    t.mock.timers.reset()
    t.mock.timers.enable({ apis: ['Date'], now: stoppedAt })
    const dir = tempDir(t, 'scorecard-hour-tally-')
    const byDay = new Map()
    for (const record of records) {
      const day = record.ts.slice(0, 10)
      byDay.set(day, [...(byDay.get(day) ?? []), JSON.stringify(record)])
    }
    for (const [day, lines] of byDay) await fs.writeFile(path.join(dir, `${day}.jsonl`), lines.join('\n') + '\n')
    const restarted = createScorecard({ io, lastPriceFn: () => 100, scorecardDir: dir, journalWriter: async () => {} })
    t.after(() => restarted.stop())
    await restarted.start(() => null)
    assert.deepEqual(restarted.getMetrics().byHour, byHour)
  })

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
    assert.deepEqual(after.adaptiveWeights, before.adaptiveWeights)
    assert.deepEqual(after.byHour, before.byHour)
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
