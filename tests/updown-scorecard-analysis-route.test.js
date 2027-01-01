// @ts-check
const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const registerRoutes = require('../src/routes/updown-routes')
const { createScorecardJournalReader } = require('../src/updown/scorecard-journal-reader')
const { buildScorecardAnalysis } = require('../src/updown/scorecard-analytics')

const DATE = '2026-09-07'
const outcome = (predictionId, overrides = {}) => ({
  type: 'outcome', predictionId, window: '5m', ts: DATE + 'T10:05:00Z',
  compositeDirection: 'up', compositeCorrect: true, priceChangeBps: 100, perpCorrect: true,
  ...overrides,
})

// Load the real route module with storage redirected and fs instrumented so the
// test can see which reads the handler performs.
const loadRoute = (dir, updownService = {}, { afterStat = () => {} } = {}) => {
  // asyncReads: whole-file reads; tailReads: reads of only the appended bytes.
  const counts = { asyncReads: 0, syncReads: 0, tailReads: 0, tailBytes: 0 }
  const storage = {
    ...fs.promises,
    readFileSync: () => { counts.syncReads++; throw new Error('sync read on event loop') },
    readdirSync: () => { counts.syncReads++; throw new Error('sync readdir on event loop') },
    existsSync: () => { counts.syncReads++; throw new Error('sync exists on event loop') },
    stat: async (file) => {
      const stat = await fs.promises.stat(file)
      afterStat()
      return stat
    },
    open: async (file, flags) => {
      const handle = await fs.promises.open(file, flags)
      let tail = false
      return {
        stat: () => handle.stat(),
        readFile: () => { counts.asyncReads++; return handle.readFile() },
        read: async (buffer, offset, length, position) => {
          if (!tail) counts.tailReads++
          tail = true
          const result = await handle.read(buffer, offset, length, position)
          counts.tailBytes += result.bytesRead
          return result
        },
        close: () => handle.close(),
      }
    },
  }
  const handlers = new Map()
  const app = { get: (url, fn) => handlers.set(url, fn), post: () => {}, put: () => {}, delete: () => {} }
  const providers = {
    list: () => ({ providers: [], activeProvider: null }),
    get: () => null,
    chat: async () => assert.fail('unexpected chat'),
  }
  const tradeLog = require('../src/updown/trade-log').createTradeLog({
    path: path.join(dir, 'trades.json'), writeJSON: () => {},
  })
  const visionClient = require('../src/updown/vision-client').createVisionClient({ providers })
  registerRoutes(app, {
    updownService, DATA_DIR: dir, tradeLog, visionClient, providers,
    readScorecardAnalysis: createScorecardJournalReader(path.join(dir, 'scorecard'), storage),
  })
  const handler = handlers.get('/api/updown/scorecard-analysis')
  const call = async (query = { from: DATE, to: DATE }) => {
    let body
    await handler({ query }, { status: () => ({ json: r => { body = r } }), json: r => { body = r } })
    return body
  }
  return { call, counts }
}

describe('GET /api/updown/scorecard-analysis journal reads', () => {
  it('returns the same analysis as the pure builder, skipping torn lines, without sync fs reads', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scorecard-route-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    const journalDir = path.join(dir, 'scorecard')
    fs.mkdirSync(journalDir)
    const rows = [outcome('a'), outcome('b', { compositeCorrect: false, priceChangeBps: -100, perpCorrect: false })]
    fs.writeFileSync(path.join(journalDir, DATE + '.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n{torn')
    fs.writeFileSync(path.join(journalDir, '2000-01-01.jsonl'), JSON.stringify(outcome('outside')))

    const { call, counts } = loadRoute(dir)
    const result = await call()
    assert.deepEqual(JSON.parse(JSON.stringify(result)), JSON.parse(JSON.stringify({ ...buildScorecardAnalysis(rows), priceSource: 'coinbase' })))
    assert.equal(counts.syncReads, 0)
    assert.equal(counts.asyncReads, 1)
  })

  it('keeps a multi-day outcome in its range when the prediction is outside the query', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scorecard-route-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    const journalDir = path.join(dir, 'scorecard')
    fs.mkdirSync(journalDir)
    const prediction = { type: 'prediction', id: 'multi-day', compositeDirection: 'up', contract: { range: 2000 } }
    const settlement = outcome('multi-day', { window: 'contract', contractRange: 2000, contractOutcome: 'win', compositeCorrect: null, perpCorrect: null })
    fs.writeFileSync(path.join(journalDir, '2026-09-05.jsonl'), JSON.stringify(prediction) + '\n')
    fs.writeFileSync(path.join(journalDir, DATE + '.jsonl'), JSON.stringify(settlement) + '\n')

    const { call } = loadRoute(dir)
    for (const result of [await call(), await call()]) {
      assert.deepEqual(result.contractAnalysis.byRange, { 2000: { wins: 1, losses: 0, total: 1, accuracy: 100 } })
    }
  })

  it('serves an unchanged repeat request without re-reading and re-reads once the journal grows', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scorecard-route-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    const journalDir = path.join(dir, 'scorecard')
    fs.mkdirSync(journalDir)
    const file = path.join(journalDir, DATE + '.jsonl')
    fs.writeFileSync(file, JSON.stringify(outcome('a')) + '\n')

    const { call, counts } = loadRoute(dir)
    const first = await call()
    const second = await call()
    assert.equal(counts.asyncReads, 1, 'second identical poll must not re-read the journal')
    assert.deepEqual(second, first)
    assert.equal(first.summary.outcomes, 1)

    const appended = JSON.stringify(outcome('b')) + '\n'
    fs.appendFileSync(file, appended)
    const third = await call()
    assert.equal(counts.asyncReads, 1, 'a grown journal is not re-read from the start')
    assert.equal(counts.tailReads, 1)
    assert.equal(counts.tailBytes, Buffer.byteLength(appended) + 1, 'only the appended bytes, and the newline before them')
    assert.equal(third.summary.outcomes, 2)
    assert.deepEqual(JSON.parse(JSON.stringify(third)), JSON.parse(JSON.stringify({ ...buildScorecardAnalysis([outcome('a'), outcome('b')]), priceSource: 'coinbase' })))
  })

  it('reads an append in flight once it is complete, exactly as a whole read would', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scorecard-route-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    const journalDir = path.join(dir, 'scorecard')
    fs.mkdirSync(journalDir)
    const file = path.join(journalDir, DATE + '.jsonl')
    const rows = ['a', 'b', 'c', 'd'].map((id, i) => outcome(id, { compositeCorrect: i % 2 === 0 }))
    const line = (row) => JSON.stringify(row) + '\n'
    fs.writeFileSync(file, line(rows[0]) + line(rows[1]).slice(0, 20))

    const { call, counts } = loadRoute(dir)
    assert.equal((await call()).summary.outcomes, 1, 'the half-written row is not counted yet')
    fs.appendFileSync(file, line(rows[1]).slice(20) + line(rows[2]) + line(rows[3]).slice(0, -1))
    const grown = await call()
    assert.equal(counts.asyncReads, 1)
    assert.deepEqual(JSON.parse(JSON.stringify(grown)), JSON.parse(JSON.stringify({ ...buildScorecardAnalysis(rows), priceSource: 'coinbase' })),
      'a last row missing only its newline still counts, as in a whole read')
    fs.appendFileSync(file, '\n' + line(outcome('e')))
    const done = await call()
    assert.equal(counts.asyncReads, 1)
    assert.equal(counts.tailReads, 2)
    assert.equal(done.summary.outcomes, 5, 'the row completed by a newline is counted once')
  })

  it('reads a rewritten journal whole again', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scorecard-route-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    const journalDir = path.join(dir, 'scorecard')
    fs.mkdirSync(journalDir)
    const file = path.join(journalDir, DATE + '.jsonl')
    fs.writeFileSync(file, JSON.stringify(outcome('a')) + '\n')

    const { call, counts } = loadRoute(dir)
    await call()
    // Maintenance publishes a rewrite by renaming a new file into place.
    const next = file + '.tmp'
    fs.writeFileSync(next, [outcome('x'), outcome('y'), outcome('z')].map(r => JSON.stringify(r) + '\n').join(''))
    fs.renameSync(next, file)
    const rewritten = await call()
    assert.equal(counts.asyncReads, 2)
    assert.equal(rewritten.summary.outcomes, 3)
  })

  it('reads a journal replaced between its stat and its read from the replacement alone', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scorecard-route-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    const journalDir = path.join(dir, 'scorecard')
    fs.mkdirSync(journalDir)
    const file = path.join(journalDir, DATE + '.jsonl')
    const line = (id) => JSON.stringify(outcome(id)) + '\n'
    fs.writeFileSync(file, line('a'))
    let replace = false
    const { call, counts } = loadRoute(dir, {}, {
      afterStat: () => {
        if (!replace) return
        replace = false
        // Maintenance renames a rewrite into place after the reader saw the old file grow.
        fs.writeFileSync(file + '.tmp', line('a') + line('x') + line('y') + line('z'))
        fs.renameSync(file + '.tmp', file)
      },
    })
    await call()
    fs.appendFileSync(file, line('b'))
    replace = true
    const result = await call()
    assert.equal(counts.tailReads, 0, 'the replacement is not read as an append to the old file')
    assert.equal(counts.asyncReads, 2)
    assert.deepEqual(JSON.parse(JSON.stringify(result)), JSON.parse(JSON.stringify({ ...buildScorecardAnalysis(['a', 'x', 'y', 'z'].map((id) => outcome(id))), priceSource: 'coinbase' })))
  })

  it('reads the whole day again when an appended legacy outcome needs prediction timeframes', async (t) => {
    const { ALL_SIGNAL_TFS } = require('../src/updown/signal-engine')
    const { INDICATORS } = require('../shared/indicator-config.mjs')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scorecard-route-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    const journalDir = path.join(dir, 'scorecard')
    fs.mkdirSync(journalDir)
    const file = path.join(journalDir, DATE + '.jsonl')
    const prediction = {
      type: 'prediction', id: 'a', priceSource: 'coinbase', compositeDirection: 'up',
      timeframes: Object.fromEntries(ALL_SIGNAL_TFS.map((tf) => [tf, { scores: Object.fromEntries(INDICATORS.map((ind) => [ind, 1])) }])),
    }
    fs.writeFileSync(file, JSON.stringify(prediction) + '\n')

    const { call, counts } = loadRoute(dir)
    await call()
    const legacy = outcome('a', { predictionId: 'a' })
    fs.appendFileSync(file, JSON.stringify(legacy) + '\n')
    const result = await call()
    assert.equal(counts.asyncReads, 2)
    assert.deepEqual(JSON.parse(JSON.stringify(result)), JSON.parse(JSON.stringify({ ...buildScorecardAnalysis([prediction, legacy]), priceSource: 'coinbase' })))
  })

  it('caches all 31 days and keeps the newest days cached when a long-range request reads older journals', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scorecard-route-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    const journalDir = path.join(dir, 'scorecard')
    fs.mkdirSync(journalDir)
    const days = Array.from({ length: 31 }, (_, i) => `2026-08-${String(i + 1).padStart(2, '0')}`)
    for (const day of days) fs.writeFileSync(path.join(journalDir, day + '.jsonl'), JSON.stringify(outcome(day)) + '\n')

    const { call, counts } = loadRoute(dir)
    const recent = { from: '2026-08-25', to: '2026-08-31' }
    await call(recent)
    assert.equal(counts.asyncReads, 7)
    await call({ from: '2026-08-01', to: '2026-08-31' })
    assert.equal(counts.asyncReads, 7 + 24, 'the long range reads only the days it has not cached')
    await call(recent)
    assert.equal(counts.asyncReads, 7 + 24, 'the recent window must still be served from cache')
    const newestFile = path.join(journalDir, '2026-08-31.jsonl')
    fs.appendFileSync(newestFile, JSON.stringify(outcome('newest')) + '\n')
    const updated = await call({ from: '2026-08-01', to: '2026-08-31' })
    assert.equal(counts.asyncReads, 7 + 24, 'an appended newest day is not re-read whole')
    assert.equal(counts.tailReads, 1, 'it reads only its appended rows')
    assert.equal(updated.summary.outcomes, 32)
  })

  it('analyses only the active price source records from a mixed journal', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scorecard-route-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    const journalDir = path.join(dir, 'scorecard')
    fs.mkdirSync(journalDir)
    const coinbase = [outcome('a'), outcome('b', { priceSource: 'coinbase', compositeCorrect: false, priceChangeBps: -100, perpCorrect: false })]
    const cryptocom = [outcome('c', { priceSource: 'cryptocom' })]
    fs.writeFileSync(path.join(journalDir, DATE + '.jsonl'), [...coinbase, ...cryptocom].map(r => JSON.stringify(r)).join('\n') + '\n')

    let status = { priceSource: 'cryptocom', stateSource: 'coinbase' }
    const { call } = loadRoute(dir, { getStatus: () => status })
    const onCryptocom = await call()
    assert.equal(onCryptocom.priceSource, 'cryptocom')
    assert.equal(onCryptocom.summary.outcomes, 1)
    assert.deepEqual(JSON.parse(JSON.stringify(onCryptocom)), JSON.parse(JSON.stringify({ ...buildScorecardAnalysis(cryptocom), priceSource: 'cryptocom' })))

    status = { priceSource: null, stateSource: 'coinbase' } // setting unreadable: the stamped history's venue
    const onCoinbase = await call()
    assert.equal(onCoinbase.priceSource, 'coinbase')
    assert.equal(onCoinbase.summary.outcomes, 2, 'unstamped records count as coinbase')

    status = { priceSource: null, stateSource: null }
    assert.equal((await call()).priceSource, 'coinbase')
  })

  it('preserves builder parity for projected mixed records and drops irrelevant history', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scorecard-route-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    const journalDir = path.join(dir, 'scorecard')
    fs.mkdirSync(journalDir)
    const rows = [
      { type: 'prediction', id: 'p1', priceSource: 'coinbase', compositeDirection: 'up', timeframes: {}, contract: { range: '4-5', ignored: 'large' }, ignored: 'large' },
      { type: 'prediction', id: 'legacy', price: 100, timeframes: {}, ignored: 'large' },
      { type: 'prediction', id: 'neutral', compositeDirection: 'neutral', timeframes: { '1m': { scores: { momentum: 1 } } }, contract: { range: '4-5', ignored: 'large' } },
      outcome('neutral-contract', { predictionId: 'neutral', contractOutcome: 'win', window: 'contract', ts: DATE + 'T10:06:00Z', extraPayload: 'large' }),
      outcome('neutral-legacy', { predictionId: 'neutral', window: '5m', alignedIndicators: false, priceChangeBps: 100, ts: DATE + 'T10:07:00Z' }),
      outcome('p1', { predictionId: 'p1', window: '5m', compositeCorrect: false, compositeDirection: 'down' }),
      outcome('training', { predictionId: 'training', trainingOnly: true }),
      outcome('baseline', { predictionId: 'baseline', baselineOnly: true }),
      { type: 'weights', ts: DATE + 'T10:00:00Z', weights: { momentum: 0.4 }, priceSource: 'coinbase', ignored: 'large' },
      { type: 'perp_fill', action: 'CLOSE', trade: { avgEntry: 100, exitPrice: 102, contracts: 1, feesUsd: 0.1, pnl: 1.9 }, priceSource: 'coinbase', ignored: 'kept' },
      { type: 'expired', id: 'irrelevant' },
      { type: 'knockout', id: 'irrelevant' },
    ]
    fs.writeFileSync(path.join(journalDir, DATE + '.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n')

    const { call, counts } = loadRoute(dir)
    const result = await call()
    const expected = { ...buildScorecardAnalysis(rows), priceSource: 'coinbase' }
    assert.deepEqual(JSON.parse(JSON.stringify(result)), JSON.parse(JSON.stringify(expected)))
    assert.equal(counts.asyncReads, 1)
  })

  it('preserves raw first-wins outcome dedupe across cached days before filtering', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scorecard-route-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    const journalDir = path.join(dir, 'scorecard')
    fs.mkdirSync(journalDir)
    const first = outcome('duplicate-first', { predictionId: 'cross-day', window: '5m', trainingOnly: true })
    const later = outcome('duplicate-later', { predictionId: 'cross-day', window: '5m', compositeCorrect: false })
    fs.writeFileSync(path.join(journalDir, '2026-09-06.jsonl'), JSON.stringify(first) + '\n')
    fs.writeFileSync(path.join(journalDir, DATE + '.jsonl'), JSON.stringify(later) + '\n')

    const { call, counts } = loadRoute(dir)
    const result = await call({ from: '2026-09-06', to: DATE })
    const expected = { ...buildScorecardAnalysis([first, later]), priceSource: 'coinbase' }
    assert.deepEqual(JSON.parse(JSON.stringify(result)), JSON.parse(JSON.stringify(expected)))
    assert.equal(result.summary.outcomes, 0, 'the first training-only row still wins semantic dedupe')
    assert.equal(counts.asyncReads, 2)
  })

  it('returns the empty analysis when the scorecard directory does not exist', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scorecard-route-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    const { call } = loadRoute(dir)
    const result = await call()
    assert.equal(result.success, true)
    assert.equal(result.summary.outcomes, 0)
  })
})

describe('scorecard journal reader prediction cache', () => {
  const { ALL_SIGNAL_TFS } = require('../src/updown/signal-engine')
  const { INDICATORS } = require('../shared/indicator-config.mjs')
  const predictionWithTimeframes = (id) => ({
    type: 'prediction', id, priceSource: 'coinbase', compositeDirection: 'up',
    contract: { range: '4-5', ignored: 'large' },
    timeframes: Object.fromEntries(ALL_SIGNAL_TFS.map((tf, i) => [tf, {
      scores: Object.fromEntries(INDICATORS.map((ind, j) => [ind, ((i + j) % 3) - 1])),
    }])),
  })
  const currentOutcome = (predictionId, overrides = {}) => outcome(predictionId, {
    predictionId,
    indicatorTfResults: Object.fromEntries(INDICATORS.map((ind) => [ind, Object.fromEntries(ALL_SIGNAL_TFS.map((tf) => [tf, { correct: true }]))])),
    ...overrides,
  })
  const legacyOutcome = (predictionId, overrides = {}) => outcome(predictionId, { predictionId, priceChangeBps: 100, ...overrides })

  const setupJournal = (t, rows) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scorecard-cache-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    const journalDir = path.join(dir, 'scorecard')
    fs.mkdirSync(journalDir)
    fs.writeFileSync(path.join(journalDir, DATE + '.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n')
    return journalDir
  }

  it('drops prediction timeframes from a current-format day and still builds an identical analysis', async (t) => {
    const rows = [predictionWithTimeframes('a'), predictionWithTimeframes('b'), currentOutcome('a'), currentOutcome('b', { compositeCorrect: false })]
    const journalDir = setupJournal(t, rows)
    const read = createScorecardJournalReader(journalDir)
    const result = await read(new Date(DATE), new Date(DATE), 'coinbase')
    const cached = read.cachedDayRecords().get(DATE + '.jsonl').records
    const predictions = cached.filter(r => r.type === 'prediction')
    assert.equal(predictions.length, 2)
    for (const prediction of predictions) assert.equal('timeframes' in prediction, false)
    assert.deepEqual(JSON.parse(JSON.stringify(result)), JSON.parse(JSON.stringify({ ...buildScorecardAnalysis(rows), priceSource: 'coinbase' })))
  })

  it('keeps prediction timeframes for a legacy day and still scores outcomes from them', async (t) => {
    const rows = [predictionWithTimeframes('a'), predictionWithTimeframes('b'), legacyOutcome('a'), currentOutcome('b')]
    const journalDir = setupJournal(t, rows)
    const read = createScorecardJournalReader(journalDir)
    const result = await read(new Date(DATE), new Date(DATE), 'coinbase')
    const cached = read.cachedDayRecords().get(DATE + '.jsonl').records
    for (const prediction of cached.filter(r => r.type === 'prediction')) assert.ok(prediction.timeframes, 'legacy day keeps timeframes')
    const scored = INDICATORS.reduce((n, ind) => n + ALL_SIGNAL_TFS.reduce((m, tf) => m + result.heatmap[ind][tf].total, 0), 0)
    assert.ok(scored > 0, 'the legacy outcome contributes heatmap cells from the prediction scores')
    assert.deepEqual(JSON.parse(JSON.stringify(result)), JSON.parse(JSON.stringify({ ...buildScorecardAnalysis(rows), priceSource: 'coinbase' })))
  })
})

describe('scorecard journal reader with journals removed mid-read', () => {
  const NEXT_DATE = '2026-09-08'
  const dayRows = (id) => [outcome(id)]
  const expectedFor = (rows) => JSON.parse(JSON.stringify({ ...buildScorecardAnalysis(rows), priceSource: 'coinbase' }))

  const setupTwoDays = (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scorecard-vanish-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    const journalDir = path.join(dir, 'scorecard')
    fs.mkdirSync(journalDir)
    const write = (date, rows) => fs.writeFileSync(path.join(journalDir, date + '.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n')
    write(DATE, dayRows('gone'))
    write(NEXT_DATE, dayRows('kept'))
    return journalDir
  }
  const range = [new Date(DATE), new Date(NEXT_DATE)]

  it('skips a cached journal that vanishes at stat and evicts it from the cache', async (t) => {
    const journalDir = setupTwoDays(t)
    // The listing still names the day after it is unlinked, as when a prune lands between readdir and stat.
    let staleListing = false
    const storage = {
      readdir: async (dir) => {
        const names = await fs.promises.readdir(dir)
        return staleListing ? [...names, DATE + '.jsonl'] : names
      },
      stat: fs.promises.stat,
      open: fs.promises.open,
    }
    const read = createScorecardJournalReader(journalDir, storage)
    await read(...range, 'coinbase')
    assert.ok(read.cachedDayRecords().has(DATE + '.jsonl'))
    fs.unlinkSync(path.join(journalDir, DATE + '.jsonl'))
    staleListing = true
    const result = await read(...range, 'coinbase')
    assert.deepEqual(JSON.parse(JSON.stringify(result)), expectedFor(dayRows('kept')))
    assert.equal(read.cachedDayRecords().has(DATE + '.jsonl'), false)
    assert.equal(read.cachedDayRecords().has(NEXT_DATE + '.jsonl'), true)
  })

  it('skips a journal that vanishes at open and returns the remaining days', async (t) => {
    const journalDir = setupTwoDays(t)
    const storage = {
      readdir: fs.promises.readdir,
      stat: fs.promises.stat,
      open: (file, flags) => {
        if (file.endsWith(DATE + '.jsonl')) return Promise.reject(Object.assign(new Error('gone'), { code: 'ENOENT' }))
        return fs.promises.open(file, flags)
      },
    }
    const read = createScorecardJournalReader(journalDir, storage)
    const result = await read(...range, 'coinbase')
    assert.deepEqual(JSON.parse(JSON.stringify(result)), expectedFor(dayRows('kept')))
    assert.equal(read.cachedDayRecords().has(DATE + '.jsonl'), false)
    assert.equal(read.cachedDayRecords().has(NEXT_DATE + '.jsonl'), true)
  })

  it('still propagates non-ENOENT errors from stat and open', async (t) => {
    const journalDir = setupTwoDays(t)
    const eacces = Object.assign(new Error('denied'), { code: 'EACCES' })
    const openDenied = createScorecardJournalReader(journalDir, {
      readdir: fs.promises.readdir,
      stat: fs.promises.stat,
      open: (file, flags) => (file.endsWith(DATE + '.jsonl') ? Promise.reject(eacces) : fs.promises.open(file, flags)),
    })
    await assert.rejects(openDenied(...range, 'coinbase'), { code: 'EACCES' })

    const eio = Object.assign(new Error('io'), { code: 'EIO' })
    // stat runs only for a cached day, so the first read caches it and the second hits the failing stat.
    const statFails = createScorecardJournalReader(journalDir, {
      readdir: fs.promises.readdir,
      stat: (file) => (file.endsWith(DATE + '.jsonl') ? Promise.reject(eio) : fs.promises.stat(file)),
      open: fs.promises.open,
    })
    await statFails(...range, 'coinbase')
    await assert.rejects(statFails(...range, 'coinbase'), { code: 'EIO' })
  })
})
