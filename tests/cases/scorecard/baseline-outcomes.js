// @ts-check
const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { createScorecard } = require('../../../src/updown/scorecard')
const { buildScorecardAnalysis } = require('../../../src/updown/scorecard-analytics')
const { tempDir, stopOnExit } = require('./temp-dir')

const io = { to: () => ({ emit: () => {} }) }
const HOUR = 3_600_000
const missingDir = path.join(os.tmpdir(), 'scorecard-baseline-outcomes-missing-dir')
const frame = (score) => ({ score, scores: { rsi: score, macd: score } })

describe('samples that are not UP calls journal only their price move (#3069)', () => {
  it('writes a prediction without scores and four price-only baseline outcomes', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.parse('2026-08-30T10:00:00.000Z') })
    const records = []
    let price = 100
    const scorecard = createScorecard({
      io, lastPriceFn: () => price, scorecardDir: missingDir,
      journalWriter: async (record) => { records.push(record) },
    })
    stopOnExit(t, scorecard)
    await scorecard.start(() => null)

    scorecard.recordPrediction({ type: 'NEUTRAL', score: 5, timeframes: { '1m': frame(5), '5m': frame(5) } }, 'signal_change')
    scorecard.recordPrediction({ type: 'BUY', score: 30, timeframes: { '1m': frame(30), '5m': frame(30) } }, 'signal_change')
    price = 102
    t.mock.timers.tick(HOUR)
    await new Promise(resolve => setImmediate(resolve))

    const [neutral, up] = records.filter(r => r.type === 'prediction')
    assert.equal(neutral.compositeDirection, 'neutral')
    assert.equal(neutral.baselineWindows, true)
    assert.equal('timeframes' in neutral, false)
    assert.equal(up.compositeDirection, 'up')
    assert.equal('baselineWindows' in up, false)
    assert.deepEqual(Object.keys(up.timeframes), ['1m', '5m'])

    const baseline = records.filter(r => r.type === 'outcome' && r.predictionId === neutral.id)
    assert.deepEqual(baseline.map(r => r.window).sort(), ['15m', '1h', '1m', '5m'])
    for (const outcome of baseline) {
      assert.deepEqual(Object.keys(outcome).sort(), [
        'baselineOnly', 'compositeDirection', 'exitPrice', 'predictionId', 'priceChangeBps', 'priceSource', 'ts', 'type', 'window',
      ])
    }
    assert.equal(records.some(r => r.type === 'weights'), false, 'no adaptive weights are journaled')

    const metrics = scorecard.getMetrics()
    assert.equal(metrics.totalPredictions, 1)
    assert.equal(metrics.totalEvaluated, 4, 'only the UP call is scored')
    assert.equal(metrics.byIndicator.rsi.predictions, 2, 'the UP call’s 1m and 5m timeframes')
    assert.equal(metrics.byWindow['1m'].baseline, 100, 'both samples feed the base rate')
    for (const removed of ['adaptiveWeights', 'trainingByIndicator', 'byHour']) {
      assert.equal(removed in metrics, false, `${removed} is gone`)
    }
  })

  it('still loads older journals that hold weights rows and trainingOnly outcomes', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-08-30T12:00:00.000Z') })
    const dir = tempDir(t, 'scorecard-legacy-training-')
    /** @type {object[]} */
    const legacy = [
      { type: 'prediction', id: 'up', ts: '2026-08-30T10:00:00.000Z', price: 100, compositeScore: 30, compositeDirection: 'up', trainIndicators: true, timeframes: { '1m': frame(30) }, contract: null },
      { type: 'prediction', id: 'flat', ts: '2026-08-30T10:01:00.000Z', price: 100, compositeScore: 5, compositeDirection: 'neutral', trainIndicators: true, timeframes: { '1m': frame(30) }, contract: null },
      {
        type: 'outcome', predictionId: 'up', ts: '2026-08-30T10:01:00.000Z', predictionTs: '2026-08-30T10:00:00.000Z', window: '1m',
        alignedIndicators: true, entryPrice: 100, exitPrice: 101, priceChangeBps: 100, compositeScore: 30, compositeDirection: 'up',
        compositeCorrect: true, perpCorrect: true, tfResults: { '1m': { direction: 'up', correct: true } },
        indicatorResults: { rsi: { predictions: 1, correct: 1, accuracy: 1 } },
        indicatorTfResults: { rsi: { '1m': { direction: 'up', correct: true } } }, contractOutcome: null,
      },
      {
        type: 'outcome', predictionId: 'flat', ts: '2026-08-30T10:02:00.000Z', predictionTs: '2026-08-30T10:01:00.000Z', window: '1m',
        alignedIndicators: true, trainingOnly: true, entryPrice: 100, exitPrice: 99, priceChangeBps: -100, compositeScore: 5,
        compositeDirection: 'neutral', compositeCorrect: null, perpCorrect: null, tfResults: {},
        indicatorResults: { rsi: { predictions: 1, correct: 0, accuracy: 0 } },
        indicatorTfResults: { rsi: { '1m': { direction: 'up', correct: false } } }, contractOutcome: null,
      },
      { type: 'weights', ts: '2026-08-30T10:30:00.000Z', weights: { rsi: 0.2, macd: 0.8 }, byIndicator: {} },
    ]
    // Settle every other window so the restart has nothing to recover.
    for (const id of ['up', 'flat']) {
      for (const window of ['5m', '15m', '1h']) legacy.push({ type: 'expired', ts: '2026-08-30T11:30:00.000Z', predictionId: id, window })
    }
    await fs.writeFile(path.join(dir, '2026-08-30.jsonl'), legacy.map(r => JSON.stringify(r)).join('\n') + '\n')

    const writes = []
    const scorecard = createScorecard({
      io, lastPriceFn: () => 100, scorecardDir: dir, journalWriter: async (record) => { writes.push(record) },
    })
    stopOnExit(t, scorecard)
    await scorecard.start(() => null)

    const metrics = scorecard.getMetrics()
    assert.equal(metrics.totalPredictions, 1)
    assert.equal(metrics.totalSkipped, 1)
    assert.equal(metrics.totalEvaluated, 1, 'the trainingOnly row is not a scored call')
    assert.equal(metrics.overall.accuracy, 100)
    assert.equal(metrics.byIndicator.rsi.predictions, 1)
    assert.equal(metrics.byWindow['1m'].baseline, 50, 'the trainingOnly row still counts toward the base rate')
    assert.equal(writes.length, 0, 'nothing to recover or rewrite')

    const analysis = buildScorecardAnalysis(legacy)
    assert.equal(analysis.summary.outcomes, 1)
    assert.equal('weightEvolution' in analysis, false)
  })
})
