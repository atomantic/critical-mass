// @ts-check
const fs = require('node:fs')

/**
 * Only the gateway writes the scorecard directory, so appends are ordered in
 * process: one promise chain per directory, so batched rows never interleave.
 * @type {Map<string, Promise<void>>}
 */
const appendChains = new Map()

/**
 * Append one record, or a batch of records as consecutive lines, to a journal,
 * creating the directory when it is missing.
 * @param {string} directory
 * @param {string} file
 * @param {Object | Object[]} record
 * @returns {Promise<void>}
 */
const appendScorecardRecord = (directory, file, record) => {
  const rows = Array.isArray(record) ? record : [record]
  const lines = rows.map(row => JSON.stringify(row) + '\n').join('')
  const append = (appendChains.get(directory) ?? Promise.resolve())
    .then(async () => {
      await fs.promises.mkdir(directory, { recursive: true })
      await fs.promises.appendFile(file, lines, { mode: 0o600 })
    })
  // A failed append rejects its own caller only; the next one still runs.
  const tail = append.catch(() => {})
  appendChains.set(directory, tail)
  tail.then(() => { if (appendChains.get(directory) === tail) appendChains.delete(directory) })
  return append
}

/**
 * Settles once every append queued so far for `directory` has finished.
 * @param {string} directory
 * @returns {Promise<void>}
 */
const appendsSettled = (directory) => appendChains.get(directory) ?? Promise.resolve()

/** Parse journal rows, skipping blanks and lines left incomplete by an interrupted append. */
const parseJsonlRecords = (/** @type {string} */ content) => {
  const records = []
  for (const line of content.split('\n')) {
    if (!line.trim()) continue
    try { records.push(JSON.parse(line)) } catch { /* skip a torn line */ }
  }
  return records
}

module.exports = { appendScorecardRecord, appendsSettled, parseJsonlRecords }
