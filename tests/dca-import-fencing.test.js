// @ts-check
/**
 * Engine-side guards around a DCA-to-Regime import (issue #2100).
 *
 * `regime:convert-dca` (preview:false) rewrites fill-ledger.json,
 * regime-state.json and state.json for a stopped fund. The import runs
 * synchronously; it refuses while an engine owns the fund, while a start is in
 * flight, or while another operator write to the fund awaits the exchange. The
 * stopped fund's market-data service writes nothing, so it is left running
 * (issue #3060).
 *
 * These drive the real registerRegimeIpcHandlers handlers through a fake
 * registrar; only their collaborators (and the dca-converter entrypoints) are
 * faked.
 */
const { describe, it, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');

const dcaConverter = require('../src/dca-legacy/dca-converter');
const { registerRegimeIpcHandlers } = require('../src/ipc/regime-ipc-handlers');
const { createStoppedFundWriteFence } = require('../src/engine/stopped-fund-write-fence');
const { fundKey, fundLabel, readBooleanFlag } = require('../src/shared-utils');
const { deferred } = require('./helpers/deferred');

const EXCHANGE = 'coinbase';
const PAIR = 'BTC-USD';
const CONVERT = 'regime:convert-dca';

const silentLogger = () => ({ info: () => {}, warn: () => {}, error: () => {} });

const createFakeRegistry = () => {
  const handlers = new Map();
  return { onRequest: (channel, handler) => handlers.set(channel, handler), handlers };
};

/**
 * Register the real regime IPC handlers with fake collaborators that log
 * every side effect, in order, into `calls`.
 */
const createHarness = ({ isStartInFlight = () => Boolean(false), isDcaImportPending = () => Boolean(false), regimeEngines = new Map() } = {}) => {
  const calls = [];
  const registry = createFakeRegistry();
  const invalidateStandaloneLedger = () => calls.push('invalidate');
  const stoppedFundWrites = createStoppedFundWriteFence({
    regimeEngines, fundKey, fundLabel, isStartInFlight, isDcaImportPending, invalidateStandaloneLedger,
    isStopInFlight: () => false,
  });
  registerRegimeIpcHandlers(registry, {
    regimeEngines, resolvePair: (_exchange, pair) => pair, fundKey, fundLabel, logger: silentLogger,
    readBooleanFlag, stoppedFundWrites, invalidateStandaloneLedger,
    isStartInFlight, isDcaImportPending,
  });
  mock.method(dcaConverter, 'executeConversion', () => {
    calls.push('executeConversion');
    return { success: true, summary: { pendingOrders: 1 } };
  });
  mock.method(dcaConverter, 'mergeToRegime', () => {
    calls.push('mergeToRegime');
    return { success: true, summary: { pendingOrders: 2 } };
  });
  mock.method(dcaConverter, 'previewConversion', () => {
    calls.push('previewConversion');
    return { summary: {} };
  });
  return { convert: registry.handlers.get(CONVERT), calls, stoppedFundWrites };
};

describe('regime:convert-dca guards (issue #2100)', () => {
  afterEach(() => mock.restoreAll());

  for (const merge of [false, true]) {
    const entry = merge ? 'mergeToRegime' : 'executeConversion';
    it(`runs ${entry} with the cached standalone ledger dropped around it`, async () => {
      const h = createHarness();

      const result = await h.convert({ preview: false, merge }, EXCHANGE, PAIR);

      assert.equal(result.success, true);
      assert.equal(result.preview, false);
      assert.deepEqual(h.calls, ['invalidate', entry, 'invalidate']);
    });
  }

  it('reports an import abort as a structured failure', async () => {
    const h = createHarness();
    mock.method(dcaConverter, 'executeConversion', () => {
      h.calls.push('executeConversion');
      throw new Error('staging aborted');
    });

    const result = await h.convert({ preview: false }, EXCHANGE, PAIR);

    assert.deepEqual(result, { success: false, exchange: EXCHANGE, pair: PAIR, error: 'staging aborted', recoveryPending: false });
    assert.deepEqual(h.calls, ['invalidate', 'executeConversion', 'invalidate']);
  });

  it('flags an interrupted publication as recoverable, and a retry completes it', async () => {
    let journalPresent = false;
    const h = createHarness({ isDcaImportPending: () => journalPresent });
    mock.method(dcaConverter, 'executeConversion', () => {
      h.calls.push('executeConversion');
      if (journalPresent) {
        journalPresent = false;
        return { success: true };
      }
      journalPresent = true;
      const err = /** @type {Error & {recoveryPending?: boolean}} */ (new Error('publish interrupted'));
      err.recoveryPending = true;
      throw err;
    });

    const result = await h.convert({ preview: false }, EXCHANGE, PAIR);
    assert.deepEqual(result, { success: false, exchange: EXCHANGE, pair: PAIR, error: 'publish interrupted', recoveryPending: true });

    const retried = await h.convert({ preview: false }, EXCHANGE, PAIR);
    assert.equal(retried.success, true);
    assert.equal(h.calls.filter((c) => c === 'executeConversion').length, 2);
  });

  it('keeps preview read-only', async () => {
    const h = createHarness();

    for (const payload of [{}, { preview: true }, { preview: true, merge: true }]) {
      const result = await h.convert(payload, EXCHANGE, PAIR);
      assert.equal(result.success, true);
      assert.equal(result.preview, true);
    }

    assert.deepEqual(h.calls, ['previewConversion', 'previewConversion', 'previewConversion']);
  });

  describe('gateway deadline', () => {
    it('runs an import whose deadline has not passed', async () => {
      const h = createHarness();

      const result = await h.convert({ preview: false, deadlineAt: Date.now() + 5_000 }, EXCHANGE, PAIR);

      assert.equal(result.success, true);
    });

    it('refuses an import whose deadline already passed without touching anything', async () => {
      const h = createHarness();

      const result = await h.convert({ preview: false, deadlineAt: Date.now() - 1 }, EXCHANGE, PAIR);

      assert.equal(result.success, false);
      assert.equal(result.retryable, true);
      assert.match(result.error, /gateway deadline — nothing was changed/);
      assert.deepEqual(h.calls, []);
    });

    for (const deadlineAt of ['soon', null, Number.NaN, Infinity]) {
      it(`rejects a non-finite deadlineAt (${String(deadlineAt)}) before importing`, async () => {
        const h = createHarness();

        const result = await h.convert({ preview: false, deadlineAt }, EXCHANGE, PAIR);

        assert.equal(result.success, false);
        assert.match(result.error, /deadlineAt must be a finite/);
        assert.deepEqual(h.calls, []);
      });
    }
  });

  describe('concurrency', () => {
    it('refuses while a regime engine owns the fund', async () => {
      const h = createHarness({ regimeEngines: new Map([[fundKey(EXCHANGE, PAIR), {}]]) });

      const result = await h.convert({ preview: false }, EXCHANGE, PAIR);

      assert.equal(result.success, false);
      assert.match(result.error, /Regime engine is running/);
      assert.deepEqual(h.calls, []);
    });

    it('refuses while a start attempt is in flight', async () => {
      const h = createHarness({ isStartInFlight: () => true });

      const result = await h.convert({ preview: false }, EXCHANGE, PAIR);

      assert.equal(result.success, false);
      assert.equal(result.retryable, true);
      assert.match(result.error, /starting/);
      assert.deepEqual(h.calls, []);
    });

    it('refuses while a manual-trade write to the fund awaits the exchange', async () => {
      const h = createHarness();
      const gate = deferred();
      const writing = h.stoppedFundWrites.run(EXCHANGE, PAIR, 'manual trade import', () => gate.promise);

      const result = await h.convert({ preview: false }, EXCHANGE, PAIR);
      gate.resolve(undefined);
      await writing;

      assert.equal(result.success, false);
      assert.equal(result.retryable, true);
      assert.match(result.error, /manual trade import or recalculate is writing/);
      assert.ok(!h.calls.includes('executeConversion'));
    });
  });
});
