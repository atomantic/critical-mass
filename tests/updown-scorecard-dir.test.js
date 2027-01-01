// @ts-check
// The scorecard journal directory follows the injected DATA_DIR (#3815).
const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { APP_ROOT, DATA_DIR: GLOBAL_DATA_DIR, UPDOWN_DATA_DIR } = require('../src/config/paths')
const { SCORECARD_DIR, scorecardDirFor, createScorecard } = require('../src/updown/scorecard')
const { createUpDownService } = require('../src/updown/updown-service')
const { createFeature, registerFeatureRoutes } = require('../src/updown')

const TODAY = new Date().toISOString().slice(0, 10)
/** More day files than retention keeps, so a prune of the directory deletes some. */
const OLD_DAYS = Array.from({ length: 40 }, (_, i) => `${new Date(Date.UTC(2020, 0, 1 + i)).toISOString().slice(0, 10)}.jsonl`)

const tempDir = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'updown-scorecard-dir-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  return dir
}
const seed = (dir, predictions = 0) => {
  fs.mkdirSync(dir, { recursive: true })
  for (const name of OLD_DAYS) fs.writeFileSync(path.join(dir, name), '')
  const ts = new Date().toISOString()
  const records = Array.from({ length: predictions }, (_, i) => [
    { type: 'prediction', id: `p${i}`, ts, price: 100, compositeDirection: 'up' },
    { type: 'outcome', predictionId: `p${i}`, window: '1m', ts, compositeDirection: 'up', compositeCorrect: true },
  ]).flat()
  fs.writeFileSync(path.join(dir, `${TODAY}.jsonl`), records.map(r => `${JSON.stringify(r)}\n`).join(''))
}
const snapshot = (dir) => fs.readdirSync(dir).sort().map(name => [name, fs.readFileSync(path.join(dir, name), 'utf8')])

/** A sentinel journal in the process-global directory; the returned check proves nobody touched it. */
const sentinel = (t) => {
  assert.ok(path.relative(APP_ROOT, SCORECARD_DIR).startsWith('..'), 'only an isolated data root may be seeded')
  fs.rmSync(SCORECARD_DIR, { recursive: true, force: true })
  seed(SCORECARD_DIR, 3)
  t.after(() => fs.rmSync(SCORECARD_DIR, { recursive: true, force: true }))
  const before = snapshot(SCORECARD_DIR)
  return () => assert.deepEqual(snapshot(SCORECARD_DIR), before, 'global SCORECARD_DIR is untouched')
}

const analysis = async (register) => {
  /** @type {Record<string, Function>} */
  const handlers = {}
  const add = (method) => (route, ...chain) => { handlers[`${method} ${route}`] = chain[chain.length - 1] }
  register({ get: add('GET'), put: add('PUT'), patch: add('PATCH'), post: add('POST'), delete: add('DELETE') })
  const res = { body: null, status() { return this }, json(body) { this.body = body; return this } }
  await handlers['GET /api/updown/scorecard-analysis']({ query: { from: TODAY, to: TODAY }, params: {} }, res)
  return /** @type {any} */ (res.body)
}
const predictionCount = async (register) => (await analysis(register)).summary.predictions

const priceSources = /** @type {any} */ ({ get: (name) => ({ name, getCandles: () => [], getOverlayPrice: () => null, isSubstituteLatest: () => false, isSeeded: () => false, getStatus: () => ({}) }) })
const io = { to: () => ({ emit: () => {} }) }

const featureContext = (DATA_DIR, extra = {}) => {
  const noop = () => () => {}
  const btcFeed = { subscribeIndex: noop, subscribeTrades: noop, subscribeCoinbaseTrades: noop, getTradeCoverage: () => ({}), getCoinbaseMinute: () => null, getLatest: () => null }
  return createFeature({
    io, DATA_DIR, providers: {}, candleCache: { isSeeded: () => false, getCandles: () => [] },
    readJSON: () => null, writeJSON: () => {}, track: (p) => p, log: () => {}, onIpcEvent: () => {}, ...extra,
  }, new Map([['btc-feed', { service: btcFeed }]]))
}

const until = async (done) => {
  for (let i = 0; i < 400 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 5))
  assert.ok(done(), 'timed out')
}

describe('UpDown scorecard directory', () => {
  it('resolves the production DATA_DIR to the same path as before', () => {
    assert.equal(SCORECARD_DIR, path.join(UPDOWN_DATA_DIR, 'scorecard'))
    assert.equal(scorecardDirFor(GLOBAL_DATA_DIR), SCORECARD_DIR)
  })

  it('the service prunes, reads, writes and archives under the injected DATA_DIR', async (t) => {
    const untouched = sentinel(t)
    const DATA_DIR = tempDir(t)
    const dir = path.join(DATA_DIR, 'updown', 'scorecard')
    seed(dir, 1)
    let source = 'coinbase'
    /** @type {any} */
    let scorecard
    const service = createUpDownService(io, {
      DATA_DIR, readJSON: () => null, writeJSON: () => {}, priceSources,
      getPriceSource: () => source,
      setPriceSource: (name) => { source = name },
      createScorecard: (options) => (scorecard = createScorecard(options)),
    })
    t.after(() => service.stop())

    await service.start()
    assert.equal(fs.existsSync(path.join(dir, OLD_DAYS[0])), false, 'pruned')
    assert.equal(scorecard.getMetrics().totalPredictions, 1, 'hydrated')

    service.handlePriceTick(100, Date.now(), 'coinbase')
    scorecard.recordPrediction({ type: 'BUY', score: 30, confidence: 0.5, timeframes: {}, trendGate: { open: true } }, 'signal_change')
    await until(() => fs.readFileSync(path.join(dir, `${TODAY}.jsonl`), 'utf8').split('\n').length > 3)

    const { archiveDir } = await service.switchPriceSource('cryptocom')
    assert.equal(path.dirname(archiveDir), path.join(DATA_DIR, 'updown', 'archive'))
    assert.ok(fs.readdirSync(path.join(archiveDir, 'scorecard')).includes(`${TODAY}.jsonl`))
    untouched()
  })

  it('the routes read the journals under the injected DATA_DIR, or an explicit scorecardDir', async (t) => {
    const untouched = sentinel(t)
    const DATA_DIR = tempDir(t)
    const explicit = tempDir(t)
    seed(path.join(DATA_DIR, 'updown', 'scorecard'), 1)
    seed(explicit, 2)
    const register = (extra) => (app) => registerFeatureRoutes(app, { DATA_DIR, io, providers: {}, updownService: {}, writeJSON: () => {}, ...extra })

    assert.equal(await predictionCount(register({})), 1)
    assert.equal(await predictionCount(register({ scorecardDir: explicit })), 2)
    untouched()
  })

  for (const explicit of [false, true]) {
    it(`the feature's writer and reader share ${explicit ? 'an explicit scorecardDir' : 'the injected DATA_DIR'}`, async (t) => {
      const untouched = sentinel(t)
      const DATA_DIR = tempDir(t)
      const scorecardDir = explicit ? tempDir(t) : path.join(DATA_DIR, 'updown', 'scorecard')
      seed(scorecardDir, 1)
      const feature = featureContext(DATA_DIR, explicit ? { scorecardDir } : {})
      t.after(() => feature.stop())
      feature.start()

      await until(() => !fs.existsSync(path.join(scorecardDir, OLD_DAYS[0])))
      assert.equal(await predictionCount(feature.routes), 1)
      untouched()
    })
  }
})
