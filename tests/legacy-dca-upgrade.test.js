// @ts-check
/**
 * Upgrade safety for installs that still hold Simple DCA records (#2391 Phase 2).
 * For each generation an operator can upgrade from (v3.2.0, and v3.1.0 or
 * older), a synthetic data dir must load, be reported on start and over
 * GET /api/legacy-dca, be left byte-identical by every read, and still convert.
 * Each step runs in a child process whose CRITICAL_MASS_DATA_DIR is the fixture.
 */
const { afterEach, describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { GENERATIONS, hashTree, writeLegacyDcaFixture } = require('./helpers/legacy-dca-fixture');

const scratch = [];
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const fixtureDir = (generation) => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-legacy-dca-upgrade-'));
  scratch.push(dir);
  writeLegacyDcaFixture(dir, generation);
  return dir;
};

/** Run one child step against `dir` and return its parsed result. */
const run = (dir, step) => {
  const result = spawnSync(process.execPath, [join(__dirname, 'helpers/legacy-dca-upgrade-child.js'), step], {
    env: { ...process.env, CRITICAL_MASS_DATA_DIR: dir },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  const line = result.stdout.split('\n').find((text) => text.startsWith('RESULT '));
  assert.ok(line, `no result from ${step}: ${result.stdout}`);
  return JSON.parse(line.slice('RESULT '.length));
};

const COINBASE = { exchange: 'coinbase', pair: 'BTC-USDC' };
const GEMINI = { exchange: 'gemini', pair: 'ETHUSD' };
const CRYPTOCOM = { exchange: 'cryptocom', pair: 'CRO_USD' };
const COINBASE_COUNTS = { ...COINBASE, orders: 4, sells: 1, pendingBuy: 0, placements: 2 };
const GEMINI_COUNTS = { ...GEMINI, orders: 0, sells: 1, pendingBuy: 1, placements: 0 };
const FLAG_WARNING = 'global.simpleDcaEnabled is set, but Simple DCA has been removed: nothing schedules, places or tracks Simple DCA orders. Open Simple DCA sells stay on the exchange until you cancel them; converting a fund does not cancel them. Use Convert DCA on each fund listed below. Once every fund is converted, stop the stack, then set global.simpleDcaEnabled to false in data/config.json.';

for (const generation of GENERATIONS) {
  describe(`upgrading from ${generation} with unconverted Simple DCA records`, () => {
    it('loads the config, reports every affected fund and changes no file', () => {
      const dir = fixtureDir(generation);
      const before = hashTree(dir);
      const result = run(dir, 'inspect');
      assert.deepEqual(hashTree(dir), before, 'a read changed, added or removed a file');

      assert.deepEqual(result.layout, [], 'the fixture must be a layout the current code starts on');

      // Config loads: every fund and every stored Simple DCA key.
      assert.deepEqual(result.funds, [COINBASE, GEMINI, CRYPTOCOM]);
      const coinbase = result.fundConfigs['coinbase/BTC-USDC'];
      assert.deepEqual({ ...coinbase, intervalsToSpread: undefined, daysToSpread: undefined }, {
        enabled: true, intervalType: '4hour', sellMarkupPercent: 10, holdbackPercent: 10, maxBuyPrice: 200000,
        dcaStrategy: 'fixed', fibBaseAmount: 10, consolidateAfterOrders: 25, consolidateInterval: 'weekly',
        intervalsToSpread: undefined, daysToSpread: undefined,
      });
      if (generation === 'v3.2.0') {
        assert.equal(coinbase.intervalsToSpread, 20);
        assert.equal('daysToSpread' in coinbase, false);
      } else {
        // The pre-rename key loads as stored. The effective interval count is
        // the one v3.1.0 resolved for it too, so upgrading changes nothing.
        assert.equal(coinbase.daysToSpread, 20);
        assert.equal(coinbase.intervalsToSpread, 60);
      }
      assert.deepEqual(result.fundConfigs['gemini/ETHUSD'], {
        enabled: true, intervalsToSpread: 25, intervalType: 'daily', sellMarkupPercent: 8, holdbackPercent: 5, maxBuyPrice: 10000,
        dcaStrategy: 'fibonacci', fibBaseAmount: 10,
      });
      assert.equal(result.exchanges.status, 200);
      assert.deepEqual(result.exchanges.funds, [COINBASE, GEMINI, CRYPTOCOM]);
      // The fund list no longer reports a Simple DCA strategy or the global
      // flag (#2697); the stored keys stay in each fund config above, and the
      // flag reaches the banner through GET /api/legacy-dca below.
      assert.deepEqual(result.exchanges.bodyKeys, ['exchanges']);
      assert.equal(result.exchanges.fundsWithStrategy, 0);

      // Startup report: one WARN per affected fund, none for the regime-only fund.
      const fundWarnings = result.warnings.filter(({ message }) => message.startsWith('['));
      assert.equal(fundWarnings.length, 2);
      assert.ok(result.warnings.every(({ level }) => level === 'WARN'));
      const [coinbaseWarning, geminiWarning] = fundWarnings.map(({ message }) => message);
      assert.match(coinbaseWarning, /^\[coinbase\/BTC-USDC\] .*4 order record\(s\), 1 locally tracked open sell\(s\), 0 buy\(s\) awaiting fill recovery, 2 Simple DCA placement\(s\)/);
      assert.match(coinbaseWarning, /Unresolved Placements/);
      assert.match(geminiWarning, /^\[gemini\/ETHUSD\] .*1 locally tracked open sell\(s\), 1 buy\(s\) awaiting fill recovery/);
      assert.match(geminiWarning, /Convert DCA refuses while a buy awaits fill recovery; see "Simple DCA was removed" in the README\./);
      assert.ok(!result.warnings.some(({ message }) => /cryptocom/.test(message)));
      assert.ok(!result.warnings.some(({ message }) => /fixture-|docs\//.test(message)), 'warnings name no order id or docs path');

      // The inventory and the read route agree, and the route carries counts only.
      assert.deepEqual(result.inventory, [
        { ...COINBASE_COUNTS, label: 'coinbase/BTC-USDC' }, { ...GEMINI_COUNTS, label: 'gemini/ETHUSD' },
      ]);
      assert.deepEqual(result.legacyRoute, { status: 200, body: { success: true, funds: [COINBASE_COUNTS, GEMINI_COUNTS], simpleDcaEnabled: true } });
      assert.doesNotMatch(JSON.stringify(result.legacyRoute.body), /fixture-|\/|state\.json/);

      // The dashboard's state read and the conversion preview still work.
      assert.deepEqual(result.stateReads, {
        'coinbase/BTC-USDC': { status: 200, orders: 7 },
        'gemini/ETHUSD': { status: 200, orders: 0 },
        'cryptocom/CRO_USD': { status: 200, orders: 0 },
      });
      assert.deepEqual(result.previews, {
        'coinbase/BTC-USDC': { pending: 3, filled: 1, skipped: 3, merge: false },
        'gemini/ETHUSD': { pending: 0, filled: 0, skipped: 0, merge: false },
      });
    });

    it('still converts each fund, and refuses the fund with a buy awaiting fill recovery without changing a file', () => {
      const dir = fixtureDir(generation);
      const before = hashTree(dir);
      const gemini = run(dir, 'convert-gemini');
      assert.equal(gemini.refused, true);
      assert.equal(gemini.error, 'DCA buy fixture-pending-buy-1 for gemini/ETHUSD is awaiting fill recovery, and Simple DCA can no longer resume it. Check the order on the exchange before converting; see "Simple DCA was removed" in the README.');
      assert.deepEqual(hashTree(dir), before, 'the refused conversion changed, added or removed a file');

      const coinbase = run(dir, 'convert-coinbase');
      assert.deepEqual(coinbase.summary, { pendingOrders: 3, filledOrders: 1, celestialBodies: coinbase.bodies });
      assert.ok(coinbase.bodies > 0);
      assert.deepEqual(coinbase.statuses, [
        { buyOrderId: 'fixture-buy-1', status: 'migrated_to_regime' },
        { buyOrderId: 'fixture-buy-2', status: 'migrated_to_regime' },
        { buyOrderId: 'fixture-buy-3', status: 'migrated_to_regime' },
        { buyOrderId: 'fixture-buy-4', status: 'migrated_to_regime' },
        { buyOrderId: 'fixture-buy-5', status: 'consolidated' },
        { buyOrderId: 'fixture-buy-6', status: 'migrated_to_regime' },
        { buyOrderId: 'fixture-buy-7', status: 'migrated_to_regime' },
      ]);
      // No order records remain for the converted fund. Its Simple DCA
      // placements still need an operator decision, so it stays listed.
      assert.deepEqual(coinbase.inventory, [
        { ...COINBASE_COUNTS, label: 'coinbase/BTC-USDC', orders: 0, sells: 0 },
        { ...GEMINI_COUNTS, label: 'gemini/ETHUSD' },
      ]);
    });

    it('starts the gateway with simpleDcaEnabled set and enabled DCA funds without scheduling, trading or changing a file', () => {
      const dir = fixtureDir(generation);
      const before = hashTree(dir);
      const result = run(dir, 'gateway');
      assert.deepEqual(hashTree(dir), before, 'starting the gateway or calling a removed route changed, added or removed a file');

      // start() ran to its end, and nothing schedules or runs a Simple DCA cycle.
      assert.ok(result.logs.some(({ message }) => /Critical Mass running on/.test(message)), 'start() did not run');
      assert.deepEqual(result.intervals, [], 'start() created an interval timer');
      assert.deepEqual(result.pendingWrites, [], 'a fund write ran during start()');
      assert.deepEqual(result.pendingWritesAfterRoutes, [], 'a removed route ran a fund write');
      assert.deepEqual(result.removedModules, []);
      assert.ok(!result.logs.some(({ message }) => /Interval:|next trade in|Scheduled trade/.test(message)), 'a Simple DCA schedule line was logged');

      // The flag WARN is logged once, and the per-fund WARNs follow it.
      const dcaWarnings = result.logs.filter(({ message }) => /simpleDcaEnabled|Simple DCA/.test(message));
      assert.ok(dcaWarnings.every(({ level }) => level === 'WARN'));
      assert.equal(dcaWarnings[0].message, FLAG_WARNING);
      assert.equal(dcaWarnings.filter(({ message }) => message === FLAG_WARNING).length, 1);
      assert.deepEqual(dcaWarnings.slice(1).map(({ message }) => message.slice(0, message.indexOf(']') + 1)), [
        '[coinbase/BTC-USDC]', '[gemini/ETHUSD]',
      ]);

      // Every removed Simple DCA route answers the gateway's JSON 404 for each DCA fund.
      assert.equal(result.routes.length, 14);
      for (const { fund, method, route, status, body } of result.routes) {
        assert.equal(status, 404, `${method} ${fund} ${route}`);
        assert.deepEqual(body, { success: false, error: 'Not found' }, `${method} ${fund} ${route}`);
      }
    });
  });
}
