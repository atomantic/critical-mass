const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { createIPCServer } = require('../src/ipc/ipc-server');
const { createIPCClient } = require('../src/ipc/ipc-client');
const { getIpcSecret, ipcSecretMatches, resetIpcSecretCache, IPC_SECRET_HEADER } = require('../src/ipc/ipc-secret');
const { scrubSecretText } = require('../src/gateway/ai-security');

const freePort = () => new Promise((resolve) => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
const waitFor = async (fn, ms = 3000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return true; await new Promise((r) => setTimeout(r, 20)); }
  return false;
};

describe('IPC shared secret (#1580)', () => {
  const cleanup = [];
  afterEach(async () => { while (cleanup.length) await cleanup.pop()(); });

  const startServer = async (secret) => {
    const port = await freePort();
    const server = createIPCServer(port, 'test-engine', { secret });
    server.onRequest('ping:test', async () => ({ ok: true }));
    await server.start();
    cleanup.push(() => server.stop());
    return port;
  };
  const connectClient = (port, secret) => {
    const client = createIPCClient(`ws://127.0.0.1:${port}`, 'test', { secret, reconnectMin: 50, reconnectMax: 100 });
    client.connect();
    cleanup.push(() => client.disconnect());
    return client;
  };

  it('accepts a client presenting the correct secret', async () => {
    const port = await startServer('s3cret');
    const client = connectClient(port, 's3cret');
    assert.ok(await waitFor(() => client.isConnected()));
    assert.deepEqual(await client.request('ping:test', {}), { ok: true });
  });

  it('scrubs the engine credentials before relaying handler failures', async () => {
    const port = await freePort();
    const server = createIPCServer(port, 'test-engine', {
      secret: 's3cret',
      redactHandlerError: (message) => scrubSecretText(message, ['actual-provider-key-123', 'actual-provider-secret-456'])
        .replace(/\r?\n\s*at\s[\s\S]*$/, ''),
    });
    server.onRequest('failure:test', async () => { throw new Error('Rejected actual-provider-key-123\n    at /private/engine.js:12'); });
    await server.start();
    cleanup.push(() => server.stop());
    const client = connectClient(port, 's3cret');
    assert.ok(await waitFor(() => client.isConnected()));
    await assert.rejects(() => client.request('failure:test', {}), { message: 'Rejected [REDACTED]' });
  });

  it('keeps engine handler errors generic when credential lookup is unsafe', async () => {
    const port = await freePort();
    const server = createIPCServer(port, 'test-engine', {
      secret: 's3cret',
      redactHandlerError: () => { throw new Error('credentials unavailable'); },
    });
    server.onRequest('failure:test', async () => { throw new Error('possibly-sensitive upstream response'); });
    await server.start();
    cleanup.push(() => server.stop());
    const client = connectClient(port, 's3cret');
    assert.ok(await waitFor(() => client.isConnected()));
    await assert.rejects(() => client.request('failure:test', {}), { message: 'Internal server error' });
  });

  it('refuses a client with a wrong secret', async (t) => {
    const port = await startServer('s3cret');
    let refused;
    let accepted;
    const refusal = new Promise((resolve, reject) => { refused = resolve; accepted = reject; });
    t.mock.method(console, 'warn', (line) => { if (String(line).includes('IPC connection refused')) refused(); });
    const client = createIPCClient(`ws://127.0.0.1:${port}`, 'test', {
      secret: 'wrong',
      onConnect: () => accepted(new Error('a wrong secret was accepted')),
    });
    client.connect();
    cleanup.push(() => client.disconnect());
    await refusal;
    assert.equal(client.isConnected(), false);
  });

  it('refuses a raw connection with no secret header', async () => {
    const port = await startServer('s3cret');
    const status = await new Promise((resolve) => {
      const sock = net.connect(port, '127.0.0.1', () => {
        sock.write('GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n');
      });
      sock.once('data', (d) => { resolve(String(d).split('\r\n')[0]); sock.destroy(); });
    });
    assert.match(status, /401/);
    assert.equal(IPC_SECRET_HEADER, 'x-critical-mass-ipc-secret');
  });

  it('ipcSecretMatches is strict about type, length and emptiness', () => {
    assert.equal(ipcSecretMatches('abc', 'abc'), true);
    assert.equal(ipcSecretMatches('abc', 'abcd'), false);
    assert.equal(ipcSecretMatches(undefined, 'abc'), false);
    assert.equal(ipcSecretMatches(['abc'], 'abc'), false);
    assert.equal(ipcSecretMatches('', ''), false);
  });

  it('publishes a new secret by flushing bytes, hard-linking, then flushing the directory', (t) => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ipc-secret-order-')));
    cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    resetIpcSecretCache();
    const operations = [];
    const sync = fs.fsyncSync;
    const link = fs.linkSync;
    t.mock.method(fs, 'fsyncSync', (fd) => {
      operations.push(fs.fstatSync(fd).isDirectory() ? 'directory-fsync' : 'file-fsync');
      return sync(fd);
    });
    t.mock.method(fs, 'linkSync', (...args) => { operations.push('link'); return link(...args); });
    const secret = getIpcSecret({ env: {}, dataDir: dir });
    assert.match(secret, /^[0-9a-f]{64}$/);
    assert.deepEqual(operations, ['file-fsync', 'link', 'directory-fsync']);
    assert.deepEqual(fs.readdirSync(dir), ['ipc-secret']);
  });

  it('adopts the winner of an EEXIST race and leaves no temporary file behind', (t) => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ipc-secret-race-')));
    cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    resetIpcSecretCache();
    const winner = 'a'.repeat(64);
    t.mock.method(fs, 'linkSync', (tmp, file) => {
      // Another process publishes its secret between our read and our link.
      fs.writeFileSync(file, `${winner}\n`);
      throw Object.assign(new Error('EEXIST: file already exists'), { code: 'EEXIST' });
    });
    assert.equal(getIpcSecret({ env: {}, dataDir: dir }), winner);
    assert.deepEqual(fs.readdirSync(dir), ['ipc-secret']);
  });

  it('creates a 0600 secret file once and reuses it; env overrides', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ipc-secret-'));
    cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    resetIpcSecretCache();
    const first = getIpcSecret({ env: {}, dataDir: dir });
    assert.match(first, /^[0-9a-f]{64}$/);
    assert.equal(fs.statSync(path.join(dir, 'ipc-secret')).mode & 0o777, 0o600);
    resetIpcSecretCache();
    assert.equal(getIpcSecret({ env: {}, dataDir: dir }), first);
    assert.equal(getIpcSecret({ env: { CRITICAL_MASS_IPC_SECRET: ' override ' }, dataDir: dir }), 'override');
    assert.deepEqual(fs.readdirSync(dir), ['ipc-secret']);
  });
});
