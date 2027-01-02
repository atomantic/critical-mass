// @ts-check
/** import-updown-app-history --apply refuses while the gateway listens, whatever its PM2 name. */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { isPortListening } = require('../src/engine/engine-liveness');
const { PORTS } = require('../ecosystem.config.cjs');
const { main } = require('../scripts/import-updown-app-history');
const { atomicWriteSync } = require('../src/storage/durable-write');

const script = path.join(__dirname, '..', 'scripts', 'import-updown-app-history.js');
const FILL = { n: 1, range: [68800, 70800], expiry: '2026-03-14', pnl: 39.02, fills: [
  { side: 'buy', qty: 1, btc: 70221, amount: 712.49, time: '2026-03-12T11:51:44-07:00' },
  { side: 'sell', qty: 1, btc: 70307, amount: 751.51, time: '2026-03-12T11:59:00-07:00', exit: 'closed' },
] };

const listen = () => new Promise((resolve) => {
  const server = net.createServer((socket) => socket.destroy());
  server.listen(0, '127.0.0.1', () => resolve(server));
});
const run = (args, env) => new Promise((resolve) => {
  const child = spawn(process.execPath, [script, ...args], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  child.on('close', (status) => resolve({ status, stdout, stderr }));
});

describe('import-updown-app-history --apply gateway check', () => {
  it('claims before reading the ledger, releases the claim, and uses the durable writer', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'import-updown-claim-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const history = path.join(dir, 'history.jsonl');
    const ledger = path.join(dir, 'updown-trades.json');
    fs.writeFileSync(history, `${JSON.stringify(FILL)}\n`);
    fs.writeFileSync(ledger, 'not valid JSON; claim must replace this before the read');
    const events = [];
    await main(['--file', history, '--ledger', ledger, '--apply'], {
      defaultLedger: ledger,
      checkGatewayStopped: async () => { events.push('check'); return { safe: true }; },
      claimGatewayListeners: async () => {
        events.push('claim');
        fs.writeFileSync(ledger, JSON.stringify({ trades: [], nextId: 1 }));
        return { claimed: true, release: async () => { events.push('release'); } };
      },
      atomicWriteSync: (target, contents, options) => {
        events.push('write');
        assert.equal(target, ledger);
        assert.deepEqual(options, { mode: 0o600 });
        atomicWriteSync(target, contents, options);
      },
    });
    assert.deepEqual(events, ['check', 'claim', 'write', 'release']);
    assert.equal(JSON.parse(fs.readFileSync(ledger, 'utf8')).trades.length, 1);
    assert.equal(fs.statSync(ledger).mode & 0o777, 0o600);
    assert.equal(fs.existsSync(`${ledger}.import-tmp`), false);
  });

  it('canonicalizes symlinked parent directories before deciding whether to claim', async (t) => {
    const priorExitCode = process.exitCode;
    t.after(() => { process.exitCode = priorExitCode; });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'import-updown-link-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const realDir = path.join(dir, 'real');
    const aliasDir = path.join(dir, 'alias');
    fs.mkdirSync(realDir);
    fs.symlinkSync(realDir, aliasDir, 'dir');
    const history = path.join(dir, 'history.jsonl');
    fs.writeFileSync(history, `${JSON.stringify(FILL)}\n`);
    const events = [];
    const result = await main(['--file', history, '--ledger', path.join(aliasDir, 'updown-trades.json'), '--apply'], {
      defaultLedger: path.join(realDir, 'updown-trades.json'),
      checkGatewayStopped: async () => { events.push('check'); return { safe: false, reason: 'test refusal' }; },
      claimGatewayListeners: async () => { events.push('claim'); return { claimed: true }; },
    });
    assert.equal(result, undefined);
    assert.deepEqual(events, ['check']);
    assert.equal(fs.existsSync(path.join(realDir, 'updown-trades.json')), false);
  });

  it('refuses while the gateway port is held, under a non-default PM2_PROCESS_NAME, and writes nothing', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'import-updown-'));
    const server = await listen();
    t.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    const history = path.join(dir, 'history.jsonl');
    fs.writeFileSync(history, `${JSON.stringify(FILL)}\n`);
    const env = { CRITICAL_MASS_DATA_DIR: dir, PORT: String(/** @type {any} */ (server.address()).port), PM2_PROCESS_NAME: 'my-gateway' };

    const refused = await run(['--file', history, '--apply'], env);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /refusing --apply: the gateway is accepting connections/);
    assert.equal(fs.existsSync(path.join(dir, 'updown-trades.json')), false);
  });

  it('applies once nothing listens, and still dry-runs while the gateway is up', async (t) => {
    // --apply probes the PM2 API port regardless of PORT, so a live gateway on it makes this case unrunnable.
    if (await isPortListening(PORTS.API)) {
      t.skip(`a live gateway holds 127.0.0.1:${PORTS.API}; the apply path needs it free`);
      return;
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'import-updown-'));
    const history = path.join(dir, 'history.jsonl');
    fs.writeFileSync(history, `${JSON.stringify(FILL)}\n`);
    const probe = await listen();
    const port = /** @type {any} */ (probe.address()).port;
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const env = { CRITICAL_MASS_DATA_DIR: dir, PORT: String(port) };

    const dry = await run(['--file', history], env);
    assert.equal(dry.status, 0, dry.stderr);
    probe.close();
    await new Promise((resolve) => probe.once('close', resolve));

    const applied = await run(['--file', history, '--apply'], env);
    assert.equal(applied.status, 0, applied.stderr + applied.stdout);
    assert.equal(fs.existsSync(path.join(dir, 'updown-trades.json')), true);
  });
});
