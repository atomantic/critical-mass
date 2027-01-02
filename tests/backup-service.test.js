// @ts-check
// Covers issue #396: missing zip/unzip binaries must surface a real error
// (not "Unknown zip error"), and temp-dir cleanup must use fs.rmSync
// instead of shelling out to /bin/rm.
// Covers issue #404: archive creation must exclude credentials, restore must
// never clobber live credential files, and deleteBackupAsync/restoreBackup must
// reject path traversal and symlink attacks; pruneBackups must enforce retention.
const { describe, it, before, beforeEach, afterEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');

// The service's list/prune entry points use module-level paths. Bind this
// isolated test process to a temporary data root before loading the service;
// no test may enumerate, overwrite, or prune the operator's actual backups.
const pathsModule = require('../src/config/paths');
const originalPaths = { ...pathsModule };
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-backup-service-test-'));
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
Object.assign(pathsModule, { DATA_DIR, BACKUP_DIR });

const {
  snapshotBackup,
  finalizeBackup,
  createBackup,
  listBackups,
  deleteBackupAsync,
  pruneBackups,
  inspectBackup,
  getNewestBackupTimeAsync,
} = require('../src/backup/backup-service');
const { restoreBackup } = require('./helpers/restore-backup');
const { isRestoreSkippedPath, spawnAsync } = require('../src/backup/backup-common');
const { GLOBAL_DEFAULTS } = require('../src/config/config-utils');
Object.assign(pathsModule, originalPaths);
after(() => fs.rmSync(DATA_DIR, { recursive: true, force: true }));

// All fixtures and archive operations stay inside the temporary data root.
const TEST_FILE = path.join(DATA_DIR, '__backup_service_test__.json');
const originalPath = process.env.PATH;
const ATOMIC_TEMP_SUFFIX = '.123.550e8400-e29b-41d4-a716-446655440000.tmp';
const CREDENTIAL_TEMP_ENTRIES = [
  'coinbase-keys.json',
  'exchange-fixtures/pair/gemini-keys.json',
  'config.json',
].map((name) => `${name}${ATOMIC_TEMP_SUFFIX}`);

const cleanupTestFile = () => {
  if (fs.existsSync(TEST_FILE)) fs.unlinkSync(TEST_FILE);
};

// Lists entry names inside a zip archive (via `unzip -Z1`, zipinfo short form)
// so tests can assert on exclusion without going through restoreBackup.
const listZipEntries = (zipPath) => {
  const result = spawnSync('unzip', ['-Z1', zipPath]);
  return result.stdout.toString().split('\n').filter(Boolean);
};

// Removes a set of absolute file/dir paths if they exist, ignoring missing ones.
const removeAll = (paths) => {
  for (const p of paths) {
    fs.rmSync(p, { recursive: true, force: true });
  }
};

describe('backup configuration JSON diagnostics', () => {
  const root = path.join(DATA_DIR, 'diagnostic-fixture');
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const corruptFile of ['base', 'user']) {
    for (const malformed of ['SECRET820', '{"token":"SECRET820","bad":SECRET820}']) {
      it(`rejects malformed ${corruptFile} config without credential excerpts (${malformed.length})`, async () => {
        const dataDir = path.join(root, 'data');
        const baseConfigFile = path.join(root, 'base.json');
        fs.mkdirSync(dataDir, { recursive: true });
        fs.writeFileSync(baseConfigFile, '{}');
        const paths = { dataDir, baseConfigFile };
        const archive = await createBackup({ paths });
        assert.equal(archive.success, true);
        fs.writeFileSync(corruptFile === 'base' ? baseConfigFile : path.join(dataDir, 'config.json'), malformed);
        for (const result of [await createBackup({ paths }), await inspectBackup(archive.filename, { paths })]) {
          assert.equal(result.success, false);
          assert.ok(result.error.includes('ERR_INVALID_JSON'));
          assert.ok(!JSON.stringify(result).includes('SECRET820'));
        }
      });
    }
  }
  it('distinguishes I/O errors from invalid JSON without forwarding native messages', async () => {
    fs.mkdirSync(path.join(root, 'base.json'), { recursive: true });
    const result = await createBackup({ paths: { dataDir: path.join(root, 'data'), baseConfigFile: path.join(root, 'base.json') } });
    assert.equal(result.success, false);
    assert.ok(result.error.includes('unable to read JSON'));
    assert.ok(!result.error.includes('ERR_INVALID_JSON'));
  });
});

describe('backup-service — createBackup cleanup when the manifest cannot be staged', () => {
  const root = path.join(DATA_DIR, 'manifest-staging-fixture');
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('reports the failure and leaves no temporary archive behind', async (t) => {
    const dataDir = path.join(root, 'data');
    const baseConfigFile = path.join(root, 'base.json');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'state.json'), '{}');
    fs.writeFileSync(baseConfigFile, '{}');
    const realWrite = fs.promises.writeFile;
    t.mock.method(fs.promises, 'writeFile', /** @type {(...args: Parameters<typeof realWrite>) => ReturnType<typeof realWrite>} */ (async (file, ...rest) => {
      if (String(file).endsWith('backup-manifest.json')) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      return realWrite(file, ...rest);
    }));

    const result = await createBackup({ paths: { dataDir, baseConfigFile } });
    assert.equal(result.success, false);
    assert.match(result.error, /Failed to write backup manifest: ENOSPC/);
    assert.deepEqual(fs.readdirSync(path.join(dataDir, 'backups')), []);
  });
});

describe('backup-service — empty data directory after exclusions (zip exit 12)', () => {
  const root = path.join(DATA_DIR, 'empty-data-fixture');
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('publishes a manifest-only archive that listBackups and inspectBackup accept', async () => {
    const dataDir = path.join(root, 'data');
    const baseConfigFile = path.join(root, 'base.json');
    const paths = { dataDir, baseConfigFile };
    fs.mkdirSync(dataDir, { recursive: true });
    // Credentials are excluded from every archive, so this live data dir has no entries to zip.
    fs.writeFileSync(path.join(dataDir, 'coinbase-keys.json'), '{"apiKey":"secret"}');
    fs.writeFileSync(baseConfigFile, JSON.stringify({ exchanges: {} }));

    const result = await createBackup({ paths });
    assert.equal(result.success, true, result.error);
    const archivePath = path.join(dataDir, 'backups', result.filename);
    assert.deepEqual(listZipEntries(archivePath), ['backup-manifest.json'], 'only the configuration manifest is archived');

    const inspected = await inspectBackup(result.filename, { paths });
    assert.equal(inspected.success, true, inspected.error);

    // listBackups scans the global backups directory, so publish a copy there to exercise it.
    const globalCopy = path.join(BACKUP_DIR, result.filename);
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    fs.copyFileSync(archivePath, globalCopy);
    try {
      const listed = await listBackups({ deep: true });
      assert.ok(listed.some((b) => b.filename === result.filename), 'deep listing accepts the manifest-only archive');
    } finally {
      fs.rmSync(globalCopy, { force: true });
    }
  });
});

describe('backup-service — createBackup/restoreBackup', () => {
  const createdBackups = [];

  beforeEach(() => {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(TEST_FILE, JSON.stringify({ marker: 'backup-service-test' }));
  });

  afterEach(async () => {
    process.env.PATH = originalPath;
    cleanupTestFile();
    for (const filename of createdBackups.splice(0)) {
      await deleteBackupAsync(filename);
    }
  });

  it('creates a real archive and lists it', async () => {
    const result = await createBackup();
    assert.equal(result.success, true);
    assert.ok(result.filename);
    assert.ok(result.sizeBytes > 0);
    createdBackups.push(result.filename);

    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(BACKUP_DIR).mode & 0o777, 0o700);
      assert.equal(fs.statSync(path.join(BACKUP_DIR, result.filename)).mode & 0o777, 0o600);
    }

    const listed = await listBackups();
    assert.ok(listed.some(b => b.filename === result.filename));
  });

  const createArchiveFixture = (filename, entries) => {
    const source = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-backup-list-fixture-'));
    const archive = path.join(BACKUP_DIR, filename);
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    createdBackups.push(filename);
    try {
      for (const [name, contents] of Object.entries(entries)) fs.writeFileSync(path.join(source, name), contents);
      const zipped = spawnSync('zip', ['-q', archive, ...Object.keys(entries)], { cwd: source });
      assert.equal(zipped.status, 0, zipped.stderr.toString());
    } finally {
      fs.rmSync(source, { recursive: true, force: true });
    }
    return archive;
  };

  it('lists valid pre-manifest legacy archives and restores them after explicit acknowledgement', async () => {
    const filename = 'backup-legacy-list-regression.zip';
    const archive = createArchiveFixture(filename, {
      '__backup_service_test__.json': JSON.stringify({ marker: 'legacy-recovery' }),
    });
    assert.equal(spawnSync('unzip', ['-tq', archive]).status, 0);
    assert.ok((await listBackups()).some(backup => backup.filename === filename));

    const inspected = await inspectBackup(filename);
    assert.equal(inspected.legacy, true);
    assert.equal(inspected.code, 'legacy-archive-missing-base');
    assert.equal((await restoreBackup(filename)).success, false);
    assert.deepEqual(JSON.parse(fs.readFileSync(TEST_FILE, 'utf8')), { marker: 'backup-service-test' });
    cleanupTestFile();
    const restored = await restoreBackup(filename, { acceptLegacyWithoutBase: true });
    assert.equal(restored.success, true, restored.error);
    assert.deepEqual(JSON.parse(fs.readFileSync(TEST_FILE, 'utf8')), { marker: 'legacy-recovery' });
  });

  it('excludes integrity-valid archives with malformed or duplicate manifests', async () => {
    const malformed = 'backup-malformed-manifest-list.zip';
    const duplicate = 'backup-duplicate-manifest-list.zip';
    createArchiveFixture(malformed, { 'backup-manifest.json': '{not valid json' });
    const manifest = JSON.stringify({ manifestVersion: 1, createdAt: new Date().toISOString(), config: {} });
    const archive = createArchiveFixture(duplicate, {
      'backup-manifest.json': manifest,
      'backup-manifesz.json': manifest,
    });
    // ZIP filenames do not participate in the entry CRC. Rename both local and
    // central-directory copies of the second equal-length name to retain real
    // integrity-valid bytes with two entries bearing the manifest's exact name.
    const bytes = fs.readFileSync(archive);
    const from = Buffer.from('backup-manifesz.json');
    const to = Buffer.from('backup-manifest.json');
    let renamed = 0;
    for (let offset = bytes.indexOf(from); offset !== -1; offset = bytes.indexOf(from, offset + to.length)) {
      to.copy(bytes, offset);
      renamed++;
    }
    assert.equal(renamed, 2);
    fs.writeFileSync(archive, bytes);
    for (const filename of [malformed, duplicate]) {
      assert.equal(spawnSync('unzip', ['-tq', path.join(BACKUP_DIR, filename)]).status, 0);
    }
    assert.equal(listZipEntries(archive).filter(name => name === 'backup-manifest.json').length, 2);
    const listed = (await listBackups()).map(backup => backup.filename);
    assert.ok(!listed.includes(malformed));
    assert.ok(!listed.includes(duplicate));
  });

  it('publishes same-second backups under distinct names with one valid manifest each', async () => {
    const first = await createBackup();
    const second = await createBackup();
    assert.equal(first.success, true);
    assert.equal(second.success, true);
    assert.notEqual(first.filename, second.filename);
    createdBackups.push(first.filename, second.filename);
    for (const backup of [first, second]) {
      const archive = path.join(BACKUP_DIR, backup.filename);
      assert.equal(spawnSync('unzip', ['-tq', archive]).status, 0);
      assert.equal(listZipEntries(archive).filter(entry => entry === 'backup-manifest.json').length, 1);
    }
    assert.deepEqual(fs.readdirSync(BACKUP_DIR).filter(name => name.startsWith('.backup-')), []);
  });

  it('keeps the event loop responsive while zip is running (issue #1158)', async () => {
    const fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-fake-zip-'));
    const realZip = spawnSync('which', ['zip']).stdout.toString().trim();
    const shim = path.join(fakeBin, 'zip');
    fs.writeFileSync(shim, `#!/bin/sh
: > "$0.ready"
attempts=0
while [ ! -f "$0.release" ]; do
  attempts=$((attempts + 1))
  [ "$attempts" -lt 100 ] || exit 75
  sleep 0.02
done
exec "${realZip}" "$@"
`, { mode: 0o755 });
    process.env.PATH = `${fakeBin}${path.delimiter}${originalPath}`;
    const timer = setInterval(() => {
      if (fs.existsSync(shim + '.ready')) fs.writeFileSync(shim + '.release', '');
    }, 10);
    try {
      const result = await createBackup();
      assert.equal(result.success, true, result.error);
      assert.ok(fs.existsSync(shim + '.release'), 'event loop released the running zip process');
    } finally {
      clearInterval(timer);
      process.env.PATH = originalPath;
      fs.rmSync(fakeBin, { recursive: true, force: true });
    }
  });

  it('returns the real spawnSync error (not "Unknown zip error") when the zip binary is missing', async () => {
    process.env.PATH = '';
    const result = await createBackup();
    process.env.PATH = originalPath;

    assert.equal(result.success, false);
    assert.match(result.error, /ENOENT/);
    assert.notEqual(result.error, 'Unknown zip error');
  });

  it('returns the real spawnSync error (not "Unknown unzip error") when the unzip binary is missing', async () => {
    const created = await createBackup();
    assert.equal(created.success, true);
    createdBackups.push(created.filename);

    process.env.PATH = '';
    const result = await restoreBackup(created.filename);
    process.env.PATH = originalPath;

    assert.equal(result.success, false);
    assert.match(result.error, /ENOENT/);
    assert.notEqual(result.error, 'Unknown unzip error');
  });

  it('excludes AI runs and UpDown screenshots from new archives and skips their entries when restoring older archives', async (t) => {
    const runsDir = path.join(DATA_DIR, 'runs');
    const screenshotsDir = path.join(DATA_DIR, 'screenshots');
    t.after(() => {
      fs.rmSync(runsDir, { recursive: true, force: true });
      fs.rmSync(screenshotsDir, { recursive: true, force: true });
    });
    const archivedRun = path.join('runs', 'old-run', 'prompt.txt');
    fs.mkdirSync(path.join(runsDir, 'old-run'), { recursive: true });
    fs.writeFileSync(path.join(DATA_DIR, archivedRun), 'old prompt');
    const archivedShot = path.join('screenshots', 'updown-1.png');
    fs.mkdirSync(screenshotsDir, { recursive: true });
    fs.writeFileSync(path.join(DATA_DIR, archivedShot), 'png bytes');

    const backup = await createBackup();
    assert.equal(backup.success, true, backup.error);
    createdBackups.push(backup.filename);
    const archivePath = path.join(BACKUP_DIR, backup.filename);
    const entries = listZipEntries(archivePath);
    assert.ok(entries.includes(path.basename(TEST_FILE)));
    assert.equal(entries.some((entry) => entry === 'runs' || entry.startsWith('runs/')), false);
    assert.equal(entries.some((entry) => entry === 'screenshots' || entry.startsWith('screenshots/')), false);

    // Add run and screenshot files to simulate a backup created before the exclusion.
    const zipped = spawnSync('zip', ['-q', archivePath, archivedRun, archivedShot], { cwd: DATA_DIR });
    assert.equal(zipped.status, 0, zipped.stderr.toString());
    assert.ok(listZipEntries(archivePath).includes(archivedRun));
    assert.ok(listZipEntries(archivePath).includes(archivedShot));
    fs.rmSync(runsDir, { recursive: true, force: true });
    fs.rmSync(screenshotsDir, { recursive: true, force: true });
    const liveRun = path.join(runsDir, 'local-run', 'output.txt');
    fs.mkdirSync(path.dirname(liveRun), { recursive: true });
    fs.writeFileSync(liveRun, 'local output');
    const liveShot = path.join(screenshotsDir, 'local-shot.png');
    fs.mkdirSync(path.dirname(liveShot), { recursive: true });
    fs.writeFileSync(liveShot, 'local shot');
    cleanupTestFile();

    const restored = await restoreBackup(backup.filename);
    assert.equal(restored.success, true, restored.error);
    assert.equal(fs.existsSync(TEST_FILE), true);
    assert.equal(fs.existsSync(path.join(DATA_DIR, archivedRun)), false);
    assert.equal(fs.existsSync(path.join(DATA_DIR, archivedShot)), false);
    assert.equal(fs.readFileSync(liveRun, 'utf8'), 'local output');
    assert.equal(fs.readFileSync(liveShot, 'utf8'), 'local shot');
  });

  it('restores files from a real archive and cleans up the temp dir via fs.rmSync', async () => {
    const created = await createBackup();
    assert.equal(created.success, true);
    createdBackups.push(created.filename);

    // Remove the fixture file so we can observe it come back via restore.
    cleanupTestFile();
    assert.equal(fs.existsSync(TEST_FILE), false);

    const result = await restoreBackup(created.filename);
    assert.equal(result.success, true);
    assert.ok(result.filesRestored > 0);
    assert.equal(fs.existsSync(TEST_FILE), true);

    // No leftover .restore-temp-* directories should remain in DATA_DIR.
    const leftovers = fs.readdirSync(DATA_DIR).filter(name => name.startsWith('.restore-temp-'));
    assert.deepEqual(leftovers, []);
  });
});

describe('backup-service — dry-run state round-trips (#531)', () => {
  // Dry-run state used to live at <app root>/dry-run-state.json, outside the
  // data directory: never archived, never restored, and lost on every container
  // recreate. Now that it is a per-fund artifact it must survive the round trip
  // like every other one.
  const fundDir = path.join(DATA_DIR, '__backup_dryrun__', 'BTC-USD');
  const stateFile = path.join(fundDir, 'dry-run-state.json');
  const payload = { version: 1, state: { isDryRun: true, position: { totalAsset: 0.25, totalCostBasis: 12345 }, savedAt: 1 } };
  const createdBackups = [];

  beforeEach(() => {
    fs.mkdirSync(fundDir, { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify(payload));
  });

  afterEach(async () => {
    removeAll([path.join(DATA_DIR, '__backup_dryrun__')]);
    for (const filename of createdBackups.splice(0)) {
      await deleteBackupAsync(filename);
    }
  });

  it('archives the per-fund state file and restores the simulated position', async () => {
    const created = await createBackup();
    assert.equal(created.success, true);
    createdBackups.push(created.filename);

    const entries = listZipEntries(path.join(BACKUP_DIR, created.filename));
    assert.ok(
      entries.includes('__backup_dryrun__/BTC-USD/dry-run-state.json'),
      `archive should contain the per-fund dry-run state, got: ${entries.join(', ')}`
    );

    // Wipe the fund the way a container recreate would, then restore.
    fs.rmSync(path.join(DATA_DIR, '__backup_dryrun__'), { recursive: true, force: true });
    assert.equal(fs.existsSync(stateFile), false);

    const restored = await restoreBackup(created.filename);
    assert.equal(restored.success, true);
    assert.deepEqual(JSON.parse(fs.readFileSync(stateFile, 'utf8')), payload);
  });
});

describe('backup-service — credential exclusion', () => {
  const topLevelKeys = path.join(DATA_DIR, '__backup_service_test_coinbase-keys.json');
  const subDir = path.join(DATA_DIR, '__backup_service_test_gemini__');
  const nestedKeys = path.join(subDir, 'gemini-keys.json');
  const nestedState = path.join(subDir, 'state.json');
  const rootCredentials = {
    operatorAuth: path.join(DATA_DIR, 'operator-auth.json'),
    providers: path.join(DATA_DIR, 'providers.json'),
    bootstrap: path.join(DATA_DIR, 'operator-bootstrap-secret'),
    config: path.join(DATA_DIR, 'config.json'),
  };
  const createdBackups = [];

  beforeEach(() => {
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(TEST_FILE, JSON.stringify({ marker: 'backup-service-test' }));
    fs.writeFileSync(topLevelKeys, JSON.stringify({ apiKey: 'top-secret' }));
    fs.writeFileSync(nestedKeys, JSON.stringify({ apiKey: 'nested-secret' }));
    fs.writeFileSync(nestedState, JSON.stringify({ marker: 'nested-state' }));
    fs.writeFileSync(rootCredentials.operatorAuth, JSON.stringify({ hash: 'operator-secret' }));
    fs.writeFileSync(rootCredentials.providers, JSON.stringify({ providers: { openai: { apiKey: 'provider-secret' } } }));
    fs.writeFileSync(rootCredentials.bootstrap, 'bootstrap-secret');
    fs.writeFileSync(rootCredentials.config, JSON.stringify({ global: { notifications: { telegram: { botToken: 'telegram-secret' } } } }));
  });

  afterEach(async () => {
    cleanupTestFile();
    removeAll([topLevelKeys, subDir, ...Object.values(rootCredentials)]);
    for (const filename of createdBackups.splice(0)) {
      await deleteBackupAsync(filename);
    }
  });

  it('omits top-level and nested *-keys.json files from the archive', async () => {
    const result = await createBackup();
    assert.equal(result.success, true);
    createdBackups.push(result.filename);

    const entries = listZipEntries(path.join(BACKUP_DIR, result.filename));
    assert.ok(!entries.some(e => e.endsWith('-keys.json')), `archive should not contain any *-keys.json entries, got: ${entries.join(', ')}`);

    // Non-key files in the same locations must still be archived.
    assert.ok(entries.includes(path.basename(TEST_FILE)));
    assert.ok(entries.some(e => e.endsWith('__backup_service_test_gemini__/state.json')));
  });

  it('omits operator and provider credentials plus live config from the archive', async () => {
    const result = await createBackup();
    assert.equal(result.success, true);
    createdBackups.push(result.filename);

    const archivePath = path.join(BACKUP_DIR, result.filename);
    const entries = listZipEntries(archivePath);
    for (const entry of ['operator-auth.json', 'providers.json', 'operator-bootstrap-secret', 'ipc-secret', 'config.json']) {
      assert.ok(!entries.includes(entry), `archive should not contain ${entry}, got: ${entries.join(', ')}`);
    }

    const archiveContents = spawnSync('unzip', ['-p', archivePath]).stdout.toString();
    assert.equal(archiveContents.includes('telegram-secret'), false, 'Telegram bot tokens must not enter the archive');
    assert.ok(entries.includes('backup-manifest.json'), 'archive should still carry portable manifest data');
  });

  it('excludes exchange key and root config atomic-write temp files', async (t) => {
    const nestedDir = path.join(DATA_DIR, 'exchange-fixtures');
    t.after(() => removeAll([nestedDir, ...CREDENTIAL_TEMP_ENTRIES.map((name) => path.join(DATA_DIR, name))]));
    for (const name of CREDENTIAL_TEMP_ENTRIES) {
      const file = path.join(DATA_DIR, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'synthetic-secret');
    }
    const ordinaryEntry = 'exchange-fixtures/pair/state.json';
    fs.writeFileSync(path.join(DATA_DIR, ordinaryEntry), '{}');

    const result = await createBackup();
    assert.equal(result.success, true);
    createdBackups.push(result.filename);
    const entries = listZipEntries(path.join(BACKUP_DIR, result.filename));
    for (const name of CREDENTIAL_TEMP_ENTRIES) {
      assert.ok(!entries.includes(name), `archive should not contain credential temp ${name}`);
    }
    assert.ok(entries.includes(ordinaryEntry), 'ordinary state remains archived');
  });

  it('excludes hand-made copies of key and root credential files, and keeps per-fund backup copies', async (t) => {
    const nestedDir = path.join(DATA_DIR, 'exchange-fixtures');
    const copies = [
      'coinbase-keys.json.bak', 'coinbase-keys.json.old', 'coinbase-keys.json.backup-1',
      'exchange-fixtures/pair/gemini-keys.json.bak',
      'operator-auth.json.bak', 'operator-auth.json.backup-1',
      'providers.json.old', 'ipc-secret.bak', 'operator-bootstrap-secret.backup-1',
      'config.json.bak', 'config.json.backup-1', 'config.json.old',
    ];
    const perFundCopy = 'exchange-fixtures/pair/state.json.backup-1';
    t.after(() => removeAll([nestedDir, ...copies.map((name) => path.join(DATA_DIR, name))]));
    for (const name of [...copies, perFundCopy]) {
      const file = path.join(DATA_DIR, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'synthetic-copy');
    }

    const result = await createBackup();
    assert.equal(result.success, true);
    createdBackups.push(result.filename);
    const entries = listZipEntries(path.join(BACKUP_DIR, result.filename));
    for (const name of copies) {
      assert.ok(!entries.includes(name), `archive should not contain credential copy ${name}`);
    }
    assert.ok(entries.includes(perFundCopy), 'per-fund backup copy remains archived');
  });

  it('does not restore a credential copy that an archive carries, and leaves an existing copy untouched', async (t) => {
    const existingCopy = path.join(DATA_DIR, 'coinbase-keys.json.bak');
    t.after(() => removeAll([existingCopy]));
    // The describe's beforeEach fixture is an exchange-level file with no fund
    // configured, which a restore cannot place; drop it so only the copy is tested.
    removeAll([path.join(DATA_DIR, '__backup_service_test_gemini__')]);
    const created = await createBackup();
    assert.equal(created.success, true);
    createdBackups.push(created.filename);

    // Add a copy to the archive itself, as an older or hand-edited archive could carry.
    const staging = path.join(DATA_DIR, 'copy-staging');
    t.after(() => removeAll([staging]));
    fs.mkdirSync(staging, { recursive: true });
    fs.writeFileSync(path.join(staging, 'coinbase-keys.json.bak'), 'synthetic-archived-copy');
    fs.writeFileSync(path.join(staging, 'config.json.backup-1'), 'synthetic-archived-copy');
    const zipPath = path.join(BACKUP_DIR, created.filename);
    const added = spawnSync('zip', ['-q', zipPath, 'coinbase-keys.json.bak', 'config.json.backup-1'], { cwd: staging });
    assert.equal(added.status, 0, added.stderr.toString());

    fs.writeFileSync(existingCopy, 'synthetic-existing-copy');
    const restored = await restoreBackup(created.filename);
    assert.equal(restored.success, true, restored.error);
    assert.equal(fs.readFileSync(existingCopy, 'utf8'), 'synthetic-existing-copy');
    assert.ok(!fs.existsSync(path.join(DATA_DIR, 'config.json.backup-1')), 'archived config copy is not restored');
  });

  it('excludes interrupted credential writer siblings, including a real provider-store crash window', async () => {
    const { createProviderStore } = require('../src/ai/provider-store');
    const store = createProviderStore({ dataDir: DATA_DIR });
    store.create({ id: 'backup-fixture', name: 'Backup fixture', endpoint: 'https://api.openai.com/v1', apiKey: 'synthetic-old-key' });

    // Kill the real provider store after atomicWriteSync has written its temp
    // file and reaches fsync, reproducing process termination between write and rename.
    const crashScript = `
      const fs = require('node:fs');
      const { createProviderStore } = require(process.argv[1]);
      const store = createProviderStore({ dataDir: process.argv[2] });
      fs.fsyncSync = () => process.kill(process.pid, 'SIGKILL');
      store.update('backup-fixture', { apiKey: 'synthetic-crash-window-key' });
    `;
    const crashed = spawnSync(process.execPath, ['-e', crashScript, path.resolve(__dirname, '../src/ai/provider-store.js'), DATA_DIR]);
    assert.equal(crashed.signal, 'SIGKILL');
    const providerTemps = fs.readdirSync(DATA_DIR).filter((name) => /^providers\.json\.\d+\.[0-9a-f-]{36}\.tmp$/.test(name));
    assert.equal(providerTemps.length, 1, `expected one provider temp after crash, got: ${fs.readdirSync(DATA_DIR).join(', ')}`);

    // IPC secret creator uses a shorter random hex component; the durable
    // writer uses a UUID. Both forms must be excluded for each root credential.
    const ROOT_CREDENTIAL_TEMP_NAMES = [
      'operator-auth.json.123.550e8400-e29b-41d4-a716-446655440000.tmp',
      'providers.json.123.550e8400-e29b-41d4-a716-446655440000.tmp',
      'operator-bootstrap-secret.123.550e8400-e29b-41d4-a716-446655440000.tmp',
      'ipc-secret.123.0123abcd.tmp',
    ];
    for (const name of ROOT_CREDENTIAL_TEMP_NAMES) fs.writeFileSync(path.join(DATA_DIR, name), 'synthetic-secret');
    const result = await createBackup();
    assert.equal(result.success, true);
    createdBackups.push(result.filename);
    const entries = listZipEntries(path.join(BACKUP_DIR, result.filename));
    for (const name of [...providerTemps, ...ROOT_CREDENTIAL_TEMP_NAMES]) {
      assert.ok(!entries.includes(name), `archive should not contain credential temp ${name}`);
    }
    assert.ok(entries.includes(path.basename(TEST_FILE)), 'ordinary state remains archived');
    removeAll([...providerTemps, ...ROOT_CREDENTIAL_TEMP_NAMES].map((name) => path.join(DATA_DIR, name)));
  });

  it('omits the backups directory itself from the archive', async () => {
    const result = await createBackup();
    assert.equal(result.success, true);
    createdBackups.push(result.filename);

    const entries = listZipEntries(path.join(BACKUP_DIR, result.filename));
    assert.ok(!entries.some(e => e === 'backups' || e.startsWith('backups/')), `archive should not contain the backups dir, got: ${entries.join(', ')}`);
  });
});

describe('backup-service — non-portable path policy', () => {
  const portableConfig = { legacy: false, restoresConfig: true };

  it('skips only the root backup directory', () => {
    assert.equal(isRestoreSkippedPath('backups', true, 'backups', portableConfig), true);
    assert.equal(isRestoreSkippedPath('backups', false, path.join('history', 'backups'), portableConfig), false);
  });
});

describe('backup-service — restoreBackup preserves existing credentials', () => {
  const liveKeys = path.join(DATA_DIR, '__backup_service_test_coinbase-keys.json');
  const liveCredentials = {
    operatorAuth: path.join(DATA_DIR, 'operator-auth.json'),
    providers: path.join(DATA_DIR, 'providers.json'),
    bootstrap: path.join(DATA_DIR, 'operator-bootstrap-secret'),
    ipc: path.join(DATA_DIR, 'ipc-secret'),
    config: path.join(DATA_DIR, 'config.json'),
  };
  const restoreState = path.join(DATA_DIR, '__backup_service_test_restore_state.json');
  let sourceDir;
  let craftedFilename;

  beforeEach(() => {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.mkdirSync(BACKUP_DIR, { recursive: true });

    // The live "existing" key on disk before restore runs.
    fs.writeFileSync(liveKeys, JSON.stringify({ apiKey: 'live-key-must-survive' }));
    fs.writeFileSync(liveCredentials.operatorAuth, '{"hash":"live-operator-auth"}');
    fs.writeFileSync(liveCredentials.providers, '{"providers":{"openai":{"apiKey":"live-provider-key"}}}');
    fs.writeFileSync(liveCredentials.bootstrap, 'live-bootstrap-secret');
    fs.writeFileSync(liveCredentials.ipc, 'live-ipc-secret');
    fs.writeFileSync(liveCredentials.config, '{"global":{"notifications":{"telegram":{"botToken":"live-telegram-token"}}}}');

    // Craft an archive directly with `zip` (bypassing createBackup's own
    // excludes) so this test exercises restoreBackup's independent
    // defense-in-depth skip of credential files, not createBackup's exclusion.
    sourceDir = fs.mkdtempSync(path.join(DATA_DIR, '.restore-source-'));
    fs.writeFileSync(path.join(sourceDir, '__backup_service_test_coinbase-keys.json'), JSON.stringify({ apiKey: 'archive-key-must-not-land' }));
    fs.writeFileSync(path.join(sourceDir, 'operator-auth.json'), '{"hash":"archive-operator-auth-must-not-land"}');
    fs.writeFileSync(path.join(sourceDir, 'providers.json'), '{"providers":{"openai":{"apiKey":"archive-provider-key-must-not-land"}}}');
    fs.writeFileSync(path.join(sourceDir, 'operator-bootstrap-secret'), 'archive-bootstrap-must-not-land');
    for (const name of [
      'operator-auth.json.123.550e8400-e29b-41d4-a716-446655440000.tmp',
      'providers.json.123.550e8400-e29b-41d4-a716-446655440000.tmp',
      'operator-bootstrap-secret.123.550e8400-e29b-41d4-a716-446655440000.tmp',
      'ipc-secret.123.0123abcd.tmp',
    ]) fs.writeFileSync(path.join(sourceDir, name), 'archive-temp-secret-must-not-land');
    for (const name of CREDENTIAL_TEMP_ENTRIES) {
      const file = path.join(sourceDir, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'archive-temp-secret-must-not-land');
    }
    fs.writeFileSync(path.join(sourceDir, 'ipc-secret'), 'archive-ipc-secret-must-not-land');
    fs.writeFileSync(path.join(sourceDir, 'config.json'), '{"global":{"notifications":{"telegram":{"botToken":"archive-telegram-must-not-land"}}}}');
    fs.writeFileSync(path.join(sourceDir, '__backup_service_test_restore_state.json'), JSON.stringify({ marker: 'restored-from-archive' }));

    craftedFilename = `backup-${Date.now()}-crafted.zip`;
    const zipResult = spawnSync('zip', ['-r', '-q', path.join(BACKUP_DIR, craftedFilename), '.'], { cwd: sourceDir });
    assert.equal(zipResult.status, 0, zipResult.stderr?.toString());
  });

  afterEach(() => {
    removeAll([liveKeys, restoreState, sourceDir, path.join(BACKUP_DIR, craftedFilename), ...Object.values(liveCredentials)]);
  });

  it('leaves on-disk credential files untouched while restoring non-credential files', async () => {
    // The crafted archive has no #430 configuration manifest, so it is a
    // legacy archive: accept it data-only, which is what this test is about.
    const result = await restoreBackup(craftedFilename, { acceptLegacyWithoutBase: true });
    assert.equal(result.success, true);

    // Key file on disk must retain its original (live) content.
    const keysOnDisk = JSON.parse(fs.readFileSync(liveKeys, 'utf8'));
    assert.equal(keysOnDisk.apiKey, 'live-key-must-survive');
    assert.equal(fs.readFileSync(liveCredentials.operatorAuth, 'utf8'), '{"hash":"live-operator-auth"}');
    assert.equal(fs.readFileSync(liveCredentials.providers, 'utf8'), '{"providers":{"openai":{"apiKey":"live-provider-key"}}}');
    assert.equal(fs.readFileSync(liveCredentials.bootstrap, 'utf8'), 'live-bootstrap-secret');
    assert.equal(fs.readFileSync(liveCredentials.ipc, 'utf8'), 'live-ipc-secret');
    assert.equal(fs.readFileSync(liveCredentials.config, 'utf8'), '{"global":{"notifications":{"telegram":{"botToken":"live-telegram-token"}}}}');
    for (const name of fs.readdirSync(sourceDir, { recursive: true, encoding: 'utf8' }).filter((entry) => entry.endsWith('.tmp'))) {
      const restoredArtifact = path.join(DATA_DIR, name);
      assert.equal(fs.existsSync(restoredArtifact), false, `restore must skip credential artifact ${name}`);
    }

    // Non-key file from the archive must have landed.
    assert.equal(fs.existsSync(restoreState), true);
    const stateOnDisk = JSON.parse(fs.readFileSync(restoreState, 'utf8'));
    assert.equal(stateOnDisk.marker, 'restored-from-archive');
  });
});

describe('backup-service — deleteBackupAsync guards', () => {
  const realBackups = [];

  afterEach(() => {
    for (const filePath of realBackups.splice(0)) {
      fs.rmSync(filePath, { force: true });
    }
  });

  it('enforces the filename, format, missing-file, and symlink guards', async () => {
    assert.deepEqual(await deleteBackupAsync('../backup-evil.zip'), { success: false, error: 'Invalid filename' });
    assert.deepEqual(await deleteBackupAsync('sub/backup-evil.zip'), { success: false, error: 'Invalid filename' });
    assert.deepEqual(await deleteBackupAsync('/etc/passwd'), { success: false, error: 'Invalid filename' });
    assert.deepEqual(await deleteBackupAsync('backup-evil\\..\\secrets.zip'), { success: false, error: 'Invalid filename' });
    assert.deepEqual(await deleteBackupAsync('notabackup.zip'), { success: false, error: 'Invalid backup filename format' });
    assert.deepEqual(await deleteBackupAsync('backup-2026-01-01.tar'), { success: false, error: 'Invalid backup filename format' });
    assert.deepEqual(await deleteBackupAsync('backup-does-not-exist.zip'), { success: false, error: 'Backup not found' });

    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const targetOutsideBackups = path.join(DATA_DIR, '__backup_service_test_async_symlink_target.json');
    fs.writeFileSync(targetOutsideBackups, JSON.stringify({ marker: 'must-not-be-deleted' }));
    const symlinkName = 'backup-async-symlink-test.zip';
    const symlinkPath = path.join(BACKUP_DIR, symlinkName);
    fs.symlinkSync(targetOutsideBackups, symlinkPath);
    realBackups.push(symlinkPath, targetOutsideBackups);

    assert.deepEqual(await deleteBackupAsync(symlinkName), { success: false, error: 'Invalid backup file' });
    assert.equal(fs.existsSync(symlinkPath), true);
    assert.equal(fs.existsSync(targetOutsideBackups), true);
  });

  it('deletes a regular backup archive asynchronously', async () => {
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const filename = 'backup-async-delete-valid.zip';
    const filePath = path.join(BACKUP_DIR, filename);
    fs.writeFileSync(filePath, 'placeholder');
    realBackups.push(filePath);

    assert.deepEqual(await deleteBackupAsync(filename), { success: true });
    assert.equal(fs.existsSync(filePath), false);
  });
});

describe('backup-service — restoreBackup guards', () => {
  it('rejects filenames containing ".."', async () => {
    const result = await restoreBackup('../backup-evil.zip');
    assert.deepEqual(result, { success: false, error: 'Invalid filename' });
  });

  it('rejects filenames containing a path separator', async () => {
    const result = await restoreBackup('sub/backup-evil.zip');
    assert.deepEqual(result, { success: false, error: 'Invalid filename' });
  });

  it('rejects filenames that do not match the backup-*.zip format', async () => {
    assert.deepEqual(await restoreBackup('notabackup.zip'), { success: false, error: 'Invalid backup filename format' });
  });

  it('returns not-found for a well-formed filename that does not exist', async () => {
    const result = await restoreBackup('backup-does-not-exist.zip');
    assert.deepEqual(result, { success: false, error: 'Backup not found' });
  });

  it('rejects symlinks instead of extracting through them', async () => {
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const targetOutsideBackups = path.join(DATA_DIR, '__backup_service_test_restore_symlink_target.json');
    fs.writeFileSync(targetOutsideBackups, JSON.stringify({ marker: 'irrelevant' }));
    const symlinkName = 'backup-restore-symlink-test.zip';
    const symlinkPath = path.join(BACKUP_DIR, symlinkName);
    fs.symlinkSync(targetOutsideBackups, symlinkPath);

    const result = await restoreBackup(symlinkName);
    assert.deepEqual(result, { success: false, error: 'Invalid backup file' });

    fs.rmSync(symlinkPath, { force: true });
    fs.rmSync(targetOutsideBackups, { force: true });
  });
});

describe('backup-service — pruneBackups retention', () => {
  const prefix = '__backup_service_test_prune__';
  const created = [];

  let fixtureArchive;
  before(() => {
    const sourceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-backup-retention-'));
    try {
      fs.writeFileSync(path.join(sourceDir, 'backup-manifest.json'), JSON.stringify({
        manifestVersion: 1, createdAt: '2026-01-01T00:00:00Z', config: {},
      }));
      const archivePath = path.join(sourceDir, 'archive.zip');
      const result = spawnSync('zip', ['-q', archivePath, 'backup-manifest.json'], { cwd: sourceDir });
      assert.equal(result.status, 0);
      fixtureArchive = fs.readFileSync(archivePath);
    } finally {
      fs.rmSync(sourceDir, { recursive: true, force: true });
    }
  });

  const makeBackup = (name, mtimeMs) => {
    const filePath = path.join(BACKUP_DIR, name);
    fs.writeFileSync(filePath, fixtureArchive);
    const mtime = new Date(mtimeMs);
    fs.utimesSync(filePath, mtime, mtime);
    created.push(filePath);
  };

  beforeEach(() => {
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    // pruneBackups operates over every backup in BACKUP_DIR, so this suite
    // needs exclusive control of its contents: clear any stray archives
    // (e.g. left behind by an interrupted prior run) before seeding fixtures.
    for (const entry of fs.readdirSync(BACKUP_DIR)) {
      if (entry.startsWith('backup-') && entry.endsWith('.zip')) {
        fs.rmSync(path.join(BACKUP_DIR, entry), { force: true });
      }
    }
    const base = Date.now();
    // Five backups, oldest to newest, each a distinct mtime one hour apart.
    for (let i = 0; i < 5; i++) {
      makeBackup(`backup-${prefix}-${i}.zip`, base - (4 - i) * 3600 * 1000);
    }
  });

  afterEach(() => {
    for (const filePath of created.splice(0)) {
      fs.rmSync(filePath, { force: true });
    }
  });

  it('deletes only the oldest archives beyond maxBackups, keeping the newest', async () => {
    assert.equal((await listBackups()).length, 5);

    const result = await pruneBackups(2);
    assert.equal(result.pruned, 3);
    assert.equal(result.remaining, 2);

    const after = await listBackups();
    assert.equal(after.length, 2);
    // The two survivors must be the two newest of the fixture set.
    const survivorNames = after.map(b => b.filename).sort();
    assert.deepEqual(survivorNames, [`backup-${prefix}-3.zip`, `backup-${prefix}-4.zip`].sort());
  });

  const clearSeedBackups = () => {
    for (const filePath of created.splice(0)) fs.rmSync(filePath, { force: true });
  };

  const makeTimestampedBackups = (mtimeForIndex) => {
    const base = Date.UTC(2026, 0, 1, 0, 0, 0);
    const names = [0, 1, 2].map((index) => `backup-2026-01-01T00-00-0${index + 1}-archive-${index}.zip`);
    names.forEach((name, index) => makeBackup(name, mtimeForIndex(index, base)));
    return { names, base };
  };

  it('orders, anchors and retains timestamped archives when copied mtimes are reversed', async () => {
    clearSeedBackups();
    const { names, base } = makeTimestampedBackups((index, timestamp) => timestamp + (2 - index) * 60_000);

    const listed = await listBackups();
    assert.deepEqual(listed.map((backup) => backup.filename), [...names].reverse());
    assert.deepEqual(listed.map((backup) => Date.parse(backup.createdAt)), [base + 3_000, base + 2_000, base + 1_000]);
    assert.equal(await getNewestBackupTimeAsync(), base + 3_000);

    const result = await pruneBackups(2);
    assert.equal(result.pruned, 1);
    assert.deepEqual((await listBackups()).map((backup) => backup.filename), names.slice(1).reverse());
  });

  it('uses deterministic filename ordering for equal archive timestamps and falls back for legacy names', async () => {
    clearSeedBackups();
    const { names } = makeTimestampedBackups((_index, timestamp) => timestamp);
    const legacyName = `backup-${prefix}-legacy.zip`;
    makeBackup(legacyName, Date.UTC(2025, 11, 31, 23, 59, 59));

    const listed = await listBackups();
    assert.deepEqual(listed.slice(0, 3).map((backup) => backup.filename), [...names].reverse());
    assert.equal(Date.parse(listed.find((backup) => backup.filename === legacyName).createdAt), Date.UTC(2025, 11, 31, 23, 59, 59));
    assert.equal(await getNewestBackupTimeAsync(), Date.UTC(2026, 0, 1, 0, 0, 3));
  });

  it('prunes nothing when the backup count is within the retention limit', async () => {
    const totalBackups = (await listBackups()).length;
    assert.equal(totalBackups, 5);

    const result = await pruneBackups(totalBackups);
    assert.equal(result.pruned, 0);
    assert.equal(result.remaining, totalBackups);
    assert.equal((await listBackups()).length, 5);
  });

  it('ignores corrupt matching archives when listing and pruning', async () => {
    const corrupt = path.join(BACKUP_DIR, `backup-${prefix}-corrupt.zip`);
    fs.writeFileSync(corrupt, 'partial archive');
    created.push(corrupt);
    assert.equal((await listBackups()).some(backup => backup.filename.endsWith('-corrupt.zip')), false);
    const result = await pruneBackups(5);
    assert.equal(result.pruned, 0);
    assert.equal(fs.existsSync(corrupt), true);
  });

  describe('integrity tests are not repeated on every list/prune (event-loop stall)', () => {
    // `unzip` shim that logs each invocation's flags, then runs the real binary,
    // so the number of full integrity tests (`-tq`) can be counted.
    let fakeBin;
    let logFile;
    const integrityTests = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').split('\n').filter(line => line === '-tq').length : 0);

    const memberReads = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').split('\n').filter(line => line === '-p').length : 0);

    beforeEach(() => {
      fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-unzip-counter-'));
      logFile = path.join(fakeBin, 'calls.log');
      const realUnzip = spawnSync('which', ['unzip']).stdout.toString().trim();
      fs.writeFileSync(path.join(fakeBin, 'unzip'), `#!/bin/sh\necho "$1" >> "${logFile}"\nexec ${realUnzip} "$@"\n`, { mode: 0o755 });
      process.env.PATH = `${fakeBin}${path.delimiter}${originalPath}`;
    });

    afterEach(() => {
      process.env.PATH = originalPath;
      fs.rmSync(fakeBin, { recursive: true, force: true });
    });

    it('tests each retained archive once, then serves repeated list and prune calls from the verdict cache', async () => {
      assert.equal((await listBackups()).length, 5);
      assert.equal(integrityTests(), 5, 'first look at five unseen archives');

      await listBackups();
      await listBackups();
      assert.equal(integrityTests(), 5, 'no archive is re-tested while unchanged');
      // The GET listing reads only each manifest (one `-p` per archive), never every accounting file (#2530).
      assert.equal(memberReads(), 5, 'shallow listing extracts the manifest only');

      // Retention is deep (an unrestorable archive must not displace a usable one) and
      // therefore tests once more, then is cached too.
      await pruneBackups(5);
      await pruneBackups(5);
      assert.equal(integrityTests(), 10);
    });

    it('preserves full deep validation on first deep use so a same-size/same-mtime corrupt replacement cannot displace the last usable backup', async () => {
      clearSeedBackups();
      const base = Date.UTC(2026, 0, 1, 0, 0, 0);
      const olderName = `backup-2026-01-01T00-00-01-${prefix}-older.zip`;
      const newerName = `backup-2026-01-01T00-00-02-${prefix}-newer.zip`;
      makeBackup(olderName, base);
      makeBackup(newerName, base + 1000);
      const olderPath = path.join(BACKUP_DIR, olderName);
      const newerPath = path.join(BACKUP_DIR, newerName);

      // Shallow listing caches both manifest-only archives (no accounting members).
      assert.deepEqual((await listBackups()).map((b) => b.filename), [newerName, olderName]);
      assert.equal(integrityTests(), 2);

      // Replace the newer archive with corrupt bytes while retaining its exact size and mtime.
      const before = fs.statSync(newerPath);
      fs.writeFileSync(newerPath, Buffer.alloc(before.size, 0x58));
      fs.utimesSync(newerPath, before.atime, before.mtime);
      const after = fs.statSync(newerPath);
      assert.equal(after.size, before.size);
      assert.equal(after.mtimeMs, before.mtimeMs);

      // First deep use (retention) must run full independent validation on disk,
      // reject the corrupt replacement, and keep the last usable older backup.
      assert.deepEqual(await pruneBackups(1), { pruned: 0, remaining: 1 });
      assert.equal(fs.existsSync(olderPath), true, 'last usable backup must not be displaced');
      assert.equal(integrityTests(), 4, 'deep validation independently re-tested both archives');
    });

    it('shares the concurrency cap of 4 across overlapping shallow and deep callers', async () => {
      clearSeedBackups();
      const base = Date.UTC(2026, 0, 1, 0, 0, 0);
      const expectedNewestFirst = [];
      for (let i = 0; i < 8; i++) {
        const name = `backup-2026-01-01T00-00-0${i + 1}-shared-cap-${i}.zip`;
        makeBackup(name, base + i * 1000);
        expectedNewestFirst.unshift(name);
      }

      const realUnzip = spawnSync('which', ['unzip'], { env: { PATH: originalPath } }).stdout.toString().trim();
      const traceFile = path.join(fakeBin, 'shared-concurrency.log');
      fs.writeFileSync(
        path.join(fakeBin, 'unzip'),
        `#!/bin/sh\necho "$1" >> "${logFile}"\nif [ "$1" = "-tq" ]; then\n  echo "+ $$" >> "${traceFile}"\n  sleep 0.06\n  echo "- $$" >> "${traceFile}"\nfi\nexec ${realUnzip} "$@"\n`,
        { mode: 0o755 },
      );

      const [shallowListed, deepListed] = await Promise.all([
        listBackups({ deep: false }),
        listBackups({ deep: true }),
      ]);

      assert.deepEqual(shallowListed.map((b) => b.filename), expectedNewestFirst);
      assert.deepEqual(deepListed.map((b) => b.filename), expectedNewestFirst);

      let active = 0;
      let maxActive = 0;
      for (const line of fs.readFileSync(traceFile, 'utf8').trim().split('\n')) {
        if (line.startsWith('+')) {
          active++;
          if (active > maxActive) maxActive = active;
        } else if (line.startsWith('-')) {
          active--;
        }
      }
      assert.ok(maxActive >= 2 && maxActive <= 4, `expected shared global concurrency in [2, 4] across shallow+deep callers, got maxActive=${maxActive}`);
    });

    it('bounds cold listing validation concurrency to 4 while preserving newest-first order', async () => {
      clearSeedBackups();
      const base = Date.UTC(2026, 0, 1, 0, 0, 0);
      const expectedNewestFirst = [];
      for (let i = 0; i < 8; i++) {
        const name = `backup-2026-01-01T00-00-0${i + 1}-concurrent-${i}.zip`;
        makeBackup(name, base + i * 1000);
        expectedNewestFirst.unshift(name);
      }

      // Each unzip shim records its start, then holds until a second one has started, so
      // no shim can end before two overlap. The short sleep after that lets a shim beyond
      // the cap show up. If validation turns serial, only the first shim runs out its
      // polls, and the maxActive assertion below fails. No elapsed time is asserted.
      const realUnzip = spawnSync('which', ['unzip'], { env: { PATH: originalPath } }).stdout.toString().trim();
      const traceFile = path.join(fakeBin, 'concurrency.log');
      fs.writeFileSync(
        path.join(fakeBin, 'unzip'),
        [
          '#!/bin/sh',
          `echo "$1" >> "${logFile}"`,
          'if [ "$1" = "-tq" ]; then',
          `  echo "+ $$" >> "${traceFile}"`,
          '  i=0',
          `  while [ $i -lt 60 ] && [ "$(grep -c '^+' "${traceFile}")" -lt 2 ]; do`,
          '    sleep 0.05',
          '    i=$((i + 1))',
          '  done',
          '  sleep 0.06',
          `  echo "- $$" >> "${traceFile}"`,
          'fi',
          `exec ${realUnzip} "$@"`,
          '',
        ].join('\n'),
        { mode: 0o755 },
      );

      const listed = await listBackups();

      assert.deepEqual(listed.map((b) => b.filename), expectedNewestFirst);
      assert.equal(integrityTests(), 8);

      let active = 0;
      let maxActive = 0;
      for (const line of fs.readFileSync(traceFile, 'utf8').trim().split('\n')) {
        if (line.startsWith('+')) {
          active++;
          if (active > maxActive) maxActive = active;
        } else if (line.startsWith('-')) {
          active--;
        }
      }
      assert.ok(maxActive >= 2 && maxActive <= 4, `expected bounded concurrency in [2, 4], got maxActive=${maxActive}`);
    });

    it('prunes in bounded waves without testing archives older than keep even when keep exceeds concurrency (#3005)', async () => {
      clearSeedBackups();
      const base = Date.UTC(2026, 0, 1, 0, 0, 0);
      for (let i = 0; i < 7; i++) {
        makeBackup(`backup-2026-01-01T00-00-0${i + 1}-wave-${i}.zip`, base + i * 1000);
      }
      const oldCorrupt = path.join(BACKUP_DIR, 'backup-2025-12-31T00-00-00-old-corrupt.zip');
      fs.writeFileSync(oldCorrupt, 'partial archive');
      created.push(oldCorrupt);

      assert.deepEqual(await pruneBackups(5), { pruned: 3, remaining: 5 });
      assert.equal(integrityTests(), 5, 'only the 5 kept archives are tested across waves of 4 + 1');
      assert.equal(fs.existsSync(oldCorrupt), false);
    });

    it('prunes by testing only up to the retained count, deleting older archives untested (#3005)', async () => {
      const oldCorrupt = path.join(BACKUP_DIR, `backup-${prefix}-old-corrupt.zip`);
      fs.writeFileSync(oldCorrupt, 'partial archive');
      created.push(oldCorrupt);
      const longAgo = new Date(Date.now() - 30 * 86400 * 1000);
      fs.utimesSync(oldCorrupt, longAgo, longAgo);

      assert.deepEqual(await pruneBackups(2), { pruned: 4, remaining: 2 });
      assert.equal(integrityTests(), 2, 'archives slated for deletion are never tested');
      assert.equal(fs.existsSync(oldCorrupt), false);
    });

    it('deletes nothing until enough newer archives are confirmed valid (#3005)', async () => {
      for (const i of [2, 3, 4]) fs.writeFileSync(path.join(BACKUP_DIR, `backup-${prefix}-${i}.zip`), 'partial archive');
      // Rewriting refreshed their mtimes, so they stay the three newest; only two valid ones remain.
      assert.deepEqual(await pruneBackups(3), { pruned: 0, remaining: 2 });
      assert.equal(fs.readdirSync(BACKUP_DIR).filter((name) => name.includes(prefix)).length, 5);
    });

    it('reads every accounting payload with one extraction, however many funds (#3005)', async (t) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-batch-payloads-'));
      t.after(() => fs.rmSync(root, { recursive: true, force: true }));
      const paths = { dataDir: path.join(root, 'data'), baseConfigFile: path.join(root, 'base.json') };
      fs.writeFileSync(paths.baseConfigFile, '{}');
      for (const pair of ['BTC-USDC', 'ETH-USDC', 'SOL-USDC']) {
        const fundDir = path.join(paths.dataDir, 'coinbase', pair);
        fs.mkdirSync(fundDir, { recursive: true });
        for (const name of ['fill-ledger.json', 'manual-trades.json']) {
          fs.writeFileSync(path.join(fundDir, name), name === 'fill-ledger.json' ? '[]' : '{"trades":[]}');
        }
      }
      const result = await createBackup({ paths });
      assert.equal(result.success, true, result.error);
      assert.equal(memberReads(), 1, 'only the manifest is piped');
      assert.equal(fs.readFileSync(logFile, 'utf8').split('\n').filter((line) => line === '-q').length, 1);
    });

    it('keeps the event loop running through a cold listing, and concurrent listings share one test per archive', async () => {
      // Slow every integrity test so a synchronous listing would starve the timer.
      const realUnzip = spawnSync('which', ['unzip'], { env: { PATH: originalPath } }).stdout.toString().trim();
      fs.writeFileSync(path.join(fakeBin, 'unzip'), `#!/bin/sh\necho "$1" >> "${logFile}"\n[ "$1" = "-tq" ] && sleep 0.03\nexec ${realUnzip} "$@"\n`, { mode: 0o755 });
      let ticks = 0;
      const timer = setInterval(() => { ticks++; }, 20);
      try {
        const [first, second] = await Promise.all([listBackups(), listBackups()]);
        assert.equal(first.length, 5);
        assert.deepEqual(second, first);
      } finally {
        clearInterval(timer);
      }
      assert.ok(ticks >= 2, `timers kept firing during the listing (ticks=${ticks})`);
      assert.equal(integrityTests(), 5, 'each cold archive is tested once across both listings');
    });

    it('re-tests an archive whose size or mtime changed instead of reusing its earlier verdict (bit rot that changes neither is only caught after a restart)', async () => {
      assert.equal((await listBackups()).length, 5);
      const victim = path.join(BACKUP_DIR, `backup-${prefix}-2.zip`);
      const before = fs.statSync(victim);
      fs.writeFileSync(victim, 'truncated by a failed copy');
      fs.utimesSync(victim, before.atime, before.mtime);
      const baseline = integrityTests();

      const names = (await listBackups()).map(backup => backup.filename);
      assert.equal(integrityTests(), baseline + 1, 'only the changed archive is re-tested');
      assert.equal(names.includes(`backup-${prefix}-2.zip`), false);
      assert.equal(names.length, 4);
    });

    it('lists a freshly created backup without re-running its integrity test', async () => {
      await listBackups();
      const result = await createBackup();
      assert.equal(result.success, true, result.error);
      created.push(path.join(BACKUP_DIR, result.filename));
      assert.ok(integrityTests() >= 6, 'createBackup validated the new archive before publishing');
      const afterCreate = integrityTests();

      assert.ok((await listBackups()).some(backup => backup.filename === result.filename));
      assert.equal(integrityTests(), afterCreate, 'listing reuses the verdict earned at publish time');
    });
  });

  it('getNewestBackupTimeAsync anchors to the newest listed archive from a cold verdict cache', async () => {
    // Read the anchor before listing, so it is the first look at every candidate.
    const anchor = await getNewestBackupTimeAsync();
    assert.equal(anchor, Date.parse((await listBackups())[0].createdAt));
  });

  it('getNewestBackupTimeAsync matches the listing when the mtime has a fractional millisecond', async () => {
    const filename = `backup-${prefix}-fractional.zip`;
    makeBackup(filename, Date.now());
    const seconds = Math.floor(Date.now() / 1000) + 60.0009;
    fs.utimesSync(path.join(BACKUP_DIR, filename), seconds, seconds);
    const [newest] = await listBackups();
    assert.equal(newest.filename, filename);
    assert.equal(await getNewestBackupTimeAsync(), Date.parse(newest.createdAt));
  });

  it('getNewestBackupTimeAsync skips an archive removed after directory enumeration', async (t) => {
    const newestRemaining = await getNewestBackupTimeAsync();
    const filename = `backup-${prefix}-disappearing.zip`;
    makeBackup(filename, newestRemaining + 1000);
    const readdirAsync = fs.promises.readdir;
    const readdir = t.mock.method(fs.promises, 'readdir', async (dir, ...args) => {
      const entries = await readdirAsync(dir, ...args);
      if (dir === BACKUP_DIR) {
        assert.ok(entries.includes(filename));
        fs.unlinkSync(path.join(dir, filename));
      }
      return entries;
    });

    assert.equal(await getNewestBackupTimeAsync(), newestRemaining);
    assert.equal(readdir.mock.callCount(), 1);
  });

  it('anchors the schedule to the newest valid archive, not a newer corrupt one', async () => {
    const newestValid = Date.parse((await listBackups())[0].createdAt);
    const corrupt = path.join(BACKUP_DIR, `backup-${prefix}-newer-corrupt.zip`);
    fs.writeFileSync(corrupt, 'partial archive');
    created.push(corrupt);
    const newerMtime = new Date(newestValid + 1000);
    fs.utimesSync(corrupt, newerMtime, newerMtime);
    assert.ok(fs.statSync(corrupt).mtimeMs > newestValid);
    assert.ok(Math.abs(await getNewestBackupTimeAsync() - newestValid) <= 1);
  });

  // #547: a route bug or hand-edited config.json can persist an invalid
  // maxBackups. pruneBackups must fall back to the default retain count
  // rather than deleting every archive on `slice(0)`/`slice(null)`-style bugs.
  const invalidMaxBackupsCases = [
    { label: '0', value: 0 },
    { label: 'null', value: null },
    { label: '-1', value: -1 },
    { label: 'a non-number ("5")', value: '5' },
    { label: 'NaN', value: NaN },
    { label: 'a non-integer (2.5)', value: 2.5 },
  ];

  for (const { label, value } of invalidMaxBackupsCases) {
    it(`falls back to the default retain count instead of deleting everything when maxBackups is ${label}`, async () => {
      assert.equal((await listBackups()).length, 5);

      // Fixture has 5 backups, well under the default retain count (7), so a
      // correct fallback deletes NOTHING here — a raw `slice(0)`/`slice(null)`
      // bug would instead have wiped out all 5.
      assert.ok(GLOBAL_DEFAULTS.backup.maxBackups > 5, 'fixture assumes the default retain count exceeds the 5 seeded backups');

      const result = await pruneBackups(value);
      assert.equal(result.pruned, 0);
      assert.equal(result.remaining, 5);
      assert.equal((await listBackups()).length, 5);
    });
  }
});

const { exerciseFundRestoreGeneration } = require('./helpers/fund-restore-generation');
it('full restore resets newer accounting and leaves closed-trades.json alone (#1702, #2777)', async (t) => {
  await exerciseFundRestoreGeneration(t, 'full');
});

it('full restore resets a configured fund that had no accounting files yet (#1702)', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-empty-fund-restore-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data');
  const baseConfigFile = path.join(root, 'base.json');
  const paths = { dataDir, baseConfigFile };
  fs.mkdirSync(dataDir);
  fs.writeFileSync(baseConfigFile, JSON.stringify({ exchanges: { coinbase: { pairs: { 'BTC-USDC': { productId: 'BTC-USDC', enabled: true } } } } }));
  const archived = await createBackup({ paths });
  assert.equal(archived.success, true, JSON.stringify(archived));
  const fundDir = path.join(dataDir, 'coinbase', 'BTC-USDC');
  fs.mkdirSync(fundDir, { recursive: true });
  for (const filename of ['fill-ledger.json', 'regime-state.json', 'closed-trades.json', 'state.json', 'manual-trades.json', 'pending-corrective-buys.json']) {
    fs.writeFileSync(path.join(fundDir, filename), '{"later":true}');
  }
  const result = await restoreBackup(archived.filename, { paths });
  assert.equal(result.success, true, JSON.stringify(result));
  // closed-trades.json (#2777) and pending-corrective-buys.json (#3445) are retired: restore leaves their live copies alone.
  assert.deepEqual(fs.readdirSync(fundDir).sort(), ['closed-trades.json', 'pending-corrective-buys.json']);
});

// #1885: a full archive restore would refuse must not be published as a recovery
// point, and one that already exists must not displace a usable archive.
describe('backup-service — unrestorable archives never displace usable recovery points (#1885)', () => {
  const { ledgerOf } = require('./helpers/ledger-fixture');
  const baseConfigFile = path.join(DATA_DIR, '__base_1885__.json');
  const paths = { dataDir: DATA_DIR, baseConfigFile };
  const fundDir = path.join(DATA_DIR, 'coinbase', 'BTC-USDC');
  const ledgerFile = path.join(fundDir, 'fill-ledger.json');
  const journalFile = path.join(fundDir, '.dca-import-journal.json');
  const archives = () => fs.readdirSync(BACKUP_DIR).filter((name) => name.endsWith('.zip')).sort();

  beforeEach(() => {
    fs.rmSync(BACKUP_DIR, { recursive: true, force: true });
    fs.mkdirSync(fundDir, { recursive: true });
    fs.writeFileSync(baseConfigFile, JSON.stringify({ exchanges: { coinbase: { pairs: { 'BTC-USDC': { productId: 'BTC-USDC' } } } } }));
    fs.writeFileSync(ledgerFile, JSON.stringify(ledgerOf('t1')));
  });
  afterEach(() => {
    fs.rmSync(path.join(DATA_DIR, 'coinbase'), { recursive: true, force: true });
    fs.rmSync(baseConfigFile, { force: true });
    fs.rmSync(BACKUP_DIR, { recursive: true, force: true });
  });

  /** Rename to an older stable timestamp so later archives sort newer. */
  const makeUsable = async () => {
    const created = await createBackup({ paths });
    assert.equal(created.success, true, created.error);
    const older = 'backup-2020-01-01T00-00-00-usable.zip';
    fs.renameSync(path.join(BACKUP_DIR, created.filename), path.join(BACKUP_DIR, older));
    return older;
  };

  /** A newer archive whose members are overwritten after validated creation. */
  const makeUnrestorable = async (members) => {
    const created = await createBackup({ paths });
    assert.equal(created.success, true, created.error);
    const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-1885-plant-'));
    try {
      for (const [rel, bytes] of Object.entries(members)) {
        fs.mkdirSync(path.dirname(path.join(staging, rel)), { recursive: true });
        fs.writeFileSync(path.join(staging, rel), bytes);
      }
      assert.equal(spawnSync('zip', ['-q', path.join(BACKUP_DIR, created.filename), ...Object.keys(members)], { cwd: staging }).status, 0);
    } finally { fs.rmSync(staging, { recursive: true, force: true }); }
    return created.filename;
  };

  it('refuses to publish a backup carrying an unresolved DCA import, leaving journal and accounting untouched', async () => {
    const usable = await makeUsable();
    fs.writeFileSync(journalFile, JSON.stringify({ version: 1, status: 'publishing', entries: [] }));
    const journalBefore = fs.readFileSync(journalFile);
    const ledgerBefore = fs.readFileSync(ledgerFile);

    const result = await createBackup({ paths });
    assert.equal(result.success, false);
    assert.match(result.error, /DCA import was unresolved/);
    assert.deepEqual(archives(), [usable], 'no archive or temp file left behind');
    assert.deepEqual(fs.readFileSync(journalFile), journalBefore);
    assert.deepEqual(fs.readFileSync(ledgerFile), ledgerBefore);
    assert.equal((await pruneBackups(1)).pruned, 0);
    assert.deepEqual(archives(), [usable]);
  });

  it('refuses to publish a backup whose accounting payload restore would reject', async () => {
    const usable = await makeUsable();
    fs.writeFileSync(ledgerFile, '{"fills":[]}');
    const result = await createBackup({ paths });
    assert.equal(result.success, false);
    assert.match(result.error, /Archive accounting is not readable by this build/);
    assert.deepEqual(archives(), [usable]);
    assert.equal(fs.readFileSync(ledgerFile, 'utf8'), '{"fills":[]}');
  });

  it('preserves existing unrestorable archives without letting them consume retention or the schedule anchor', async () => {
    const usable = await makeUsable();
    const journaled = await makeUnrestorable({ 'coinbase/BTC-USDC/.dca-import-journal.json': '{"version":1}' });
    const badLedger = await makeUnrestorable({ 'coinbase/BTC-USDC/fill-ledger.json': '{"fills":[]}' });

    assert.deepEqual((await listBackups({ deep: true })).map((b) => b.filename), [usable]);
    assert.equal(await getNewestBackupTimeAsync(), Date.UTC(2020, 0, 1));
    const pruned = await pruneBackups(1);
    assert.equal(pruned.pruned, 0);
    assert.deepEqual(archives(), [usable, journaled, badLedger].sort(), 'invalid archives kept for inspection');
  });

  it('retries, rather than remembering, a check that temporary storage made impossible (#3005)', async (t) => {
    const usable = await makeUsable();
    const tmpdir = t.mock.method(os, 'tmpdir', () => path.join(DATA_DIR, '__no_such_tmp__'));
    assert.deepEqual(await listBackups({ deep: true }), []);
    tmpdir.mock.restore();
    assert.deepEqual((await listBackups({ deep: true })).map((b) => b.filename), [usable]);
  });

  it('does not follow an accounting member stored as a symlink while validating (#3005)', async (t) => {
    await makeUsable();
    const created = await createBackup({ paths });
    assert.equal(created.success, true, created.error);
    const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-3005-link-'));
    t.after(() => fs.rmSync(staging, { recursive: true, force: true }));
    const outside = path.join(staging, 'outside.json');
    fs.writeFileSync(outside, JSON.stringify(ledgerOf('outside')));
    fs.mkdirSync(path.join(staging, 'coinbase', 'BTC-USDC'), { recursive: true });
    fs.symlinkSync(outside, path.join(staging, 'coinbase', 'BTC-USDC', 'fill-ledger.json'));
    assert.equal(spawnSync('zip', ['-q', '-y', path.join(BACKUP_DIR, created.filename), 'coinbase/BTC-USDC/fill-ledger.json'], { cwd: staging }).status, 0);

    assert.equal((await listBackups({ deep: true })).some((b) => b.filename === created.filename), false);
  });

  it('lists without reading accounting payloads, yet restore still refuses an unreadable payload (#2530)', async () => {
    const usable = await makeUsable();
    const badLedger = await makeUnrestorable({ 'coinbase/BTC-USDC/fill-ledger.json': '{"fills":[]}' });

    // The GET listing is shallow: it cannot afford one unzip per accounting file.
    assert.deepEqual((await listBackups()).map((b) => b.filename).sort(), [usable, badLedger].sort());
    assert.deepEqual((await listBackups({ deep: true })).map((b) => b.filename), [usable]);

    const staged = await restoreBackup(badLedger, { paths });
    assert.equal(staged.success, false, 'restore staging validates every payload');
  });

  it('keeps valid current and legacy root-layout archives eligible, and rejects an incompatible legacy state file', async () => {
    const legacy = (name, state) => {
      const source = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-1885-legacy-'));
      try {
        fs.writeFileSync(path.join(source, 'state.json'), state);
        fs.mkdirSync(BACKUP_DIR, { recursive: true });
        assert.equal(spawnSync('zip', ['-q', path.join(BACKUP_DIR, name), 'state.json'], { cwd: source }).status, 0);
      } finally { fs.rmSync(source, { recursive: true, force: true }); }
    };
    const current = await makeUsable();
    legacy('backup-2021-01-01T00-00-00-legacy-ok.zip', '{"orders":[]}');
    legacy('backup-2022-01-01T00-00-00-legacy-bad.zip', '[1]');
    assert.deepEqual((await listBackups({ deep: true })).map((b) => b.filename),
      ['backup-2021-01-01T00-00-00-legacy-ok.zip', current]);
  });
});

describe('backup-service — transient unzip failures are retried, not remembered (#3615)', () => {
  const { ledgerOf } = require('./helpers/ledger-fixture');
  const { validateBackupArchiveAsync } = require('../src/backup/backup-archive');
  const baseConfigFile = path.join(DATA_DIR, '__base_3615__.json');
  const paths = { dataDir: DATA_DIR, baseConfigFile };
  const fundDir = path.join(DATA_DIR, 'coinbase', 'BTC-USDC');
  const ledgerFile = path.join(fundDir, 'fill-ledger.json');
  const realUnzip = spawnSync('which', ['unzip']).stdout.toString().trim();
  let fakeBin;
  let failSwitch;
  let archive;
  let archivePath;
  let fixtureRuns = 0;

  // The unzip shim fails only the call whose first flag the switch names (`<flag>|disk` exits 50,
  // `<flag>|crc` exits 2 like a CRC mismatch) and runs the real binary otherwise.
  const failUnzip = (spec) => fs.writeFileSync(failSwitch, spec);
  const healUnzip = () => fs.rmSync(failSwitch, { force: true });

  beforeEach(async () => {
    fs.rmSync(BACKUP_DIR, { recursive: true, force: true });
    fs.mkdirSync(fundDir, { recursive: true });
    fs.writeFileSync(baseConfigFile, JSON.stringify({ exchanges: { coinbase: { pairs: { 'BTC-USDC': { productId: 'BTC-USDC' } } } } }));
    fs.writeFileSync(ledgerFile, JSON.stringify(ledgerOf('t1')));
    const created = await createBackup({ paths });
    assert.equal(created.success, true, created.error);
    // createBackup caches the verdict it earned at publish time under the old path. Rename to a
    // fresh name so the listing below is a cold first look that actually runs unzip.
    archive = `backup-2020-01-01T00-00-00-3615-${++fixtureRuns}.zip`;
    fs.renameSync(path.join(BACKUP_DIR, created.filename), path.join(BACKUP_DIR, archive));
    archivePath = path.join(BACKUP_DIR, archive);
    fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-3615-unzip-'));
    failSwitch = path.join(fakeBin, 'fail');
    fs.writeFileSync(path.join(fakeBin, 'unzip'), `#!/bin/sh
spec=$(cat "${failSwitch}" 2>/dev/null)
case "$spec" in
  "$1|disk") echo "disk full" >&2; exit 50 ;;
  "$1|crc") exit 2 ;;
  "$1|kill") kill -TERM $$ ;;
  "$1|exit"*) exit "\${spec#"$1|exit"}" ;;
esac
exec ${realUnzip} "$@"
`, { mode: 0o755 });
    process.env.PATH = `${fakeBin}${path.delimiter}${originalPath}`;
  });

  afterEach(() => {
    process.env.PATH = originalPath;
    fs.rmSync(fakeBin, { recursive: true, force: true });
    fs.rmSync(path.join(DATA_DIR, 'coinbase'), { recursive: true, force: true });
    fs.rmSync(baseConfigFile, { force: true });
    fs.rmSync(BACKUP_DIR, { recursive: true, force: true });
  });

  for (const flag of ['-tq', '-Z1', '-p']) {
    it(`reports exit 50 from unzip ${flag} as transient, not as a corrupt or legacy archive`, async () => {
      failUnzip(`${flag}|disk`);
      const verdict = await validateBackupArchiveAsync(archivePath, { allowLegacy: true });
      assert.equal(verdict.ok, false);
      assert.equal(verdict.transient, true);
      assert.equal(verdict.code, 'verify-unavailable');
    });
  }

  it('reports a spawn error (no unzip binary) as transient', async () => {
    process.env.PATH = '';
    const verdict = await validateBackupArchiveAsync(archivePath, { allowLegacy: true });
    process.env.PATH = `${fakeBin}${path.delimiter}${originalPath}`;
    assert.equal(verdict.ok, false);
    assert.equal(verdict.transient, true);
    assert.match(verdict.error, /ENOENT/);
  });

  for (const flag of ['-tq', '-Z1', '-p']) {
    it(`retries a backup after a transient unzip ${flag} failure instead of remembering it as invalid`, async () => {
      failUnzip(`${flag}|disk`);
      assert.deepEqual(await listBackups(), [], 'not listed while the check is unavailable');
      assert.equal(await getNewestBackupTimeAsync(), null);
      healUnzip();
      const listed = await listBackups();
      assert.deepEqual(listed.map((b) => b.filename), [archive]);
      assert.equal(await getNewestBackupTimeAsync(), Date.parse(listed[0].createdAt));
    });
  }

  it('retries after unzip is killed by a signal, which leaves no exit status and is not a verdict on the archive', async () => {
    failUnzip('-tq|kill');
    const verdict = await validateBackupArchiveAsync(archivePath, { allowLegacy: true });
    assert.equal(verdict.ok, false);
    assert.equal(verdict.transient, true);
    assert.deepEqual(await listBackups(), []);
    healUnzip();
    assert.deepEqual((await listBackups()).map((b) => b.filename), [archive]);
  });

  for (const code of [4, 7, 80]) {
    it(`retries a backup after unzip exits ${code} (memory or interruption), instead of remembering it as invalid`, async () => {
      failUnzip(`-tq|exit${code}`);
      const verdict = await validateBackupArchiveAsync(archivePath, { allowLegacy: true });
      assert.equal(verdict.transient, true);
      assert.deepEqual(await listBackups(), []);
      healUnzip();
      assert.deepEqual((await listBackups()).map((b) => b.filename), [archive]);
    });
  }

  it('inspect reports unzip exit 80 on the manifest read as verify-unavailable, not as a legacy archive', async () => {
    failUnzip('-p|exit80');
    const inspected = await inspectBackup(archive, { paths });
    healUnzip();
    assert.equal(inspected.success, false);
    assert.equal(inspected.code, 'verify-unavailable');
    assert.notEqual(inspected.legacy, true);
  });

  it('keeps a CRC-style unzip failure cached as invalid, so it is not retried on every listing', async () => {
    failUnzip('-tq|crc');
    const verdict = await validateBackupArchiveAsync(archivePath, { allowLegacy: true });
    assert.equal(verdict.ok, false);
    assert.equal(verdict.transient, undefined);
    assert.deepEqual(await listBackups(), []);
    healUnzip();
    assert.deepEqual(await listBackups(), [], 'a real integrity verdict is cached');
  });

  it('still rejects real corruption as non-transient: a CRC mismatch, a missing manifest and a malformed manifest', async () => {
    healUnzip();
    const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-3615-corrupt-'));
    try {
      // Stored (uncompressed) member with one payload byte flipped after zipping: a real CRC mismatch.
      fs.writeFileSync(path.join(staging, 'backup-manifest.json'), '{"manifestVersion":1,"createdAt":"2026-01-01T00:00:00Z","config":{},"CRCPROBE":1}');
      const crcZip = path.join(staging, 'crc.zip');
      assert.equal(spawnSync('zip', ['-q', '-0', crcZip, 'backup-manifest.json'], { cwd: staging }).status, 0);
      const bytes = fs.readFileSync(crcZip);
      bytes[bytes.indexOf('CRCPROBE')] = 0x58;
      fs.writeFileSync(crcZip, bytes);
      const crc = await validateBackupArchiveAsync(crcZip, { allowLegacy: true });
      assert.equal(crc.ok, false);
      assert.equal(crc.transient, undefined, 'a CRC mismatch is a verdict on the archive');

      fs.writeFileSync(path.join(staging, 'notes.txt'), 'no manifest here');
      const noManifestZip = path.join(staging, 'no-manifest.zip');
      assert.equal(spawnSync('zip', ['-q', noManifestZip, 'notes.txt'], { cwd: staging }).status, 0);
      const missing = await validateBackupArchiveAsync(noManifestZip, { allowLegacy: false });
      assert.equal(missing.ok, false);
      assert.equal(missing.transient, undefined, 'a missing manifest is a verdict on the archive');

      fs.writeFileSync(path.join(staging, 'backup-manifest.json'), '{"manifestVersion":');
      const badJsonZip = path.join(staging, 'bad-json.zip');
      assert.equal(spawnSync('zip', ['-q', badJsonZip, 'backup-manifest.json'], { cwd: staging }).status, 0);
      const malformed = await validateBackupArchiveAsync(badJsonZip, { allowLegacy: true });
      assert.equal(malformed.ok, false);
      assert.equal(malformed.transient, undefined, 'malformed JSON is a verdict on the archive');

      // Exit 51 is an archive that ends early: real truncation, not this machine.
      failUnzip('-tq|exit51');
      const truncated = await validateBackupArchiveAsync(crcZip, { allowLegacy: true });
      assert.equal(truncated.ok, false);
      assert.equal(truncated.transient, undefined, 'an early end of archive is a verdict on the archive');
      healUnzip();
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  });

  it('refuses a restore whose staging unzip hits a transient failure, changing no files', async () => {
    // Differ from the archived ledger, so a restore that wrongly wrote the archive's copy would show.
    fs.writeFileSync(ledgerFile, JSON.stringify(ledgerOf('live-after-backup')));
    const before = fs.readFileSync(ledgerFile, 'utf8');
    failUnzip('-q|disk');
    const result = await restoreBackup(archive, { paths });
    healUnzip();
    assert.equal(result.success, false);
    assert.equal(result.code, 'verify-unavailable');
    assert.equal(fs.readFileSync(ledgerFile, 'utf8'), before);
  });

  it('inspect reports a transient manifest read as verify-unavailable, not as a legacy archive', async () => {
    failUnzip('-p|disk');
    const inspected = await inspectBackup(archive, { paths });
    healUnzip();
    assert.equal(inspected.success, false);
    assert.equal(inspected.code, 'verify-unavailable');
    assert.notEqual(inspected.legacy, true);
  });
});

describe('backup-service — telemetry exclusion and two-phase finalization (#2823)', () => {
  const root = path.join(DATA_DIR, 'telemetry-fixture');
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  const seedInstall = () => {
    const dataDir = path.join(root, 'data');
    const baseConfigFile = path.join(root, 'base.json');
    const paths = { dataDir, baseConfigFile };
    const { ledgerOf, fixturePayload } = require('./helpers/ledger-fixture');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(baseConfigFile, JSON.stringify({
      exchanges: { coinbase: { pairs: { 'BTC-USDC': { productId: 'BTC-USDC', enabled: true } } } },
    }));
    const writeRel = (rel, contents) => {
      const full = path.join(dataDir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, contents);
    };
    // Live trading, fund, and UpDown files that MUST be preserved
    writeRel('coinbase/BTC-USDC/fill-ledger.json', JSON.stringify(ledgerOf('t1')));
    writeRel('coinbase/BTC-USDC/regime-state.json', JSON.stringify(fixturePayload('regime-state.json', { generation: 1 })));
    writeRel('updown-state.json', JSON.stringify({ version: 1 }));
    writeRel('updown-trades.json', JSON.stringify({ trades: [], nextId: 1 }));
    writeRel('updown/app-quotes.json', JSON.stringify({ quotes: [] }));
    writeRel('updown/up-dip-held.json', JSON.stringify({ held: null }));
    writeRel('updown/up-dip-paper.json', JSON.stringify({ balance: 1000 }));
    writeRel('updown/up-dip-paper-shadow.json', JSON.stringify({ balance: 1000 }));
    // Disposable telemetry that MUST be excluded by default
    writeRel('btc-feed/seconds-2026-01-01.jsonl', '{"ts":1,"price":50000}\n');
    writeRel('btc-feed/index-2026-01-01.jsonl', '{"ts":1,"value":50000}\n');
    writeRel('btc-feed/nested/deep.jsonl', '{"ts":2}\n');
    writeRel('updown/archive/paper-2026-01-01.json', '{"archived":true}');
    writeRel('updown/archive/source-coinbase-123/updown-state.json', '{"old":true}');
    return { paths, dataDir };
  };

  it('excludes btc-feed/** and updown/archive/** by default while preserving fund and live UpDown state', async () => {
    const { paths, dataDir } = seedInstall();
    const result = await createBackup({ paths });
    assert.equal(result.success, true, result.error);

    const entries = listZipEntries(path.join(dataDir, 'backups', result.filename));
    assert.equal(entries.some((e) => e === 'btc-feed' || e.startsWith('btc-feed/')), false,
      `btc-feed must be excluded by default, got: ${entries.join(', ')}`);
    assert.equal(entries.some((e) => e === 'updown/archive' || e.startsWith('updown/archive/')), false,
      `updown/archive must be excluded by default, got: ${entries.join(', ')}`);
    for (const preserved of [
      'backup-manifest.json',
      'coinbase/BTC-USDC/fill-ledger.json',
      'coinbase/BTC-USDC/regime-state.json',
      'updown-state.json',
      'updown-trades.json',
      'updown/app-quotes.json',
      'updown/up-dip-held.json',
      'updown/up-dip-paper.json',
      'updown/up-dip-paper-shadow.json',
    ]) {
      assert.ok(entries.includes(preserved), `expected ${preserved} in archive, got: ${entries.join(', ')}`);
    }
  });

  it('supports opt-in includeTelemetry to archive btc-feed/** and updown/archive/**', async () => {
    const { paths, dataDir } = seedInstall();
    const result = await createBackup({ includeTelemetry: true, paths });
    assert.equal(result.success, true, result.error);

    const entries = listZipEntries(path.join(dataDir, 'backups', result.filename));
    assert.ok(entries.includes('btc-feed/seconds-2026-01-01.jsonl'));
    assert.ok(entries.includes('btc-feed/nested/deep.jsonl'));
    assert.ok(entries.includes('updown/archive/paper-2026-01-01.json'));
    assert.ok(entries.includes('updown/archive/source-coinbase-123/updown-state.json'));
  });

  it('snapshotBackup + finalizeBackup deletes staging zip and preserves existing backups when validation fails', async () => {
    const { paths, dataDir } = seedInstall();
    const backupsDir = path.join(dataDir, 'backups');
    const existing = await createBackup({ paths });
    assert.equal(existing.success, true, existing.error);
    const existingBytes = fs.readFileSync(path.join(backupsDir, existing.filename));

    // Corrupt a payload so snapshotBackup succeeds (zip -r completes) and
    // finalizeBackup rejects the archive during validation.
    fs.writeFileSync(path.join(dataDir, 'coinbase', 'BTC-USDC', 'fill-ledger.json'), '{"fills":[]}');
    const snapped = await snapshotBackup({ paths });
    assert.equal(snapped.success, true);
    assert.equal(fs.existsSync(snapped.snapshot.zipPath), true, 'staging zip exists between snapshot and finalize');

    const finalized = await finalizeBackup(snapped.snapshot);
    assert.equal(finalized.success, false);
    assert.match(finalized.error, /Backup validation failed/);
    assert.equal(fs.existsSync(snapped.snapshot.zipPath), false, 'staging zip is deleted on failure');
    assert.deepEqual(fs.readdirSync(backupsDir), [existing.filename], 'existing backups remain untouched');
    assert.deepEqual(fs.readFileSync(path.join(backupsDir, existing.filename)), existingBytes);
  });

  it('spawnAsync enforces an optional maxBytes limit on stdout and stderr', async () => {
    const within = await spawnAsync(process.execPath, ['-e', 'process.stdout.write("12345")'], { maxBytes: 5 });
    assert.equal(within.error, undefined);
    assert.equal(within.status, 0);
    assert.equal(within.stdout.toString(), '12345');

    const overStdout = await spawnAsync(process.execPath, ['-e', 'process.stdout.write("x".repeat(4096))'], { maxBytes: 100 });
    assert.equal(overStdout.status, null);
    assert.equal(overStdout.error?.code, 'ERR_CHILD_PROCESS_MAX_BYTES');
    assert.match(overStdout.error?.message || '', /stdout exceeded maxBytes \(100\)/);

    const overStderr = await spawnAsync(process.execPath, ['-e', 'process.stderr.write("e".repeat(4096))'], { maxBytes: 100 });
    assert.equal(overStderr.status, null);
    assert.equal(overStderr.error?.code, 'ERR_CHILD_PROCESS_MAX_BYTES');
    assert.match(overStderr.error?.message || '', /stderr exceeded maxBytes \(100\)/);
  });
});
