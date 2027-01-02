// @ts-check
//
// The repair scripts refuse to write a fund's ledger/state while its engine is
// live. Getting that check wrong is how a repair silently evaporates: the engine
// holds both files in memory and rewrites them on its own timer.
//
// The check this replaces used the mtime of `regime-engine-running.json` with a
// 5-minute staleness window, which was wrong twice over — the file is written
// once at start and once at stop (engine-lifecycle-handlers.js:119,190), so its
// mtime is the START time and any engine up longer than the window read as
// "stopped"; and an ABSENT file read as "stopped" too, which is the state of
// every fund whose directory was recreated — exactly when a repair runs.
//
// Disk safety: sentinel pair '__testliveness__' per tests/no-live-fund-in-tests.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');

const { checkGatewayStopped, claimGatewayListeners, checkExchangeEngineStopped, claimExchangeEnginePort, isPortListening } = require('../src/engine/engine-liveness');

describe('isPortListening', () => {
  it('detects a listening socket and reports a closed port as free', async () => {
    const server = net.createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
    const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;

    assert.equal(await isPortListening(port), true, 'an open port is detected');

    await new Promise((resolve) => server.close(resolve));
    assert.equal(await isPortListening(port), false, 'a closed port is free');
  });
});

describe('checkGatewayStopped', () => {
  it('refuses while the gateway port accepts loopback connections, under the deployed HOST forms', async () => {
    const saved = { PORT: process.env.PORT, HOST: process.env.HOST };
    const server = net.createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
    const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
    try {
      process.env.PORT = String(port);
      for (const host of [undefined, '0.0.0.0', '127.0.0.1']) {
        if (host === undefined) delete process.env.HOST; else process.env.HOST = host;
        const result = await checkGatewayStopped({ defaultPort: port });
        assert.equal(result.safe, false, `HOST=${host ?? '(unset)'} must detect the gateway`);
        assert.match(result.reason, new RegExp(`127\\.0\\.0\\.1:${port}`));
      }
      // A stray shell PORT must not hide a gateway on the PM2 port.
      process.env.PORT = '1';
      assert.equal((await checkGatewayStopped({ defaultPort: port })).safe, false, 'the PM2 port is always probed');
      await new Promise((resolve) => server.close(resolve));
      process.env.PORT = String(port);
      assert.equal((await checkGatewayStopped({ defaultPort: port })).safe, true, 'a closed gateway port is safe');
    } finally {
      if (server.listening) server.close();
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
  });
});

describe('claimGatewayListeners', () => {
  it('holds the gateway address so a starting gateway or a second CLI write cannot bind it, until released', async () => {
    const saved = process.env.PORT;
    const probe = net.createServer();
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', () => resolve(undefined)));
    const port = /** @type {import('node:net').AddressInfo} */ (probe.address()).port;
    await new Promise((resolve) => probe.close(resolve));
    try {
      process.env.PORT = String(port);
      const claim = await claimGatewayListeners({ defaultPort: port, hosts: ['127.0.0.1'] });
      assert.equal(claim.claimed, true);

      const gateway = net.createServer();
      const bindError = await new Promise((resolve) => {
        gateway.once('error', resolve);
        gateway.listen(port, '127.0.0.1', () => resolve(null));
      });
      assert.equal(/** @type {any} */ (bindError)?.code, 'EADDRINUSE', 'a gateway starting mid-command fails its bind');

      const second = await claimGatewayListeners({ defaultPort: port, hosts: ['127.0.0.1'] });
      assert.equal(second.claimed, false);
      assert.match(/** @type {{reason: string}} */ (second).reason, /holds 127\.0\.0\.1:/);

      await /** @type {{release: () => Promise<void>}} */ (claim).release();
      const again = await claimGatewayListeners({ defaultPort: port, hosts: ['127.0.0.1'] });
      assert.equal(again.claimed, true, 'release frees the address');
      await /** @type {{release: () => Promise<void>}} */ (again).release();
    } finally {
      if (saved === undefined) delete process.env.PORT; else process.env.PORT = saved;
    }
  });
});

describe('checkExchangeEngineStopped', () => {
  const listenOn = async () => {
    const server = net.createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
    return { server, port: /** @type {import('node:net').AddressInfo} */ (server.address()).port };
  };
  it('refuses while the env-configured or the registered IPC port accepts connections, and is safe when both are free', async () => {
    const saved = process.env.GEMINI_IPC_PORT;
    const env = await listenOn();
    const registered = await listenOn();
    try {
      process.env.GEMINI_IPC_PORT = String(env.port);
      const fromEnv = await checkExchangeEngineStopped('gemini', { defaultPort: registered.port });
      assert.equal(fromEnv.safe, false, 'the env port is probed');
      assert.match(fromEnv.reason, new RegExp(`gemini engine is accepting connections on 127\\.0\\.0\\.1:${env.port}`));

      await new Promise((resolve) => env.server.close(resolve));
      const fromDefault = await checkExchangeEngineStopped('gemini', { defaultPort: registered.port });
      assert.equal(fromDefault.safe, false, 'the registered default is probed too');
      assert.match(fromDefault.reason, new RegExp(`:${registered.port}`));

      await new Promise((resolve) => registered.server.close(resolve));
      assert.equal((await checkExchangeEngineStopped('gemini', { defaultPort: registered.port })).safe, true, 'both ports closed is safe');
    } finally {
      if (env.server.listening) env.server.close();
      if (registered.server.listening) registered.server.close();
      if (saved === undefined) delete process.env.GEMINI_IPC_PORT; else process.env.GEMINI_IPC_PORT = saved;
    }
  });

  it('rejects an unknown exchange name', async () => {
    await assert.rejects(checkExchangeEngineStopped('binance'), /unknown exchange "binance"/);
  });
});

describe('claimExchangeEnginePort', () => {
  it('holds the engine IPC port so a starting engine cannot bind it, until released', async () => {
    const saved = process.env.CRYPTOCOM_IPC_PORT;
    const probe = net.createServer();
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', () => resolve(undefined)));
    const port = /** @type {import('node:net').AddressInfo} */ (probe.address()).port;
    await new Promise((resolve) => probe.close(resolve));
    try {
      process.env.CRYPTOCOM_IPC_PORT = String(port);
      const claim = await claimExchangeEnginePort('cryptocom', { defaultPort: port });
      assert.equal(claim.claimed, true);

      const engine = net.createServer();
      const bindError = await new Promise((resolve) => {
        engine.once('error', resolve);
        engine.listen(port, '127.0.0.1', () => resolve(null));
      });
      assert.equal(/** @type {any} */ (bindError)?.code, 'EADDRINUSE', 'an engine binding mid-command fails its bind');

      const second = await claimExchangeEnginePort('cryptocom', { defaultPort: port });
      assert.equal(second.claimed, false);
      assert.match(/** @type {{reason: string}} */ (second).reason, /the cryptocom engine \(or another CLI write\) holds 127\.0\.0\.1:/);

      await /** @type {{release: () => Promise<void>}} */ (claim).release();
      const again = await claimExchangeEnginePort('cryptocom', { defaultPort: port });
      assert.equal(again.claimed, true, 'release frees the port');
      await /** @type {{release: () => Promise<void>}} */ (again).release();
    } finally {
      if (saved === undefined) delete process.env.CRYPTOCOM_IPC_PORT; else process.env.CRYPTOCOM_IPC_PORT = saved;
    }
  });
});
