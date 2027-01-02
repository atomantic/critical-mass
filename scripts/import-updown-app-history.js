#!/usr/bin/env node
// @ts-check
/**
 * Import Crypto.com app UpDown order history into the UpDown trade log.
 * DRY RUN by default: prints the diff and the resulting totals, writes nothing.
 *
 * Usage:
 *   node scripts/import-updown-app-history.js [--file data/updown/import/order-history.jsonl]
 *     [--ledger data/updown-trades.json] [--apply]
 *
 * --apply backs the ledger up next to itself (updown-trades.json.bak-<ts>) and
 * writes atomically. The gateway owns this file — stop it first (see AGENTS.md /
 * UPGRADE.md); --apply refuses while anything listens on its ports (whatever the PM2
 * process is called) and holds those ports for the whole write, unless --ledger
 * points elsewhere. --apply also refuses while the dry run lists
 * orphaned imports (imported trades whose importKey is no longer in the history,
 * e.g. after a JSONL line was corrected) unless --allow-orphaned-imports is passed.
 */
// First: a data directory set only in .env must apply before any module resolves paths.
require('../src/runtime-env').loadRuntimeEnv()
const fs = require('node:fs')
const path = require('node:path')
const { DATA_DIR } = require('../src/config/paths')
const { parseOrderHistory, deriveCycles } = require('../src/updown/app-order-history')
const { reconcile, validateLedger } = require('../src/updown/offline/app-history-import')
const { checkGatewayStopped, claimGatewayListeners } = require('../src/engine/engine-liveness')
const { atomicWriteSync } = require('../src/storage/durable-write')

const DEFAULT_LEDGER = path.join(DATA_DIR, 'updown-trades.json')
const DEFAULT_FILE = path.join(DATA_DIR, 'updown', 'import', 'order-history.jsonl')

/** Resolve the parent directory when it exists so aliases such as /var and
 * /private/var compare as the same ledger without following a ledger symlink.
 * @param {string} file
 */
const canonicalPath = (file) => {
  const resolved = path.resolve(file)
  try { return path.join(fs.realpathSync(path.dirname(resolved)), path.basename(resolved)) }
  catch { return resolved }
}

const totals = (trades) => ({
  count: trades.length,
  wins: trades.filter(t => t.pnl > 0).length,
  losses: trades.filter(t => t.pnl <= 0).length,
  pnl: Math.round(trades.reduce((s, t) => s + t.pnl, 0) * 100) / 100,
})

async function main(argv, dependencies = {}) {
  const checkStopped = dependencies.checkGatewayStopped ?? checkGatewayStopped
  const claimListeners = dependencies.claimGatewayListeners ?? claimGatewayListeners
  const writeAtomic = dependencies.atomicWriteSync ?? atomicWriteSync
  const defaultLedger = dependencies.defaultLedger ?? DEFAULT_LEDGER
  const arg = (name, def) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : def }
  const apply = argv.includes('--apply')
  const allowOrphans = argv.includes('--allow-orphaned-imports')
  const file = arg('file', DEFAULT_FILE)
  const ledgerPath = arg('ledger', DEFAULT_LEDGER)

  const targetsDefaultLedger = canonicalPath(ledgerPath) === canonicalPath(defaultLedger)
  let claim
  try {
    if (apply && targetsDefaultLedger) {
      const gateway = await checkStopped()
      if (!gateway.safe) {
        console.error(`refusing --apply: ${gateway.reason}; stop the gateway first (the trades file is its to write)`)
        process.exitCode = 1
        return
      }
      // Claim listeners before reading the ledger, closing the shutdown-flush race.
      claim = await claimListeners()
      if (claim.claimed === false) {
        console.error(`refusing --apply: ${claim.reason}`)
        process.exitCode = 1
        return
      }
    }

    const cycles = deriveCycles(parseOrderHistory(fs.readFileSync(file, 'utf8')))
    const raw = fs.existsSync(ledgerPath) ? fs.readFileSync(ledgerPath, 'utf8') : ''
    const ledger = raw.trim() ? JSON.parse(raw) : { trades: [], nextId: 1 }
    const { ledger: next, diff } = reconcile(ledger, cycles)
    const errors = validateLedger(next)

    const fmt = (r) => `#${r.id} ${r.date} ${r.pnl >= 0 ? '+' : ''}${r.pnl.toFixed(2)}`
    console.log(`cycles in app history: ${cycles.length} (${totals(cycles).wins}W/${totals(cycles).losses}L, ${totals(cycles).pnl})`)
    console.log(`before: ${JSON.stringify(totals(ledger.trades))}`)
    console.log(`after:  ${JSON.stringify(totals(next.trades))}`)
    console.log(`\nenriched (${diff.enriched.length}): ${diff.enriched.map(r => `${fmt(r)}[${r.match}]`).join(', ') || '-'}`)
    console.log(`\ncorrected amounts (${diff.corrected.length}):`)
    for (const r of diff.corrected) console.log(`  ${fmt(r)} [${r.match}] ${JSON.stringify(r.from)} -> ${JSON.stringify(r.to)}`)
    console.log(`\nadded (${diff.added.length}):`)
    for (const r of diff.added) console.log(`  ${fmt(r)} cost ${r.cost} return ${r.returnAmount} (${r.importKey})`)
    console.log(`\nunchanged (already imported): ${diff.unchanged.length}`)
    console.log(`unmatched manual trades left as-is (${diff.unmatchedManual.length}): ${diff.unmatchedManual.map(fmt).join(', ') || '-'}`)
    console.log(`orphaned imports, key no longer in the history (${diff.orphanedImports.length}): ${diff.orphanedImports.map(r => `${fmt(r)} (${r.importKey})`).join(', ') || '-'}`)
    if (errors.length) {
      console.error(`\nVALIDATION FAILED:\n  ${errors.join('\n  ')}`)
      process.exitCode = 1
      return
    }
    console.log('\nvalidation: ok')
    if (!apply) { console.log('dry run — nothing written (pass --apply)'); return }
    if (diff.orphanedImports.length && !allowOrphans) {
      console.error('refusing --apply: orphaned imports would double-count a corrected trade; delete or fix them, or pass --allow-orphaned-imports')
      process.exitCode = 1
      return
    }
    if (!diff.enriched.length && !diff.corrected.length && !diff.added.length) { console.log('nothing to write'); return }
    if (raw) {
      const backup = `${ledgerPath}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`
      fs.copyFileSync(ledgerPath, backup)
      console.log(`backup: ${backup}`)
    }
    writeAtomic(ledgerPath, JSON.stringify(next, null, 2), { mode: 0o600 })
    console.log(`wrote ${ledgerPath}`)
  } finally {
    await claim?.release?.()
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((err) => { console.error(err.message); process.exitCode = 1 })
}
module.exports = { main, canonicalPath }
