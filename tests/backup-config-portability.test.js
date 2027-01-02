// @ts-check
// Covers issue #430: data/config.json stores only the DIFF against the
// machine-local base config.json, so an archive of the data directory alone
// carries no fund identity. Restoring onto a machine with a different base
// silently adopted the destination's pair/allocation while the restored state
// files described the original fund.
//
// Every case below runs entirely inside temp directories (source install,
// destination install, and their separate base config files) so nothing here
// can touch the live install's data or configuration.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { createBackup, inspectBackup, MANIFEST_FILENAME } = require('../src/backup/backup-service');
const { restoreBackup } = require('./helpers/restore-backup');
const { GLOBAL_DEFAULTS } = require('../src/config/config-schema');
const { readStoredConfig } = require('../src/config/config-reader');
const { createUpDownSettings } = require('../src/config/settings/updown');
const { createArbitrageSettings, ARBITRAGE_DEFAULTS } = require('../src/config/settings/arbitrage');
const {
  buildConfigSnapshot,
  validateConfigSnapshot,
  CONFIG_SNAPSHOT_VERSION,
  CONFIG_SNAPSHOT_FIELD_REVISION,
  SNAPSHOT_FUND_KEYS,
  SNAPSHOT_REGIME_KEYS,
  SNAPSHOT_GLOBAL_KEYS,
} = require('../src/config/config-snapshot');
const {
  normalizeToMultiExchange,
  normalizeExchangeBlock,
  REGIME_DEFAULTS,
  GLOBAL_KEYS_EXCLUDED_FROM_FUND_CONFIG,
  GLOBAL_SECRET_KEYS,
} = require('../src/config/config-utils');

/** A source install whose ONLY fund lives in the machine-local base config. */
const SOURCE_BASE = {
  exchanges: {
    coinbase: {
      pairs: {
        'ETH-USDC': {
          productId: 'ETH-USDC',
          totalAllocation: 1234,
          enabled: true,
          dryRun: false,
          sellMarkupPercent: 7,
          regime: { enabled: true, baseSizeUsdc: 77, maxCycleBuys: 9 },
        },
      },
    },
  },
  global: { schedulerInterval: 15000 },
};

/** A fresh clone's shipped defaults: a different pair and a different size. */
const DEST_BASE = {
  exchanges: {
    coinbase: {
      pairs: {
        'BTC-USDC': { productId: 'BTC-USDC', totalAllocation: 10000, enabled: false, dryRun: true },
      },
    },
  },
  global: { schedulerInterval: 30000 },
};

let root;
/** @type {Array<string>} */
const roots = [];

const writeJson = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
};

/**
 * Materialize an install: a data directory plus its own base config file.
 * @param {string} name
 * @param {Object} baseConfig
 * @param {Object} [userOverride]
 */
const makeInstall = (name, baseConfig, userOverride = {}) => {
  const dataDir = path.join(root, name, 'data');
  const baseConfigFile = path.join(root, name, 'config.json');
  fs.mkdirSync(dataDir, { recursive: true });
  writeJson(baseConfigFile, baseConfig);
  writeJson(path.join(dataDir, 'config.json'), userOverride);
  return { dataDir, baseConfigFile, paths: { dataDir, baseConfigFile } };
};

/** Effective configuration of an install, read from disk. */
const effectiveConfig = ({ dataDir, baseConfigFile }) => normalizeToMultiExchange(
  readStoredConfig({ baseConfigFile, userConfigFile: path.join(dataDir, 'config.json') }).config,
);

/** Fund identities (exchange/pair) an install would actually run. */
const fundIdentities = (install) => {
  const config = effectiveConfig(install);
  return Object.entries(config.exchanges || {}).flatMap(([exchange, block]) =>
    Object.keys(normalizeExchangeBlock(block).pairs || {}).map((pair) => `${exchange}/${pair}`));
};

/** Copy an archive from one install's backups dir into another's. */
const transferArchive = (from, to, filename) => {
  const dest = path.join(to.dataDir, 'backups');
  fs.mkdirSync(dest, { recursive: true });
  fs.copyFileSync(path.join(from.dataDir, 'backups', filename), path.join(dest, filename));
};

/** Build a manifest-less archive the way pre-#430 builds did. */
const makeLegacyArchive = (install, filename) => {
  const zipPath = path.join(install.dataDir, 'backups', filename);
  fs.mkdirSync(path.dirname(zipPath), { recursive: true });
  const result = spawnSync('zip', ['-r', '-q', zipPath, '.', '-x', 'backups/*'], { cwd: install.dataDir });
  assert.equal(result.status, 0, 'legacy fixture archive must build');
  return filename;
};

/** Rewrite an archive's manifest to an arbitrary payload. */
const replaceManifest = (install, filename, contents) => {
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-manifest-fixture-'));
  fs.writeFileSync(path.join(staging, MANIFEST_FILENAME), contents);
  const result = spawnSync('zip', ['-q', '-g', path.join(install.dataDir, 'backups', filename), MANIFEST_FILENAME], { cwd: staging });
  fs.rmSync(staging, { recursive: true, force: true });
  assert.equal(result.status, 0, 'manifest fixture rewrite must succeed');
};

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-backup-portability-'));
  roots.push(root);
});

afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('placement-intent ownership portability (#1793)', () => {
  const fundPath = path.join('coinbase', 'ETH-USDC');
  const ownershipNames = [
    'placement-intents.json.lock',
    'placement-intents.json.lock.new-123-fixture',
    'placement-intents.json.lock.reclaim',
  ];
  const unresolved = { id: 'unresolved-source-order', status: 'unresolved', clientOrderId: 'pending-client-order' };
  const seedSource = () => {
    const source = makeInstall('source', SOURCE_BASE);
    writeJson(path.join(source.dataDir, fundPath, 'placement-intents.json'), { version: 1, intents: [unresolved] });
    for (const name of ownershipNames) {
      if (name.endsWith('.reclaim')) fs.mkdirSync(path.join(source.dataDir, fundPath, name), { recursive: true });
      else writeJson(path.join(source.dataDir, fundPath, name, 'owner.json'), { host: 'foreign-fixture-host', pid: 123, token: name });
    }
    // Similar names and the same basename outside the fund slot are data,
    // not a placement-intent owner. Do not use a substring/prefix exclusion.
    for (const rel of [
      path.join(fundPath, 'placement-intents.json.lock.notes'),
      path.join(fundPath, 'placement-intents.json.lock.reclaim-notes'),
      path.join(fundPath, 'notes', 'placement-intents.json.lock'),
      path.join('placement-intents.json.lock'),
    ]) writeJson(path.join(source.dataDir, rel, 'keep.json'), { keep: true });
    return source;
  };
  const readIntentsAt = (dest, callback) => require('../src/config/fund-paths').withFundDataDirOverride(
    'coinbase', 'ETH-USDC', path.join(dest.dataDir, fundPath), callback,
  );
  // This process's own dispatch adds no blocker, and the restored fund's intent
  // lock can still be taken (synchronously: the override rejects promises).
  const writeOwnDispatch = (storage, unresolved) => {
    const own = { id: 'own-dispatch', instanceId: storage.PROCESS_INSTANCE_ID, status: storage.PLACEMENT_INTENT_STATUS.DISPATCHING };
    storage.savePlacementIntents([unresolved, own], 'coinbase', 'ETH-USDC');
    assert.deepEqual(storage.getBlockingPlacementIntents('coinbase', 'ETH-USDC'), [unresolved]);
    assert.equal(storage.resolvePlacementIntent('coinbase', 'ETH-USDC', own.id)?.id, own.id);
  };

  it('omits only fund ownership artifacts while preserving unresolved intent data', async () => {
    const source = seedSource();
    const created = await createBackup({ paths: source.paths });
    assert.equal(created.success, true, created.error);
    const listing = spawnSync('unzip', ['-Z1', path.join(source.dataDir, 'backups', created.filename)], { encoding: 'utf8' });
    assert.equal(listing.status, 0);
    const entries = listing.stdout.trim().split('\n');
    for (const name of ownershipNames) {
      assert.equal(entries.some((entry) => entry === `${fundPath}/${name}/` || entry.startsWith(`${fundPath}/${name}/`)), false, name);
    }
    assert.ok(entries.includes(`${fundPath}/placement-intents.json`));
    assert.ok(entries.includes(`${fundPath}/placement-intents.json.lock.notes/keep.json`));
    assert.ok(entries.includes(`${fundPath}/placement-intents.json.lock.reclaim-notes/keep.json`));
    assert.ok(entries.includes(`${fundPath}/notes/placement-intents.json.lock/keep.json`));
    assert.ok(entries.includes('placement-intents.json.lock/keep.json'));
    const dest = makeInstall('dest', DEST_BASE);
    transferArchive(source, dest, created.filename);
    assert.equal((await restoreBackup(created.filename, { paths: dest.paths, acceptFundRemoval: true })).success, true);
    const storage = require('../src/storage/placement-intent-storage');
    readIntentsAt(dest, () => {
      assert.deepEqual(storage.loadPlacementIntents('coinbase', 'ETH-USDC'), [unresolved]);
      writeOwnDispatch(storage, unresolved);
    });
  });

  it('filters ownership from older archives and leaves destination owners intact', async () => {
    const source = seedSource();
    const created = await createBackup({ paths: source.paths });
    assert.equal(created.success, true, created.error);
    // Reinsert the exact directories (including entries with no owner file) as
    // an older full backup would have captured them.
    const archive = path.join(source.dataDir, 'backups', created.filename);
    const appended = spawnSync('zip', ['-q', '-r', archive, ...ownershipNames.map((name) => path.join(fundPath, name))], { cwd: source.dataDir });
    assert.equal(appended.status, 0, appended.stderr.toString());
    for (const hasDestinationOwner of [false, true]) {
      const dest = makeInstall(`dest-${hasDestinationOwner}`, DEST_BASE);
      const ownerFile = path.join(dest.dataDir, fundPath, ownershipNames[0], 'owner.json');
      const destinationOwner = { host: 'destination-fixture-host', pid: 456, token: 'keep-live-owner' };
      if (hasDestinationOwner) {
        for (const name of ownershipNames) writeJson(path.join(dest.dataDir, fundPath, name, 'owner.json'), destinationOwner);
      }
      transferArchive(source, dest, created.filename);
      const restored = await restoreBackup(created.filename, { paths: dest.paths, acceptFundRemoval: true });
      assert.equal(restored.success, true, restored.error);
      for (const name of ownershipNames) {
        const ownerDir = path.join(dest.dataDir, fundPath, name);
        assert.equal(fs.existsSync(ownerDir), hasDestinationOwner, name);
        if (hasDestinationOwner) assert.deepEqual(JSON.parse(fs.readFileSync(path.join(ownerDir, 'owner.json'), 'utf8')), destinationOwner);
      }
      assert.equal(fs.existsSync(path.dirname(ownerFile)), hasDestinationOwner);
      if (hasDestinationOwner) assert.deepEqual(JSON.parse(fs.readFileSync(ownerFile, 'utf8')), destinationOwner);
      else readIntentsAt(dest, () => {
        const storage = require('../src/storage/placement-intent-storage');
        writeOwnDispatch(storage, unresolved);
      });
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dest.dataDir, fundPath, 'placement-intents.json.lock.notes', 'keep.json'), 'utf8')), { keep: true });
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dest.dataDir, fundPath, 'notes', 'placement-intents.json.lock', 'keep.json'), 'utf8')), { keep: true });
    }
  });
});

describe('backup config portability — manifest round-trip (#430)', () => {
  it('never archives or restores a legacy base snapshot or the config lock', async () => {
    const { CONFIG_LOCK_DIR } = require('../src/config/config-utils');
    const { LEGACY_BASE_SNAPSHOT_FILENAME } = require('../src/config/config-reader');
    const source = makeInstall('source', SOURCE_BASE);
    writeJson(path.join(source.dataDir, LEGACY_BASE_SNAPSHOT_FILENAME), { ...SOURCE_BASE, secret: 'never-archive-this' });
    fs.mkdirSync(path.join(source.dataDir, CONFIG_LOCK_DIR));
    const created = await createBackup({ paths: source.paths });
    assert.equal(created.success, true, created.error);
    const listing = spawnSync('unzip', ['-Z1', path.join(source.dataDir, 'backups', created.filename)], { encoding: 'utf8' });
    assert.equal(listing.status, 0);
    assert.equal(listing.stdout.includes(LEGACY_BASE_SNAPSHOT_FILENAME), false);
    assert.equal(listing.stdout.includes(CONFIG_LOCK_DIR), false);
    const dest = makeInstall('dest', DEST_BASE);
    transferArchive(source, dest, created.filename);
    // A foreign archive that carries one must not restore it either.
    const staged = path.join(root, 'foreign');
    fs.mkdirSync(staged);
    writeJson(path.join(staged, LEGACY_BASE_SNAPSHOT_FILENAME), SOURCE_BASE);
    const appended = spawnSync('zip', ['-q', '-g', path.join(dest.dataDir, 'backups', created.filename), LEGACY_BASE_SNAPSHOT_FILENAME], { cwd: staged });
    assert.equal(appended.status, 0);
    const restored = await restoreBackup(created.filename, { paths: dest.paths, acceptFundRemoval: true });
    assert.equal(restored.success, true, restored.error);
    assert.equal(fs.existsSync(path.join(dest.dataDir, LEGACY_BASE_SNAPSHOT_FILENAME)), false);
    assert.deepEqual(fundIdentities(dest), ['coinbase/ETH-USDC']);
  });

  it('restores a v2.24.1 manifest that predates additive regime defaults', async () => {
    const source = makeInstall('source', SOURCE_BASE);
    const state = { position: { cycleBuys: 3, totalAsset: 2, totalCostBasis: 1234 } };
    writeJson(path.join(source.dataDir, 'coinbase', 'ETH-USDC', 'regime-state.json'), state);
    const created = await createBackup({ paths: source.paths });
    assert.equal(created.success, true, created.error);

    // v2.24.1 materialized every field then known, but neither of these
    // markers/settings existed. Keep its actual version-1 archive shape.
    const archivedConfig = buildConfigSnapshot(effectiveConfig(source));
    delete archivedConfig.fieldRevision;
    delete archivedConfig.exchanges.coinbase.pairs['ETH-USDC'].regime.fillDriftSweepMs;
    replaceManifest(source, created.filename, JSON.stringify({ manifestVersion: 1, config: archivedConfig }));

    const dest = makeInstall('dest', DEST_BASE);
    transferArchive(source, dest, created.filename);
    const report = await inspectBackup(created.filename, { paths: dest.paths });
    assert.equal(report.compatible, true, report.error);
    assert.equal(report.snapshotFieldRevision, null);
    assert.deepEqual(report.removedFunds.map(({ pair }) => pair), ['BTC-USDC']);

    const refused = await restoreBackup(created.filename, { paths: dest.paths });
    assert.equal(refused.code, 'fund-removal-unacknowledged', 'old archives retain the fund-removal gate');
    const restored = await restoreBackup(created.filename, { paths: dest.paths, acceptFundRemoval: true });
    assert.equal(restored.success, true, restored.error);
    assert.deepEqual(fundIdentities(dest), ['coinbase/ETH-USDC']);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dest.dataDir, 'coinbase', 'ETH-USDC', 'regime-state.json'), 'utf8')), state);
    const fund = buildConfigSnapshot(effectiveConfig(dest)).exchanges.coinbase.pairs['ETH-USDC'];
    assert.equal(fund.totalAllocation, 1234);
    assert.equal(fund.regime.baseSizeUsdc, 77);
    assert.equal(fund.regime.fillDriftSweepMs, REGIME_DEFAULTS.fillDriftSweepMs);
  });

  it('restores the source fund onto a destination whose base defaults differ', async () => {
    const source = makeInstall('source', SOURCE_BASE);
    // Fund state lives under the pair-scoped path; it is meaningless if the
    // destination ends up configured for a different pair.
    writeJson(path.join(source.dataDir, 'coinbase', 'ETH-USDC', 'regime-state.json'), { cycleBuys: 3 });

    const created = await createBackup({ paths: source.paths });
    assert.equal(created.success, true, created.error);

    const dest = makeInstall('dest', DEST_BASE);
    transferArchive(source, dest, created.filename);

    // DEST_BASE's own coinbase/BTC-USDC fund is not in the archive, so this
    // restore removes it — requires the #533 acknowledgement.
    const restored = await restoreBackup(created.filename, { paths: dest.paths, acceptFundRemoval: true });
    assert.equal(restored.success, true, restored.error);
    assert.equal(restored.configRestored, true);
    assert.equal(restored.legacy, false);

    // Fund identity, not just the numbers: the restored state file's path must
    // name a fund the destination is actually configured to run.
    assert.deepEqual(fundIdentities(dest), ['coinbase/ETH-USDC']);
    assert.equal(fs.existsSync(path.join(dest.dataDir, 'coinbase', 'ETH-USDC', 'regime-state.json')), true);

    assert.deepEqual(
      buildConfigSnapshot(effectiveConfig(dest)).exchanges,
      buildConfigSnapshot(effectiveConfig(source)).exchanges,
    );
  });

  it('round-trips a nested multi-pair config without losing enabled/dryRun/capital/strategy', async () => {
    const multiBase = {
      exchanges: {
        coinbase: {
          pairs: {
            'ETH-USDC': { productId: 'ETH-USDC', totalAllocation: 1234, enabled: true, dryRun: false, regime: { enabled: true, baseSizeUsdc: 77 } },
            'SOL-USDC': { productId: 'SOL-USDC', totalAllocation: 555, enabled: false, dryRun: true, regime: { enabled: false, maxCycleBuys: 22, tpMinPercent: 3.5 } },
          },
        },
        gemini: { pairs: { BTCUSD: { productId: 'BTCUSD', totalAllocation: 42, enabled: true, dryRun: true } } },
      },
    };
    const source = makeInstall('source', multiBase);
    const created = await createBackup({ paths: source.paths });
    assert.equal(created.success, true, created.error);

    const dest = makeInstall('dest', DEST_BASE);
    transferArchive(source, dest, created.filename);
    // DEST_BASE's coinbase/BTC-USDC fund is not in the archive — removed.
    assert.equal((await restoreBackup(created.filename, { paths: dest.paths, acceptFundRemoval: true })).success, true);

    assert.deepEqual(fundIdentities(dest).sort(), ['coinbase/ETH-USDC', 'coinbase/SOL-USDC', 'gemini/BTCUSD']);
    const restoredPairs = buildConfigSnapshot(effectiveConfig(dest)).exchanges.coinbase.pairs;
    assert.equal(restoredPairs['SOL-USDC'].totalAllocation, 555);
    assert.equal(restoredPairs['SOL-USDC'].enabled, false);
    assert.equal(restoredPairs['SOL-USDC'].dryRun, true);
    assert.equal(restoredPairs['SOL-USDC'].regime.maxCycleBuys, 22);
    assert.equal(restoredPairs['SOL-USDC'].regime.tpMinPercent, 3.5);
    assert.equal(restoredPairs['ETH-USDC'].enabled, true);
    assert.equal(restoredPairs['ETH-USDC'].dryRun, false);
    assert.deepEqual(
      buildConfigSnapshot(effectiveConfig(dest)).exchanges,
      buildConfigSnapshot(effectiveConfig(source)).exchanges,
    );
  });

  it('round-trips a legacy single-pair (flat) base config', async () => {
    const flatBase = {
      exchanges: {
        coinbase: {
          productId: 'ETH-USDC',
          totalAllocation: 1234,
          enabled: true,
          dryRun: false,
          holdbackPercent: 9,
          regime: { enabled: true, baseSizeUsdc: 88 },
        },
      },
    };
    const source = makeInstall('source', flatBase);
    const created = await createBackup({ paths: source.paths });
    assert.equal(created.success, true, created.error);

    // Destination is ALSO flat, and names a different pair — the worst case.
    const dest = makeInstall('dest', { exchanges: { coinbase: { productId: 'BTC-USDC', totalAllocation: 10000 } } });
    transferArchive(source, dest, created.filename);
    // Destination's own coinbase/BTC-USDC fund is not in the archive — removed.
    assert.equal((await restoreBackup(created.filename, { paths: dest.paths, acceptFundRemoval: true })).success, true);

    assert.deepEqual(fundIdentities(dest), ['coinbase/ETH-USDC']);
    const fund = buildConfigSnapshot(effectiveConfig(dest)).exchanges.coinbase.pairs['ETH-USDC'];
    assert.equal(fund.totalAllocation, 1234);
    assert.equal(fund.holdbackPercent, 9);
    assert.equal(fund.regime.baseSizeUsdc, 88);
  });

  it('writes the complete restored configuration, which later base edits never reach', async () => {
    const source = makeInstall('source', SOURCE_BASE);
    const created = await createBackup({ paths: source.paths });
    const dest = makeInstall('dest', SOURCE_BASE);
    transferArchive(source, dest, created.filename);
    assert.equal((await restoreBackup(created.filename, { paths: dest.paths })).success, true);

    const written = JSON.parse(fs.readFileSync(path.join(dest.dataDir, 'config.json'), 'utf8'));
    assert.equal(written.configFormat, 2);
    assert.deepEqual(Object.keys(written.exchanges.coinbase.pairs), ['ETH-USDC']);
    const restored = effectiveConfig(dest);
    writeJson(dest.baseConfigFile, DEST_BASE);
    assert.deepEqual(effectiveConfig(dest), restored);
  });

  it('drops a destination-only fund the source never had, once the removal is acknowledged', async () => {
    const source = makeInstall('source', SOURCE_BASE);
    const created = await createBackup({ paths: source.paths });
    const dest = makeInstall('dest', {
      exchanges: {
        coinbase: { pairs: { 'BTC-USDC': { productId: 'BTC-USDC', totalAllocation: 10000 } } },
        cryptocom: { pairs: { CRO_USD: { productId: 'CRO_USD', totalAllocation: 500, enabled: true } } },
      },
    });
    transferArchive(source, dest, created.filename);
    assert.equal((await restoreBackup(created.filename, { paths: dest.paths, acceptFundRemoval: true })).success, true);
    assert.deepEqual(fundIdentities(dest), ['coinbase/ETH-USDC']);
  });
});

describe('backup config portability — global settings (#2181)', () => {
  const settings = {
    updown: { priceSource: 'cryptocom' },
    arbitrage: {
      enabled: true,
      alertMinNetBps: 85,
      minAlertNotionalUsd: 750,
      quoteCurrencies: ['USD', 'USDC'],
      venues: { coinbase: { takerFeeBps: 25 }, cryptocom: { takerFeeBps: 35 } },
    },
  };

  it('classifies each fund-excluded global section as secret or portable', () => {
    for (const key of GLOBAL_KEYS_EXCLUDED_FROM_FUND_CONFIG) {
      assert.notEqual(GLOBAL_SECRET_KEYS.includes(key), SNAPSHOT_GLOBAL_KEYS.includes(key), key);
    }
  });

  it('restores the UpDown price source with its state and preserves customized arbitrage settings', async () => {
    const source = makeInstall('source', SOURCE_BASE, { global: settings });
    const state = { priceSource: 'cryptocom' };
    writeJson(path.join(source.dataDir, 'updown-state.json'), state);
    const created = await createBackup({ paths: source.paths });
    assert.equal(created.success, true, created.error);

    const dest = makeInstall('dest', DEST_BASE);
    transferArchive(source, dest, created.filename);
    const restored = await restoreBackup(created.filename, { paths: dest.paths, acceptFundRemoval: true });
    assert.equal(restored.success, true, restored.error);

    const { updown, arbitrage } = effectiveConfig(dest).global;
    assert.deepEqual({ updown, arbitrage }, settings);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dest.dataDir, 'updown-state.json'), 'utf8')), state);
  });

  it('restores the default Coinbase source with its state over a configured Crypto.com source', async () => {
    const source = makeInstall('source', SOURCE_BASE);
    assert.equal(buildConfigSnapshot(effectiveConfig(source)).global.updown, undefined);
    const state = { priceSource: 'coinbase' };
    writeJson(path.join(source.dataDir, 'updown-state.json'), state);
    const created = await createBackup({ paths: source.paths });
    assert.equal(created.success, true, created.error);

    for (const inBase of [false, true]) {
      const dest = makeInstall(
        `dest-${inBase}`,
        inBase ? { ...SOURCE_BASE, global: { ...SOURCE_BASE.global, updown: settings.updown } } : SOURCE_BASE,
        inBase ? {} : { global: { updown: settings.updown } },
      );
      const { getUpDownConfig } = createUpDownSettings({ loadConfig: () => effectiveConfig(dest), mutateConfigAsync: () => assert.fail("unexpected configuration write") });
      assert.equal(getUpDownConfig().priceSource, 'cryptocom');
      transferArchive(source, dest, created.filename);

      const restored = await restoreBackup(created.filename, { paths: dest.paths });
      assert.equal(restored.success, true, restored.error);
      assert.equal(getUpDownConfig().priceSource, 'coinbase');
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dest.dataDir, 'updown-state.json'), 'utf8')), state);
    }
  });

  it('replaces portable sections without keeping destination-only nested settings', async (t) => {
    const archivedGlobal = {
      arbitrage: { enabled: true, venues: { coinbase: { takerFeeBps: 25 } } },
      aggressivenessPresets: { aggressive: { entryOffsetBps: 14 } },
      backup: { maxBackups: 3 },
    };
    const source = makeInstall('source', SOURCE_BASE, { global: archivedGlobal });
    const created = await createBackup({ paths: source.paths });
    assert.equal(created.success, true, created.error);

    const dest = makeInstall('dest', {
      ...SOURCE_BASE,
      global: {
        ...SOURCE_BASE.global,
        arbitrage: { enabled: false, venues: { kraken: { enabled: false } } },
        aggressivenessPresets: { aggressive: { kFactor: 0.4 } },
        backup: { maxBackups: 3, includePriceCache: true },
      },
    }, { global: {
      arbitrage: { venues: { gemini: { takerFeeBps: 60 } } },
      aggressivenessPresets: { aggressive: { trendScale: 0.8 } },
      backup: { enabled: false },
    } });
    transferArchive(source, dest, created.filename);
    const restored = await restoreBackup(created.filename, { paths: dest.paths });
    assert.equal(restored.success, true, restored.error);
    const expectedGlobal = { ...SOURCE_BASE.global, ...archivedGlobal };
    assert.deepEqual(effectiveConfig(dest).global, expectedGlobal);

    // Read from and write to the restored fixture through the regular config
    // facade. Redirect only reads of the checkout's base to the fixture file.
    const paths = require('../src/config/paths');
    const config = require('../src/config/config-utils');
    const dataDir = paths.DATA_DIR;
    const baseFile = config.resolveBaseConfigFile();
    const read = fs.readFileSync;
    t.mock.method(fs, 'readFileSync', (file, ...args) => read(file === baseFile ? dest.baseConfigFile : file, ...args));
    paths.DATA_DIR = dest.dataDir;
    t.after(() => {
      paths.DATA_DIR = dataDir;
      config.invalidateConfigCache();
    });
    assert.deepEqual(config.loadConfig().global, expectedGlobal);
    config.mutateConfig(current => { current.global.schedulerInterval = 42000; });
    assert.deepEqual(config.loadConfig().global, { ...expectedGlobal, schedulerInterval: 42000 });

    // The restored file is complete, so later base edits never reach it.
    const nextBase = JSON.parse(fs.readFileSync(dest.baseConfigFile, 'utf8'));
    delete nextBase.global.arbitrage.venues;
    writeJson(dest.baseConfigFile, nextBase);
    config.invalidateConfigCache();
    assert.deepEqual(config.loadConfig().global, { ...expectedGlobal, schedulerInterval: 42000 });
  });

  it('clears enabled features when the archive used defaults', async () => {
    const sourceBase = { exchanges: SOURCE_BASE.exchanges };
    const source = makeInstall('source', sourceBase);
    assert.deepEqual(buildConfigSnapshot(effectiveConfig(source)).global, {});
    const created = await createBackup({ paths: source.paths });
    assert.equal(created.success, true, created.error);
    const enabled = { simpleDcaEnabled: true, arbitrage: { enabled: true } };

    const overrideDest = makeInstall('override-dest', sourceBase, { global: enabled });
    const baseDest = makeInstall('base-dest', {
      ...sourceBase,
      global: {
        ...enabled,
        schedulerInterval: 50000,
        backup: { enabled: false, maxBackups: 50 },
        aggressivenessPresets: { aggressive: { kFactor: 0.4 } },
      },
    });
    for (const dest of [overrideDest, baseDest]) {
      transferArchive(source, dest, created.filename);
      const restored = await restoreBackup(created.filename, { paths: dest.paths });
      assert.equal(restored.success, true, restored.error);
      const global = effectiveConfig(dest).global;
      const { getArbitrageConfig } = createArbitrageSettings({
        loadConfig: () => ({ global }), mutateConfigAsync: () => assert.fail("unexpected configuration write"), logger: { warn: () => {} },
      });
      assert.equal(global.simpleDcaEnabled ?? GLOBAL_DEFAULTS.simpleDcaEnabled, false);
      assert.equal(getArbitrageConfig().enabled, false);
    }
    // An omitted portable setting is restored as absent, which resolves to its default.
    for (const dest of [overrideDest, baseDest]) assert.deepEqual(effectiveConfig(dest).global, {});
  });

  it('restores a version-1 revision-127 archive and preserves settings that it omitted', async () => {
    const source = makeInstall('source', SOURCE_BASE, { global: settings });
    const created = await createBackup({ paths: source.paths });
    assert.equal(created.success, true, created.error);
    const config = buildConfigSnapshot(effectiveConfig(source));
    config.fieldRevision = 127;
    delete config.global.updown;
    delete config.global.arbitrage;
    replaceManifest(source, created.filename, JSON.stringify({ manifestVersion: 1, config }));

    const dest = makeInstall('dest', DEST_BASE, { global: settings });
    transferArchive(source, dest, created.filename);
    const restored = await restoreBackup(created.filename, { paths: dest.paths, acceptFundRemoval: true });
    assert.equal(restored.success, true, restored.error);
    const { updown, arbitrage } = effectiveConfig(dest).global;
    assert.deepEqual({ updown, arbitrage }, settings);
    assert.deepEqual(fundIdentities(dest), ['coinbase/ETH-USDC']);
  });
});

describe('backup config portability — secrets (#430)', () => {
  it('excludes secret material from the manifest and preserves destination credentials', async () => {
    const source = makeInstall('source', {
      ...SOURCE_BASE,
      global: {
        ...SOURCE_BASE.global,
        notifications: { enabled: true, telegram: { botToken: 'SOURCE-BOT-TOKEN', chatId: 'source-chat' } },
        sentinel: { enabled: true, aiClassification: { apiKey: 'SOURCE-AI-KEY' } },
      },
    });
    const created = await createBackup({ paths: source.paths });
    assert.equal(created.success, true, created.error);

    const archived = spawnSync('unzip', ['-p', path.join(source.dataDir, 'backups', created.filename), MANIFEST_FILENAME]).stdout.toString();
    assert.equal(archived.includes('SOURCE-BOT-TOKEN'), false, 'bot token must never enter the manifest');
    assert.equal(archived.includes('SOURCE-AI-KEY'), false, 'AI key must never enter the manifest');
    const manifest = JSON.parse(archived);
    assert.equal(manifest.config.global.notifications, undefined);
    assert.equal(manifest.config.global.sentinel, undefined);

    const dest = makeInstall('dest', DEST_BASE, {
      global: {
        notifications: { enabled: true, telegram: { botToken: 'DEST-BOT-TOKEN', chatId: 'dest-chat' } },
        sentinel: { enabled: false, aiClassification: { apiKey: 'DEST-AI-KEY' } },
      },
    });
    transferArchive(source, dest, created.filename);
    // DEST_BASE's coinbase/BTC-USDC fund is not in the archive — removed.
    assert.equal((await restoreBackup(created.filename, { paths: dest.paths, acceptFundRemoval: true })).success, true);

    const after = effectiveConfig(dest);
    assert.partialDeepStrictEqual(after.global, {
      notifications: { telegram: { botToken: 'DEST-BOT-TOKEN', chatId: 'dest-chat' } },
      sentinel: { aiClassification: { apiKey: 'DEST-AI-KEY' } },
    });
    // Non-secret globals still travel with the archive.
    assert.equal(after.global.schedulerInterval, 15000);
  });
});

describe('backup config portability — rejected archives (#430)', () => {
  /** Snapshot of every file under a directory, to prove nothing was written. */
  const fingerprint = (dir) => {
    const out = {};
    const walk = (current, rel) => {
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        const next = path.join(current, entry.name);
        const key = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) walk(next, key);
        else out[key] = fs.readFileSync(next, 'utf8');
      }
    };
    walk(dir, '');
    return out;
  };

  it('refuses a legacy archive with no source base, before touching the destination', async () => {
    const source = makeInstall('source', SOURCE_BASE);
    writeJson(path.join(source.dataDir, 'coinbase', 'ETH-USDC', 'regime-state.json'), { cycleBuys: 3 });
    const filename = makeLegacyArchive(source, 'backup-legacy-0001.zip');

    const dest = makeInstall('dest', DEST_BASE);
    transferArchive(source, dest, filename);
    const before = fingerprint(dest.dataDir);

    const result = await restoreBackup(filename, { paths: dest.paths });
    assert.equal(result.success, false);
    assert.equal(result.code, 'legacy-archive-missing-base');
    assert.match(result.error, /No files were changed/);
    assert.deepEqual(fingerprint(dest.dataDir), before, 'destination must be untouched');
  });

  it('restores a legacy archive when the source base config is supplied', async () => {
    const source = makeInstall('source', SOURCE_BASE);
    // A restore that creates data/config.json makes it private whatever the
    // archived file's mode: it now carries the destination's credentials.
    fs.chmodSync(path.join(source.dataDir, 'config.json'), 0o644);
    const filename = makeLegacyArchive(source, 'backup-legacy-0002.zip');

    const dest = makeInstall('dest', DEST_BASE);
    fs.rmSync(path.join(dest.dataDir, 'config.json'));
    transferArchive(source, dest, filename);

    // DEST_BASE's coinbase/BTC-USDC fund is not in the reconstructed source
    // snapshot — removed.
    const result = await restoreBackup(filename, { paths: dest.paths, legacyBaseConfig: SOURCE_BASE, acceptFundRemoval: true });
    assert.equal(result.success, true, result.error);
    assert.equal(result.legacy, true);
    assert.equal(result.configRestored, true);
    assert.deepEqual(fundIdentities(dest), ['coinbase/ETH-USDC']);
    assert.equal(fs.statSync(path.join(dest.dataDir, 'config.json')).mode & 0o777, 0o600);
  });

  it('restores legacy data while preserving the destination override byte-for-byte', async () => {
    const source = makeInstall('source', SOURCE_BASE, { global: { schedulerInterval: 11111 } });
    writeJson(path.join(source.dataDir, 'legacy-state.json'), { restored: true });
    const filename = makeLegacyArchive(source, 'backup-legacy-0003.zip');

    const dest = makeInstall('dest', DEST_BASE, {
      exchanges: { coinbase: { pairs: { 'BTC-USDC': { totalAllocation: 4321, dryRun: true } } } },
      global: { schedulerInterval: 98765 },
    });
    const configFile = path.join(dest.dataDir, 'config.json');
    const before = fs.readFileSync(configFile, 'utf8');
    transferArchive(source, dest, filename);

    const result = await restoreBackup(filename, { paths: dest.paths, acceptLegacyWithoutBase: true });
    assert.equal(result.success, true, result.error);
    assert.equal(result.configRestored, false);
    assert.equal(fs.readFileSync(configFile, 'utf8'), before);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dest.dataDir, 'legacy-state.json'), 'utf8')), { restored: true });
    assert.deepEqual(fundIdentities(dest), ['coinbase/BTC-USDC']);
  });

  it('rejects a future manifest version before touching the destination', async () => {
    const source = makeInstall('source', SOURCE_BASE);
    const created = await createBackup({ paths: source.paths });
    replaceManifest(source, created.filename, JSON.stringify({ manifestVersion: 99, config: { version: 99, exchanges: {} } }));

    const dest = makeInstall('dest', DEST_BASE);
    transferArchive(source, dest, created.filename);
    const before = fingerprint(dest.dataDir);

    const result = await restoreBackup(created.filename, { paths: dest.paths });
    assert.equal(result.success, false);
    assert.equal(result.code, 'manifest-unsupported-version');
    assert.match(result.error, /not supported by this build/);
    assert.deepEqual(fingerprint(dest.dataDir), before);
  });

  it('rejects a malformed manifest before touching the destination', async () => {
    const source = makeInstall('source', SOURCE_BASE);
    const created = await createBackup({ paths: source.paths });
    replaceManifest(source, created.filename, '{ not json');

    const dest = makeInstall('dest', DEST_BASE);
    transferArchive(source, dest, created.filename);
    const before = fingerprint(dest.dataDir);

    const result = await restoreBackup(created.filename, { paths: dest.paths });
    assert.equal(result.success, false);
    assert.equal(result.code, 'manifest-malformed');
    assert.deepEqual(fingerprint(dest.dataDir), before);
  });

  it('rejects a snapshot carrying an unexpected (potentially secret) field', async () => {
    const source = makeInstall('source', SOURCE_BASE);
    const created = await createBackup({ paths: source.paths });
    replaceManifest(source, created.filename, JSON.stringify({
      manifestVersion: 1,
      config: { version: 1, exchanges: {}, global: { notifications: { telegram: { botToken: 'INJECTED' } } } },
    }));

    const dest = makeInstall('dest', DEST_BASE);
    transferArchive(source, dest, created.filename);
    const before = fingerprint(dest.dataDir);

    const result = await restoreBackup(created.filename, { paths: dest.paths });
    assert.equal(result.success, false);
    assert.equal(result.code, 'config-snapshot-invalid');
    assert.match(result.error, /unsupported global field "notifications"/);
    assert.deepEqual(fingerprint(dest.dataDir), before);
  });
});

describe('backup config portability — inspectBackup pre-flight (#430)', () => {
  for (const [name, manifest, error] of /** @type {const} */ ([
    ['missing configuration', { manifestVersion: 1 }, /no valid configuration snapshot/],
    ['null configuration', { manifestVersion: 1, config: null }, /no valid configuration snapshot/],
    ['array configuration', { manifestVersion: 1, config: [] }, /no valid configuration snapshot/],
    ['null manifest', null, /malformed \(not an object\)/],
  ])) {
    it(`reports an archive with ${name} as incompatible`, async () => {
      const source = makeInstall('source', SOURCE_BASE);
      const created = await createBackup({ paths: source.paths });
      assert.equal(created.success, true, created.error);
      replaceManifest(source, created.filename, JSON.stringify(manifest));

      const report = await inspectBackup(created.filename, { paths: source.paths });
      assert.equal(report.success, true);
      assert.equal(report.legacy, false);
      assert.equal(report.compatible, false);
      assert.match(report.error, error);
    });
  }

  it('reports the archived funds and compatibility for a manifest archive', async () => {
    const source = makeInstall('source', SOURCE_BASE);
    const created = await createBackup({ paths: source.paths });
    const dest = makeInstall('dest', DEST_BASE);
    transferArchive(source, dest, created.filename);

    const report = await inspectBackup(created.filename, { paths: dest.paths });
    assert.equal(report.success, true);
    assert.equal(report.legacy, false);
    assert.equal(report.compatible, true);
    assert.equal(report.manifestVersion, 1);
    assert.deepEqual(report.funds, [{
      exchange: 'coinbase', pair: 'ETH-USDC', productId: 'ETH-USDC', totalAllocation: 1234, dryRun: false,
    }]);
    // DEST_BASE's own coinbase/BTC-USDC fund is not in the archive — disclosed
    // as a removal, not silently dropped (issue #533).
    assert.deepEqual(report.removedFunds, [{
      exchange: 'coinbase', pair: 'BTC-USDC', productId: 'BTC-USDC', totalAllocation: 10000, dryRun: true, hasStateOnDisk: false,
    }]);
    // Pre-flight is read-only.
    assert.deepEqual(fundIdentities(dest), ['coinbase/BTC-USDC']);
  });

  it('flags a legacy archive as incompatible with an actionable message', async () => {
    const source = makeInstall('source', SOURCE_BASE);
    const filename = makeLegacyArchive(source, 'backup-legacy-0004.zip');
    const dest = makeInstall('dest', DEST_BASE);
    transferArchive(source, dest, filename);

    const report = await inspectBackup(filename, { paths: dest.paths });
    assert.equal(report.success, true);
    assert.equal(report.legacy, true);
    assert.equal(report.compatible, false);
    assert.equal(report.code, 'legacy-archive-missing-base');
    assert.match(report.error, /predates configuration manifests/);
  });

  it('rejects an invalid filename', async () => {
    assert.deepEqual(await inspectBackup('../evil.zip'), { success: false, error: 'Invalid filename' });
    assert.deepEqual(await inspectBackup('notabackup.zip'), { success: false, error: 'Invalid backup filename format' });
  });
});

describe('backup config portability — disclosing and gating removed funds (#533)', () => {
  /** Snapshot of every file under a directory, to prove nothing was written. */
  const fingerprint = (dir) => {
    const out = {};
    const walk = (current, rel) => {
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        const next = path.join(current, entry.name);
        const key = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) walk(next, key);
        else out[key] = fs.readFileSync(next, 'utf8');
      }
    };
    walk(dir, '');
    return out;
  };

  it('reports both a base-defined and an override-defined destination-only fund in removedFunds', async () => {
    const source = makeInstall('source', SOURCE_BASE);
    const created = await createBackup({ paths: source.paths });

    // BTC-USDC comes from the destination's base config; CRO_USD exists only
    // in its override (data/config.json) — both must be disclosed, since a
    // restore drops the override-defined one just as completely (#533).
    const dest = makeInstall('dest', DEST_BASE, {
      exchanges: { cryptocom: { pairs: { CRO_USD: { productId: 'CRO_USD', totalAllocation: 500, enabled: true } } } },
    });
    // The base-defined fund already has state on disk; the override-defined one does not.
    writeJson(path.join(dest.dataDir, 'coinbase', 'BTC-USDC', 'state.json'), { position: 'live' });
    transferArchive(source, dest, created.filename);

    const report = await inspectBackup(created.filename, { paths: dest.paths });
    assert.equal(report.success, true);
    assert.deepEqual(
      [...report.removedFunds].sort((a, b) => a.pair.localeCompare(b.pair)),
      [
        { exchange: 'coinbase', pair: 'BTC-USDC', productId: 'BTC-USDC', totalAllocation: 10000, dryRun: true, hasStateOnDisk: true },
        { exchange: 'cryptocom', pair: 'CRO_USD', productId: 'CRO_USD', totalAllocation: 500, dryRun: true, hasStateOnDisk: false },
      ],
    );
  });

  it('reports hasStateOnDisk for a removed paper fund that keeps only dry-run-state.json (#3400)', async () => {
    const source = makeInstall('source', SOURCE_BASE);
    const created = await createBackup({ paths: source.paths });
    const dest = makeInstall('dest', DEST_BASE);
    // The base-defined fund is a paper fund: its history lives only in dry-run-state.json.
    writeJson(path.join(dest.dataDir, 'coinbase', 'BTC-USDC', 'dry-run-state.json'), { version: 1 });
    transferArchive(source, dest, created.filename);

    const report = await inspectBackup(created.filename, { paths: dest.paths });
    assert.equal(report.success, true);
    assert.deepEqual(report.removedFunds, [{
      exchange: 'coinbase', pair: 'BTC-USDC', productId: 'BTC-USDC', totalAllocation: 10000, dryRun: true, hasStateOnDisk: true,
    }]);
  });

  it('refuses restoreBackup with fund-removal-unacknowledged and leaves data/config.json byte-identical', async () => {
    const source = makeInstall('source', SOURCE_BASE);
    const created = await createBackup({ paths: source.paths });
    const dest = makeInstall('dest', DEST_BASE);
    transferArchive(source, dest, created.filename);
    const before = fingerprint(dest.dataDir);

    const result = await restoreBackup(created.filename, { paths: dest.paths });
    assert.equal(result.success, false);
    assert.equal(result.code, 'fund-removal-unacknowledged');
    assert.match(result.error, /coinbase\/BTC-USDC/);
    assert.match(result.error, /No files were changed/);
    assert.deepEqual(fingerprint(dest.dataDir), before, 'destination must be untouched');
    assert.deepEqual(fundIdentities(dest), ['coinbase/BTC-USDC']);
  });

  it('rejects an unseen removal even when confirming another fund, then accepts the reviewed list', async () => {
    const source = makeInstall('source', SOURCE_BASE);
    const created = await createBackup({ paths: source.paths });
    const dest = makeInstall('dest', DEST_BASE);
    transferArchive(source, dest, created.filename);

    const refused = await restoreBackup(created.filename, {
      paths: dest.paths, acceptFundRemoval: true, acknowledgedRemovedFunds: ['coinbase/SOL-USDC'],
    });
    assert.equal(refused.code, 'fund-removal-unacknowledged');
    assert.deepEqual(fundIdentities(dest), ['coinbase/BTC-USDC']);

    const restored = await restoreBackup(created.filename, {
      paths: dest.paths, acknowledgedRemovedFunds: ['coinbase/BTC-USDC'],
    });
    assert.equal(restored.success, true, restored.error);
    assert.deepEqual(fundIdentities(dest), ['coinbase/ETH-USDC']);
  });

  it('succeeds and drops the fund once acceptFundRemoval is set', async () => {
    const source = makeInstall('source', SOURCE_BASE);
    const created = await createBackup({ paths: source.paths });
    const dest = makeInstall('dest', DEST_BASE);
    transferArchive(source, dest, created.filename);

    const result = await restoreBackup(created.filename, { paths: dest.paths, acceptFundRemoval: true });
    assert.equal(result.success, true, result.error);
    assert.equal(result.configRestored, true);
    assert.deepEqual(fundIdentities(dest), ['coinbase/ETH-USDC']);
  });
});

describe('backup configuration snapshot fund identity', () => {
  it('uses the fund pair when an older stored config has a blank product ID', () => {
    for (const productId of ['', '   ']) {
      const snapshot = buildConfigSnapshot({
        exchanges: { coinbase: { pairs: { 'ETH-USDC': { productId } } } },
      });
      assert.equal(snapshot.exchanges.coinbase.pairs['ETH-USDC'].productId, 'ETH-USDC');
      assert.equal(validateConfigSnapshot(snapshot).valid, true);
    }
  });
});

// Covers issue #567: the snapshot allowlists are derived from the live defaults
// objects, so they widen on every ordinary feature commit while
// CONFIG_SNAPSHOT_VERSION deliberately stays put. A second marker —
// CONFIG_SNAPSHOT_FIELD_REVISION — lets an older build recognize "written by a
// newer build" and ignore the one knob it does not know instead of refusing the
// entire restore.
describe('backup config portability — newer-build archives (#567)', () => {
  /** Rewrite an archive's manifest with the install's own snapshot, mutated. */
  const remanifest = (install, filename, mutate) => {
    const config = buildConfigSnapshot(effectiveConfig(install));
    mutate(config);
    replaceManifest(install, filename, JSON.stringify({
      manifestVersion: 1, createdAt: new Date().toISOString(), config,
    }));
  };

  /** An archive from a build that added one regime knob and one fund field. */
  const newerBuildArchive = (install, filename, revision = CONFIG_SNAPSHOT_FIELD_REVISION + 1) =>
    remanifest(install, filename, (config) => {
      config.fieldRevision = revision;
      const fund = config.exchanges.coinbase.pairs['ETH-USDC'];
      fund.someNewFundField = 'from-the-future';
      fund.regime.someNewKnob = 42;
    });

  /** The destination's override file, verbatim. */
  const overrideText = (install) => fs.readFileSync(path.join(install.dataDir, 'config.json'), 'utf8');

  it('emits both markers and keeps the field revision in step with the allowlists', async () => {
    assert.equal(
      CONFIG_SNAPSHOT_FIELD_REVISION,
      // Two per retired regime field: celestialEnabled, tpUpdateThresholdPct and
      // the Auto Aggressiveness switch, multiplier and governor settings.
      SNAPSHOT_FUND_KEYS.length + SNAPSHOT_REGIME_KEYS.length + SNAPSHOT_GLOBAL_KEYS.length + 14,
    );
    const snapshot = buildConfigSnapshot({});
    assert.equal(snapshot.version, CONFIG_SNAPSHOT_VERSION);
    assert.equal(snapshot.fieldRevision, CONFIG_SNAPSHOT_FIELD_REVISION);
  });

  it('restores a v1 archive containing the retired cancel rate limit', async () => {
    const source = makeInstall('source', SOURCE_BASE);
    const created = await createBackup({ paths: source.paths });
    remanifest(source, created.filename, (config) => {
      config.exchanges.coinbase.pairs['ETH-USDC'].regime.cancelRateLimitMs = 1000;
    });

    const dest = makeInstall('dest', DEST_BASE);
    transferArchive(source, dest, created.filename);
    const result = await restoreBackup(created.filename, { paths: dest.paths, acceptFundRemoval: true });

    assert.equal(result.success, true, result.error);
    assert.equal(result.configRestored, true);
    assert.deepEqual(fundIdentities(dest), ['coinbase/ETH-USDC']);
  });

  it('restores a v1 archive containing the retired regime enabled flag', async () => {
    const source = makeInstall('source', SOURCE_BASE);
    const created = await createBackup({ paths: source.paths });
    remanifest(source, created.filename, (config) => {
      config.exchanges.coinbase.pairs['ETH-USDC'].regime.enabled = true;
    });

    const dest = makeInstall('dest', DEST_BASE);
    transferArchive(source, dest, created.filename);
    const result = await restoreBackup(created.filename, { paths: dest.paths, acceptFundRemoval: true });

    assert.equal(result.success, true, result.error);
    assert.equal(result.configRestored, true);
    assert.deepEqual(fundIdentities(dest), ['coinbase/ETH-USDC']);
  });

  it('restores an older archive containing the retired celestial setting', async () => {
    const source = makeInstall('source', SOURCE_BASE);
    const created = await createBackup({ paths: source.paths });
    remanifest(source, created.filename, (config) => {
      config.fieldRevision = CONFIG_SNAPSHOT_FIELD_REVISION - 1;
      config.exchanges.coinbase.pairs['ETH-USDC'].regime.celestialEnabled = false;
    });

    const dest = makeInstall('dest', DEST_BASE);
    transferArchive(source, dest, created.filename);
    const result = await restoreBackup(created.filename, { paths: dest.paths, acceptFundRemoval: true });

    assert.equal(result.success, true, result.error);
    assert.equal(result.configRestored, true);
    assert.doesNotMatch(overrideText(dest), /celestialEnabled/);
  });

  it('restores an older archive containing the retired TP Update Threshold setting', async () => {
    const source = makeInstall('source', SOURCE_BASE);
    const created = await createBackup({ paths: source.paths });
    remanifest(source, created.filename, (config) => {
      config.fieldRevision = CONFIG_SNAPSHOT_FIELD_REVISION - 2;
      config.exchanges.coinbase.pairs['ETH-USDC'].regime.tpUpdateThresholdPct = 0.5;
    });

    const dest = makeInstall('dest', DEST_BASE);
    transferArchive(source, dest, created.filename);
    const result = await restoreBackup(created.filename, { paths: dest.paths, acceptFundRemoval: true });

    assert.equal(result.success, true, result.error);
    assert.equal(result.configRestored, true);
    assert.doesNotMatch(overrideText(dest), /tpUpdateThresholdPct/);
  });

  it('restores an older archive containing the retired Auto Aggressiveness settings', async () => {
    const source = makeInstall('source', SOURCE_BASE);
    const created = await createBackup({ paths: source.paths });
    remanifest(source, created.filename, (config) => {
      config.fieldRevision = CONFIG_SNAPSHOT_FIELD_REVISION - 6;
      Object.assign(config.exchanges.coinbase.pairs['ETH-USDC'].regime, {
        autoAggressivenessEnabled: true,
        autoAggressivenessMinMult: 0.5, autoAggressivenessMaxMult: 1.5,
        autoAggressivenessGovernorStart: 0.4, autoAggressivenessGovernorEnd: 0.9,
      });
    });

    const dest = makeInstall('dest', DEST_BASE);
    transferArchive(source, dest, created.filename);
    const result = await restoreBackup(created.filename, { paths: dest.paths, acceptFundRemoval: true });

    assert.equal(result.success, true, result.error);
    assert.equal(result.configRestored, true);
    assert.doesNotMatch(overrideText(dest), /autoAggressiveness/);
    assert.doesNotMatch(overrideText(dest), /"cashPacingEnabled":true/);
  });

  it('restores a higher-revision archive, dropping and reporting the fields it does not know', async () => {
    const source = makeInstall('source', SOURCE_BASE);
    const created = await createBackup({ paths: source.paths });
    newerBuildArchive(source, created.filename);

    const dest = makeInstall('dest', DEST_BASE);
    transferArchive(source, dest, created.filename);

    const warnings = [];
    const result = await restoreBackup(created.filename, {
      paths: dest.paths,
      acceptFundRemoval: true,
      logger: { info: () => {}, warn: (message) => warnings.push(message), error: () => {} },
    });
    assert.equal(result.success, true, result.error);
    assert.equal(result.configRestored, true);
    assert.deepEqual(
      [...result.droppedFields].sort(),
      ['coinbase/ETH-USDC.regime.someNewKnob', 'coinbase/ETH-USDC.someNewFundField'],
    );
    assert.equal(warnings.filter(w => w.includes('someNewKnob')).length, 1);

    // The archived fund still lands intact — only the unknown knobs are gone.
    assert.deepEqual(fundIdentities(dest), ['coinbase/ETH-USDC']);
    assert.doesNotMatch(overrideText(dest), /someNewKnob|someNewFundField/);
    assert.equal(JSON.parse(overrideText(dest)).exchanges.coinbase.pairs['ETH-USDC'].totalAllocation, 1234);
  });

  it('still rejects the same unknown keys at the current or an older field revision', async () => {
    for (const revision of [CONFIG_SNAPSHOT_FIELD_REVISION, CONFIG_SNAPSHOT_FIELD_REVISION - 1]) {
      const source = makeInstall(`source-${revision}`, SOURCE_BASE);
      const created = await createBackup({ paths: source.paths });
      newerBuildArchive(source, created.filename, revision);

      const dest = makeInstall(`dest-${revision}`, DEST_BASE);
      transferArchive(source, dest, created.filename);
      const before = overrideText(dest);

      const result = await restoreBackup(created.filename, { paths: dest.paths, acceptFundRemoval: true });
      assert.equal(result.success, false, `revision ${revision} must stay fatal`);
      assert.equal(result.code, 'config-snapshot-invalid');
      assert.match(result.error, /carries unsupported field "someNewFundField"/);
      assert.equal(overrideText(dest), before, 'destination must be untouched');
    }
  });

  it('never persists a credential-bearing global key a newer-build archive carries', async () => {
    const source = makeInstall('source', SOURCE_BASE);
    const created = await createBackup({ paths: source.paths });
    remanifest(source, created.filename, (config) => {
      config.fieldRevision = CONFIG_SNAPSHOT_FIELD_REVISION + 1;
      // `notifications` holds the Telegram bot token and is deliberately outside
      // the allowlist. Tolerating a newer build's extra fields must NOT become a
      // way to smuggle one into data/config.json.
      config.global.notifications = { telegram: { botToken: 'INJECTED' } };
    });

    const dest = makeInstall('dest', DEST_BASE);
    transferArchive(source, dest, created.filename);

    const result = await restoreBackup(created.filename, { paths: dest.paths, acceptFundRemoval: true });
    assert.equal(result.success, true, result.error);
    assert.deepEqual(result.droppedFields, ['global.notifications']);
    assert.doesNotMatch(overrideText(dest), /INJECTED|notifications/);
  });

  it('inspectBackup reports a higher-revision archive as compatible with a warning', async () => {
    const source = makeInstall('source', SOURCE_BASE);
    const created = await createBackup({ paths: source.paths });
    newerBuildArchive(source, created.filename);

    const dest = makeInstall('dest', DEST_BASE);
    transferArchive(source, dest, created.filename);

    const report = await inspectBackup(created.filename, { paths: dest.paths });
    assert.equal(report.success, true);
    assert.equal(report.compatible, true);
    assert.equal(report.error, undefined);
    assert.equal(report.snapshotFieldRevision, CONFIG_SNAPSHOT_FIELD_REVISION + 1);
    assert.deepEqual(
      [...report.droppedFields].sort(),
      ['coinbase/ETH-USDC.regime.someNewKnob', 'coinbase/ETH-USDC.someNewFundField'],
    );
    // The archive's own funds are still disclosed normally.
    assert.deepEqual(report.funds.map(f => `${f.exchange}/${f.pair}`), ['coinbase/ETH-USDC']);
  });

  it('reports no dropped fields for an ordinary same-build archive', async () => {
    const source = makeInstall('source', SOURCE_BASE);
    const created = await createBackup({ paths: source.paths });
    const dest = makeInstall('dest', DEST_BASE);
    transferArchive(source, dest, created.filename);

    assert.deepEqual((await inspectBackup(created.filename, { paths: dest.paths })).droppedFields, []);
    const result = await restoreBackup(created.filename, { paths: dest.paths, acceptFundRemoval: true });
    assert.equal(result.success, true, result.error);
    assert.deepEqual(result.droppedFields, []);
  });
});

// DCA consolidation settings are not in DEFAULTS (absent means off), so they
// were missing from the allowlist and every restore turned them off (#1420).
describe('backup config portability — DCA consolidation settings (#1420)', () => {
  const PRE_1420_FIELD_REVISION = 120;
  const dcaBase = (consolidation) => ({
    exchanges: {
      gemini: { pairs: { BTCUSD: { productId: 'BTCUSD', totalAllocation: 500, enabled: true, dryRun: false, ...consolidation } } },
    },
  });
  const restoredFund = (install) => effectiveConfig(install).exchanges.gemini.pairs.BTCUSD;
  // The former Simple DCA engine treated an absent setting exactly like its off value.
  const consolidationOf = (fund) => ({
    consolidateAfterOrders: fund.consolidateAfterOrders ?? 0,
    consolidateInterval: fund.consolidateInterval ?? 'never',
  });

  /** Rewrite an archive's manifest the way a pre-#1420 build wrote it. */
  const asPre1420Archive = (install, filename) => {
    const config = buildConfigSnapshot(effectiveConfig(install));
    config.fieldRevision = PRE_1420_FIELD_REVISION;
    for (const block of Object.values(config.exchanges)) {
      for (const fund of Object.values(block.pairs)) {
        delete fund.consolidateAfterOrders;
        delete fund.consolidateInterval;
      }
    }
    replaceManifest(install, filename, JSON.stringify({ manifestVersion: 1, config }));
  };

  it('round-trips consolidation settings onto a destination whose base has none', async () => {
    const source = makeInstall('source', dcaBase({ consolidateAfterOrders: 40, consolidateInterval: 'weekly' }));
    const created = await createBackup({ paths: source.paths });
    assert.equal(created.success, true, created.error);
    const archived = buildConfigSnapshot(effectiveConfig(source)).exchanges.gemini.pairs.BTCUSD;
    assert.equal(archived.consolidateAfterOrders, 40);
    assert.equal(archived.consolidateInterval, 'weekly');

    for (const [name, destBase] of /** @type {const} */ ([['plain', DEST_BASE], ['off', dcaBase({ consolidateAfterOrders: 0, consolidateInterval: 'never' })]])) {
      const dest = makeInstall(`dest-${name}`, destBase);
      transferArchive(source, dest, created.filename);
      const restored = await restoreBackup(created.filename, { paths: dest.paths, acceptFundRemoval: true });
      assert.equal(restored.success, true, restored.error);
      const fund = restoredFund(dest);
      assert.equal(fund.consolidateAfterOrders, 40, name);
      assert.equal(fund.consolidateInterval, 'weekly', name);
    }
  });

  it('restores consolidation onto a destination that already has the same settings', async () => {
    for (const consolidation of [
      { consolidateAfterOrders: 0, consolidateInterval: 'never' },
      { consolidateAfterOrders: 40, consolidateInterval: 'weekly' },
    ]) {
      const tag = `${consolidation.consolidateAfterOrders}-${consolidation.consolidateInterval}`;
      const source = makeInstall(`source-${tag}`, dcaBase(consolidation));
      const created = await createBackup({ paths: source.paths });
      const dest = makeInstall(`dest-${tag}`, dcaBase(consolidation));
      transferArchive(source, dest, created.filename);
      const restored = await restoreBackup(created.filename, { paths: dest.paths });
      assert.equal(restored.success, true, restored.error);
      assert.deepEqual(consolidationOf(restoredFund(dest)), consolidation, tag);
    }
  });

  it('keeps consolidation off when the destination global block turns it on', async () => {
    const source = makeInstall('source', dcaBase({}));
    const created = await createBackup({ paths: source.paths });
    const dest = makeInstall('dest', { ...dcaBase({}), global: { consolidateAfterOrders: 25, consolidateInterval: 'daily' } });
    transferArchive(source, dest, created.filename);
    const restored = await restoreBackup(created.filename, { paths: dest.paths });
    assert.equal(restored.success, true, restored.error);
    const { consolidateAfterOrders, consolidateInterval } = restoredFund(dest);
    assert.deepEqual({ consolidateAfterOrders, consolidateInterval }, { consolidateAfterOrders: 0, consolidateInterval: 'never' });
  });

  it('restores a pre-#1420 archive onto a base with consolidation off', async () => {
    const source = makeInstall('source', dcaBase({ consolidateAfterOrders: 0, consolidateInterval: 'never' }));
    const created = await createBackup({ paths: source.paths });
    asPre1420Archive(source, created.filename);

    const dest = makeInstall('dest', dcaBase({ consolidateAfterOrders: 0, consolidateInterval: 'never' }));
    transferArchive(source, dest, created.filename);
    const restored = await restoreBackup(created.filename, { paths: dest.paths });
    assert.equal(restored.success, true, restored.error);
    assert.deepEqual(restored.droppedFields, []);
    assert.deepEqual(consolidationOf(restoredFund(dest)), { consolidateAfterOrders: 0, consolidateInterval: 'never' });
  });

  it('restores a pre-#1420 archive onto a base with consolidation on, leaving it off', async () => {
    const source = makeInstall('source', dcaBase({}));
    const created = await createBackup({ paths: source.paths });
    asPre1420Archive(source, created.filename);

    const dest = makeInstall('dest', dcaBase({ consolidateAfterOrders: 25, consolidateInterval: 'daily' }));
    transferArchive(source, dest, created.filename);
    const restored = await restoreBackup(created.filename, { paths: dest.paths });
    assert.equal(restored.success, true, restored.error);
    assert.deepEqual(consolidationOf(restoredFund(dest)), { consolidateAfterOrders: 0, consolidateInterval: 'never' });
    assert.deepEqual(
      buildConfigSnapshot(effectiveConfig(dest)).exchanges,
      buildConfigSnapshot(effectiveConfig(source)).exchanges,
    );
  });
});
