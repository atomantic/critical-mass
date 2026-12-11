#!/usr/bin/env node
// @ts-check
/**
 * Offline backtest of the Swing Dip paper book (src/updown/swing-dip-setup.js).
 * Read-only: reads a 1m candle cache and the app order history, prints a JSON report
 * to stdout (and writes it with --out). Never trades.
 *
 * It drives the live book itself: an in-memory createUpDipPaper with the swing rule
 * and the daily-trend entry filter, stepped once per historical minute. Fills,
 * spread, fees, knock-outs, expiry and gaps are therefore priced by the same code
 * the gateway runs.
 *
 * Listing: weeks in the order history use their real $400 floor grid. Other weeks
 * are run at each of the four possible grid positions (floor mod 400 = 0, 100, 200,
 * 300). Results are averaged over the positions, so a lucky grid cannot flatter
 * them, and the best and worst positions are reported too.
 *
 * Selection uses only cycles that closed before --split. It picks the highest
 * average train P&L among settings with at least 20 train trades, preferring the
 * larger floor offset within $100. Cycles spanning the split are excluded from
 * both periods. A go verdict requires positive P&L in both periods.
 *
 * Usage:
 *   node scripts/backtest-swing-dip.js --candles data/updown/backtest/btc-usd-1m.json
 *     --orders data/updown/import/order-history.jsonl [--split 2026-09-01] [--to 2026-11-16]
 *     [--spread 35] [--out FILE]
 */
const fs = require('fs')
const os = require('os')
const path = require('path')
const { createUpDipPaper } = require('../src/updown/up-dip-paper')
const { SWING_DIP_PARAMS, SWING_BACKTEST_METHOD, createSwingDipRule } = require('../src/updown/swing-dip-setup')
const { createDailyTrendEntryFilter, DAILY_TREND_PARAMS } = require('../src/updown/up-dip-trend-filter')
const { nextExpiryMs } = require('../src/updown/up-dip-setup')
const { pickOnGrid } = require('../src/updown/app-quotes')
const { parseOrderHistory } = require('../src/updown/app-order-history')
const { gridPicker, parseSpread } = require('./backtest-up-dip')

const MINUTE_MS = 60_000
const TF_MIN = { '15m': 15, '1d': 1440 }
const KEEP = { '1m': 180, '15m': 200, '1d': 365 }
const GRID_POSITIONS = [0, 100, 200, 300]
const SETTINGS = [500, 700].flatMap(floorOffset => [1440, 4320].map(maxHoldMin => ({ floorOffset, maxHoldMin })))
const MIN_TRAIN_TRADES = 20
const TIE_USD = 100

const r2 = (/** @type {number} */ n) => Math.round(n * 100) / 100

/**
 * Step one in-memory swing book over every candle.
 * @param {Array<{timestamp: number, open: number, high: number, low: number, close: number}>} candles 1m, oldest first
 * @param {{params: import('../src/updown/swing-dip-setup').SwingDipParams, pick: (price: number, now: number, params: any) => any, halfSpread: number}} options
 * @returns {{cycles: any[]}}
 */
function runSwing(candles, { params, pick, halfSpread }) {
  /** @type {Record<string, any[]>} */
  const bufs = { '1m': [], '15m': [], '1d': [] }
  /** @type {Record<string, any>} */
  const open = {}
  /** @type {any[]} */
  const cycles = []
  const push = (/** @type {string} */ tf, /** @type {any} */ c) => { bufs[tf].push(c); if (bufs[tf].length > KEEP[tf]) bufs[tf].shift() }
  const book = createUpDipPaper({
    getCandles: (tf) => bufs[tf] || [],
    getHalfSpread: () => halfSpread,
    pick,
    statePath: path.join(os.tmpdir(), `swing-backtest-never-written-${process.pid}.json`),
    writeJSON: () => {},
    onCycleClosed: (cycle) => cycles.push(cycle),
    params,
    rule: createSwingDipRule({ params }),
    entryFilter: createDailyTrendEntryFilter(DAILY_TREND_PARAMS),
    label: 'swing backtest',
  })
  for (const c of candles) {
    push('1m', c)
    for (const [tf, mins] of Object.entries(TF_MIN)) {
      const intervalMs = mins * MINUTE_MS
      const start = Math.floor(c.timestamp / intervalMs) * intervalMs
      const o = open[tf]
      if (!o || o.timestamp !== start) open[tf] = { timestamp: start, open: c.open, high: c.high, low: c.low, close: c.close }
      else { o.high = Math.max(o.high, c.high); o.low = Math.min(o.low, c.low); o.close = c.close }
      // Only completed candles are visible, as in the live cache.
      if (c.timestamp + MINUTE_MS === start + intervalMs) { push(tf, open[tf]); open[tf] = null }
    }
    book.step()
  }
  return { cycles }
}

/** @param {any[]} cycles */
function summarize(cycles) {
  const pnls = cycles.map(c => c.pnl)
  const wins = pnls.filter(p => p > 0)
  const losses = pnls.filter(p => p <= 0)
  let equity = 0, peak = 0, maxDrawdown = 0
  for (const p of pnls) { equity += p; peak = Math.max(peak, equity); maxDrawdown = Math.max(maxDrawdown, peak - equity) }
  /** @type {Record<string, number>} */
  const exits = {}
  for (const c of cycles) exits[c.reason] = (exits[c.reason] || 0) + 1
  return {
    cycles: cycles.length,
    wins: wins.length,
    winRate: cycles.length ? r2(100 * wins.length / cycles.length) : null,
    pnl: r2(pnls.reduce((a, b) => a + b, 0)),
    avgWin: wins.length ? r2(wins.reduce((a, b) => a + b, 0) / wins.length) : null,
    avgLoss: losses.length ? r2(losses.reduce((a, b) => a + b, 0) / losses.length) : null,
    worst: cycles.length ? r2(Math.min(...pnls)) : null,
    maxDrawdown: r2(maxDrawdown),
    exits,
  }
}

/** @param {Array<{openedAt: number, closedAt: number, pnl: number, reason: string}>} cycles
 * @param {number} split
 */
function summarizePeriods(cycles, split) {
  return {
    train: summarize(cycles.filter(c => c.closedAt < split)),
    test: summarize(cycles.filter(c => c.openedAt >= split)),
  }
}

/** Mean of each numeric field across grid positions. @param {any[]} runs */
function average(runs) {
  const mean = (/** @type {string} */ k) => {
    const xs = runs.map(r => r[k]).filter(x => Number.isFinite(x))
    return xs.length ? r2(xs.reduce((a, b) => a + b, 0) / xs.length) : null
  }
  return { cycles: mean('cycles'), winRate: mean('winRate'), pnl: mean('pnl'), avgWin: mean('avgWin'), avgLoss: mean('avgLoss'),
    worst: runs.some(r => r.worst != null) ? Math.min(...runs.map(r => r.worst ?? Infinity)) : null, maxDrawdown: mean('maxDrawdown') }
}

/**
 * The chosen setting, or null when none has enough train trades.
 * @template {{floorOffset: number, train: {pnl: number, cycles: number}}} T
 * @param {T[]} results
 * @returns {T|null}
 */
function select(results) {
  const eligible = results.filter(r => r.train.cycles >= MIN_TRAIN_TRADES)
  if (!eligible.length) return null
  const best = Math.max(...eligible.map(r => r.train.pnl))
  const near = eligible.filter(r => best - r.train.pnl <= TIE_USD)
  near.sort((a, b) => b.floorOffset - a.floorOffset || b.train.pnl - a.train.pnl)
  return near[0]
}

/**
 * @param {Array<{train: {pnl: number}}>} results
 * @param {{train: {pnl: number}, test: {pnl: number}}|null} chosen
 * @returns {{verdict: 'go'|'no-go', reason: string}}
 */
function verdictFor(results, chosen) {
  if (results.every(r => r.train.pnl <= 0)) return { verdict: 'no-go', reason: 'every setting lost money on train' }
  if (!chosen) return { verdict: 'no-go', reason: `no setting had ${MIN_TRAIN_TRADES} train trades` }
  if (chosen.train.pnl <= 0) return { verdict: 'no-go', reason: 'the chosen setting did not make money on train' }
  if (chosen.test.pnl <= 0) return { verdict: 'no-go', reason: 'the chosen setting lost money on test' }
  return { verdict: 'go', reason: 'the chosen setting made money on train and on test' }
}

/** A picker for one grid position: the real grid in known weeks, else floors ≡ position (mod 400). */
const positionPicker = (/** @type {any[]} */ orders, /** @type {number} */ position) => {
  const known = gridPicker(orders)
  return (/** @type {number} */ price, /** @type {number} */ now, /** @type {any} */ params) => known(price, now, params) ?? pickOnGrid(price, position, nextExpiryMs(now), params)
}

function parseArgs(argv) {
  const arg = (/** @type {string} */ name, /** @type {string} */ fallback) => {
    const i = argv.indexOf(`--${name}`)
    return i >= 0 ? argv[i + 1] : fallback
  }
  const candlesPath = arg('candles', '')
  const ordersPath = arg('orders', '')
  if (!candlesPath || !ordersPath) throw new Error('Usage: node scripts/backtest-swing-dip.js --candles FILE --orders FILE [--split DATE] [--to DATE] [--spread 35] [--out FILE]')
  return { candlesPath, ordersPath, out: arg('out', ''), spread: parseSpread(arg('spread', undefined)),
    split: Date.parse(arg('split', '2026-09-01T00:00:00Z')), to: Date.parse(arg('to', '2026-11-16T00:00:00Z')) }
}

function main(argv, log = console.log) {
  const { candlesPath, ordersPath, out, spread, split, to } = parseArgs(argv)
  const raw = JSON.parse(fs.readFileSync(candlesPath, 'utf8'))
  const candles = (Array.isArray(raw) ? raw : raw.candles).filter(c => c.timestamp < to)
  const orders = parseOrderHistory(fs.readFileSync(ordersPath, 'utf8'))
  const results = SETTINGS.map(({ floorOffset, maxHoldMin }) => {
    const params = { ...SWING_DIP_PARAMS, floorOffset, maxHoldMin }
    const runs = GRID_POSITIONS.map(position => {
      const { cycles } = runSwing(candles, { params, pick: positionPicker(orders, position), halfSpread: spread })
      return { position, ...summarizePeriods(cycles, split) }
    })
    const byTest = runs.slice().sort((a, b) => a.test.pnl - b.test.pnl)
    const byTrain = runs.slice().sort((a, b) => a.train.pnl - b.train.pnl)
    return { floorOffset, maxHoldMin, train: average(runs.map(r => r.train)), test: average(runs.map(r => r.test)),
      trainRange: { worst: byTrain[0].train.pnl, best: byTrain.at(-1).train.pnl },
      testRange: { worst: byTest[0].test.pnl, best: byTest.at(-1).test.pnl }, runs }
  })
  const chosen = select(results)
  const report = {
    from: new Date(candles[0].timestamp).toISOString(), split: new Date(split).toISOString(), to: new Date(to).toISOString(),
    method: SWING_BACKTEST_METHOD, spread, listing: 'grid+4', selection: `highest average train P&L with >= ${MIN_TRAIN_TRADES} train trades; within $${TIE_USD}, the larger floor offset`,
    settings: results.map(({ runs, ...r }) => r),
    chosen: chosen && { floorOffset: chosen.floorOffset, maxHoldMin: chosen.maxHoldMin },
    // Shape read by up-dip-paper.js readBacktest (the dashboard's backtest line).
    defaults: chosen ? { train: chosen.train, test: chosen.test } : null,
    ...verdictFor(results, chosen),
  }
  const text = JSON.stringify(report, null, 2)
  if (out) fs.writeFileSync(out, text)
  log(text)
  return report
}

if (require.main === module) {
  try { main(process.argv.slice(2)) } catch (err) { console.error(err.stack); process.exitCode = 1 }
}
module.exports = { runSwing, summarize, summarizePeriods, average, select, verdictFor, positionPicker, main }
