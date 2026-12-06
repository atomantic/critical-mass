const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { getBaseCurrency, getQuoteCurrency } = require('../src/config/config-utils');

// Evaluate the actual entrypoint, allowing only inert producers: no adapters,
// migrations, credentials, network or data writes can escape this sandbox.
const source = fs.readFileSync(require.resolve('../index.js'), 'utf8');
const runCli = async (argv, productId = 'BTC-USDC', { layoutCurrent = true, funds = null } = {}) => {
  const output = [];
  const errors = [];
  const calls = [];
  let exitCode = 0;
  const fundList = funds || [{ exchange: 'coinbase', pair: productId, productId, enabled: true, dryRun: true, totalAllocation: 100 }];
  const configuredExchanges = [...new Set(fundList.map(f => f.exchange))];
  const modules = {
    './src/runtime-env': { loadRuntimeEnv: () => {} },
    './src/config/layout-preflight': { guardCurrentLayout: () => {
      calls.push(['layout-preflight']);
      if (!layoutCurrent) exitCode = 1;
      return layoutCurrent;
    } },
    './src/logger': { log: (level, message) => { if (level === 'ERROR') errors.push(message); } },
    './src/adapters': {
      getAdapter: () => ({
        getAccountBalance: async () => ({ available: 12.34, hold: 0, total: 12.34 }),
        getProductIncrements: async pid => ({ id: pid, status: 'online' }),
      }),
    },
    './src/config/config-utils': {
      getConfiguredExchanges: () => configuredExchanges,
      getConfiguredFunds: () => fundList.map(({ exchange, pair }) => ({ exchange, pair })),
      getFundConfig: (exchange, pair) => fundList.find(f => f.exchange === exchange && (!pair || f.pair === pair)) || fundList[0],
      getBaseCurrency,
      getQuoteCurrency,
    },
  };
  vm.runInNewContext(source, {
    require: name => { assert.ok(Object.hasOwn(modules, name), `Unexpected require: ${name}`); return modules[name]; },
    process: { argv: ['node', 'index.js', ...argv], exit: code => { exitCode = code; } },
    console: { log: message => output.push(message), error: error => errors.push(String(error)) },
  }, { filename: 'index.js' });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  return { output: output.join('\n'), errors, exitCode, calls };
};

for (const productId of ['BTC-USDC', 'ETH-USDT', 'ethusd', 'CRO_USD']) {
  const base = getBaseCurrency(productId);
  const quote = getQuoteCurrency(productId);
  test(`debug prints current producer contract for ${productId}`, async () => {
    const { output, errors, exitCode, calls } = await runCli(['debug', '--exchange', 'coinbase'], productId);
    assert.deepEqual(errors, []);
    assert.equal(exitCode, 0);
    assert.deepEqual(calls, [['layout-preflight']]);
    assert.ok(output.includes(`--- ${quote} Balance ---`));
    assert.ok(output.includes(`--- ${base} Balance ---`));
    assert.ok(output.includes(`--- Product: ${productId} ---`));
  });
}

test('exchanges prints each configured exchange', async () => {
  const { output, exitCode, calls } = await runCli(['exchanges']);
  assert.equal(exitCode, 0);
  assert.deepEqual(calls, [['layout-preflight']]);
  assert.deepEqual(output.split('\n').filter(Boolean), [
    '=== Configured Exchanges ===',
    'coinbase:',
    '  Product: BTC-USDC',
    '  Dry-Run: true',
  ]);
});

test('no command prints usage, exits 0 and runs no preflight', async () => {
  const { output, exitCode, calls } = await runCli([]);
  assert.equal(exitCode, 0);
  assert.deepEqual(calls, []);
  assert.ok(output.includes('Usage: node index.js <command> [--exchange <exchange>]'));
  assert.ok(output.includes('  debug      - Show raw account information'));
  assert.ok(!output.includes('run'));
});

for (const command of ['run', 'status']) {
  test(`${command} is removed: prints the removed message and usage, exits 1, touches nothing`, async () => {
    const { output, exitCode, calls } = await runCli([command, '--exchange', 'coinbase']);
    assert.equal(exitCode, 1);
    assert.deepEqual(calls, []);
    assert.ok(output.includes('`run` and `status` were Simple DCA commands and have been removed.'));
    assert.ok(output.includes('Usage: node index.js <command> [--exchange <exchange>]'));
  });
}

test('an unknown command prints usage and exits 1 without preflight', async () => {
  const { output, exitCode, calls } = await runCli(['bogus']);
  assert.equal(exitCode, 1);
  assert.deepEqual(calls, []);
  assert.ok(output.includes("Unknown command 'bogus'."));
  assert.ok(output.includes('Usage: node index.js <command> [--exchange <exchange>]'));
});

test('debug stops before any output when the layout preflight fails', async () => {
  const { output, exitCode, calls } = await runCli(['debug'], 'BTC-USDC', { layoutCurrent: false });
  assert.equal(exitCode, 1);
  assert.deepEqual(calls, [['layout-preflight']]);
  assert.ok(!output.includes('Debug: Account Information'));
});

test('debug inspects all configured funds on a multi-fund exchange and deduplicates shared currencies', async () => {
  const { output, errors, exitCode } = await runCli(['debug', '--exchange', 'coinbase'], 'BTC-USDC', {
    funds: [
      { exchange: 'coinbase', pair: 'BTC-USDC', productId: 'BTC-USDC', dryRun: false },
      { exchange: 'coinbase', pair: 'ETH-USDC', productId: 'ETH-USDC', dryRun: true },
      { exchange: 'coinbase', pair: 'SOL-USD', productId: 'SOL-USD', dryRun: true },
    ],
  });
  assert.deepEqual(errors, []);
  assert.equal(exitCode, 0);
  assert.equal(output.match(/--- USDC Balance ---/g)?.length, 1);
  assert.equal(output.match(/--- USD Balance ---/g)?.length, 1);
  assert.ok(output.includes('--- BTC Balance ---'));
  assert.ok(output.includes('--- ETH Balance ---'));
  assert.ok(output.includes('--- SOL Balance ---'));
  assert.ok(output.includes('--- Product: BTC-USDC ---'));
  assert.ok(output.includes('--- Product: ETH-USDC ---'));
  assert.ok(output.includes('--- Product: SOL-USD ---'));
});

test('exchanges lists every fund on a multi-fund exchange', async () => {
  const { output, exitCode } = await runCli(['exchanges'], 'BTC-USDC', {
    funds: [
      { exchange: 'coinbase', pair: 'BTC-USDC', productId: 'BTC-USDC', dryRun: false },
      { exchange: 'coinbase', pair: 'ETH-USDC', productId: 'ETH-USDC', dryRun: true },
    ],
  });
  assert.equal(exitCode, 0);
  assert.deepEqual(output.split('\n').filter(Boolean), [
    '=== Configured Exchanges ===',
    'coinbase:',
    '  Product [BTC-USDC]: BTC-USDC',
    '  Dry-Run [BTC-USDC]: false',
    '  Product [ETH-USDC]: ETH-USDC',
    '  Dry-Run [ETH-USDC]: true',
  ]);
});
