const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { createOrderExecutor } = require('../src/engine/order-executor');

const contextFor = (lines, prefix) => {
  const line = lines.find(candidate => candidate.startsWith(prefix));
  assert.ok(line, `missing log line starting with: ${prefix}`);
  const contextStart = line.lastIndexOf(' {');
  assert.notEqual(contextStart, -1, `missing structured context: ${line}`);
  return JSON.parse(line.slice(contextStart + 1));
};

describe('execution lifecycle structured logging', () => {
  it('preserves the entry-cancel summary and appends fund and outcome context', async () => {
    const lines = [];
    const originalLog = console.log;
    console.log = line => lines.push(line);

    try {
      const executor = createOrderExecutor('coinbase', {
        orderStaleMs: 60_000,
        cancelRateLimitMs: 0,
      }, {
        cancelOrder: async () => ({ success: true }),
        getOrder: async () => ({ status: 'CANCELLED', filledSize: 0 }),
      }, 'BTC-USDC');
      executor.restorePendingOrder('entry-order-123', {
        type: 'entry',
        price: 100_000,
        size: 0.001,
        sizeUsdc: 100,
        placedAt: Date.now(),
      });

      await executor.cancelAllEntries();
    } finally {
      console.log = originalLog;
    }

    assert.deepEqual(
      contextFor(lines, '🚫 [coinbase] Cancelled 1 entry orders'),
      {
        exchange: 'coinbase',
        pair: 'BTC-USDC',
        orderType: 'entry',
        cancelled: 1,
        filled: 0,
        failed: 0,
      }
    );
  });
});
