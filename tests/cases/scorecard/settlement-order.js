// @ts-check
const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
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
    assert.equal(metrics.overall.streak, -1, 'B’s 5m loss, the newest, ends A’s 5m win')
  })

})
