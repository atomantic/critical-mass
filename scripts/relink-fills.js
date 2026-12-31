#!/usr/bin/env node
// @ts-check
/**
 * Preview or apply a rebuild of one fund's buy-to-sell links
 * (src/ledger/fill-relink.js).
 *
 *   node scripts/relink-fills.js <exchange> <pair> <baseAsset>            preview
 *   node scripts/relink-fills.js <exchange> <pair> <baseAsset> --apply    write
 *   ... --collapse   also fold the whole history into one closed cycle
 *
 * Preview only reads, and runs while engines are live. --apply refuses unless
 * the exchange's engine is stopped: a running engine holds the ledger in memory
 * and overwrites the file on its next save (stop it first, following UPGRADE.md).
 * The check and the port claim run before the ledger and fund state are read,
 * and the claim is held until the write finishes, so the plan is built from the
 * file it replaces. --apply copies the ledger beside itself first and refuses a
 * plan that does not close.
 *
 * Exit codes: 0 done, 1 refused (engine live, port held, plan does not close,
 * collapse not possible), 2 usage or unknown exchange.
 */
// First: a data directory set only in .env must apply before any module resolves paths.
require('../src/runtime-env').loadRuntimeEnv();
const fs = require('node:fs');
const { getFillLedgerPath } = require('../src/ledger/fill-ledger');
const { atomicWriteSync } = require('../src/storage/durable-write');
const { planRelink } = require('../src/ledger/fill-relink');
const { compareCycleIds } = require('../shared/cycle-pairing.mjs');
const { loadFundRegimeStateReadOnly } = require('../src/regime/regime-state-store');
const { checkExchangeEngineStopped, claimExchangeEnginePort } = require('../src/engine/engine-liveness');
const exchanges = require('../src/config/exchanges');

/**
 * Preview or write one fund's relink. With `apply`, the caller already holds
 * the exchange engine's IPC port.
 * @param {{exchange: string, pair: string, baseAsset: string, flags: string[], apply: boolean}} options
 * @returns {number} exit code
 */
const relink = ({ exchange, pair, baseAsset, flags, apply }) => {
  const file = getFillLedgerPath(exchange, pair);
  const fills = JSON.parse(fs.readFileSync(file, 'utf8'));
  // The bodies say how much is really held; the ledger may hold more open.
  const state = loadFundRegimeStateReadOnly(exchange, pair);
  const heldQty = (state?.position?.celestialBodies || []).reduce((sum, body) => sum + (body.assetQty || 0), 0);
  // --collapse: one closed cycle under the oldest cycle id. The active cycle
  // keeps its own open buys; older open buys go to the cycle before it.
  let collapse;
  if (flags.includes('--collapse')) {
    const openCycleId = state?.position?.activeCycleId;
    const closedCycleId = fills.map(f => f.cycleId).filter(Boolean).sort(compareCycleIds).pop();
    const activeNumber = parseInt(String(openCycleId).replace('cycle-', ''), 10);
    const carriedCycleId = `cycle-${activeNumber - 1}`;
    if (!closedCycleId || !(activeNumber > 2) || carriedCycleId === closedCycleId) {
      console.error('Cannot collapse: the fund needs a numbered active cycle with at least two older cycles.');
      return 1;
    }
    collapse = { closedCycleId, carriedCycleId, openCycleId };
  }
  const plan = planRelink(fills, baseAsset, { heldQty, collapse });
  const money = (n) => (n == null ? 'none' : n.toFixed(2));

  console.log(`${exchange} ${pair}: ${plan.sales.length} sales, ${plan.changedBuys.size} buy orders to re-link`);
  console.log(`  per-sale realized: ${money(plan.before.realizedPnL)} -> ${money(plan.after.realizedPnL)}`);
  console.log(`  reserves: ${plan.before.realizedAssetPnL} -> ${plan.after.realizedAssetPnL}; held open: ${plan.before.heldOpenAssetQty} -> ${plan.after.heldOpenAssetQty} (bodies hold ${heldQty})`);
  const moved = plan.sales.filter(s => Math.abs((s.before ?? 0) - s.after) >= 0.005)
    .sort((a, b) => Math.abs((b.before ?? 0) - b.after) - Math.abs((a.before ?? 0) - a.after));
  console.log(`  ${moved.length} sales change; largest:`);
  for (const s of moved.slice(0, 10)) console.log(`    ${new Date(s.timestamp).toISOString().slice(0, 10)}  size ${s.size}  ${money(s.before)} -> ${money(s.after)}`);
  if (plan.lateQty > 0) console.log(`  ${plan.lateQty} ${baseAsset} was sold or held back before the ledger shows it bought; those sales take the earliest later buys`);
  if (collapse) console.log(`  collapse: ${plan.relabeledRows} rows move to ${collapse.closedCycleId} (closed) or ${collapse.carriedCycleId} (open position carried in); ${collapse.openCycleId} stays the active cycle; ${plan.reservesDrawn} ${baseAsset} drawn from reserves by sales with no buys left`);
  if (!plan.closes) {
    console.log(`  DOES NOT CLOSE: ${plan.shortSales.length} sales short of buys, ${plan.leftoverQty} ${baseAsset} of closed buys left over`);
    for (const s of plan.shortSales) console.log(`    sale ${s.orderId} short ${s.qty}`);
  }

  if (!apply) {
    console.log('Preview only. Nothing was written.');
    return 0;
  }
  if (!plan.closes) {
    console.error('Refusing to apply a plan that does not close.');
    return 1;
  }
  const backup = `${file}.backup-relink-${Date.now()}`;
  fs.copyFileSync(file, backup);
  atomicWriteSync(file, JSON.stringify(plan.rows));
  console.log(`Applied. Previous ledger kept at ${backup}`);
  return 0;
};

/**
 * @param {{argv?: string[], defaultPort?: number}} [options] - argv defaults to the command line; defaultPort overrides the exchange's registered IPC port (tests)
 * @returns {Promise<number>} exit code
 */
const main = async ({ argv = process.argv.slice(2), defaultPort } = {}) => {
  const [exchange, pair, baseAsset, ...flags] = argv;
  if (!exchange || !pair || !baseAsset || flags.some(f => f !== '--apply' && f !== '--collapse')) {
    console.error('usage: node scripts/relink-fills.js <exchange> <pair> <baseAsset> [--collapse] [--apply]');
    return 2;
  }
  if (!exchanges.some(e => e.name === exchange)) {
    console.error(`unknown exchange "${exchange}": expected ${exchanges.map(e => e.name).join(', ')}`);
    return 2;
  }
  const options = { exchange, pair, baseAsset, flags };
  if (!flags.includes('--apply')) return relink({ ...options, apply: false });

  const stopped = await checkExchangeEngineStopped(exchange, { defaultPort });
  if (!stopped.safe) {
    console.error(`Refusing --apply: ${stopped.reason}. Stop the ${exchange} engine first (UPGRADE.md).`);
    return 1;
  }
  const claim = await claimExchangeEnginePort(exchange, { defaultPort });
  if (claim.claimed === false) {
    console.error(`Refusing --apply: ${claim.reason}`);
    return 1;
  }
  try {
    return relink({ ...options, apply: true });
  } finally {
    await claim.release();
  }
};

if (require.main === module) {
  main().then((code) => {
    process.exitCode = code;
  });
}

module.exports = { main };
