// @ts-check
const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs/promises')
const os = require('os')
const path = require('path')
const { createScorecard, buildOutcomeRecord } = require('../../../src/updown/scorecard')

const io = { to: () => ({ emit() {} }) }
const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
const missingDir = path.join(os.tmpdir(), 'scorecard-settlement-order-missing-dir')
const settle = () => new Promise(resolve => setImmediate(resolve))

describe('scorecard settlement order and rolling tallies (#2525)', () => {
  it('keeps a contract prediction a skewed knockout tick predates instead of dropping it', async (t) => {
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

    // The exchange clock lags ours: this knockout tick is stamped between the two
    // predictions, so it closes p1's position but predates p2.
    scorecard.observePrice(89, Date.parse(p2.ts) - 1)
    await settle()
    let outcomes = records.filter(r => r.window === 'contract')
    assert.deepEqual(outcomes.map(o => o.predictionId), [p1.id], 'only the prediction the tick postdates settles')

    t.mock.timers.tick(HOUR)
    scorecard.observePrice(106, contract.expiry)
    await settle()
    outcomes = records.filter(r => r.window === 'contract')
    assert.deepEqual(outcomes.map(o => o.predictionId), [p1.id, p2.id], 'p2 is still pending and settles at expiry')
    assert.equal(outcomes[1].exitPrice, 106)
    assert.equal(records.filter(r => r.type === 'expired').length, 0)
    assert.equal(scorecard.getMetrics().contractAware.total, 2)
  })

  it('journals one knockout when a skewed bucket settles across two touching ticks', async (t) => {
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
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'scorecard-settlement-order-'))
    t.after(() => fs.rm(dir, { recursive: true, force: true }))
    const prediction = (id, ts, price) => ({
      type: 'prediction', id, ts: new Date(ts).toISOString(), price,
      compositeScore: 30, compositeDirection: 'up', timeframes: {}, contract: null,
    })
    // A's 1h window never settled before shutdown; B's sample price backfills it.
    const a = prediction('a', now - 3 * HOUR, 100)
    const b = prediction('b', now - 2 * HOUR + 5_000, 105)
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
    const newest = live(b, HOUR, 104)
    assert.equal(metrics.lastPrediction.ts, newest.ts, 'the newest settlement, not the backfill, is last')
    assert.equal(metrics.overall.streak, -4, 'the streak counts B’s four losses, newest first')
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
