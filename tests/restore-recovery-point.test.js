// @ts-check
/**
 * A committed restore drops its rollback copies, so the pre-restore archive is
 * the only way back from restoring the wrong archive. This drives the real
 * archive writer and applier in a temp data root and proves the recovery
 * archive restores the newer state the restore replaced.
 */
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { performRestore } = require('../src/backup/restore-coordinator');
const { createBackup, stageRestore, applyStagedAsync } = require('../src/backup/backup-service');
const { restoreBackup } = require('./helpers/restore-backup');

const logger = { info: () => {}, warn: () => {}, error: () => {} };
const roots = [];
after(() => { for (const root of roots) fs.rmSync(root, { recursive: true, force: true }); });

describe('pre-restore recovery archive', () => {
  it('undoes a restore of an older archive', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-restore-recovery-'));
    roots.push(root);
    const paths = { dataDir: path.join(root, 'data'), baseConfigFile: path.join(root, 'base.json') };
    const fundFile = path.join(paths.dataDir, 'coinbase', 'BTC-USDC', 'regime-state.json');
    fs.mkdirSync(path.dirname(fundFile), { recursive: true });
    fs.writeFileSync(paths.baseConfigFile, JSON.stringify({
      exchanges: { coinbase: { pairs: { 'BTC-USDC': { productId: 'BTC-USDC', enabled: true } } } },
    }));
    const generation = () => JSON.parse(fs.readFileSync(fundFile, 'utf8')).generation;

    fs.writeFileSync(fundFile, JSON.stringify({ generation: 'old' }));
    const older = await createBackup({ paths });
    assert.equal(older.success, true, older.error);
    fs.writeFileSync(fundFile, JSON.stringify({ generation: 'newer' }));

    const { status, body } = await performRestore({
      filename: older.filename,
      preflight: () => stageRestore(older.filename, { paths, logger }),
      restore: (_name, handle) => applyStagedAsync(handle),
      createRecoveryPoint: () => createBackup({ paths }),
      logger,
    });
    assert.equal(status, 200, body.error);
    assert.equal(generation(), 'old');
    assert.notEqual(body.recoveryPoint, older.filename);
    assert.ok(body.message.includes(body.recoveryPoint));

    assert.equal((await restoreBackup(body.recoveryPoint, { paths, logger })).success, true);
    assert.equal(generation(), 'newer', 'restoring the recovery archive undoes the restore');
  });

  it('routes default pre-restore recovery point preserves btc-feed and updown/archive when undone', async () => {
    const { loadWithFakes } = require('./helpers/module-fakes');
    const { createFakeApp, invoke } = require('./helpers/route-harness');
    const seen = [];
    const registerSettingsRoutes = loadWithFakes('routes/settings-routes', {
      'backup/backup-service': (actual) => ({
        ...actual,
        createBackup: async (options) => { seen.push(options); return { success: true, filename: 'backup-rec.zip', sizeBytes: 10 }; },
      }),
      'backup/restore-coordinator': () => ({
        performRestore: async ({ createRecoveryPoint }) => {
          await createRecoveryPoint();
          return { status: 200, body: { success: true } };
        },
      }),
      'config/config-utils': (actual) => ({ ...actual, getConfiguredExchanges: () => [] }),
      logger: () => ({ createContextLogger: () => logger }),
    });
    const app = createFakeApp();
    registerSettingsRoutes(app, { notifier: {}, exchangeIPCMap: {}, rescheduleBackupTimer() {}, runBackup: async () => ({ success: true }) });
    const res = await invoke(app, 'POST /api/backups/:filename/restore', { params: { filename: 'backup-old.zip' }, body: {} });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(seen, [{ includeTelemetry: true }]);
  });
});

describe('single-fund restore recovery archive on live exchanges', () => {
  // Runs the real route and restore coordinator; only archive I/O and IPC are faked.
  const restoreFund = async (exchanges, { pauseAck = { success: true, quiesced: true }, connected = true, resumeAck = { success: true } } = {}) => {
    const { loadWithFakes } = require('./helpers/module-fakes');
    const { createFakeApp, invoke } = require('./helpers/route-harness');
    const events = [];
    const warned = [];
    const record = (event, value) => async () => { events.push(event); return value; };
    const ipc = (exchange) => ({
      isConnected: () => exchange === 'coinbase' || connected,
      request: async (channel, payload) => {
        const window = channel === 'engine:maintenance';
        events.push(`${channel}${window ? `:${payload.active ? payload.kind ?? 'restore' : 'off'}` : ''} ${exchange}`);
        if (window) return { success: true, maintenance: payload.active ? { kind: payload.kind, reason: payload.reason } : null };
        if (channel === 'regime:stop-all') return { success: true, stopped: [] };
        if (channel === 'engine:backup-pause') return pauseAck;
        if (channel === 'engine:backup-resume') return resumeAck;
        return { success: true };
      },
    });
    const registerSettingsRoutes = loadWithFakes('routes/settings-routes', {
      'backup/backup-service': (actual) => ({
        ...actual,
        checkFundStateRestorePreconditionsAsync: async () => ({ ok: true }),
        restoreFundStateBackupAsync: record('apply', { success: true, filesRestored: 1 }),
        createBackup: record('createBackup', { success: true, filename: 'full.zip' }),
        snapshotBackup: async (options) => {
          assert.ok(!options?.includeTelemetry, 'telemetry would lengthen the pause and a fund restore never writes it');
          events.push('snapshot');
          return { success: true, snapshot: {} };
        },
        finalizeBackup: record('finalize', { success: true, filename: 'undo.zip' }),
      }),
      'config/config-utils': (actual) => ({ ...actual, getConfiguredExchanges: () => exchanges }),
      logger: () => ({ createContextLogger: () => ({ ...logger, error: (message) => warned.push(message) }) }),
    });
    const app = createFakeApp();
    registerSettingsRoutes(app, {
      notifier: {}, rescheduleBackupTimer() {}, runBackup: async () => ({ success: true }),
      exchangeIPCMap: Object.fromEntries(exchanges.map((name) => [name, ipc(name)])),
    });
    const res = await invoke(app, 'POST /api/backups/fund-state/:snapshotId/:exchange/:pair/restore', {
      params: { snapshotId: 'snap', exchange: 'coinbase', pair: 'BTC-USDC' },
    });
    assert.equal(res.statusCode, 200, res.body.error);
    assert.ok(events.includes('apply'), 'the fund restore completes');
    return { body: res.body, events, warned };
  };

  it('holds the other exchanges only around the snapshot', async () => {
    const { body, events } = await restoreFund(['coinbase', 'gemini']);
    assert.deepEqual(events.slice(events.indexOf('engine:maintenance:backup gemini'), events.indexOf('apply') + 1), [
      'engine:maintenance:backup gemini', 'engine:backup-pause gemini', 'snapshot',
      'engine:backup-resume gemini', 'engine:maintenance:off gemini', 'finalize', 'apply',
    ]);
    assert.ok(!events.includes('createBackup'));
    assert.ok(!events.includes('engine:backup-pause coinbase'), 'the restored exchange is stopped, not paused');
    assert.equal(body.recoveryPoint, 'undo.zip');
    assert.equal(body.warnings, undefined);
  });

  /** @type {Array<[string, Parameters<typeof restoreFund>[1]]>} */
  const unpausable = [
    ['refuses the backup pause', { pauseAck: { success: false, quiesced: false } }],
    ['is disconnected', { connected: false }],
  ];
  for (const [name, options] of unpausable) {
    it(`skips the archive but still restores when another engine ${name}`, async () => {
      const { body, events } = await restoreFund(['coinbase', 'gemini'], options);
      assert.ok(!events.some((event) => ['snapshot', 'finalize', 'createBackup'].includes(event)), events.join());
      assert.equal(body.recoveryPoint, undefined);
      assert.match(body.warnings[0], /Could not save a pre-restore recovery archive \(Engine gemini/);
    });
  }

  it('tells the operator when another exchange fails to resume', async () => {
    const { body, warned } = await restoreFund(['coinbase', 'gemini'], { resumeAck: { success: false } });
    assert.equal(body.recoveryPoint, 'undo.zip');
    assert.deepEqual(body.warnings, ['Engine gemini failed to resume after backup']);
    assert.ok(warned.some((message) => message.includes('Engine gemini failed to resume')), warned.join());
  });

  it('adds no pause traffic on a single-exchange install', async () => {
    const { events } = await restoreFund(['coinbase']);
    assert.deepEqual(events, ['engine:maintenance:restore coinbase', 'regime:stop-all coinbase', 'snapshot', 'finalize',
      'apply', 'engine:maintenance:off coinbase']);
  });
});
