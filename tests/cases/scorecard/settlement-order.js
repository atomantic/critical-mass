// @ts-check
const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs/promises')
const os = require('os')
const path = require('path')
const { createScorecard, buildOutcomeRecord } = require('../../../src/updown/scorecard')
const { tempDir, stopOnExit } = require('./temp-dir')

const io = { to: () => ({ emit() {} }) }
const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
const missingDir = path.join(os.tmpdir(), 'scorecard-settlement-order-missing-dir')
const settle = () => new Promise(resolve => setImmediate(resolve))

describe('scorecard settlement order and rolling tallies (#2525)', () => {
  it('settles the whole pending bucket at the first knockout despite slight timestamp skew', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-05-01T12:00:00.000Z') })
    const records = []
    const contract = { target: 110, stop: 90, range: 20, direction: 'up', expiry: Date.now() + HOUR }
    const scorecard = createScorecard({
      io, scorecardDir: missingDir, lastPriceFn: () => 100, contractFn: () => contract,
      journalWriter: async record => { records.push(record) },
    })
    t.after(() => scorecard.stop())
    await scorecard.start(() => null)

    scorecard.recordPrediction({ type: 'BUY', score: 30 }, 'interval')
    t.mock.timers.tick(10_000)
    scorecard.recordPrediction({ type: 'BUY', score: 30 }, 'interval')
    await settle()
    const [p1, p2] = records.filter(r => r.type === 'prediction')

    // The exchange clock stamps the first touch just before the second prediction.
    const touchTs = Date.parse(p2.ts) - 1
    scorecard.observePrice(89, touchTs)
    scorecard.observePrice(105, touchTs + 2)
    t.mock.timers.tick(HOUR)
    scorecard.observePrice(106, contract.expiry)
    await settle()
    const outcomes = records.filter(r => r.window === 'contract')
    assert.deepEqual(outcomes.map(o => o.predictionId), [p1.id, p2.id])
    assert.deepEqual(outcomes.map(o => [o.contractExitReason, o.exitPrice]), [['stop', 89], ['stop', 89]])
    assert.equal(records.filter(r => r.type === 'expired').length, 0)
    assert.equal(scorecard.getMetrics().contractAware.total, 2)
  })

  it('ignores later bound touches after closing the listing', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-05-01T12:00:00.000Z') })
    const records = []
    const contract = { target: 110, stop: 90, range: 20, direction: 'up', expiry: Date.now() + HOUR }
    const scorecard = createScorecard({
      io, scorecardDir: missingDir, lastPriceFn: () => 100, contractFn: () => contract,
      journalWriter: async record => { records.push(record) },
    })
    t.after(() => scorecard.stop())
    await scorecard.start(() => null)

    scorecard.recordPrediction({ type: 'BUY', score: 30 }, 'interval')
    t.mock.timers.tick(10_000)
    scorecard.recordPrediction({ type: 'BUY', score: 30 }, 'interval')
    await settle()
    const p2Ts = Date.parse(records.filter(r => r.type === 'prediction')[1].ts)
    scorecard.observePrice(89, p2Ts - 1)
    scorecard.observePrice(88, p2Ts + 1)
    await settle()

    assert.equal(records.filter(r => r.window === 'contract').length, 2)
    assert.equal(records.filter(r => r.type === 'contract_knockout').length, 1)
  })

  it('orders restart-backfilled outcomes by settlement time before trimming the ring', async (t) => {
    const now = Date.parse('2026-05-01T12:00:00.000Z')
    t.mock.timers.enable({ apis: ['Date'], now })
    const dir = tempDir(t, 'scorecard-settlement-order-')
    const prediction = (id, ts, price) => ({
      type: 'prediction', id, ts: new Date(ts).toISOString(), price,
      compositeScore: 30, compositeDirection: 'up', timeframes: {}, contract: null,
    })
    // A's 1h window never settled before shutdown; B's sample price backfills it.
    const a = prediction('a', now - 3 * HOUR, 100)
    const b = { ...prediction('b', now - 2 * HOUR + 5_000, 105), signalType: 'STRONG_BUY' }
    const windows = [MIN, 5 * MIN, 15 * MIN, HOUR]
    const live = (p, windowMs, exitPrice) =>
      buildOutcomeRecord(p, windowMs, exitPrice, { ts: new Date(Date.parse(p.ts) + windowMs).toISOString() })
    const rows = [
      a, ...windows.slice(0, 3).map(w => live(a, w, 101)),
      b, ...windows.map(w => live(b, w, 104)),
    ]
    await fs.writeFile(path.join(dir, '2026-05-01.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n')

    const scorecard = createScorecard({ io, lastPriceFn: () => 104, scorecardDir: dir, journalWriter: async () => {} })
    t.after(() => scorecard.stop())
    await scorecard.start(() => null)

    const metrics = scorecard.getMetrics()
    assert.equal(metrics.totalEvaluated, 8, 'A’s 1h window was backfilled')
    assert.deepEqual(metrics.lastPrediction, { ts: b.ts, price: b.price, direction: 'up', signalType: 'STRONG_BUY' })
    assert.equal(metrics.byTimeframe['3m'], undefined)
    assert.equal(metrics.overall.streak, -4, 'the streak counts B’s four losses, newest first')
  })

  it('keeps adaptive weights fixed between half-hour updates and resumes the recorded blend', async (t) => {
    const now = Date.parse('2026-05-01T12:00:00.000Z')
    t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now })
    const dir = tempDir(t, 'scorecard-stable-weights-')
    const records = []
    let price = 100
    const scorecard = createScorecard({
      io, lastPriceFn: () => price, scorecardDir: dir, journalWriter: record => { records.push(record) },
    })
    t.after(() => scorecard.stop())
    await scorecard.start(() => null)
    const prediction = {
      type: 'BUY', score: 30,
      timeframes: { '1m': { score: 30, scores: { rsi: 30, macd: -30 } } },
    }
    scorecard.recordPrediction(prediction, 'signal_change')
    price += 1
    t.mock.timers.tick(MIN)
    const first = scorecard.getMetrics().adaptiveWeights
    for (let i = 0; i < 29; i++) {
      scorecard.recordPrediction(prediction, 'signal_change')
      price += 1
      t.mock.timers.tick(MIN)
    }
    await settle()
    assert.deepEqual(scorecard.getMetrics().adaptiveWeights, first)
    assert.equal(records.filter(r => r.type === 'weights').length, 1)

    scorecard.recordPrediction(prediction, 'signal_change')
    price += 1
    t.mock.timers.tick(MIN)
    await settle()
    const updated = scorecard.getMetrics().adaptiveWeights
    assert.notDeepEqual(updated, first)
    assert.equal(records.filter(r => r.type === 'weights').length, 2)
    scorecard.stop()

    await fs.writeFile(path.join(dir, '2026-05-01.jsonl'), records.map(r => JSON.stringify(r)).join('\n') + '\n')
    await scorecard.start(() => null)
    assert.deepEqual(scorecard.getMetrics().adaptiveWeights, updated)
  })

  it('ages per-hour tallies out of the rolling window without a restart', async (t) => {
    const T0 = Date.parse('2026-05-01T10:00:00.000Z')
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: T0 })
    let price = 100
    const scorecard = createScorecard({
      io, scorecardDir: missingDir, lastPriceFn: () => price, journalWriter: async () => {},
    })
    t.after(() => scorecard.stop())
    await scorecard.start(() => null)
    scorecard.recordPrediction({ type: 'BUY', score: 30, timeframes: {} }, 'signal_change')
    price = 102
    t.mock.timers.tick(HOUR + MIN)
    await settle()
    assert.equal(scorecard.getMetrics().byHour[10]?.total, 4, 'every window of the 10:00 prediction is tallied')

    // Six UTC days on, the 10:00 settlements are still inside the seven-day window.
    t.mock.timers.setTime(Date.parse('2026-05-07T23:59:00.000Z'))
    assert.equal(scorecard.getMetrics().byHour[10]?.total, 4)
    t.mock.timers.setTime(Date.parse('2026-05-08T00:00:00.000Z'))
    assert.deepEqual(scorecard.getMetrics().byHour, {}, 'the day the restart would no longer hydrate is evicted live too')
  })
})
