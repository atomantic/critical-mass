// @ts-check
/**
 * Switching UpDown's price source archives the paper history built on the old
 * venue and starts it fresh on the new one, in-process. The operator's position,
 * contract, trade log and app quotes are theirs and stay untouched.
 */
const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { createUpDownService } = require('../src/updown/updown-service')
const { createPriceSources } = require('../src/updown/price-source')
const { createScorecard, JOURNAL_WRITE_LABEL } = require('../src/updown/scorecard')
const { trackPendingWrite } = require('../src/storage/pending-writes')
const { createAsyncJsonWriter } = require('../src/storage/async-json-writer')
const { archiveAndReset, readLastArchive } = require('../src/updown/source-switch')
const { readJSON, writeJSON } = require('../src/shared-utils')

const T0 = Date.UTC(2026, 0, 1)
const ARCHIVE_NAME = 'source-coinbase-2026-01-01T00-00-00-000Z'
const candle = (timestamp, close) => ({ timestamp, open: close, high: close, low: close, close, volume: 1 })
// A cleanup hook that throws skips the hooks after it, so a failed removal is ignored:
// the test wrapper deletes its whole temp root at the end of every run.
const removeDir = (dir) => {
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }) } catch {}
}
const tempDir = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'updown-source-switch-'))
  t.after(() => removeDir(dir))
  return dir
}
const jsonl = (records) => records.map(r => JSON.stringify(r)).join('\n') + '\n'
const readTree = (dir) => fs.readdirSync(dir, { recursive: true, encoding: 'utf8' }).sort()

const sections = {
  signalHistory: [{ type: 'BUY', action: 'OPEN', filled: true, score: 30, confidence: 0.5, timestamp: T0 - 60_000, price: 100 }],
  stability: { publishedType: 'BUY' },
  flushSetup: { armedAt: T0 - 120_000 },
  perpBook: { lots: [{ entryPrice: 100, ts: T0 - 60_000, contracts: 1 }], realizedPnl: 4.25, closedTrades: [], contractSizeBtc: 0.01 },
}

const prediction = (id, compositeDirection, extra = {}) => ({ type: 'prediction', id, ts: new Date(T0 - 3_600_000).toISOString(), price: 100, compositeDirection, ...extra })
const outcome = (predictionId, window, compositeCorrect, extra = {}) => ({
  type: 'outcome', predictionId, window, ts: new Date(T0 - 60_000).toISOString(), compositeDirection: 'up', compositeCorrect, ...extra,
})

/** A scorecard directory shaped like the live one: day files plus backfill dotfiles. */
const seedScorecard = (scorecardDir, records = [prediction('p1', 'up'), outcome('p1', '1m', true)]) => {
  fs.mkdirSync(path.join(scorecardDir, '.backfill-backup-2025-12-31'), { recursive: true })
  fs.writeFileSync(path.join(scorecardDir, '2025-12-31.jsonl'), jsonl(records))
  fs.writeFileSync(path.join(scorecardDir, '.backfill-2025-12-31.json'), '{"done":true}\n')
  fs.writeFileSync(path.join(scorecardDir, '.backfill-backup-2025-12-31', '2025-12-31.jsonl'), jsonl(records.slice(0, 1)))
}

describe('archiveAndReset', () => {
  it('archive holds scorecard files, dotfiles, state sections and summary', async t => {
    const DATA_DIR = tempDir(t)
    const scorecardDir = path.join(DATA_DIR, 'updown', 'scorecard')
    seedScorecard(scorecardDir)
    const before = readTree(scorecardDir)
    const dayBytes = fs.readFileSync(path.join(scorecardDir, '2025-12-31.jsonl'))

    const { archiveDir, summary } = await archiveAndReset({ from: 'coinbase', to: 'cryptocom', DATA_DIR, state: sections, scorecardDir, now: T0 })

    assert.equal(archiveDir, path.join(DATA_DIR, 'updown', 'archive', ARCHIVE_NAME))
    assert.deepEqual(readTree(path.join(archiveDir, 'scorecard')), before, 'every file and dotfile moved')
    assert.deepEqual(fs.readFileSync(path.join(archiveDir, 'scorecard', '2025-12-31.jsonl')), dayBytes)
    assert.deepEqual(fs.readdirSync(scorecardDir), [], 'an empty scorecard directory')
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(archiveDir, 'state-sections.json'), 'utf8')), sections)
    const saved = JSON.parse(fs.readFileSync(path.join(archiveDir, 'summary.json'), 'utf8'))
    assert.deepEqual(saved, summary)
    assert.deepEqual(Object.keys(saved).sort(), ['archivedAt', 'from', 'hitRate', 'outcomes', 'perpRealizedPnl', 'predictions', 'to'])
    assert.equal(saved.from, 'coinbase')
    assert.equal(saved.to, 'cryptocom')
    assert.equal(saved.archivedAt, T0)
    assert.deepEqual(readLastArchive(DATA_DIR), saved)
  })

  it('recreates a missing scorecard directory', async t => {
    const DATA_DIR = tempDir(t)
    const scorecardDir = path.join(DATA_DIR, 'updown', 'scorecard')
    const { summary } = await archiveAndReset({ from: 'coinbase', to: 'cryptocom', DATA_DIR, state: sections, scorecardDir, now: T0 })
    assert.equal(summary.predictions, 0)
    assert.deepEqual(fs.readdirSync(scorecardDir), [])
  })

  it('summary counts and hit rates from fixture journal', async t => {
    const DATA_DIR = tempDir(t)
    const scorecardDir = path.join(DATA_DIR, 'updown', 'scorecard')
    fs.mkdirSync(scorecardDir, { recursive: true })
    fs.writeFileSync(path.join(scorecardDir, '2025-12-30.jsonl'), jsonl([
      prediction('p1', 'up'),
      prediction('p2', 'up', { priceSource: 'coinbase' }),
      prediction('p3', 'up'),
      prediction('n1', 'neutral'),
      outcome('p1', '1m', true),
      outcome('p2', '1m', false),
      outcome('p1', '5m', true),
      outcome('p1', '1h', false),
      outcome('n1', '1m', null, { compositeDirection: 'neutral', trainingOnly: true }),
      outcome('n1', '5m', null, { compositeDirection: 'neutral', baselineOnly: true }),
    ]))
    fs.writeFileSync(path.join(scorecardDir, '2025-12-31.jsonl'), [
      outcome('p1', '1m', true), // a duplicate of the day before: counted once
      prediction('c1', 'up', { priceSource: 'cryptocom' }), // another venue's record: never in this tally
      outcome('c1', '5m', false, { priceSource: 'cryptocom' }),
      { type: 'perp_fill', ts: new Date(T0).toISOString() },
      'not json',
    ].map(r => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n'))

    const { summary } = await archiveAndReset({ from: 'coinbase', to: 'cryptocom', DATA_DIR, state: sections, scorecardDir, now: T0 })

    assert.equal(summary.predictions, 3, 'scored (up) predictions; neutrals are skips')
    assert.equal(summary.outcomes, 4, 'scored outcomes, deduped, no training-only rows')
    assert.deepEqual(summary.hitRate, { '1m': 50, '5m': 100, '15m': null, '1h': 0 })
    assert.equal(summary.perpRealizedPnl, 4.25, 'from the archived perp book')
  })

  it('archive write failure leaves state and scorecard intact', async t => {
    const DATA_DIR = tempDir(t)
    const scorecardDir = path.join(DATA_DIR, 'updown', 'scorecard')
    seedScorecard(scorecardDir)
    const before = readTree(scorecardDir)
    const writeFile = (file, data) => {
      if (path.basename(file) === 'summary.json') throw new Error('disk full')
      fs.writeFileSync(file, data)
    }
    await assert.rejects(
      archiveAndReset({ from: 'coinbase', to: 'cryptocom', DATA_DIR, state: sections, scorecardDir, now: T0, writeFile }),
      /disk full/,
    )
    assert.deepEqual(readTree(scorecardDir), before, 'nothing deleted')
    assert.equal(fs.existsSync(path.join(DATA_DIR, 'updown', 'archive', ARCHIVE_NAME, 'summary.json')), false)
    assert.equal(readLastArchive(DATA_DIR), null, 'an incomplete archive is never the last one')
  })

  it('a failed move puts the moved entries back and throws', async t => {
    const DATA_DIR = tempDir(t)
    const scorecardDir = path.join(DATA_DIR, 'updown', 'scorecard')
    seedScorecard(scorecardDir)
    const before = readTree(scorecardDir)
    const contents = before.map(name => [name, fs.statSync(path.join(scorecardDir, name)).isFile() ? fs.readFileSync(path.join(scorecardDir, name), 'utf8') : null])
    const moves = []
    const rename = (from, to) => {
      moves.push([from, to])
      if (moves.length === 3) throw Object.assign(new Error('EXDEV: cross-device link not permitted'), { code: 'EXDEV' })
      fs.renameSync(from, to)
    }
    await assert.rejects(
      archiveAndReset({ from: 'coinbase', to: 'cryptocom', DATA_DIR, state: sections, scorecardDir, now: T0, rename }),
      /EXDEV/,
    )
    assert.equal(moves.length, 3 + 2, 'the two moved entries came back')
    assert.deepEqual(readTree(scorecardDir), before, 'every entry is back')
    for (const [name, text] of contents) {
      if (text !== null) assert.equal(fs.readFileSync(path.join(scorecardDir, name), 'utf8'), text, name)
    }
    assert.equal(fs.existsSync(path.join(DATA_DIR, 'updown', 'archive', ARCHIVE_NAME)), false, 'the incomplete archive is removed')
    assert.equal(readLastArchive(DATA_DIR), null)
  })

  it('archives a lock directory an older build left, with everything else', async t => {
    const DATA_DIR = tempDir(t)
    const scorecardDir = path.join(DATA_DIR, 'updown', 'scorecard')
    seedScorecard(scorecardDir)
    fs.mkdirSync(path.join(scorecardDir, '.maintenance-lock'))
    fs.writeFileSync(path.join(scorecardDir, '.maintenance-lock', `${process.pid}-old`), '{}')
    const before = readTree(scorecardDir)
    const { archiveDir } = await archiveAndReset({ from: 'coinbase', to: 'cryptocom', DATA_DIR, state: sections, scorecardDir, now: T0 })
    assert.deepEqual(readTree(path.join(archiveDir, 'scorecard')), before)
    assert.deepEqual(fs.readdirSync(scorecardDir), [])
  })

  it('moves entries rather than copying them', async t => {
    const DATA_DIR = tempDir(t)
    const scorecardDir = path.join(DATA_DIR, 'updown', 'scorecard')
    seedScorecard(scorecardDir)
    const inode = fs.statSync(path.join(scorecardDir, '2025-12-31.jsonl')).ino
    const { archiveDir } = await archiveAndReset({ from: 'coinbase', to: 'cryptocom', DATA_DIR, state: sections, scorecardDir, now: T0 })
    assert.equal(fs.statSync(path.join(archiveDir, 'scorecard', '2025-12-31.jsonl')).ino, inode)
  })

  it('streams scorecard jsonl files via createReadStream instead of buffering with readFileSync', async t => {
    const DATA_DIR = tempDir(t)
    const scorecardDir = path.join(DATA_DIR, 'updown', 'scorecard')
    seedScorecard(scorecardDir, [
      prediction('p1', 'up'),
      prediction('p2', 'down'),
      outcome('p1', '1m', true),
      outcome('p1', 'contract', null, { contractOutcome: 'win' }),
    ])
    const realReadFileSync = fs.readFileSync
    const readStreamSpy = t.mock.method(fs, 'createReadStream')
    t.mock.method(fs, 'readFileSync', /** @type {typeof fs.readFileSync} */ ((file, options) => {
      if (String(file).endsWith('.jsonl')) assert.fail(`unexpected sync read of ${file}`)
      return realReadFileSync(file, options)
    }))

    const { summary } = await archiveAndReset({ from: 'coinbase', to: 'cryptocom', DATA_DIR, state: sections, scorecardDir, now: T0 })

    assert.equal(readStreamSpy.mock.callCount(), 1)
    assert.equal(summary.predictions, 1)
    assert.equal(summary.outcomes, 2)
    assert.deepEqual(summary.hitRate, { '1m': 100, '5m': null, '15m': null, '1h': null })
  })
})

describe('scorecard.resetHistory', () => {
  it('clears the hydrated history', async t => {
    /** @type {any} */
    let scorecard = null
    // Registered before tempDir so the scorecard stops before its directory is removed.
    t.after(() => scorecard?.stop())
    const scorecardDir = tempDir(t)
    const settled = Array.from({ length: 12 }, (_, i) => outcome(`p${i}`, '1m', true))
    fs.writeFileSync(path.join(scorecardDir, '2025-12-31.jsonl'), jsonl([prediction('p0', 'up'), ...settled]))
    scorecard = createScorecard({
      io: { to: () => ({ emit: () => {} }) },
      lastPriceFn: () => null,
      contractFn: () => null,
      scorecardDir,
      journalWriter: async () => {},
    })
    await scorecard.start(() => null)
    const hydrated = scorecard.getMetrics()
    assert.equal(hydrated.totalPredictions, 1)
    assert.ok(hydrated.byWindow['1m'].total > 0)

    scorecard.resetHistory()

    const reset = scorecard.getMetrics()
    assert.equal(reset.totalPredictions, 0)
    assert.equal(reset.totalSkipped, 0)
    assert.equal(reset.totalEvaluated, 0)
    assert.equal(reset.byWindow['1m'].total, 0)
  })
})

/**
 * A service over real temp files: state, scorecard, trades and quotes.
 * @param {import('node:test').TestContext} t
 * @param {{setting?: string, state?: object, cryptocomCandles?: ReturnType<typeof candle>[],
 *   isMaintenanceActive?: () => boolean, journalDrainMs?: number,
 *   asyncJsonWriter?: ReturnType<typeof createAsyncJsonWriter>, writeState?: typeof writeJSON, upDipBooks?: object, saveSetting?: (name: string) => void}} [options]
 */
const harness = (t, { setting = 'coinbase', state, cryptocomCandles = [candle(T0 - 60_000, 200)], isMaintenanceActive, journalDrainMs, asyncJsonWriter, writeState = writeJSON, upDipBooks = {}, saveSetting = () => {} } = {}) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: T0 })
  const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'updown-source-switch-'))
  /** @type {any} */
  let service = null
  // One hook: stop (which saves) before the directory is removed.
  t.after(async () => {
    try { await service?.stop() } finally { removeDir(DATA_DIR) }
  })
  const scorecardDir = path.join(DATA_DIR, 'updown', 'scorecard')
  const statePath = path.join(DATA_DIR, 'updown-state.json')
  const tradesPath = path.join(DATA_DIR, 'updown-trades.json')
  const quotesPath = path.join(DATA_DIR, 'updown', 'app-quotes.json')
  seedScorecard(scorecardDir)
  fs.writeFileSync(tradesPath, JSON.stringify({ trades: [{ id: 1, pnl: 12.5, priceSource: 'coinbase' }], nextId: 2 }))
  fs.writeFileSync(quotesPath, JSON.stringify({ quotes: [{ range: 2000, halfSpread: 49 }] }))
  if (state !== undefined) fs.writeFileSync(statePath, JSON.stringify(state, null, 2))

  const calls = { resetHistory: 0, scorecardStart: 0, emitted: [] }
  let selected = setting
  const engine = () => {
    let stability = {}
    let flush = {}
    return {
      computeSignals: () => ({ type: 'BUY', score: 30, confidence: 0.5, timestamp: Date.now(), timeframes: {}, trendGate: { open: true } }),
      getStabilityState: () => stability,
      setStabilityState: (s) => { stability = s },
      getFlushSetupState: () => flush,
      setFlushSetupState: (s) => { flush = s },
    }
  }
  service = createUpDownService({ to: () => ({ emit: (event, data) => calls.emitted.push([event, data]) }) }, {
    readJSON,
    writeJSON: writeState,
    asyncJsonWriter,
    DATA_DIR,
    scorecardDir,
    priceSources: createPriceSources({
      candleCache: { getCandles: (exchange, tf) => (exchange === 'coinbase' && tf === '1m' ? [candle(T0 - 60_000, 100)] : []), isSeeded: () => true },
      cryptocomCandles: {
        getCandles: (tf) => (tf === '1m' ? cryptocomCandles : []),
        isSeeded: () => true,
        isSubstituteLatest: () => false,
        getStatus: () => ({ substitutesLastHour: 0 }),
      },
    }),
    getPriceSource: () => selected,
    setPriceSource: (name) => { saveSetting(name); selected = name },
    isMaintenanceActive,
    journalDrainMs,
    upDipBooks: () => upDipBooks,
    createSignalEngine: engine,
    createScorecard: () => ({
      start: () => { calls.scorecardStart++; return Promise.resolve() },
      stop: () => {},
      resetHistory: () => { calls.resetHistory++ },
      getMetrics: () => ({ byWindow: {} }),
      observePrice: () => {},
      recordPrediction: () => {},
      recordPerpFill: () => {},
    }),
  })
  return {
    service,
    DATA_DIR,
    scorecardDir,
    statePath,
    tradesPath,
    quotesPath,
    calls,
    setting: () => selected,
    select: (name) => { selected = name },
    saved: () => JSON.parse(fs.readFileSync(statePath, 'utf8')),
  }
}

const coinbaseState = {
  formatVersion: 2,
  priceSource: 'coinbase',
  contract: { expiry: T0 + 3_600_000, target: 120, stop: 90, range: 5, direction: 'up', version: 3 },
  position: { entryPrice: 100, contracts: 2, direction: 'up', entryTime: T0 - 60_000 },
  ...sections,
}

/** A real async writer over a disk that can be made to fail. */
const failingWriter = () => {
  const disk = { full: false }
  const writer = createAsyncJsonWriter({
    writePayload: async (file, payload) => {
      if (disk.full) throw new Error('ENOSPC')
      fs.writeFileSync(file, payload)
    },
  })
  /** Let the queued save settle without flush(), which would consume its error. */
  const settle = async (file) => { while (writer.isPending(file)) await new Promise(setImmediate) }
  return { disk, writer, settle }
}

describe('switchPriceSource', () => {
  /** A running service whose last save, of a contract edit, failed. */
  const afterFailedSave = async (t, options = {}) => {
    const { disk, writer, settle } = failingWriter()
    const h = harness(t, { state: coinbaseState, asyncJsonWriter: writer, ...options })
    await h.service.start()
    disk.full = true
    h.service.setContract({ target: 123 })
    await settle(h.statePath)
    assert.equal(h.saved().contract.target, 120, 'the edit is only in memory')
    return { h, disk }
  }

  it('succeeds after one failed state save once the disk recovers', async t => {
    const { h, disk } = await afterFailedSave(t)
    disk.full = false

    await h.service.switchPriceSource('cryptocom')

    assert.equal(h.service.getStatus().running, true)
    assert.equal(h.service.getStatus().priceSource, 'cryptocom')
    assert.equal(h.saved().contract.target, 123)
  })

  it('refuses with nothing stopped or cleared while saves still fail', async t => {
    const { h, disk } = await afterFailedSave(t)
    const before = h.service.getStatus()

    await assert.rejects(h.service.switchPriceSource('cryptocom'), /ENOSPC/)

    const status = h.service.getStatus()
    assert.equal(status.running, true)
    assert.equal(status.priceSource, 'coinbase')
    assert.equal(h.setting(), 'coinbase')
    assert.deepEqual(status.contract, before.contract)
    assert.deepEqual(status.position, before.position)
    assert.deepEqual(status.perp, before.perp)
    assert.equal(h.service.isSwitching(), false)
    assert.equal(h.calls.scorecardStart, 1, 'never stopped')
    disk.full = false
  })

  it('restarts the old source with the latest state when the setting cannot be saved', async t => {
    const { h, disk } = await afterFailedSave(t, { saveSetting: () => { throw new Error('config is read-only') } })
    disk.full = false

    await assert.rejects(h.service.switchPriceSource('cryptocom'), /config is read-only/)

    const status = h.service.getStatus()
    assert.equal(status.running, true)
    assert.equal(status.priceSource, 'coinbase')
    assert.equal(status.contract.target, 123)
  })

  it('switch clears paper sections and keeps position, contract, trades and quotes', async t => {
    const h = harness(t, { state: coinbaseState, cryptocomCandles: [] })
    const trades = fs.readFileSync(h.tradesPath)
    const quotes = fs.readFileSync(h.quotesPath)
    await h.service.start()
    h.service.handlePriceTick(101, Date.now(), 'coinbase')
    assert.equal(h.service.getStatus().lastPrice, 101)

    const { archiveDir, summary } = await h.service.switchPriceSource('cryptocom')

    assert.equal(archiveDir, path.join(h.DATA_DIR, 'updown', 'archive', ARCHIVE_NAME))
    assert.equal(summary.from, 'coinbase')
    assert.equal(summary.perpRealizedPnl, 4.25)
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(archiveDir, 'state-sections.json'), 'utf8')).signalHistory.map(s => s.type), ['BUY'])
    assert.equal(h.setting(), 'cryptocom', 'the setting is saved')

    const saved = h.saved()
    assert.equal(saved.priceSource, 'cryptocom')
    assert.deepEqual(saved.signalHistory, [])
    assert.deepEqual(saved.stability, {})
    assert.deepEqual(saved.flushSetup, {})
    assert.deepEqual(saved.perpBook.lots, [])
    assert.equal(saved.perpBook.realizedPnl, 0)
    assert.deepEqual(saved.contract, coinbaseState.contract, 'contract kept')
    assert.deepEqual(saved.position, coinbaseState.position, 'position kept')
    assert.deepEqual(fs.readFileSync(h.tradesPath), trades, 'trade log untouched')
    assert.deepEqual(fs.readFileSync(h.quotesPath), quotes, 'app quotes untouched')
    assert.deepEqual(fs.readdirSync(h.scorecardDir), [])

    const status = h.service.getStatus()
    assert.equal(status.running, true, 'restarted in-process')
    assert.equal(status.priceSource, 'cryptocom')
    assert.equal(status.stateSource, 'cryptocom')
    assert.equal(status.pauseReason, 'stale-price')
    assert.equal(status.lastKnownPrice, null, 'the old venue price is not shown under the new source')
    assert.deepEqual(status.signalHistory, [])
    assert.equal(status.perp.realizedPnl, 0)
    assert.equal(h.calls.scorecardStart, 2)
    assert.deepEqual(h.calls.emitted.filter(([event]) => event === 'updown:changed'), [['updown:changed', { field: 'priceSource' }]])

    // The new source cycles: a cryptocom tick drives the price, a coinbase one does not.
    h.service.handlePriceTick(202, Date.now(), 'cryptocom')
    h.service.handlePriceTick(99, Date.now(), 'coinbase')
    assert.equal(h.service.getStatus().lastPrice, 202)
    assert.equal(h.service.getStatus().pauseReason, null)
  })

  it('resets the scorecard history', async t => {
    const h = harness(t, { state: coinbaseState })
    await h.service.start()
    await h.service.switchPriceSource('cryptocom')
    assert.equal(h.calls.resetHistory, 1)
  })

  it('switch refuses while a journal append is still running', async t => {
    const h = harness(t, { state: coinbaseState, journalDrainMs: 20 })
    await h.service.start()
    /** @type {PromiseWithResolvers<void>} */
    const { promise: appendGate, resolve: finishAppend } = Promise.withResolvers()
    const append = trackPendingWrite(JOURNAL_WRITE_LABEL, () => appendGate)
    t.after(async () => { finishAppend(); await append })
    const before = readTree(h.scorecardDir)

    await assert.rejects(h.service.switchPriceSource('cryptocom'), { code: 'UPDOWN_SWITCH_BUSY', message: /journal writes/ })

    assert.deepEqual(readTree(h.scorecardDir), before, 'nothing archived or cleared')
    assert.equal(fs.existsSync(path.join(h.DATA_DIR, 'updown', 'archive')), false)
    assert.equal(h.setting(), 'coinbase')
    const status = h.service.getStatus()
    assert.equal(status.running, true, 'restarted on the old source')
    assert.equal(status.priceSource, 'coinbase')
    assert.deepEqual(status.signalHistory.map(s => s.type), ['BUY'])
    assert.equal(status.perp.realizedPnl, 4.25)
    assert.equal(h.saved().priceSource, 'coinbase')
    assert.equal(h.saved().perpBook.realizedPnl, 4.25)
    assert.equal(h.calls.resetHistory, 0)
  })

  it('switch refuses while a gateway backup or restore is running', async t => {
    let maintenance = true
    const h = harness(t, { state: coinbaseState, isMaintenanceActive: () => maintenance })
    await h.service.start()
    const before = readTree(h.scorecardDir)
    await assert.rejects(h.service.switchPriceSource('cryptocom'), { code: 'UPDOWN_MAINTENANCE', message: /backup or restore/ })
    assert.deepEqual(readTree(h.scorecardDir), before, 'nothing archived')
    assert.equal(fs.existsSync(path.join(h.DATA_DIR, 'updown', 'archive')), false)
    assert.equal(h.setting(), 'coinbase')
    assert.equal(h.service.getStatus().running, true, 'never stopped')
    assert.equal(h.calls.scorecardStart, 1)
    maintenance = false
    await h.service.switchPriceSource('cryptocom')
    assert.equal(h.setting(), 'cryptocom')
  })

  it('archive write failure leaves state and scorecard intact', async t => {
    const h = harness(t, { state: coinbaseState })
    await h.service.start()
    fs.writeFileSync(path.join(h.DATA_DIR, 'updown', 'archive'), 'a file where the archive directory goes')
    const before = readTree(h.scorecardDir)

    await assert.rejects(h.service.switchPriceSource('cryptocom'), /ENOTDIR|EEXIST/)

    assert.deepEqual(readTree(h.scorecardDir), before)
    assert.equal(h.setting(), 'coinbase')
    const status = h.service.getStatus()
    assert.equal(status.running, true)
    assert.equal(status.priceSource, 'coinbase')
    assert.equal(status.stateSource, 'coinbase')
    assert.deepEqual(status.signalHistory.map(s => s.type), ['BUY'])
    assert.equal(h.saved().perpBook.realizedPnl, 4.25)
    assert.equal(h.calls.resetHistory, 0)
    assert.equal(h.calls.emitted.some(([event]) => event === 'updown:changed'), false)
  })

  it('a state save failure after the setting is saved still restarts the cycle on the new source', async t => {
    const h = harness(t, {
      state: coinbaseState,
      writeState: (file, data) => {
        if (data?.priceSource === 'cryptocom' && file.endsWith('updown-state.json') && !h.allowSave) throw new Error('disk full')
        return writeJSON(file, data)
      },
    })
    await h.service.start()

    await assert.rejects(h.service.switchPriceSource('cryptocom'), /now prices from cryptocom, but its state could not be saved: disk full/)

    assert.equal(h.setting(), 'cryptocom')
    const status = h.service.getStatus()
    assert.equal(status.running, true, 'UpDown is not left stopped')
    assert.equal(status.priceSource, 'cryptocom')
    h.allowSave = true
  })

  it('switch from mismatch archives under the stamped source', async t => {
    const h = harness(t, { setting: 'cryptocom', state: coinbaseState })
    await h.service.start()
    assert.equal(h.service.getStatus().pauseReason, 'source-mismatch')
    assert.equal(h.calls.scorecardStart, 0)

    const { archiveDir, summary } = await h.service.switchPriceSource('cryptocom')

    assert.equal(path.basename(archiveDir), ARCHIVE_NAME)
    assert.equal(summary.from, 'coinbase')
    assert.equal(summary.to, 'cryptocom')
    assert.equal(summary.perpRealizedPnl, 4.25, 'the stamped book')
    const status = h.service.getStatus()
    assert.equal(status.stateSource, 'cryptocom')
    assert.equal(status.priceSource, 'cryptocom')
    assert.notEqual(status.pauseReason, 'source-mismatch')
    assert.equal(h.calls.scorecardStart, 1, 'the sampler runs now')
    assert.equal(h.saved().priceSource, 'cryptocom')
    assert.deepEqual(h.saved().position, coinbaseState.position)
    // Edits work again once the hold is resolved.
    h.service.setPosition({ entryPrice: 200, contracts: 1, direction: 'up' })
    assert.equal(h.saved().position.entryPrice, 200)
  })

  it('a mismatch resolved back to the stamped source archives nothing', async t => {
    const h = harness(t, { setting: 'cryptocom', state: coinbaseState })
    await h.service.start()
    const heldResets = h.calls.resetHistory // the held start drops the unhydrated scorecard
    const result = await h.service.switchPriceSource('coinbase')
    assert.deepEqual(result, { archiveDir: null, summary: null })
    assert.equal(h.setting(), 'coinbase')
    assert.equal(fs.existsSync(path.join(h.DATA_DIR, 'updown', 'archive')), false)
    const status = h.service.getStatus()
    assert.equal(status.priceSource, 'coinbase')
    assert.equal(status.pauseReason, 'stale-price')
    assert.deepEqual(status.signalHistory.map(s => s.type), ['BUY'], 'history kept')
    assert.equal(h.calls.resetHistory, heldResets, 'the switch itself resets nothing')
  })

  it('refuses the same source and an unknown one', async t => {
    const h = harness(t, { state: coinbaseState })
    await h.service.start()
    await assert.rejects(h.service.switchPriceSource('coinbase'), { code: 'UPDOWN_SAME_SOURCE' })
    await assert.rejects(h.service.switchPriceSource('kraken'), { code: 'UPDOWN_UNKNOWN_SOURCE' })
    assert.equal(fs.existsSync(path.join(h.DATA_DIR, 'updown', 'archive')), false)
    assert.equal(h.service.getStatus().running, true)
  })

  it('a switch owns the lifecycle until it finishes', async t => {
    const h = harness(t, { state: coinbaseState })
    await h.service.start()
    const switching = h.service.switchPriceSource('cryptocom')
    await assert.rejects(h.service.start(), { code: 'UPDOWN_SWITCH_BUSY' })
    await assert.rejects(h.service.switchPriceSource('cryptocom'), { code: 'UPDOWN_SWITCH_BUSY' })
    await switching
    assert.equal(h.service.getStatus().running, true)
    assert.equal(h.service.getStatus().priceSource, 'cryptocom')
    assert.equal(h.calls.scorecardStart, 2, 'restarted once, by the switch')
  })

  it('edits refused while held carry UPDOWN_HELD', async t => {
    const h = harness(t, { setting: 'cryptocom', state: coinbaseState })
    await h.service.start()
    for (const edit of [
      () => h.service.setContract({ expiry: null }),
      () => h.service.setPosition({ entryPrice: 1, contracts: 1, direction: 'up' }),
      () => h.service.clearPosition(),
    ]) {
      assert.throws(edit, { code: 'UPDOWN_HELD', message: /paused/ })
    }
  })

  it('a start on another source drops the old venue price', async t => {
    const h = harness(t, { cryptocomCandles: [] })
    await h.service.start()
    h.service.handlePriceTick(101, Date.now(), 'coinbase')
    h.service.stop()
    assert.equal(h.service.getStatus().lastKnownPrice, 101)
    fs.rmSync(h.statePath) // no stamp, so the new setting is not a mismatch
    h.select('cryptocom')
    await h.service.start()
    const status = h.service.getStatus()
    assert.equal(status.priceSource, 'cryptocom')
    assert.equal(status.lastKnownPrice, null)
    assert.equal(status.lastTickAt, null)
  })
})

describe('resetPaperBook', () => {
  const archives = (h) => {
    const dir = path.join(h.DATA_DIR, 'updown', 'archive')
    return fs.existsSync(dir) ? fs.readdirSync(dir) : []
  }

  it('archives the perp book, empties it and keeps position, contract and trades', async t => {
    const h = harness(t, { state: coinbaseState })
    await h.service.start()
    const trades = fs.readFileSync(h.tradesPath)

    const { archivePath, summary } = h.service.resetPaperBook('perp')

    assert.equal(path.basename(archivePath), 'perp-2026-01-01T00-00-00-000Z.json')
    assert.equal(summary.realizedPnl, 4.25)
    const archived = JSON.parse(fs.readFileSync(archivePath, 'utf8'))
    assert.equal(archived.state.realizedPnl, 4.25)
    assert.equal(archived.state.lots.length, 1)
    const saved = h.saved()
    assert.deepEqual(saved.perpBook.lots, [])
    assert.equal(saved.perpBook.realizedPnl, 0)
    assert.deepEqual(saved.position, coinbaseState.position)
    assert.deepEqual(saved.contract, coinbaseState.contract)
    assert.deepEqual(fs.readFileSync(h.tradesPath), trades)
    assert.equal(h.service.getStatus().running, true, 'no restart')
  })

  it('refuses a source switch while a perp reset flushes the shared state file', async t => {
    const h = harness(t, { state: coinbaseState, asyncJsonWriter: createAsyncJsonWriter() })
    await h.service.start()
    h.service.setContract({ target: 123 })
    const reset = h.service.resetPaperBook('perp')
    await assert.rejects(h.service.switchPriceSource('cryptocom'), { code: 'UPDOWN_RESET_BUSY' })
    const { summary } = await reset
    assert.equal(summary.realizedPnl, 4.25)
    assert.deepEqual(archives(h), ['perp-2026-01-01T00-00-00-000Z.json'])
    assert.equal(h.saved().contract.target, 123)
  })

  it('holds the reset reservation through async completion and releases it afterward', async t => {
    let rejectFirst
    let calls = 0
    const upDipBooks = { main: { reset: () => {
      calls++
      if (calls > 1) return { archivePath: '/a', summary: { book: 'main' } }
      const { promise, reject } = Promise.withResolvers()
      rejectFirst = reject
      return promise
    } } }
    const h = harness(t, { state: coinbaseState, upDipBooks })
    await h.service.start()
    const reset = h.service.resetPaperBook('main')
    assert.throws(() => h.service.resetPaperBook('main'), { code: 'UPDOWN_RESET_BUSY' })
    await assert.rejects(h.service.switchPriceSource('cryptocom'), { code: 'UPDOWN_RESET_BUSY' })
    rejectFirst(new Error('archive failed'))
    await assert.rejects(reset, /archive failed/)
    assert.deepEqual(await h.service.resetPaperBook('main'), { archivePath: '/a', summary: { book: 'main' } })
  })

  it('hands an Up-dip book to its own reset', async t => {
    const resets = []
    const upDipBooks = {
      main: { reset: ({ now }) => { resets.push(['main', now]); return { archivePath: '/a', summary: { book: 'up-dip-paper' } } } },
      shadow: { reset: () => { resets.push(['shadow']); return { archivePath: '/b', summary: {} } } },
      swing: { reset: () => { resets.push(['swing']); return { archivePath: '/c', summary: {} } } },
    }
    const h = harness(t, { state: coinbaseState, upDipBooks })
    await h.service.start()
    assert.deepEqual(h.service.resetPaperBook('main'), { archivePath: '/a', summary: { book: 'up-dip-paper' } })
    h.service.resetPaperBook('shadow')
    h.service.resetPaperBook('swing')
    assert.deepEqual(resets, [['main', T0], ['shadow'], ['swing']])
  })

  it('refuses an unknown book and one that is not running', async t => {
    const upDipBooks = {}
    const h = harness(t, { state: coinbaseState, upDipBooks })
    await h.service.start()
    assert.throws(() => h.service.resetPaperBook('spot'), { code: 'UPDOWN_UNKNOWN_BOOK' })
    assert.throws(() => h.service.resetPaperBook(undefined), { code: 'UPDOWN_UNKNOWN_BOOK' })
    assert.throws(() => h.service.resetPaperBook('main'), { code: 'UPDOWN_BOOK_UNAVAILABLE' })
    upDipBooks.main = { reset: () => ({ archivePath: '/a', summary: { book: 'main' } }) }
    assert.deepEqual(h.service.resetPaperBook('main'), { archivePath: '/a', summary: { book: 'main' } }, 'unavailable reset did not leave a reservation behind')
  })

  it('writes nothing under a backup or restore', async t => {
    let maintenance = true
    let resets = 0
    const h = harness(t, { state: coinbaseState, isMaintenanceActive: () => maintenance, upDipBooks: { main: { reset: () => { resets++; return { archivePath: '', summary: {} } } } } })
    await h.service.start()
    const before = fs.readFileSync(h.statePath, 'utf8')
    for (const book of ['perp', 'main']) {
      assert.throws(() => h.service.resetPaperBook(book), { code: 'UPDOWN_MAINTENANCE' }, book)
    }
    assert.equal(resets, 0)
    assert.deepEqual(archives(h), [])
    assert.equal(fs.readFileSync(h.statePath, 'utf8'), before)
    maintenance = false
    h.service.resetPaperBook('perp')
    assert.equal(archives(h).length, 1)
  })

  it('writes nothing under a source hold', async t => {
    let resets = 0
    const h = harness(t, { setting: 'cryptocom', state: coinbaseState, upDipBooks: { main: { reset: () => { resets++; return { archivePath: '', summary: {} } } } } })
    await h.service.start()
    assert.equal(h.service.getStatus().pauseReason, 'source-mismatch')
    const before = fs.readFileSync(h.statePath, 'utf8')
    for (const book of ['perp', 'main']) {
      assert.throws(() => h.service.resetPaperBook(book), { code: 'UPDOWN_HELD' }, book)
    }
    assert.equal(resets, 0)
    assert.deepEqual(archives(h), [])
    assert.equal(fs.readFileSync(h.statePath, 'utf8'), before)
  })

  it('keeps the perp book when the archive cannot be written', async t => {
    const h = harness(t, { state: coinbaseState })
    await h.service.start()
    fs.writeFileSync(path.join(h.DATA_DIR, 'updown', 'archive'), 'a file where the archive directory goes')
    assert.throws(() => h.service.resetPaperBook('perp'))
    assert.equal(h.saved().perpBook.realizedPnl, 4.25)
    assert.equal(h.service.getStatus().perp.realizedPnl, 4.25)
  })
})

describe('UpDown config routes', () => {
  const setup = (t, service) => {
    const DATA_DIR = tempDir(t)
    const handlers = {}
    const reg = (m) => (route, h) => { handlers[`${m} ${route}`] = h }
    require('../src/updown').registerFeatureRoutes({ get: reg('GET'), put: reg('PUT'), patch: reg('PATCH'), post: reg('POST'), delete: reg('DELETE') }, {
      updownService: service,
      readJSON: () => ({ trades: [], nextId: 1 }), writeJSON: () => {}, DATA_DIR, io: { to: () => ({ emit: () => {} }) },
    })
    const call = async (key, body) => {
      const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this }, json(b) { this.body = b; return this } }
      await handlers[key]({ query: {}, params: {}, body }, res)
      return res
    }
    return { call, DATA_DIR }
  }
  const tagged = (message, code) => Object.assign(new Error(message), { code })

  it('PUT /api/updown/config validation and 409s', async t => {
    const switched = []
    let failure = null
    const service = {
      getStatus: () => ({ priceSource: 'coinbase', stateSource: 'coinbase' }),
      switchPriceSource: async (to) => {
        switched.push(to)
        if (failure) throw failure
        return { archiveDir: '/data/updown/archive/x', summary: { from: 'coinbase', to } }
      },
    }
    const { call } = setup(t, service)
    const put = (body) => call('PUT /api/updown/config', body)

    for (const body of [undefined, null, [], 'cryptocom', {}, { priceSource: 'cryptocom', extra: 1 }, { priceSource: 'kraken' }, { priceSource: 7 }]) {
      const res = await put(body)
      assert.equal(res.statusCode, 400, `400 for ${JSON.stringify(body)}`)
      assert.equal(res.body.success, false)
    }
    assert.deepEqual((await put({ priceSource: 'cryptocom', extra: 1 })).body.errors, ['extra: unknown field'])
    assert.deepEqual(switched, [], 'nothing reached the service')

    const ok = await put({ priceSource: 'cryptocom' })
    assert.equal(ok.statusCode, 200)
    assert.deepEqual(ok.body, { success: true, priceSource: 'cryptocom', archiveDir: '/data/updown/archive/x', summary: { from: 'coinbase', to: 'cryptocom' } })

    for (const [code, status] of /** @type {const} */ ([['UPDOWN_SAME_SOURCE', 409], ['UPDOWN_SWITCH_BUSY', 409], ['UPDOWN_HELD', 409], ['UPDOWN_MAINTENANCE', 409], ['UPDOWN_UNKNOWN_SOURCE', 400]])) {
      failure = tagged(`refused ${code}`, code)
      const res = await put({ priceSource: 'cryptocom' })
      assert.equal(res.statusCode, status, code)
      assert.equal(res.body.error, `refused ${code}`, 'the message is shown')
    }

    failure = new Error('EACCES writing summary.json')
    const broken = await put({ priceSource: 'cryptocom' })
    assert.equal(broken.statusCode, 500)
    assert.match(broken.body.error, /coinbase is still active/)
    assert.match(broken.body.error, /EACCES/)
  })

  it('GET /api/updown/config returns the source, the stamp and the last archive', async t => {
    const { call, DATA_DIR } = setup(t, { getStatus: () => ({ priceSource: 'cryptocom', stateSource: 'coinbase' }) })
    const empty = await call('GET /api/updown/config')
    assert.deepEqual(empty.body, { success: true, priceSource: 'cryptocom', stateSource: 'coinbase', lastArchive: null })

    const scorecardDir = path.join(DATA_DIR, 'updown', 'scorecard')
    await archiveAndReset({ from: 'coinbase', to: 'cryptocom', DATA_DIR, state: sections, scorecardDir, now: T0 })
    const { summary: newer } = await archiveAndReset({ from: 'cryptocom', to: 'coinbase', DATA_DIR, state: sections, scorecardDir, now: T0 + 1_000 })
    const res = await call('GET /api/updown/config')
    assert.deepEqual(res.body.lastArchive, newer)
  })

  it('rejects state edits and skips stop saves while a switch waits for the journal', async t => {
    const writeState = t.mock.fn(writeJSON)
    const h = harness(t, { state: coinbaseState, writeState })
    const { call } = setup(t, h.service)
    await h.service.start()
    /** @type {PromiseWithResolvers<void>} */
    const gate = Promise.withResolvers()
    const append = trackPendingWrite(JOURNAL_WRITE_LABEL, () => gate.promise)
    const switching = h.service.switchPriceSource('cryptocom')
    try {
      assert.equal(h.service.isSwitching(), true)
      for (const [key, body] of /** @type {const} */ ([
        ['PUT /api/updown/contract', { target: 150 }],
        ['PUT /api/updown/position', { entryPrice: 110, contracts: 1, direction: 'up' }],
        ['DELETE /api/updown/position', undefined],
        ['POST /api/updown/paper/reset', { book: 'perp' }],
      ])) {
        const res = await call(key, body)
        assert.equal(res.statusCode, 409, key)
        assert.equal(res.body.success, false)
        assert.equal(res.body.code, 'UPDOWN_SWITCH_BUSY')
        assert.match(res.body.error, /switch/)
      }
      assert.equal(writeState.mock.callCount(), 1, 'the switch saves once before it stops')
      await h.service.stop()
      assert.equal(writeState.mock.callCount(), 1, 'no old-source save from an outside stop')
    } finally {
      gate.resolve()
      await append
      const { summary } = await switching
      assert.equal(summary.perpRealizedPnl, 4.25)
    }
    assert.deepEqual(h.saved().position, coinbaseState.position)
    assert.deepEqual(h.saved().contract, coinbaseState.contract)
    assert.equal(h.saved().priceSource, 'cryptocom')
  })

  it('held contract and position edits answer 409 with the message', async t => {
    const held = () => { throw tagged('UpDown is paused (source-mismatch): ...', 'UPDOWN_HELD') }
    const { call } = setup(t, { setContract: held, setPosition: held, clearPosition: held })
    for (const [key, body] of /** @type {const} */ ([
      ['PUT /api/updown/contract', { target: 100, stop: 90, direction: 'up' }],
      ['PUT /api/updown/position', { entryPrice: 100, contracts: 1, direction: 'up' }],
      ['DELETE /api/updown/position', undefined],
    ])) {
      const res = await call(key, body)
      assert.equal(res.statusCode, 409, key)
      assert.deepEqual(res.body, { success: false, error: 'UpDown is paused (source-mismatch): ...' })
    }
  })

  it('POST /api/updown/paper/reset maps the service refusals', async t => {
    const seen = []
    let failure = null
    const { call } = setup(t, { resetPaperBook: (book) => {
      seen.push(book)
      if (failure) throw failure
      return { archivePath: '/data/updown/archive/perp-x.json', summary: { book } }
    } })
    const ok = await call('POST /api/updown/paper/reset', { book: 'perp' })
    assert.equal(ok.statusCode, 200)
    assert.deepEqual(ok.body, { success: true, archivePath: '/data/updown/archive/perp-x.json', summary: { book: 'perp' } })
    for (const [code, status] of /** @type {const} */ ([['UPDOWN_UNKNOWN_BOOK', 400], ['UPDOWN_HELD', 409], ['UPDOWN_MAINTENANCE', 409], ['UPDOWN_RESET_BUSY', 409]])) {
      failure = tagged('refused', code)
      const res = await call('POST /api/updown/paper/reset', { book: 'main' })
      assert.equal(res.statusCode, status, code)
      assert.deepEqual(res.body, { success: false, error: 'refused', code })
    }
    failure = new Error('disk full')
    await assert.rejects(call('POST /api/updown/paper/reset', { book: 'main' }), /disk full/)
    await call('POST /api/updown/paper/reset', undefined).catch(() => {})
    assert.equal(seen.at(-1), undefined)
  })

  it('other edit failures still throw', async t => {
    const { call } = setup(t, { clearPosition: () => { throw new Error('disk full') } })
    await assert.rejects(call('DELETE /api/updown/position'), /disk full/)
  })
})
