// @ts-check
const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs/promises')
const path = require('path')
const {
  createScorecard, buildOutcomeRecord, emptyTrainingCounts, tallyTrainingOutcome, trainingMetricsFromCounts,
} = require('../../../src/updown/scorecard')
const { tempDir, stopOnExit } = require('./temp-dir')

describe('getMetrics exposes the training population behind adaptive weights', () => {
  it('reports per-indicator training accuracy including neutral (training-only) predictions', async (t) => {
    const dir = tempDir(t, 'scorecard-training-metrics-')
    const frame = (score) => ({ '1m': { score, scores: { rsi: score } } })
    const predictions = [
      { type: 'prediction', id: 'up', ts: '2026-08-30T10:00:00.000Z', price: 100, compositeScore: 30, compositeDirection: 'up', timeframes: frame(30), contract: null },
      { type: 'prediction', id: 'flat', ts: '2026-08-30T10:05:00.000Z', price: 100, compositeScore: 5, compositeDirection: 'neutral', timeframes: frame(30), contract: null },
      { type: 'prediction', id: 'flat2', ts: '2026-08-30T10:10:00.000Z', price: 100, compositeScore: 5, compositeDirection: 'neutral', timeframes: frame(30), contract: null },
    ]
    // UP call hits; both neutral rows miss (price falls), so training accuracy differs from the UP-only bar.
    const exits = [101, 99, 99]
    const outcomes = predictions.map((p, i) => buildOutcomeRecord(p, 60_000, exits[i], {
      ts: new Date(Date.parse(p.ts) + 60_000).toISOString(),
    }))
    const expectedCounts = emptyTrainingCounts()
    for (const o of outcomes) tallyTrainingOutcome(expectedCounts, o)
    const expected = trainingMetricsFromCounts(expectedCounts)
    assert.equal(expected.rsi.predictions, 3)

    await fs.writeFile(path.join(dir, '2026-08-30.jsonl'), [...predictions, ...outcomes].map((r) => JSON.stringify(r)).join('\n') + '\n')
    const scorecard = createScorecard({
      io: { to: () => ({ emit: () => {} }) }, lastPriceFn: () => 101,
      journalWriter: () => Promise.resolve(), scorecardDir: dir,
    })
    stopOnExit(t, scorecard)
    await scorecard.start(() => ({ score: 0, type: 'NEUTRAL', timeframes: {} }))

    const metrics = scorecard.getMetrics()
    assert.deepEqual(metrics.trainingByIndicator, expected)
    assert.equal(metrics.byIndicator.rsi.predictions, 1)
    assert.notEqual(metrics.trainingByIndicator.rsi.accuracy, metrics.byIndicator.rsi.accuracy)
    scorecard.stop()
  })
})
