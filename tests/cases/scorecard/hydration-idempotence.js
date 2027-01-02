// @ts-check
const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { createScorecard, buildOutcomeRecord } = require('../../../src/updown/scorecard')
const { tempDir, stopOnExit } = require('./temp-dir')

describe('scorecard restart hydration', () => {
  it('invalidates cached outcome aggregates on history load and reset', async (t) => {
    const dir = tempDir(t, 'scorecard-metrics-cache-')
    const prediction = {
      type: 'prediction', id: 'cached', ts: '2026-08-30T10:00:00.000Z', price: 100,
      compositeScore: 30, compositeDirection: 'up', timeframes: {}, contract: null,
    }
    const outcome = buildOutcomeRecord(prediction, 60_000, 101, { ts: '2026-08-30T10:01:00.000Z' })
    const file = path.join(dir, '2026-08-30.jsonl')
    await fs.writeFile(file, [prediction, outcome].map((record) => JSON.stringify(record)).join('\n') + '\n')
    const scorecard = createScorecard({
      io: { to: () => ({ emit: () => {} }) }, lastPriceFn: () => 101,
      journalWriter: () => Promise.resolve(), scorecardDir: dir,
    })
    stopOnExit(t, scorecard)
    const compute = () => ({ score: 0, type: 'NEUTRAL', timeframes: {} })

    assert.equal(scorecard.getMetrics().totalEvaluated, 0)
    await scorecard.start(compute)
    assert.equal(scorecard.getMetrics().totalEvaluated, 1)
    scorecard.resetHistory()
    assert.equal(scorecard.getMetrics().totalEvaluated, 0)
    scorecard.stop()
  })

  it('moves the streak once per call and counts the calls behind the ring', async (t) => {
    const dir = tempDir(t, 'scorecard-streak-')
    const predictions = ['10', '11'].map(hour => ({
      type: 'prediction', id: `p${hour}`, ts: `2026-08-30T${hour}:00:00.000Z`, price: 100,
      compositeScore: 30, compositeDirection: 'up', timeframes: {}, contract: null,
    }))
    const rows = predictions.flatMap(prediction => [prediction, ...[60_000, 300_000, 900_000, 3_600_000].map(windowMs =>
      buildOutcomeRecord(prediction, windowMs, 101, { ts: new Date(Date.parse(prediction.ts) + windowMs).toISOString() }))])
    await fs.writeFile(path.join(dir, '2026-08-30.jsonl'), rows.map((record) => JSON.stringify(record)).join('\n') + '\n')
    const scorecard = createScorecard({
      io: { to: () => ({ emit: () => {} }) }, lastPriceFn: () => 101,
      journalWriter: () => Promise.resolve(), scorecardDir: dir,
    })
    stopOnExit(t, scorecard)

    await scorecard.start(() => ({ score: 0, type: 'NEUTRAL', timeframes: {} }))
    const metrics = scorecard.getMetrics()
    assert.equal(metrics.totalEvaluated, 8)
    assert.equal(metrics.ringPredictions, 2)
    assert.equal(metrics.overall.streak, 2)
    assert.equal(metrics.overall.streakWindow, '5m')
  })

  it('does not double retained outcomes across stop/start and ignores duplicate keys', async (t) => {
    const dir = tempDir(t, 'scorecard-hydration-')
    const prediction = {
      type: 'prediction',
      id: 'p1',
      ts: '2026-08-30T10:00:00.000Z',
      price: 100,
      compositeScore: 30,
      compositeDirection: 'up',
      timeframes: {},
      contract: null,
    }
    const windows = [60_000, 300_000, 900_000, 3_600_000]
    const outcomes = windows.map(windowMs => buildOutcomeRecord(prediction, windowMs, 101, {
      ts: new Date(Date.parse(prediction.ts) + windowMs).toISOString(),
    }))
    const rows = [prediction, ...outcomes, outcomes[0]] // duplicate 1m row
    await fs.writeFile(path.join(dir, '2026-08-30.jsonl'), rows.map((record) => JSON.stringify(record)).join('\n') + '\n')

    const scorecard = createScorecard({
      io: { to: () => ({ emit: () => {} }) },
      lastPriceFn: () => 101,
      journalWriter: () => Promise.resolve(),
      scorecardDir: dir,
    })
    stopOnExit(t, scorecard)
    const compute = () => ({ score: 0, type: 'NEUTRAL', timeframes: {} })

    await scorecard.start(compute)
    assert.equal(scorecard.getMetrics().totalEvaluated, 4)
    assert.equal(scorecard.getMetrics().totalPredictions, 1)
    scorecard.stop()

    await scorecard.start(compute)
    assert.equal(scorecard.getMetrics().totalEvaluated, 4)
    assert.equal(scorecard.getMetrics().totalPredictions, 1)
    scorecard.stop()
  })
})
