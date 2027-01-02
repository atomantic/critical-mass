// @ts-check
const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const { createScorecard, buildOutcomeRecord } = require('../../../src/updown/scorecard')
const { tempDir, stopOnExit } = require('./temp-dir')

const io = { to: () => ({ emit() {} }) }
const enteredAt = Date.parse('2026-08-30T09:59:00.000Z')
const flushBuy = { type: 'BUY', source: 'flush-setup', score: -30, timeframes: {}, flushSetup: { enteredAt } }

describe('scorecard counts a flush trade once', () => {
  it('journals one UP call for 60 interval samples of one active flush, and another for the next flush', (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: enteredAt })
    const scorecard = createScorecard({ io, lastPriceFn: () => 100, journalWriter: async () => {} })
    for (let i = 0; i < 60; i++) scorecard.recordPrediction(flushBuy, 'interval')
    assert.equal(scorecard.getMetrics().totalPredictions, 1)
    assert.equal(scorecard.getMetrics().totalSkipped, 59)

    scorecard.recordPrediction({ ...flushBuy, flushSetup: { enteredAt: enteredAt + 6 * 3_600_000 } }, 'signal_change')
    assert.equal(scorecard.getMetrics().totalPredictions, 2)
  })

  it('does not count a journaled flush trade again after a restart', async (t) => {
    const dir = tempDir(t, 'scorecard-flush-')
    const prediction = {
      type: 'prediction', id: 'entry', ts: '2026-08-30T10:00:00.000Z', price: 100,
      compositeDirection: 'up', timeframes: {}, contract: null, flushEnteredAt: enteredAt,
    }
    await fs.writeFile(path.join(dir, '2026-08-30.jsonl'), `${JSON.stringify(prediction)}\n`)
    const scorecard = createScorecard({ io, lastPriceFn: () => 100, journalWriter: async () => {}, scorecardDir: dir })
    stopOnExit(t, scorecard)
    await scorecard.start(() => null)

    scorecard.recordPrediction(flushBuy, 'signal_change')
    assert.equal(scorecard.getMetrics().totalPredictions, 1)
  })

  it('reports the all-sample rise rate as each window baseline', async (t) => {
    const dir = tempDir(t, 'scorecard-baseline-')
    // One UP call and three skipped samples; one of the three also rose.
    const rows = [['up', 101], ['neutral', 101], ['neutral', 100], ['down', 99]].flatMap(([compositeDirection, exit], i) => {
      const prediction = {
        type: 'prediction', id: `p${i}`, ts: `2026-08-30T10:0${i}:00.000Z`, price: 100,
        compositeDirection, trainIndicators: true, timeframes: {}, contract: null,
      }
      return [prediction, buildOutcomeRecord(prediction, 60_000, Number(exit), { ts: `2026-08-30T10:1${i}:00.000Z` })]
    })
    await fs.writeFile(path.join(dir, '2026-08-30.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + '\n')
    const scorecard = createScorecard({ io, lastPriceFn: () => 100, journalWriter: async () => {}, scorecardDir: dir })
    stopOnExit(t, scorecard)
    await scorecard.start(() => null)

    const { byWindow } = scorecard.getMetrics()
    assert.equal(byWindow['1m'].total, 1)
    assert.equal(byWindow['1m'].accuracy, 100)
    assert.equal(byWindow['1m'].baseline, 50)
  })
})
