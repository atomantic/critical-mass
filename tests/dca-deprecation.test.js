const { afterEach, it } = require('node:test');
const assert = require('node:assert/strict');
const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { inspectDcaState, inventoryLegacyDca, isSimpleDcaFlagSet, reportDcaDeprecation } = require('../src/dca-legacy/dca-deprecation');
const { countLegacyDcaRecords, hasLegacyDcaRecords, isDcaPlacementIntent } = require('../shared/legacy-dca.mjs');

const scratch = [];
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(files, { enabled = false, intents = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'cm-dca-deprecation-'));
  scratch.push(dir);
  for (const [pair, contents] of Object.entries(files)) {
    if (contents !== null) writeFileSync(join(dir, pair), contents);
  }
  const lines = [];
  const options = {
    configuredFunds: Object.keys(files).map((pair) => ({ pair, exchange: 'coinbase' })),
    stateFile: (_exchange, pair) => join(dir, pair),
    describeIntents: (_exchange, pair) => intents[pair] ?? [],
  };
  reportDcaDeprecation({ ...options, enabled, log: (level, message) => lines.push({ level, message }) });
  const inventory = inventoryLegacyDca(options);
  for (const [pair, contents] of Object.entries(files)) {
    if (contents !== null) assert.equal(readFileSync(join(dir, pair), 'utf8'), contents);
  }
  return { lines, inventory, dir };
}

it('keeps an unused regime-only install quiet, but warns while simpleDcaEnabled is still true', () => {
  const files = {
    'BTC-USDC': JSON.stringify({ orders: [{ status: 'migrated_to_regime' }, { status: 'consolidated' }] }),
    'ETH-USDC': null,
  };
  assert.deepEqual(fixture(files).lines, []);
  assert.deepEqual(fixture(files).inventory, []);
  const { lines } = fixture(files, { enabled: true });
  assert.deepEqual(lines, [{
    level: 'WARN',
    message: 'global.simpleDcaEnabled is set, but Simple DCA has been removed: nothing schedules, places or tracks Simple DCA orders. Open Simple DCA sells stay on the exchange until you cancel them; converting a fund does not cancel them. Use Convert DCA on each fund listed below. Once every fund is converted, stop the stack, then set global.simpleDcaEnabled to false in data/config.json.',
  }]);
  // Only `true` counts as set.
  for (const enabled of [undefined, 'true', 1]) {
    assert.deepEqual(fixture(files, { enabled: /** @type {any} */ (enabled) }).lines, []);
  }
});

it('reads the flag as set only when global.simpleDcaEnabled is true', () => {
  for (const [value, expected] of [[true, true], [false, false], [undefined, false], ['true', false], [1, false]]) {
    assert.equal(isSimpleDcaFlagSet({ simpleDcaEnabled: value }), expected, String(value));
  }
  assert.equal(isSimpleDcaFlagSet({}), false);
});

it('adds the flag to GET /api/legacy-dca', async () => {
  const { createFakeApp, invoke } = require('./helpers/route-harness');
  for (const flag of [true, false]) {
    const app = createFakeApp();
    require('../src/routes/legacy-dca-routes')(app, { inventory: () => [], flagSet: () => flag });
    const res = await invoke(app, 'GET /api/legacy-dca');
    assert.deepEqual(res.body, { success: true, funds: [], simpleDcaEnabled: flag });
  }
});

it('reports legacy obligations even when disabled, without double-counting Fibonacci sells', () => {
  const { lines, inventory } = fixture({
    'BTC-USDC': JSON.stringify({
      orders: [
        { status: 'pending', orderId: 'shared-fib-sell' },
        { status: 'awaiting_sell' },
        { status: 'sell_failed' },
        { status: 'filled' },
        { status: 'pending', orderId: 'already-consolidated', consolidatedInto: 'shared-fib-sell' },
      ],
      fibActiveSellOrderId: 'shared-fib-sell',
      pendingDcaBuy: { orderId: 'pending-buy' },
    }),
    'ETH-USDC': '{ broken',
    'LTC-USDC': JSON.stringify({ orders: [], fibActiveSellOrderId: 'standalone-sell' }),
  });
  assert.equal(lines.length, 3);
  assert.equal(lines.every(({ level }) => level === 'WARN'), true);
  assert.match(lines[0].message, /^\[coinbase\/BTC-USDC\] Simple DCA records not yet converted: 4 order record\(s\), 1 locally tracked open sell\(s\), 1 buy\(s\) awaiting fill recovery, 0 Simple DCA placement\(s\) with an unknown outcome\./);
  assert.match(lines[0].message, /Counts are not exchange-confirmed\. Check this fund's open orders on the exchange, stop the fund and use Convert DCA on its dashboard\./);
  assert.match(lines[0].message, /Convert DCA refuses while a buy awaits fill recovery; see "Simple DCA was removed" in the README\.$/);
  assert.doesNotMatch(lines[0].message, /shared-fib-sell|pending-buy|Unresolved Placements|docs\//);
  assert.equal(lines[1].message, "[coinbase/ETH-USDC] Could not read this fund's Simple DCA state (state.json). Repair it or move it aside, then check the exchange for open Simple DCA orders.");
  assert.match(lines[2].message, /LTC-USDC.*0 order record\(s\), 1 locally tracked open sell\(s\), 0 buy\(s\)/);
  assert.doesNotMatch(lines[2].message, /refuses/);
  assert.deepEqual(inventory, [
    { exchange: 'coinbase', pair: 'BTC-USDC', label: 'coinbase/BTC-USDC', orders: 4, sells: 1, pendingBuy: 1, placements: 0 },
    { exchange: 'coinbase', pair: 'ETH-USDC', label: 'coinbase/ETH-USDC', unreadable: true },
    { exchange: 'coinbase', pair: 'LTC-USDC', label: 'coinbase/LTC-USDC', orders: 0, sells: 1, pendingBuy: 0, placements: 0 },
  ]);
});

it('reports Simple DCA placements, even for a fund with no state records', () => {
  const { lines, inventory } = fixture({
    'BTC-USDC': null,
    'ETH-USDC': JSON.stringify({ orders: [{ status: 'migrated_to_regime' }] }),
  }, {
    intents: {
      'BTC-USDC': [{ action: 'dca_buy' }, { action: 'regime_entry' }, { action: 'regime_tp', dcaSellCoverage: { buyOrderIds: [] } }],
      'ETH-USDC': [{ action: 'regime_entry' }, { action: 'unknown' }],
    },
  });
  assert.deepEqual(inventory, [
    { exchange: 'coinbase', pair: 'BTC-USDC', label: 'coinbase/BTC-USDC', orders: 0, sells: 0, pendingBuy: 0, placements: 2 },
  ]);
  assert.equal(lines.length, 1);
  assert.match(lines[0].message, /0 order record\(s\), 0 locally tracked open sell\(s\), 0 buy\(s\) awaiting fill recovery, 2 Simple DCA placement\(s\) with an unknown outcome/);
  assert.match(lines[0].message, /After checking the exchange, resolve the Simple DCA placements under Unresolved Placements on the fund dashboard\.$/);
});

it('reads placement intents from disk without creating any directory', () => {
  const { DATA_DIR } = require('../src/config/paths');
  const exchange = `cm-legacy-dca-${process.pid}`;
  scratch.push(join(DATA_DIR, exchange));
  assert.deepEqual(inventoryLegacyDca({ configuredFunds: [{ exchange, pair: 'BTC-USDC' }] }), []);
  assert.equal(existsSync(join(DATA_DIR, exchange)), false, 'the inventory created a directory');

  mkdirSync(join(DATA_DIR, exchange, 'BTC-USDC'), { recursive: true });
  writeFileSync(join(DATA_DIR, exchange, 'BTC-USDC', 'placement-intents.json'), JSON.stringify({
    version: 1, intents: [{ id: 'a', status: 'unresolved', action: 'dca_sell_retry' }, { id: 'b', status: 'unresolved', action: 'regime_entry' }],
  }));
  assert.deepEqual(inventoryLegacyDca({ configuredFunds: [{ exchange, pair: 'BTC-USDC' }] }), [
    { exchange, pair: 'BTC-USDC', label: `${exchange}/BTC-USDC`, orders: 0, sells: 0, pendingBuy: 0, placements: 1 },
  ]);
  writeFileSync(join(DATA_DIR, exchange, 'BTC-USDC', 'placement-intents.json'), '{ broken');
  assert.deepEqual(inventoryLegacyDca({ configuredFunds: [{ exchange, pair: 'BTC-USDC' }] }), []);
});

it('keeps the inspectDcaState result shape the offline check script reads', () => {
  const { dir } = fixture({});
  const file = join(dir, 'state.json');
  writeFileSync(file, JSON.stringify({ orders: [{ status: 'pending', orderId: 'a' }, { status: 'filled' }], pendingDcaBuy: {} }));
  assert.deepEqual(inspectDcaState([{ label: 'x', file }, { label: 'missing', file: join(dir, 'none.json') }, { label: 'nofile' }]), [
    { label: 'x', legacyCount: 2, sellCount: 1, pendingBuy: 1 },
    { label: 'nofile', unreadable: true },
  ]);
  writeFileSync(file, JSON.stringify({ orders: [{ status: 'unexpected' }] }));
  assert.deepEqual(inspectDcaState([{ label: 'x', file }]), [{ label: 'x', unreadable: true }]);
});

it('shares one counting rule with the admin', () => {
  assert.deepEqual(countLegacyDcaRecords(null), { orders: 0, sells: 0, pendingBuy: 0 });
  assert.deepEqual(countLegacyDcaRecords({ orders: 'not-an-array', pendingDcaBuy: null }), { orders: 0, sells: 0, pendingBuy: 0 });
  assert.deepEqual(countLegacyDcaRecords({ orders: [{ status: 'pending' }, { status: 'pending', orderId: 's' }, { status: 'pending', orderId: 's' }] }), { orders: 3, sells: 1, pendingBuy: 0 });
  assert.equal(hasLegacyDcaRecords({ orders: 0, sells: 0, pendingBuy: 0 }), false);
  assert.equal(hasLegacyDcaRecords({ orders: 0, sells: 0, pendingBuy: 0, placements: 1 }), true);
  assert.equal(isDcaPlacementIntent({ action: 'fibonacci_sell' }), true);
  assert.equal(isDcaPlacementIntent({ action: 'dca_consolidate' }), true);
  assert.equal(isDcaPlacementIntent({ action: 'dca_sell_retry' }), true);
  assert.equal(isDcaPlacementIntent({ action: 'regime_entry', dcaSellCoverage: null }), false);
  assert.equal(isDcaPlacementIntent(null), false);
});
