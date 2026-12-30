// @ts-check
/**
 * Archive-and-reset for a UpDown price source switch.
 *
 * The paper history (scorecard journal, signal history, stability, flush setup and
 * the perp paper book) is built on one venue. A switch moves it to
 * data/updown/archive/source-<from>-<ts>/ so the new venue starts from nothing and
 * one tally never mixes sources. Entries are moved (renamed: the archive sits on the
 * same filesystem), and a failed move or write moves them back before it throws,
 * so the scorecard directory is either fully archived or as it was.
 */
const fs = require('fs')
const path = require('path')
const readline = require('readline')
const { atomicWriteSync } = require('../storage/durable-write')
const { recordSource } = require('./scorecard')
const { isBaselineOutcome } = require('./scorecard-analytics')

const ARCHIVE_PREFIX = 'source-'
const SUMMARY_FILE = 'summary.json'
const HIT_RATE_WINDOWS = ['1m', '5m', '15m', '1h']

/** @param {string} DATA_DIR */
const archiveRoot = (DATA_DIR) => path.join(DATA_DIR, 'updown', 'archive')

/** @param {string} file @param {string} data */
const writeExclusive = (file, data) => atomicWriteSync(file, data, { exclusive: true })

/**
 * Streaming tally over one venue's scorecard journal, matching `tallyHistory` +
 * `dedupeScorecardRecords` semantics (UP calls only, deduped by semantic key,
 * baseline-only and down rows excluded) without holding full record objects in RAM.
 * @param {string} from
 */
const createJournalSummarizer = (from) => {
  /** @type {Set<string>} */
  const seen = new Set()
  let predictions = 0
  let outcomes = 0
  const byWindow = new Map(HIT_RATE_WINDOWS.map((window) => [window, { settled: 0, hits: 0 }]))

  /** @param {any} record */
  const observe = (record) => {
    if (!record || typeof record !== 'object' || recordSource(record) !== from) return
    let key = null
    if (record.type === 'prediction' && record.id) key = `prediction:${record.id}`
    else if (record.type === 'outcome' && record.predictionId && record.window) {
      key = `outcome:${record.predictionId}:${record.window}`
    }
    if (key) {
      if (seen.has(key)) return
      seen.add(key)
    }
    if (record.type === 'prediction') {
      if (record.compositeDirection === 'up') predictions++
      return
    }
    if (record.type === 'outcome'
      && !isBaselineOutcome(record)
      && record.compositeDirection !== 'down'
      && (record.compositeCorrect != null || (record.window === 'contract' && record.contractOutcome != null))) {
      outcomes++
      const bucket = byWindow.get(record.window)
      if (bucket && record.compositeCorrect != null) {
        bucket.settled++
        if (record.compositeCorrect === true) bucket.hits++
      }
    }
  }

  const finish = () => ({
    predictions,
    outcomes,
    hitRate: Object.fromEntries(HIT_RATE_WINDOWS.map((window) => {
      const bucket = /** @type {{settled: number, hits: number}} */ (byWindow.get(window))
      return [window, bucket.settled > 0 ? Math.round(bucket.hits / bucket.settled * 10000) / 100 : null]
    })),
  })

  return { observe, finish }
}

/**
 * Stream every `.jsonl` day file in `scorecardDir` line-by-line into the
 * summarizer so source switches never buffer full historical journals in RAM.
 * @param {string} scorecardDir
 * @param {string} from
 * @returns {Promise<{predictions: number, outcomes: number, hitRate: Record<string, number | null>}>}
 */
const summarizeScorecardDir = async (scorecardDir, from) => {
  const summarizer = createJournalSummarizer(from)
  const files = fs.readdirSync(scorecardDir).filter(f => f.endsWith('.jsonl')).sort()
  for (const file of files) {
    const stream = fs.createReadStream(path.join(scorecardDir, file), { encoding: 'utf8' })
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity })
    try {
      for await (const line of rl) {
        if (!line.trim()) continue
        try { summarizer.observe(JSON.parse(line)) } catch { /* skip a torn line */ }
      }
    } finally {
      rl.close()
      stream.destroy()
    }
  }
  return summarizer.finish()
}

/**
 * Archive the paper history built on `from` and empty the scorecard directory.
 * The caller stops UpDown and drains its journal appends first, so nothing writes
 * the directory meanwhile. The directory itself stays and everything in it moves.
 *
 * @param {{
 *   from: string,
 *   to: string,
 *   DATA_DIR: string,
 *   state: {signalHistory: any, stability: any, flushSetup: any, perpBook: any},
 *   scorecardDir: string,
 *   now: number,
 *   writeFile?: (file: string, data: string) => void,
 *   rename?: (from: string, to: string) => void,
 * }} options
 * @returns {Promise<{archiveDir: string, summary: Object}>}
 */
const archiveAndReset = async ({ from, to, DATA_DIR, state, scorecardDir, now, writeFile = writeExclusive, rename = fs.renameSync }) => {
  fs.mkdirSync(scorecardDir, { recursive: true })
  const entries = fs.readdirSync(scorecardDir)
  const summary = {
    from,
    to,
    archivedAt: now,
    ...(await summarizeScorecardDir(scorecardDir, from)),
    perpRealizedPnl: Math.round((Number(state.perpBook?.realizedPnl) || 0) * 100) / 100,
  }

  const archiveDir = path.join(archiveRoot(DATA_DIR), `${ARCHIVE_PREFIX}${from}-${new Date(now).toISOString().replace(/[:.]/g, '-')}`)
  fs.mkdirSync(path.dirname(archiveDir), { recursive: true })
  fs.mkdirSync(archiveDir) // never into an existing archive
  const archivedScorecard = path.join(archiveDir, 'scorecard')
  fs.mkdirSync(archivedScorecard)
  /** @type {string[]} */
  const moved = []
  try {
    for (const name of entries) {
      rename(path.join(scorecardDir, name), path.join(archivedScorecard, name))
      moved.push(name)
    }
    const { signalHistory, stability, flushSetup, perpBook } = state
    writeFile(path.join(archiveDir, 'state-sections.json'), JSON.stringify({ signalHistory, stability, flushSetup, perpBook }, null, 2))
    // Written last: an archive with a summary is a complete archive.
    writeFile(path.join(archiveDir, SUMMARY_FILE), JSON.stringify(summary, null, 2))
    lastArchiveCache.delete(archiveRoot(DATA_DIR))
  } catch (err) {
    const stranded = moved.filter((name) => {
      try {
        rename(path.join(archivedScorecard, name), path.join(scorecardDir, name))
        return false
      } catch {
        return true
      }
    })
    // An archive still holding entries keeps them; otherwise it held nothing worth keeping.
    if (stranded.length) throw new Error(`${err.message}; and ${stranded.length} scorecard entries could not be moved back from ${archivedScorecard}: ${stranded.join(', ')}`, { cause: err })
    fs.rmSync(archiveDir, { recursive: true, force: true })
    throw err
  }
  return { archiveDir, summary }
}

/**
 * The newest complete source archive's summary, or null.
 * @param {string} DATA_DIR
 * @returns {Object | null}
 */
const readLastArchive = (DATA_DIR) => {
  let names = []
  try {
    names = fs.readdirSync(archiveRoot(DATA_DIR)).filter(name => name.startsWith(ARCHIVE_PREFIX))
  } catch {
    return null
  }
  let newest = null
  for (const name of names) {
    try {
      const summary = JSON.parse(fs.readFileSync(path.join(archiveRoot(DATA_DIR), name, SUMMARY_FILE), 'utf8'))
      if (Number.isFinite(summary?.archivedAt) && (!newest || summary.archivedAt > newest.archivedAt)) newest = summary
    } catch { /* incomplete or unreadable archive */ }
  }
  return newest
}

/** @type {Map<string, {signature: string, summary: Object | null}>} */
const lastArchiveCache = new Map()
const ARCHIVE_READ_CONCURRENCY = 32

/**
 * Async mtime-cached variant of `readLastArchive` for HTTP request handlers.
 * Checks the archive root directory's mtime/size before scanning `summary.json`
 * files asynchronously, skipping incomplete or unreadable archives.
 * @param {string} DATA_DIR
 * @returns {Promise<Object | null>}
 */
const readLastArchiveAsync = async (DATA_DIR) => {
  const root = archiveRoot(DATA_DIR)
  let stat
  try {
    stat = await fs.promises.stat(root)
  } catch {
    lastArchiveCache.delete(root)
    return null
  }
  const signature = `${stat.size}:${stat.mtimeMs}`
  const cached = lastArchiveCache.get(root)
  if (cached?.signature === signature) return cached.summary

  let names = []
  try {
    names = (await fs.promises.readdir(root)).filter(name => name.startsWith(ARCHIVE_PREFIX))
  } catch {
    lastArchiveCache.delete(root)
    return null
  }
  let newest = null
  for (let i = 0; i < names.length; i += ARCHIVE_READ_CONCURRENCY) {
    const batch = names.slice(i, i + ARCHIVE_READ_CONCURRENCY)
    const summaries = await Promise.all(batch.map(async (name) => {
      try {
        const raw = await fs.promises.readFile(path.join(root, name, SUMMARY_FILE), 'utf8')
        const summary = JSON.parse(raw)
        return Number.isFinite(summary?.archivedAt) ? summary : null
      } catch {
        return null
      }
    }))
    for (const summary of summaries) {
      if (summary && (!newest || summary.archivedAt > newest.archivedAt)) newest = summary
    }
  }
  lastArchiveCache.set(root, { signature, summary: newest })
  return newest
}

module.exports = { archiveAndReset, readLastArchive, readLastArchiveAsync }
