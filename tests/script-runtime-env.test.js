// @ts-check
/** Data-writing scripts use the data directory set in .env, and the shell's value over it (#3177). */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const repo = path.resolve(__dirname, '..');
const FILL = { n: 1, range: [68800, 70800], expiry: '2026-03-14', pnl: 39.02, fills: [
  { side: 'buy', qty: 1, btc: 70221, amount: 712.49, time: '2026-03-12T11:51:44-07:00' },
  { side: 'sell', qty: 1, btc: 70307, amount: 751.51, time: '2026-03-12T11:59:00-07:00', exit: 'closed' },
] };

/** @type {string} */
let root;

const write = (file, contents) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
};

// Run against a copy of the application, so the checkout's own .env and data are never read.
before(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'script-env-')));
  for (const entry of ['src', 'shared', 'package.json', 'ecosystem.config.cjs', 'scripts/relink-fills.js', 'scripts/import-updown-app-history.js', 'scripts/check-dca-removal.js', 'scripts/backtest-flush-setup.js']) {
    fs.cpSync(path.join(repo, entry), path.join(root, entry), { recursive: true });
  }
  fs.symlinkSync(path.join(repo, 'node_modules'), path.join(root, 'node_modules'));
  write(path.join(root, '.env'), `CRITICAL_MASS_DATA_DIR=${path.join(root, 'from-env-file')}\nUPDOWN_PERP_FEE_PER_CONTRACT=1.25\nUPDOWN_PERP_SLIPPAGE_BPS=7\n`);
  // A quarantined DCA state exists only in the .env directory, so only a run that reads .env reports it.
  write(path.join(root, 'from-env-file', 'coinbase', 'BTC-USDC', 'state.json.corrupt-1'), '{}');
  write(path.join(root, 'backtest-candles.json'), '[]');
  // The stale default copy has no fills or trades; the configured directories have one and two.
  for (const [dir, rows] of /** @type {const} */ ([['data', 0], ['from-env-file', 1], ['from-shell', 2]])) {
    const buys = Array.from({ length: rows }, (_, i) => ({
      orderId: `b${i}`, side: 'buy', price: 100, size: 1, fee: 0, cycleId: 'cycle-1', timestamp: 1_700_000_000_000 + i,
    }));
    write(path.join(root, dir, 'coinbase', 'BTC-USDC', 'fill-ledger.json'), JSON.stringify(buys));
    write(path.join(root, dir, 'updown', 'import', 'order-history.jsonl'), `${JSON.stringify(FILL)}\n`);
    write(path.join(root, dir, 'updown-trades.json'), JSON.stringify({
      trades: Array.from({ length: rows }, (_, i) => ({ id: i + 1, date: '2026-01-01', cost: 1, returnAmount: 2, pnl: 1 })), nextId: rows + 1,
    }));
  }
});
after(() => fs.rmSync(root, { recursive: true, force: true }));

const spawn = (args, env = {}) => spawnSync(process.execPath, args, { cwd: os.tmpdir(), env, encoding: 'utf8', timeout: 20_000 });

const run = (args, env = {}) => {
  const result = spawn(args, env);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  return result.stdout;
};

describe('scripts load .env before resolving the data directory', () => {
  const relink = (env) => run([path.join(root, 'scripts/relink-fills.js'), 'coinbase', 'BTC-USDC', 'BTC'], env);
  const importHistory = (env) => run([path.join(root, 'scripts/import-updown-app-history.js')], env);

  it('relink-fills reads the .env directory, and a set variable wins', () => {
    assert.match(relink(), /held open: 1 /);
    assert.match(relink({ CRITICAL_MASS_DATA_DIR: path.join(root, 'from-shell') }), /held open: 2 /);
  });

  it('import-updown-app-history reads the .env directory, and a set variable wins', () => {
    assert.match(importHistory(), /before: \{"count":1,/);
    assert.match(importHistory({ CRITICAL_MASS_DATA_DIR: path.join(root, 'from-shell') }), /before: \{"count":2,/);
  });

  it('check-dca-removal reads the .env directory, and a set variable wins', () => {
    const check = (env) => spawn([path.join(root, 'scripts/check-dca-removal.js')], env);
    const fromEnv = check({});
    assert.equal(fromEnv.status, 1);
    assert.match(fromEnv.stdout, /Resolve an interrupted DCA conversion/);
    const fromShell = check({ CRITICAL_MASS_DATA_DIR: path.join(root, 'from-shell') });
    assert.equal(fromShell.status, 0, fromShell.stderr + fromShell.stdout);
    assert.doesNotMatch(fromShell.stdout, /Resolve an interrupted DCA conversion/);
  });

  it('backtest-flush-setup reports the .env costs, and a set variable wins', () => {
    const costs = (env) => JSON.parse(run([path.join(root, 'scripts/backtest-flush-setup.js'), path.join(root, 'backtest-candles.json')], env)).costs;
    assert.deepEqual(costs({}), { feePerContract: 1.25, slippageBps: 7 });
    assert.deepEqual(costs({ UPDOWN_PERP_FEE_PER_CONTRACT: '3', UPDOWN_PERP_SLIPPAGE_BPS: '4' }), { feePerContract: 3, slippageBps: 4 });
  });
});
