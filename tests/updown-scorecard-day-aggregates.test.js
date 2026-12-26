// @ts-check
const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createScorecardJournalReader } = require('../src/updown/scorecard-journal-reader')
const {
  buildScorecardAnalysis,
  buildDayAggregate,
  mergeDayAggregates,
  finalizeScorecardAnalysis,
} = require('../src/updown/scorecard-analytics')
const { INDICATORS } = require('../shared/indicator-config.mjs')
const { ALL_SIGNAL_TFS } = require('../src/updown/signal-engine')
const { recordSource } = require('../src/updown/scorecard')

const makeDir = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scorecard-day-agg-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

const fullIndicatorTfResults = (correct = true) => Object.fromEntries(
  INDICATORS.map((ind) => [ind, Object.fromEntries(ALL_SIGNAL_TFS.map((tf) => [tf, { correct }]))]),
)

const makeTimeframes = (score = 30) => Object.fromEntries(
  ALL_SIGNAL_TFS.map((tf) => [tf, { scores: Object.fromEntries(INDICATORS.map((ind) => [ind, score])) }]),
)

const makeOutcome = (predictionId, overrides = {}) => ({
  type: 'outcome',
  predictionId,
  window: '5m',
  ts: '2026-09-07T10:05:00.000Z',
  predictionTs: '2026-09-07T10:00:00.000Z',
  compositeDirection: 'up',
  compositeCorrect: true,
  perpCorrect: true,
  priceChangeBps: 100,
  indicatorResults: {
    rsi: { predictions: 2, correct: 2 },
    macd: { predictions: 2, correct: 1 },
  },
  tfResults: { '5m': { correct: true }, '1m': { correct: false } },
  indicatorTfResults: fullIndicatorTfResults(true),
  ...overrides,
})

const writeDay = (dir, date, rows, trailing = '') => {
  const content = rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : '') + trailing
  fs.writeFileSync(path.join(dir, `${date}.jsonl`), content)
}

const normalize = (value) => JSON.parse(JSON.stringify(value))

const expectedFromDays = (dayRowsList, priceSource) => {
  const filtered = dayRowsList.flat().filter((rec) => recordSource(rec) === priceSource)
  return normalize({ ...buildScorecardAnalysis(filtered), priceSource })
}

describe('UpDown scorecard per-day aggregates & LRU cache', () => {
  it('matches buildScorecardAnalysis across cross-day duplicates, contract settlements, legacy timeframes, tied failure patterns, perp fills, and mixed price sources', async (t) => {
    const dir = makeDir(t)
    const miss = { predictions: 2, correct: 0 }
    const hit = { predictions: 2, correct: 1 }

    const day1 = [
      // Legacy prediction with timeframes + contract range (day 1 has a legacy outcome so timeframes are retained)
      {
        type: 'prediction',
        id: 'p-legacy-1',
        priceSource: 'coinbase',
        compositeDirection: 'up',
        contract: { range: 500 },
        timeframes: makeTimeframes(30),
      },
      // Same-day legacy outcome so day 1 keeps prediction timeframes
      makeOutcome('p-legacy-1', {
        window: '1m',
        ts: '2026-09-01T23:55:00.000Z',
        predictionTs: '2026-09-01T23:54:00.000Z',
        indicatorTfResults: undefined,
      }),
      // Prediction whose contract settles on day 2
      {
        type: 'prediction',
        id: 'p-cross-contract',
        priceSource: 'coinbase',
        compositeDirection: 'up',
        contract: { range: 1000 },
        timeframes: makeTimeframes(-30),
      },
      // Excluded first-wins outcomes that must shadow later-day included outcomes
      makeOutcome('dup-training', {
        window: '5m',
        ts: '2026-09-01T12:00:00.000Z',
        predictionTs: '2026-09-01T11:55:00.000Z',
        trainingOnly: true,
      }),
      makeOutcome('dup-baseline', {
        window: '5m',
        ts: '2026-09-01T12:05:00.000Z',
        predictionTs: '2026-09-01T12:00:00.000Z',
        baselineOnly: true,
      }),
      makeOutcome('dup-down', {
        window: '5m',
        ts: '2026-09-01T12:10:00.000Z',
        predictionTs: '2026-09-01T12:05:00.000Z',
        compositeDirection: 'down',
      }),
      // Included first-wins outcome that must shadow later-day outcome with different values
      makeOutcome('dup-included', {
        window: '5m',
        ts: '2026-09-01T13:00:00.000Z',
        predictionTs: '2026-09-01T12:55:00.000Z',
        compositeCorrect: true,
        perpCorrect: true,
      }),
      // Tied failure patterns: cci+obv appears first on day 1
      makeOutcome('fp-a1', {
        ts: '2026-09-01T14:00:00.000Z',
        predictionTs: '2026-09-01T13:55:00.000Z',
        compositeCorrect: false,
        perpCorrect: false,
        indicatorResults: { cci: miss, obv: miss },
      }),
      makeOutcome('fp-hit1', {
        ts: '2026-09-01T14:05:00.000Z',
        predictionTs: '2026-09-01T14:00:00.000Z',
        compositeCorrect: true,
        indicatorResults: { cci: hit, obv: hit, vwap: hit },
      }),
      // Cryptocom records mixed in
      {
        type: 'prediction',
        id: 'crypto-p1',
        priceSource: 'cryptocom',
        compositeDirection: 'up',
        contract: { range: 2000 },
      },
      makeOutcome('crypto-p1', {
        priceSource: 'cryptocom',
        ts: '2026-09-01T15:00:00.000Z',
        predictionTs: '2026-09-01T14:55:00.000Z',
      }),
      // Perp fills (open, add, close with fees, legacy close without fees)
      { type: 'perp_fill', action: 'OPEN', priceSource: 'coinbase' },
      { type: 'perp_fill', action: 'ADD', priceSource: 'coinbase' },
      { type: 'perp_fill', action: 'CLOSE', priceSource: 'coinbase', trade: { openedBy: 'composite', pnl: 1.23456789, feesUsd: 0.1 } },
      { type: 'perp_fill', action: 'CLOSE', priceSource: 'coinbase', trade: { avgEntry: 80000, exitPrice: 80100, contracts: 2, pnl: 9999 } },
    ]

    const day2 = [
      // Duplicate prediction with different contract range (must lose to day 1's first-wins)
      {
        type: 'prediction',
        id: 'p-cross-contract',
        priceSource: 'coinbase',
        compositeDirection: 'up',
        contract: { range: 9999 },
      },
      // Cross-day contract settlement referencing day 1's prediction (no contractRange on outcome)
      makeOutcome('p-cross-contract', {
        window: 'contract',
        ts: '2026-09-02T00:10:00.000Z',
        predictionTs: '2026-09-01T23:59:00.000Z',
        compositeCorrect: null,
        perpCorrect: null,
        contractOutcome: 'win',
      }),
      // Cross-day legacy outcome referencing day 1's p-legacy-1 timeframes
      makeOutcome('p-legacy-1', {
        window: '5m',
        ts: '2026-09-02T00:02:00.000Z',
        predictionTs: '2026-09-01T23:57:00.000Z',
        priceChangeBps: -100,
        compositeCorrect: false,
        perpCorrect: false,
        indicatorTfResults: undefined,
      }),
      // Duplicates of day 1's excluded and included outcomes (all must be skipped)
      makeOutcome('dup-training', { window: '5m', ts: '2026-09-02T01:00:00.000Z', compositeCorrect: false }),
      makeOutcome('dup-baseline', { window: '5m', ts: '2026-09-02T01:05:00.000Z', compositeCorrect: false }),
      makeOutcome('dup-down', { window: '5m', ts: '2026-09-02T01:10:00.000Z', compositeCorrect: false }),
      makeOutcome('dup-included', { window: '5m', ts: '2026-09-02T01:15:00.000Z', compositeCorrect: false, perpCorrect: false }),
      // Tied failure patterns: cci+vwap appears on day 2 with exact same rate as cci+obv
      makeOutcome('fp-b1', {
        ts: '2026-09-02T02:00:00.000Z',
        predictionTs: '2026-09-02T01:55:00.000Z',
        compositeCorrect: false,
        perpCorrect: false,
        indicatorResults: { cci: miss, vwap: miss },
      }),
      makeOutcome('fp-hit2', {
        ts: '2026-09-02T02:05:00.000Z',
        predictionTs: '2026-09-02T02:00:00.000Z',
        compositeCorrect: true,
        indicatorResults: { cci: hit, obv: hit, vwap: hit },
      }),
      makeOutcome('fp-hit3', {
        ts: '2026-09-02T02:10:00.000Z',
        predictionTs: '2026-09-02T02:05:00.000Z',
        compositeCorrect: true,
        indicatorResults: { cci: hit, obv: hit, vwap: hit },
      }),
      // Unstamped record (defaults to coinbase)
      makeOutcome('unstamped-1', {
        priceSource: undefined,
        ts: '2026-09-02T03:00:00.000Z',
        predictionTs: '2026-09-02T02:55:00.000Z',
      }),
      // More perp fills on day 2 across both venues
      { type: 'perp_fill', action: 'CLOSE', priceSource: 'coinbase', trade: { openedBy: 'composite', pnl: -0.23456789, feesUsd: 0.1 } },
      { type: 'perp_fill', action: 'CLOSE', priceSource: 'coinbase', trade: { openedBy: 'flush-setup', pnl: 3.5, feesUsd: 0.2 } },
      { type: 'perp_fill', action: 'CLOSE', priceSource: 'cryptocom', trade: { openedBy: 'composite', pnl: 4.25, feesUsd: 0.1 } },
    ]

    const day3 = [
      // Clean non-colliding day with torn line at end
      { type: 'prediction', id: 'p-day3', priceSource: 'coinbase', compositeDirection: 'up', contract: { range: 500 } },
      makeOutcome('p-day3', {
        window: '15m',
        ts: '2026-09-03T10:15:00.000Z',
        predictionTs: '2026-09-03T10:00:00.000Z',
      }),
      makeOutcome('p-day3', {
        window: 'contract',
        ts: '2026-09-03T10:20:00.000Z',
        predictionTs: '2026-09-03T10:00:00.000Z',
        compositeCorrect: null,
        perpCorrect: null,
        contractOutcome: 'loss',
      }),
    ]

    writeDay(dir, '2026-09-01', day1)
    writeDay(dir, '2026-09-02', day2)
    writeDay(dir, '2026-09-03', day3, '{"type":"outcome","torn')

    const read = createScorecardJournalReader(dir)
    const from = new Date('2026-09-01T00:00:00Z')
    const to = new Date('2026-09-03T23:59:59Z')

    const coinbaseResult = await read(from, to, 'coinbase')
    assert.deepEqual(normalize(coinbaseResult), expectedFromDays([day1, day2, day3], 'coinbase'))
    // Verify tied failure pattern ordering preserved (cci+obv before cci+vwap)
    const pairOrder = coinbaseResult.failurePatterns.map((p) => p.indicators.join('+'))
    const idxA = pairOrder.indexOf('cci+obv')
    const idxB = pairOrder.indexOf('cci+vwap')
    assert.ok(idxA !== -1 && idxB !== -1)
    assert.equal(coinbaseResult.failurePatterns[idxA].failureRate, coinbaseResult.failurePatterns[idxB].failureRate)
    assert.ok(idxA < idxB)

    const cryptocomResult = await read(from, to, 'cryptocom')
    assert.deepEqual(normalize(cryptocomResult), expectedFromDays([day1, day2, day3], 'cryptocom'))
  })

  it('handles unterminated rest rows, incremental appends, and file rewrites with exact parity', async (t) => {
    const dir = makeDir(t)
    const day1 = [
      { type: 'prediction', id: 'd1-p1', priceSource: 'coinbase', compositeDirection: 'up', contract: { range: 500 } },
      makeOutcome('d1-p1', { ts: '2026-09-01T10:05:00.000Z', predictionTs: '2026-09-01T10:00:00.000Z' }),
    ]
    const d2r1 = makeOutcome('d2-p1', { ts: '2026-09-02T10:05:00.000Z', predictionTs: '2026-09-02T10:00:00.000Z' })
    const d2r2 = makeOutcome('d2-p2', {
      ts: '2026-09-02T11:05:00.000Z',
      predictionTs: '2026-09-02T11:00:00.000Z',
      compositeCorrect: false,
      perpCorrect: false,
    })
    const d2r3 = makeOutcome('d1-p1', {
      window: 'contract',
      ts: '2026-09-02T12:00:00.000Z',
      predictionTs: '2026-09-01T10:00:00.000Z',
      compositeCorrect: null,
      perpCorrect: null,
      contractOutcome: 'win',
    })

    writeDay(dir, '2026-09-01', day1)
    // Write d2r1 complete and d2r2 without trailing newline (rest)
    const day2Path = path.join(dir, '2026-09-02.jsonl')
    fs.writeFileSync(day2Path, JSON.stringify(d2r1) + '\n' + JSON.stringify(d2r2))

    const read = createScorecardJournalReader(dir)
    const from = new Date('2026-09-01T00:00:00Z')
    const to = new Date('2026-09-02T23:59:59Z')

    const r1 = await read(from, to, 'coinbase')
    assert.deepEqual(normalize(r1), expectedFromDays([day1, [d2r1, d2r2]], 'coinbase'))

    // Append newline to finish d2r2 + append d2r3 complete
    fs.appendFileSync(day2Path, '\n' + JSON.stringify(d2r3) + '\n')
    const r2 = await read(from, to, 'coinbase')
    assert.deepEqual(normalize(r2), expectedFromDays([day1, [d2r1, d2r2, d2r3]], 'coinbase'))

    // Rewrite day 2 via atomic rename (must reset day 2 aggregate completely)
    const replacement = [makeOutcome('rewritten-1', { ts: '2026-09-02T15:05:00.000Z', predictionTs: '2026-09-02T15:00:00.000Z' })]
    const tmpPath = day2Path + '.tmp'
    fs.writeFileSync(tmpPath, JSON.stringify(replacement[0]) + '\n')
    fs.renameSync(tmpPath, day2Path)

    const r3 = await read(from, to, 'coinbase')
    assert.deepEqual(normalize(r3), expectedFromDays([day1, replacement], 'coinbase'))
  })

  it('does not re-aggregate immutable historical days on append and updates today in place', async (t) => {
    const dir = makeDir(t)
    const dates = ['2026-09-01', '2026-09-02', '2026-09-03']
    for (const date of dates) {
      writeDay(dir, date, [
        makeOutcome(`p-${date}-1`, { ts: `${date}T10:05:00.000Z`, predictionTs: `${date}T10:00:00.000Z` }),
      ])
    }

    const read = createScorecardJournalReader(dir)
    const from = new Date('2026-09-01T00:00:00Z')
    const to = new Date('2026-09-03T23:59:59Z')

    await read(from, to, 'coinbase')
    const dayCache = read.cachedDayRecords()
    const d1AggBefore = dayCache.get('2026-09-01.jsonl').completeAggregates.get('coinbase')
    const d2AggBefore = dayCache.get('2026-09-02.jsonl').completeAggregates.get('coinbase')
    const d3CompleteBefore = dayCache.get('2026-09-03.jsonl').complete
    const d3AggBefore = dayCache.get('2026-09-03.jsonl').completeAggregates.get('coinbase')

    // Append new row to day 3 (today)
    const appended = makeOutcome('p-2026-09-03-2', { ts: '2026-09-03T11:05:00.000Z', predictionTs: '2026-09-03T11:00:00.000Z' })
    fs.appendFileSync(path.join(dir, '2026-09-03.jsonl'), JSON.stringify(appended) + '\n')

    const updated = await read(from, to, 'coinbase')
    assert.equal(updated.summary.outcomes, 4)
    // Historical day aggregates must be the exact same cached objects (never re-aggregated)
    assert.equal(dayCache.get('2026-09-01.jsonl').completeAggregates.get('coinbase'), d1AggBefore)
    assert.equal(dayCache.get('2026-09-02.jsonl').completeAggregates.get('coinbase'), d2AggBefore)
    // Today's complete array and partial aggregate must be updated in place
    assert.equal(dayCache.get('2026-09-03.jsonl').complete, d3CompleteBefore)
    assert.equal(dayCache.get('2026-09-03.jsonl').completeAggregates.get('coinbase'), d3AggBefore)
    assert.equal(d3CompleteBefore.length, 2)
  })

  it('coalesces concurrent readDayRecords calls per file via single-flight map', async (t) => {
    const dir = makeDir(t)
    writeDay(dir, '2026-09-01', [makeOutcome('a')])

    let openCalls = 0
    const storage = {
      ...fs.promises,
      open: async (file, flags) => {
        openCalls++
        await new Promise((resolve) => setTimeout(resolve, 10))
        return fs.promises.open(file, flags)
      },
    }

    const read = createScorecardJournalReader(dir, storage)
    const from = new Date('2026-09-01T00:00:00Z')
    const to = new Date('2026-09-01T23:59:59Z')

    const [r1, r2, r3] = await Promise.all([
      read(from, to, 'coinbase'),
      read(from, to, 'coinbase'),
      read(from, to, 'coinbase'),
    ])
    assert.equal(openCalls, 1, 'concurrent reads for the same file must coalesce into one open')
    assert.deepEqual(r1, r2)
    assert.deepEqual(r2, r3)

    // Also verify single-flight on an append
    fs.appendFileSync(path.join(dir, '2026-09-01.jsonl'), JSON.stringify(makeOutcome('b')) + '\n')
    const [a1, a2] = await Promise.all([
      read(from, to, 'coinbase'),
      read(from, to, 'coinbase'),
    ])
    assert.equal(openCalls, 2, 'concurrent reads after append must coalesce into one tail open')
    assert.equal(a1.summary.outcomes, 2)
    assert.deepEqual(a1, a2)
  })

  it('hits the 8-entry LRU analysis cache when alternating 7-day and 30-day ranges and evicts past 8 entries', async (t) => {
    const dir = makeDir(t)
    for (let i = 1; i <= 30; i++) {
      const date = `2026-08-${String(i).padStart(2, '0')}`
      writeDay(dir, date, [makeOutcome(`p-${date}`, { ts: `${date}T10:05:00.000Z`, predictionTs: `${date}T10:00:00.000Z` })])
    }

    const read = createScorecardJournalReader(dir)
    const r30From = new Date('2026-08-01T00:00:00Z')
    const r7From = new Date('2026-08-24T00:00:00Z')
    const to = new Date('2026-08-30T23:59:59Z')

    const first30 = await read(r30From, to, 'coinbase')
    const first7 = await read(r7From, to, 'coinbase')
    // Alternating hits must return the exact cached object references
    assert.equal(await read(r30From, to, 'coinbase'), first30)
    assert.equal(await read(r7From, to, 'coinbase'), first7)
    assert.equal(await read(r30From, to, 'coinbase'), first30)
    assert.equal(first30.summary.outcomes, 30)
    assert.equal(first7.summary.outcomes, 7)

    // Query 7 more distinct ranges (total 9 distinct keys) to evict the LRU entry (first7)
    for (let start = 2; start <= 8; start++) {
      const f = new Date(`2026-08-${String(start).padStart(2, '0')}T00:00:00Z`)
      await read(f, to, 'coinbase')
    }
    // first30 was touched after first7, so first7 was evicted while first30 is still cached
    assert.equal(await read(r30From, to, 'coinbase'), first30, 'more recently used 30-day range stays in 8-entry LRU')
    const reloaded7 = await read(r7From, to, 'coinbase')
    assert.notEqual(reloaded7, first7, 'least recently used 7-day range was evicted past 8 entries')
    assert.deepEqual(reloaded7, first7)
  })

  it('mergeDayAggregates + finalizeScorecardAnalysis does not mutate input aggregates', () => {
    const d1 = buildDayAggregate([
      { type: 'prediction', id: 'p1', compositeDirection: 'up', contract: { range: 500 }, timeframes: makeTimeframes(30) },
      makeOutcome('p1', { ts: '2026-09-01T10:05:00.000Z', predictionTs: '2026-09-01T10:00:00.000Z' }),
    ])
    const d2 = buildDayAggregate([
      makeOutcome('p1', {
        window: 'contract',
        ts: '2026-09-02T10:05:00.000Z',
        predictionTs: '2026-09-01T10:00:00.000Z',
        compositeCorrect: null,
        perpCorrect: null,
        contractOutcome: 'win',
      }),
      makeOutcome('p1', {
        window: '15m',
        ts: '2026-09-02T10:15:00.000Z',
        predictionTs: '2026-09-01T10:00:00.000Z',
        indicatorTfResults: undefined,
      }),
    ])

    const d1Before = d1.compositeTotal
    const d2UnresolvedBefore = d2.unresolvedContracts.length
    const { aggregate, predictionMaps } = mergeDayAggregates([d1, d2], { collectSeenKeys: false, collectPredictions: false })
    const result = finalizeScorecardAnalysis(aggregate, predictionMaps)
    assert.equal(d1.compositeTotal, d1Before)
    assert.equal(d2.unresolvedContracts.length, d2UnresolvedBefore)
    assert.equal(result.contractAnalysis.total, 1)
    assert.equal(result.contractAnalysis.byRange['500'].wins, 1)
  })
})
