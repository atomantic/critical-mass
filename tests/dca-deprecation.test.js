const { afterEach, it } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { reportDcaDeprecation } = require('../src/dca-deprecation');

const scratch = [];
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(files, enabled = false) {
  const dir = mkdtempSync(join(tmpdir(), 'cm-dca-deprecation-'));
  scratch.push(dir);
  for (const [pair, contents] of Object.entries(files)) {
    if (contents !== null) writeFileSync(join(dir, pair), contents);
  }
  const lines = [];
  reportDcaDeprecation({
    configuredFunds: Object.keys(files).map((pair) => ({ pair, exchange: 'coinbase' })),
    enabled,
    stateFile: (_exchange, pair) => join(dir, pair),
    log: (level, message) => lines.push({ level, message }),
  });
  for (const [pair, contents] of Object.entries(files)) {
    if (contents !== null) assert.equal(readFileSync(join(dir, pair), 'utf8'), contents);
  }
  return lines;
}

it('keeps an unused regime-only install quiet, but warns when DCA is enabled', () => {
  const files = {
    'BTC-USDC': JSON.stringify({ orders: [{ status: 'migrated_to_regime' }] }),
    'ETH-USDC': null,
  };
  assert.deepEqual(fixture(files), []);
  const lines = fixture(files, true);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].level, 'WARN');
  assert.match(lines[0].message, /scheduler, Backtest, Optimizer and legacy CLI still work/);
});

it('reports legacy obligations even when disabled, without double-counting Fibonacci sells', () => {
  const lines = fixture({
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
  assert.match(lines[0].message, /BTC-USDC.*4 unconverted order record\(s\), 1 locally tracked open sell\(s\), 1 buy\(s\) awaiting recovery/);
  assert.match(lines[0].message, /not exchange-confirmed/);
  assert.doesNotMatch(lines[0].message, /shared-fib-sell|pending-buy/);
  assert.match(lines[1].message, /ETH-USDC.*Could not inventory/);
  assert.match(lines[2].message, /LTC-USDC.*1 locally tracked open sell/);
});
