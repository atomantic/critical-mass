// @ts-check
/**
 * Benchmark measuring split-async fund-state snapshots and cold-cache listing
 * across a multi-fund fixture with 24 retained snapshots.
 *
 * Run: node scripts/bench-fund-state-snapshots.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { performance, monitorEventLoopDelay } = require('perf_hooks');
const {
  snapshotFundStateBackupAsync,
  finalizeFundStateBackupAsync,
  pruneFundStateBackupsAsync,
  listFundStateBackupsAsync,
} = require('../src/backup/backup-service');

const FUNDS = [
  ['coinbase', 'BTC-USDC'],
  ['coinbase', 'ETH-USDC'],
  ['gemini', 'BTC-USD'],
  ['cryptocom', 'BTC-USD'],
];
const RETAINED_SNAPSHOTS = 24;

const makeLedger = (fillCount) => Array.from({ length: fillCount }, (_, i) => ({
  tradeId: `trade-${i}`,
  orderId: `order-${i}`,
  side: i % 2 === 0 ? 'buy' : 'sell',
  price: 85000 + (i % 500),
  size: 0.001,
  quoteAmount: 85 + (i % 500) * 0.001,
  fee: 0.05,
  timestamp: Date.UTC(2026, 9, 1, 0, i),
}));

const seedFixture = async (root) => {
  const dataDir = path.join(root, 'data');
  const baseConfigFile = path.join(root, 'config.json');
  const exchanges = {};
  for (const [exchange, pair] of FUNDS) {
    exchanges[exchange] ??= { pairs: {} };
    exchanges[exchange].pairs[pair] = { productId: pair, enabled: true };
    const fundDir = path.join(dataDir, exchange, pair);
    fs.mkdirSync(fundDir, { recursive: true });
    fs.writeFileSync(path.join(fundDir, 'fill-ledger.json'), JSON.stringify(makeLedger(500)));
    fs.writeFileSync(path.join(fundDir, 'regime-state.json'), JSON.stringify({ position: { totalAsset: 0.25, celestialBodies: [] } }));
    fs.writeFileSync(path.join(fundDir, 'state.json'), JSON.stringify({ orders: [] }));
    fs.writeFileSync(path.join(fundDir, 'dry-run-state.json'), JSON.stringify({ lastUpdated: '2026-10-01T00:00:00.000Z', byExchange: {} }));
    fs.writeFileSync(path.join(fundDir, 'manual-trades.json'), JSON.stringify({ trades: [] }));
    fs.writeFileSync(path.join(fundDir, 'pending-corrective-buys.json'), JSON.stringify([]));
  }
  fs.writeFileSync(baseConfigFile, JSON.stringify({ exchanges }));
  const paths = { dataDir, baseConfigFile };
  const baseMs = Date.UTC(2026, 9, 1, 0, 0, 0);
  for (let i = 0; i < RETAINED_SNAPSHOTS; i++) {
    const snapped = await snapshotFundStateBackupAsync({ paths, now: new Date(baseMs + i * 3600_000) });
    if (snapped.success === false) throw new Error(`Seed failed: ${snapped.error}`);
    if (!snapped.snapshot) throw new Error('Seed produced empty snapshot');
    const finalized = await finalizeFundStateBackupAsync(snapped.snapshot);
    if (!finalized.success) throw new Error(`Seed finalize failed: ${finalized.error}`);
  }
  return { paths, nextTime: new Date(baseMs + RETAINED_SNAPSHOTS * 3600_000) };
};

const bumpManifestMtimes = (dataDir) => {
  const fundStateDir = path.join(dataDir, 'backups', 'fund-state');
  const bumped = new Date(Date.now() + 2000);
  for (const entry of fs.readdirSync(fundStateDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const manifest = path.join(fundStateDir, entry.name, 'fund-state-manifest.json');
    if (fs.existsSync(manifest)) fs.utimesSync(manifest, bumped, bumped);
  }
};

const measureLoopDelay = async (fn) => {
  const h = monitorEventLoopDelay({ resolution: 1 });
  h.enable();
  let start = 0;
  let wallMs = 0;
  const value = await new Promise((resolve, reject) => {
    setTimeout(async () => {
      try {
        start = performance.now();
        const result = await fn();
        wallMs = performance.now() - start;
        setTimeout(() => resolve(result), 5);
      } catch (err) {
        reject(err);
      }
    }, 5);
  });
  h.disable();
  return {
    value,
    wallMs,
    maxLagMs: h.max / 1e6,
    p99LagMs: h.percentile(99) / 1e6,
  };
};

const main = async () => {
  const asyncRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-bench-async-'));
  try {
    const asyncFix = await seedFixture(asyncRoot);

    const asyncSnap = await measureLoopDelay(async () => {
      const pauseStart = performance.now();
      const snapped = await snapshotFundStateBackupAsync({ paths: asyncFix.paths, now: asyncFix.nextTime });
      const pauseMs = performance.now() - pauseStart;
      if (snapped.success === false) throw new Error(snapped.error);
      if (!snapped.snapshot) throw new Error('empty snapshot');
      const finalized = await finalizeFundStateBackupAsync(snapped.snapshot);
      if (!finalized.success) throw new Error(finalized.error);
      await pruneFundStateBackupsAsync(RETAINED_SNAPSHOTS, { paths: asyncFix.paths });
      return { pauseMs };
    });

    // Invalidate the in-process listing cache seeded during fixture setup so
    // coldCacheListing measures full async validation from disk.
    bumpManifestMtimes(asyncFix.paths.dataDir);
    const asyncList = await measureLoopDelay(async () => listFundStateBackupsAsync({ paths: asyncFix.paths, cached: true }));

    console.log(JSON.stringify({
      fixture: { funds: FUNDS.length, retainedSnapshots: RETAINED_SNAPSHOTS },
      snapshot: {
        splitAsync: {
          enginePauseMs: Number(asyncSnap.value.pauseMs.toFixed(2)),
          totalWallMs: Number(asyncSnap.wallMs.toFixed(2)),
          maxEventLoopLagMs: Number(asyncSnap.maxLagMs.toFixed(2)),
        },
      },
      coldCacheListing: {
        async: {
          snapshots: asyncList.value.length,
          wallMs: Number(asyncList.wallMs.toFixed(2)),
          maxEventLoopLagMs: Number(asyncList.maxLagMs.toFixed(2)),
        },
      },
    }, null, 2));
  } finally {
    fs.rmSync(asyncRoot, { recursive: true, force: true });
  }
};

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = { main };
