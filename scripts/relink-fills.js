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
 * Stop the fund's engine before --apply (gateway first, as in UPGRADE.md): a
 * running engine holds the ledger in memory and will overwrite the file.
 * --apply copies the ledger beside itself first and refuses a plan that does
 * not close.
 */
// First: a data directory set only in .env must apply before any module resolves paths.
require('../src/runtime-env').loadRuntimeEnv();
const fs = require('node:fs');
const { getFillLedgerPath } = require('../src/ledger/fill-ledger');
const { atomicWriteSync } = require('../src/storage/durable-write');
const { planRelink } = require('../src/ledger/fill-relink');
const { compareCycleIds } = require('../shared/cycle-pairing.mjs');
const { loadFundRegimeStateReadOnly } = require('../src/regime/regime-state-store');

const main = () => {
  const [exchange, pair, baseAsset, ...flags] = process.argv.slice(2);
  if (!exchange || !pair || !baseAsset || flags.some(f => f !== '--apply' && f !== '--collapse')) {
    console.error('usage: node scripts/relink-fills.js <exchange> <pair> <baseAsset> [--collapse] [--apply]');
    process.exit(2);
  }
  const apply = flags.includes('--apply');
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
      process.exit(1);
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

  if (apply) {
    if (!plan.closes) {
      console.error('Refusing to apply a plan that does not close.');
      process.exit(1);
    }
    const backup = `${file}.backup-relink-${Date.now()}`;
    fs.copyFileSync(file, backup);
    atomicWriteSync(file, JSON.stringify(plan.rows));
    console.log(`Applied. Previous ledger kept at ${backup}`);
  } else {
    console.log('Preview only. Nothing was written.');
  }
};

if (require.main === module) main();
