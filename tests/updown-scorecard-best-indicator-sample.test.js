// @ts-check
const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const { buildScorecardAnalysis } = require('../src/updown/scorecard-analytics')

// One scored outcome per prediction; each carries one indicator's result.
const outcomeFor = (i, indicator, correct) => ({
  type: 'outcome',
  predictionId: `p-${indicator}-${i}`,
  window: '5m',
  ts: new Date(Date.UTC(2026, 8, 7, 10, 0, 0) + i * 1000).toISOString(),
  compositeDirection: 'up',
  compositeCorrect: true,
  priceChangeBps: 100,
  indicatorResults: { [indicator]: { predictions: 1, correct: correct ? 1 : 0 } },
})

describe('scorecard Best Indicator sample size', () => {
  it('does not name a 1/1 indicator Best over a 60/100 one', () => {
    const records = [
      // rsi: one prediction, correct.
      outcomeFor(0, 'rsi', true),
      // macd: 100 predictions, 60 correct.
      ...Array.from({ length: 100 }, (_, i) => outcomeFor(i + 1, 'macd', i < 60)),
    ]
    const { summary } = buildScorecardAnalysis(records)
    assert.equal(summary.bestIndicator, 'macd')
    assert.equal(summary.bestIndicatorSamples, 100)
  })
})
