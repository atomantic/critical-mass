// @ts-check
/**
 * A dry-run fund keeps its lifecycle on its paper position in
 * dry-run-state.json: start, reopen and the stopped auto-close read and write
 * that file and never open the live regime-state.json (#2664). A live fund is
 * unchanged. The handler modules destructure `isDryRunFund` at load, so it is
 * faked before a fresh require of them.
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const fundPaths = require('../src/config/fund-paths');
const configUtils = require('../src/config/config-utils');
const dryRunState = require('../src/engine/dry-run-state');
const { LIFECYCLE, closeDrainedEmptyPosition, createInitialRegimePositionState } = require('../src/regime/regime-state-store');

const originalGetExchangeDataDir = fundPaths.getExchangeDataDir;
let fundDryRun = true;
configUtils.isDryRunFund = () => fundDryRun;

for (const modulePath of ['../src/engine/engine-lifecycle-handlers', '../src/ipc/regime-ipc-handlers']) {
  delete require.cache[require.resolve(modulePath)];
}
const { registerEngineLifecycleHandlers } = require('../src/engine/engine-lifecycle-handlers');
const { registerRegimeIpcHandlers } = require('../src/ipc/regime-ipc-handlers');
const { IPC_CHANNELS } = require('../src/ipc/ipc-protocol');

const EXCHANGE = 'coinbase';
const PAIR = 'BTC-USD';
const LIVE_FILE_BYTES = '{"live":"regime-state.json fixture"}\n';

describe('dry-run fund lifecycle (#2664)', () => {
  /** @type {string} */
  let tmpDir;
  /** @type {string} */
  let liveFile;
  let spyCalls;
  let liveLifecycle;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dry-run-lifecycle-'));
    fundPaths.getExchangeDataDir = (exchange) => {
      const dir = path.join(tmpDir, exchange);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      return dir;
    };
    fundDryRun = true;
    spyCalls = { load: 0, save: 0, safe: 0 };
    liveLifecycle = LIFECYCLE.ACTIVE;
    liveFile = path.join(path.dirname(dryRunState.getStateFile(EXCHANGE, PAIR)), 'regime-state.json');
    fs.mkdirSync(path.dirname(liveFile), { recursive: true });
    fs.writeFileSync(liveFile, LIVE_FILE_BYTES);
  });

  afterEach(() => {
    fundPaths.getExchangeDataDir = originalGetExchangeDataDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const writePaper = (position) => dryRunState.forceSave(EXCHANGE, {
    isDryRun: true,
    executor: /** @type {any} */ ({ pendingOrders: [] }),
    position: { ...createInitialRegimePositionState(), ...position },
  }, PAIR);
  const readPaper = () => dryRunState.peekState(EXCHANGE, PAIR);
  const assertLiveUntouched = () => {
    assert.deepEqual(spyCalls, { load: 0, save: 0, safe: 0 });
    assert.equal(fs.readFileSync(liveFile, 'utf8'), LIVE_FILE_BYTES);
  };

  const liveSpies = () => ({
    loadFundRegimeState: () => { spyCalls.load++; return { position: { lifecycle: liveLifecycle } }; },
    saveFundRegimeState: () => { spyCalls.save++; },
    loadRegimeStateSafe: () => {
      spyCalls.safe++;
      return { state: { position: { lifecycle: liveLifecycle } }, error: null };
    },
  });

  const registerStart = () => {
    const handlers = new Map();
    registerEngineLifecycleHandlers({ onRequest: (channel, handler) => handlers.set(channel, handler) }, /** @type {any} */ ({
      regimeEngines: new Map(),
      resolvePair: (_exchange, pair) => pair,
      fundKey: (exchange, pair) => `${exchange}::${pair}`,
      fundLabel: (exchange, pair) => `${exchange}/${pair}`,
      logger: () => ({ info() {}, warn() {}, error() {} }),
      getFundConfig: () => ({}),
      // Stops the start right after the lifecycle refusal check.
      getAdapter: () => ({ hasValidKeys: () => false }),
      LIFECYCLE,
      saveRegimeRunningFlag: () => {},
      ...liveSpies(),
    }));
    return handlers.get(IPC_CHANNELS.REGIME_START);
  };

  const emitted = [];
  const registerIpc = () => {
    emitted.length = 0;
    const handlers = new Map();
    registerRegimeIpcHandlers({ onRequest: (channel, handler) => handlers.set(channel, handler) }, /** @type {any} */ ({
      regimeEngines: new Map(),
      resolvePair: (_exchange, pair) => pair,
      fundKey: (exchange, pair) => `${exchange}::${pair}`,
      fundLabel: (exchange, pair) => `${exchange}/${pair}`,
      logger: () => ({ info() {}, warn() {}, error() {} }),
      ioProxy: { emit: (event, payload) => emitted.push([event, payload]) },
      getStartStatus: () => null,
      getFundConfig: () => ({ dryRun: fundDryRun }),
      getMarketDataService: () => null,
      closeDrainedEmptyPosition,
      LIFECYCLE,
      saveRegimeRunningFlag: () => {},
      ...liveSpies(),
    }));
    return (channel) => handlers.get(channel)({}, EXCHANGE, PAIR);
  };

  describe('regime:start', () => {
    it('refuses a paper-closed fund even when the live file says active', async () => {
      writePaper({ lifecycle: LIFECYCLE.CLOSED });
      const result = await registerStart()({}, EXCHANGE, PAIR);
      assert.deepEqual(result, { success: false, error: 'Fund is closed — click Reopen in the fund header, then Start', needsOperator: true });
      assertLiveUntouched();
    });

    it('does not refuse a paper-active fund because a live file says closed', async () => {
      liveLifecycle = LIFECYCLE.CLOSED;
      writePaper({ lifecycle: LIFECYCLE.ACTIVE });
      const result = await registerStart()({}, EXCHANGE, PAIR);
      assert.equal(result.error, 'API keys not configured for this exchange');
      assertLiveUntouched();
    });

    it('still reads the live state for a live fund', async () => {
      fundDryRun = false;
      liveLifecycle = LIFECYCLE.CLOSED;
      writePaper({ lifecycle: LIFECYCLE.ACTIVE });
      const result = await registerStart()({}, EXCHANGE, PAIR);
      assert.match(result.error, /Fund is closed/);
      assert.equal(spyCalls.load, 1);
    });
  });

  describe('regime:reopen', () => {
    it('reopens a paper-closed fund in dry-run-state.json and leaves the live file alone', async () => {
      writePaper({ lifecycle: LIFECYCLE.CLOSED, lifecycleReason: 'operator closed', totalAsset: 0 });
      const before = readPaper();
      const call = registerIpc();

      const result = await call(IPC_CHANNELS.REGIME_REOPEN);

      assert.deepEqual(result, { success: true, exchange: EXCHANGE, pair: PAIR, lifecycle: 'active' });
      const after = readPaper();
      assert.equal(after.position.lifecycle, 'active');
      assert.equal(after.position.lifecycleReason, null);
      assert.ok(after.position.lifecycleChangedAt > 0);
      assert.equal(after.isDryRun, true);
      assert.notEqual(before, after);
      assert.deepEqual(emitted, [['regime:reopened', { exchange: EXCHANGE, pair: PAIR, isDryRun: true }]]);
      assertLiveUntouched();
    });

    it('reactivates a draining paper fund and leaves the live file alone', async () => {
      writePaper({ lifecycle: LIFECYCLE.DRAINING, lifecycleReason: 'winding down', totalAsset: 1 });
      const result = await registerIpc()(IPC_CHANNELS.REGIME_REOPEN);
      assert.equal(result.success, true);
      assert.equal(result.lifecycle, 'active');
      assert.equal(readPaper().position.lifecycle, 'active');
      assert.equal(readPaper().position.lifecycleReason, null);
      assert.equal(readPaper().position.totalAsset, 1);
      assertLiveUntouched();
    });

    it('refuses a paper fund that is already active, even when the live file is closed', async () => {
      liveLifecycle = LIFECYCLE.CLOSED;
      writePaper({ lifecycle: LIFECYCLE.ACTIVE });
      const result = await registerIpc()(IPC_CHANNELS.REGIME_REOPEN);
      assert.deepEqual(result, { success: false, error: 'Fund is not closed or draining (lifecycle=active)' });
      assert.equal(readPaper().position.lifecycle, 'active');
      assertLiveUntouched();
    });

    it('reports no saved state when the dry-run file is missing', async () => {
      const result = await registerIpc()(IPC_CHANNELS.REGIME_REOPEN);
      assert.deepEqual(result, { success: false, error: 'No saved regime state found' });
      assertLiveUntouched();
    });
  });

  describe('stopped status auto-close', () => {
    it('closes a draining, empty paper position in dry-run-state.json only', async () => {
      writePaper({ lifecycle: LIFECYCLE.DRAINING, totalAsset: 0, celestialBodies: [] });
      const result = await registerIpc()(IPC_CHANNELS.REGIME_STATUS);

      assert.equal(result.success, true);
      assert.equal(readPaper().position.lifecycle, 'closed');
      assert.deepEqual(emitted, [['regime:closed', { exchange: EXCHANGE, pair: PAIR, isDryRun: true }]]);
      assertLiveUntouched();
    });

    it('leaves a draining paper position that still holds asset', async () => {
      writePaper({ lifecycle: LIFECYCLE.DRAINING, totalAsset: 1 });
      await registerIpc()(IPC_CHANNELS.REGIME_STATUS);
      assert.equal(readPaper().position.lifecycle, 'draining');
      assert.deepEqual(emitted, []);
      assertLiveUntouched();
    });
  });
});
