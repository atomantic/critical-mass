#!/usr/bin/env node
// Read-only offline replay of the UpDown flush-reversal setup; output goes only to stdout.
// Input: a JSON array (or {candles: [...]}) of 1m {timestamp, open, high, low, close} rows,
// oldest first, timestamps in ms at minute starts. Exchange gaps are allowed.
// Costs default to the live paper book's (UPDOWN_PERP_* environment, else $0.50 a side and 2 bps).
// --split takes inclusive UTC date ranges (YYYY-MM-DD:YYYY-MM-DD, comma separated) and adds
// summaries of the entries inside them (inSample) and outside them (outOfSample).
const fs = require('node:fs')
const crypto = require('node:crypto')
if (require.main === module) require('../src/runtime-env').loadRuntimeEnv()
const { replayFlushSetup, summarizeFlushEntries, FLUSH_SETUP_PARAMS } = require('../src/updown/flush-setup')
const { livePerpCosts } = require('../src/updown/perp-book')

const USAGE = 'Usage: node scripts/backtest-flush-setup.js CANDLES.json [--split FROM:TO[,FROM:TO]] [feePerContract=N] [slippageBps=N] [param=value ...]'
const DAY_MS = 86_400_000

const parseDay = (text) => {
  const ms = Date.parse(`${text}T00:00:00Z`)
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== text) throw new Error(`Invalid --split date: ${text}`)
  return ms
}

// Half-open [start, end) millisecond ranges; the written end day is included.
const parseSplit = (text) => String(text ?? '').split(',').map(range => {
  const [from, to, extra] = range.split(':')
  if (!from || !to || extra !== undefined) throw new Error(`Invalid --split range: "${range}" (want YYYY-MM-DD:YYYY-MM-DD)`)
  const bounds = [parseDay(from), parseDay(to) + DAY_MS]
  if (bounds[0] >= bounds[1]) throw new Error(`Invalid --split range: ${range} ends before it starts`)
  return bounds
})

function main(args) {
  const [file, ...rest] = args
  if (!file) throw new Error(USAGE)
  const params = { ...FLUSH_SETUP_PARAMS }
  const costs = livePerpCosts()
  let split = null
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--split') {
      split = parseSplit(rest[++i])
      continue
    }
    const [key, value, extra] = rest[i].split('=')
    const target = Object.hasOwn(costs, key) ? costs : params
    if (!Object.hasOwn(target, key) || !value || extra !== undefined || !Number.isFinite(Number(value))) throw new Error(`Unknown or non-numeric override: ${rest[i]}`)
    target[key] = Number(value)
  }
  const bytes = fs.readFileSync(file)
  const input = JSON.parse(bytes.toString())
  const candles = Array.isArray(input) ? input : input.candles
  const { entries, summary } = replayFlushSetup(candles, params, costs)
  const inSplit = (e) => split.some(([start, end]) => e.enteredAt >= start && e.enteredAt < end)
  console.log(JSON.stringify({
    inputSha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    from: candles[0] ? new Date(candles[0].timestamp).toISOString() : null,
    to: candles.length ? new Date(candles[candles.length - 1].timestamp).toISOString() : null,
    params,
    costs,
    summary,
    ...(split && {
      inSample: summarizeFlushEntries(entries.filter(inSplit), costs),
      outOfSample: summarizeFlushEntries(entries.filter(e => !inSplit(e)), costs),
    }),
    entries: entries.map(e => ({
      enteredAt: new Date(e.enteredAt).toISOString(),
      entryPrice: e.entryPrice,
      flushLow: e.flushLow,
      ...e.armedMetrics,
      exit: e.exit && { ...e.exit, at: new Date(e.exit.at).toISOString() },
    })),
  }, null, 2))
}
if (require.main === module) {
  try { main(process.argv.slice(2)) } catch (err) { console.error(err.message); process.exitCode = 1 }
}
module.exports = { main }
