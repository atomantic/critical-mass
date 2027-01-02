// @ts-check
//
// scripts/relink-fills.js --apply rewrites fill-ledger.json. A running exchange
// engine holds that ledger in memory and overwrites the repair on its next save,
// so --apply must refuse while the engine's loopback IPC port answers, and hold
// the port until the write is done. Preview keeps working with engines live.
//
// Live engines may hold the registered IPC ports (5572-5574) while tests run, so
// no case depends on those being free or busy. Both the env port and the registered
// default are ephemeral ports. In-process cases inject the registered default via
// main({ defaultPort }); child-process cases only cover refusals, preview and
// usage, which do not depend on the default.
const { describe, it, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { getFillLedgerPath } = require('../src/ledger/fill-ledger');
const { main } = require('../scripts/relink-fills');

const repo = path.resolve(__dirname, '..');
const script = path.join(repo, 'scripts', 'relink-fills.js');
const PAIR = '__testrelink__';
const BASE = 'ETH';
const ENV = 'COINBASE_IPC_PORT';

// Two sales that each draw on a later buy, so --apply rewrites the links and the
// file's bytes change on a successful write.
const row = (side, orderId, size, quoteAmount, timestamp, extra = {}) =>
  ({ tradeId: `${orderId}-t`, orderId, side, size, price: quoteAmount / size, quoteAmount, netFee: 0, timestamp, ...extra });
const mislinked = () => [
  row('buy', 'b1', 1, 100, 1, { bodyId: 'body', sellOrderId: 's2', consumedBy: { s2: 1 } }),
  row('sell', 's1', 1, 110, 2, { bodyId: 'body', bodyPnl: 50, bodyHoldbackAsset: 0 }),
  row('buy', 'b2', 1, 120, 3, { bodyId: 'body', sellOrderId: 's2', consumedBy: { s2: 1 } }),
  row('sell', 's2', 1, 130, 4, { bodyId: 'body', bodyPnl: 10, bodyHoldbackAsset: 0 }),
  row('buy', 'b3', 1, 90, 5, { bodyId: 'open', sellOrderId: 'tp-resting' }),
];

/** @type {string} */
let fundDir;
/** @type {string} */
let ledgerFile;
/** @type {Buffer} */
let original;

/** A loopback port nothing holds right now. */
const freePort = async () => {
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', () => resolve(undefined)));
  const { port } = /** @type {import('node:net').AddressInfo} */ (probe.address());
  await new Promise((resolve) => probe.close(resolve));
  return port;
};

/** Hold a loopback port the way a live engine does. */
const hold = (port) => new Promise((resolve, reject) => {
  const server = net.createServer(socket => socket.destroy());
  server.once('error', reject);
  server.listen(port, '127.0.0.1', () => resolve(server));
});

const close = (server) => new Promise((resolve) => server.close(resolve));

/** Whether the port can be bound right now. */
const isFree = async (port) => {
  try {
    await close(await hold(port));
    return true;
  } catch {
    return false;
  }
};

/** Run `fn` with the exchange's env IPC port set, restoring the previous value after. */
const withEnvPort = async (port, fn) => {
  const saved = process.env[ENV];
  process.env[ENV] = String(port);
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete process.env[ENV]; else process.env[ENV] = saved;
  }
};

const runScript = (args, env = {}) => spawnSync(process.execPath, [script, ...args], {
  cwd: path.join(repo, 'scripts'),
  env: { ...process.env, ...env },
  encoding: 'utf8',
  timeout: 30_000,
});

before(() => {
  // The wrapper isolates CRITICAL_MASS_DATA_DIR per test process, and child
  // processes inherit it, so this resolves inside the disposable test root.
  ledgerFile = getFillLedgerPath('coinbase', PAIR);
  fundDir = path.dirname(ledgerFile);
});

beforeEach(() => {
  fs.rmSync(fundDir, { recursive: true, force: true });
  fs.mkdirSync(fundDir, { recursive: true });
  fs.writeFileSync(ledgerFile, JSON.stringify(mislinked()));
  original = fs.readFileSync(ledgerFile);
});

const backupsOf = () => fs.readdirSync(fundDir).filter(name => name.includes('backup-relink'));

describe('relink-fills --apply and the exchange engine port', () => {
  it('child process refuses while the env IPC port is held, leaving the ledger and backups unchanged', async () => {
    const port = await freePort();
    const server = await hold(port);
    try {
      const result = runScript(['coinbase', PAIR, BASE, '--apply'], { [ENV]: String(port) });
      assert.equal(result.status, 1, result.stderr + result.stdout);
      assert.match(result.stderr, new RegExp(`Refusing --apply: the coinbase engine is accepting connections on 127\\.0\\.0\\.1:${port}\\b`));
      assert.deepEqual(fs.readFileSync(ledgerFile), original, 'the ledger bytes are unchanged');
      assert.deepEqual(backupsOf(), [], 'no backup is written');
    } finally {
      await close(server);
    }
  });

  it('child process preview still reports and writes nothing while the port is held', async () => {
    const port = await freePort();
    const server = await hold(port);
    try {
      const result = runScript(['coinbase', PAIR, BASE], { [ENV]: String(port) });
      assert.equal(result.status, 0, result.stderr + result.stdout);
      assert.match(result.stdout, /Preview only\. Nothing was written\./);
      assert.deepEqual(fs.readFileSync(ledgerFile), original, 'the ledger bytes are unchanged');
    } finally {
      await close(server);
    }
  });

  it('refuses in-process when only the registered default IPC port is held, and claims nothing', async (t) => {
    const defaultPort = await freePort();
    const server = await hold(defaultPort);
    const envPort = await freePort();
    const errors = [];
    t.mock.method(console, 'error', (...args) => errors.push(args.join(' ')));
    t.mock.method(console, 'log', () => {});
    try {
      const code = await withEnvPort(envPort, () => main({ argv: ['coinbase', PAIR, BASE, '--apply'], defaultPort }));
      assert.equal(code, 1);
      assert.match(errors.join('\n'), new RegExp(`127\\.0\\.0\\.1:${defaultPort}\\b`));
      assert.deepEqual(fs.readFileSync(ledgerFile), original);
      assert.equal(await isFree(envPort), true, 'a refusal does not leave the env port claimed');
    } finally {
      await close(server);
    }
  });

  it('in-process --apply writes while stopped, holds the port for the write, and releases it after', async (t) => {
    const defaultPort = await freePort();
    const envPort = await freePort();
    t.mock.method(console, 'log', () => {});
    t.mock.method(console, 'error', () => {});
    const code = await withEnvPort(envPort, () => main({ argv: ['coinbase', PAIR, BASE, '--apply'], defaultPort }));
    assert.equal(code, 0);
    assert.notDeepEqual(fs.readFileSync(ledgerFile), original, 'the relink was written');
    assert.equal(backupsOf().length, 1, 'the previous ledger is kept beside it');
    assert.equal(await isFree(envPort), true, 'the env port is released');
    assert.equal(await isFree(defaultPort), true, 'the registered port is released');
  });

  it('an unknown exchange exits 2 with a clear message and touches nothing', () => {
    const result = runScript(['binance', PAIR, BASE, '--apply']);
    assert.equal(result.status, 2, result.stderr + result.stdout);
    assert.match(result.stderr, /unknown exchange "binance": expected coinbase, gemini, cryptocom/);
  });
});
